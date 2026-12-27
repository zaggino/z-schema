import type { JsonSchemaInternal } from '../json-schema-versions.js';
import type { ZSchemaBase } from '../z-schema-base.js';
import type { BuildState, Check, FastValidator } from './fast-shared.js';
import type { ResolvedAnchors } from './ref.js';

import { Report } from '../report.js';
import { DEFAULT_MAX_RECURSION_DEPTH } from '../utils/constants.js';
import { compileSchemaRegex } from '../utils/schema-regex.js';
import { isObject } from '../utils/what-is.js';
import { getCachedValidationResult } from './branch-verdicts.js';
import { deferToInterpreter, isLimited, unsupported } from './fast-shared.js';
import {
  anchorsHold,
  enteredScope,
  replayAnchorReads,
  reportScope,
  resolvedAnchorsSince,
  resolveDynamicRef,
  resolveRecursiveRef,
} from './ref.js';
import { willBeDropped } from './settle-formats.js';
import { deferOrRunSync } from './shared.js';

// ---------------------------------------------------------------------------
// collectEvaluated — unified traversal for unevaluatedItems / unevaluatedProperties
// ---------------------------------------------------------------------------

const NO_KEYS: readonly string[] = Object.freeze([]);

/** A visit that depended on anchors, so it stands for later visits under the same anchors only. */
interface AnchoredVisit {
  readonly anchors: ResolvedAnchors;
  readonly depthErrors: number;
}

/** The most visits kept for one node and depth, for different anchors; each further one is a repeated check. */
const MAX_VISITS = 8;

/** The number of depth errors a visit led to, or one entry for each set of anchors it was made under, oldest first. */
type Visit = number | AnchoredVisit[];

/** The state of one collection. A `contains` or branch check run during it starts its own. */
interface Evaluation {
  readonly keys: Set<number | string>;
  /** The visits of each repeated node, by the depth they were made at. Created at the first such node. */
  visits: Map<object, Array<Visit | undefined>> | undefined;
  /** The number of `COLLECT_EVALUATED_DEPTH_EXCEEDED` errors so far. Compiled collectors defer instead of counting. */
  depthErrors: number;
}

const startEvaluation = (): Evaluation => ({ keys: new Set(), visits: undefined, depthErrors: 0 });

/**
 * The visits of a repeated node so far. A second visit at the same depth and under the same anchors finds the same keys
 * and the same depth errors, and a visit that returned `true` has ended the collection, so only its errors have to be repeated.
 */
function visitsOf(evaluation: Evaluation, node: object): Array<Visit | undefined> {
  evaluation.visits ??= new Map<object, Array<Visit | undefined>>();
  let ofNode = evaluation.visits.get(node);
  if (ofNode === undefined) {
    ofNode = [];
    evaluation.visits.set(node, ofNode);
  }
  return ofNode;
}

/** Reports the `count` depth errors of an earlier visit again, with the effect of that many `addError` calls. */
function repeatDepthErrors(report: Report, evaluation: Evaluation, depth: number, count: number): void {
  evaluation.depthErrors = Math.min(evaluation.depthErrors + count, Number.MAX_SAFE_INTEGER);
  const { run } = report;
  for (let i = 0; i < count; i++) {
    const { built } = run;
    const { errorCount } = report;
    report.addError('COLLECT_EVALUATED_DEPTH_EXCEEDED', [depth]);
    if (run.built === built) {
      // `excludeErrors` leaves this error out
      return;
    }
    if (report.errorCount === errorCount || report.detailMode === 'validity') {
      // no further detail is kept, so the other errors only count towards the detail budget
      run.built += count - i - 1;
      return;
    }
  }
}

/** Adds the first `min(count, length)` indices. */
function addLeadingIndices(evaluated: Set<number | string>, count: number, length: number): void {
  const len = Math.min(count, length);
  for (let i = 0; i < len; i++) {
    evaluated.add(i);
  }
}

/** The compiled `patternProperties` regexes of a node (patterns that fail to compile are skipped); `undefined` when it has none. */
function compilePatternRegexes(patternProperties: unknown): RegExp[] | undefined {
  if (!isObject(patternProperties)) {
    return undefined;
  }
  const patternRegexes: RegExp[] = [];
  const patterns = Object.keys(patternProperties);
  for (let pi = 0; pi < patterns.length; pi++) {
    const result = compileSchemaRegex(patterns[pi]);
    if (result.ok) {
      patternRegexes.push(result.value);
    }
  }
  return patternRegexes;
}

/**
 * Adds the property names that the `properties`, `patternProperties` and `additionalProperties` of one node evaluate.
 * `schemaProps` is the node's `properties` when it is an object, and `propKeys` its keys.
 */
