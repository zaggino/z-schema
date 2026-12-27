import type { FormatValidatorFn } from '../format-validators.js';
import type { JsonSchemaInternal } from '../json-schema-versions.js';
import type { ValidationLimits } from '../report.js';
import type { ZSchemaBase } from '../z-schema-base.js';

import { Report } from '../report.js';

/** Starts or joins one call of an async format and passes on its result. */
export type FormatTask = (done: (result: unknown) => void) => void;

/**
 * What is known about a format and a value: passed or not, what the format threw, or a task that is shared by the last
 * pass; `undefined` while a pass waits for it.
 */
export type FormatOutcome = boolean | { readonly thrown: unknown } | FormatTask | undefined;

interface PendingFormat {
  readonly byValue: Map<unknown, FormatOutcome>;
  readonly json: unknown;
  readonly task: FormatTask;
}

/**
 * Results of async formats, kept across the passes of one validation.
 *
 * @internal
 */
export interface FormatResults {
  readonly outcomes: Map<FormatValidatorFn, Map<unknown, FormatOutcome>>;
  /** What the current pass has to wait for; `undefined` in the last pass with a `customValidator`, which queues tasks. */
  pending: PendingFormat[] | undefined;
  /**
   * The content, as JSON, of each object or array when its outcomes were asked for; only with a `customValidator`, which
   * may change them in place. `undefined` for a value that JSON cannot hold.
   */
  readonly contents: Map<object, string | undefined> | undefined;
}

/** Runs every task and calls `done` once all of them have an outcome. */
function settleAll(pending: PendingFormat[], done: (result: unknown) => void): void {
  let left = pending.length;
  const settle = (entry: PendingFormat, outcome: FormatOutcome): void => {
    entry.byValue.set(entry.json, outcome);
    if (--left === 0) {
      done(undefined);
    }
  };
  for (let i = 0; i < pending.length; i++) {
    const entry = pending[i];
    try {
      entry.task((result) => {
        settle(entry, result === true);
      });
    } catch (error) {
      // counts only if a later pass still asks for the value
      settle(entry, { thrown: error });
    }
  }
}

function contentOf(value: object): string | undefined {
  try {
    return JSON.stringify(value);
  } catch {
    return undefined;
  }
}

/**
 * Notes the content of `json`. In the last pass, drops what is known about it when a `customValidator` has changed it
 * since, or may have.
 */
export function noteContent({ outcomes, contents, pending }: FormatResults, json: unknown): void {
  if (contents === undefined || typeof json !== 'object' || json === null) {
    return;
  }
  const content = contentOf(json);
  if (content !== undefined && content === contents.get(json)) {
    return;
  }
  contents.set(json, content);
  if (pending !== undefined) {
    // no hook has run yet
    return;
  }
  for (const byValue of outcomes.values()) {
    byValue.delete(json);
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

/**
 * Validates data against a schema with repeated subschemas while custom formats are registered. Queued as tasks, async
 * formats would leave no result to reuse, so they are settled first: a pass that meets an unsettled one is dropped and
 * run again once all of them have settled. A `customValidator` runs in the last pass only.
 */
export function validateSettlingFormats(
  ctx: ZSchemaBase,
  report: Report,
  schema: JsonSchemaInternal,
  json: unknown,
  limits: ValidationLimits
): void {
  const hasHook = typeof ctx.options.customValidator === 'function';
  const formats: FormatResults = { outcomes: new Map(), pending: [], contents: hasHook ? new Map() : undefined };
  let repeatedChecks = 0;

  const runPass = (): void => {
    // a report of its own, so nothing of a dropped pass stays behind
    const pass = new Report(report.options, report.validateOptions);
    pass.rootSchema = report.rootSchema;
    pass.json = report.json;
    pass.startDataValidation(limits, true);
    pass.run.formats = formats;
    pass.run.callHook = !hasHook;
    pass.run.repeatedChecks = repeatedChecks;
    let failure: { readonly error: unknown } | undefined;
    try {
      validateWith(ctx, pass, schema, json);
    } catch (error) {
      failure = { error };
    }
    ({ repeatedChecks } = pass.run);
    pass.endRun();
    if (failure !== undefined && repeatedChecks > limits.maxRepeatedChecks) {
      // the limit holds for all passes together
      throw failure.error;
    }
    const { pending } = formats;
    if (pending !== undefined && pending.length > 0) {
      // what the pass found or threw rests on guesses
      formats.pending = [];
      report.addAsyncTaskWithPath(
        (done: (result: unknown) => void) => {
          settleAll(pending, done);
        },
        [],
        runPass
      );
      return;
    }
    if (hasHook) {
      // the pass ran without the hook, so its result, a failure included, does not count
      formats.pending = undefined;
      report.startDataValidation(limits, true);
      report.run.formats = formats;
      report.run.repeatedChecks = repeatedChecks;
      validateWith(ctx, report, schema, json);
      return;
    }
    if (failure !== undefined) {
      throw failure.error;
    }
    // tasks of the schema phase may have added errors, which stay in front
    const { errors } = report;
    report.errors = errors.concat(pass.errors);
    report.errorCount += pass.errorCount;
    report.truncations += pass.truncations;
    report.commonErrorMessage = pass.commonErrorMessage;
  };
  runPass();
}
