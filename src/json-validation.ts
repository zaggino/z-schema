import type { JsonSchemaAll, JsonSchemaInternal } from './json-schema-versions.js';
import type { Report, SchemaErrorDetail } from './report.js';
import type { JsonValidatorFn } from './validation/shared.js';
import type { SizeLimit, SizeLimitFlags } from './validation/size-limits.js';
import type { ZSchemaBase } from './z-schema-base.js';
import type { ZSchemaOptions } from './z-schema-options.js';

import { getId } from './json-schema.js';
import { compileSchemaRegex } from './utils/schema-regex.js';
import { isObject, whatIs } from './utils/what-is.js';
import {
  additionalItemsValidator,
  containsValidator,
  itemsValidator,
  maxContainsValidator,
  maxItemsValidator,
  minContainsValidator,
  minItemsValidator,
  prefixItemsValidator,
  uniqueItemsValidator,
} from './validation/array.js';
import {
  allOfValidator,
  anyOfValidator,
  elseValidator,
  ifValidator,
  notValidator,
  oneOfValidator,
  thenValidator,
} from './validation/combinators.js';
import {
  exclusiveMaximumValidator,
  exclusiveMinimumValidator,
  maximumValidator,
  minimumValidator,
  multipleOfValidator,
} from './validation/numeric.js';
import {
  additionalPropertiesValidator,
  dependenciesValidator,
  dependentRequiredValidator,
  dependentSchemasValidator,
  maxPropertiesValidator,
  minPropertiesValidator,
  patternPropertiesValidator,
  propertiesValidator,
  propertyNamesValidator,
  requiredValidator,
} from './validation/object.js';
import { resolveDynamicRef, resolveRecursiveRef, walkLegacyRef } from './validation/ref.js';
import {
  deferUntilAsyncTasksComplete,
  runAfterPending,
  isModernDraft,
  isValidationVocabularyEnabled,
  honouredPrefixItems,
  VALIDATION_VOCAB_KEYWORDS,
} from './validation/shared.js';
import { exceededSizeLimit, sizeLimitFlags } from './validation/size-limits.js';
import {
  contentEncodingValidator,
  contentMediaTypeValidator,
  formatValidator,
  maxLengthValidator,
  minLengthValidator,
  patternValidator,
} from './validation/string.js';
import { constValidator, enumValidator, typeValidator } from './validation/type.js';
import { unevaluatedItemsValidator, unevaluatedPropertiesValidator } from './validation/unevaluated.js';

// ---------------------------------------------------------------------------
// definitions  (no-op)
// ---------------------------------------------------------------------------

function definitionsValidator() {
  /*report: Report, schema: JsonSchemaInternal, json: unknown*/
  // http://json-schema.org/latest/json-schema-validation.html#rfc.section.5.5.7.2
  // nothing to do here
}

// ---------------------------------------------------------------------------
// JsonValidators — keyword dispatch table
// ---------------------------------------------------------------------------

const noopValidator: JsonValidatorFn = () => {
  // intentional no-op: metadata keyword or handled elsewhere in the pipeline
};

/**
 * Counts every point where a result can depend on the dynamic scope or recursive anchor stacks: resolving a
 * `$recursiveRef` or `$dynamicRef`, collecting annotations for `unevaluated*`, and reusing a result that
 * depends on them. A run during which it did not change gives the same result under any stacks.
 */
let stackReads = 0;

export const JsonValidators: Record<keyof JsonSchemaAll, JsonValidatorFn> = {
  // no-op validators (metadata / handled elsewhere)
  id: noopValidator,
  $id: noopValidator,
  $ref: noopValidator,
  $schema: noopValidator,
  $dynamicAnchor: noopValidator,
  $dynamicRef: noopValidator,
  $anchor: noopValidator,
  $defs: noopValidator,
  $vocabulary: noopValidator,
  $recursiveAnchor: noopValidator,
  $recursiveRef: noopValidator,
  examples: noopValidator,
  title: noopValidator,
  description: noopValidator,
  default: noopValidator,

  // type validators
  type: typeValidator,
  enum: enumValidator,
  const: constValidator,

  // numeric validators
  multipleOf: multipleOfValidator,
  maximum: maximumValidator,
  exclusiveMaximum: exclusiveMaximumValidator,
  minimum: minimumValidator,
  exclusiveMinimum: exclusiveMinimumValidator,

  // string validators
  maxLength: maxLengthValidator,
  minLength: minLengthValidator,
  pattern: patternValidator,
  format: formatValidator,
  contentEncoding: contentEncodingValidator,
  contentMediaType: contentMediaTypeValidator,

  // array validators
  additionalItems: additionalItemsValidator,
  items: itemsValidator,
  prefixItems: prefixItemsValidator,
  maxItems: maxItemsValidator,
  minItems: minItemsValidator,
  uniqueItems: uniqueItemsValidator,
  contains: containsValidator,
  maxContains: maxContainsValidator,
  minContains: minContainsValidator,
  unevaluatedItems: (ctx, report, schema, json) => {
    stackReads++;
    unevaluatedItemsValidator(ctx, report, schema, json);
  },

  // object validators
  maxProperties: maxPropertiesValidator,
  minProperties: minPropertiesValidator,
  required: requiredValidator,
  additionalProperties: additionalPropertiesValidator,
  patternProperties: patternPropertiesValidator,
  properties: propertiesValidator,
  dependencies: dependenciesValidator,
  dependentSchemas: dependentSchemasValidator,
  dependentRequired: dependentRequiredValidator,
  propertyNames: propertyNamesValidator,
  unevaluatedProperties: (ctx, report, schema, json) => {
    stackReads++;
    unevaluatedPropertiesValidator(ctx, report, schema, json);
  },

  // combinator validators
  allOf: allOfValidator,
  anyOf: anyOfValidator,
  oneOf: oneOfValidator,
  not: notValidator,
  if: ifValidator,
  then: thenValidator,
  else: elseValidator,

  // misc
  definitions: definitionsValidator,
};

