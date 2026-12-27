# Migration Guide

This guide covers breaking changes and upgrade steps for major z-schema releases.

---

## Upgrading to v12

v12 is a major release that makes **draft-2020-12** the default JSON Schema version and adds full support for **draft-2019-09** and **draft-2020-12**.

### Breaking Changes

#### 1. Default schema version is now `draft2020-12`

Previously the default was `draft-07` (v11). If your schemas rely on draft-04/06/07 behavior, set the version explicitly:

```typescript
const validator = ZSchema.create({ version: 'draft-07' });
```

Or declare `$schema` in every schema document:

```json
{ "$schema": "http://json-schema.org/draft-07/schema#" }
```

#### 2. Schema keyword changes in draft-2020-12

If you adopt the new default, some keywords have changed meaning:

| Old (draft-04/06/07)     | New (draft-2020-12)              | Notes                                                            |
| ------------------------ | -------------------------------- | ---------------------------------------------------------------- |
| `id`                     | `$id`                            | `id` still works in draft-04 mode                                |
| `definitions`            | `$defs`                          | `definitions` still works but `$defs` is preferred               |
| `items` (tuple form)     | `prefixItems`                    | `items: [...]` → `prefixItems: [...]`                            |
| `additionalItems`        | `items` (single schema)          | When used with `prefixItems`, `items` replaces `additionalItems` |
| `dependencies` (schemas) | `dependentSchemas`               | Split into `dependentSchemas` + `dependentRequired`              |
| `dependencies` (arrays)  | `dependentRequired`              | See above                                                        |
| —                        | `unevaluatedProperties`          | New in 2019-09                                                   |
| —                        | `unevaluatedItems`               | New in 2020-12                                                   |
| —                        | `$dynamicRef` / `$dynamicAnchor` | Replaces `$recursiveRef` / `$recursiveAnchor`                    |

See [docs/migrating-schemas](../skills/migrating-json-schemas/) for detailed schema migration guidance.

#### 3. Format is annotation-only by default for draft-2019-09 / draft-2020-12

In these drafts, the JSON Schema specification treats `format` as annotation-only — unknown formats no longer produce `UNKNOWN_FORMAT` errors, and format validators are not enforced unless explicitly opted into. This changes validation behavior if you relied on format assertions.

To restore the legacy always-assert behavior:

```typescript
const validator = ZSchema.create({ formatAssertions: null });
```

To opt into vocabulary-aware behavior (recommended):

```typescript
const validator = ZSchema.create({ formatAssertions: true });
```

