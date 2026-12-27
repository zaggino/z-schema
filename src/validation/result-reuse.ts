import type { JsonSchemaInternal } from '../json-schema-versions.js';
import type { Report } from '../report.js';
import type { ZSchemaBase } from '../z-schema-base.js';

/** The result of validating one data value against one repeated subschema, with the state the result depends on. */
interface ResultMemoEntry {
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
type ResultMemo = Map<object, Map<unknown, ResultMemoEntry>>;

/**
 * The kinds of runs whose results differ for the same node and value: a run on the `unevaluated*` instance
 * (`Report.__$unevaluatedInstance`), one that `breakOnFirstError` had stopped at entry, and any other.
 */
type RunKind = 'full' | 'unevaluated' | 'stopped';

/**
 * The stored results of one validation, a memo for each kind of run.
 *
 * @internal
 */
export type StoredResults = Partial<Record<RunKind, ResultMemo>>;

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
  kind: RunKind;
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

/** Whether results may be reused or stored at all: a `customValidator` is called for every value. */
export function canReuse(ctx: ZSchemaBase): boolean {
  return typeof ctx.options.customValidator !== 'function';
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
 * the dynamic scope and recursive anchor stacks when the run read them. An invalid result is usable only in a
 * validity-only report, because any other report needs the details rebuilt.
 */
function isUsable(entry: ResultMemoEntry, report: Report, json: unknown, rootMeta: unknown): boolean {
  if (
    (!entry.valid && report.detailMode !== 'validity') ||
    (entry.depthLeft !== report.dataDepthLeft && typeof json === 'object' && json !== null) ||
    entry.rootMeta !== rootMeta
  ) {
    return false;
  }
  return (
    !entry.stackDependent ||
    (sameStack(entry.dynamicScope, report.__$dynamicScopeStack) &&
      sameStack(entry.recursiveAnchors, report.__$recursiveAnchorStack))
  );
}

/**
 * Applies an earlier result of `schema` for `json` to `report` and returns `undefined`. Without a usable one, returns the
 * state of `report` before the run, for `storeResult`.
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
  const entry = run.results?.[kind]?.get(schema)?.get(json);
  if (entry !== undefined && isUsable(entry, report, json, rootMeta)) {
    if (entry.stackDependent) {
      // an enclosing run that gets stored depends on the stacks too
      run.stackReads++;
    }
    if (!entry.valid) {
      report.addValidityFailure();
    }
    return undefined;
  }
  return {
    errors: report.errors.length,
    asyncTasks: report.asyncTasks.length,
    deferredTasks: deferredTaskCount(report),
    depthLeft: report.dataDepthLeft,
    kind,
    rootMeta,
    stackReads: run.stackReads,
    truncations: report.truncations,
  };
}

/** Whether results of `schema` are reused for `json`: the mark says whether that includes primitives. */
export function isRepeatedFor(schema: JsonSchemaInternal, json: unknown): boolean {
  const mark = schema.__$repeated;
  return mark !== undefined && (mark === 'all' || (typeof json === 'object' && json !== null));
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
  run.results ??= {};
  let memo = run.results[start.kind];
  if (memo === undefined) {
    memo = new Map();
    run.results[start.kind] = memo;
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
