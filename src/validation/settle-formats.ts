import type { AsyncTask } from '../async-tasks.js';
import type { FormatValidatorFn } from '../format-validators.js';
import type { JsonSchemaInternal } from '../json-schema-versions.js';
import type { ValidationLimits, ValidationPass, ValidationRun } from '../validation-run.js';
import type { ZSchemaBase } from '../z-schema-base.js';

import { Report } from '../report.js';
import { releaseFormats } from '../validation-run.js';

/** Starts or joins one call of an async format and passes on its result. */
export type FormatTask = (done: (result: unknown) => void) => void;

/**
 * The most trials of one validation. A schema needs about one for each level of nested async conditions, and each trial
 * goes through all of the data again.
 */
const MAX_ROUNDS = 32;

/**
 * Stands for a format that a trial has no answer for. It never runs: the report of a trial is not drained, and the real
 * report gets it only when it finishes without running its tasks.
 */
const neverRuns = (): void => {
  // the task only has to be in the queue
};
const UNDECIDED: AsyncTask = [neverRuns, [], neverRuns];

/** Makes what depends on `report` wait, as for an async format that has not answered. */
export function queueUndecided(report: Report): void {
  report.asyncTasks.push(UNDECIDED);
}

/**
 * What is known about a format and a value: passed or not, what the format threw, that a pass waits for it, or a task
 * that is shared by the final pass. `since` is the value of `FormatResults.clock` when the format was asked.
 */
export type FormatOutcome =
  | { readonly kind: 'settled'; readonly valid: boolean; readonly since: number }
  | { readonly kind: 'thrown'; readonly error: unknown; readonly since: number }
  | { readonly kind: 'waiting'; readonly since: number }
  | { readonly kind: 'shared'; readonly task: FormatTask; readonly since: number };

interface PendingFormat {
  readonly byValue: Map<unknown, FormatOutcome>;
  readonly json: unknown;
  readonly since: number;
  readonly task: FormatTask;
}

/** A shallow copy of an object or array, and when it was last seen to differ from its copy. */
interface ContentRecord {
  keys: string[];
  values: unknown[];
  changedAt: number;
  /** `ValidationRun.dataEpoch` when the object and everything below it was last compared. */
  comparedAt: number;
}

/**
 * Results of async formats, kept across the passes of one validation.
 *
 * @internal
 */
export interface FormatResults {
  readonly outcomes: Map<FormatValidatorFn, Map<unknown, FormatOutcome>>;
  /** What the next round has to wait for. */
  pending: PendingFormat[];
  /**
   * The objects and arrays that async formats were asked about, with everything below them; only with a
   * `customValidator`, which may change them in place.
   */
  readonly records: Map<object, ContentRecord> | undefined;
  /** Counts the changes found, to order them against the outcomes. */
  clock: number;
}

function copyValues(value: object, keys: string[]): unknown[] {
  const values: unknown[] = [];
  for (let i = 0; i < keys.length; i++) {
    values.push((value as Record<string, unknown>)[keys[i]]);
  }
  return values;
}

function differs(value: object, keys: string[], record: ContentRecord): boolean {
  if (keys.length !== record.keys.length) {
    return true;
  }
  for (let i = 0; i < keys.length; i++) {
    if (keys[i] !== record.keys[i] || !Object.is((value as Record<string, unknown>)[keys[i]], record.values[i])) {
      return true;
    }
  }
  return false;
}

/**
 * Records `root` and everything below it, and returns when the latest change below it was seen. With `compare`, the
 * records that exist are brought up to date; without, they and what is below them are left as they are. An explicit
 * stack and a visited set keep deep and cyclic data off the call stack. `Infinity` when the data cannot be read.
 */
function walkContent(formats: FormatResults, root: object, compare: boolean, dataEpoch: number): number {
  const records = formats.records!;
  const visited = new Set<object>([root]);
  const stack: object[] = [root];
  let latest = 0;
  try {
    while (stack.length > 0) {
      const value = stack.pop()!;
      let record = records.get(value);
      if (record === undefined) {
        const keys = Object.keys(value);
        record = { keys, values: copyValues(value, keys), changedAt: 0, comparedAt: dataEpoch };
        records.set(value, record);
      } else if (compare) {
        record.comparedAt = dataEpoch;
        const keys = Object.keys(value);
        if (differs(value, keys, record)) {
          record.keys = keys;
          record.values = copyValues(value, keys);
          record.changedAt = ++formats.clock;
        }
      } else {
        continue;
      }
      if (record.changedAt > latest) {
        latest = record.changedAt;
      }
      const { values } = record;
      for (let i = 0; i < values.length; i++) {
        const child = values[i];
        if (typeof child === 'object' && child !== null && !visited.has(child)) {
          visited.add(child);
          stack.push(child);
        }
      }
    }
  } catch {
    // some records may not have been compared
    formats.clock++;
    return Infinity;
  }
  return latest;
}

