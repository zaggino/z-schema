import type { AsyncTask, TaskProcessFn, TaskResult } from './async-tasks.js';
import type { ErrorCode, ErrorParam } from './errors.js';
import type { JsonSchema, JsonSchemaAll, JsonSchemaInternal } from './json-schema-versions.js';
import type { BranchVerdicts } from './validation/branch-verdicts.js';
import type { StoredResults } from './validation/result-reuse.js';
import type { FormatResults } from './validation/settle-formats.js';
import type { ValidateCallback, ValidateOptions } from './z-schema-base.js';
import type { ZSchemaOptions } from './z-schema-options.js';

import { deferToTimer, drainTasks } from './async-tasks.js';
import { Errors, getValidateError, toValidateError } from './errors.js';
import { getId } from './json-schema.js';
import { shallowClone } from './utils/clone.js';
import { ERROR_BUILD_FACTOR, NO_DATA_DEPTH_LIMIT } from './utils/constants.js';
import { get } from './utils/json.js';
import { jsonSymbol, schemaSymbol } from './utils/symbols.js';
import { isAbsoluteUri } from './utils/uri.js';
import { isObject } from './utils/what-is.js';
import { resolveMaxDataDepth } from './z-schema-options.js';

/**
 * How a report records errors (see `Report.detailMode`).
 *
 * @internal
 */
export type DetailMode = 'eager' | 'deferred' | 'validity';

/**
 * The limits of one data validation, each the resolved value of the option of the same name.
 *
 * @internal
 */
export interface ValidationLimits {
  maxErrors: number;
  maxDataDepth: number;
  maxRepeatedChecks: number;
}

/**
 * The kind of a data validation. `'final'` produces the result. A `'trial'` settles async formats, without the
 * `customValidator`: what depends on a format that has not answered stays undecided.
 *
 * @internal
 */
export type ValidationPass = 'final' | 'trial';

/**
 * State of one data validation, shared by its root report and every sub-report.
 *
 * @internal
 */
export interface ValidationRun {
  /**
   * Error details built so far, or left out for lack of room, in all reports of the validation (those of
   * combinator branches that are later dropped included).
   */
  built: number;
  /** The most error details the validation may build: `maxErrors` times `ERROR_BUILD_FACTOR`. */
  limit: number;
  /** How often repeated subschemas have run again for the same value, without the free repeats of each value. */
  repeatedChecks: number;
  /** The most `repeatedChecks` allowed (`maxRepeatedChecks`). */
  maxRepeatedChecks: number;
  /** Whether the schema has repeated subschemas, whose results are reused. */
  reuses: boolean;
  /**
   * Whether outcomes are kept with the anchors they depend on, and evaluated keys are collected in the scopes that
   * validation entered: for a schema with repeated subschemas or with a reference that can move to another anchor.
   */
  tracksAnchors: boolean;
  pass: ValidationPass;
  /** Goes up with each `customValidator` call and each settled async task, the points where user code may change the data. */
  dataEpoch: number;
  /** Results of repeated subschemas; created on first use. */
  results: StoredResults | undefined;
  /**
   * The anchor names that references resolved against the dynamic scope or recursive anchor stacks, each with the value
   * `anchorReadCount` had at its last resolution: a run resolved the names with a value above the count at its start.
   * Created by the first name a reference resolves when `tracksAnchors` is set.
   */
  anchorReads: Map<string, number> | undefined;
  anchorReadCount: number;
  /** The `$dynamicAnchor` each scope has under a name, `null` for none; created on first use. */
  anchorTargets: Map<JsonSchemaInternal, Map<string, JsonSchemaInternal | null>> | undefined;
  /** Set for a schema with repeated subschemas that names a custom format. */
  formats: FormatResults | undefined;
}

/** Stands in for every detail a validity-only report records. */
const VALIDITY_FAILURE: SchemaErrorDetail = Object.freeze({
  message: 'JSON_OBJECT_VALIDATION_FAILED',
  code: 'JSON_OBJECT_VALIDATION_FAILED',
  params: Object.freeze([]) as unknown as ErrorParam[],
  path: '#/',
  schemaPath: Object.freeze([]) as unknown as Array<string | number>,
});

