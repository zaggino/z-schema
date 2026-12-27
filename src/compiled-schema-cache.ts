import type { BuiltFastValidator } from './fast-validator.js';
import type { JsonSchema, JsonSchemaInternal } from './json-schema-versions.js';
import type { SchemaPosition } from './json-schema.js';
import type { ZSchemaOptions } from './z-schema-options.js';

import { AT_DATA, AT_SCHEMA, walkPosition } from './json-schema.js';
import { MAX_COMPILED_SCHEMA_CACHE_KEY_LENGTH, MAX_COMPILED_SCHEMA_CACHE_SIZE } from './utils/constants.js';

let globalSchemaStateGeneration = 0;

/**
 * Invalidates every compiled-schema cache entry in every validator instance.
 * Call whenever process-wide state that affects schema compilation or schema
 * validation changes (global formats, global schema cache, schema reader).
 */
export function bumpGlobalSchemaStateGeneration(): void {
  globalSchemaStateGeneration++;
}

/** Returns the current global schema state generation. */
export function getGlobalSchemaStateGeneration(): number {
  return globalSchemaStateGeneration;
}

const NOT_SERIALIZABLE = new Error('value does not round-trip through JSON');

/**
 * `JSON.stringify` replacer that aborts when the schema holds a value that does not
 * round-trip through JSON (so two different schemas could share one key).
 * Inspects the original value via the holder because `toJSON` runs before the replacer.
 */
function strictReplacer(this: Record<string, unknown>, key: string, value: unknown): unknown {
  const original = this[key];
  switch (typeof original) {
    case 'undefined':
    case 'function':
    case 'symbol':
    case 'bigint': {
      throw NOT_SERIALIZABLE;
    }
    case 'number': {
      if (!Number.isFinite(original)) {
        throw NOT_SERIALIZABLE;
      }
      break;
    }
    case 'object': {
      if (original !== null) {
        const proto: unknown = Object.getPrototypeOf(original);
        if (proto !== Object.prototype && proto !== Array.prototype && proto !== null) {
          throw NOT_SERIALIZABLE;
        }
      }
      break;
    }
    case 'boolean':
    case 'string': {
      break;
    }
    default: {
      break;
    }
  }
  return value;
}

const REF_KEYS: Array<[string, string]> = [
  ['$ref', '__$refResolved'],
  ['$recursiveRef', '__$recursiveRefResolved'],
  ['$dynamicRef', '__$dynamicRefResolved'],
];

/**
 * Returns true if the compiled tree still holds a reference keyword that did not resolve
 * (compiler leaves `__$xxxResolved` undefined), or is too deep to inspect. Such a schema must
 * not be cached: a target registered later would be missed.
 */
export function hasUnresolvedRef(node: unknown, maxDepth: number): boolean {
  return holdsUnresolvedRef(node, maxDepth, new Set<unknown>(), new Set<unknown>(), 0, AT_SCHEMA);
}

// An object is inspected once per position: its keys are keywords when it is a schema and names when it
// is a keyword map, so a visit in one position says nothing about the other.
function holdsUnresolvedRef(
  node: unknown,
  maxDepth: number,
  visitedSchemas: Set<unknown>,
  visitedMaps: Set<unknown>,
  depth: number,
  position: SchemaPosition
): boolean {
  if (node === null || typeof node !== 'object') {
    return false;
  }
  const visited = position === AT_SCHEMA ? visitedSchemas : visitedMaps;
  if (visited.has(node)) {
    return false;
  }
  if (depth >= maxDepth) {
    return true;
  }
  visited.add(node);
  const record = node as Record<string, unknown>;
  if (position === AT_SCHEMA && !Array.isArray(node)) {
    for (let i = 0; i < REF_KEYS.length; i++) {
      if (typeof record[REF_KEYS[i][0]] === 'string' && record[REF_KEYS[i][1]] === undefined) {
        return true;
      }
    }
  }
  const keys = Object.keys(record);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    // an array item has the position of its array (an index is neither a keyword nor a reserved key)
    const child = walkPosition(position, key, record[key]);
    if (child === AT_DATA) {
      continue;
    }
    if (holdsUnresolvedRef(record[key], maxDepth, visitedSchemas, visitedMaps, depth + 1, child)) {
      return true;
    }
  }
  return false;
}

/**
 * Every option that a cached entry depends on, required: a new `ZSchemaOptions` key does not compile until
 * {@link snapshotOptions} lists it or it is excluded here. {@link sameOptions} must compare the same keys (a spec
 * iterates the snapshot's keys to check). `maxRepeatedChecks` is excluded: only the interpreter reads it, on every
 * call.
 */
