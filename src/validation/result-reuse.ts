import type { JsonSchemaInternal } from '../json-schema-versions.js';
import type { Report } from '../report.js';
import type { ZSchemaBase } from '../z-schema-base.js';
import type { ResolvedAnchors } from './ref.js';

import { getId } from '../json-schema.js';
import { anchorsHold, replayAnchorReads, resolvedAnchorsSince, sameAnchors } from './ref.js';
import { stopsAtError } from './shared.js';

/** The result of validating one data value against one repeated subschema, with the state the result depends on. */
interface ResultMemoEntry {
  readonly depthLeft: number;
  /** The meta-schema of the root schema, which decides the vocabularies of nodes that declare none. */
  readonly rootMeta: unknown;
  /**
   * The anchor names the run resolved, with the anchors the stacks at its start gave them. `undefined` when it resolved
   * none: the result holds under any stacks.
   */
  readonly anchors: ResolvedAnchors | undefined;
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
 * The stored results of one validation by data location, a memo for each kind of run. The location matters with a
 * `customValidator` only, because the hook can read the path: the same value at two places is two calls. Without one,
 * everything is under `''`.
 *
 * @internal
 */
export type StoredResults = Map<string, MemosByKind>;

/**
 * What a report held before a repeated node ran, to tell afterwards whether the run can be stored.
 *
 * @internal
 */
export interface RunStart {
  /** `ValidationRun.built` before the run. */
  built: number;
  errors: number;
  asyncTasks: number;
  deferredTasks: number;
  depthLeft: number;
  kind: RunKind;
  /** The memos of the data location of the run. */
  memos: MemosByKind;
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
  if (stopsAtError(ctx, report)) {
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
  return entry.anchors === undefined || anchorsHold(report, entry.anchors, rootScope);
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

/**
 * The rule of `maxRepeatedChecks`, applied when a run ends: a run of a node that repeats earlier ones for a value is
 * counted, except for the first `FREE_REPEATS`, because failed values repeat a few times each and large invalid data
 * would otherwise reach the limit through its size. Past the limit the validation ends.
 *
 * A repeat that failed and whose details were built or left out is not counted, because the detail budget limits those.
 * That takes both a report that records details, as an error pushed by a `customValidator` builds none, and a finite
 * `maxErrors`, without which there is no detail budget.
 */
function countRepeat(report: Report, schema: JsonSchemaInternal, json: unknown, start: RunStart): void {
  const { run } = report;
  if (run.maxRepeatedChecks === Infinity) {
    return;
  }
  const { memos } = start;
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
    return;
  }
  // details of dropped branches alone do not make a run that passed one that failed
  const failed =
    report.truncations > start.truncations || (report.errors.length > start.errors && run.built > start.built);
  if (failed && report.detailMode !== 'validity' && run.limit !== Infinity) {
    return;
  }
  report.countRepeatedCheck();
}

/**
 * Applies an earlier result of `schema` for `json` to `report` and returns `undefined`. Without a usable one, returns
 * the state of `report` before the run that follows, for `finishRun`.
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
  const location = typeof ctx.options.customValidator === 'function' ? JSON.stringify(report.getFullDataPath()) : '';
  run.results ??= new Map();
  let memos = run.results.get(location);
  if (memos === undefined) {
    memos = {};
    run.results.set(location, memos);
  }
  const stored = memos[kind]?.get(schema)?.get(json);
  const entry = stored === undefined ? undefined : findUsable(stored, report, json, rootMeta, rootScope);
  if (entry !== undefined) {
    if (entry.anchors !== undefined) {
      // an enclosing run that gets stored depends on these names too
      replayAnchorReads(report, entry.anchors);
    }
    if (!entry.valid) {
      report.addValidityFailure();
    }
    return undefined;
  }
  return {
    built: run.built,
    errors: report.errors.length,
    asyncTasks: report.asyncTasks.length,
    deferredTasks: deferredTaskCount(report),
    depthLeft: report.dataDepthLeft,
    kind,
    memos,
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

/** Whether both results depend on the same conditions, so that only one of them is needed. */
function sameConditions(a: ResultMemoEntry, b: ResultMemoEntry): boolean {
  return a.depthLeft === b.depthLeft && a.rootMeta === b.rootMeta && sameAnchors(a.anchors, b.anchors);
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
  const { memos } = start;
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
    anchors: resolvedAnchorsSince(report, start.anchorReadCount, start.rootScope),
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

/** Counts a run that began at `start` towards `maxRepeatedChecks` and stores its result. */
export function finishRun(report: Report, schema: JsonSchemaInternal, json: unknown, start: RunStart): void {
  countRepeat(report, schema, json, start);
  storeResult(report, schema, json, start);
}