export interface SchemaErrorDetail {
  /**
   * Example: "Expected type string but found type array"
   */
  message: string;
  /**
   * An error identifier that can be used to format a custom error message.
   * Example: "INVALID_TYPE"
   */
  code: string;
  /**
   * Format parameters that can be used to format a custom error message.
   * Example: ["string","array"]
   */
  params: ErrorParam[];
  /**
   * A JSON path indicating the location of the error.
   * Example: "#/projects/1"
   */
  path: string | Array<string | number>;
  /**
   * A JSON path indicating the location in the schema where the constraint is defined.
   * Example: ["properties", "name", "type"]
   */
  schemaPath?: Array<string | number>;
  /**
   * The schema rule description, which is included for certain errors where
   * this information is useful (e.g. to describe a constraint).
   */
  title?: string;
  description?: string;

  /**
   * Returns details for sub-schemas that failed to match.  For example, if the schema
   * uses the "oneOf" constraint to accept several alternative possibilities, each
   * alternative will have its own inner detail object explaining why it failed to match.
   */
  inner?: SchemaErrorDetail[];

  schemaId?: string;

  /**
   * The schema keyword that caused this validation error.
   * Example: "required", "type", "minLength"
   */
  keyword?: keyof JsonSchemaAll;
}

function pathToString(path: Array<string | number>): string {
  // Sanitize the path segments (http://tools.ietf.org/html/rfc6901#section-4)
  return `#/${path
    .map((segment) => {
      segment = segment.toString();

      if (isAbsoluteUri(segment)) {
        return `uri(${segment})`;
      }

      return segment.replaceAll('~', '~0').replaceAll('/', '~1');
    })
    .join('/')}`;
}

/**
 * Finds the closest `id` along `path` (consumed destructively) in `rootSchema`.
 * With `honourDollarId`, `$id` counts too (via `getId`); without it only `id` is read, which keeps the
 * compile-time ancestor lookup (`getSchemaId` / `getAncestor`) unchanged.
 */
function findSchemaId(
  rootSchema: JsonSchemaInternal,
  path: Array<string | number>,
  honourDollarId: boolean
): string | undefined {
  // try to find id in the error path
  while (path.length > 0) {
    const obj = get(rootSchema, path);
    if (isObject(obj)) {
      const id: unknown = honourDollarId ? getId(obj as JsonSchemaInternal) : obj.id;
      if (typeof id === 'string') {
        return id;
      }
    }
    path.pop();
  }

  // return id of the root
  return honourDollarId ? getId(rootSchema) : rootSchema.id;
}

/**
 * An error recorded by a deferred sub-report, and the single snapshot form of every error added
 * through {@link Report.addCustomError}. It captures everything needed to build the real
 * {@link SchemaErrorDetail} (the path arrays keep mutating during traversal, so they are copied at
 * add time, as are the root schema and the `reportPathAsArray` option). The detail is built only
 * by {@link PendingError.materialize}, which defines the shape and key order of error details for
 * both eager adds and deferred errors that end up observable (e.g. inside an `inner` list).
 *
 * `code`, `params` and `keyword` are real fields so `hasError` works unchanged; the remaining
 * {@link SchemaErrorDetail} fields are getters that materialize on demand.
 */
class PendingError implements SchemaErrorDetail {
  readonly code: string;
  readonly params: ErrorParam[];
  readonly keyword: keyof JsonSchemaAll | undefined;
  private readonly errorMessage: string;
  private readonly dataPath: Array<string | number>;
  private readonly snapshotSchemaPath: Array<string | number>;
  private readonly rootSchema: JsonSchemaInternal | undefined;
  private readonly pathAsArray: boolean;
  private readonly report: Report;
  private readonly schema: JsonSchema | boolean | undefined;
  // null = no `inner` key; an empty array = `inner: undefined` (mirrors the eager shape)
  private readonly innerEntries: SchemaErrorDetail[] | null;
  private detail?: SchemaErrorDetail;
  /** 1 plus the sizes of the inner entries: the number of details this error stands for. */
  readonly size: number;

