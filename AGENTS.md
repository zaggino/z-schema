# AGENTS.md — z-schema

JSON Schema validator library (draft-04, draft-06, draft-07, draft-2019-09, draft-2020-12) written in TypeScript. Runs in Node.js (>=22) and browsers.

Default schema version: **draft2020-12**. Configurable via `ZSchemaOptions.version`.

## Quick Reference

| Action              | Command                                                              |
| ------------------- | -------------------------------------------------------------------- |
| Update submodules   | `git submodule update --init --recursive`                            |
| Install             | `npm install`                                                        |
| Build               | `npm run build`                                                      |
| Clean + Build       | `npm run clean && npm run build`                                     |
| Test (all)          | `npm test`                                                           |
| Test (node only)    | `npm run test:node`                                                  |
| Test (browser only) | `npm run test:browser`                                               |
| Test (single)       | `npx vitest run --silent=false --project node -t "draft4/type.json"` |
| Test (coverage)     | `npm run test:coverage`                                              |
| Check (lint+format) | `npm run check`                                                      |
| Benchmark           | `npm run build && npm run bench`                                     |
| Fix (lint+format)   | `npm run fix`                                                        |
| Type-check tests    | `npm run build:tests`                                                |

**Important:** After merging or pulling changes that update git submodules, always run `git submodule update --init --recursive` to ensure local submodule checkouts match the committed references.

## Project Structure