/**
 * The outcome of `format` for `json`, when there is one. In the final pass, an object that has changed since the format
 * was asked about it has none.
 */
export function knownOutcome(run: ValidationRun, format: FormatValidatorFn, json: unknown): FormatOutcome | undefined {
  const { formats } = run;
  if (formats === undefined) {
    return undefined;
  }
  const byValue = formats.outcomes.get(format);
  const outcome = byValue?.get(json);
  if (
    outcome === undefined ||
    run.pass !== 'final' ||
    formats.records === undefined ||
    typeof json !== 'object' ||
    json === null
  ) {
    return outcome;
  }
  if (formats.clock === outcome.since && formats.records.get(json)?.comparedAt === run.dataEpoch) {
    // no customValidator has run since the last comparison, and that found no change
    return outcome;
  }
  if (walkContent(formats, json, true, run.dataEpoch) > outcome.since) {
    byValue!.delete(json);
    return undefined;
  }
  return outcome;
}

/** A task that runs `task` when first run and shares the result with every later run. */
function onceTask(task: FormatTask): FormatTask {
  let settled: Promise<boolean> | undefined;
  return (done) => {
    if (settled === undefined) {
      let settle!: (valid: boolean) => void;
      const promise = new Promise<boolean>((resolve) => {
        settle = resolve;
      });
      task((result) => {
        settle(result === true);
      });
      settled = promise;
    }
    void settled.then(done);
  };
}

/**
 * Lets the rest of the final pass share the task of `entry`. Once it has answered, the answer is the outcome, for the
 * checks that run after the format tasks.
 */
function shareTask({ byValue, json, since, task }: PendingFormat): FormatOutcome {
  const shared: FormatOutcome = {
    kind: 'shared',
    since,
    task: onceTask((done) => {
      task((result) => {
        // another outcome has taken its place when it has answered before, or the value has changed since
        if (byValue.get(json) === shared) {
          byValue.set(json, { kind: 'settled', valid: result === true, since });
        }
        done(result);
      });
    }),
  };
  byValue.set(json, shared);
  return shared;
}

/**
 * Takes a call of an async format that has no known outcome. Returns what the caller has to apply: `'shared'` with the
 * task to queue, or `'waiting'` when a trial pass has taken the task, to settle it before the next round.
 */
export function recordTask(
  run: ValidationRun,
  format: FormatValidatorFn,
  json: unknown,
  task: FormatTask
): FormatOutcome {
  const { formats } = run;
  if (formats === undefined) {
    return { kind: 'shared', task, since: 0 };
  }
  const final = run.pass === 'final';
  if (formats.records !== undefined && typeof json === 'object' && json !== null) {
    walkContent(formats, json, final, run.dataEpoch);
  }
  let byValue = formats.outcomes.get(format);
  if (byValue === undefined) {
    byValue = new Map();
    formats.outcomes.set(format, byValue);
  }
  const since = formats.clock;
  if (!final) {
    const waiting: FormatOutcome = { kind: 'waiting', since };
    byValue.set(json, waiting);
    formats.pending.push({ byValue, json, since, task });
    return waiting;
  }
  return shareTask({ byValue, json, since, task });
}

/**
 * Runs the task of `entry`, stores its outcome and calls `done`. The first answer counts: a callback format can answer
 * more than once, or throw after its answer.
 */
function settleOne({ byValue, json, since, task }: PendingFormat, done: () => void): void {
  let answered = false;
  const settle = (outcome: FormatOutcome): void => {
    if (!answered) {
      answered = true;
      byValue.set(json, outcome);
      done();
    }
  };
  try {
    task((result) => {
      settle({ kind: 'settled', valid: result === true, since });
    });
  } catch (error) {
    // counts only if a later pass still asks for the value
    settle({ kind: 'thrown', error, since });
  }
}