  constructor(
    report: Report,
    code: string,
    errorMessage: string,
    params: ErrorParam[],
    dataPath: Array<string | number>,
    snapshotSchemaPath: Array<string | number>,
    schema: JsonSchema | boolean | undefined,
    keyword: keyof JsonSchemaAll | undefined,
    innerEntries: SchemaErrorDetail[] | null,
    size: number
  ) {
    this.code = code;
    this.params = params;
    this.keyword = keyword;
    this.errorMessage = errorMessage;
    this.dataPath = dataPath;
    this.snapshotSchemaPath = snapshotSchemaPath;
    this.rootSchema = report.rootSchema;
    this.pathAsArray = report.options.reportPathAsArray === true;
    this.report = report;
    this.schema = schema;
    this.innerEntries = innerEntries;
    this.size = size;
  }

  get message(): string {
    return this.materialize().message;
  }

  get path(): string | Array<string | number> {
    return this.materialize().path;
  }

  get schemaPath(): Array<string | number> | undefined {
    return this.materialize().schemaPath;
  }

  get schemaId(): string | undefined {
    return this.materialize().schemaId;
  }

  get title(): string | undefined {
    return this.materialize().title;
  }

  get description(): string | undefined {
    return this.materialize().description;
  }

  get inner(): SchemaErrorDetail[] | undefined {
    return this.materialize().inner;
  }

  /**
   * Builds (once) the plain error detail. May throw while formatting params (circular objects,
   * BigInt inside an object), exactly as the pre-deferral eager construction did.
   */
  materialize(): SchemaErrorDetail {
    if (this.detail === undefined) {
      this.detail = this.build();
    }
    return this.detail;
  }

  private build(): SchemaErrorDetail {
    const { params } = this;
    let { errorMessage } = this;
    for (let idx = 0; idx < params.length; idx++) {
      const param = params[idx] === null || isObject(params[idx]) ? JSON.stringify(params[idx]) : params[idx];
      errorMessage = errorMessage.replace(`{${idx}}`, param === undefined ? 'undefined' : param.toString());
    }

    const { schema } = this;
    const err = {
      code: this.code,
      params,
      message: errorMessage,
      path: this.pathAsArray ? this.dataPath : pathToString(this.dataPath),
      schemaPath: this.snapshotSchemaPath,
      schemaId: this.rootSchema ? findSchemaId(this.rootSchema, this.dataPath.slice(), true) : undefined,
      keyword: this.keyword,
      [schemaSymbol]: schema,
      [jsonSymbol]: this.report.getJson(),
    } as SchemaErrorDetail;

    if (schema && typeof schema === 'object') {
      if (schema.title) {
        err.title = schema.title;
      }
      if (schema.description) {
        err.description = schema.description;
      }
    }

    if (this.innerEntries !== null) {
      err.inner = this.innerEntries.length === 0 ? undefined : materializeEntries(this.innerEntries);
    }

    return err;
  }
}

/**
 * The number of details `entry` stands for: itself plus everything nested under it through `inner`.
 */
function sizeOf(entry: SchemaErrorDetail): number {
  if (entry instanceof PendingError) {
    return entry.size;
  }
  let size = 1;
  const { inner } = entry;
  if (inner !== undefined) {
    for (let i = 0; i < inner.length; i++) {
      size += sizeOf(inner[i]);
    }
  }
  return size;
}

/**
 * Replaces any {@link PendingError} entries with their materialized details. Returns the input
 * array itself when nothing needs materializing. The `instanceof` check is what keeps public
 * `inner`/`details` lists made of plain own-key objects rather than getter-backed records.
 */
function materializeEntries(entries: SchemaErrorDetail[]): SchemaErrorDetail[] {
  for (let i = 0; i < entries.length; i++) {
    if (entries[i] instanceof PendingError) {
      const out = entries.slice(0, i);
      for (let j = i; j < entries.length; j++) {
        const entry = entries[j];
        out.push(entry instanceof PendingError ? entry.materialize() : entry);
      }
      return out;
    }
  }
  return entries;
}

/**
 * True when formatting `params` into a message cannot throw (string, number, boolean, null, undefined).
 */
function areParamsSafe(params: ErrorParam[]): boolean {
  for (let i = 0; i < params.length; i++) {
    const p = params[i] as unknown;
    if (p !== null && p !== undefined && typeof p !== 'string' && typeof p !== 'number' && typeof p !== 'boolean') {
      return false;
    }
  }
  return true;
}

