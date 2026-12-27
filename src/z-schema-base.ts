import type { CompiledSchemaEntry } from './compiled-schema-cache.js';
import type { Errors } from './errors.js';
import type { FormatValidatorFn } from './format-validators.js';
import type { JsonSchema, JsonSchemaInternal, JsonSchemaVersion } from './json-schema-versions.js';
import type { AT_MAP } from './json-schema.js';
import type { FormatResults, SchemaErrorDetail } from './report.js';
import type { ZSchemaOptions } from './z-schema-options.js';

import { deferToTimer } from './async-tasks.js';
import { CompiledSchemaCache, hasUnresolvedRef } from './compiled-schema-cache.js';
import { getValidateError, toValidateError, ValidateError } from './errors.js';
import { buildFastValidator, isFastValidatorDisabled } from './fast-validator.js';
import { getRegisteredFormats, getSupportedFormats } from './format-validators.js';
import { VERSION_SCHEMA_URL_MAPPING } from './json-schema-versions.js';
import { AT_DATA, AT_SCHEMA, childPosition, cloneInputSchema, isInternalKey } from './json-schema.js';
import { validate as validateJson } from './json-validation.js';
import { Report } from './report.js';
import { prepareRemoteSchema, SchemaCache } from './schema-cache.js';
import { SchemaCompiler } from './schema-compiler.js';
import { markRepeatedNodes } from './schema-graph.js';
import { SchemaValidator } from './schema-validator.js';
import { deepClone } from './utils/clone.js';
import { sortedKeys } from './utils/json.js';
import { copyProp } from './utils/properties.js';
import { getRemotePath } from './utils/uri.js';
import { isObject, whatIs } from './utils/what-is.js';
import { isModernDraft } from './validation/shared.js';
import {
  defaultOptions,
  normalizeOptions,
  resolveMaxDataDepth,
  resolveMaxErrors,
  resolveMaxRepeatedChecks,
} from './z-schema-options.js';

export interface ValidateOptions {
  schemaPath?: string;
  includeErrors?: Array<keyof typeof Errors>;
  excludeErrors?: Array<keyof typeof Errors>;
}

export interface ValidateResponse {
  valid: boolean;
  err?: ValidateError;
}

/**
 * Callback of the asynchronous validation path. If validation throws (for example from a `customValidator`), err is a `ValidateError` with the thrown value as `cause`.
 */
export type ValidateCallback = (err: ValidateResponse['err'], valid: ValidateResponse['valid']) => void;

/**
 * Module-private symbol used by `ZSchema.create()` to authorise construction.
 * Not exported — external code cannot instantiate ZSchema variants directly.
 */
export const FACTORY_TOKEN = Symbol('ZSchema.factory');

/**
 * Validates data against a schema with repeated subschemas while custom formats are registered. Queued as tasks, async
 * formats would leave no result to reuse, so they are settled first: a pass that meets an unsettled one is dropped and
 * run again once all of them have settled. A `customValidator` runs in the last pass only.
 */
