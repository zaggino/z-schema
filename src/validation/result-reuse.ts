import type { JsonSchemaInternal } from '../json-schema-versions.js';
import type { Report } from '../report.js';
import type { ZSchemaBase } from '../z-schema-base.js';

import { getId } from '../json-schema.js';
import { findOuterAnchor } from './ref.js';

/** The result of validating one data value against one repeated subschema, with the state the result depends on. */
interface ResultMemoEntry {
  readonly depthLeft: number;
  /** The meta-schema of the root schema, which decides the vocabularies of nodes that declare none. */
  readonly rootMeta: unknown;
  /**
   * The anchor names the run resolved, each followed by the anchor the stacks at its start gave it. `undefined` when it
   * resolved none: the result holds under any stacks.
   */
  readonly anchors: ReadonlyArray<string | JsonSchemaInternal | undefined> | undefined;
  readonly valid: boolean;
}

/** How often a node may run again for one value before the repeats count towards `maxRepeatedChecks`. */
const FREE_REPEATS = 16;

/** The most results kept for one node and value, for different conditions. */
const MAX_ENTRIES = 8;

/** Stored results by schema node and then by data value; an array, oldest first, once there is a second one. */
type ResultMemo = Map<object, Map<unknown, ResultMemoEntry | ResultMemoEntry[]>>;

/**
 * The kinds of runs whose results differ for the same node and value: a run on the `unevaluated*` instance
 * (`Report.__$unevaluatedInstance`), one that `breakOnFirstError` had stopped at entry, and any other.
 */
type RunKind = 'full' | 'unevaluated' | 'stopped';

type MemosByKind = Partial<Record<RunKind, ResultMemo>> & {
  /** By schema node and then by data value, the number of runs of any kind, whether or not a result was stored. */
  runs?: Map<object, Map<unknown, number>>;
};

/**
 * The stored results of one validation, a memo for each kind of run. With a `customValidator` they are kept by data
 * location first, in `locations`, because the hook can read the path: the same value at two places is two calls.
 *
 * @internal
 */
export interface StoredResults extends MemosByKind {
  locations?: Map<string, MemosByKind>;
}

/**
 * What a report held before a repeated node ran, to tell afterwards whether the run can be stored.
 *
 * @internal
 */
export interface RunStart {
  /** Whether the run counts towards `maxRepeatedChecks`. */
  counted: boolean;
  /** `ValidationRun.built` before the run. */
  built: number;
  errors: number;
  asyncTasks: number;
  deferredTasks: number;
  depthLeft: number;
  kind: RunKind;
  /** The data location results are stored under; `undefined` without a `customValidator`. */
  location: string | undefined;
  rootMeta: unknown;
  anchorReadCount: number;
  /** The node the run makes a dynamic scope only because it is the root of its report. */
  rootScope: JsonSchemaInternal | undefined;
  truncations: number;
}

function deferredTaskCount(report: Report): number {
  return report.deferredAsyncTasks === undefined ? 0 : report.deferredAsyncTasks.length;
}

/**
 * The kind of the run on `json` that starts now. A stopped run checks only references and the first keyword. It collects
 * no annotations, so for such a run it does not matter whether `json` is the unevaluated instance.
 */
function runKind(ctx: ZSchemaBase, report: Report, json: unknown): RunKind {
  if (ctx.options.breakOnFirstError && report.errors.length > 0) {
    return 'stopped';
  }
  return report.__$unevaluatedInstance === json ? 'unevaluated' : 'full';
}

/**
 * Whether `report` can use the earlier result `entry` for `json`: everything it depends on has to match. That is the
 * remaining data depth (objects and arrays only, because a primitive has no nested levels), the root meta-schema, and
 * the anchors the stacks give to the names the run resolved. An invalid result is usable only in a validity-only report,
 * because any other report needs the details rebuilt.
 */
function isUsable(
  entry: ResultMemoEntry,
  report: Report,
  json: unknown,
  rootMeta: unknown,
  rootScope: JsonSchemaInternal | undefined
): boolean {
  if (
    (!entry.valid && report.detailMode !== 'validity') ||
    (entry.depthLeft !== report.dataDepthLeft && typeof json === 'object' && json !== null) ||
    entry.rootMeta !== rootMeta
  ) {
    return false;
  }
  const { anchors } = entry;
  if (anchors !== undefined) {
    for (let i = 0; i < anchors.length; i += 2) {
      if (findOuterAnchor(report, anchors[i] as string, rootScope) !== anchors[i + 1]) {
        return false;
      }
    }
  }
  return true;
}