const newRun = (limit: number, maxRepeatedChecks: number): ValidationRun => ({
  built: 0,
  limit,
  repeatedChecks: 0,
  maxRepeatedChecks,
  reuses: false,
  tracksAnchors: false,
  pass: 'final',
  dataEpoch: 0,
  results: undefined,
  anchorReads: undefined,
  anchorReadCount: 0,
  anchorTargets: undefined,
  formats: undefined,
});

export class Report {
  asyncTasks: AsyncTask[] = [];
  /**
   * Tasks queued with `afterPending`. They start only once every regular task of this report
   * (including tasks those add while running) has completed, then are moved to `asyncTasks` one at a time.
   * Used for `unevaluated*` checks and the `customValidator` hook, which need settled results.
   *
   * @internal
   */
  deferredAsyncTasks?: AsyncTask[];
  commonErrorMessage?: string;
  __$recursiveAnchorStack: JsonSchemaInternal[] = [];
  __$dynamicScopeStack: JsonSchemaInternal[] = [];
  /**
   * The instance value of the innermost schema node being traversed that has `unevaluatedItems` or
   * `unevaluatedProperties`. Inherited by sub-reports at creation. A lone `if` is evaluated only when
   * its instance is this value (annotations attach to the same instance location).
   *
   * @internal
   */
  __$unevaluatedInstance: unknown = undefined;
  __validationResultCache: BranchVerdicts = new Map();
  errors: SchemaErrorDetail[] = [];
  json?: unknown;
  path: Array<number | string> = [];
  schemaPath: Array<number | string> = [];
  rootSchema?: JsonSchemaInternal;

  parentReport?: Report;
  /**
   * The data path of the value this sub-report was created for; set only with a `customValidator` for a schema with
   * repeated subschemas.
   */
  private baseDataPath: Array<number | string> | undefined = undefined;
  /** The `childKey` given to `createSubReport`. */
  private childKey: number | string | undefined = undefined;
  options: ZSchemaOptions;
  validateOptions: ValidateOptions = {};
  /**
   * How `addCustomError` records an error: `'eager'` builds the full detail, `'deferred'` records a cheap
   * {@link PendingError}, and `'validity'` records one shared placeholder whose details are never adopted. Only
   * JSON-validation sub-reports leave `'eager'`, through {@link Report.createSubReport}.
   *
   * @internal
   */
  detailMode: DetailMode = 'eager';
  /**
   * The most details this report may hold, counted through `inner`. `Infinity` means no limit.
   *
   * @internal
   */
  errorLimit = Infinity;
  /**
   * Details held so far: the entries of `errors` plus everything nested under them. It is exact for
   * every report whose errors were added only through `addCustomError`.
   *
   * @internal
   */
  errorCount = 0;
  /**
   * How many times a detail was left out; a run that changed it may have hidden an error.
   *
   * @internal
   */
  truncations = 0;
  /**
   * `true` once a detail was left out because of `errorLimit` or the error-detail budget.
   *
   * @internal
   */
  get errorsTruncated(): boolean {
    return this.truncations > 0;
  }
  /**
   * State of the data validation this report belongs to, shared with all its sub-reports.
   *
   * @internal
   */
  run: ValidationRun;
  /**
   * Levels of data nesting validation may still descend.
   *
   * @internal
   */
  dataDepthLeft = NO_DATA_DEPTH_LIMIT;

  /**
   * Ends the validation: the data is nested deeper than `maxDataDepth`. Throws a `ValidateError` with one detail,
   * whose param is the limit in force and whose paths include the segments of every enclosing report.
   *
   * @internal
   */
  exceedDataDepth(): void {
    this.throwLimitExceeded('MAX_DATA_DEPTH_EXCEEDED', resolveMaxDataDepth(this.options.maxDataDepth));
  }

  /**
   * Counts one check that repeats earlier ones, and ends the validation past `maxRepeatedChecks`. The error has the shape
   * of `exceedDataDepth`.
   *
   * @internal
   */
  countRepeatedCheck(): void {
    const { run } = this;
    if (++run.repeatedChecks > run.maxRepeatedChecks) {
      this.throwLimitExceeded('MAX_REPEATED_CHECKS_EXCEEDED', run.maxRepeatedChecks);
    }
  }