function validateSettlingFormats(
  ctx: ZSchemaBase,
  report: Report,
  schema: JsonSchemaInternal,
  json: unknown,
  maxErrors: number,
  maxDataDepth: number,
  maxRepeatedChecks: number
): void {
  const formats: FormatResults = { self: ctx, results: new Map(), pending: [] };
  let passCtx = ctx;
  let withoutHook = typeof ctx.options.customValidator === 'function';
  if (withoutHook) {
    // not a change of `ctx.options`, which a nested call from a format function reads
    passCtx = Object.create(ctx) as ZSchemaBase;
    passCtx.options = { ...ctx.options, customValidator: undefined };
  }

  const runPasses = (): void => {
    for (;;) {
      // tasks of the schema phase may have added errors, which every pass leaves in place
      const { errors, errorCount, truncations, deferredAsyncTasks } = report;
      const tasks = report.asyncTasks.length;
      const deferredTasks = deferredAsyncTasks?.length ?? 0;
      report.errors = [];
      report.errorCount = 0;
      report.truncations = 0;
      report.__validationResultCache = new Map();
      report.startDataValidation(maxErrors, maxDataDepth, maxRepeatedChecks);
      report.run.formats = formats;
      const { validateOptions } = passCtx;
      passCtx.validateOptions = report.validateOptions;
      try {
        validateJson(passCtx, report, schema, json);
      } finally {
        passCtx.validateOptions = validateOptions;
      }

      const { pending } = formats;
      const waiting = pending !== undefined && pending.length > 0;
      if (!waiting && !withoutHook) {
        report.errors.unshift(...errors);
        report.errorCount += errorCount;
        report.truncations += truncations;
        return;
      }
      report.errors = errors;
      report.errorCount = errorCount;
      report.truncations = truncations;
      report.asyncTasks.length = tasks;
      report.deferredAsyncTasks = deferredAsyncTasks;
      if (deferredAsyncTasks !== undefined) {
        deferredAsyncTasks.length = deferredTasks;
      }
      if (waiting) {
        formats.pending = [];
        report.addAsyncTaskWithPath(
          (done: (result: unknown) => void) => {
            void Promise.all(pending).then(done);
          },
          [],
          runPasses
        );
        return;
      }
      withoutHook = false;
      passCtx = ctx;
      formats.pending = undefined;
    }
  };
  runPasses();
}

export class ZSchemaBase {
  scache: SchemaCache;
  sc: SchemaCompiler;
  sv: SchemaValidator;
  validateOptions: ValidateOptions = {};
  compiledSchemaCache = new CompiledSchemaCache();
  options: ZSchemaOptions;

  constructor(options: ZSchemaOptions | undefined, token: symbol) {
    if (token !== FACTORY_TOKEN) {
      throw new Error('do not use new ZSchema(), use ZSchema.create() instead');
    }

    this.scache = new SchemaCache(this);
    this.sc = new SchemaCompiler(this);
    this.sv = new SchemaValidator(this);
    this.options = normalizeOptions(options);
  }

  /**
   * Internal recursive JSON validation — delegates to the `validate` function
   * in `json-validation.ts`. Exposed as a method so that per-keyword validator
   * modules (array, combinators, object) can call back into the core validator
   * via `this` without importing `json-validation.ts` directly (which would
   * create a circular dependency).
   */
  _jsonValidate(report: Report, schema: boolean | JsonSchemaInternal, json: unknown): boolean {
    return validateJson(this, report, schema, json);
  }

  getDefaultSchemaId(): string {
    return this.options.version && this.options.version !== 'none'
      ? VERSION_SCHEMA_URL_MAPPING[this.options.version]
      : VERSION_SCHEMA_URL_MAPPING[defaultOptions.version as JsonSchemaVersion];
  }

  _validate(json: unknown, schema: JsonSchema | string, options: ValidateOptions, callback: ValidateCallback): void;
  _validate(json: unknown, schema: JsonSchema | string, callback: ValidateCallback): void;
  _validate(json: unknown, schema: JsonSchema | string, options?: ValidateOptions): true;
  _validate(
    json: unknown,
    schema: JsonSchema | string,
    options?: ValidateOptions | ValidateCallback,
    callback?: ValidateCallback
  ): true | void {
    if (typeof options === 'function') {
      callback = options;
      options = {};
    }
    if (!options) {
      options = {};
    }
    if (callback === undefined) {
      return this._runValidate(json, schema, options);
    }
    // Callback mode reports every failure through the callback, including a synchronous throw
    // (for example from a customValidator), converted like the other async failures.
    try {
      this._runValidate(json, schema, options, callback);
    } catch (error) {
      const err = toValidateError(error);
      setTimeout(() => {
        callback(err, false);
      }, 0);
    }
  }