See [options.md#formatassertions](options.md#formatassertions) for details.

#### 4. New `maxRecursionDepth` safeguard (default: 100)

A new `maxRecursionDepth` option (default: `100`) limits the depth of internal traversal functions (`deepClone`, `areEqual`, `findId`, `collectIds`, `collectReferences`, `collectEvaluated`). This prevents stack overflows on pathologically deep or circular schemas/data.

If your schemas or data are legitimately deeply nested, you may see a new `MAX_RECURSION_DEPTH_EXCEEDED` error. Increase the limit:

```typescript
const validator = ZSchema.create({ maxRecursionDepth: 500 });
```

#### 5. New error codes

The following error codes are new in v12 and may appear in validation results:

| Code                               | When                                                                   |
| ---------------------------------- | ---------------------------------------------------------------------- |
| `ARRAY_UNEVALUATED_ITEMS`          | `unevaluatedItems: false` rejects unmatched array items (2019-09+)     |
| `OBJECT_UNEVALUATED_PROPERTIES`    | `unevaluatedProperties: false` rejects unmatched properties (2019-09+) |
| `COLLECT_EVALUATED_DEPTH_EXCEEDED` | Schema nesting too deep during unevaluated item/property collection    |
| `MAX_RECURSION_DEPTH_EXCEEDED`     | Internal traversal exceeded `maxRecursionDepth`                        |

#### 6. New TypeScript types

Two new draft-specific schema interfaces are exported:

- `JsonSchemaDraft201909` — extends `JsonSchemaDraft7`, adds `$defs`, `$anchor`, `$vocabulary`, `$recursiveAnchor`/`$recursiveRef`, `dependentSchemas`/`dependentRequired`, `unevaluatedItems`/`unevaluatedProperties`, `maxContains`/`minContains`
- `JsonSchemaDraft202012` — extends `JsonSchemaDraft201909`, adds `$dynamicAnchor`/`$dynamicRef`, `prefixItems`

The `JsonSchemaVersion` union type now includes `'draft2019-09'` and `'draft2020-12'`.

### Changes in 12.x releases

#### CLI: file references outside the schema's directory

A schema whose `$ref` names a file outside its own directory (for example `../common/defs.json`) needs `--refRoot <dir>`, where `<dir>` is a directory that contains both the schema and the referenced file. The error message names the option.

#### maxRepeatedChecks and customValidator: repeated subschemas in 12.10.0

With default options, one `validate()` call checks a shared subschema again for the same value at most 100000 times, not counting the first 16 repeats of each value. A shared subschema is one that many paths of a schema lead to, or a recursive one with several branches back to it. A validation that needs more ends with `MAX_REPEATED_CHECKS_EXCEEDED`. Set `maxRepeatedChecks` higher, or to `Infinity`, to change that:

```typescript
const validator = ZSchema.create({ maxRepeatedChecks: Infinity });
```

A `customValidator` runs once per shared subschema and data location, not once per path, because the validation reuses the earlier result. It runs again only where that result cannot be reused. A validator that counts its calls, or that changes the schema, sees the difference. No option runs it once per path.

See [options.md#maxrepeatedchecks](options.md#maxrepeatedchecks) and [options.md#customvalidator](options.md#customvalidator) for details.

#### unevaluatedProperties and unevaluatedItems behind `$dynamicRef` and `$recursiveRef` in 12.10.0

The keywords now count the properties and items that the reference's actual target evaluates. Before, they could look at another target than validation did, so a schema that combines them with a `$dynamicRef` or `$recursiveRef` may accept data that it rejected before, or the other way round.

#### maxDataDepth: data nested deeper than 500 levels is invalid by default

With default options, data nested deeper than 500 levels is reported as invalid with `MAX_DATA_DEPTH_EXCEEDED`. Set `maxDataDepth` higher, or to `Infinity`, to change that:

```typescript
const validator = ZSchema.create({ maxDataDepth: Infinity });
```

See [options.md#maxdatadepth](options.md#maxdatadepth) for details.

#### sizeLimitsFirst: fewer error details for a value over a size limit

With default options, a value that exceeds `maxLength`, `maxItems` or `maxProperties` reports that error without the errors of the keywords of the same schema object that depend on its content (`pattern`, `format`, `contentEncoding`, `contentMediaType`, `uniqueItems`, `contains`, `unevaluatedItems`, `additionalItems`, `properties`, `patternProperties`, `additionalProperties`, `propertyNames`, `unevaluatedProperties`) and without the errors of its items and property values. Validity is unchanged. An array or object over its size limit is not entered, so where it is also nested past [`maxDataDepth`](options.md#maxdatadepth) the result is the size error and not `MAX_DATA_DEPTH_EXCEEDED`; where that value is in a branch of `anyOf`, `oneOf`, `not` or `if`, the branch fails with the size error and the validation goes on to the result the schema defines instead of raising `MAX_DATA_DEPTH_EXCEEDED`. Validators with a `customValidator` are not affected. Set `sizeLimitsFirst: false` to report all of them:

```typescript
const validator = ZSchema.create({ sizeLimitsFirst: false });
```

See [options.md#sizelimitsfirst](options.md#sizelimitsfirst) for details.

#### maxErrors: at most 1000 error details by default

A failed validation reports at most 1000 error details (counted through `inner`). Validity is unchanged. `err.truncated` is `true` when the limit left out at least one detail while the data was validated. Set `maxErrors: Infinity` to get every detail:

```typescript
const validator = ZSchema.create({ maxErrors: Infinity });
```

See [options.md#maxerrors](options.md#maxerrors) for details.

The internal `ReportOptions` type and the three-argument `Report` constructor are gone from the published type declarations (they were not part of the documented API).

---

## Upgrading to v11

v11 changed the default JSON Schema version to **draft-07**.

### Breaking Changes

#### 1. Default schema version is now `draft-07`

Previously the default was `draft-06` (v10). If your schemas rely on draft-04/06 behavior, set the version explicitly:

```typescript
const validator = ZSchema.create({ version: 'draft-06' });
```

---

## Upgrading to v10

v10 changed the default JSON Schema version to **draft-06**.

### Breaking Changes

#### 1. Default schema version is now `draft-06`

Previously the default was `draft-04` (v8/v9). If your schemas rely on draft-04 behavior, set the version explicitly:

```typescript
const validator = ZSchema.create({ version: 'draft-04' });
```

---

## Upgrading to v9

v9 introduced the factory API and removed direct constructor access.

### Breaking Changes

#### 1. `new ZSchema()` → `ZSchema.create()`

```diff
- const validator = new ZSchema({ strictMode: true });
+ const validator = ZSchema.create({ strictMode: true });
```

#### 2. Four typed class variants

`ZSchema.create()` returns a specifically typed instance based on `async` and `safe` options:

| Options                       | Returns            | `validate()` signature                       |
| ----------------------------- | ------------------ | -------------------------------------------- |
| `{}`                          | `ZSchema`          | `(json, schema) => true` (throws)            |
| `{ safe: true }`              | `ZSchemaSafe`      | `(json, schema) => { valid, err? }`          |
| `{ async: true }`             | `ZSchemaAsync`     | `(json, schema) => Promise<true>`            |
| `{ async: true, safe: true }` | `ZSchemaAsyncSafe` | `(json, schema) => Promise<{ valid, err? }>` |

#### 3. `validate()` throws by default

In earlier versions, `validate()` returned a boolean and errors were retrieved via `getLastErrors()`. In v9+, the default `validate()` throws a `ValidateError` on failure:

```diff
- const valid = validator.validate(data, schema);
- if (!valid) {
-   const errors = validator.getLastErrors();
- }
+ try {
+   validator.validate(data, schema);
+ } catch (error) {
+   console.log(error.details); // array of SchemaErrorDetail
+ }
```

Or use safe mode for a non-throwing API:

```typescript
const validator = ZSchema.create({ safe: true });
const result = validator.validate(data, schema);
if (!result.valid) {
  console.log(result.err!.details);
}
```

#### 4. `getLastError()` / `getLastErrors()` removed

These methods no longer exist. Errors are now returned directly from `validate()` — either thrown as `ValidateError` (default mode) or returned in the `err` field (safe mode).

#### 5. `isValid()` removed

Use `validate()` directly. In safe mode, check `result.valid`.

#### 6. `compileSchema()`, `getMissingReferences()`, `getMissingRemoteReferences()`, `getResolvedSchema()` removed

These utility methods were removed from the public API.

#### 7. `setRemoteReference()` is now static only

The instance method was removed. Use `ZSchema.setRemoteReference()` instead.

#### 8. `validateAsyncSafe()` return type changed

The return type changed from `{ valid, errs? }` to `{ valid, err? }` (singular `err` of type `ValidateError`).

---

## Upgrading to v8

v8 introduced automatic JSON Schema draft version detection.

### Breaking Changes

#### 1. Schemas without `$schema` are treated as draft-04

Previously, schemas missing `$schema` were validated without strict draft semantics. In v8+, `$schema` is automatically set to `http://json-schema.org/draft-04/schema#`. Set `{ version: 'none' }` to opt out:

```typescript
const validator = ZSchema.create({ version: 'none' });
```

#### 2. New `version` option

A new `version` option was added to `ZSchemaOptions`, defaulting to `'draft-04'`. This controls which draft meta-schema is injected when `$schema` is absent.

#### 3. Meta-schemas registered globally

Draft-04 meta-schemas are now registered via `ZSchema.setRemoteReference()` at module load time instead of per-instance in the constructor.

---

## Upgrading to v7

v7 was a complete rewrite of z-schema.

### Breaking Changes

#### 1. TypeScript / ESM source

The library source is now TypeScript compiled to ES modules. A CJS bundle is available at `z-schema/cjs` and a UMD bundle at `z-schema/umd/ZSchema.js`.

#### 2. Node.js >= 22 required

The `engines` field requires Node.js 22 or later. Older Node.js versions are not supported.

#### 3. New entry point

The `main` field was replaced by an `exports` map. Import `z-schema` (ESM), `z-schema/cjs` (CJS), or `z-schema/umd/ZSchema.js` (UMD). Direct deep imports like `z-schema/src/ZSchema` no longer work.

#### 4. Source file renames

All source files were renamed from PascalCase (`ZSchema.js`, `FormatValidators.js`) to kebab-case (`z-schema.ts`, `format-validators.ts`). Any direct submodule imports will break.

---

## Upgrading to v6

v6 dropped support for older Node.js runtimes.

### Breaking Changes

#### 1. Node.js < 16 no longer supported

CI now tests on Node.js 16 and 18 only. Node.js 14 and earlier are no longer tested or supported. If you need Node.js 14 support, pin to `z-schema@5`.

---

## Upgrading to v5

v5 changed a default option value, which may alter validation behavior in existing code.

### Breaking Changes

#### 1. `breakOnFirstError` defaults to `false`

Previously, `breakOnFirstError` defaulted to `true`, meaning validation stopped after the first error. In v5+, all errors are collected by default. If your code depends on only the first error being reported, set the option explicitly:

```javascript
var ZSchema = require('z-schema');
var validator = new ZSchema({ breakOnFirstError: true });
```

#### 2. `validator` dependency downgraded

The `validator` npm package was downgraded from `^13.6.0` to `^12.0.0`. This may affect format validation results for edge-case inputs. The dependency was later bumped back to 13.x in v5.0.1.

---

## Upgrading to v4

v4 dropped support for very old Node.js runtimes.

### Breaking Changes

#### 1. Node.js < 10 no longer supported

CI now tests on Node.js 10, 12, and 14. Node.js 8 and earlier are no longer tested or supported. If you need Node.js 8 support, pin to `z-schema@3`.

---

## Upgrading to v3

v3 was a complete rewrite of z-schema with a new options API and many new features.

### Breaking Changes

#### 1. New options API

The constructor accepts an options object with new strict-mode properties. Previous v2 usage patterns are not compatible.

```javascript
var ZSchema = require('z-schema');
var validator = new ZSchema({
  noEmptyStrings: true,
  noTypeless: true,
  forceItems: true,
  forceProperties: true,
  forceMaxLength: true,
});
```

#### 2. New strict-mode options

The following options were added and default to `false`:

| Option                         | Description                                             |
| ------------------------------ | ------------------------------------------------------- |
| `noEmptyStrings`               | Strings must have `minLength >= 1`                      |
| `noTypeless`                   | Every schema must declare a `type`                      |
| `forceItems`                   | Arrays must define `items`                              |
| `forceProperties`              | Objects must define `properties` or `patternProperties` |
| `forceMaxLength`               | Strings must define `maxLength`                         |
| `noExtraKeywords`              | Reject unrecognized schema keywords                     |
| `noEmptyArrays`                | Arrays must have `minItems >= 1`                        |
| `ignoreUnresolvableReferences` | Suppress `UNRESOLVABLE_REFERENCE` errors                |

### New Features

- Support for multiple linked schemas
- Remote schema downloading
- `breakOnFirstError` option (added in v3.3.0)
- `reportPathAsArray` option for array-based error paths (added in v3.1.0)
- `setSchemaReader()` for pluggable remote schema loading (added in v3.10.0)
- `pedanticCheck` option for strict schema best-practice checks (added in v3.11.0)
- `ignoreUnknownFormats` option (added in v3.13.0)
- `customValidator` option for user-defined validation logic (added in v3.17.0)
- Bundled JSON Schema meta-schemas (added in v3.9.0)