// ---------------------------------------------------------------------------
// keyword plan
// ---------------------------------------------------------------------------

/** Validators that never add errors or async tasks, so `validate()` can skip their keys entirely. */
const NOOP_VALIDATORS: ReadonlySet<JsonValidatorFn> = new Set<JsonValidatorFn>([
  noopValidator,
  definitionsValidator,
  itemsValidator,
  prefixItemsValidator,
  thenValidator,
  elseValidator,
  maxContainsValidator,
  minContainsValidator,
]);

/**
 * Per-schema-node dispatch plan, cached lazily on the node under {@link keywordPlanSymbol}.
 * Symbol keys are skipped by `Object.keys`, `for...in` and `JSON.stringify`, so the plan never leaks into clones or output.
 * @internal
 */
export interface KeywordPlan {
  /** `Object.keys(schema).length === 0` (raw count, includes internal keys). */
  readonly empty: boolean;
  /**
   * Keys of `schema` in original order that have a non-no-op validator. Internal `__$*` keys, unknown keywords and
   * no-op keywords (`$ref`, `items`, `then`, ...) are dropped, as is `type` when `schema.type` is truthy because it
   * is dispatched first. Dropping no-op keys is behavior-preserving: they never add errors or async tasks, so neither
   * results nor the point where `breakOnFirstError` stops change. Must be treated as read-only.
   */
  readonly keys: ReadonlyArray<keyof JsonSchemaAll>;
  /** `keys` contains `unevaluatedItems` or `unevaluatedProperties` (the only consumers of a lone `if` annotation). */
  readonly unevaluated: boolean;
  /** The size limits of the node that can gate other work; `undefined` for none (see `sizeLimitFlags`). */
  readonly sizeLimits: SizeLimitFlags | undefined;
  /** Value of {@link planEpoch} when the plan was built; a plan from an older epoch is stale. */
  readonly epoch: number;
  /** Lazily computed `keys` minus `VALIDATION_VOCAB_KEYWORDS`, used when the validation vocabulary is disabled. */
  keysVocabDisabled?: ReadonlyArray<keyof JsonSchemaAll>;
  /** Lazily computed `keys` minus the gated keywords of a size limit, indexed by `SizeLimit.index`. */
  keysOverLimit?: Array<ReadonlyArray<keyof JsonSchemaAll> | undefined>;
}

const keywordPlanSymbol: unique symbol = Symbol('z-schema.keywordPlan');

/**
 * Bumped after every `customValidator` call. A customValidator may add/remove keywords on already-compiled nodes,
 * so every plan stored before the last call is stale. Plans are also never read from or stored in the cache while
 * a customValidator is configured (see {@link planFor}).
 */
let planEpoch = 0;

type PlannedSchema = JsonSchemaInternal & { [keywordPlanSymbol]?: KeywordPlan };

/** `withSizeLimits` is false for the uncached plans built under a customValidator, which never skips (see `validate()`). */
function buildKeywordPlan(schema: JsonSchemaInternal, withSizeLimits: boolean): KeywordPlan {
  const all = Object.keys(schema) as Array<keyof JsonSchemaAll>;
  const skipType = !!schema.type;
  const keys: Array<keyof JsonSchemaAll> = [];
  let unevaluated = false;
  for (let i = 0; i < all.length; i++) {
    const key = all[i];
    const validator = Object.hasOwn(JsonValidators, key) ? JsonValidators[key] : undefined;
    if (!validator || NOOP_VALIDATORS.has(validator) || (skipType && key === 'type')) {
      continue;
    }
    keys.push(key);
    if (key === 'unevaluatedItems' || key === 'unevaluatedProperties') {
      unevaluated = true;
    }
  }
  return {
    empty: all.length === 0,
    keys,
    unevaluated,
    sizeLimits: withSizeLimits ? sizeLimitFlags(schema) : undefined,
    epoch: planEpoch,
  };
}

