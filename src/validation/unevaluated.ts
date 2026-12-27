import type { JsonSchemaInternal } from '../json-schema-versions.js';
import type { ZSchemaBase } from '../z-schema-base.js';
import type { Evaluation } from './collect-evaluated.js';
import type { BuildState, Check, FastValidator } from './fast-shared.js';

import { Report } from '../report.js';
import { DEFAULT_MAX_RECURSION_DEPTH } from '../utils/constants.js';
import { isObject } from '../utils/what-is.js';
import {
  addEvaluatedProperties,
  addLeadingIndices,
  collectEvaluated,
  compilePatternRegexes,
  NO_KEYS,
  startEvaluation,
  visitsOf,
} from './collect-evaluated.js';
import { deferToInterpreter, isLimited, unsupported } from './fast-shared.js';
import { deferOrRunSync } from './shared.js';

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
        report.enterDataLevel();
        entered = true;
      }
      const subReport = Report.createSubReport(report, i);
      ctx._jsonValidate(subReport, unevalSchema, json[i]);
      if (subReport.errors.length > 0) {
        report.addError('ARRAY_UNEVALUATED_ITEMS', undefined, undefined, schema, 'unevaluatedItems');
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
        report.enterDataLevel();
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