function addEvaluatedProperties(
  evaluated: Set<number | string>,
  data: Record<string, unknown>,
  dataKeys: readonly string[],
  schemaProps: Record<string, unknown> | undefined,
  propKeys: readonly string[],
  patternRegexes: RegExp[] | undefined,
  hasAdditional: boolean
): void {
  // properties
  for (let i = 0; i < propKeys.length; i++) {
    const key = propKeys[i];
    if (Object.hasOwn(data, key)) {
      evaluated.add(key);
    }
  }

  // patternProperties
  if (patternRegexes !== undefined) {
    for (let pi = 0; pi < patternRegexes.length; pi++) {
      const regex = patternRegexes[pi];
      for (let i = 0; i < dataKeys.length; i++) {
        if (regex.test(dataKeys[i])) {
          evaluated.add(dataKeys[i]);
        }
      }
    }
  }

  // additionalProperties - evaluates all non-properties/non-patternProperties keys
  if (hasAdditional) {
    const hasProps = schemaProps !== undefined;
    for (let i = 0; i < dataKeys.length; i++) {
      const key = dataKeys[i];
      if (hasProps && Object.hasOwn(schemaProps, key)) {
        continue;
      }
      let matchedPattern = false;
      if (patternRegexes !== undefined) {
        for (let pi = 0; pi < patternRegexes.length; pi++) {
          if (patternRegexes[pi].test(key)) {
            matchedPattern = true;
            break;
          }
        }
      }
      if (matchedPattern) {
        continue;
      }
      evaluated.add(key);
    }
  }
}

/**
 * Collects the evaluated indices (items mode, `dataKeys === undefined`, `json` is the array) or property names
 * (properties mode, `dataKeys === Object.keys(json)`) of `currentSchema` and every applicator reachable from it into
 * `evaluation.keys`. Returns `true` when everything counts as evaluated (the keys are then irrelevant).
 *
 * This has a compiled twin (`collectorFor` and the functions it calls, further down); any change here must be
 * mirrored there.
 * @param startsReport - Whether validation ran the node as the root of a sub-report, as it does the branches of
 * `anyOf`, `oneOf` and `if`.
 */
function collectEvaluated(
  ctx: ZSchemaBase,
  report: Report,
  currentSchema: JsonSchemaInternal | boolean | undefined,
  json: unknown,
  dataKeys: string[] | undefined,
  evaluation: Evaluation,
  depth: number,
  startsReport = false
): boolean {
  if (!currentSchema || typeof currentSchema === 'boolean') {
    return false;
  }

  const maxDepth = ctx.options.maxRecursionDepth ?? DEFAULT_MAX_RECURSION_DEPTH;
  if (depth > maxDepth) {
    report.addError('COLLECT_EVALUATED_DEPTH_EXCEEDED', [depth]);
    evaluation.depthErrors++;
    return false;
  }
  if (currentSchema.__$repeated === undefined) {
    return report.run.tracksAnchors
      ? collectInScope(ctx, report, currentSchema, json, dataKeys, evaluation, depth, startsReport)
      : collectFromNode(ctx, report, currentSchema, json, dataKeys, evaluation, depth);
  }
  const rootScope = reportScope(currentSchema, startsReport);
  const visits = visitsOf(evaluation, currentSchema);
  const earlier = visits[depth];
  if (earlier !== undefined) {
    const count = typeof earlier === 'number' ? earlier : replayVisit(report, earlier, rootScope);
    if (count !== undefined) {
      // the depth grows by one per step, so every depth error names the first depth past the limit
      repeatDepthErrors(report, evaluation, Math.floor(maxDepth) + 1, count);
      return false;
    }
  }
  const before = evaluation.depthErrors;
  const { anchorReadCount } = report.run;
  const all = collectInScope(ctx, report, currentSchema, json, dataKeys, evaluation, depth, startsReport);
  const depthErrors = evaluation.depthErrors - before;
  const anchors = resolvedAnchorsSince(report, anchorReadCount, rootScope);
  if (anchors === undefined) {
    visits[depth] = depthErrors;
  } else if (Array.isArray(earlier)) {
    if (earlier.length === MAX_VISITS) {
      report.countRepeatedCheck();
      earlier.shift();
    }
    earlier.push({ anchors, depthErrors });
  } else {
    visits[depth] = [{ anchors, depthErrors }];
  }
  return all;
}

/** The depth errors of the visit made under the current anchors; `undefined` when there was none. */
function replayVisit(
  report: Report,
  visits: AnchoredVisit[],
  rootScope: JsonSchemaInternal | undefined
): number | undefined {
  for (let i = 0; i < visits.length; i++) {
    const { anchors, depthErrors } = visits[i];
    if (anchorsHold(report, anchors, rootScope)) {
      replayAnchorReads(report, anchors);
      return depthErrors;
    }
  }
  return undefined;
}

