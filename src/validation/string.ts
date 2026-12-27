import type { FormatValidatorFn } from '../format-validators.js';
import type { JsonSchemaInternal } from '../json-schema-versions.js';
import type { Report } from '../report.js';
import type { ZSchemaBase } from '../z-schema-base.js';
import type { BuildState, Check } from './fast-shared.js';
import type { FormatOutcome, FormatResults, FormatTask } from './settle-formats.js';

import { isSyncBuiltInFormatValidator, resolveFormatValidator } from '../format-validators.js';
import { decodeBase64, isValidBase64 } from '../utils/base64.js';
import { compileSchemaRegex } from '../utils/schema-regex.js';
import { unicodeLength } from '../utils/unicode.js';
import { whatIs } from '../utils/what-is.js';
import { ALWAYS_FALSE, disableFastValidator, expectNumber, unsupported } from './fast-shared.js';
import { noteContent } from './settle-formats.js';
import {
  assertsContent,
  isFormatAssertionVocabEnabled,
  isModernDraft,
  isValidationVocabularyEnabled,
  shouldSkipValidate,
} from './shared.js';
import { isTypeMismatch } from './type.js';

// ---------------------------------------------------------------------------
// minLength
// ---------------------------------------------------------------------------

export function minLengthValidator(ctx: ZSchemaBase, report: Report, schema: JsonSchemaInternal, json: unknown) {
  // http://json-schema.org/latest/json-schema-validation.html#rfc.section.5.2.2.2
  if (shouldSkipValidate(ctx.validateOptions, ['MIN_LENGTH'])) {
    return;
  }
  if (typeof json !== 'string') {
    return;
  }
  if (unicodeLength(json) < schema.minLength!) {
    report.addError('MIN_LENGTH', [json.length, schema.minLength!], undefined, schema, 'minLength');
  }
}

export function compileMinLength(_state: BuildState, node: JsonSchemaInternal, checks: Check[]): void {
  const minLength = expectNumber(node.minLength);
  checks.push((json) => typeof json !== 'string' || !(unicodeLength(json) < minLength));
}

// ---------------------------------------------------------------------------
// maxLength
// ---------------------------------------------------------------------------

export function maxLengthValidator(ctx: ZSchemaBase, report: Report, schema: JsonSchemaInternal, json: unknown) {
  // http://json-schema.org/latest/json-schema-validation.html#rfc.section.5.2.1.2
  if (shouldSkipValidate(ctx.validateOptions, ['MAX_LENGTH'])) {
    return;
  }
  if (typeof json !== 'string') {
    return;
  }
  if (unicodeLength(json) > schema.maxLength!) {
    report.addError('MAX_LENGTH', [json.length, schema.maxLength!], undefined, schema, 'maxLength');
  }
}

export function compileMaxLength(_state: BuildState, node: JsonSchemaInternal, checks: Check[]): void {
  const maxLength = expectNumber(node.maxLength);
  checks.push((json) => typeof json !== 'string' || !(unicodeLength(json) > maxLength));
}

// ---------------------------------------------------------------------------
// pattern
// ---------------------------------------------------------------------------

export function patternValidator(ctx: ZSchemaBase, report: Report, schema: JsonSchemaInternal, json: unknown) {
  // http://json-schema.org/latest/json-schema-validation.html#rfc.section.5.2.3.2
  if (shouldSkipValidate(ctx.validateOptions, ['PATTERN'])) {
    return;
  }
  if (typeof json !== 'string') {
    return;
  }
  const result = compileSchemaRegex(schema.pattern!);
  if (!result.ok) {
    // Should not happen: schema should have been validated already
    report.addError('PATTERN', [schema.pattern!, json, result.error.message], undefined, schema, 'pattern');
    return;
  }
  if (!result.value.test(json)) {
    report.addError('PATTERN', [schema.pattern!, json], undefined, schema, 'pattern');
  }
}

