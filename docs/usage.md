# Library Usage Guide

How to use z-schema as a dependency in other projects for JSON Schema validation. Supports JSON Schema **draft-04**, **draft-06**, **draft-07**, **draft-2019-09**, and **draft-2020-12** (latest).

## Installation

```bash
npm install z-schema
```

## Import

```typescript
// ESM / TypeScript
import ZSchema from 'z-schema';
```

```typescript
// Or named import
import { ZSchema } from 'z-schema';
```

```typescript
// CommonJS
const ZSchema = require('z-schema');
```

## Creating a Validator

Always use `ZSchema.create()` — never `new ZSchema()`.

```typescript
const validator = ZSchema.create();
```

### With Options

```typescript
const validator = ZSchema.create({
  version: 'draft2020-12', // 'draft-04' | 'draft-06' | 'draft-07' | 'draft2019-09' | 'draft2020-12' | 'none' (default: 'draft2020-12')
  breakOnFirstError: false, // stop at first error (default: false)
  noEmptyStrings: true, // reject empty strings for type 'string' (default: false)
  noEmptyArrays: true, // reject empty arrays for type 'array' (default: false)
  noTypeless: true, // require 'type' in schemas (default: false)
  strictMode: false, // enable multiple strict checks at once (default: false)
  ignoreUnknownFormats: false, // suppress UNKNOWN_FORMAT errors for older drafts (default: false; modern drafts ignore unknown formats unless formatAssertions is true and the meta-schema opts in)
  formatAssertions: null, // null=always assert, true=respect vocabulary (2019-09/2020-12 assert only if the meta-schema opts in), false=annotation-only (default: null)
  ignoreUnresolvableReferences: false, // skip unresolvable $ref (default: false)
  maxRecursionDepth: 100, // max depth for internal traversal (prevents stack overflow on deep schemas/data)
  maxDataDepth: 500, // max nesting depth of the validated data; Infinity = no limit (default: 500)
  sizeLimitsFirst: true, // a value over maxLength / maxItems / maxProperties skips the other content checks of that schema node (default: true)
  maxRepeatedChecks: 100000, // max times a shared subschema is checked again for the same value; Infinity = no limit (default: 100000)
  maxErrors: 1000, // max error details reported per validate() call, counting nested `inner` details; Infinity = no limit (default: 1000)
});
```

See [Options](options.md) for the full list of options and detailed descriptions.

## Validation Modes

### Sync (throws on error) — default

```typescript
const validator = ZSchema.create();

try {
  validator.validate(data, schema);
  // validation passed — returns true
} catch (err) {
  console.log(err.name); // 'ValidateError'
  console.log(err.message); // summary message
  console.log(err.details); // SchemaErrorDetail[]
}
```

### Sync Safe (returns result object)

```typescript
const validator = ZSchema.create({ safe: true });

const result = validator.validate(data, schema);
// result: { valid: boolean, err?: ValidateError }
if (!result.valid) {
  console.log(result.err?.details);
}
```

Or use the convenience method on a regular validator:

```typescript
const validator = ZSchema.create();
const result = validator.validateSafe(data, schema);
```

### Async (promise, throws on error)

Required when using async format validators.

```typescript
const validator = ZSchema.create({ async: true });

try {
  await validator.validate(data, schema);
  // validation passed
} catch (err) {
  console.log(err.details);
}
```

### Async Safe (promise, returns result object)

```typescript
const validator = ZSchema.create({ async: true, safe: true });

const result = await validator.validate(data, schema);
if (!result.valid) {
  console.log(result.err?.details);
}
```

## Schema Validation & Pre-compilation

Pre-validate and compile schemas at startup for better runtime performance:

```typescript
const validator = ZSchema.create();

const schemas = [
  {
    id: 'person',
    type: 'object',
    properties: {
      name: { type: 'string' },
      age: { type: 'integer', minimum: 0 },
    },
    required: ['name'],
  },
  {
    id: 'team',
    type: 'object',
    properties: {
      members: { type: 'array', items: { $ref: 'person' } },
    },
  },
];

// Compile + validate all schemas (resolves cross-references)
try {
  validator.validateSchema(schemas);
} catch (err) {
  console.log('Schema validation failed:', err.details);
}

// Now validate data using the compiled schema ID
validator.validate({ name: 'Alice', age: 30 }, 'person');
```