  private throwLimitExceeded(code: ErrorCode, limit: number): never {
    let path = this.path.slice();
    let schemaPath = this.schemaPath.slice();
    // the data depth details leave out the child that a sub-report was created for
    const withChildKeys = code === 'MAX_REPEATED_CHECKS_EXCEEDED';
    let { childKey } = this;
    for (let parent = this.parentReport; parent !== undefined; parent = parent.parentReport) {
      if (withChildKeys && childKey !== undefined) {
        path.unshift(childKey);
      }
      ({ childKey } = parent);
      path = parent.path.concat(path);
      schemaPath = parent.schemaPath.concat(schemaPath);
    }
    const detail = {
      code,
      params: [limit],
      message: Errors[code].replace('{0}', String(limit)),
      path: this.options.reportPathAsArray === true ? path : pathToString(path),
      schemaPath,
      [jsonSymbol]: this.getJson(),
    } as SchemaErrorDetail;
    throw getValidateError({ message: 'JSON_OBJECT_VALIDATION_FAILED', details: [detail] });
  }

  /**
   * The data path of the value being validated, through all parent reports.
   *
   * @internal
   */
  getFullDataPath(): Array<string | number> {
    const base = this.baseDataPath ?? this.parentReport?.getFullDataPath();
    return base === undefined ? this.path.slice() : base.concat(this.path);
  }

  /**
   * Creates a sub-report for a JSON-validation branch. Its errors are only observed through `.errors.length`,
   * `hasError`, or as `inner` of a parent error, so it records them as `'deferred'` pending errors, or as
   * `'validity'` placeholders once the parent is validity-only or the validation has built as many error details as
   * it may. A `customValidator` may read `report.errors`, so with one set it is `'eager'` instead of `'deferred'`, and
   * the used-up budget makes it `'validity'` only for a schema with repeated subschemas: only that mode reuses invalid
   * results.
   *
   * @param childKey - The index or property name of the validated value when `parent.path` stops at its container.
   * @internal
   */
  static createSubReport(parent: Report, childKey?: number | string): Report {
    const report = new Report(parent);
    report.childKey = childKey;
    if (typeof parent.options.customValidator !== 'function') {
      report.detailMode = parent.detailMode === 'validity' || parent.budgetUsed() ? 'validity' : 'deferred';
      return report;
    }
    if (parent.run.reuses) {
      // an async callback of this report runs when the parent's path no longer points here
      report.baseDataPath = parent.getFullDataPath();
      if (childKey !== undefined) {
        report.baseDataPath.push(childKey);
      }
    }
    if (parent.detailMode === 'validity' || (parent.run.reuses && parent.budgetUsed())) {
      report.detailMode = 'validity';
    }
    return report;
  }

  /**
   * Starts the data validation once the schema phase is done: sets its limits and gives it a run of its own, so the
   * details the schema phase built and the results it stored do not carry over.
   *
   * @param limits - The resolved limit options.
   * @param reuses - Whether the schema has repeated subschemas.
   * @param movable - Whether a reference of the schema can move to another anchor at run time.
   * @internal
   */
  startDataValidation(limits: ValidationLimits, reuses: boolean, movable: boolean): void {
    this.errorLimit = limits.maxErrors;
    this.dataDepthLeft = limits.maxDataDepth;
    this.run = newRun(limits.maxErrors * ERROR_BUILD_FACTOR, limits.maxRepeatedChecks);
    this.run.reuses = reuses;
    this.run.tracksAnchors = reuses || movable;
  }

  /**
   * Releases the results stored for reuse. Errors keep a reference to their report, so stored results would
   * otherwise live as long as the errors do.
   *
   * @internal
   */
  endRun(): void {
    this.run.results = undefined;
    this.run.anchorTargets = undefined;
    this.run.formats = undefined;
  }

  /**
   * Replaces pending (deferred) errors of this report and its ancestors with plain error details,
   * in place. Used before handing a report to user code that may read `errors`.
   *
   * @internal
   */
  materializeErrors(): void {
    const { errors } = this;
    for (let i = 0; i < errors.length; i++) {
      const err = errors[i];
      if (err instanceof PendingError) {
        errors[i] = err.materialize();
      }
    }
    this.parentReport?.materializeErrors();
  }