  private _runValidate(json: unknown, schema: JsonSchema | string, options: ValidateOptions): true;
  private _runValidate(
    json: unknown,
    schema: JsonSchema | string,
    options: ValidateOptions,
    callback: ValidateCallback
  ): void;
  private _runValidate(
    json: unknown,
    schema: JsonSchema | string,
    options: ValidateOptions,
    callback?: ValidateCallback
  ): true | void {
    this.validateOptions = options;

    if (typeof schema !== 'string' && typeof schema !== 'boolean' && !isObject(schema)) {
      const e = new ValidateError(
        `Invalid .validate call - schema must be a string or object but ${whatIs(schema)} was passed!`
      );
      if (callback) {
        setTimeout(() => {
          callback(e, false);
        }, 0);
        return;
      }
      throw e;
    }

    // Object schemas: look the compiled schema up before anything is allocated, so data the fast
    // validator accepts returns without a Report.
    // A customValidator receives the compiled schema and may mutate it; the uncached path hands
    // every call a fresh clone, so a shared cached clone would leak mutations. Bypass the cache.
    let cacheKey: string | undefined;
    let cached: JsonSchemaInternal | undefined;
    if (
      typeof schema !== 'string' &&
      typeof schema !== 'boolean' &&
      typeof this.options.customValidator !== 'function'
    ) {
      cacheKey = this.compiledSchemaCache.keyOf(schema);
      const entry = cacheKey === undefined ? undefined : this.compiledSchemaCache.getEntry(cacheKey, this.options);
      if (entry !== undefined) {
        // schemaPath validates against a sub-schema, which the root's fast validator says nothing about.
        // An error filter changes which branches of oneOf/not count as failed, so filtered validity
        // is not the validity the fast validator computes.
        if (
          !options.schemaPath &&
          !options.includeErrors?.length &&
          !options.excludeErrors?.length &&
          this._fastAccepts(entry, json)
        ) {
          if (callback === undefined) {
            return true;
          }
          // a timer, like the completion of a validation without errors or async tasks
          deferToTimer(() => {
            callback(undefined, true);
          });
          return;
        }
        cached = entry.schema;
      }
    }

    let foundError = false;
    const report = new Report(this.options, options);
    report.json = json;

    let _schema: JsonSchemaInternal;
    let validated = false;
    if (typeof schema === 'string') {
      const schemaName = schema;
      _schema = this.scache.getSchema(report, schemaName)!;
      if (!_schema) {
        const e = new ValidateError(`Schema with id '${schemaName}' wasn't found in the validator cache!`);
        if (callback) {
          setTimeout(() => {
            callback(e, false);
          }, 0);
          return;
        }
        throw e;
      }
    } else if (typeof schema === 'boolean') {
      _schema = this.scache.getSchema(report, schema)!;
    } else if (cached) {
      _schema = cached;
      validated = true;
    } else {
      _schema = this.scache.getSchema(report, schema)!;
    }

    if (!validated && !this._compileAndValidate(report, _schema, cacheKey, options)) {
      foundError = true;
    }

    if (options.schemaPath) {
      report.rootSchema = _schema;
      _schema = this.scache.getAtPath(_schema, options.schemaPath.split('.')) as JsonSchemaInternal;
      if (!_schema) {
        const e = new ValidateError(`Schema path '${options.schemaPath}' wasn't found in the schema!`);
        if (callback) {
          setTimeout(() => {
            callback(e, false);
          }, 0);
          return;
        }
        throw e;
      }
    }

    if (!foundError) {
      // Schema compilation and schema validation above are not limited; the data validation is.
      // The option is read again on every call because options can be changed on a live validator, and an
      // unresolved value (`undefined`, `NaN`) would mean no limit. The root report holds no errors at this
      // point (data validation runs only when the schema phase found none), which is what `errorCount` relies on.
      const maxErrors = resolveMaxErrors(this.options.maxErrors);
      const maxDataDepth = resolveMaxDataDepth(this.options.maxDataDepth);
      const maxRepeatedChecks = resolveMaxRepeatedChecks(this.options.maxRepeatedChecks);
      markRepeatedNodes(_schema, !isModernDraft(this.options.version));
      if (_schema.__$hasRepeated && (this.getRegisteredFormats().length > 0 || getRegisteredFormats().length > 0)) {
        validateSettlingFormats(this, report, _schema, json, maxErrors, maxDataDepth, maxRepeatedChecks);
      } else {
        report.startDataValidation(maxErrors, maxDataDepth, maxRepeatedChecks);
        validateJson(this, report, _schema, json);
      }
      if (!callback) {
        // With a callback, `processAsyncTasks` ends the run once the tasks have settled. A throw needs no release:
        // the report is not reachable from what is thrown.
        report.endRun();
      }
    }

    if (callback) {
      report.processAsyncTasks(this.options.asyncTimeout, callback);
      return;
    } else if (report.asyncTasks.length > 0) {
      throw new ValidateError(
        'This validation has async tasks and cannot be done in sync mode, please provide callback argument.'
      );
    }

    if (!report.isValid()) {
      throw getValidateError({
        message: report.commonErrorMessage!,
        details: report.errors,
        truncated: report.errorsTruncated,
      });
    }
    return true;
  }

