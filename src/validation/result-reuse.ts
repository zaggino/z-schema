import type { JsonSchemaInternal } from '../json-schema-versions.js';
import type { Report } from '../report.js';
import type { ZSchemaBase } from '../z-schema-base.js';

/**
 * The result of validating one data value against one repeated subschema, with the state the result
 * depends on.
 *
 * @internal
 */
export interface ResultMemoEntry {
  readonly depthLeft: number;
  /** The meta-schema of the root schema, which decides the vocabularies of nodes that declare none. */
  readonly rootMeta: unknown;
  /** Whether the run read the stacks below; when it did not, the result holds under any stacks. */
  readonly stackDependent: boolean;
  readonly dynamicScope: readonly JsonSchemaInternal[];
  readonly recursiveAnchors: readonly JsonSchemaInternal[];
  readonly valid: boolean;
}

/** Stored results by schema node and then by data value. */
export type ResultMemo = Map<object, Map<unknown, ResultMemoEntry>>;

/** The memos of `ValidationRun`. */
type MemoName = 'resultMemo' | 'unevaluatedMemo' | 'stoppedMemo';

/**
 * What a report held before a repeated node ran, to tell afterwards whether the run can be stored.
 *
 * @internal
 */
export interface RunStart {
  errors: number;
  asyncTasks: number;
  deferredTasks: number;
  depthLeft: number;
  memo: MemoName;
  rootMeta: unknown;
  stackReads: number;
  truncations: number;
}

const EMPTY_STACK: readonly JsonSchemaInternal[] = [];

function sameStack(a: readonly JsonSchemaInternal[], b: readonly JsonSchemaInternal[]): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

function deferredTaskCount(report: Report): number {
  return report.deferredAsyncTasks === undefined ? 0 : report.deferredAsyncTasks.length;
}

/**
 * The root schema's meta-schema as `validate` will see it: a node without its own one falls back to this. `entered` is
 * the node `validate` was called with, which becomes the root when the report has none: the holder of a legacy `$ref`,
 * else the repeated node itself.
 */
function rootMetaOf(report: Report, entered: JsonSchemaInternal): unknown {
  return (report.rootSchema ?? entered).__$schemaResolved;
}

/** Whether results may be reused or stored at all: a `customValidator` is called for every value. */
export function canReuse(ctx: ZSchemaBase): boolean {
  return typeof ctx.options.customValidator !== 'function';
}

/**
 * The memo for a run on `json` that starts now. A run that `breakOnFirstError` has stopped at entry checks only
 * references and the first keyword, so its results are kept apart. It collects no annotations, so for such a run it does
 * not matter whether `json` is the unevaluated instance.
 */
function memoFor(ctx: ZSchemaBase, report: Report, json: unknown): MemoName {
  if (ctx.options.breakOnFirstError && report.errors.length > 0) {
    return 'stoppedMemo';
  }
  return report.__$unevaluatedInstance === json ? 'unevaluatedMemo' : 'resultMemo';
}

/**
 * The earlier result for `json` at `schema` that `report` can use, when everything it depends on matches: the
 * remaining data depth (objects and arrays only, because a primitive has no nested levels), the kind of run (each has a
 * memo of its own, see `memoFor`), the root meta-schema, and the dynamic scope and recursive anchor stacks when the run
 * read them. An invalid result is usable only in a validity-only report, because any other report needs the details
 * rebuilt.
 */
export function findReusable(
  ctx: ZSchemaBase,
  report: Report,
  schema: JsonSchemaInternal,
  json: unknown,
  entered: JsonSchemaInternal
): ResultMemoEntry | undefined {
  const entry = report.run[memoFor(ctx, report, json)]?.get(schema)?.get(json);
  if (
    entry === undefined ||
    (!entry.valid && report.detailMode !== 'validity') ||
    (entry.depthLeft !== report.dataDepthLeft && typeof json === 'object' && json !== null) ||
    entry.rootMeta !== rootMetaOf(report, entered)
  ) {
    return undefined;
  }
  if (
    entry.stackDependent &&
    (!sameStack(entry.dynamicScope, report.__$dynamicScopeStack) ||
      !sameStack(entry.recursiveAnchors, report.__$recursiveAnchorStack))
  ) {
    return undefined;
  }
  return entry;
}

/** Whether results of `schema` are reused for `json`: the mark says whether that includes primitives. */
export function isRepeatedFor(schema: JsonSchemaInternal, json: unknown): boolean {
  const mark = schema.__$repeated;
  return mark !== undefined && (mark === 'all' || (typeof json === 'object' && json !== null));
}

/** Records the state of `report` before a repeated node runs. */
export function captureStart(ctx: ZSchemaBase, report: Report, json: unknown, entered: JsonSchemaInternal): RunStart {
  return {
    errors: report.errors.length,
    asyncTasks: report.asyncTasks.length,
    deferredTasks: deferredTaskCount(report),
    depthLeft: report.dataDepthLeft,
    memo: memoFor(ctx, report, json),
    rootMeta: rootMetaOf(report, entered),
    stackReads: report.run.stackReads,
    truncations: report.truncations,
  };
}

/**
 * Stores the result of a run that began at `start`, unless the run queued async tasks. A run without new errors is
 * stored as valid, but not when the report was truncated during it, because that can hide errors. A run with new errors
 * is stored as invalid, truncated or not, and only in a validity-only report: any other report needs the details
 * rebuilt. An earlier entry for the value is replaced: a run follows a missed lookup, or a nested run of the same node
 * stored first, and in both cases the newer result is correct for its own conditions.
 */
export function storeResult(report: Report, schema: JsonSchemaInternal, json: unknown, start: RunStart): void {
  if (report.asyncTasks.length !== start.asyncTasks || deferredTaskCount(report) !== start.deferredTasks) {
    return;
  }
  const valid = report.errors.length === start.errors && report.truncations === start.truncations;
  const storable = valid || (report.detailMode === 'validity' && report.errors.length > start.errors);
  if (!storable) {
    return;
  }
  const { run } = report;
  let memo = run[start.memo];
  if (memo === undefined) {
    memo = new Map();
    run[start.memo] = memo;
  }
  let byJson = memo.get(schema);
  if (byJson === undefined) {
    byJson = new Map();
    memo.set(schema, byJson);
  }
  const stackDependent = run.stackReads !== start.stackReads;
  byJson.set(json, {
    depthLeft: start.depthLeft,
    rootMeta: start.rootMeta,
    stackDependent,
    dynamicScope: stackDependent ? report.__$dynamicScopeStack.slice() : EMPTY_STACK,
    recursiveAnchors: stackDependent ? report.__$recursiveAnchorStack.slice() : EMPTY_STACK,
    valid,
  });
}
