import type { JsonSchemaAll, JsonSchemaInternal } from './json-schema-versions.js';
import type {
  BuildState,
  BuiltFastValidator,
  Check,
  DataDepthRun,
  FastValidator,
  KeywordCompiler,
} from './validation/fast-shared.js';
import type { ZSchemaBase } from './z-schema-base.js';

import { isInternalKey } from './json-schema.js';
import { markRepeatedNodes } from './schema-graph.js';
import {
  compileContains,
  compileItemKeywords,
  compileMaxItems,
  compileMinItems,
  compileUniqueItems,
} from './validation/array.js';
import { compileAllOf, compileAnyOf, compileIf, compileNot, compileOneOf } from './validation/combinators.js';
import { ALWAYS_FALSE, ALWAYS_TRUE, unsupported } from './validation/fast-shared.js';
import {
  compileExclusiveMaximum,
  compileExclusiveMinimum,
  compileMaximum,
  compileMinimum,
  compileMultipleOf,
} from './validation/numeric.js';
import { compileObjectKeywords } from './validation/object.js';
import { isResolvedLegacyTarget, walkLegacyRef } from './validation/ref.js';
import { isModernDraft, isValidationVocabularyEnabled } from './validation/shared.js';
import { SIZE_LIMITS } from './validation/size-limits.js';
import {
  compileContent,
  compileFormat,
  compileMaxLength,
  compileMinLength,
  compilePattern,
} from './validation/string.js';
import { compileConst, compileEnum, compileType } from './validation/type.js';
import { compileUnevaluatedItems, compileUnevaluatedProperties } from './validation/unevaluated.js';
import { resolveMaxDataDepth } from './z-schema-options.js';

export type { BuiltFastValidator, FastValidator } from './validation/fast-shared.js';
export { isFastValidatorDisabled } from './validation/fast-shared.js';

// ---------------------------------------------------------------------------
// $ref
// ---------------------------------------------------------------------------

// Modern drafts: the target and the node's sibling keywords both apply. Legacy drafts are handled in compileNode.
function compileRef(state: BuildState, node: JsonSchemaInternal, checks: Check[]): void {
  if (!isModernDraft(state.ctx.options.version)) {
    return; // legacy: an empty $ref is inert; a non-empty one never reaches the keyword loop
  }
  const target = node.__$refResolved;
  if (target === undefined) {
    unsupported();
  }
  const built = state.compileChild(target);
  if (built !== ALWAYS_TRUE) {
    checks.push(built);
  }
}

// ---------------------------------------------------------------------------
// keyword table
// ---------------------------------------------------------------------------

/** Keywords the interpreter treats as no-ops, or that a sibling keyword's compiler already covers. */
const ignored: KeywordCompiler = () => {
  // intentionally empty
};

/** Keywords the builder does not implement: a schema using one has no fast validator. */
const unsupportedKeyword: KeywordCompiler = () => unsupported();

/**
 * Every keyword of the schema type and how the builder treats it; the source of truth for what is supported.
 * Exhaustive on purpose: a keyword added to the schema type must be classified here. Keywords of one group share
 * a compiler, which `compileNode` runs once per node.
 */