/**
 * {@link collectFromNode} with the dynamic scope and recursive anchor of the node entered, as `validate` enters them, so
 * references below it and the branch verdicts read there resolve as they did during validation.
 */
function collectInScope(
  ctx: ZSchemaBase,
  report: Report,
  currentSchema: JsonSchemaInternal,
  json: unknown,
  dataKeys: string[] | undefined,
  evaluation: Evaluation,
  depth: number,
  startsReport: boolean
): boolean {
  const scopes = report.__$dynamicScopeStack;
  const scope = enteredScope(currentSchema, startsReport);
  const pushedScope = scope !== undefined && scopes.at(-1) !== scope;
  if (pushedScope) {
    scopes.push(scope);
  }
  const pushedAnchor = currentSchema.$recursiveAnchor === true;
  if (pushedAnchor) {
    report.__$recursiveAnchorStack.push(currentSchema);
  }
  const all = collectFromNode(ctx, report, currentSchema, json, dataKeys, evaluation, depth);
  if (pushedAnchor) {
    report.__$recursiveAnchorStack.pop();
  }
  if (pushedScope) {
    scopes.pop();
  }
  return all;
}

/** The part of {@link collectEvaluated} that reads one node and descends into its applicators. */
function collectFromNode(
  ctx: ZSchemaBase,
  report: Report,
  currentSchema: JsonSchemaInternal,
  json: unknown,
  dataKeys: string[] | undefined,
  evaluation: Evaluation,
  depth: number
): boolean {
  const evaluated = evaluation.keys;

  // --- Mode-specific leaf collection ---
  if (dataKeys === undefined) {
    const jsonArr = json as unknown[];

    // prefixItems (2020-12 tuple)
    if (Array.isArray(currentSchema.prefixItems)) {
      addLeadingIndices(evaluated, currentSchema.prefixItems.length, jsonArr.length);
    }

    // items - can be array (2019-09 tuple) or schema (evaluates all)
    if (currentSchema.items !== undefined) {
      if (Array.isArray(currentSchema.items)) {
        addLeadingIndices(evaluated, currentSchema.items.length, jsonArr.length);
      } else if (currentSchema.items !== false) {
        return true;
      }
    }

    // additionalItems (2019-09) - when items is array form and additionalItems is present and not false
    if (
      currentSchema.additionalItems !== undefined &&
      currentSchema.additionalItems !== false &&
      Array.isArray(currentSchema.items)
    ) {
      return true;
    }

    // contains - evaluates specific indices that match the schema
    if (currentSchema.contains !== undefined) {
      // The data level below the array is entered at the first item that is validated (not served from the cache).
      let entered = false;
      for (let i = 0; i < jsonArr.length; i++) {
        let passed = getCachedValidationResult(report, currentSchema.contains, jsonArr[i]);
        if (passed === undefined) {
          if (!entered) {
            if (report.dataDepthLeft === 0) {
              report.exceedDataDepth();
              break;
            }
            report.dataDepthLeft--;
            entered = true;
          }
          const subReport = Report.createSubReport(report, i);
          ctx._jsonValidate(subReport, currentSchema.contains, jsonArr[i]);
          // An unsettled (async-pending) result is not a success. Applicators cache their result before the
          // deferred unevaluated* phase runs, so this fallback is a defensive path.
          passed = settledPass(subReport);
        }
        if (passed) {
          evaluated.add(i);
        }
      }
      if (entered) {
        report.dataDepthLeft++;
      }
    }

    // unevaluatedItems: true means all items evaluated
    if (currentSchema.unevaluatedItems === true) {
      return true;
    }
  } else {
    // properties mode
    const jsonData = json as Record<string, unknown>;
    const schemaProps: unknown = currentSchema.properties;
    const propsRecord = isObject(schemaProps) ? (schemaProps as Record<string, unknown>) : undefined;

    // properties, patternProperties (patterns are compiled once per node) and additionalProperties
    addEvaluatedProperties(
      evaluated,
      jsonData,
      dataKeys,
      propsRecord,
      propsRecord === undefined ? NO_KEYS : Object.keys(propsRecord),
      compilePatternRegexes(currentSchema.patternProperties),
      currentSchema.additionalProperties !== undefined
    );

    // dependentSchemas - only applies when the dependency key is present in the data
    const { dependentSchemas } = currentSchema;
    if (isObject(dependentSchemas)) {
      const depKeys = Object.keys(dependentSchemas);
      for (let i = 0; i < depKeys.length; i++) {
        const depKey = depKeys[i];
        if (
          Object.hasOwn(jsonData, depKey) &&
          collectEvaluated(
            ctx,
            report,
            (dependentSchemas as Record<string, JsonSchemaInternal | boolean>)[depKey],
            json,
            dataKeys,
            evaluation,
            depth + 1
          )
        ) {
          return true;
        }
      }
    }

    // unevaluatedProperties: true in a sub-schema means all props are evaluated
    if (currentSchema.unevaluatedProperties === true) {
      return true;
    }
  }

  // --- Shared combinator traversal ---

  // allOf
  if (Array.isArray(currentSchema.allOf)) {
    for (let i = 0; i < currentSchema.allOf.length; i++) {
      if (collectEvaluated(ctx, report, currentSchema.allOf[i], json, dataKeys, evaluation, depth + 1)) {
        return true;
      }
    }
  }

  // anyOf - only matching branches contribute
  if (Array.isArray(currentSchema.anyOf)) {
    for (let i = 0; i < currentSchema.anyOf.length; i++) {
      const subSchema = currentSchema.anyOf[i];
      let passed = getCachedValidationResult(report, subSchema, json);
      if (passed === undefined) {
        const subReport = Report.createSubReport(report);
        ctx._jsonValidate(subReport, subSchema, json);
        passed = settledPass(subReport);
      }
      if (passed && collectEvaluated(ctx, report, subSchema, json, dataKeys, evaluation, depth + 1, true)) {
        return true;
      }
    }
  }

  // oneOf - only matching branches contribute
  if (Array.isArray(currentSchema.oneOf)) {
    for (let i = 0; i < currentSchema.oneOf.length; i++) {
      const subSchema = currentSchema.oneOf[i];
      let passed = getCachedValidationResult(report, subSchema, json);
      if (passed === undefined) {
        const subReport = Report.createSubReport(report);
        ctx._jsonValidate(subReport, subSchema, json);
        passed = settledPass(subReport);
      }
      if (passed && collectEvaluated(ctx, report, subSchema, json, dataKeys, evaluation, depth + 1, true)) {
        return true;
      }
    }
  }

  // if/then/else
  if (currentSchema.if !== undefined) {
    let condPassed = getCachedValidationResult(report, currentSchema.if, json);
    if (condPassed === undefined) {
      const condReport = Report.createSubReport(report);
      ctx._jsonValidate(condReport, currentSchema.if, json);
      condPassed = settledPass(condReport);
    }
    if (condPassed) {
      if (collectEvaluated(ctx, report, currentSchema.if, json, dataKeys, evaluation, depth + 1, true)) {
        return true;
      }
      if (
        currentSchema.then !== undefined &&
        collectEvaluated(ctx, report, currentSchema.then, json, dataKeys, evaluation, depth + 1)
      ) {
        return true;
      }
    } else if (
      currentSchema.else !== undefined &&
      collectEvaluated(ctx, report, currentSchema.else, json, dataKeys, evaluation, depth + 1)
    ) {
      return true;
    }
  }

  // $ref resolved
  if (
    currentSchema.__$refResolved &&
    currentSchema.__$refResolved !== currentSchema &&
    collectEvaluated(ctx, report, currentSchema.__$refResolved, json, dataKeys, evaluation, depth + 1)
  ) {
    return true;
  }

  // $recursiveRef
  const recursiveTarget = currentSchema.__$recursiveRefResolved
    ? resolveRecursiveRef(currentSchema, report)
    : undefined;
  if (
    recursiveTarget &&
    recursiveTarget !== currentSchema &&
    collectEvaluated(ctx, report, recursiveTarget, json, dataKeys, evaluation, depth + 1)
  ) {
    return true;
  }

  // $dynamicRef
  const dynamicTarget = currentSchema.__$dynamicRefResolved ? resolveDynamicRef(currentSchema, report) : undefined;
  if (
    dynamicTarget &&
    dynamicTarget !== currentSchema &&
    collectEvaluated(ctx, report, dynamicTarget, json, dataKeys, evaluation, depth + 1)
  ) {
    return true;
  }

  return false;
}