/**
 * Get (building and caching on first use) the keyword plan of a schema node.
 * Frozen/sealed schemas get a fresh plan on every call.
 * @internal
 */
export function getKeywordPlan(schema: JsonSchemaInternal): KeywordPlan {
  const planned = schema as PlannedSchema;
  let plan = planned[keywordPlanSymbol];
  if (plan === undefined || plan.epoch !== planEpoch) {
    plan = buildKeywordPlan(schema, true);
    if (Object.isExtensible(schema)) {
      Object.defineProperty(planned, keywordPlanSymbol, {
        value: plan,
        enumerable: false,
        configurable: true,
        writable: true,
      });
    }
  }
  return plan;
}

/**
 * Drop the cached keyword plan of a schema node. Must be called by any code that adds a validation
 * keyword to a schema node after it may have been used as a schema (e.g. schema-validator's
 * `assumeAdditional` / `noEmptyStrings` / `noEmptyArrays` / `noTypeless` rewrites).
 * @internal
 */
export function invalidateKeywordPlan(schema: JsonSchemaInternal): void {
  const planned = schema as PlannedSchema;
  if (planned[keywordPlanSymbol] !== undefined) {
    planned[keywordPlanSymbol] = undefined;
  }
}

/**
 * Plan for the node being validated. With a customValidator configured the hook may mutate compiled nodes at any
 * time, so use a fresh uncached plan (matches main, which re-read `Object.keys` on every visit).
 */
function planFor(ctx: ZSchemaBase, schema: JsonSchemaInternal): KeywordPlan {
  return typeof ctx.options.customValidator === 'function' ? buildKeywordPlan(schema, false) : getKeywordPlan(schema);
}

/** `keys` without the members of `excluded`, in order. Builds the lazily cached key lists of a plan. */
function keysWithout(
  keys: ReadonlyArray<keyof JsonSchemaAll>,
  excluded: ReadonlySet<keyof JsonSchemaAll>
): Array<keyof JsonSchemaAll> {
  const out: Array<keyof JsonSchemaAll> = [];
  for (let i = 0; i < keys.length; i++) {
    if (!excluded.has(keys[i])) {
      out.push(keys[i]);
    }
  }
  return out;
}

function getOverLimitKeys(plan: KeywordPlan, limit: SizeLimit): ReadonlyArray<keyof JsonSchemaAll> {
  const cache = plan.keysOverLimit ?? [];
  plan.keysOverLimit = cache;
  let filtered = cache[limit.index];
  if (filtered === undefined) {
    filtered = keysWithout(plan.keys, limit.gated);
    cache[limit.index] = filtered;
  }
  return filtered;
}

/**
 * Cold path: `breakOnFirstError` is set and errors already exist when the keyword loop starts (from a
 * `$ref`/`$recursiveRef`/`$dynamicRef` sibling or earlier in the report). Main checked the error state after
 * every key that has a validator (no-ops included), so it ran only the first validator-bearing key of its key list
 * and then broke. Reproduce that exactly, including a no-op first key running nothing.
 */
function runFirstKeyOnly(
  ctx: ZSchemaBase,
  report: Report,
  schema: JsonSchemaInternal,
  json: unknown,
  validationVocabularyEnabled: boolean
): void {
  const { version } = ctx.options;
  const is2019Plus = version === 'draft2019-09' || version === 'draft2020-12';
  let keys = Object.keys(schema) as Array<keyof JsonSchemaAll>;
  const dropped = new Set<string>();
  if (is2019Plus && schema.$ref !== undefined) {
    dropped.add('$ref');
  }
  if (is2019Plus && schema.$recursiveRef !== undefined) {
    dropped.add('$recursiveRef');
  }
  if (version === 'draft2020-12' && schema.$dynamicRef !== undefined) {
    dropped.add('$dynamicRef');
  }
  if (!validationVocabularyEnabled) {
    keys = keys.filter((k) => !VALIDATION_VOCAB_KEYWORDS.has(k));
  } else if (schema.type) {
    dropped.add('type');
  }
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (dropped.has(key) || key === 'unevaluatedItems' || key === 'unevaluatedProperties') {
      continue;
    }
    if (!Object.hasOwn(JsonValidators, key)) {
      continue;
    }
    const validator = JsonValidators[key];
    if (!NOOP_VALIDATORS.has(validator)) {
      validator(ctx, report, schema, json);
    }
    return;
  }
}

function getVocabDisabledKeys(plan: KeywordPlan): ReadonlyArray<keyof JsonSchemaAll> {
  let filtered = plan.keysVocabDisabled;
  if (filtered === undefined) {
    filtered = keysWithout(plan.keys, VALIDATION_VOCAB_KEYWORDS);
    plan.keysVocabDisabled = filtered;
  }
  return filtered;
}