type OptionsSnapshot = {
  [K in Exclude<keyof Required<ZSchemaOptions>, 'maxRepeatedChecks'>]: ZSchemaOptions[K];
};

function snapshotOptions(o: ZSchemaOptions): OptionsSnapshot {
  const { customFormats } = o;
  return {
    version: o.version,
    asyncTimeout: o.asyncTimeout,
    forceAdditional: o.forceAdditional,
    assumeAdditional: o.assumeAdditional,
    enumCaseInsensitiveComparison: o.enumCaseInsensitiveComparison,
    forceItems: o.forceItems,
    forceMinItems: o.forceMinItems,
    forceMaxItems: o.forceMaxItems,
    forceMinLength: o.forceMinLength,
    forceMaxLength: o.forceMaxLength,
    forceProperties: o.forceProperties,
    ignoreUnresolvableReferences: o.ignoreUnresolvableReferences,
    noExtraKeywords: o.noExtraKeywords,
    noTypeless: o.noTypeless,
    noEmptyStrings: o.noEmptyStrings,
    noEmptyArrays: o.noEmptyArrays,
    strictUris: o.strictUris,
    strictMode: o.strictMode,
    reportPathAsArray: o.reportPathAsArray,
    breakOnFirstError: o.breakOnFirstError,
    pedanticCheck: o.pedanticCheck,
    ignoreUnknownFormats: o.ignoreUnknownFormats,
    formatAssertions: o.formatAssertions,
    customValidator: o.customValidator,
    // copied, so registering a format by writing into the live object is noticed
    customFormats: customFormats && typeof customFormats === 'object' ? { ...customFormats } : customFormats,
    maxRecursionDepth: o.maxRecursionDepth,
    maxErrors: o.maxErrors,
    maxDataDepth: o.maxDataDepth,
    sizeLimitsFirst: o.sizeLimitsFirst,
  };
}

type CustomFormats = NonNullable<ZSchemaOptions['customFormats']>;

function sameShallow(a: CustomFormats, b: CustomFormats): boolean {
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) {
    return false;
  }
  for (let i = 0; i < keys.length; i++) {
    if (a[keys[i]] !== b[keys[i]] || !(keys[i] in b)) {
      return false;
    }
  }
  return true;
}

function sameCustomFormats(was: ZSchemaOptions['customFormats'], now: ZSchemaOptions['customFormats']): boolean {
  if (was && now && typeof was === 'object' && typeof now === 'object') {
    return sameShallow(was, now);
  }
  return was === now;
}

/**
 * Whether the live options still equal the snapshot. Runs on every cached validation, so each option
 * is compared by name (monomorphic property loads) instead of looping over `Object.keys`. Keys that
 * are not options (the constructor rejects them) are not compared: nothing in the library reads them.
 */
function sameOptions(s: OptionsSnapshot, o: ZSchemaOptions): boolean {
  return (
    s.version === o.version &&
    s.asyncTimeout === o.asyncTimeout &&
    s.forceAdditional === o.forceAdditional &&
    s.assumeAdditional === o.assumeAdditional &&
    s.enumCaseInsensitiveComparison === o.enumCaseInsensitiveComparison &&
    s.forceItems === o.forceItems &&
    s.forceMinItems === o.forceMinItems &&
    s.forceMaxItems === o.forceMaxItems &&
    s.forceMinLength === o.forceMinLength &&
    s.forceMaxLength === o.forceMaxLength &&
    s.forceProperties === o.forceProperties &&
    s.ignoreUnresolvableReferences === o.ignoreUnresolvableReferences &&
    s.noExtraKeywords === o.noExtraKeywords &&
    s.noTypeless === o.noTypeless &&
    s.noEmptyStrings === o.noEmptyStrings &&
    s.noEmptyArrays === o.noEmptyArrays &&
    s.strictUris === o.strictUris &&
    s.strictMode === o.strictMode &&
    s.reportPathAsArray === o.reportPathAsArray &&
    s.breakOnFirstError === o.breakOnFirstError &&
    s.pedanticCheck === o.pedanticCheck &&
    s.ignoreUnknownFormats === o.ignoreUnknownFormats &&
    s.formatAssertions === o.formatAssertions &&
    s.customValidator === o.customValidator &&
    s.maxRecursionDepth === o.maxRecursionDepth &&
    s.maxErrors === o.maxErrors &&
    s.maxDataDepth === o.maxDataDepth &&
    s.sizeLimitsFirst === o.sizeLimitsFirst &&
    sameCustomFormats(s.customFormats, o.customFormats)
  );
}