  _validateSchema(schemaOrArr: JsonSchema | JsonSchema[]): true {
    if (Array.isArray(schemaOrArr) && schemaOrArr.length === 0) {
      throw new ValidateError('.compileSchema was called with an empty array');
    }

    const report = new Report(this.options);

    if (Array.isArray(schemaOrArr)) {
      const arr = this.scache.getSchema(report, schemaOrArr);
      const compiled = this.sc.compileSchema(report, arr);
      if (compiled) {
        this.sv.validateSchema(report, arr);
      }
    } else {
      const schema = this.scache.getSchema(report, schemaOrArr);
      const compiled = this.sc.compileSchema(report, schema);
      if (compiled) {
        this.sv.validateSchema(report, schema);
      }
    }

    if (!report.isValid()) {
      throw getValidateError({ message: report.commonErrorMessage!, details: report.errors });
    }
    return true;
  }

  /**
   * Compiles and meta-validates `schema` in place — the cache-miss path of `_validate`. When the
   * result is cacheable it is stored in the compiled-schema cache under `cacheKey`.
   * @returns `true` if the schema compiled and validated; errors are recorded on `report`.
   */
  _compileAndValidate(
    report: Report,
    schema: JsonSchemaInternal,
    cacheKey: string | undefined,
    options: ValidateOptions
  ): boolean {
    let compiled = false;
    let validated = false;
    // Instance-cache writes made while compiling are attributed to this key (see CompiledSchemaCache).
    this.compiledSchemaCache.beginOwner(cacheKey);
    try {
      compiled = this.sc.compileSchema(report, schema);
      if (compiled) {
        validated = this.sv.validateSchema(report, schema);
      }
    } finally {
      this.compiledSchemaCache.endOwner();
    }

    // Schema-validation errors can be filtered out by includeErrors/excludeErrors,
    // so only cache results produced by an unfiltered call.
    if (
      cacheKey !== undefined &&
      compiled &&
      validated &&
      report.errors.length === 0 &&
      !options.includeErrors?.length &&
      !options.excludeErrors?.length &&
      !hasUnresolvedRef(schema, this.options.maxRecursionDepth!)
    ) {
      this.compiledSchemaCache.set(cacheKey, schema, this.options);
    }
    return compiled && validated;
  }

  /**
   * Internal helper behind the variants' `compile()`: returns the schema the compiled function passes
   * to `validate()`.
   *
   * Boolean schemas are returned as-is (`_validate` handles them natively). An object schema is
   * snapshotted into a private deep clone (without reserved keys) whose structural cache key is
   * pinned, then compiled and meta-validated eagerly (throwing on an invalid schema) and stored in the
   * compiled-schema cache.
   * Validating against the snapshot therefore takes exactly the `validate(data, schemaObject)` path —
   * same cache invalidation, `customValidator` bypass and `$ref` resolution — minus the per-call
   * `JSON.stringify` of the schema. Anything thrown while compiling surfaces as a `ValidateError`
   * (see `toValidateError`).
   */
  _compileTarget(schema: JsonSchema | boolean): JsonSchema {
    if (typeof schema === 'boolean') {
      // _validate handles boolean schemas natively; the public validate() signatures just don't list them.
      return schema as unknown as JsonSchema;
    }
    try {
      return this._compileSnapshot(schema);
    } catch (error) {
      throw toValidateError(error);
    }
  }