  constructor(parentOrOptions: ZSchemaOptions | Report, validateOptions?: ValidateOptions) {
    this.parentReport = parentOrOptions instanceof Report ? parentOrOptions : undefined;
    this.options = parentOrOptions instanceof Report ? parentOrOptions.options : parentOrOptions || {};
    if (parentOrOptions instanceof Report) {
      // subreport
      this.validateOptions = validateOptions || parentOrOptions.validateOptions;
      // A sub-report is sized to the room its parent has left after the one error that would adopt it, so that
      // an entry it builds can fit when it is adopted; adoption checks the room again, because the parent may
      // have recorded more errors by then.
      this.errorLimit = parentOrOptions.errorLimit - parentOrOptions.errorCount - 1;
      this.run = parentOrOptions.run;
      this.dataDepthLeft = parentOrOptions.dataDepthLeft;
      this.__$recursiveAnchorStack = parentOrOptions.__$recursiveAnchorStack.slice();
      this.__$dynamicScopeStack = parentOrOptions.__$dynamicScopeStack.slice();
      this.__$unevaluatedInstance = parentOrOptions.__$unevaluatedInstance;
      this.__validationResultCache = parentOrOptions.__validationResultCache;
    } else {
      // primary
      this.validateOptions = validateOptions || {};
      this.__$recursiveAnchorStack = [];
      this.__$dynamicScopeStack = [];
      this.__validationResultCache = new Map();
      this.run = newRun(Infinity, Infinity);
    }
  }

  isValid(): boolean {
    if (this.asyncTasks.length > 0) {
      throw new Error("Async tasks pending, can't answer isValid");
    }
    return this.errors.length === 0;
  }

  addAsyncTask<FN extends (...args: any[]) => any>(
    fn: FN,
    args: Parameters<FN>,
    asyncTaskResultProcessFn: (result: ReturnType<FN>) => void
  ) {
    this.asyncTasks.push([fn, args, asyncTaskResultProcessFn as TaskProcessFn]);
  }

  /**
   * Like {@link addAsyncTask}, but captures the current data path, schema path and root schema
   * and restores them around `processFn` (in try/finally, so the previous values are put back
   * even if `processFn` throws). With `afterPending`, the task is queued on
   * {@link deferredAsyncTasks} and starts only once this report's regular tasks, including any
   * they add, have completed.
   *
   * @param fn - Task function; receives `args` followed by a result callback.
   * @param args - Arguments passed to `fn` before the callback.
   * @param processFn - Processes the task result with paths restored.
   * @param afterPending - Defer the task until pending tasks have settled.
   */
  addAsyncTaskWithPath(
    fn: (...args: any[]) => any,
    args: any[],
    processFn: (result: any) => void,
    afterPending = false
  ) {
    const pathBefore = shallowClone(this.path);
    const schemaPathBefore = shallowClone(this.schemaPath);
    const rootSchemaBefore = this.rootSchema;
    const queue = afterPending ? (this.deferredAsyncTasks ??= []) : this.asyncTasks;
    queue.push([
      fn,
      args,
      (result: TaskResult) => {
        const backup = this.path;
        const oldSchemaPath = this.schemaPath;
        const oldRootSchema = this.rootSchema;
        this.path = pathBefore;
        this.schemaPath = schemaPathBefore;
        this.rootSchema = rootSchemaBefore;
        try {
          processFn(result);
        } finally {
          this.path = backup;
          this.schemaPath = oldSchemaPath;
          this.rootSchema = oldRootSchema;
        }
      },
    ]);
  }

  getAncestor(id: string): Report | undefined {
    if (!this.parentReport) {
      return undefined;
    }
    if (this.parentReport.getSchemaId() === id) {
      return this.parentReport;
    }
    return this.parentReport.getAncestor(id);
  }

  /**
   * Whether `schema` is the root of a compilation in progress on this report or on one of its ancestors.
   *
   * @param schema - The schema object to look for.
   * @returns `true` when it is being compiled.
   */
  isCompiling(schema: JsonSchemaInternal): boolean {
    return this.rootSchema === schema || (this.parentReport !== undefined && this.parentReport.isCompiling(schema));
  }