/** Runs every task and calls `done` once all of them have an outcome. */
function settleAll(pending: PendingFormat[], done: (result: unknown) => void): void {
  let left = pending.length;
  const settled = (): void => {
    if (--left === 0) {
      done(undefined);
    }
  };
  for (let i = 0; i < pending.length; i++) {
    settleOne(pending[i], settled);
  }
}

function validateWith(ctx: ZSchemaBase, report: Report, schema: JsonSchemaInternal, json: unknown): void {
  // a later pass runs after other calls on the same validator
  const { validateOptions } = ctx;
  ctx.validateOptions = report.validateOptions;
  try {
    ctx._jsonValidate(report, schema, json);
  } finally {
    ctx.validateOptions = validateOptions;
  }
}

/** Gives `report` the run of one pass. */
function startPass(
  report: Report,
  pass: ValidationPass,
  formats: FormatResults,
  repeatedChecks: number,
  limits: ValidationLimits
): void {
  report.startDataValidation(limits, { reuses: true, movable: false, pass, formats, repeatedChecks });
}

/**
 * Validates data against a schema with repeated subschemas that names a custom format. Queued as tasks, async formats
 * would leave no result to reuse, so they are settled first, in rounds. A round is a trial pass, where an unsettled
 * format leaves everything that depends on it undecided, so the errors and throws of a trial hold whatever the formats
 * answer. The next round runs once all pending formats have settled. Without a `customValidator`, the last trial is the
 * result. With one, a final pass calls it.
 */
export function validateSettlingFormats(
  ctx: ZSchemaBase,
  report: Report,
  schema: JsonSchemaInternal,
  json: unknown,
  limits: ValidationLimits
): void {
  const hasHook = typeof ctx.options.customValidator === 'function';
  const formats: FormatResults = {
    outcomes: new Map(),
    pending: [],
    records: hasHook ? new Map() : undefined,
    clock: 0,
  };
  let repeatedChecks = 0;

  const runTrial = () => {
    // a report of its own, so nothing of a dropped trial stays behind
    const trial = new Report(report.options, report.validateOptions);
    trial.rootSchema = report.rootSchema;
    trial.json = report.json;
    startPass(trial, 'trial', formats, repeatedChecks, limits);
    let failure: { readonly error: unknown } | undefined;
    try {
      validateWith(ctx, trial, schema, json);
    } catch (error) {
      failure = { error };
    }
    ({ repeatedChecks } = trial.run);
    // the outcomes are for the next pass
    trial.run.formats = undefined;
    trial.endRun();
    if (failure !== undefined && repeatedChecks > limits.maxRepeatedChecks) {
      // the limit holds for all passes together
      throw failure.error;
    }
    return { trial, failure };
  };

  const adopt = (trial: Report): void => {
    // tasks of the schema phase may have added errors, which stay in front
    report.errors = report.errors.concat(trial.errors);
    report.errorCount += trial.errorCount;
    report.truncations += trial.truncations;
    report.commonErrorMessage = trial.commonErrorMessage;
    // the errors keep their report, and its tasks lead here
    releaseFormats(formats);
  };

  const runFinal = (round: number): void => {
    // the count of a validation that has not waited starts over, as the trial and this pass repeat the same checks
    startPass(report, 'final', formats, round > 1 ? repeatedChecks : 0, limits);
    validateWith(ctx, report, schema, json);
  };

  const runRound = (round: number): void => {
    const { trial, failure } = runTrial();
    if (!hasHook) {
      if (failure !== undefined) {
        throw failure.error;
      }
      if (ctx.options.breakOnFirstError && trial.errors.length > 0) {
        adopt(trial);
        // Without a callback, the call still has to fail for its async formats. In a later round the tasks are being
        // drained, and this one would never answer.
        if (round === 1 && formats.pending.length > 0) {
          queueUndecided(report);
        }
        return;
      }
    }
    const { pending } = formats;
    if (pending.length > 0) {
      formats.pending = [];
      if (round < MAX_ROUNDS) {
        report.addAsyncTaskWithPath(
          (done: (result: unknown) => void) => {
            settleAll(pending, done);
          },
          [],
          () => {
            runRound(round + 1);
          }
        );
        return;
      }
      // past the bound, the final pass queues what is pending
      for (let i = 0; i < pending.length; i++) {
        shareTask(pending[i]);
      }
      runFinal(round);
    } else if (hasHook) {
      // the trial ran without the hook, so its result, a failure included, does not count
      runFinal(round);
    } else {
      adopt(trial);
    }
  };
  runRound(1);
}