  /**
   * Runs the fast validator of a verified compiled-schema cache entry, building it on first use.
   * Returns `true` only when it exists and accepts `json`; `false` means "run the interpreter"
   * (unsupported schema, invalid data, or the fast validator threw). A `disableFastValidator()` throw retires the
   * validator for the entry; any other throw (including `deferToInterpreter()`) only defers this call.
   */
  private _fastAccepts(entry: CompiledSchemaEntry, json: unknown): boolean {
    let { fast } = entry;
    if (fast === undefined) {
      fast = buildFastValidator(entry.schema, this) ?? null;
      entry.fast = fast;
    }
    if (fast === null) {
      return false;
    }
    // The data-depth count starts over for this call. The previous value is put back on every exit: a call can be
    // nested in another call of the same validator (a custom format function that validates against the same schema).
    const { depth } = fast;
    const saved = depth.left;
    const savedMemo = depth.memo;
    depth.left = depth.limit;
    depth.memo = undefined;
    try {
      return fast.check(json);
    } catch (error) {
      if (isFastValidatorDisabled(error)) {
        entry.fast = null;
      }
      // the interpreter decides, and reproduces the throw if it is a real one
      return false;
    } finally {
      depth.left = saved;
      depth.memo = savedMemo;
    }
  }

  private _compileSnapshot(schema: JsonSchema): JsonSchema {
    // The snapshot is the caller's schema as the library reads it: reserved keys are left out.
    const snapshot = cloneInputSchema(schema, this.options.maxRecursionDepth);
    const pinnedKey = this.compiledSchemaCache.pinKey(snapshot);
    const report = new Report(this.options);
    // Mirrors _validate: with a customValidator the cache is bypassed, so nothing is primed.
    const cacheKey = typeof this.options.customValidator === 'function' ? undefined : pinnedKey;
    this._compileAndValidate(report, this.scache.getSchema(report, snapshot), cacheKey, {});
    if (!report.isValid()) {
      throw getValidateError({ message: report.commonErrorMessage!, details: report.errors });
    }
    return snapshot;
  }

  /**
   * Register a format validator on this instance only (does not affect other instances or the global registry).
   * @param name - The format name.
   * @param validatorFunction - A sync or async function `(value: unknown) => boolean | PromiseLike<boolean>`.
   */
  public registerFormat(name: string, validatorFunction: FormatValidatorFn): void {
    this.setInstanceFormat(name, validatorFunction);
  }

  /**
   * Unregister an instance-scoped format validator.
   * @param name - The format name to unregister.
   */
  public unregisterFormat(name: string): void {
    this.setInstanceFormat(name, null);
  }

  /** Writes an instance-scoped format entry; `null` marks the format as unregistered on this instance. */
  private setInstanceFormat(name: string, value: FormatValidatorFn | null): void {
    this.options.customFormats ||= {};
    // An own data property: the map may be the caller's object, where `formats[name] = value` would run the
    // `__proto__` setter for that name instead of adding an entry.
    Object.defineProperty(this.options.customFormats, name, {
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    });
    this.compiledSchemaCache.clear();
  }

  /** Returns the names of format validators registered on this instance. */
  public getRegisteredFormats(): string[] {
    return sortedKeys(this.options.customFormats || {}).filter((key) => this.options.customFormats?.[key] != null);
  }

  /** Returns all supported format names (global + instance-registered). */
  public getSupportedFormats(): string[] {
    return getSupportedFormats(this.options.customFormats);
  }

  /**
   * Register a remote schema in this instance's cache so `$ref` can resolve to it.
   * It replaces whatever is registered at `uri` on this instance and takes precedence over ids declared by schemas passed to `validate()`.
   * @param uri - The URI the schema will be known by.
   * @param schema - The schema object or JSON string.
   * @param validationOptions - Optional options used for schema preparation.
   */
  setRemoteReference(uri: string, schema: string | JsonSchema, validationOptions?: ZSchemaOptions) {
    const _schema = prepareRemoteSchema(schema, uri, validationOptions, this.options.maxRecursionDepth);
    this.scache.cacheSchemaByUri(uri, _schema);
    this.compiledSchemaCache.clear();
  }