/** A sub-report result counts as a pass only when it has neither errors nor unsettled async work. */
function settledPass(r: Report): boolean {
  return r.errors.length === 0 && r.asyncTasks.length === 0;
}

// ---------------------------------------------------------------------------
// unevaluatedItems
// ---------------------------------------------------------------------------

export function unevaluatedItemsValidator(ctx: ZSchemaBase, report: Report, schema: JsonSchemaInternal, json: unknown) {
  if (!Array.isArray(json)) {
    return;
  }

  // unevaluatedItems: true means all items are valid
  if (schema.unevaluatedItems === true) {
    return;
  }

  const unevalSchema = schema.unevaluatedItems;
  if (unevalSchema === undefined) {
    return;
  }

  // Snapshot the length: a customValidator may mutate the data while items are validated, and only the items
  // present when annotations were collected are checked.
  const { length } = json;
  if (length === 0) {
    return;
  }

  const evaluation = startEvaluation();
  const evaluatedItems = evaluation.keys;
  if (collectEvaluated(ctx, report, schema, json, undefined, evaluation, 0)) {
    return;
  }

  if (unevalSchema === false) {
    for (let i = 0; i < length; i++) {
      if (!evaluatedItems.has(i)) {
        report.addError('ARRAY_UNEVALUATED_ITEMS', undefined, undefined, schema, 'unevaluatedItems');
        return;
      }
    }
  } else {
    // unevaluatedItems as a schema — validate each unevaluated item against it
    // A sub-report that already has an error decides immediately, even with its own or earlier async work
    // pending: errors are never removed and only one error is ever emitted, so waiting cannot change the outcome.
    let pendingReports: Report[] | undefined;
    // The data level below the array is entered at the first item that is validated.
    let entered = false;
    for (let i = 0; i < length; i++) {
      if (evaluatedItems.has(i)) {
        continue;
      }
      if (!entered) {
        if (report.dataDepthLeft === 0) {
          report.exceedDataDepth();
          break;
        }
        report.dataDepthLeft--;
        entered = true;
      }
      const subReport = Report.createSubReport(report, i);
      ctx._jsonValidate(subReport, unevalSchema, json[i]);
      if (subReport.errors.length > 0) {
        report.addError('ARRAY_UNEVALUATED_ITEMS', undefined, undefined, schema, 'unevaluatedItems');
        if (willBeDropped(report.run)) {
          // look for formats in the other items too
          continue;
        }
        pendingReports = undefined;
        break;
      }
      if (subReport.asyncTasks.length > 0) {
        if (pendingReports === undefined) {
          pendingReports = [];
        }
        pendingReports.push(subReport);
      }
    }
    if (entered) {
      report.dataDepthLeft++;
    }
    if (pendingReports !== undefined) {
      const reports = pendingReports;
      deferOrRunSync(ctx, report, reports, () => {
        for (let i = 0; i < reports.length; i++) {
          if (reports[i].errors.length > 0) {
            report.addError('ARRAY_UNEVALUATED_ITEMS', undefined, undefined, schema, 'unevaluatedItems');
            break;
          }
        }
      });
    }
  }
}

