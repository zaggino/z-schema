import type { JsonSchemaInternal } from '../json-schema-versions.js';
import type { Report } from '../report.js';
import type { ZSchemaBase } from '../z-schema-base.js';

/**
 * The result of validating one data value against one repeated recursive subschema, with the state the result
 * depends on.
 *
 * @internal
 */
export interface ResultMemoEntry {
  readonly depthLeft: number;
  readonly unevaluated: boolean;
  /** The meta-schema of the root schema, which decides the vocabularies of nodes that declare none. */
  readonly rootMeta: unknown;
  /** Whether the run read the stacks below; when it did not, the result holds under any stacks. */
  readonly stackDependent: boolean;
  readonly dynamicScope: readonly JsonSchemaInternal[];
  readonly recursiveAnchors: readonly JsonSchemaInternal[];
  readonly valid: boolean;
  /** The entry for the same value with the opposite `unevaluated` state. */
  other: ResultMemoEntry | undefined;
}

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
  unevaluated: boolean;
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

/** The root schema's meta-schema as `validate` will see it: a node without its own one falls back to this. */
function rootMetaOf(report: Report, schema: JsonSchemaInternal): unknown {
  return (report.rootSchema ?? schema).__$schemaResolved;
}

/**
 * Whether a repeated node may reuse or store results in `report`. Not with a `customValidator`, which is called for
 * every value, and not when `breakOnFirstError` has already stopped the report at entry.
 */
export function canReuse(ctx: ZSchemaBase, report: Report): boolean {
  return (
    typeof ctx.options.customValidator !== 'function' && !(ctx.options.breakOnFirstError && report.errors.length > 0)
  );
}

/**
 * The earlier result for `json` at `schema` that `report` can use, when everything it depends on matches: the
 * remaining data depth (objects and arrays only, because a primitive has no nested levels), whether `json` is the
 * unevaluated instance, the root meta-schema, and the dynamic scope and recursive anchor stacks when the run read
 * them. An invalid result is usable only in a validity-only report, because
 * any other report needs the details rebuilt.
 */
export function findReusable(report: Report, schema: JsonSchemaInternal, json: unknown): ResultMemoEntry | undefined {
  let entry = report.run.resultMemo?.get(schema)?.get(json);
  if (entry !== undefined && entry.unevaluated !== (report.__$unevaluatedInstance === json)) {
    entry = entry.other;
  }
  if (
    entry === undefined ||
    (!entry.valid && report.detailMode !== 'validity') ||
    (entry.depthLeft !== report.dataDepthLeft && typeof json === 'object' && json !== null) ||
    entry.rootMeta !== rootMetaOf(report, schema)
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

/** Records the state of `report` before a repeated node runs. */
export function captureStart(report: Report, schema: JsonSchemaInternal, json: unknown): RunStart {
  return {
    errors: report.errors.length,
    asyncTasks: report.asyncTasks.length,
    deferredTasks: deferredTaskCount(report),
    depthLeft: report.dataDepthLeft,
    unevaluated: report.__$unevaluatedInstance === json,
    rootMeta: rootMetaOf(report, schema),
    stackReads: report.run.stackReads,
    truncations: report.truncations,
  };
}

/**
 * Stores the result of a run that began at `start`. Valid results are always stored. Invalid ones are stored only
 * in a validity-only report, because a report that keeps details needs them rebuilt. Nothing is stored when the run
 * queued async tasks or when the report was truncated during the run (it can hide errors). An entry for the same value
 * and `unevaluated` state is replaced: a run follows a missed lookup, or a nested run of the same node stored first,
 * and in both cases the newer result is correct for its own conditions.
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
  let byJson = report.run.resultMemo?.get(schema);
  if (byJson === undefined) {
    byJson = new Map();
    (report.run.resultMemo ??= new Map()).set(schema, byJson);
  }
  let other = byJson.get(json);
  if (other !== undefined) {
    if (other.unevaluated === start.unevaluated) {
      ({ other } = other);
    }
    // at most two entries stay reachable for one value
    if (other !== undefined) {
      other.other = undefined;
    }
  }
  const stackDependent = report.run.stackReads !== start.stackReads;
  byJson.set(json, {
    depthLeft: start.depthLeft,
    unevaluated: start.unevaluated,
    rootMeta: start.rootMeta,
    stackDependent,
    dynamicScope: stackDependent ? report.__$dynamicScopeStack.slice() : EMPTY_STACK,
    recursiveAnchors: stackDependent ? report.__$recursiveAnchorStack.slice() : EMPTY_STACK,
    valid,
    other,
  });
}