export function compilePattern(_state: BuildState, node: JsonSchemaInternal, checks: Check[]): void {
  const { pattern } = node;
  if (typeof pattern !== 'string') {
    unsupported();
  }
  const result = compileSchemaRegex(pattern);
  if (!result.ok) {
    unsupported();
  }
  const re = result.value;
  checks.push((json) => typeof json !== 'string' || re.test(json));
}

// ---------------------------------------------------------------------------
// format
// ---------------------------------------------------------------------------

type ThenMethod = (onFulfilled: (value: unknown) => void, onRejected: (reason: unknown) => void) => unknown;

/**
 * The `then` method of a promise-like `value` (an object or function with a callable `then`), or
 * `undefined` for any other value. `then` is read exactly once, so a getter cannot answer differently
 * between the check and the call; whatever the getter throws propagates.
 */
const thenMethodOf = (value: unknown): ThenMethod | undefined => {
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) {
    return undefined;
  }
  const { then }: { then?: unknown } = value;
  return typeof then === 'function' ? (then as ThenMethod) : undefined;
};

// A rejected validator promise or thenable is treated as an invalid result (false).
function toFalse(): unknown {
  return false;
}

/**
 * Subscribes to a promise-like format result through its `then` method. The returned promise never
 * rejects: a rejection, or a `then` that throws, settles it with `false`.
 */
const settleFormatResult = (result: unknown, then: ThenMethod): Promise<unknown> =>
  new Promise<unknown>((resolve, reject) => {
    then.call(result, resolve, reject);
  }).catch(toFalse);

function outcomesOf(formats: FormatResults, format: FormatValidatorFn): Map<unknown, FormatOutcome> {
  let byValue = formats.outcomes.get(format);
  if (byValue === undefined) {
    byValue = new Map();
    formats.outcomes.set(format, byValue);
  }
  return byValue;
}

type CallbackFormat = (value: unknown, callback: (result: unknown) => void) => void;

/** A task that calls `format` when first run and shares the result with every later run. */
function onceTask(format: CallbackFormat, json: unknown): FormatTask {
  let settled: Promise<boolean> | undefined;
  return (done) => {
    if (settled === undefined) {
      let settle!: (valid: boolean) => void;
      const promise = new Promise<boolean>((resolve) => {
        settle = resolve;
      });
      format(json, (result) => {
        settle(result === true);
      });
      settled = promise;
    }
    void settled.then(done);
  };
}

function addFormatError(report: Report, schema: JsonSchemaInternal, json: unknown): void {
  report.addError('INVALID_FORMAT', [schema.format!, JSON.stringify(json)], undefined, schema, 'format');
}

function queueFormatTask(report: Report, schema: JsonSchemaInternal, json: unknown, task: FormatTask): void {
  report.addAsyncTaskWithPath(task, [], (result) => {
    if (result !== true) {
      addFormatError(report, schema, json);
    }
  });
}

/** Marker returned by `decideFormat`: the format is asserted, unknown, and that is an error. */
const UNKNOWN_FORMAT_FAILS = Symbol('unknownFormatFails');

/**
 * The format decision shared by the interpreter and the fast validator: the validator function to run,
 * `UNKNOWN_FORMAT_FAILS` when the format is unknown and that is an error, or `undefined` when nothing is
 * checked (not asserted, or unknown and ignored).
 */
function decideFormat(
  format: string,
  schema: JsonSchemaInternal,
  rootSchema: JsonSchemaInternal | boolean | undefined,
  options: ZSchemaBase['options']
): FormatValidatorFn | typeof UNKNOWN_FORMAT_FAILS | undefined {
  // http://json-schema.org/latest/json-schema-validation.html#rfc.section.7.2
  // formatAssertions false: never asserted. formatAssertions true: respect the meta-schema
  // vocabulary (for draft 2019-09/2020-12, format is annotation-only unless the
  // format-assertion vocabulary is enabled in the meta-schema).
  if (
    options.formatAssertions === false ||
    (options.formatAssertions === true && !isFormatAssertionVocabEnabled(schema, rootSchema, options.version))
  ) {
    return undefined;
  }
  const fn = resolveFormatValidator(format, options);
  if (typeof fn === 'function') {
    return fn;
  }
  if (options.ignoreUnknownFormats === true) {
    return undefined;
  }
  // From 2019-09 on an unknown format is ignored, unless format asserts because the
  // meta-schema says so: past the check above, formatAssertions true means it does.
  return options.formatAssertions === true || !isModernDraft(options.version) ? UNKNOWN_FORMAT_FAILS : undefined;
}