// ---------------------------------------------------------------------------
// unevaluatedProperties
// ---------------------------------------------------------------------------

export function unevaluatedPropertiesValidator(
  ctx: ZSchemaBase,
  report: Report,
  schema: JsonSchemaInternal,
  json: unknown
) {
  if (!isObject(json)) {
    return;
  }

  // unevaluatedProperties: true means all properties are valid
  if (schema.unevaluatedProperties === true) {
    return;
  }

  // unevaluatedProperties: false or unevaluatedProperties: {schema} both need evaluation
  const unevalSchema = schema.unevaluatedProperties;
  if (unevalSchema === undefined) {
    return;
  }

  const allKeys = Object.keys(json);
  if (allKeys.length === 0) {
    return;
  }

  const evaluation = startEvaluation();
  const evaluatedProperties = evaluation.keys;
  if (collectEvaluated(ctx, report, schema, json, allKeys, evaluation, 0)) {
    return;
  }

  if (unevalSchema === false) {
    // The error message joins every unevaluated key, so the list is only built on this path.
    const unevaluatedKeys: string[] = [];
    for (let i = 0; i < allKeys.length; i++) {
      if (!evaluatedProperties.has(allKeys[i])) {
        unevaluatedKeys.push(allKeys[i]);
      }
    }
    if (unevaluatedKeys.length === 0) {
      return;
    }
    report.addError(
      'OBJECT_UNEVALUATED_PROPERTIES',
      [unevaluatedKeys.join(', ')],
      undefined,
      schema,
      'unevaluatedProperties'
    );
  } else {
    // unevaluatedProperties as a schema — validate each unevaluated key against it
    // Keys that already have an error report immediately (errors are never removed); only keys whose outcome
    // still depends on async work are decided later, so their errors may follow later keys' errors (see the
    // async error-order caveat in docs/features.md).
    let pendingReports: Report[] | undefined;
    let pendingKeys: string[] | undefined;
    // The data level below the object is entered at the first key that is validated.
    let entered = false;
    for (let i = 0; i < allKeys.length; i++) {
      const key = allKeys[i];
      if (evaluatedProperties.has(key)) {
        continue;
      }
      if (!entered) {
        if (report.dataDepthLeft === 0) {
          report.exceedDataDepth();
          break;
        }
        report.dataDepthLeft--;
        entered = true;
      }
      const subReport = Report.createSubReport(report, key);
      ctx._jsonValidate(subReport, unevalSchema, (json as Record<string, unknown>)[key]);
      if (subReport.errors.length > 0) {
        report.addError('OBJECT_UNEVALUATED_PROPERTIES', [key], undefined, schema, 'unevaluatedProperties');
      } else if (subReport.asyncTasks.length > 0) {
        if (pendingReports === undefined || pendingKeys === undefined) {
          pendingReports = [];
          pendingKeys = [];
        }
        pendingReports.push(subReport);
        pendingKeys.push(key);
      }
    }
    if (entered) {
      report.dataDepthLeft++;
    }
    if (pendingReports !== undefined && pendingKeys !== undefined) {
      const reports = pendingReports;
      const keys = pendingKeys;
      deferOrRunSync(ctx, report, reports, () => {
        for (let i = 0; i < reports.length; i++) {
          if (reports[i].errors.length > 0) {
            report.addError('OBJECT_UNEVALUATED_PROPERTIES', [keys[i]], undefined, schema, 'unevaluatedProperties');
          }
        }
      });
    }
  }
}