### Compile to a Reusable Function

`compile(schema)` validates the schema up front and returns a function with the same return type as the variant's `validate()`. It behaves like passing the schema object to `validate()`, but is faster on hot paths (valid data on supported schemas takes a fast path; results are identical). Compile once at startup and reuse the function. See [features.md](features.md#compile-a-schema-to-a-reusable-function).

```typescript
const validator = ZSchema.create();
const validateUser = validator.compile({ type: 'object', required: ['name'] }); // throws if the schema is invalid

validateUser({ name: 'Alice' }); // true, or throws ValidateError
```

### Reserved Keys

Keys that start with `__$` are reserved for the state z-schema keeps on its own copy of a schema. In a schema you pass in (to `validate()`, `validateSchema()`, `compile()` or `setRemoteReference()`, or from a [schema reader](#automatic-schema-reader)) such keys are ignored wherever a keyword can appear, the values of keywords z-schema does not know (for example `x-meta`) included; a `customValidator` does not see them either. What is kept as it is: the entries of `properties`, `patternProperties`, `$defs`, `definitions`, `dependencies`, `dependentSchemas` and `dependentRequired`, whatever their names, and everything under `enum`, `const`, `default` and `examples`.

A schema you pass in is cloned before it is compiled, so your object is never modified. A schema registered as a JSON string is parsed and then cloned the same way, so the nesting limit (`maxRecursionDepth`) applies to it too.

## Error Handling

`ValidateError` (thrown or returned) has:

- `.name` — `'ValidateError'`
- `.message` — summary string
- `.details` — array of `SchemaErrorDetail`:

```typescript
interface SchemaErrorDetail {
  message: string; // "Expected type string but found type number"
  code: string; // "INVALID_TYPE"
  params: (string | number | Array<string | number>)[]; // ["string", "number"]
  path: string | Array<string | number>; // "#/age" or ["age"]
  schemaPath?: Array<string | number>; // ["properties", "age", "type"]
  title?: string; // schema title if present
  description?: string; // schema description if present
  inner?: SchemaErrorDetail[]; // sub-errors for anyOf/oneOf/not
  schemaId?: string; // schema id if present
  keyword?: string; // schema keyword that caused the error (e.g. "required", "type")
}
```

`schemaPath` tracks the `properties`, `patternProperties`, `additionalProperties`, `items`, `prefixItems` and `additionalItems` segments (with the property name, pattern or index), and a trailing `type` for type errors. In draft-04, draft-06 and draft-07, errors inside a `$ref` target carry a `schemaPath` relative to that target. `schemaId` is looked up by applying the failing data path to the root schema and taking the `$id` (or `id`) of the closest object found there, falling back to the root schema's; it is reliable for the root id, not for ids of nested subschemas.

A failed validation reports at most `maxErrors` details (default 1000, counted through `inner`), and `err.truncated` is `true` when the limit left out at least one detail. Validity is not affected; see [options.md#maxerrors](options.md#maxerrors).

```typescript
const { valid, err } = validator.validateSafe(data, schema);
if (!valid && err?.truncated) {
  console.log(`showing the first ${err.details?.length} errors`);
}
```

### Error Codes

Common error codes (defined in `src/errors.ts`):

| Code                               | Meaning                                           |
| ---------------------------------- | ------------------------------------------------- |
| `INVALID_TYPE`                     | Value type does not match schema `type`           |
| `INVALID_FORMAT`                   | Value fails format validation                     |
| `ENUM_MISMATCH`                    | Value not in `enum` list                          |
| `ANY_OF_MISSING`                   | No schema in `anyOf` matched                      |
| `ONE_OF_MISSING`                   | No schema in `oneOf` matched                      |
| `ONE_OF_MULTIPLE`                  | Multiple schemas in `oneOf` matched               |
| `NOT_PASSED`                       | Data matched `not` schema                         |
| `OBJECT_MISSING_REQUIRED_PROPERTY` | Missing required property                         |
| `OBJECT_ADDITIONAL_PROPERTIES`     | Extra property not allowed                        |
| `ARRAY_LENGTH_SHORT`               | Array below `minItems`                            |
| `ARRAY_LENGTH_LONG`                | Array above `maxItems`                            |
| `MINIMUM` / `MAXIMUM`              | Number out of range                               |
| `MIN_LENGTH` / `MAX_LENGTH`        | String length out of range                        |
| `PATTERN`                          | String does not match `pattern`                   |
| `UNRESOLVABLE_REFERENCE`           | `$ref` could not be resolved                      |
| `CONST`                            | Value does not match `const` (draft-06+)          |
| `CONTAINS`                         | Array has no item matching `contains` (draft-06+) |
| `PROPERTY_NAMES`                   | Property name fails `propertyNames` (draft-06+)   |
| `ARRAY_UNEVALUATED_ITEMS`          | Unevaluated items not allowed (draft-2019-09+)    |
| `OBJECT_UNEVALUATED_PROPERTIES`    | Unevaluated property not allowed (draft-2019-09+) |
| `MAX_DATA_DEPTH_EXCEEDED`          | Data nested deeper than `maxDataDepth`            |
| `MAX_REPEATED_CHECKS_EXCEEDED`     | Repeated checks exceed `maxRepeatedChecks`        |

### Filtering Errors

Use `ValidateOptions` to include or exclude specific error codes:

```typescript
// Only report type errors
validator.validate(data, schema, { includeErrors: ['INVALID_TYPE'] });

// Suppress minimum-length errors
validator.validate(data, schema, { excludeErrors: ['MIN_LENGTH'] });
```

### Validating Sub-schemas

Target a specific path within a schema:

```typescript
validator.validate(data, schema, { schemaPath: '#/properties/address' });
```

## Remote References

> **Important:** Static remote references (`ZSchema.setRemoteReference`) are stored in a **global cache shared across all `ZSchema` instances** in the same process. This is intentional — it allows meta-schemas and common references to be registered once and reused everywhere. However, you must not register conflicting schemas under the same URI from different parts of your application, as the last write wins silently. Instance-level references (`validator.setRemoteReference`) are scoped to that instance and take precedence over global ones.

### Manual

```typescript
// Set a remote reference before validation
ZSchema.setRemoteReference('http://example.com/schemas/address.json', addressSchema);

// Or on an instance
validator.setRemoteReference('http://example.com/schemas/person.json', personSchema);
```

### Automatic (Schema Reader)

Set a sync function that loads schemas on demand when a `$ref` is encountered. The reader is shared by every instance in the process. Serve the schemas you intend to serve, for example from a map keyed by URI:

```typescript
const schemas = new Map<string, JsonSchema>([
  ['http://example.com/schemas/address.json', addressSchema],
  ['http://example.com/schemas/person.json', personSchema],
]);

ZSchema.setSchemaReader((uri) => schemas.get(uri));
```

The object a reader returns is not modified: z-schema compiles a copy of it, so a reader can return the same object on every call.

See [security.md](security.md#schema-readers-and-remote-references) for guidance on readers.

### Schema Ids and Precedence

A validator resolves a URI against its registered entries: schemas added with `ZSchema.setRemoteReference()` (global, shared by all instances), the bundled meta-schemas, schemas added with `validator.setRemoteReference()` (that instance), and schemas loaded by a schema reader. Ids declared (`$id` / `id`) inside a registered schema are protected like the schema itself.

A schema you pass to `validate()`, `compile()` or `validateSchema()` also enters the ids it declares on that validator, so later calls can reference it by id. A registered schema always takes precedence over an id declared this way: when the URI is already registered, the declaration is skipped, the schema still validates, and references to its own root id resolve to itself.

```typescript
const validator = ZSchema.create();
validator.setRemoteReference('http://example.com/schemas/address.json', addressSchema);

// Declares the same $id as the registered schema
validator.validate(data, { $id: 'http://example.com/schemas/address.json', type: 'object' });

// Still means the registered addressSchema
validator.validate(address, { $ref: 'http://example.com/schemas/address.json' });
```

Among ids declared by schemas you pass to `validate()`, `compile()` or `validateSchema()` the last declaration wins, and a validator keeps the ids it has seen for its lifetime. Among ids nested in different registered schemas the first one entered stays, and a registration made with `setRemoteReference()` replaces it. Register shared schemas before the first schema that references them is used, because a schema that is already compiled keeps the targets it resolved. When schemas come from sources that do not know each other, give each source its own validator (`ZSchema.create()` is cheap) and register shared schemas with `setRemoteReference()`.

### Diagnosing Missing References

```typescript
const { valid, err } = validator.validateSafe(data, schema);
if (!valid && err) {
  const missing = validator.getMissingReferences(err); // all unresolved $refs
  const remote = validator.getMissingRemoteReferences(err); // only remote URIs
  // Fetch and register missing schemas, then retry
}
```

## Custom Format Validators

### Global (shared across all instances)

```typescript
ZSchema.registerFormat('my-format', (value) => {
  if (typeof value !== 'string') return true; // skip non-strings
  return /^[A-Z]{3}-\d{4}$/.test(value);
});
```

### Instance-scoped

```typescript
const validator = ZSchema.create();
validator.registerFormat('my-format', (value) => {
  /* ... */
});
```

### Async Format Validators

Return a `Promise<boolean>`. Requires using async validation mode.

```typescript
validator.registerFormat('user-exists', async (value) => {
  if (typeof value !== 'number') return false;
  const user = await db.findUser(value);
  return user != null;
});

const asyncValidator = ZSchema.create({ async: true });
await asyncValidator.validate(data, schema);
```

### Via Options (at creation time)

```typescript
const validator = ZSchema.create({
  customFormats: {
    'my-format': (value) => typeof value === 'string' && value.length > 0,
  },
});
```

## Draft Version Comparison

| Feature                 | Draft-04                    | Draft-06                                   | Draft-07                   | Draft-2019-09                      | Draft-2020-12 (latest)                  |
| ----------------------- | --------------------------- | ------------------------------------------ | -------------------------- | ---------------------------------- | --------------------------------------- |
| Schema ID               | `id`                        | `$id`                                      | `$id`                      | `$id`, `$anchor`                   | `$id`, `$anchor`                        |
| Exclusive min/max       | `exclusiveMinimum: boolean` | `exclusiveMinimum: number`                 | `exclusiveMinimum: number` | `exclusiveMinimum: number`         | `exclusiveMinimum: number`              |
| `const`                 | N/A                         | Supported                                  | Supported                  | Supported                          | Supported                               |
| `contains`              | N/A                         | Supported                                  | Supported                  | + `minContains`/`maxContains`      | + `minContains`/`maxContains`           |
| `propertyNames`         | N/A                         | Supported                                  | Supported                  | Supported                          | Supported                               |
| `if`/`then`/`else`      | N/A                         | N/A                                        | Supported                  | Supported                          | Supported                               |
| `$defs`                 | N/A                         | N/A                                        | N/A                        | Supported                          | Supported                               |
| `dependentRequired`     | N/A                         | N/A                                        | N/A                        | Supported                          | Supported                               |
| `dependentSchemas`      | N/A                         | N/A                                        | N/A                        | Supported                          | Supported                               |
| `unevaluatedItems`      | N/A                         | N/A                                        | N/A                        | Supported                          | Supported                               |
| `unevaluatedProperties` | N/A                         | N/A                                        | N/A                        | Supported                          | Supported                               |
| `prefixItems`           | N/A                         | N/A                                        | N/A                        | N/A                                | Supported (replaces array-form `items`) |
| `$dynamicRef`           | N/A                         | N/A                                        | N/A                        | `$recursiveRef`/`$recursiveAnchor` | `$dynamicRef`/`$dynamicAnchor`          |
| Boolean schemas         | N/A                         | `true` (accept all) / `false` (reject all) | Supported                  | Supported                          | Supported                               |
| Default version         | —                           | —                                          | —                          | —                                  | **Default** (`version: 'draft2020-12'`) |

To use a specific version:

```typescript
const validator = ZSchema.create({ version: 'draft2020-12' });
```

## Browser Usage (UMD)

```html
<script src="node_modules/z-schema/umd/ZSchema.min.js"></script>
<script>
  var validator = ZSchema.create();
  try {
    validator.validate({ name: 'test' }, { type: 'object' });
  } catch (err) {
    console.log(err.details);
  }
</script>
```

## CLI

```bash
npm install -g z-schema

# Validate a schema
z-schema mySchema.json

# Validate JSON against a schema
z-schema mySchema.json myData.json

# With strict mode
z-schema --strictMode mySchema.json myData.json

# Pick the draft (draft-04, draft-06, draft-07, draft2019-09, draft2020-12)
z-schema --draft draft-07 mySchema.json myData.json

# Allow file $refs from a directory other than the schema's own
z-schema --refRoot ./schemas ./schemas/api/root.json data.json
```

- `--draft <version>` sets the `version` option (default: `draft2020-12`).
- `--refRoot <dir>` sets the reference root (default: the directory of the schema file). `<dir>` must be a directory.
- A schema that declares no id is identified by the `file:` URL of its path (`id` for draft-04, `$id` otherwise), so relative file `$ref`s resolve next to the schema file, from any working directory.
- An id the schema declares is kept. A relative one is resolved against the file's location; an absolute one (for example `https://example.com/schema.json`) becomes the base for the schema's relative `$ref`s, which are then fetched from there and not read from disk.

### References

#### File references

A file `$ref` is read only from inside the reference root: the schema file's directory, or the directory given with `--refRoot <dir>`. Links are resolved first, and the file they lead to must be inside the root. A reference to a network or device path, or a `file:` reference that names a host, is not read. Schemes other than `file:` and `https:` are not read. A scheme-less reference that is not resolved against a `file:` id is resolved against the working directory. `--refRoot` applies to file references only: not to `https` references, and not to the files named on the command line. A reference outside the root prints:

```
The reference is outside the reference root and is not read: <url>
Use --refRoot <dir> to allow references inside another directory.
```

#### Remote references

`https` references are downloaded; `http:` is refused. A download is limited to 10 MB and 30 seconds, and redirects are not followed. The CLI does not contact `localhost`, hosts ending in `.local`, or addresses in the loopback, private, link-local, shared (`100.64.0.0/10`), benchmarking, multicast and other reserved ranges it lists, including the IPv6 ranges that embed an IPv4 address (NAT64, 6to4, Teredo). A downloaded reference that is not valid JSON is reported and stops the run.

## TypeScript Types

All types are exported from the package:

```typescript
import type {
  JsonSchema, // Schema type (all supported drafts union)
  JsonSchemaCommon, // Properties common to all drafts
  JsonSchemaDraft4, // Draft-04 specific (id, boolean exclusiveMin/Max)
  JsonSchemaDraft6, // Draft-06 specific ($id, const, contains, propertyNames, examples)
  JsonSchemaDraft7, // Draft-07 (extends Draft-06 + if/then/else, content*)
  JsonSchemaDraft201909, // Draft 2019-09 (extends Draft-07 + $defs, $anchor, dependent*, unevaluated*, ...)
  JsonSchemaDraft202012, // Draft 2020-12 (extends 2019-09 + $dynamicAnchor/Ref, prefixItems)
  JsonSchemaVersion, // 'draft-04' | 'draft-06' | 'draft-07' | 'draft2019-09' | 'draft2020-12'
  JsonSchemaType, // 'string' | 'number' | 'integer' | 'boolean' | 'object' | 'array' | 'null'
  ZSchemaOptions, // Configuration options
  ValidateOptions, // Per-call options (schemaPath, includeErrors, excludeErrors)
  ValidateResponse, // { valid: boolean, err?: ValidateError }
  SchemaErrorDetail, // Individual error detail
  ErrorCode, // keyof typeof Errors
  FormatValidatorFn, // (input: unknown) => boolean | PromiseLike<boolean>
  SchemaReader, // (uri: string) => JsonSchema | undefined
} from 'z-schema';

import { ValidateError } from 'z-schema';
```