  /**
   * Extract unresolvable `$ref` URIs from a validation error.
   * @param err - A `ValidateError` from a failed validation.
   * @returns An array of unresolvable reference URIs.
   */
  getMissingReferences(err: ValidateError): string[] {
    if (!err) {
      return [];
    }
    const details = err.details || [];
    const missingRefs: string[] = [];
    function collect(items: SchemaErrorDetail[]) {
      for (const detail of items) {
        if (detail.code === 'UNRESOLVABLE_REFERENCE' || detail.code === 'SCHEMA_NOT_REACHABLE') {
          missingRefs.push(detail.params[0] as string);
        }
        if (detail.inner) {
          collect(detail.inner);
        }
      }
    }
    collect(details);
    return missingRefs;
  }

  /**
   * Extract unresolvable **remote** `$ref` URIs from a validation error (local fragment-only refs are excluded).
   * @param err - A `ValidateError` from a failed validation.
   * @returns An array of remote reference base URIs.
   */
  getMissingRemoteReferences(err: ValidateError) {
    const missingReferences = this.getMissingReferences(err);
    const missingRemoteReferences: string[] = [];
    const seen = new Set<string>();
    for (const ref of missingReferences) {
      const remoteReference = getRemotePath(ref);
      if (remoteReference && !seen.has(remoteReference)) {
        seen.add(remoteReference);
        missingRemoteReferences.push(remoteReference);
      }
    }
    return missingRemoteReferences;
  }

  /**
   * Resolve a previously compiled schema by its `$id` / `id`, cleaning up internal bookkeeping properties
   * and inlining resolved `$ref` targets. Property names and data under `enum`, `const`, `default` and
   * `examples` are returned as they are, even when they start with the reserved `__$` prefix.
   * @param schemaId - The schema identifier to look up.
   * @returns A clean, resolved copy of the schema, or `undefined` if not found.
   */
  getResolvedSchema(schemaId: string): JsonSchema | undefined {
    const report = new Report(this.options);
    const schema = this.scache.getSchemaByUri(report, schemaId);
    if (!schema) {
      return undefined;
    }

    const clonedSchema = deepClone(schema, this.options.maxRecursionDepth);

    // Visited schemas and visited keyword maps (indexed by AT_SCHEMA / AT_MAP); data is never entered.
    const visited: [WeakSet<object>, WeakSet<object>] = [new WeakSet(), new WeakSet()];

    // clean-up the schema and resolve references; only schema objects carry internal keys and resolved refs,
    // so property names inside keyword maps and data under enum / const / default / examples are left alone
    const cleanup = (node: unknown, position: typeof AT_SCHEMA | typeof AT_MAP) => {
      if (typeof node !== 'object' || node === null) {
        return;
      }

      const seen = visited[position];
      if (seen.has(node)) {
        return;
      }

      seen.add(node);

      // items have the position of their array; a keyword map is always an object, so this is AT_SCHEMA
      if (Array.isArray(node)) {
        for (let i = 0; i < node.length; i++) {
          cleanup(node[i], position);
        }
        return;
      }

      const schemaNode = node as JsonSchemaInternal;
      if (position === AT_SCHEMA && schemaNode.$ref && schemaNode.__$refResolved) {
        const from = schemaNode.__$refResolved;
        const to = schemaNode;
        delete schemaNode.$ref;
        delete schemaNode.__$refResolved;
        // a boolean target has no properties to copy (for...in over `true` is a no-op), so the guard is type-only
        if (typeof from === 'object') {
          for (const key in from) {
            if (Object.hasOwn(from, key)) {
              copyProp(from, to, key);
            }
          }
        }
      }
      const record = node as Record<string, unknown>;
      for (const key in record) {
        if (Object.hasOwn(record, key)) {
          if (position === AT_SCHEMA && isInternalKey(key)) {
            delete record[key];
          } else {
            const child = childPosition(position, key, record[key]);
            if (child !== AT_DATA) {
              cleanup(record[key], child);
            }
          }
        }
      }
    };

    cleanup(clonedSchema, AT_SCHEMA);

    return clonedSchema;
  }
}