// ---------------------------------------------------------------------------
// Fast validator compilers
// ---------------------------------------------------------------------------

type EvaluatedMode = 'items' | 'properties';

/**
 * Build-time twin of one `collectEvaluated` visit; `true` means everything counts as evaluated. `keys` are the data's
 * property names in properties mode and are never read in items mode (`NO_KEYS` is passed there).
 */
type Collector = (json: unknown, keys: readonly string[], evaluation: Evaluation, depth: number) => boolean;

/** A boolean or missing sub-schema: contributes nothing. */
const NOTHING: Collector = () => false;

// Collectors are memoised per build and mode. A WeakMap keyed by the build state keeps the memo private to this module.
const collectorMemos = new WeakMap<BuildState, Record<EvaluatedMode, Map<object, Collector>>>();

function memoFor(state: BuildState): Record<EvaluatedMode, Map<object, Collector>> {
  let memo = collectorMemos.get(state);
  if (memo === undefined) {
    memo = { items: new Map<object, Collector>(), properties: new Map<object, Collector>() };
    collectorMemos.set(state, memo);
  }
  return memo;
}

function collectorFor(state: BuildState, node: unknown, mode: EvaluatedMode): Collector {
  if (!node || typeof node === 'boolean') {
    return NOTHING;
  }
  if (typeof node !== 'object' || Array.isArray(node)) {
    return unsupported();
  }
  const schema = node as JsonSchemaInternal;
  // The interpreter follows these through dynamic scope stacks, which the fast validator does not model.
  if (schema.$recursiveRef !== undefined || schema.$dynamicRef !== undefined) {
    return unsupported();
  }
  const memo = memoFor(state)[mode];
  const known = memo.get(schema);
  if (known !== undefined) {
    return known;
  }
  // Registered before descending so a $ref cycle terminates.
  const slot = { fn: NOTHING };
  memo.set(schema, (json, keys, evaluation, depth) => slot.fn(json, keys, evaluation, depth));

  const maxDepth = state.ctx.options.maxRecursionDepth ?? DEFAULT_MAX_RECURSION_DEPTH;
  const tail = compileTail(state, schema, mode);
  const built =
    mode === 'items'
      ? compileItemsCollector(state, schema, maxDepth, tail)
      : compilePropertiesCollector(state, schema, maxDepth, tail);
  // a visit past the depth limit throws, so a recorded one led to no depth errors
  const collect: Collector =
    schema.__$repeated === undefined
      ? built
      : (json, keys, evaluation, depth) => {
          const visits = visitsOf(evaluation, schema);
          if (visits[depth] !== undefined) {
            return false;
          }
          visits[depth] = 0;
          return built(json, keys, evaluation, depth);
        };
  slot.fn = collect;
  memo.set(schema, collect);
  return collect;
}