const KEYWORD_COMPILERS: Record<keyof JsonSchemaAll, KeywordCompiler> = {
  // identifiers, annotations and containers that are never traversed
  id: ignored,
  $id: ignored,
  $schema: ignored,
  $anchor: ignored,
  $defs: ignored,
  definitions: ignored,
  $vocabulary: ignored,
  $dynamicAnchor: ignored,
  $recursiveAnchor: ignored,
  examples: ignored,
  title: ignored,
  description: ignored,
  default: ignored,
  // covered by their sibling keywords
  minContains: ignored,
  maxContains: ignored,
  then: ignored,
  else: ignored,
  // not implemented
  $dynamicRef: unsupportedKeyword,
  $recursiveRef: unsupportedKeyword,
  // implemented
  unevaluatedItems: compileUnevaluatedItems,
  unevaluatedProperties: compileUnevaluatedProperties,
  type: compileType,
  enum: compileEnum,
  const: compileConst,
  minimum: compileMinimum,
  maximum: compileMaximum,
  exclusiveMinimum: compileExclusiveMinimum,
  exclusiveMaximum: compileExclusiveMaximum,
  multipleOf: compileMultipleOf,
  minLength: compileMinLength,
  maxLength: compileMaxLength,
  pattern: compilePattern,
  format: compileFormat,
  minItems: compileMinItems,
  maxItems: compileMaxItems,
  uniqueItems: compileUniqueItems,
  items: compileItemKeywords,
  prefixItems: compileItemKeywords,
  additionalItems: compileItemKeywords,
  contains: compileContains,
  properties: compileObjectKeywords,
  patternProperties: compileObjectKeywords,
  additionalProperties: compileObjectKeywords,
  required: compileObjectKeywords,
  minProperties: compileObjectKeywords,
  maxProperties: compileObjectKeywords,
  dependencies: compileObjectKeywords,
  dependentRequired: compileObjectKeywords,
  dependentSchemas: compileObjectKeywords,
  propertyNames: compileObjectKeywords,
  allOf: compileAllOf,
  anyOf: compileAnyOf,
  oneOf: compileOneOf,
  not: compileNot,
  if: compileIf,
  $ref: compileRef,
  contentEncoding: compileContent,
  contentMediaType: compileContent,
};

function combine(checks: Check[]): FastValidator {
  const count = checks.length;
  if (count === 0) {
    return ALWAYS_TRUE;
  }
  if (count === 1) {
    return checks[0];
  }
  return (json) => {
    for (let i = 0; i < count; i++) {
      if (!checks[i](json)) {
        return false;
      }
    }
    return true;
  };
}

/** Build state of the driver: the keyword compilers' view plus the memo of compiled nodes. */
interface DriverState extends BuildState {
  readonly memo: Map<object, FastValidator>;
}

/**
 * Runs the check of a repeated subschema, or returns its earlier result for the same value, for an object or array
 * only at the same remaining data depth. Results live in `run.memo`, which holds them for one run only.
 */
function checkOnce(run: DataDepthRun, slot: { fn: FastValidator }, node: object, json: unknown): boolean {
  const known = run.memo?.get(node)?.get(json);
  const { left } = run;
  // a primitive has no nested levels, so the remaining depth does not change its result
  if (known !== undefined && (known.left === left || typeof json !== 'object' || json === null)) {
    return known.passed;
  }
  const passed = slot.fn(json);
  // read after the call: the first call's own recursion may have created the map
  let byData = run.memo?.get(node);
  if (byData === undefined) {
    byData = new Map();
    (run.memo ??= new Map()).set(node, byData);
  }
  // replaces an entry stored at another remaining depth
  byData.set(json, { left, passed });
  return passed;
}

/** Wraps the check of a repeated subschema so results are reused for the values its marks name (`schema-graph.ts`). */
function memoizeByData(run: DataDepthRun, slot: { fn: FastValidator }, node: JsonSchemaInternal): FastValidator {
  if (node.__$repeatedInPlace === true) {
    return (json) => checkOnce(run, slot, node, json);
  }
  return (json) => (typeof json === 'object' && json !== null ? checkOnce(run, slot, node, json) : slot.fn(json));
}