// ---------------------------------------------------------------------------
// recurseArray
// ---------------------------------------------------------------------------

function recurseArray(ctx: ZSchemaBase, report: Report, schema: JsonSchemaInternal, json: unknown[]) {
  // http://json-schema.org/latest/json-schema-validation.html#rfc.section.8.2

  if (json.length === 0) {
    return;
  }

  const prefixItems = honouredPrefixItems(schema, ctx.options.version);

  // The count goes down for the loops below whether or not an item is validated; the limit is reached only when
  // one is. With nothing to validate it can be -1 for the length of the loops, where nothing reads it.
  if (report.dataDepthLeft === 0 && arrayDescends(schema, prefixItems)) {
    report.throwDataDepthExceeded();
  }
  report.dataDepthLeft--;
  if (prefixItems) {
    for (let idx = 0; idx < json.length; idx++) {
      if (idx < prefixItems.length) {
        report.path.push(idx);
        report.schemaPath.push('prefixItems', idx);
        validate(ctx, report, prefixItems[idx], json[idx]);
        report.schemaPath.pop();
        report.schemaPath.pop();
        report.path.pop();
      } else if (schema.items !== undefined && !Array.isArray(schema.items)) {
        report.path.push(idx);
        report.schemaPath.push('items');
        validate(ctx, report, schema.items, json[idx]);
        report.schemaPath.pop();
        report.path.pop();
      }
    }
  } else if (Array.isArray(schema.items)) {
    // If "items" is an array, this situation, the schema depends on the index:
    // if the index is less than, or equal to, the size of "items",
    // the child instance must be valid against the corresponding schema in the "items" array;
    // otherwise, it must be valid against the schema defined by "additionalItems".
    for (let idx = 0; idx < json.length; idx++) {
      // equal to doesn't make sense here
      if (idx < schema.items.length) {
        report.path.push(idx);
        report.schemaPath.push('items', idx);
        validate(ctx, report, schema.items[idx], json[idx]);
        report.schemaPath.pop();
        report.schemaPath.pop();
        report.path.pop();
      } else if (typeof schema.additionalItems === 'object') {
        // might be boolean, so check that it's an object
        report.path.push(idx);
        report.schemaPath.push('additionalItems');
        validate(ctx, report, schema.additionalItems, json[idx]);
        report.schemaPath.pop();
        report.path.pop();
      }
    }
  } else if (typeof schema.items === 'object' || typeof schema.items === 'boolean') {
    // If items is a schema, then the child instance must be valid against this schema,
    // regardless of its index, and regardless of the value of "additionalItems".
    for (let idx = 0; idx < json.length; idx++) {
      report.path.push(idx);
      // Track schema path for array items validation
      report.schemaPath.push('items');
      validate(ctx, report, schema.items, json[idx]);
      report.schemaPath.pop();
      report.path.pop();
    }
  }
  report.dataDepthLeft++;
}

// ---------------------------------------------------------------------------
// recurseObject
// ---------------------------------------------------------------------------