/** A compiled schema plus the bookkeeping that decides when it is stale. */
export interface CompiledSchemaEntry {
  schema: JsonSchemaInternal;
  /** Boolean fast validator: `undefined` = not built yet, `null` = the schema is not supported. */
  fast?: BuiltFastValidator | null;
  generation: number;
  options: OptionsSnapshot;
}

/**
 * Per-instance cache mapping a schema object's structural key
 * (`JSON.stringify`) to its compiled and validated clone. Bounded by entry
 * count and total key length, with FIFO eviction.
 *
 * Coherence with the instance schema cache is owner-tracked: while a cache miss
 * compiles schema `K`, mappings it writes are owned by `K`. Replacing a mapping
 * that another owner (or a non-cached call) wrote clears every entry, so a hit
 * can never see a `$ref` target that the uncached path would resolve differently.
 */
export class CompiledSchemaCache {
  private readonly entries = new Map<string, CompiledSchemaEntry>();
  private totalKeyLength = 0;
  private currentOwner: string | undefined;
  private readonly owners = new Map<string, string>();
  // `null` records a pinned schema that cannot be keyed, so it is not re-stringified on every call.
  private readonly pinnedKeys = new WeakMap<object, string | null>();

  /**
   * Computes the structural cache key of a schema.
   * @returns The key, or `undefined` when the schema cannot be keyed faithfully (circular, or
   * containing values that do not round-trip through JSON such as `NaN`, `undefined`, Dates).
   */
  keyOf(schema: JsonSchema): string | undefined {
    const pinned = this.pinnedKeys.get(schema);
    if (pinned !== undefined) {
      return pinned ?? undefined;
    }
    try {
      return JSON.stringify(schema, strictReplacer);
    } catch {
      return undefined;
    }
  }

  /**
   * Computes and remembers the key of a schema object that is never mutated afterwards (the private
   * snapshot behind `compile()`), so later {@link keyOf} calls for it skip `JSON.stringify`.
   */
  pinKey(schema: JsonSchema): string | undefined {
    const key = this.keyOf(schema);
    this.pinnedKeys.set(schema, key ?? null);
    return key;
  }

  /** Marks `key` as the schema being compiled on a miss; pair with {@link endOwner} in a finally. */
  beginOwner(key: string | undefined): void {
    this.currentOwner = key;
  }

  /** Ends the owner scope started by {@link beginOwner}. */
  endOwner(): void {
    this.currentOwner = undefined;
  }

  /** Called by the instance schema cache on every mapping write. */
  onScacheWrite(remotePath: string, prev: JsonSchemaInternal | undefined, next: JsonSchemaInternal): void {
    if (prev === next) {
      return;
    }
    const owner = this.currentOwner;
    if (prev !== undefined && (owner === undefined || this.owners.get(remotePath) !== owner)) {
      this.clear();
    }
    if (owner === undefined) {
      this.owners.delete(remotePath);
    } else {
      this.owners.set(remotePath, owner);
    }
  }

  /**
   * Looks up a compiled schema. Stale entries (global generation changed, or the
   * instance options differ from those at store time) are dropped.
   */
  get(key: string, options: ZSchemaOptions): JsonSchemaInternal | undefined {
    return this.getEntry(key, options)?.schema;
  }

  /** Like {@link get}, but returns the whole entry (including the lazily built fast validator). */
  getEntry(key: string, options: ZSchemaOptions): CompiledSchemaEntry | undefined {
    const entry = this.entries.get(key);
    if (entry === undefined) {
      return undefined;
    }
    if (entry.generation === globalSchemaStateGeneration && sameOptions(entry.options, options)) {
      return entry;
    }
    this.delete(key);
    return undefined;
  }

  /** Stores a compiled and validated schema, evicting the oldest entries to stay within bounds. */
  set(key: string, schema: JsonSchemaInternal, options: ZSchemaOptions): void {
    if (key.length > MAX_COMPILED_SCHEMA_CACHE_KEY_LENGTH) {
      return;
    }
    if (this.entries.has(key)) {
      this.delete(key);
    }
    while (
      this.entries.size > 0 &&
      (this.entries.size >= MAX_COMPILED_SCHEMA_CACHE_SIZE ||
        this.totalKeyLength + key.length > MAX_COMPILED_SCHEMA_CACHE_KEY_LENGTH)
    ) {
      this.delete(this.entries.keys().next().value!);
    }
    this.entries.set(key, {
      schema,
      generation: globalSchemaStateGeneration,
      options: snapshotOptions(options),
    });
    this.totalKeyLength += key.length;
  }

  /** Drops all entries (owner bookkeeping is kept). */
  clear(): void {
    this.entries.clear();
    this.totalKeyLength = 0;
  }

  private delete(key: string): void {
    if (this.entries.delete(key)) {
      this.totalKeyLength -= key.length;
    }
  }
}