function compileNode(state: DriverState, node: unknown): FastValidator {
  if (node === true) {
    return ALWAYS_TRUE;
  }
  if (node === false) {
    return ALWAYS_FALSE;
  }
  if (typeof node !== 'object' || node === null || Array.isArray(node)) {
    return unsupported();
  }
  const schema = node as JsonSchemaInternal;
  const known = state.memo.get(schema);
  if (known !== undefined) {
    return known;
  }
  // Registered before descending so a recursive reference to this node terminates.
  const slot = { fn: ALWAYS_FALSE };
  const repeated = schema.__$repeated === true;
  const wrapper: FastValidator = repeated ? memoizeByData(state.depth, slot, schema) : (json) => slot.fn(json);
  state.memo.set(schema, wrapper);
  const finish = (built: FastValidator): FastValidator => {
    slot.fn = built;
    const result = repeated ? wrapper : built;
    state.memo.set(schema, result);
    return result;
  };

  // The interpreter evaluates the vocabulary per node against the validation's root schema.
  if (!isValidationVocabularyEnabled(schema, state.root, state.ctx.options.version)) {
    return unsupported();
  }

  if (schema.$ref && !isModernDraft(state.ctx.options.version)) {
    // siblings of a legacy $ref are ignored: only the final target of the chain is validated, and it must be a
    // resolved object (a hop limit, an unresolved or self reference and a boolean are rejected)
    const target = walkLegacyRef(schema);
    if (!isResolvedLegacyTarget(target)) {
      return unsupported();
    }
    return finish(state.compileChild(target));
  }

  const checks: Check[] = [];
  const compiled: KeywordCompiler[] = [];
  // keywords of one group share a compiler, run once; checks are ANDed and pure, so their order does not change the
  // result, only how soon a failing value is rejected
  const compileOnce = (compile: KeywordCompiler): void => {
    if (compile !== ignored && !compiled.includes(compile)) {
      compiled.push(compile);
      compile(state, schema, checks);
    }
  };
  // size limits are compiled before the other keywords of the node, so a value over a limit fails before the
  // checks that depend on its content (`maxProperties` compiles the object group, which runs its counts first)
  for (let i = 0; i < SIZE_LIMITS.length; i++) {
    if (schema[SIZE_LIMITS[i].keyword] !== undefined) {
      compileOnce(KEYWORD_COMPILERS[SIZE_LIMITS[i].keyword]);
    }
  }
  const keys = Object.keys(schema);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (isInternalKey(key) || !Object.hasOwn(KEYWORD_COMPILERS, key)) {
      continue; // internal bookkeeping, or an unknown keyword (ignored by the interpreter too)
    }
    // a node may declare only the root's own dialect (e.g. a remote schema stamped on compile)
    if (key === '$schema' && schema.$schema !== state.root.$schema) {
      return unsupported();
    }
    compileOnce(KEYWORD_COMPILERS[key as keyof JsonSchemaAll]);
  }
  return finish(combine(checks));
}

/**
 * Builds a boolean validator for a compiled, meta-validated schema, or returns `undefined` when the schema
 * uses anything the builder does not implement. For a schema it accepts, the result agrees with the
 * interpreter's validity for every input; it never produces error details. The caller sets `depth.left` to
 * `depth.limit` before each call of `check` and restores it afterwards (see `_fastAccepts`).
 * @param schema - The compiled schema root held by the compiled-schema cache.
 * @param ctx - The validator whose options the schema was compiled under. Options are read at build time,
 * except `assumeAdditional`, which is read on every call.
 */
export function buildFastValidator(schema: JsonSchemaInternal, ctx: ZSchemaBase): BuiltFastValidator | undefined {
  if (typeof ctx.options.customValidator === 'function') {
    return undefined;
  }
  const limit = resolveMaxDataDepth(ctx.options.maxDataDepth);
  const run: DataDepthRun = { left: limit, limit, memo: undefined };
  const state: DriverState = {
    ctx,
    root: schema,
    depth: run,
    notes: { customFormat: false, rechecks: false },
    memo: new Map<object, FastValidator>(),
    compileChild: (child) => compileNode(state, child),
  };
  try {
    markRepeatedNodes(schema, !isModernDraft(ctx.options.version));
    const built = compileNode(state, schema);
    // A collector would evaluate an impure (custom) check twice, where the interpreter reuses its first result.
    return state.notes.customFormat && state.notes.rechecks ? undefined : { check: built, depth: run };
  } catch {
    // The sentinel thrown by unsupported(), or anything unexpected (e.g. a stack overflow on a very deep
    // schema): either way there is no fast validator and the interpreter handles the schema.
    return undefined;
  }
}