```
src/                  # Library source (TypeScript, ESM)
  index.ts            # Public API — all exports go through here
  z-schema.ts         # ZSchema class variants (sync/async/safe)
  z-schema-base.ts    # Core validation logic shared by all variants
  z-schema-options.ts # Options interface and defaults
  z-schema-reader.ts  # Remote schema reader (SchemaReader type)
  schema-compiler.ts  # Schema compilation ($ref resolution, id collection)
  schema-validator.ts # Schema-level validation
  json-validation.ts  # JSON validation orchestration (validate, recurse*)
  schema-cache.ts     # Schema caching by URI/id
  schema-graph.ts     # Marks the subschemas where validation reuses results (cycle members with several incoming edges, and every node with several incoming edges when paths far outnumber nodes)
  compiled-schema-cache.ts # Per-instance cache of compiled object schemas (keyed by JSON.stringify)
  fast-validator.ts   # Boolean-only closure validator tried before the interpreter on compiled-cache hits; keyword table and driver (keyword compilers live in validation/*.ts)
  errors.ts           # Error codes (Errors enum) and ValidateError class
  format-validators.ts# Built-in & custom format validators
  report.ts           # Validation report (error accumulation, SchemaErrorDetail)
  validation-run.ts   # State of one data validation, shared by a report and its sub-reports (ValidationRun, limits, pass)
  async-tasks.ts      # Async task scheduler (drainTasks) used by Report
  json-schema.ts      # Shared/common JSON Schema definitions + helpers, cloneInputSchema (the clone taken of a caller's schema)
  json-schema-versions.ts # Draft-specific schema unions and version mappings
  z-schema-versions.ts # Registers bundled draft meta-schemas into global cache
  validation/         # Keyword validators and their fast-validator compilers, split by category
    shared.ts         # Shared types (JsonValidatorFn), vocab helpers, policy predicates shared by the interpreter and the fast validator, caching utilities
    fast-shared.ts    # Types and helpers shared by the fast-validator keyword compilers (BuildState, ALWAYS_TRUE, unsupported())
    size-limits.ts    # Size limits (maxLength, maxItems, maxProperties) and the keywords each stops for a value over the limit (sizeLimitsFirst)
    type.ts           # type, enum, const validators
    numeric.ts        # multipleOf, minimum, maximum, exclusiveMin/Max validators
    string.ts         # minLength, maxLength, pattern, format, content* validators
    array.ts          # items, prefixItems, contains, min/maxItems, uniqueItems validators
    object.ts         # properties, patternProperties, additionalProperties, required, etc.
    combinators.ts    # allOf, anyOf, oneOf, not, if/then/else validators
    unevaluated.ts    # unevaluatedItems/unevaluatedProperties validators and their fast-validator compilers
    collect-evaluated.ts # The interpreter's collection of evaluated properties and items (collectEvaluated)
    anchored-outcomes.ts # Outcomes kept with the anchors they depend on: recording, lookup and the bounded lists
    branch-verdicts.ts # Which anyOf/oneOf/if/contains branches passed for a value, kept for the collection of evaluated properties and items
    ref.ts            # $dynamicRef/$recursiveRef resolution helpers, legacy $ref chain walker (walkLegacyRef)
    result-reuse.ts   # Reuse of results for repeated subschemas: memo entry, lookup and store helpers, and the maxRepeatedChecks count
    settle-formats.ts # Passes that settle async formats before the final validation of a schema with repeated subschemas
  utils/              # Pure utility functions
    array.ts          # Array helpers: isUniqueArray (pairwise loop and per-item keys), difference
    clone.ts          # Deep/shallow clone
    equality.ts       # Equality of JSON values (areEqual) and the per-value key writer that mirrors it
    json.ts           # JSON path traversal, sorted keys
    properties.ts     # Object property copy
    rfc-3986.ts       # RFC 3986 URI/URI-reference grammar
    rfc-3987.ts       # RFC 3987 IRI/IRI-reference grammar (RFC 3986 + wider classes)
    rfc-6570.ts       # RFC 6570 URI Template grammar (ucschar/iprivate from RFC 3987)
    schema-regex.ts   # Schema-aware regex
    symbols.ts        # Shared symbols (jsonSymbol, schemaSymbol)
    unicode.ts        # Unicode-aware string length
    uri.ts            # URI parsing and resolution
    what-is.ts        # Type detection (whatIs, isObject)
  schemas/            # Bundled JSON Schema meta-schemas (generated by build)
test/
  spec/               # Test files (*.spec.ts, *.node-spec.ts, *.browser-spec.ts)
  fixtures/           # Test fixture data (sample schemas and JSON)
  lib/                # Test helpers (create-manifest.ts, deferred-errors.ts, json-schema-test-suite.ts, object-helpers.ts, prototype-guard.ts, read-public-json.ts, shared-schema-shapes.ts, unique-array-cases.ts, validate-results.ts)
  public/             # Browser test assets (served by Vitest browser)
  ZSchemaTestSuite/   # Legacy z-schema-specific test suite (JS files)
json-schema-spec/     # Git submodule — official JSON Schema specifications
oxlint.config.ts     # oxlint config — extends the ultracite preset, type-aware enabled (TS + vitest plugins)
oxfmt.config.ts      # oxfmt config — extends the ultracite preset, overridden to the project style
lefthook.yml          # Git hooks (pre-commit lint/format, pre-push build) — replaces husky + lint-staged
tsdown.config.ts      # tsdown build configuration (ESM + CJS + UMD)
scripts/              # Build scripts (copy-schemas.mts)
bench/                # Benchmark harness on tinybench (cases.mts, run.mts, compare.mts); imports the built dist/
bin/                  # CLI entry point (z-schema command)
```

## Architecture

See [docs/architecture.md](docs/architecture.md) for details.

## Code Conventions

See [docs/conventions.md](docs/conventions.md) for details.