  /**
   * Drains pending async tasks and reports the result through `callback`.
   * This is the top-level entry point and owns the only timer. The callback is invoked from a
   * `setTimeout` (completion and abort alike). On abort, the thrown value is converted to a
   * `ValidateError` with the original as `cause` (see `toValidateError`). With `breakOnFirstError`,
   * errors are truncated to the first recorded one.
   *
   * @param timeout - Timeout in milliseconds; falsy values fall back to 2000, capped at the maximum.
   * @param callback - Receives the validation error (if any) and validity.
   */
  processAsyncTasks(timeout: number | undefined, callback: ValidateCallback) {
    drainTasks(this, {
      topLevel: { timeout: timeout || 2000 },
      onComplete: () => {
        this.endRun();
        // Async tasks that settled after the first error can add more; breakOnFirstError promises one.
        if (this.options.breakOnFirstError && this.errors.length > 1) {
          this.errors.length = 1;
        }
        const valid = this.errors.length === 0;
        const err = valid ? undefined : getValidateError({ details: this.errors, truncated: this.errorsTruncated });
        callback(err, valid);
      },
      onAbort: (error) => {
        this.endRun();
        const err = toValidateError(error);
        deferToTimer(() => {
          callback(err, false);
        });
      },
    });
  }

  getPath(returnPathAsString?: boolean) {
    const path: Array<string | number> = this.parentReport
      ? this.parentReport.path.concat(this.path)
      : this.path.slice();

    if (returnPathAsString !== true) {
      return pathToString(path);
    }
    return path;
  }

  getSchemaPath(): Array<string | number> {
    if (this.parentReport) {
      return this.parentReport.schemaPath.concat(this.schemaPath);
    }
    return this.schemaPath.slice();
  }

  getSchemaId(): string | undefined {
    if (!this.rootSchema) {
      return undefined;
    }

    // get the error path as an array
    return findSchemaId(
      this.rootSchema,
      this.parentReport ? this.parentReport.path.concat(this.path) : this.path.slice(),
      false
    );
  }

  hasError(errCode: string, errParams: any[]) {
    for (let idx = 0; idx < this.errors.length; idx++) {
      if (this.errors[idx].code === errCode) {
        // assume match
        let match = true;

        // check the params too
        for (let idx2 = 0; idx2 < this.errors[idx].params.length; idx2++) {
          if (this.errors[idx].params[idx2] !== errParams[idx2]) {
            match = false;
          }
        }

        // if match, return true
        if (match) {
          return match;
        }
      }
    }
    return false;
  }

  addError(
    errCode: ErrorCode,
    errParams?: ErrorParam[],
    subReports?: Report | Report[],
    schema?: JsonSchema | boolean,
    keyword?: keyof JsonSchemaAll
  ) {
    if (!errCode) {
      throw new Error('No errorCode passed into addError()');
    }
    this.addCustomError(errCode, Errors[errCode], errParams, subReports, schema, keyword);
  }

  // this returns the root object being validated (the one passed into validator.validate)
  getJson(): unknown {
    if (this.json !== undefined) {
      return this.json;
    }
    if (this.parentReport) {
      return this.parentReport.getJson();
    }
    return undefined;
  }

  /**
   * The first error is always recorded, so validity never depends on the limit.
   */
  private isFull(): boolean {
    return this.errors.length > 0 && this.errorCount >= this.errorLimit;
  }

  /**
   * Whether validation into this report stops: it already has an error, so it is not valid whatever else is
   * found, and the validation has built as many error details as it may. Details are also built for combinator
   * branches that are dropped later, so this is what ties the work of collecting them to `maxErrors`.
   *
   * @internal
   */
  isSpent(): boolean {
    return this.errors.length > 0 && this.budgetUsed();
  }

  /**
   * Records that a detail was left out.
   *
   * @internal
   */
  markTruncated(): void {
    this.truncations++;
  }

  private budgetUsed(): boolean {
    return this.run.built >= this.run.limit;
  }

  /**
   * Counts a detail that is about to be built and tells whether to keep it. A validity-only report records a
   * placeholder instead, and a full report drops it.
   */
  private admitDetail(): boolean {
    this.run.built++;
    if (this.detailMode === 'validity') {
      this.addValidityFailure();
      return false;
    }
    if (this.isFull()) {
      this.markTruncated();
      return false;
    }
    return true;
  }