function recurseObject(
  ctx: ZSchemaBase,
  report: Report,
  schema: JsonSchemaInternal,
  json: Record<string, unknown>,
  jsonKeys: string[] | undefined
) {
  // http://json-schema.org/latest/json-schema-validation.html#rfc.section.8.3

  // If "additionalProperties" is absent, it is considered present with an empty schema as a value.
  // In addition, boolean value true is considered equivalent to an empty schema.
  // The empty schema: every value is valid against it, and validate() returns before running any keyword or the
  // customValidator hook, so no call is made for those keys (see the last step of the loop).
  const { additionalProperties } = schema;
  const checkAdditional =
    additionalProperties !== undefined && additionalProperties !== true && additionalProperties !== false;

  // p - The property set from "properties", fixed for the whole object: a customValidator may add or remove
  // properties while it is traversed.
  const p = schema.properties ? Object.keys(schema.properties) : undefined;

  // m - The property name of the child. Computed by validate() when a size limit already needed them.
  const keys = jsonKeys ?? Object.keys(json);

  // pp - The property set from "patternProperties". Elements of this set will be called regexes for convenience.
  // Precompile patternProperties regexes once before the per-key loop. `matches` / `schema` are per-key scratch
  // fields, reused across keys so that no array of matching schemas is allocated for every key.
  let ppCompiled:
    | Array<{
        key: string;
        re: RegExp;
        matches: boolean;
        schema: NonNullable<JsonSchemaInternal['patternProperties']>[string] | undefined;
      }>
    | undefined;
  if (schema.patternProperties) {
    ppCompiled = [];
    const pp = Object.keys(schema.patternProperties);
    for (let i = 0; i < pp.length; i++) {
      const r = compileSchemaRegex(pp[i]);
      if (r.ok) {
        ppCompiled.push({ key: pp[i], re: r.value, matches: false, schema: undefined });
      }
    }
  }
  const ppCount = ppCompiled === undefined ? 0 : ppCompiled.length;

  // The limit is reached only when a child would be validated: an additionalProperties schema, or a key that
  // "properties" names or a pattern matches. As in recurseArray, the count goes down for the loop either way.
  if (report.dataDepthLeft === 0 && keys.length > 0 && (checkAdditional || anyKeyHasSchema(keys, p, ppCompiled))) {
    report.throwDataDepthExceeded();
  }
  report.dataDepthLeft--;

  for (let k = 0; k < keys.length; k++) {
    const m = keys[k];
    const propertyValue = json[m];

    // Read every schema that applies to "m" before validating against any of them: validating one may run a
    // customValidator that replaces another, and the set must be the one present when the key was reached.

    // 1. If set "p" contains value "m", the corresponding schema in "properties" applies.
    const isProp = p !== undefined && p.includes(m);
    const propSchema = isProp ? schema.properties![m] : undefined;

    // 2. For each regex in "pp", if it matches "m" successfully, the corresponding schema in "patternProperties" applies.
    let matched = isProp;
    for (let i = 0; i < ppCount; i++) {
      const entry = ppCompiled![i];
      entry.matches = entry.re.test(m);
      if (entry.matches) {
        entry.schema = schema.patternProperties![entry.key];
        matched = true;
      }
    }

    // Instance property value must pass every schema that applies, each reported under its own keyword.
    if (isProp) {
      report.path.push(m);
      report.schemaPath.push('properties', m);
      validate(ctx, report, propSchema!, propertyValue);
      report.path.pop();
      report.schemaPath.pop();
      report.schemaPath.pop();
    }

    for (let i = 0; i < ppCount; i++) {
      const entry = ppCompiled![i];
      if (entry.matches) {
        report.path.push(m);
        report.schemaPath.push('patternProperties', entry.key);
        validate(ctx, report, entry.schema!, propertyValue);
        report.path.pop();
        report.schemaPath.pop();
        report.schemaPath.pop();
      }
    }

    // 3. The schema defined by "additionalProperties" applies if and only if nothing matched above.
    if (!matched) {
      if (checkAdditional) {
        report.path.push(m);
        report.schemaPath.push('additionalProperties');
        validate(ctx, report, additionalProperties, propertyValue);
        report.path.pop();
        report.schemaPath.pop();
      } else if (additionalProperties !== false) {
        // The skipped validate() against the empty schema did one observable thing: it reset the summary message,
        // which a customValidator run for an earlier key may have replaced.
        report.commonErrorMessage = 'JSON_OBJECT_VALIDATION_FAILED';
      }
    }
  }

  report.dataDepthLeft++;
}

/** Whether a schema applies to some item of a non-empty array, so a child of it is validated. Cold path. */
function arrayDescends(schema: JsonSchemaInternal, prefixItems: ReturnType<typeof honouredPrefixItems>): boolean {
  if (prefixItems) {
    return prefixItems.length > 0 || (schema.items !== undefined && !Array.isArray(schema.items));
  }
  if (Array.isArray(schema.items)) {
    return schema.items.length > 0 || typeof schema.additionalItems === 'object';
  }
  return typeof schema.items === 'object' || typeof schema.items === 'boolean';
}

/** Whether some key is named in `properties` or matches a pattern, so a child of it is validated. Cold path. */
function anyKeyHasSchema(
  keys: string[],
  p: string[] | undefined,
  ppCompiled: Array<{ re: RegExp }> | undefined
): boolean {
  for (let k = 0; k < keys.length; k++) {
    if (p !== undefined && p.includes(keys[k])) {
      return true;
    }
    if (ppCompiled !== undefined) {
      for (let i = 0; i < ppCompiled.length; i++) {
        if (ppCompiled[i].re.test(keys[k])) {
          return true;
        }
      }
    }
  }
  return false;
}

function runCustomValidator(
  ctx: ZSchemaBase,
  report: Report,
  schema: JsonSchemaInternal,
  json: unknown,
  hook: NonNullable<ZSchemaOptions['customValidator']>
): void {
  // customValidator may have been installed mid-validation, after this report started deferring
  if (report.deferErrors) {
    report.materializeErrors();
  }
  hook.call(ctx, report, schema, json);
  // the hook may have mutated compiled nodes: invalidate every plan stored so far
  planEpoch++;
}

/**
 * The node `validateRepeated` is running through `validate`: that one call skips the reuse check. Set right before
 * the call and cleared by it, so no other node sees it.
 */
let reuseBypass: JsonSchemaInternal | undefined;

/**
 * Detail stored in a validity-only report when an earlier invalid result is reused. Never shown: a validity-only
 * report's details are not adopted.
 */
const REUSED_INVALID_DETAIL = Object.freeze({
  message: 'JSON_OBJECT_VALIDATION_FAILED',
  code: 'JSON_OBJECT_VALIDATION_FAILED',
  params: [],
  path: '#/',
  schemaPath: [],
}) as unknown as SchemaErrorDetail;