function compileItemsCollector(
  state: BuildState,
  node: JsonSchemaInternal,
  maxDepth: number,
  tail: Collector | undefined
): Collector {
  const prefixCount = Array.isArray(node.prefixItems) ? node.prefixItems.length : 0;
  let tupleCount = 0;
  let all = false;
  const { items } = node;
  if (items !== undefined) {
    if (Array.isArray(items)) {
      tupleCount = items.length;
      if (node.additionalItems !== undefined && node.additionalItems !== false) {
        all = true;
      }
    } else if (items !== false) {
      all = true;
    }
  }
  if (node.unevaluatedItems === true) {
    all = true;
  }
  const run = state.depth;
  if (all) {
    // Everything is evaluated: the contains pass (which the interpreter may still run first for
    // `unevaluatedItems: true`, without effect on the result) and the combinators cannot change that.
    if (node.contains !== undefined && isLimited(run)) {
      // that contains pass still enters the level below the array
      return (json, _keys, _evaluation, depth) => {
        if (depth > maxDepth || (run.left === 0 && (json as unknown[]).length > 0)) {
          deferToInterpreter();
        }
        return true;
      };
    }
    return (_json, _keys, _evaluation, depth) => {
      if (depth > maxDepth) {
        deferToInterpreter();
      }
      return true;
    };
  }
  const leading = prefixCount > tupleCount ? prefixCount : tupleCount;
  const containsCheck = node.contains === undefined ? undefined : state.compileChild(node.contains);
  if (containsCheck !== undefined) {
    state.notes.rechecks = true;
  }

  return (json, keys, evaluation, depth) => {
    if (depth > maxDepth) {
      deferToInterpreter();
    }
    const evaluated = evaluation.keys;
    const arr = json as unknown[];
    const { length } = arr;
    addLeadingIndices(evaluated, leading, length);
    if (containsCheck !== undefined && length > 0) {
      if (run.left === 0) {
        deferToInterpreter();
      }
      run.left--;
      for (let i = 0; i < length; i++) {
        if (containsCheck(arr[i])) {
          evaluated.add(i);
        }
      }
      run.left++;
    }
    return tail !== undefined && tail(json, keys, evaluation, depth);
  };
}

function compilePropertiesCollector(
  state: BuildState,
  node: JsonSchemaInternal,
  maxDepth: number,
  tail: Collector | undefined
): Collector {
  const rawProps: unknown = node.properties;
  const schemaProps = isObject(rawProps) ? (rawProps as Record<string, unknown>) : undefined;
  const propKeys = schemaProps === undefined ? NO_KEYS : Object.keys(schemaProps);
  const patternRegexes = compilePatternRegexes(node.patternProperties);
  const hasAdditional = node.additionalProperties !== undefined;

  const depKeys: string[] = [];
  const depCollectors: Collector[] = [];
  const rawDependents: unknown = node.dependentSchemas;
  if (isObject(rawDependents)) {
    const schemas = rawDependents as Record<string, unknown>;
    const names = Object.keys(schemas);
    for (let i = 0; i < names.length; i++) {
      const collect = collectorFor(state, schemas[names[i]], 'properties');
      if (collect !== NOTHING) {
        depKeys.push(names[i]);
        depCollectors.push(collect);
      }
    }
  }
  const unevaluatedTrue = node.unevaluatedProperties === true;

  return (json, keys, evaluation, depth) => {
    if (depth > maxDepth) {
      deferToInterpreter();
    }
    const data = json as Record<string, unknown>;

    addEvaluatedProperties(evaluation.keys, data, keys, schemaProps, propKeys, patternRegexes, hasAdditional);

    for (let i = 0; i < depKeys.length; i++) {
      if (Object.hasOwn(data, depKeys[i]) && depCollectors[i](json, keys, evaluation, depth + 1)) {
        return true;
      }
    }

    if (unevaluatedTrue) {
      return true;
    }
    return tail !== undefined && tail(json, keys, evaluation, depth);
  };
}

/** Collects the members of an `anyOf` / `oneOf` list that can contribute: each with its pass check and collector. */
function addBranches(
  state: BuildState,
  members: unknown,
  mode: EvaluatedMode,
  checks: FastValidator[],
  collectors: Collector[]
): void {
  if (!Array.isArray(members)) {
    return;
  }
  for (let i = 0; i < members.length; i++) {
    // compiled even when dropped below, so an unsupported member rejects the build
    const check = state.compileChild(members[i]);
    const collect = collectorFor(state, members[i], mode);
    if (collect !== NOTHING) {
      checks.push(check);
      collectors.push(collect);
    }
  }
}