  /**
   * Records one error in a validity-only report, either a reused invalid result or an error found while validating.
   * Validity-only details are never adopted, so the placeholder never appears in a result.
   *
   * @internal
   */
  addValidityFailure(): void {
    // a customValidator gets this report and may write to its errors, so it gets a copy it can change
    this.errors.push(
      typeof this.options.customValidator === 'function'
        ? { ...VALIDITY_FAILURE, params: [], schemaPath: [] }
        : VALIDITY_FAILURE
    );
    this.errorCount++;
  }

  /**
   * Records that a reference resolved `name`, so a stored result knows which anchors it depends on.
   *
   * @internal
   */
  recordAnchorRead(name: string): void {
    const { run } = this;
    if (run.tracksAnchors) {
      run.anchorReads ??= new Map();
      run.anchorReads.set(name, ++run.anchorReadCount);
    }
  }

  addCustomError(
    errorCode: ErrorCode,
    errorMessage: string,
    params?: ErrorParam[],
    subReports?: Report | Report[],
    schema?: JsonSchema | boolean,
    keyword?: keyof JsonSchemaAll
  ) {
    if (!errorMessage) {
      throw new Error(`No errorMessage known for code ${errorCode}`);
    }

    params ||= [];

    // Formatting params into the message can throw for exotic values (circular objects, BigInt,
    // values with a throwing toString). Eager reports always threw at that point, before the excludeErrors check,
    // so keep that order whenever formatting could throw; with safe params the order is unobservable.
    const safeParams = areParamsSafe(params);
    const excluded =
      Array.isArray(this.validateOptions.excludeErrors) && this.validateOptions.excludeErrors.includes(errorCode);
    if (safeParams) {
      if (excluded) {
        return;
      }
      // a detail the limit leaves out still counts as work: a full report must not keep the budget from running out
      if (!this.admitDetail()) {
        return;
      }
    }

    // snapshot: path arrays keep mutating as traversal continues
    const path = this.parentReport ? this.parentReport.path.concat(this.path) : this.path.slice();
    const schemaPath = this.parentReport
      ? this.parentReport.schemaPath.concat(this.schemaPath)
      : this.schemaPath.slice();

    let inner: SchemaErrorDetail[] | null = null;
    let size = 1;
    if (subReports != null) {
      if (!Array.isArray(subReports)) {
        subReports = [subReports];
      }
      inner = [];
      // room left for adopted entries after this error itself; entries are adopted whole, in order,
      // until one does not fit
      let room = this.errorLimit - this.errorCount - 1;
      let full = false;
      for (let si = 0; si < subReports.length; si++) {
        const sub = subReports[si];
        if (sub.detailMode === 'validity') {
          if (sub.errors.length > 0) {
            this.markTruncated();
          }
          continue;
        }
        if (sub.truncations > 0) {
          this.markTruncated();
        }
        if (full) {
          continue;
        }
        const errs = sub.errors;
        if (sub.errorCount <= room) {
          for (let ei = 0; ei < errs.length; ei++) {
            inner.push(errs[ei]);
          }
          room -= sub.errorCount;
          size += sub.errorCount;
          continue;
        }
        for (let ei = 0; ei < errs.length; ei++) {
          const entry = errs[ei];
          const entrySize = sizeOf(entry);
          if (entrySize > room) {
            this.markTruncated();
            full = true;
            break;
          }
          inner.push(entry);
          room -= entrySize;
          size += entrySize;
        }
      }
    }

    const pending = new PendingError(
      this,
      errorCode,
      errorMessage,
      params,
      path,
      schemaPath,
      schema,
      keyword,
      inner,
      size
    );

    if (safeParams) {
      this.errors.push(this.detailMode === 'deferred' ? pending : pending.materialize());
      this.errorCount += size;
      return;
    }

    // unsafe params: build first (throws exactly when the eager path did), then apply excludeErrors
    const detail = pending.materialize();
    if (excluded || !this.admitDetail()) {
      return;
    }
    this.errors.push(detail);
    this.errorCount += size;
  }
}
