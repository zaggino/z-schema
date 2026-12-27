/**
 * Default maximum recursion depth for deeply nested schema/data traversal.
 * Used as the default for {@link ZSchemaOptions.maxRecursionDepth} and
 * internal helpers like `deepClone` and `collectIds`.
 */
export const DEFAULT_MAX_RECURSION_DEPTH = 100;

/** Default for {@link ZSchemaOptions.maxDataDepth}: how deeply the validated data may be nested. */
export const DEFAULT_MAX_DATA_DEPTH = 500;

/** Default for {@link ZSchemaOptions.maxRepeatedChecks}: how often one validation may check a subschema again. */
export const DEFAULT_MAX_REPEATED_CHECKS = 100_000;

/** The data-depth counter value that stands for "no limit" (`Infinity`); a small integer. */
export const NO_DATA_DEPTH_LIMIT = 2 ** 30 - 1;

/**
 * Default maximum number of error details one validation reports, counted through `inner`.
 * Used as the default for {@link ZSchemaOptions.maxErrors}.
 */
export const DEFAULT_MAX_ERRORS = 1000;

/**
 * How many error details one data validation may build for each detail it may report (`maxErrors`). Details are
 * also built for combinator branches that are dropped later, so the number built is not bounded by the number
 * reported. Past this, a report that already has an error is not validated further.
 */
export const ERROR_BUILD_FACTOR = 10;

/**
 * Maximum allowed value for {@link ZSchemaOptions.asyncTimeout} in milliseconds.
 * Values exceeding this limit are clamped during option normalization to
 * prevent resource exhaustion (CWE-400).
 */
export const MAX_ASYNC_TIMEOUT = 60_000;

/**
 * Maximum allowed length for a JSON Schema `pattern` regular expression string.
 * Patterns exceeding this limit are rejected by {@link compileSchemaRegex} to
 * mitigate Regular Expression Denial-of-Service (CWE-1333) and regex injection
 * (CWE-95).
 */
export const MAX_SCHEMA_REGEX_LENGTH = 10_000;

/**
 * Maximum number of distinct patterns memoized by {@link compileSchemaRegex}.
 * Bounds memory when schemas with many dynamically generated patterns are
 * validated; the oldest entry is evicted once the limit is hit.
 */
export const MAX_SCHEMA_REGEX_CACHE_SIZE = 1000;

/**
 * Maximum number of compiled schema objects retained per validator instance by
 * the compiled-schema cache. The oldest entry is evicted once the limit is hit.
 */
export const MAX_COMPILED_SCHEMA_CACHE_SIZE = 100;

/**
 * Maximum total number of key characters (serialized schema length) retained by
 * the compiled-schema cache. Oldest entries are evicted until a new entry fits;
 * a single key longer than this budget is never cached.
 */
export const MAX_COMPILED_SCHEMA_CACHE_KEY_LENGTH = 16_000_000;
