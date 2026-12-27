import type { JsonSchemaInternal } from '../json-schema-versions.js';
import type { ZSchemaBase } from '../z-schema-base.js';
import type { ResolvedAnchors } from './ref.js';

import { Report } from '../report.js';
import { DEFAULT_MAX_RECURSION_DEPTH } from '../utils/constants.js';
import { compileSchemaRegex } from '../utils/schema-regex.js';
import { isObject } from '../utils/what-is.js';
import { getCachedValidationResult } from './branch-verdicts.js';
import {
  anchorsHold,
  enteredScope,
  MAX_KEPT,
  replayAnchorReads,
  reportScope,
  resolvedAnchorsSince,
  resolveDynamicRef,
  resolveRecursiveRef,
} from './ref.js';

// ---------------------------------------------------------------------------
// collectEvaluated — unified traversal for unevaluatedItems / unevaluatedProperties
// ---------------------------------------------------------------------------

export const NO_KEYS: readonly string[] = Object.freeze([]);

/** A visit that depended on anchors, so it stands for later visits under the same anchors only. */
interface AnchoredVisit {
  readonly anchors: ResolvedAnchors;
  readonly depthErrors: number;
}

/** The number of depth errors a visit led to, or one entry for each set of anchors it was made under, oldest first. */
type Visit = number | AnchoredVisit[];

/** The state of one collection. A `contains` or branch check run during it starts its own. */
export interface Evaluation {
  readonly keys: Set<number | string>;
  /** The visits of each repeated node, by the depth they were made at. Created at the first such node. */
  visits: Map<object, Array<Visit | undefined>> | undefined;
  /** The number of `COLLECT_EVALUATED_DEPTH_EXCEEDED` errors so far. Compiled collectors defer instead of counting. */
  depthErrors: number;
}

export const startEvaluation = (): Evaluation => ({ keys: new Set(), visits: undefined, depthErrors: 0 });

/**
 * The visits of a repeated node so far. A second visit at the same depth and under the same anchors finds the same keys
 * and the same depth errors, and a visit that returned `true` has ended the collection, so only its errors have to be repeated.
 */
export function visitsOf(evaluation: Evaluation, node: object): Array<Visit | undefined> {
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
export function addLeadingIndices(evaluated: Set<number | string>, count: number, length: number): void {
  const len = Math.min(count, length);
  for (let i = 0; i < len; i++) {
    evaluated.add(i);
  }
}

/** The compiled `patternProperties` regexes of a node (patterns that fail to compile are skipped); `undefined` when it has none. */
export function compilePatternRegexes(patternProperties: unknown): RegExp[] | undefined {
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
export function addEvaluatedProperties(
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
 * This has a compiled twin (`collectorFor` and the functions it calls, in `unevaluated.ts`); any change here must be
 * mirrored there.
 * @param startsReport - Whether validation ran the node as the root of a sub-report, as it does the branches of
 * `anyOf`, `oneOf` and `if`.
 */
export function collectEvaluated(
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
    if (earlier.length === MAX_KEPT) {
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
            report.enterDataLevel();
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