/** The combinator and `$ref` traversal shared by both modes; `undefined` when the node has none. */
function compileTail(state: BuildState, node: JsonSchemaInternal, mode: EvaluatedMode): Collector | undefined {
  const allOf: Collector[] = [];
  if (Array.isArray(node.allOf)) {
    for (let i = 0; i < node.allOf.length; i++) {
      const collect = collectorFor(state, node.allOf[i], mode);
      if (collect !== NOTHING) {
        allOf.push(collect);
      }
    }
  }

  // anyOf, then oneOf: only members that pass contribute; a member whose collector is NOTHING (a boolean schema)
  // needs no pass check at run time
  const branchChecks: FastValidator[] = [];
  const branchCollectors: Collector[] = [];
  addBranches(state, node.anyOf, mode, branchChecks, branchCollectors);
  addBranches(state, node.oneOf, mode, branchChecks, branchCollectors);
  if (branchChecks.length > 0) {
    state.notes.rechecks = true;
  }

  let ifCheck: FastValidator | undefined;
  let ifCollector = NOTHING;
  let thenCollector = NOTHING;
  let elseCollector = NOTHING;
  if (node.if !== undefined) {
    // compiled even when dropped below, so an unsupported `if` rejects the build
    const check = state.compileChild(node.if);
    ifCollector = collectorFor(state, node.if, mode);
    thenCollector = collectorFor(state, node.then, mode);
    elseCollector = collectorFor(state, node.else, mode);
    if (ifCollector !== NOTHING || thenCollector !== NOTHING || elseCollector !== NOTHING) {
      ifCheck = check;
      state.notes.rechecks = true;
    }
  }

  const resolved = node.__$refResolved;
  const refCollector = resolved && resolved !== node ? collectorFor(state, resolved, mode) : NOTHING;

  if (allOf.length === 0 && branchChecks.length === 0 && ifCheck === undefined && refCollector === NOTHING) {
    return undefined;
  }

  return (json, keys, evaluation, depth) => {
    const next = depth + 1;
    for (let i = 0; i < allOf.length; i++) {
      if (allOf[i](json, keys, evaluation, next)) {
        return true;
      }
    }
    for (let i = 0; i < branchChecks.length; i++) {
      if (branchChecks[i](json) && branchCollectors[i](json, keys, evaluation, next)) {
        return true;
      }
    }
    if (ifCheck !== undefined) {
      if (ifCheck(json)) {
        if (ifCollector(json, keys, evaluation, next) || thenCollector(json, keys, evaluation, next)) {
          return true;
        }
      } else if (elseCollector(json, keys, evaluation, next)) {
        return true;
      }
    }
    return refCollector !== NOTHING && refCollector(json, keys, evaluation, next);
  };
}

/** Twin of {@link unevaluatedItemsValidator}. */
export function compileUnevaluatedItems(state: BuildState, node: JsonSchemaInternal, checks: Check[]): void {
  const keyword: unknown = node.unevaluatedItems;
  if (keyword === undefined || keyword === true) {
    return;
  }
  const unevaluated = keyword === false ? undefined : state.compileChild(keyword);
  const collect = collectorFor(state, node, 'items');
  const run = state.depth;

  checks.push((json) => {
    if (!Array.isArray(json)) {
      return true;
    }
    const { length } = json;
    if (length === 0) {
      return true;
    }
    const evaluation = startEvaluation();
    const evaluated = evaluation.keys;
    if (collect(json, NO_KEYS, evaluation, 0)) {
      return true;
    }
    // the level below the array is entered at the first item that is validated
    let entered = false;
    for (let i = 0; i < length; i++) {
      if (evaluated.has(i)) {
        continue;
      }
      if (unevaluated === undefined) {
        return false;
      }
      if (!entered) {
        if (run.left === 0) {
          deferToInterpreter();
        }
        run.left--;
        entered = true;
      }
      if (!unevaluated(json[i])) {
        run.left++;
        return false;
      }
    }
    if (entered) {
      run.left++;
    }
    return true;
  });
}

/** Twin of {@link unevaluatedPropertiesValidator}. */
export function compileUnevaluatedProperties(state: BuildState, node: JsonSchemaInternal, checks: Check[]): void {
  const keyword: unknown = node.unevaluatedProperties;
  if (keyword === undefined || keyword === true) {
    return;
  }
  const unevaluated = keyword === false ? undefined : state.compileChild(keyword);
  const collect = collectorFor(state, node, 'properties');
  const run = state.depth;

  checks.push((json) => {
    if (!isObject(json)) {
      return true;
    }
    const keys = Object.keys(json);
    if (keys.length === 0) {
      return true;
    }
    const evaluation = startEvaluation();
    const evaluated = evaluation.keys;
    if (collect(json, keys, evaluation, 0)) {
      return true;
    }
    // the level below the object is entered at the first key that is validated
    let entered = false;
    for (let i = 0; i < keys.length; i++) {
      if (evaluated.has(keys[i])) {
        continue;
      }
      if (unevaluated === undefined) {
        return false;
      }
      if (!entered) {
        if (run.left === 0) {
          deferToInterpreter();
        }
        run.left--;
        entered = true;
      }
      if (!unevaluated((json as Record<string, unknown>)[keys[i]])) {
        run.left++;
        return false;
      }
    }
    if (entered) {
      run.left++;
    }
    return true;
  });
}