const EMPTY_STACK: JsonSchemaInternal[] = [];

function sameStack(a: JsonSchemaInternal[], b: JsonSchemaInternal[]): boolean {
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

/**
 * Validates `json` against a schema node that several branches of a recursive schema can reach, reusing the result
 * of an earlier run of the same node on the same object. A result is reused only when everything it depends on
 * matches: the remaining data depth, whether the object is the unevaluated instance, and the dynamic scope and
 * recursive anchor stacks.
 */
function validateRepeated(ctx: ZSchemaBase, report: Report, schema: JsonSchemaInternal, json: object): boolean {
  let byJson = report.run.resultMemo?.get(schema);
  const entry = byJson?.get(json);
  if (
    entry !== undefined &&
    entry.depthLeft === report.dataDepthLeft &&
    entry.unevaluated === (report.__$unevaluatedInstance === json) &&
    (!entry.stackDependent ||
      (sameStack(entry.dynamicScope, report.__$dynamicScopeStack) &&
        sameStack(entry.recursiveAnchors, report.__$recursiveAnchorStack)))
  ) {
    if (entry.stackDependent) {
      stackReads++;
    }
    if (entry.valid) {
      return true;
    }
    if (report.validityOnly) {
      report.errors.push(REUSED_INVALID_DETAIL);
      report.errorCount++;
      return false;
    }
    // An invalid result in a report that keeps details runs again, and is not stored again.
    return runRepeatedNode(ctx, report, schema, json);
  }

  const errorsBefore = report.errors.length;
  const asyncBefore = report.asyncTasks.length;
  const deferredBefore = report.deferredAsyncTasks === undefined ? 0 : report.deferredAsyncTasks.length;
  const depthLeft = report.dataDepthLeft;
  const unevaluated = report.__$unevaluatedInstance === json;
  const stackReadsBefore = stackReads;
  const result = runRepeatedNode(ctx, report, schema, json);

  if (
    report.asyncTasks.length !== asyncBefore ||
    (report.deferredAsyncTasks === undefined ? 0 : report.deferredAsyncTasks.length) !== deferredBefore ||
    entry !== undefined
  ) {
    return result;
  }
  // A report that was already truncated, or became so during the run, can hide errors the run found: it says
  // nothing about validity.
  const valid = report.errors.length === errorsBefore && !report.errorsTruncated;
  if (valid || (report.validityOnly && report.errors.length > errorsBefore)) {
    if (byJson === undefined) {
      byJson = new Map();
      (report.run.resultMemo ??= new Map()).set(schema, byJson);
    }
    const stackDependent = stackReads !== stackReadsBefore;
    byJson.set(json, {
      depthLeft,
      unevaluated,
      stackDependent,
      dynamicScope: stackDependent ? report.__$dynamicScopeStack.slice() : EMPTY_STACK,
      recursiveAnchors: stackDependent ? report.__$recursiveAnchorStack.slice() : EMPTY_STACK,
      valid,
    });
  }
  return result;
}

function runRepeatedNode(ctx: ZSchemaBase, report: Report, schema: JsonSchemaInternal, json: object): boolean {
  reuseBypass = schema;
  return validate(ctx, report, schema, json);
}

// ---------------------------------------------------------------------------
// validate — main entry point
// ---------------------------------------------------------------------------

export function validate(
  ctx: ZSchemaBase,
  report: Report,
  schema: boolean | JsonSchemaInternal,
  json: unknown
): boolean {
  report.commonErrorMessage = 'JSON_OBJECT_VALIDATION_FAILED';

  if (schema === true) {
    return true;
  }

  if (schema === false) {
    report.addError('SCHEMA_IS_FALSE', [], undefined, schema);
    return false;
  }

  // check if schema is an object
  if (!isObject(schema)) {
    report.addError('SCHEMA_NOT_AN_OBJECT', [whatIs(schema)], undefined, schema);
    return false;
  }

  // The report already has an error and the validation has built as many error details as it may (see
  // `Report.isSpent`): nothing found from here on changes the result.
  if (report.isSpent()) {
    report.errorsTruncated = true;
    return false;
  }

  // The data type is tested first: most nodes validate primitives, and the mark is absent on most schema objects.
  if (typeof json === 'object' && json !== null && schema.__$repeated === true) {
    if (reuseBypass === schema) {
      reuseBypass = undefined;
    } else if (
      typeof ctx.options.customValidator !== 'function' &&
      !(ctx.options.breakOnFirstError && report.errors.length > 0)
    ) {
      return validateRepeated(ctx, report, schema, json);
    }
  }

  // check if schema is empty, everything is valid against empty schema
  let plan = planFor(ctx, schema);
  if (plan.empty) {
    return true;
  }
  const asyncTasksBefore = report.asyncTasks.length;
  // While this node is traversed, a lone `if` at this same instance must record its annotation.
  // Child instances get their own value, so the scope is keyed by instance identity.
  const unevaluatedScoped = plan.unevaluated;
  const prevUnevaluatedInstance = report.__$unevaluatedInstance;
  if (unevaluatedScoped) {
    report.__$unevaluatedInstance = json;
  }

  // this method can be called recursively, so we need to remember our root
  let isRoot = false;
  if (!report.rootSchema) {
    report.rootSchema = schema;
    isRoot = true;
  }

  const recursiveAnchorStack = report.__$recursiveAnchorStack;
  const dynamicScopeStack = report.__$dynamicScopeStack;
  let pushedRecursiveAnchor = false;
  let pushedDynamicScope = false;
  const schemaId = getId(schema);
  const schemaResourceRoot = schema.__$resourceRoot;
  const dynamicScopeEntry = schemaResourceRoot || (isRoot || typeof schemaId === 'string' ? schema : undefined);
  if (dynamicScopeEntry && dynamicScopeStack.at(-1) !== dynamicScopeEntry) {
    dynamicScopeStack.push(dynamicScopeEntry);
    pushedDynamicScope = true;
  }
  if (schema.$recursiveAnchor === true) {
    recursiveAnchorStack.push(schema);
    pushedRecursiveAnchor = true;
  }

  // the legacy $ref branch resets the schema path; the caller's path is restored on every exit
  let savedSchemaPath: Array<string | number> | undefined;

  // follow schema.$ref keys
  if (schema.$ref !== undefined) {
    const applySiblingKeywordsWithRef = isModernDraft(ctx.options.version);

    if (applySiblingKeywordsWithRef) {
      if (schema.__$refResolved) {
        validate(ctx, report, schema.__$refResolved, json);
      } else {
        report.addError('REF_UNRESOLVED', [schema.$ref], undefined, schema);
      }
    } else {
      const target = walkLegacyRef(schema);
      if (target === undefined) {
        throw new Error('Circular dependency by $ref references!');
      }
      if (target !== schema) {
        schema = target as JsonSchemaInternal;
        plan = planFor(ctx, schema);
      }
      if (schema.$ref && !schema.__$refResolved) {
        report.addError('REF_UNRESOLVED', [schema.$ref], undefined, schema);
      }
      // Reset schema path for referenced schema - paths are relative to the referenced schema
      savedSchemaPath = report.schemaPath;
      report.schemaPath = [];
    }
  }

  // follow schema.$recursiveRef keys
  if (schema.$recursiveRef !== undefined) {
    stackReads++;
    const applySiblingKeywordsWithRecursiveRef = isModernDraft(ctx.options.version);

    if (applySiblingKeywordsWithRecursiveRef) {
      const recursiveRefTarget = resolveRecursiveRef(schema, recursiveAnchorStack);

      if (recursiveRefTarget) {
        validate(ctx, report, recursiveRefTarget, json);
      } else {
        report.addError('REF_UNRESOLVED', [schema.$recursiveRef], undefined, schema);
      }
    }
  }

  // follow schema.$dynamicRef keys
  if (schema.$dynamicRef !== undefined) {
    stackReads++;
    const applySiblingKeywordsWithDynamicRef = ctx.options.version === 'draft2020-12';

    if (applySiblingKeywordsWithDynamicRef) {
      const dynamicRefTarget = resolveDynamicRef(schema, dynamicScopeStack);

      if (dynamicRefTarget === undefined) {
        report.addError('REF_UNRESOLVED', [schema.$dynamicRef], undefined, schema);
      } else {
        validate(ctx, report, dynamicRefTarget, json);
      }
    }
  }

  const validationVocabularyEnabled = isValidationVocabularyEnabled(schema, report.rootSchema, ctx.options.version);
  let keys = validationVocabularyEnabled ? plan.keys : getVocabDisabledKeys(plan);

  // type checking first
  if (validationVocabularyEnabled && schema.type) {
    report.schemaPath.push('type');
    JsonValidators.type(ctx, report, schema, json);
    report.schemaPath.pop();
    if (report.errors.length && ctx.options.breakOnFirstError) {
      if (savedSchemaPath !== undefined) {
        report.schemaPath = savedSchemaPath;
      }
      if (pushedRecursiveAnchor) {
        recursiveAnchorStack.pop();
      }
      if (pushedDynamicScope) {
        dynamicScopeStack.pop();
      }
      if (unevaluatedScoped) {
        report.__$unevaluatedInstance = prevUnevaluatedInstance;
      }
      return false;
    }
  }

  // now iterate all the keys in schema and execute validation methods
  // Defer unevaluatedItems/unevaluatedProperties to run after other validators,
  // so combinator validation results are cached and available for annotation collection
  let deferredUnevaluatedKeys: Array<keyof JsonSchemaAll> | undefined;
  // Captured once; consumed (set to undefined) when chained after a deferred unevaluated* check.
  let hook = typeof ctx.options.customValidator === 'function' ? ctx.options.customValidator : undefined;
  const exactStop = ctx.options.breakOnFirstError && report.errors.length > 0;
  // A value over a size limit of the node skips the content checks and the child validation of the node. Not with a
  // customValidator: it may change the value while the node is validated, so the size comparison made before the
  // keywords run may no longer hold.
  let overLimit = false;
  // Object.keys of an object value, computed once for the maxProperties comparison and the property traversal; only
  // without a customValidator, the one thing that may change the object in between
  let objectKeys: string[] | undefined;
  if (
    plan.sizeLimits !== undefined &&
    validationVocabularyEnabled &&
    !exactStop &&
    hook === undefined &&
    ctx.options.sizeLimitsFirst !== false
  ) {
    if (plan.sizeLimits.object && isObject(json)) {
      objectKeys = Object.keys(json);
    }
    const limit = exceededSizeLimit(ctx.validateOptions, schema, json, plan.sizeLimits, objectKeys);
    if (limit !== undefined) {
      keys = getOverLimitKeys(plan, limit);
      overLimit = true;
    }
  }
  if (exactStop) {
    runFirstKeyOnly(ctx, report, schema, json, validationVocabularyEnabled);
  }
  const loopEnd = exactStop ? 0 : keys.length;
  for (let i = 0; i < loopEnd; i++) {
    const key = keys[i];
    if (key === 'unevaluatedItems' || key === 'unevaluatedProperties') {
      if (deferredUnevaluatedKeys === undefined) {
        deferredUnevaluatedKeys = [key];
      } else {
        deferredUnevaluatedKeys.push(key);
      }
      continue;
    }
    // every key in the plan has a non-no-op validator
    JsonValidators[key](ctx, report, schema, json);
    if (report.errors.length && ctx.options.breakOnFirstError) {
      break;
    }
    if (i < loopEnd - 1 && report.isSpent()) {
      report.errorsTruncated = true;
      break;
    }
  }

  // Run unevaluated* validators after all others have cached their combinator results.
  // If this node's applicators queued async tasks, the check is deferred until they complete.
  if (deferredUnevaluatedKeys !== undefined && !(report.errors.length > 0 && ctx.options.breakOnFirstError)) {
    const unevaluatedKeys = deferredUnevaluatedKeys;
    if (report.asyncTasks.length > asyncTasksBefore) {
      // The hook is chained after this decision: it may queue more async work (an async unevaluated* schema),
      // and the hook must see its result.
      const chained = hook;
      hook = undefined;
      deferUntilAsyncTasksComplete(ctx, report, () => {
        const before = report.asyncTasks.length;
        validateUnevaluated(ctx, report, schema, json, unevaluatedKeys);
        if (chained !== undefined) {
          runAfterPending(ctx, report, before, () => {
            runCustomValidator(ctx, report, schema, json, chained);
          });
        }
      });
    } else {
      validateUnevaluated(ctx, report, schema, json, unevaluatedKeys);
    }
  }

  if (!overLimit && (report.errors.length === 0 || ctx.options.breakOnFirstError === false)) {
    if (Array.isArray(json)) {
      recurseArray(ctx, report, schema, json);
    } else if (isObject(json)) {
      recurseObject(ctx, report, schema, json, objectKeys);
    }
  }

  if (hook !== undefined) {
    if (report.asyncTasks.length > asyncTasksBefore) {
      // async results for this node are not settled yet: run the hook once they are
      const deferredHook = hook;
      deferUntilAsyncTasksComplete(ctx, report, () => {
        runCustomValidator(ctx, report, schema, json, deferredHook);
      });
    } else {
      runCustomValidator(ctx, report, schema, json, hook);
    }
  }

  if (savedSchemaPath !== undefined) {
    report.schemaPath = savedSchemaPath;
  }
  if (pushedRecursiveAnchor) {
    recursiveAnchorStack.pop();
  }
  if (pushedDynamicScope) {
    dynamicScopeStack.pop();
  }
  if (unevaluatedScoped) {
    report.__$unevaluatedInstance = prevUnevaluatedInstance;
  }

  // we don't need the root pointer anymore
  if (isRoot) {
    report.rootSchema = undefined;
  }

  // return valid just to be able to break at some code points
  return report.errors.length === 0;
}

function validateUnevaluated(
  ctx: ZSchemaBase,
  report: Report,
  schema: JsonSchemaInternal,
  json: unknown,
  keys: Array<keyof JsonSchemaAll>
) {
  if (report.errors.length > 0 && ctx.options.breakOnFirstError) {
    return;
  }
  for (let i = 0; i < keys.length; i++) {
    const validator = JsonValidators[keys[i]];
    if (validator) {
      validator(ctx, report, schema, json);
      if (report.errors.length && ctx.options.breakOnFirstError) {
        break;
      }
    }
  }
}