/** The newest of the stored results that `report` can use. */
function findUsable(
  stored: ResultMemoEntry | ResultMemoEntry[],
  report: Report,
  json: unknown,
  rootMeta: unknown,
  rootScope: JsonSchemaInternal | undefined
): ResultMemoEntry | undefined {
  if (!Array.isArray(stored)) {
    return isUsable(stored, report, json, rootMeta, rootScope) ? stored : undefined;
  }
  for (let i = stored.length - 1; i >= 0; i--) {
    if (isUsable(stored[i], report, json, rootMeta, rootScope)) {
      return stored[i];
    }
  }
  return undefined;
}

/** The memos of `location`, or those of the whole validation without one; created on first use. */
function memosAt(report: Report, location: string | undefined): MemosByKind {
  const { run } = report;
  run.results ??= {};
  const { results } = run;
  if (location === undefined) {
    return results;
  }
  results.locations ??= new Map<string, MemosByKind>();
  const { locations } = results;
  let memos = locations.get(location);
  if (memos === undefined) {
    memos = {};
    locations.set(location, memos);
  }
  return memos;
}

/**
 * The rule of `maxRepeatedChecks`: a run of a node that repeats earlier ones for a value is charged, except for the
 * first `FREE_REPEATS`, because failed values repeat a few times each and large invalid data would otherwise reach the
 * limit through its size. Past the limit the validation ends. A charged run is refunded when it failed and its details
 * were built or left out, because the detail budget already limits those, unless `maxErrors` is `Infinity`.
 * Returns whether the run was charged.
 */
function chargeRepeat(
  report: Report,
  schema: JsonSchemaInternal,
  json: unknown,
  location: string | undefined
): boolean {
  const { run } = report;
  // `validate` returns at once for a spent report, so that is no run
  if (run.maxRepeatedChecks === Infinity || report.isSpent()) {
    return false;
  }
  const memos = memosAt(report, location);
  memos.runs ??= new Map<object, Map<unknown, number>>();
  const { runs } = memos;
  let byJson = runs.get(schema);
  if (byJson === undefined) {
    byJson = new Map();
    runs.set(schema, byJson);
  }
  const earlier = byJson.get(json) ?? 0;
  byJson.set(json, earlier + 1);
  if (earlier <= FREE_REPEATS) {
    return false;
  }
  if (++run.repeatedChecks > run.maxRepeatedChecks) {
    report.throwRepeatedChecksExceeded();
  }
  return true;
}

function refundRepeat(report: Report, start: RunStart): void {
  const truncated = report.truncations > start.truncations;
  if (
    start.counted &&
    // details of dropped branches alone do not make a run that passed one that failed
    (truncated || (report.errors.length > start.errors && report.run.built > start.built)) &&
    report.detailMode !== 'validity' &&
    report.run.limit !== Infinity
  ) {
    report.run.repeatedChecks--;
  }
}

/**
 * Applies an earlier result of `schema` for `json` to `report` and returns `undefined`. Without a usable one, counts the
 * run that follows towards `maxRepeatedChecks` and returns the state of `report` before it, for `finishRun`.
 *
 * The details that an earlier run built and dropped, as for a failed `anyOf` branch, are not built again and do not
 * count towards the detail budget of the validation.
 * @param entered - The node `validate` was called with, which becomes the root when the report has none: the holder of a
 * legacy `$ref`, else `schema` itself.
 */
export function reuseOrStart(
  ctx: ZSchemaBase,
  report: Report,
  schema: JsonSchemaInternal,
  json: unknown,
  entered: JsonSchemaInternal
): RunStart | undefined {
  const { run } = report;
  const kind = runKind(ctx, report, json);
  // as `validate` will see it: a node without its own meta-schema falls back to that of the root
  const rootMeta = (report.rootSchema ?? entered).__$schemaResolved;
  // `validate` adds the root of a report to the dynamic scopes when nothing else makes it one
  const rootScope =
    report.rootSchema === undefined && !entered.__$resourceRoot && typeof getId(entered) !== 'string'
      ? entered
      : undefined;
  const location =
    typeof ctx.options.customValidator === 'function' ? JSON.stringify(report.getFullDataPath()) : undefined;
  const memos = location === undefined ? run.results : run.results?.locations?.get(location);
  const stored = memos?.[kind]?.get(schema)?.get(json);
  const entry = stored === undefined ? undefined : findUsable(stored, report, json, rootMeta, rootScope);
  if (entry !== undefined) {
    const { anchors } = entry;
    if (anchors !== undefined) {
      // an enclosing run that gets stored depends on these names too
      for (let i = 0; i < anchors.length; i += 2) {
        report.recordAnchorRead(anchors[i] as string);
      }
    }
    if (!entry.valid) {
      report.addValidityFailure();
    }
    return undefined;
  }
  const counted = chargeRepeat(report, schema, json, location);
  run.anchorReads ??= new Map();
  return {
    counted,
    built: run.built,
    errors: report.errors.length,
    asyncTasks: report.asyncTasks.length,
    deferredTasks: deferredTaskCount(report),
    depthLeft: report.dataDepthLeft,
    kind,
    location,
    rootMeta,
    anchorReadCount: run.anchorReadCount,
    rootScope,
    truncations: report.truncations,
  };
}