All public methods and classes **must** have [TSDoc](https://tsdoc.org/) comments. When adding or modifying public API surface, update TSDoc accordingly. Do not use JSDoc-style type annotations — rely on TypeScript for types. See the conventions doc for the full TSDoc style guide.

## Performance

**Performance is a primary, non-negotiable goal of this library.** z-schema validates JSON on hot paths that run millions of times — small per-call costs compound. Correctness and readability matter, but **never trade away performance for stylistic sugar when a faster equivalent exists.**

Concrete rules:

- **Never replace a faster construct with a slower one for style reasons.** In particular:
  - Prefer `Array.prototype.concat` / `Array.prototype.slice` over the spread operator (`[...a, ...b]`, `[...a]`, `fn(...arr)`, `arr.push(...other)`). Spread allocates via the iterator protocol and is measurably slower in V8 hot paths (and `push(...big)` can overflow the call stack).
  - Prefer index-based `for` loops over `for…of` and `Array.prototype.forEach` in validation hot paths. `for…of`/`forEach` add iterator-protocol / callback overhead versus direct indexed access.
  - Prefer `Set`/`Map` lookups (`O(1)`) over repeated `Array.prototype.includes`/`indexOf` (`O(n)`) and over `Array.prototype.find` in loops, on frequently-queried collections.
  - Prefer `charCodeAt` over `codePointAt` for ASCII range checks and manual surrogate-pair scanning. `codePointAt` does extra surrogate work that is unnecessary on per-character hot paths.
- **Avoid per-call and per-iteration allocations** inside per-keyword / per-element / per-value paths:
  - Hoist constant `Set`s/arrays/option-object literals and **regex compilation** to module scope (or above the loop) so they are built once, not on every call or iteration.
  - Prefer **in-place array mutation** (push in a loop, `arr.length =` truncation, write-index compaction) over `.concat()` / `.filter()` / `.slice()` that allocate a fresh array on hot paths — but only when the array is a private local and no caller relies on a fresh reference.
  - Don't build a large merged/lookup object per call just to read one key — resolve the single value directly.
  - Avoid closures allocated per element (e.g. `.some()` / `.filter()` / `.reduce()` callbacks) in hot loops; use an indexed loop with a flag/accumulator.
- **Lint rules that would push code toward the slower form are intentionally kept `off`** in [oxlint.config.ts](oxlint.config.ts) under the "Intentionally kept off for performance" block (currently `unicorn/prefer-spread`, `typescript/prefer-for-of`, `unicorn/prefer-code-point`). Do not re-enable them, and do not silence the resulting wins by hand-applying their fixes. **If a performance change trips a different enabled rule, the rule yields to performance** — move it into that block (with a one-line rationale comment, following the existing pattern) rather than reverting the faster code. Pure-style rules with no runtime cost (e.g. `curly`) should simply be satisfied.
- **Behavior preservation is mandatory.** A faster path must produce identical results — same values, order, short-circuit/early-exit semantics, and error paths — for all inputs (including edge cases such as lone surrogates, duplicate ids, empty collections). The full test suite is the gate.
- If a change might affect performance, benchmark it (`npm run build && npm run bench`) and call out the result in the PR. When in doubt, favor the faster construct.

See [docs/conventions.md](docs/conventions.md#performance) for worked before/after examples.

## Testing Guide

See [docs/testing.md](docs/testing.md) for details.

## Library Usage Guide

See [docs/usage.md](docs/usage.md) for how to use z-schema as a dependency in other projects.

## Contributing / PR Guide

See [docs/contributing.md](docs/contributing.md) for PR workflow and contribution guidelines.

Commit messages **must** follow [Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/#specification) (e.g. `feat: …`, `fix: …`, `refactor: …`). See the contributing guide for the full list of types and examples.

## Documentation Policy

When making changes to the repository, **always update the relevant documentation files**:

- **New or changed option** → update `docs/options.md` (full description + example), `docs/usage.md` (options snippet if present), and `README.md` (quick-start options snippet if present).
- **New or changed error code** → update `docs/features.md` if it lists error codes, and ensure tests cover the new code.
- **New public export** → update `docs/usage.md` (import examples) and `docs/architecture.md` (public API section) as needed.
- **New or changed format validator** → update `docs/features.md` (built-in formats list).
- **New or changed limit, schema reader or reference-loading behaviour (library or CLI)** → update `docs/security.md`.
- **Structural changes** → update `AGENTS.md` project structure and `docs/architecture.md`.

Failing to update documentation alongside code changes leads to drift that is expensive to fix later. Treat docs updates as part of the definition of done for any PR.

## Commit Messages

After completing a task, **always suggest an appropriate commit message** following [Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/#specification). The message should accurately summarize the work done (e.g. `perf: convert difference() to use Set for O(1) lookups`). See the contributing guide for the full list of commit types.
