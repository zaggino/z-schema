# Features

z-schema provides full support for JSON Schema **draft-04**, **draft-06**, **draft-07**, **draft-2019-09**, and **draft-2020-12** (latest), with a rich set of configuration options and extensibility hooks.

- [Validate against subschema](#validate-against-subschema)
- [Compile arrays of schemas and use references between them](#compile-arrays-of-schemas-and-use-references-between-them)
- [Compile a schema to a reusable function](#compile-a-schema-to-a-reusable-function)
- [Built-in formats](#built-in-formats)
- [Register a custom format](#register-a-custom-format)
- [Automatic downloading of remote schemas](#automatic-downloading-of-remote-schemas)
- [Prefill default values to object using format](#prefill-default-values-to-object-using-format)
- [Define a custom timeout for all async operations](options.md#asynctimeout)
- [Disallow validation of empty arrays as arrays](options.md#noemptyarrays)
- [Disallow validation of empty strings as strings](options.md#noemptystrings)
- [Disallow schemas that don't have a type specified](options.md#notypeless)
- [Disallow schemas that contain unrecognized keywords](options.md#noextrakeywords)
- [Assume additionalItems/additionalProperties are false](options.md#assumeadditional)
- [Force additionalItems/additionalProperties to be defined](options.md#forceadditional)
- [Force items to be defined in array type schemas](options.md#forceitems)
- [Force minItems to be defined in array type schemas](options.md#forceminitems)
- [Force maxItems to be defined in array type schemas](options.md#forcemaxitems)
- [Force minLength to be defined in string type schemas](options.md#forceminlength)
- [Force maxLength to be defined in string type schemas](options.md#forcemaxlength)
- [Force properties or patternProperties to be defined in object type schemas](options.md#forceproperties)
- [Ignore unresolvable remote references](options.md#ignoreunresolvablereferences)
- [Case-insensitive enum comparison](options.md#enumcaseinsensitivecomparison)
- [Strict absolute URIs only](options.md#stricturis)
- [Strict mode](options.md#strictmode)
- [Format assertion toggle](options.md#formatassertions)
- [Stop on first error](options.md#breakonfirsterror)
- [Skip further checks on a value over its size limit](options.md#sizelimitsfirst)
- [Report paths as arrays](options.md#reportpathasarray)
- [Unicode Patterns](#unicode-patterns)
- [Keyword field](#keyword-field)
- [unevaluatedProperties / unevaluatedItems](#unevaluatedproperties--unevaluateditems)

## Validate against subschema

You can validate against a specific part of a schema using the `schemaPath` option. The path is dot-separated and follows own properties only; a segment that is missing or inherited (for example `__proto__`) is reported as not found:

```javascript
try {
  validator.validate(cars, schema, { schemaPath: 'definitions.car.definitions.cars' });
  // validation passed
} catch (error) {
  // handle validation error
}
```

## Compile arrays of schemas and use references between them

You can compile an array of schemas that reference each other, then validate against any of them:

```javascript
const schemas = [
  {
    id: 'personDetails',
    type: 'object',
    properties: {
      firstName: { type: 'string' },
      lastName: { type: 'string' },
    },
    required: ['firstName', 'lastName'],
  },
  {
    id: 'addressDetails',
    type: 'object',
    properties: {
      street: { type: 'string' },
      city: { type: 'string' },
    },
    required: ['street', 'city'],
  },
  {
    id: 'personWithAddress',
    allOf: [{ $ref: 'personDetails' }, { $ref: 'addressDetails' }],
  },
];

const data = {
  firstName: 'Martin',
  lastName: 'Zagora',
  street: 'George St',
  city: 'Sydney',
};

const validator = ZSchema.create();

// compile & validate schemas first
validator.validateSchema(schemas);

// now validate data against the compiled schema
validator.validate(data, schemas[2]);
```

## Compile a schema to a reusable function

`compile(schema)` validates the schema and returns a function `(json, options?)` whose return type matches the variant's `validate()`. Per-call `ValidateOptions` (`schemaPath`, `includeErrors`, `excludeErrors`) pass through.

```javascript
// sync: returns true or throws ValidateError
const validate = ZSchema.create().compile({ type: 'object', required: ['name'] });
validate({ name: 'Martin' }); // true

// safe: returns { valid, err? }
const validateSafe = ZSchema.create({ safe: true }).compile({ type: 'number' });
validateSafe('x'); // { valid: false, err: ValidateError }

// async: Promise<true> / rejects (async + safe resolves { valid, err? })
const validateAsync = ZSchema.create({ async: true }).compile({ type: 'number' });
await validateAsync(1);
```

- The schema is validated eagerly: an invalid schema throws `ValidateError` from `compile()` in every variant, including safe and async ones.
- Boolean schemas are supported; `compile(false)` always fails with `SCHEMA_IS_FALSE`.
- `compile()` takes a private snapshot of the schema: later changes to the object you passed have no effect, and that object is never mutated.
- Calling the returned function behaves exactly like `validate(data, snapshot)`: same results, `$ref` resolution, `customValidator` handling and invalidation when remote references, formats or options change. It goes through the same [compiled-schema cache](architecture.md#compiled-schema-cache), but its cache key is computed once at compile time instead of serializing the schema on every call, so it is faster on hot paths.
- Valid data against a supported schema takes a fast boolean path that creates no error report; invalid data, calls passing `schemaPath` or a non-empty `includeErrors`/`excludeErrors`, and schemas using unsupported keywords (for example `$recursiveRef`, `$dynamicRef`, callback-style or `async` custom format validators) use the regular validator. Validity and errors are the same either way (the fast path checks the size limits of a node first; the regular validator, under [`sizeLimitsFirst`](options.md#sizelimitsfirst), instead leaves out the keywords a size limit stops); the one difference is that an exception the regular validator would raise in a branch that does not decide the result is not raised on the fast path. The same holds for [`maxDataDepth`](options.md#maxdatadepth): the fast path stops at the first check that decides the result (an `anyOf` branch or `contains` item that accepts, a keyword that fails inside `not`, `if` or a `oneOf` branch) and does not descend into data it no longer needs, while the regular validator evaluates every keyword. For data that is nested past the limit only in such a part, the first call on a schema reports `MAX_DATA_DEPTH_EXCEEDED` and later cached calls give the result the schema defines.
- Compile once (for example at startup) and reuse the function. The cache is bounded, so an evicted schema is transparently recompiled on its next call.

## Built-in formats

z-schema ships with validators for all standard JSON Schema formats:

<!-- Keep this table in sync with the same table in skills/custom-format-validators/SKILL.md. -->

| Format                  | Validates                                                                          |
| ----------------------- | ---------------------------------------------------------------------------------- |
| `date`                  | RFC 3339 full-date (`2024-01-15`)                                                  |
| `date-time`             | RFC 3339 date-time (`2024-01-15T09:30:00Z`)                                        |
| `time`                  | RFC 3339 time (`09:30:00Z`)                                                        |
| `email`                 | RFC 5321 email address                                                             |
| `idn-email`             | RFC 6531 internationalized email address, without address literals                 |
| `hostname`              | RFC 1123 hostname                                                                  |
| `host-name`             | Alias for `hostname`                                                               |
| `idn-hostname`          | Internationalized hostname                                                         |
| `ipv4`                  | IPv4 address                                                                       |
| `ipv6`                  | IPv6 address                                                                       |
| `uri`                   | RFC 3986 URI                                                                       |
| `strict-uri`            | RFC 3986 URI, validated strictly (also what `strictUris: true` swaps in for `uri`) |
| `uri-reference`         | URI or relative reference                                                          |
| `uri-template`          | RFC 6570 URI Template (full ABNF, Errata 6937)                                     |
| `iri`                   | Internationalized URI                                                              |
| `iri-reference`         | Internationalized URI reference                                                    |
| `json-pointer`          | RFC 6901 JSON Pointer                                                              |
| `relative-json-pointer` | Relative JSON Pointer                                                              |
| `regex`                 | ECMA-262 regex                                                                     |
| `duration`              | ISO 8601 duration                                                                  |
| `uuid`                  | RFC 4122 UUID                                                                      |

## Register a custom format

Register a sync format validator (must return a boolean):

```javascript
ZSchema.registerFormat('xstring', (str) => {
  return str === 'xxx';
});
```

Register an async format validator (return a `Promise<boolean>`). Requires using async validation mode:

```javascript
ZSchema.registerFormat('xstring', async (str) => {
  await someAsyncCheck(str);
  return str === 'xxx';
});
```

Any promise-like value (an object or function with a `then` method) returned by a format validator is awaited, not only a native `Promise`. An asynchronous result is valid only when it settles with exactly `true`; a synchronous result is valid when it is truthy.

Applicators wait for asynchronous formats before deciding whether their subschemas match. For example, `not` negates the completed result, and `if` selects `then` or `else` after its condition completes. Validation also waits for asynchronous formats in the selected branch. In drafts with `unevaluatedProperties` or `unevaluatedItems`, the corresponding annotation checks run after those results are available, so those schemas also wait for async formats.

A rejected format promise counts as an invalid format, so under `not` it makes the data valid. Catch operational errors inside the format function if that is not intended.

An exception thrown during validation (for example from a `customValidator`) is thrown by the sync variant, rejects the async promise, or becomes the safe variants' `err`. In every variant, whatever was thrown is converted to a `ValidateError` (same message, no `details`) with the original value as `cause`. The same holds for `validateSchema()` and `compile()`. Usage errors such as an unknown schema id or a missing `schemaPath` are `ValidateError`s too. This applies to the validation APIs (`validate`, `validateSchema`, `compile` and their safe/async forms); constructor misuse (`new ZSchema()`, an unknown option) and helpers such as `setRemoteReference()` may throw a plain `Error`.

Error order: in async mode, errors from delayed decisions (including `unevaluatedProperties` keys validated by an async schema) are added after later sibling errors, so the order of `details` can differ from sync mode.

A subschema is shared when many paths of a schema lead to it, or when it is recursive and several branches lead back to it. In a schema with shared subschemas, custom async formats behave as follows:

- A format function is called once per value. If a [`customValidator`](options.md#customvalidator) changes an object or array, the function is called again for it.
- The validation awaits all results before it reports any.
- Format errors appear in schema order.
- With `breakOnFirstError`, formats behind the first error are not called, and the validation does not wait for the others. With a `customValidator`, it waits for those started before the error.
- A timeout reports only `ASYNC_TIMEOUT`.

With a `customValidator` and custom formats on such a schema, the synchronous custom formats are called in one more pass. The earlier passes give a format function the data before the `customValidator` has changed it, and ignore what the function throws.

The default timeout for async format validation is 2000ms, configurable per instance:

```javascript
const validator = ZSchema.create({ asyncTimeout: 5000 });
```

### List registered formats

```javascript
const registeredFormats = ZSchema.getRegisteredFormats();
// returns an array of all globally registered format names
```

## Automatic downloading of remote schemas

Automatic downloading of remote schemas was removed from version `3.x` but is still possible with `ZSchema.setSchemaReader`. See the [usage guide](usage.md#remote-references) for details and [security.md](security.md#schema-readers-and-remote-references) for guidance on readers.

## Prefill default values to object using format

Using format validators, you can pre-fill values into objects:

```javascript
ZSchema.registerFormat('fillHello', (obj) => {
  obj.hello = 'world';
  return true;
});

const data = {};
const schema = { type: 'object', format: 'fillHello' };

validator.validate(data, schema);
// data.hello === 'world'
```

On a cached schema (a function returned by `compile()`, or a schema object validated before), a custom format validator may be called before other keywords of the same schema are checked, and is called again when the data turns out to be invalid. Validators should therefore not have effects that other keywords of the schema depend on, and their effects should be safe to repeat (see [`customFormats`](options.md#customformats) for examples). Callback-style validators are not affected.

## Unicode Patterns

Fully supports [Unicode property escapes](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Guide/Regular_expressions/Unicode_property_escapes) in JSON Schema `pattern` values (e.g., `\p{L}`). This allows patterns that match Unicode character properties such as letters, numbers, or scripts, in any JavaScript environment that supports them (Node.js >= 10, all modern browsers).

```json
{
  "type": "string",
  "pattern": "^\\p{L}+$"
}
```

z-schema automatically uses the `u` (Unicode) flag for patterns containing Unicode property escapes. If your environment does not support them, such patterns are reported as invalid.

A `pattern` that contains a code point escape is compiled with the `u` flag as a whole, like one with a property escape:

```json
{
  "type": "string",
  "pattern": "^[\\u{1F600}]$"
}
```

The pattern must therefore be valid in unicode mode. A pattern that mixes a code point escape with syntax only legacy mode accepts is reported as an invalid pattern. A backslash, `u` and braces that hold only hex digits (decimal digits included, as in `\u{2}`) always name a code point and are never a repetition of the letter `u`; with a comma inside the braces (`\u{2,}`) the pattern stays in legacy mode. A code point above `10FFFF` is an invalid pattern.

## Keyword field

Error details include a `keyword` field indicating which schema keyword triggered the error (for example: `"required"`, `"type"`, `"minLength"`).

```json
{
  "message": "Missing required property",
  "code": "OBJECT_MISSING_REQUIRED_PROPERTY",
  "params": ["name"],
  "path": "#/",
  "keyword": "required"
}
```

## unevaluatedProperties / unevaluatedItems

Full annotation-based support for `unevaluatedProperties` (draft-2019-09+) and `unevaluatedItems` (draft-2019-09+), including:

- **Schema-valued** `unevaluatedProperties` / `unevaluatedItems` (not just `false` — unevaluated entries are validated against the provided schema)
- **Applicator traversal**: annotations are collected through `allOf`, `anyOf` (matching branches only), `oneOf` (matching branches only), `if`/`then`/`else` (condition-dependent), `dependentSchemas`, and `$ref`
- **`contains` interaction** (draft-2020-12): items matching a `contains` schema are considered evaluated for `unevaluatedItems`
- **Dynamic references**: `$recursiveRef`/`$recursiveAnchor` (draft-2019-09) and `$dynamicRef`/`$dynamicAnchor` (draft-2020-12) are resolved dynamically using scope stacks
- **Cousin isolation**: `unevaluatedProperties`/`unevaluatedItems` inside a sub-schema (e.g., `allOf[1]`) only sees annotations from its own schema scope, not from sibling applicators
- **Boolean schemas**: `true` as a sub-schema validates all data but does not mark any properties or items as evaluated
- **`additionalProperties`** tracking: when present (as `true` or a schema), marks all non-`properties`/non-`patternProperties` keys as evaluated