/** Whether results of `schema` are reused for `json`: the mark says whether that includes primitives. */
export function isRepeatedFor(schema: JsonSchemaInternal, json: unknown): boolean {
  const mark = schema.__$repeated;
  return mark !== undefined && (mark === 'all' || (typeof json === 'object' && json !== null));
}

/** The names resolved since `start`, with the anchor the stacks of `report`, as they were at `start`, give each. */
function resolvedAnchors(report: Report, start: RunStart): ResultMemoEntry['anchors'] {
  const { anchorReads, anchorReadCount } = report.run;
  if (anchorReadCount === start.anchorReadCount) {
    return undefined;
  }
  const anchors: Array<string | JsonSchemaInternal | undefined> = [];
  for (const [name, readAt] of anchorReads!) {
    if (readAt > start.anchorReadCount) {
      anchors.push(name, findOuterAnchor(report, name, start.rootScope));
    }
  }
  return anchors;
}

/** Whether both results depend on the same conditions, so that only one of them is needed. */
function sameConditions(a: ResultMemoEntry, b: ResultMemoEntry): boolean {
  if (a.depthLeft !== b.depthLeft || a.rootMeta !== b.rootMeta || a.anchors?.length !== b.anchors?.length) {
    return false;
  }
  const length = a.anchors?.length ?? 0;
  for (let i = 0; i < length; i++) {
    if (a.anchors![i] !== b.anchors![i]) {
      return false;
    }
  }
  return true;
}

/**
 * Stores the result of a run that began at `start`, unless the run queued async tasks. A run without new errors is
 * stored as valid, but not when the report was truncated during it, because that can hide errors. A run with new errors
 * is stored as invalid, truncated or not, and only in a validity-only report: any other report needs the details
 * rebuilt. An earlier entry with the same conditions is replaced, as after a nested run of the same node. Past
 * `MAX_ENTRIES` sets of conditions, the oldest entry is dropped.
 */
function storeResult(report: Report, schema: JsonSchemaInternal, json: unknown, start: RunStart): void {
  if (report.asyncTasks.length !== start.asyncTasks || deferredTaskCount(report) !== start.deferredTasks) {
    return;
  }
  const valid = report.errors.length === start.errors && report.truncations === start.truncations;
  const storable = valid || (report.detailMode === 'validity' && report.errors.length > start.errors);
  if (!storable) {
    return;
  }
  const memos = memosAt(report, start.location);
  let memo = memos[start.kind];
  if (memo === undefined) {
    memo = new Map();
    memos[start.kind] = memo;
  }
  let byJson = memo.get(schema);
  if (byJson === undefined) {
    byJson = new Map();
    memo.set(schema, byJson);
  }
  const entry: ResultMemoEntry = {
    depthLeft: start.depthLeft,
    rootMeta: start.rootMeta,
    anchors: resolvedAnchors(report, start),
    valid,
  };
  const stored = byJson.get(json);
  if (stored === undefined) {
    byJson.set(json, entry);
  } else if (Array.isArray(stored)) {
    let same = stored.length - 1;
    while (same >= 0 && !sameConditions(stored[same], entry)) {
      same--;
    }
    if (same >= 0) {
      stored.splice(same, 1);
    } else if (stored.length === MAX_ENTRIES) {
      stored.shift();
    }
    stored.push(entry);
  } else {
    byJson.set(json, sameConditions(stored, entry) ? entry : [stored, entry]);
  }
}

/** Settles the repeat count of a run that began at `start` and stores its result. */
export function finishRun(report: Report, schema: JsonSchemaInternal, json: unknown, start: RunStart): void {
  refundRepeat(report, start);
  storeResult(report, schema, json, start);
}