/**
 * True when the `type` keyword of `schema` reports a mismatch as an `INVALID_TYPE` error on this report:
 * the validation vocabulary is on, and the error code is neither filtered out by `includeErrors` nor
 * dropped by `excludeErrors`. The format check is skipped for such a value; the decision depends on the
 * value and the options only, never on which errors the report has kept.
 */
function typeErrorIsReported(ctx: ZSchemaBase, report: Report, schema: JsonSchemaInternal): boolean {
  const { excludeErrors } = report.validateOptions;
  if (Array.isArray(excludeErrors) && excludeErrors.includes('INVALID_TYPE')) {
    return false;
  }
  return (
    !shouldSkipValidate(ctx.validateOptions, ['INVALID_TYPE']) &&
    isValidationVocabularyEnabled(schema, report.rootSchema, ctx.options.version)
  );
}

export function formatValidator(ctx: ZSchemaBase, report: Report, schema: JsonSchemaInternal, json: unknown) {
  const formatValidatorFn = decideFormat(schema.format!, schema, report.rootSchema, ctx.options);
  if (formatValidatorFn === undefined) {
    return;
  }
  if (formatValidatorFn === UNKNOWN_FORMAT_FAILS) {
    report.addError('UNKNOWN_FORMAT', [schema.format!], undefined, schema, 'format');
    return;
  }
  if (shouldSkipValidate(ctx.validateOptions, ['INVALID_FORMAT'])) {
    return;
  }
  if (
    typeof schema.type === 'string' &&
    isTypeMismatch(schema.type, whatIs(json)) &&
    typeErrorIsReported(ctx, report, schema)
  ) {
    return;
  }
  const { formats } = report.run;
  const byValue = formats?.outcomes.get(formatValidatorFn);
  if (byValue?.has(json) && formats!.pending === undefined) {
    noteContent(formats!, json);
  }
  if (byValue?.has(json)) {
    // an unsettled result counts as passing: the pass that asks for it is run again
    const outcome = byValue.get(json);
    if (outcome === false) {
      addFormatError(report, schema, json);
    } else if (typeof outcome === 'function') {
      queueFormatTask(report, schema, json, outcome);
    } else if (typeof outcome === 'object') {
      throw outcome.thrown;
    }
    return;
  }
  let task: FormatTask;
  if (formatValidatorFn.length === 2) {
    // callback-based async
    const format = formatValidatorFn as CallbackFormat;
    task =
      formats === undefined
        ? (done) => {
            format(json, done);
          }
        : onceTask(format, json);
  } else {
    const result = formatValidatorFn.call(ctx, json);
    const then = thenMethodOf(result);
    if (then === undefined) {
      // sync
      if (!result) {
        addFormatError(report, schema, json);
      }
      return;
    }
    // Subscribe now: if the task never runs (early finish), a rejected promise or thenable
    // must not surface as an unhandled rejection.
    const settled = settleFormatResult(result, then);
    task = (done) => {
      // settled never rejects; void marks it as intentionally not awaited
      void settled.then(done);
    };
  }
  if (formats !== undefined) {
    const outcomes = outcomesOf(formats, formatValidatorFn);
    noteContent(formats, json);
    if (formats.pending !== undefined) {
      outcomes.set(json, undefined);
      formats.pending.push({ byValue: outcomes, json, task });
      return;
    }
    outcomes.set(json, task);
  }
  queueFormatTask(report, schema, json, task);
}

export function compileFormat(state: BuildState, node: JsonSchemaInternal, checks: Check[]): void {
  const { ctx, root } = state;
  const { options } = ctx;
  const { format } = node;
  if (typeof format !== 'string') {
    unsupported();
  }
  const fn = decideFormat(format, node, root, options);
  if (fn === undefined) {
    return;
  }
  if (fn === UNKNOWN_FORMAT_FAILS) {
    checks.push(ALWAYS_FALSE);
    return;
  }
  if (isSyncBuiltInFormatValidator(fn)) {
    checks.push((json) => !!fn.call(ctx, json));
    return;
  }
  // callback-based validators are async by construction
  if (fn.length === 2) {
    unsupported();
  }
  // an async function is known to return a promise: never invoke it an extra time
  if (fn.constructor.name === 'AsyncFunction') {
    unsupported();
  }
  state.notes.customFormat = true;
  // A plain function may still return a promise or other thenable: that is only known per call,
  // and then the interpreter has to decide (it also owns the async task bookkeeping). This result
  // is dropped: a native promise gets a rejection handler so it cannot surface as unhandled, and
  // any other thenable is left alone, because calling its `then` could start its work a second time.
  checks.push((json) => {
    const result: unknown = fn.call(ctx, json);
    if (thenMethodOf(result) !== undefined) {
      if (result instanceof Promise) {
        void result.catch(toFalse);
      }
      return disableFastValidator();
    }
    return !!result;
  });
}

// ---------------------------------------------------------------------------
// contentEncoding
// ---------------------------------------------------------------------------

export function contentEncodingValidator(ctx: ZSchemaBase, report: Report, schema: JsonSchemaInternal, json: unknown) {
  if (!assertsContent(ctx.options.version)) {
    return;
  }
  if (typeof json !== 'string') {
    return;
  }

  const { contentEncoding } = schema;
  if (contentEncoding !== 'base64') {
    return;
  }

  if (!isValidBase64(json)) {
    report.addError(
      'INVALID_FORMAT',
      ['contentEncoding:base64', JSON.stringify(json)],
      undefined,
      schema,
      'contentEncoding'
    );
  }
}

// ---------------------------------------------------------------------------
// contentMediaType
// ---------------------------------------------------------------------------

export function contentMediaTypeValidator(ctx: ZSchemaBase, report: Report, schema: JsonSchemaInternal, json: unknown) {
  if (!assertsContent(ctx.options.version)) {
    return;
  }
  if (typeof json !== 'string') {
    return;
  }

  const { contentMediaType } = schema;
  if (contentMediaType !== 'application/json') {
    return;
  }

  let payload = json;
  if (schema.contentEncoding === 'base64') {
    const decoded = decodeBase64(json);
    if (decoded === undefined) {
      report.addError(
        'INVALID_FORMAT',
        ['contentEncoding:base64', JSON.stringify(json)],
        undefined,
        schema,
        'contentEncoding'
      );
      return;
    }
    payload = decoded;
  }

  try {
    JSON.parse(payload);
  } catch {
    report.addError(
      'INVALID_FORMAT',
      ['contentMediaType:application/json', JSON.stringify(json)],
      undefined,
      schema,
      'contentMediaType'
    );
  }
}

const parsesAsJson = (text: string): boolean => {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
};
const IS_BASE64: Check = (json) => typeof json !== 'string' || isValidBase64(json);
const IS_JSON: Check = (json) => typeof json !== 'string' || parsesAsJson(json);
const IS_BASE64_JSON: Check = (json) => {
  if (typeof json !== 'string') {
    return true;
  }
  const decoded = decodeBase64(json);
  return decoded !== undefined && parsesAsJson(decoded);
};

// contentEncoding / contentMediaType only assert on draft-07
export function compileContent(state: BuildState, node: JsonSchemaInternal, checks: Check[]): void {
  if (!assertsContent(state.ctx.options.version)) {
    return;
  }
  const isBase64 = node.contentEncoding === 'base64';
  const isJson = node.contentMediaType === 'application/json';
  if (isBase64) {
    checks.push(isJson ? IS_BASE64_JSON : IS_BASE64);
  } else if (isJson) {
    checks.push(IS_JSON);
  }
}
