# Architecture

## Module Dependency Flow

```
index.ts (public API)
  └─ z-schema.ts (ZSchema, ZSchemaSafe, ZSchemaAsync, ZSchemaAsyncSafe)
       ├─ z-schema-versions.ts (register bundled draft-04/draft-06/draft-07/draft-2019-09/draft-2020-12 meta-schemas)
       └─ z-schema-base.ts (ZSchemaBase — core validation orchestration)
            ├─ schema-compiler.ts (compile schemas, resolve $ref, collect ids)
            ├─ schema-validator.ts (validate schemas against meta-schemas)
            ├─ json-validation.ts (validate JSON data — orchestration, recurse*)
            │    └─ validation/  (keyword validators and their fast-validator compilers, split by category)
            │         ├─ shared.ts (JsonValidatorFn type, vocab helpers, policy predicates shared with the fast validator, caching)
            │         ├─ fast-shared.ts (types and helpers shared by the fast-validator keyword compilers)
            │         ├─ size-limits.ts (maxLength / maxItems / maxProperties: the keywords each stops for a value over the limit)
            │         ├─ type.ts (type, enum, const)
            │         ├─ numeric.ts (multipleOf, minimum, maximum, exclusiveMin/Max)
            │         ├─ string.ts (minLength, maxLength, pattern, format, content*)
            │         ├─ array.ts (items, prefixItems, contains, min/maxItems, uniqueItems)
            │         ├─ object.ts (properties, patternProperties, additionalProperties, required, etc.)
            │         ├─ combinators.ts (allOf, anyOf, oneOf, not, if/then/else)
            │         ├─ anchored-outcomes.ts (outcomes kept with the anchors they depend on, and the bounded lists of them)
            │         ├─ branch-verdicts.ts (which combinator branches and contains schemas passed for a value)
            │         ├─ settle-formats.ts (passes that settle async formats before the final validation)
            │         ├─ ref.ts ($dynamicRef/$recursiveRef resolution, legacy $ref chain walker)
            │         ├─ unevaluated.ts (unevaluatedItems/unevaluatedProperties)
            │         └─ collect-evaluated.ts (collectEvaluated, the interpreter's collection of evaluated keys and items)
            ├─ schema-cache.ts (cache schemas by URI and id)
            ├─ compiled-schema-cache.ts (per-instance cache of compiled object schemas)
            ├─ fast-validator.ts (boolean-only closure validator built per cached schema, tried before the interpreter; keyword table and driver)
            ├─ report.ts (accumulate validation errors)
            ├─ validation-run.ts (state of one data validation, shared by a report and its sub-reports)
            ├─ async-tasks.ts (async task scheduler, drainTasks, used by Report)
            ├─ errors.ts (error codes, ValidateError)
            ├─ format-validators.ts (built-in + custom format validation)
            ├─ json-schema.ts (shared/common schema definitions + helpers)
            ├─ json-schema-versions.ts (draft-specific interfaces with layered inheritance + JsonSchemaAll superset)
            ├─ z-schema-options.ts (options type + defaults)
            └─ utils/
                 ├─ array.ts (isUniqueArray: pairwise loop and per-item keys; difference)
                 ├─ clone.ts (deep/shallow clone)
                 ├─ equality.ts (equality of JSON values: areEqual and the per-value key writer that mirrors it)
                 ├─ json.ts (JSON path traversal, sortedKeys)
                 ├─ properties.ts (object property copy)
                 ├─ rfc-3986.ts (RFC 3986 URI/URI-reference ABNF grammar)
                 ├─ rfc-3987.ts (RFC 3987 IRI/IRI-reference grammar, RFC 3986 + wider classes)
                 ├─ rfc-6570.ts (RFC 6570 URI Template grammar, ucschar/iprivate from RFC 3987)
                 ├─ schema-regex.ts (schema-aware regex)
                 ├─ symbols.ts (shared symbols: jsonSymbol, schemaSymbol)
                 ├─ unicode.ts (Unicode-aware string length)
                 ├─ uri.ts (URI parsing, resolution, isAbsoluteUri)
                 └─ what-is.ts (type detection: whatIs, isObject)
```

## Factory Pattern

`ZSchema` uses a static factory — **never call `new ZSchema()`**. Use `ZSchema.create(options?)` which returns a typed variant based on options:

| Options                       | Return type        | `validate()` returns       |
| ----------------------------- | ------------------ | -------------------------- |
| `{}` (default)                | `ZSchema`          | `true` (throws on error)   |
| `{ safe: true }`              | `ZSchemaSafe`      | `{ valid, err? }`          |
| `{ async: true }`             | `ZSchemaAsync`     | `Promise<true>`            |
| `{ async: true, safe: true }` | `ZSchemaAsyncSafe` | `Promise<{ valid, err? }>` |

All variants also expose:

- `validateSchema(schema)` — compile + validate a schema (or array of schemas) against the meta-schema
- `compile(schema)` — validate a schema eagerly and return a reusable `(json, options?)` function with the same return type as the variant's `validate()`
- `validateSafe(json, schema)` — object-based result (available on `ZSchema`, convenience method)
- `validateAsync(json, schema)` — promise-based (available on `ZSchema`, convenience method)
- `setRemoteReference(uri, schema)` — cache a remote schema by URI (instance method)
- `getResolvedSchema(schemaId)` — get a previously compiled schema with `$ref` resolved
- `getMissingReferences(err)` — extract unresolved `$ref` URIs from a `ValidateError`
- `getMissingRemoteReferences(err)` — extract unresolved remote URIs from a `ValidateError`
- `registerFormat(name, fn)` / `unregisterFormat(name)` — instance-scoped custom format validators
- `getRegisteredFormats()` / `getSupportedFormats()` — list registered/supported format names

Static methods on `ZSchema`:

- `ZSchema.create(options?)` — factory (see table above)
- `ZSchema.registerFormat(name, fn)` / `ZSchema.unregisterFormat(name)` — global format validators
- `ZSchema.getRegisteredFormats()` — list globally registered format names
- `ZSchema.getDefaultOptions()` — get a copy of the default options
- `ZSchema.setRemoteReference(uri, schema)` — cache a remote schema globally
- `ZSchema.setSchemaReader(fn)` — set a sync function to load schemas by URI on demand
- `ZSchema.getSchemaReader()` — get the current schema reader

## Validation Pipeline

1. **Schema compilation** (`schema-compiler.ts`): resolves `$ref`, collects `id`/`$id`, validates schema structure. A schema that comes from a caller (the ways are listed under [Reserved Keys](usage.md#reserved-keys)) is cloned first with `cloneInputSchema()` (`json-schema.ts`), so the caller's object is never modified. The clone has sorted keys and leaves out keys with the reserved `__$` prefix wherever a keyword can appear; the names inside keyword maps such as `properties` and the values of `enum`, `const`, `default` and `examples` are copied as they are. When a JSON pointer (a `$ref` fragment or the `schemaPath` option) ends inside such data or on such a map, the schema used is a clone of the target made the same way (`SchemaCache.getAtPath()`). Schemas the library already owns (cache entries) are cloned with `deepClone()`, which keeps those keys. The walkers that collect ids (`collectIds`), collect references (`collectReferences`), look up an id or anchor (`findId`) and look for unresolved references (`hasUnresolvedRef`) track the position of each node with `childPosition()`: `enum`, `const`, `default` and `examples` are skipped as keywords at a schema position, and are visited like any other name inside a keyword map such as `properties`.
2. **Schema validation** (`schema-validator.ts`): validates the schema against its meta-schema (draft-04, draft-06, draft-07, draft-2019-09, or draft-2020-12).
3. **JSON validation** (`json-validation.ts` + `validation/*.ts`): validates a JSON instance against the compiled schema. Keyword validators are split into category modules under `validation/` (type, numeric, string, array, object, combinators, ref, unevaluated). The orchestration layer in `json-validation.ts` handles the `JsonValidators` dispatch table, `validate()`, `recurseArray()`, and `recurseObject()`; `unevaluatedItems`/`unevaluatedProperties` live in `validation/unevaluated.ts`, and `collectEvaluated()` in `validation/collect-evaluated.ts`. `validate()` dispatches from a per-node keyword plan (`getKeywordPlan()`): the ordered list of keys that have a non-no-op validator, built lazily and cached on the schema node under a module-private Symbol (invisible to `Object.keys`, `for...in`, `JSON.stringify` and `deepClone`; not stored on frozen schemas). The plan is read-only and assumes keyword-adding schema mutations (`assumeAdditional`, `noEmptyStrings`, `noTypeless`, ...) happen during schema validation, before the node is used to validate data. Because a `customValidator` may mutate compiled nodes, each plan records a module-level epoch that is bumped after every `customValidator` call (stale plans are rebuilt), and while a `customValidator` is configured `validate()` uses a fresh uncached plan per visit. When `breakOnFirstError` is set and errors already exist at keyword-loop entry (e.g. from a `$ref` sibling), a cold path reproduces the exact stop point of the pre-plan loop: only the first validator-bearing key (a no-op key runs nothing) is evaluated. Validator modules that need recursive validation (combinators, contains, dependencies, propertyNames, unevaluated) call back into `validate()` through `ZSchemaBase._jsonValidate()`, so they never import `json-validation.ts` and no circular import exists.
4. **Report** (`report.ts`): errors accumulate in a `Report` object, then get converted into a `ValidateError`. The state that a report shares with its sub-reports (`ValidationRun`) is defined in `validation-run.ts`.

   **Fast path.** When an object schema hits the compiled-schema cache (every call of a function returned by `compile()`, and `validate(json, schemaObject)` once the schema is cached), `_runValidate` first tries a boolean fast validator (`fast-validator.ts`, `buildFastValidator()`): a closure tree built lazily on the first hit from the compiled schema and kept on the cache entry. If it returns `true`, the call succeeds without creating a `Report` (callback mode completes on a timer, as a validation without errors does). If it returns `false`, or the call passes `schemaPath` or a non-empty `includeErrors`/`excludeErrors`, the interpreter above runs, so errors, paths and messages are unchanged. An error filter disables it because filtering changes which `oneOf`/`not` branches count as failed, and so the validity itself. Schemas referenced by id string and boolean schemas never use it. The rule is exact-or-absent: for a schema the builder accepts, its result must equal the interpreter's validity for every input; for any other schema no fast validator exists and the interpreter always runs. The builder gives up on the whole schema when it meets something it does not implement, for example `$recursiveRef`, `$dynamicRef`, `unevaluatedItems`/`unevaluatedProperties` whose evaluated-annotation traversal reaches a node with `$recursiveRef`/`$dynamicRef`, a callback-style (`fn.length === 2`) or `async` custom format validator, a custom format validator in a schema whose `unevaluated*` traversal re-checks `anyOf`/`oneOf`/`if`/`contains` branches (the traversal evaluates those checks a second time, which is only exact for pure checks; built-in formats are pure), a disabled validation vocabulary, a subschema declaring a `$schema` different from the root's, an unresolved or self-referential `$ref`, or a configured `customValidator`. A plain function custom format validator that returns a promise turns the fast validator off for that cached schema after its first call (`_fastAccepts` sets the entry's `fast` to `null`). The `unevaluated*` checks throw past the recursion-depth limit so the interpreter reports it. A keyword with a value of the wrong type, a `pattern` that cannot be compiled, a non-schema subschema and an over-long legacy `$ref` chain also fall back. The keyword table in `src/fast-validator.ts` is the source of truth; the per-keyword compilers sit directly after their interpreter twins in `validation/*.ts` (the array and object keyword groups that select child schemas per index or per key keep one block each), on the shared types and helpers of `validation/fast-shared.ts`, and compile child schemas through `BuildState.compileChild` so they never import `fast-validator.ts`. Agreement with the interpreter is defined for inputs whose property reads are stable and free of side effects (plain data, including non-JSON values); objects with throwing or changing accessors are outside it. It is also defined on validity only: the fast validator stops at the first branch that decides the result, so an exception the interpreter would raise while evaluating a branch that does not decide it (for example the recursion-depth limit of a deep `const` comparison in a later `anyOf` member) is not raised. `maxDataDepth` is part of that: the closures of one build share a `DataDepthRun` (`validation/fast-shared.ts`) whose `left` they check and decrement once per non-empty container whose children they visit; under a finite limit a traversal the builder elides (a child check that is always true) gets a guard instead. At the limit the closure calls `deferToInterpreter()`, and the interpreter reports the error. `_fastAccepts` sets `left` to the limit before each call and puts the previous value back in `finally`, which covers throws and a call nested in another call of the same validator.

   **Repeated subschemas.** `markRepeatedNodes()` (`schema-graph.ts`) runs once per root schema object (flag `__$graphMarked`) before data validation, from `ZSchemaBase` and from `buildFastValidator()`. It builds the graph of applicator and resolved-reference edges (`$defs`/`definitions` are reached through references) and marks the schema nodes where reuse can pay off (`__$repeated`), by two rules:

   - A node is marked when at least two edges from inside its own strongly connected component (reference cycle) lead to it. The cycle leaves the data nesting unbounded, and two branches can ask the node about the same data value.
   - When the number of paths from the root to all nodes is more than 16 times the number of nodes (`SHARED_PATH_FACTOR`), every node with two or more incoming edges is marked, in a cycle or not. Paths inside one cycle count as one.

   The paths are counted only when some node has two incoming edges. In the legacy drafts a node with a `$ref` has a single edge, to the final target of the chain, because that is where validation continues. A `$recursiveRef` or `$dynamicRef` can move to another anchor at run time. When a schema has such a reference, the graph is built again with all definitions and an edge from the reference to every anchor of its name (through one placeholder node per name). The marks are a performance hint only: they choose where reuse is attempted, and validity never depends on them. Error details do not either, as long as the detail budget (below) is not used up. Iterative depth-first search and Tarjan's algorithm keep the pass off the call stack.

   The mark is `'objects'` or `'all'`. `'objects'` covers objects and arrays. Primitives are cheap to check again, and an enclosing object that is reused already limits how often they are checked, so storing them would only slow down schemas such as a recursive "any JSON value". `'all'` adds primitives. It is set by the same two rules over the edges that stay on one data value (`allOf`, `anyOf`, `oneOf`, `not`, `if`/`then`/`else`, `dependentSchemas`, `dependencies` and references), started at the root and at every node reached through another keyword.

   A result for an object or array is reused only at the same remaining data depth. A primitive has no nested levels, so its result is reused at any depth.

   The fast validator wraps a marked node (`memoizeByData()`) with a lookup in `DataDepthRun.memo`, a map from schema node to a map from data value to its result. `_fastAccepts` sets the memo aside on entry and restores the previous one in `finally`, so the data is released when the call returns.

   The interpreter does the same in `validateRepeated()` (`json-validation.ts`) with `ValidationRun.results` (`Report.run`, one object per validation shared by a report and its sub-reports, the maps created on first use). Its helpers live in `validation/result-reuse.ts`: `reuseOrStart()` applies an earlier result or returns the state that `finishRun()` needs after the run. `validateRepeated()` runs the node itself through `validate()` with its `reuse` parameter set to `false`, so the reuse check runs once per call. A legacy-draft `$ref` moves to its target without calling `validate()` for it, so `validate()` reads the mark of the target there, and looks up and stores its result itself. This keeps one stack frame per `$ref`.

   An entry holds the remaining data depth, the meta-schema of the root schema (nodes without their own `$schema` take their vocabularies from it, and it differs between a report and its sub-reports), the anchors the run depends on, and the result. There is one memo per kind of run: runs on the `unevaluated*` instance, runs that `breakOnFirstError` had already stopped at entry, which check only references and the first keyword, and all others. Each memo holds up to 8 entries per node and data value, one for each set of conditions. A newer run replaces the entry with the same conditions, and past 8 the oldest is dropped.

   The anchors are the names that `$recursiveRef`/`$dynamicRef` resolved during the run, each with the target that the dynamic-scope and recursive-anchor stacks gave it at the start of the run. Every place that resolves such a reference calls `Report.recordAnchorRead()`, and `ValidationRun.anchorReads` keeps when each name was last resolved. An entry is usable when `findOuterAnchor()` (`validation/ref.ts`) gives each of its names the same target under the current stacks, so stacks that differ only in other names share it. A hit records the names again for the enclosing run. An entry without names holds under any stacks. For a schema with marked nodes or with a reference that can move (`ValidationRun.tracksAnchors`), the anchor each scope has under a name is cached in `ValidationRun.anchorTargets`.

   With a `customValidator`, the memos are kept by data location first, because the hook can read the path: the same value at two places is two calls. `StoredResults` is a tree with one node for each segment of `Report.getFullDataPath()`, so a path is never copied into a key. Without a hook, everything is on the root node. For that, `Report.createSubReport()` gives a sub-report the data path of its value, with the index or property name of a child, when the schema has marked nodes. A hit does not call the hook.

   Valid results are stored in any report. Invalid results are stored only in validity-only sub-reports (below), where a hit adds one placeholder detail through `Report.addValidityFailure()`; an invalid entry is used only by a validity-only report. Outside a trial pass (below), nothing is stored when async tasks, deferred ones included, were queued during the run. No valid result is stored when a detail was left out (`Report.truncations`). The memo is released through `Report.endRun()` when the validation settles (`_runValidate` for sync calls, `processAsyncTasks` once its tasks have drained), because errors keep a reference to their report.

   **Repeat count.** `finishRun()` ends a run that no stored entry could replace, and `countRepeat()` counts it, per node and data value, or per location with a hook. `Report.countRepeatedCheck()` leaves out the first 16 repeats (`FREE_REPEATS`), adds each further one to `ValidationRun.repeatedChecks` and, past `maxRepeatedChecks`, throws a `ValidateError` with the single `MAX_REPEATED_CHECKS_EXCEEDED` detail, built like the data-depth one. A repeat that failed and built details or left them out does not count, because the detail budget already limits those, unless `maxErrors` is `Infinity`. An error that a hook pushes to `report.errors` itself builds no detail, so that repeat counts. A spent report does not run its node, so it counts nothing. The fast validator has no such count.

   Annotation collection (`collectEvaluated`) does not use these entries, because it gathers evaluated keys and indices. Each collection instead records at which depths it visited each marked node, under which anchors, and how many `maxRecursionDepth` errors each visit led to. A second visit at the same depth and under the same anchors would find the same keys, so it only reports those errors again. It keeps up to 8 visits per node and depth, and counts them all with `Report.countRepeatedCheck()`. With `ValidationRun.tracksAnchors`, the collection enters the dynamic scopes and recursive anchors that validation entered. The fast validator's collectors keep the same record, without the errors, which they leave to the interpreter.

   A collection needs to know which `anyOf`, `oneOf`, `if` and `contains` branches passed. `validation/branch-verdicts.ts` keeps these verdicts per branch and value in `Report.__validationResultCache`. With `ValidationRun.tracksAnchors`, a verdict that depends on anchors is kept with them, and is used only where they hold. A schema with repeated subschemas keeps at most 8 per branch and value; other schemas keep them without a bound. A reused result does not run the branches again, so without the anchors a collection could read the verdict of another scope.

   **Error-detail budget.** `ValidationRun.built` and `ValidationRun.limit` (`Report.run`) count error details produced, built or left out for lack of room, including those of combinator branches that are dropped later. A reused result builds no details, so it does not count. `_runValidate` starts the data validation with `Report.startDataValidation()`, which gives it a run of its own with `limit` set to `maxErrors` times `ERROR_BUILD_FACTOR` (10), so the details the schema phase built do not count. `Report.isSpent()` is true when the report has an error and the budget is used up; `validate()` then marks the report truncated (`Report.markTruncated()`, which counts `Report.truncations`; `errorsTruncated` is `truncations > 0`) and returns `false` at entry and between keywords, and a node whose keyword loop stopped that way skips its deferred `unevaluated*` keywords and the validation of its children. `Report.detailMode` is `'eager'`, `'deferred'` or `'validity'`. Without a `customValidator`, `Report.createSubReport()` makes a sub-report `'validity'` when its parent is or the budget is used up, else `'deferred'`. With one, the sub-report is `'eager'`, because the hook reads `report.errors`, and `'validity'` when its parent is, or when the schema has marked nodes and the budget is used up, since only that mode reuses invalid results. The hook then sees placeholder entries, which are copies it can change. A validity-only report only decides validity: `addCustomError()` records a placeholder per error through `addValidityFailure()` (no path snapshot, no `inner` assembly), one shared object, or with a `customValidator` a copy of its own for each, and adopting its errors is skipped and only marks the parent truncated.

   **Async formats and repeated subschemas.** A format queued as an async task leaves no result to store. So when the root schema has marked nodes and names a custom format (`__$formats`, collected with the marks), `_runValidate` uses `validateSettlingFormats()` (`validation/settle-formats.ts`). The outcomes of async formats are kept by format function and value in `ValidationRun.formats`, so each is called once per value. The formats settle in rounds. Each round is a `trial` pass (`ValidationRun.pass`). A format without an outcome queues an inert task on the report (`queueUndecided()`), which is never run. Applicators, `unevaluated*` checks and hooks already wait when a sub-report has async tasks, so a trial decides nothing from a format that has not answered, and its errors and throws hold whatever the formats answer. In a trial, a run that queued tasks is stored as unsettled, and a hit on that entry queues the inert task again. The next round starts once all pending formats have settled. Without a `customValidator`, a trial that throws ends the validation, as does one with an error under `breakOnFirstError`, and neither waits for pending formats. There are at most 32 rounds (`MAX_ROUNDS`), because each goes through all of the data. Past them, the `final` pass queues the remaining formats as shared tasks, and an answered shared task becomes a settled outcome. Each trial has a report and a run of its own, with new memos. The count for `maxRepeatedChecks` carries over once a round has waited, so the limit holds for all passes together.

   With a `customValidator`, these passes do not call it, but otherwise follow the rules of a validation that has one. The result of the last trial is dropped, and one `final` pass on the real report calls the hook, so the synchronous custom formats are called once more. The hook can lead the final pass to a value no earlier pass has seen. Its format is then queued as a task that all paths share, and results that depend on it are not stored. The hook can also change an object in place. `FormatResults.records` therefore holds a shallow copy of every object that an async format was asked about, and of the objects below it. The final pass compares them before it uses an outcome for an object, and asks the format again when one has changed.

   **Async applicators.** Each applicator's sub-reports drain their own async tasks with `drainTasks` (`src/async-tasks.ts`), which also backs the top-level `Report.processAsyncTasks`; `Report` only holds the task queues. Sub-reports have no timer of their own: the timeout of the top-level `processAsyncTasks` bounds the whole validation. The applicator's decision (match, negation, branch selection) is queued as a single task on the parent report, rather than the sub-reports' tasks being moved up into the parent. A thrown value aborts the drain and is rethrown into the parent, so it is never treated as a failed branch. `unevaluatedProperties`/`unevaluatedItems` checks and the `customValidator` hook are queued on `deferredAsyncTasks` and run once `asyncTasks` has drained, when applicator results and their evaluated annotations are known. Deferred tasks start one at a time, and tasks deferred while one runs (nested nodes, chained hooks) go ahead of the older ones, so a nested node's async work and hook settle before an ancestor's `customValidator` runs. A lone `if` caches its result in 2019-09/2020-12 so `collectEvaluated` gets a cache hit, but only when the same instance is also checked by `unevaluatedProperties`/`unevaluatedItems` (annotations attach to the instance location): `validate()` sets `Report.__$unevaluatedInstance` to the instance for nodes whose keyword plan has `unevaluated` set (restored on exit, inherited by sub-reports and snapshotted by deferred decisions), and a lone `if` whose instance is not that value (including child instances below such a node) is skipped entirely. When the `unevaluated*` check is deferred, the `customValidator` hook is chained after it (`runAfterPending`) instead of being queued beside it, so it sees the results of any async `unevaluated*` schema. Deferred decisions retain the validation options, data/schema paths, root schema and recursive/dynamic reference scopes from their original traversal.

   **Deferred sub-report errors.** JSON-validation sub-reports (`oneOf`/`anyOf`/`not`/`if`/`contains`/`propertyNames`/`unevaluated*` branches, created via `Report.createSubReport`) mostly produce errors that are discarded, so `addCustomError` on them only records a `PendingError` (snapshotted `path`/`schemaPath`/root schema plus the raw params) instead of building the full `SchemaErrorDetail`. `PendingError` is the single snapshot of every added error (eager reports build it and immediately call `materialize()`; `reportPathAsArray` and the root schema are captured at add time). It implements `SchemaErrorDetail`: `code`/`params`/`keyword` are real fields (so `hasError` works) and the rest are getters over `materialize()`, the only place that builds the detail. A deferred error is materialized only when it becomes observable, i.e. when an eager report folds it into an `inner` list (or a `customValidator` is about to run). The resulting details (fields, values, key order, `inner`) are identical to eager construction; `.errors.length`, `hasError`, the error limit (`errorLimit`) and `excludeErrors` behave the same. If any param is not a string/number/boolean/null, message formatting can throw, so the detail is built eagerly in the original order (build, then `excludeErrors` check) to preserve exceptions. Deferral is disabled when a `customValidator` is set, because it receives the live report and may read `report.errors`. Schema compilation/validation reports and root reports stay eager. Each `Report` carries `errorLimit` / `errorCount` / `errorsTruncated`; a sub-report gets the room its parent has left after the one error that would adopt it (`parent.errorLimit - parent.errorCount - 1`, which can be 0 or negative), so that an entry built inside the sub-report can fit when it is adopted. A report always records its first error, whatever the limit, so the verdict is unaffected. Adopting sub-report errors into `inner` checks the room again, because the parent may have recorded more errors since the sub-report was created: a sub-report that fits is taken whole, otherwise its entries are taken in order until one does not fit. `_runValidate` sets the root limit just before data validation, so schema reports are not limited.

   **Size limits first.** `validation/size-limits.ts` holds the rule for both engines: the three limits (`maxLength`, `maxItems`, `maxProperties`), the keywords each one stops, and `exceededSizeLimit()`. `KeywordPlan.sizeLimits` is set from `sizeLimitFlags()`: `maxItems` always, `maxLength` and `maxProperties` only together with a keyword they stop (counting code points or keys is not free). For a node with such a limit the interpreter compares the value with it before the keyword loop, unless `sizeLimitsFirst` is `false`, a `customValidator` is configured (it may change the value during the node), the validation vocabulary is disabled, the limit's error is filtered out, or `breakOnFirstError` has already stopped the node. When a limit is exceeded, the loop runs over a filtered key list cached on the plan (`keysOverLimit`, like `keysVocabDisabled`), so the limit error is reported in its usual position, and the traversal of items and properties is skipped. For an object the `Object.keys` array of the comparison is handed to `recurseObject`, so a node with `maxProperties` enumerates the keys of a valid object no more often than without the option. The fast validator compiles the size limits of a node first regardless of the option; `maxProperties` compiles the whole object group, which runs the property counts before `required`, the dependencies and the property traversal.

   **Data depth.** `Report.dataDepthLeft` counts the data levels a validation may still descend (`maxDataDepth`). `_runValidate` sets it on the root report next to the error limit, so schema reports are not limited; a sub-report copies its parent's value when it is created, and `deferredContext` restores it for deferred async decisions. It is checked once per non-empty container, where child values are about to be validated: `recurseArray`, `recurseObject`, `contains`, the schema form of `unevaluatedItems` / `unevaluatedProperties`, and the `contains` pass of `collectEvaluated`. Applicators that stay on the same value (`$ref`, `allOf`, `anyOf`, `oneOf`, `not`, `if`) do not count. At 0, `Report.exceedDataDepth()` throws a `ValidateError` with the single `MAX_DATA_DEPTH_EXCEEDED` detail, which every mode delivers through `toValidateError`.

## ValidateOptions

The `validate()` methods accept an optional `ValidateOptions` parameter:

```typescript
interface ValidateOptions {
  schemaPath?: string; // validate against a sub-path within the schema
  includeErrors?: Array<ErrorCode>; // only report these error codes
  excludeErrors?: Array<ErrorCode>; // suppress these error codes
}
```

## JSON Schema Version Support

Currently supported: `draft-04`, `draft-06`, `draft-07`, `draft2019-09`, `draft2020-12`. Default is **`draft2020-12`**. Set via `ZSchemaOptions.version`.

Draft-06 adds: `$id`, `const`, `contains`, `propertyNames`, `examples`, boolean schemas (`true`/`false`), numeric `exclusiveMinimum`/`exclusiveMaximum` (instead of boolean).

Draft-07 adds: `if`/`then`/`else`, `readOnly`, `writeOnly`, `contentMediaType`, `contentEncoding`, `comment`.

Draft-2019-09 adds: `$anchor`, `$recursiveRef`/`$recursiveAnchor`, `$defs`, `dependentRequired`, `dependentSchemas`, `maxContains`, `minContains`, `unevaluatedItems` (with annotation-aware tracking through applicators, `contains`, `$recursiveRef`), `unevaluatedProperties` (with annotation-aware tracking through applicators, `dependentSchemas`, `$recursiveRef`).

Draft-2020-12 adds: `$dynamicRef`/`$dynamicAnchor`, `prefixItems` (replaces array-form `items`), refined `items` (applies to remaining items). `unevaluatedItems` and `unevaluatedProperties` support dynamic reference resolution via `$dynamicRef`.

Use `version: 'none'` to skip meta-schema version detection (schemas validate using whatever `$schema` declares, or no meta-schema enforcement).

Meta-schemas are bundled in `src/schemas/` (copied from `json-schema-spec/` at build time by `scripts/copy-schemas.mts`).

## Schema Caching

`SchemaCache` (`schema-cache.ts`) maintains two levels of cache:

- **Global cache** (`SchemaCache.global_cache`) — a static object shared across all `ZSchema` instances in the process. Populated by `ZSchema.setRemoteReference()` and by bundled draft meta-schemas registered at import time. This is intentional: common references (meta-schemas, shared definitions) are registered once and available to every instance.
- **Instance cache** (`this.cache`) — per-instance, populated by `validator.setRemoteReference()` and by schemas cloned from the global cache on first access. Instance cache entries take precedence over global ones.

When a schema is looked up by URI (`fromCache()`), a registered instance entry is returned as is. Otherwise a global entry is deep-cloned into the instance cache (so compilation metadata doesn't leak between instances), takes the place of a declared id at that URI if there is one, and is returned. Subsequent lookups for the same URI on the same instance hit the instance cache directly without re-cloning. Without a global entry, the declared entry is returned.

**Declared ids.** The rules, all in `SchemaCache`:

- `registeredRoots` (a `WeakSet`) holds the schemas entered by `cacheSchemaByUri()`, cloned from the global cache, or marked by `registerLoaded()` after a schema reader returned them. `SchemaCompiler.compileSchema()` asks `isRegisteredRoot()` and passes the schema as `owner` when it is one, otherwise `undefined`.
- `protectedPaths` maps each protected URI to the registered root that owns the entry: the root itself for its own path, the root that declares the id for a nested one. `isProtected()` is true for those paths and for anything in the global cache.
- `declareId(uri, schema, owner)` is the only write the compiler makes. It skips a protected URI; it enters any other, protecting it when `owner` is set. Among ids nested in different registered roots the first one entered stays; among ids declared by schemas passed to `validate()`, `compile()` or `validateSchema()` the last one wins.
- `cacheSchemaByUri()` is the registration write and the only one that replaces a protected entry. It first releases the entries the replaced root owned, then enters the new root. `removeFromCacheByUri()` releases them too.
- Every write goes through one private `store()`, which sets the entry and its owner and reports a replaced entry to the compiled-schema cache.
- A schema being compiled is recognised by object identity (`Report.isCompiling()`), not by its id.

The user-facing rules are in [usage.md](usage.md#schema-ids-and-precedence).

### Compiled-schema cache

Schemas passed to `validate()` as objects are cloned, compiled and meta-validated on every call, which dominates the cost for small schemas. `CompiledSchemaCache` (`compiled-schema-cache.ts`) is a per-instance cache keyed by `JSON.stringify(schema)` that stores the compiled and validated clone, so structurally equal schema objects skip cloning, compilation and schema validation. A hit must give exactly the uncached result, so the cache follows these rules:

- Bounded to 100 entries and 16M total key characters, FIFO eviction.
- Only schemas that compiled and validated with no errors, in a call without `includeErrors`/`excludeErrors`, are stored.
- No key (not cached) when the schema is circular or holds a value that does not round-trip through JSON: `undefined`, functions, symbols, bigint, non-finite numbers, or non-plain objects (Dates, RegExps, class instances).
- Schemas with a `$ref`/`$recursiveRef`/`$dynamicRef` that stayed unresolved after compilation are not stored, since a target registered later would be missed.
- Instance schema-cache coherence is owner-tracked: mappings written while compiling cache key `K` are owned by `K`. Replacing or removing a mapping owned by anyone else (`validateSchema`, `setRemoteReference`, a string-id compile, another schema object with the same `$id`/`id`, `removeFromCacheByUri`) clears every entry. Re-compiling the same key does not clear, so distinct schemas with their own ids do not evict each other. Two different schemas sharing one id do evict each other.
- Each entry holds a shallow snapshot of the instance options (and `customFormats`); a hit with different current options is a miss. The comparison runs on every cached validation, so `sameOptions()` compares each `ZSchemaOptions` key by name instead of looping over the object. A new option must be added to `defaultOptions` (its `satisfies` check makes a missing key a compile error; an option without a default is listed as `undefined`), to `snapshotOptions()` (the snapshot type makes this a compile error) and to `sameOptions()` (a spec iterating the snapshot's keys fails otherwise). Keys that are not options are ignored: the constructor rejects every key that is not an own key of `defaultOptions` (apart from the `async` / `safe` factory flags) and nothing reads them.
- Instance `registerFormat`/`unregisterFormat`/`setRemoteReference` clear the cache; global format registration, the static `SchemaCache.cacheSchemaByUri` (static `setRemoteReference`) and `setSchemaReader` bump a global generation that invalidates every instance.
- The cache is bypassed entirely when a `customValidator` is set, because it receives the compiled schema and may mutate it.
- `compile()` deep-clones the schema into a private snapshot that nothing mutates and pins its key (`pinKey`, a `WeakMap`), so `keyOf()` skips `JSON.stringify` for it. It then primes the cache through the same miss path as `_validate` (`_compileAndValidate`), and the returned function calls `validate(json, snapshot)`. All the rules above therefore apply to compiled functions unchanged.
- The fast validator (see [Validation Pipeline](#validation-pipeline)) is stored on the cache entry (`CompiledSchemaEntry.fast`), so every rule above, including eviction and every invalidation, drops it with the entry. It is bypassed when a `customValidator` is set (the cache itself is) and when the call passes `schemaPath` or a non-empty `includeErrors`/`excludeErrors`.

Entries are invalidated when: the instance's `setRemoteReference()`, `registerFormat()` or `unregisterFormat()` is called (the instance cache is cleared); any global state changes (static `setRemoteReference()`, global `registerFormat()`/`unregisterFormat()`, `setSchemaReader()`), which bumps a global generation counter checked on lookup; or the schema's `id` no longer maps to the cached object in the instance `SchemaCache`.

## Build Outputs

| Output  | Format                         | Entry                        |
| ------- | ------------------------------ | ---------------------------- |
| `dist/` | ESM (`.js`) + types (`.d.ts`)  | `src/index.ts` via tsdown    |
| `cjs/`  | CommonJS (`.cjs` + `.d.cts`)   | `src/index.ts` via tsdown    |
| `umd/`  | UMD (browser global `ZSchema`) | `src/z-schema.ts` via tsdown |

The package is ESM-first (`"type": "module"`), so all outputs are produced by [tsdown](https://tsdown.dev/) (powered by Rolldown) with type-appropriate extensions: ESM uses `.js`, CommonJS uses `.cjs` (with a `umd/package.json` `{"type":"commonjs"}` marker so the UMD bundles remain CommonJS for Node `require`). The `package.json` exports map uses conditional `import`/`require` to route consumers to the correct format.

## Key Internal Types

- `JsonSchemaCommon` — interface with properties present in **all** JSON Schema drafts (04–2020-12)
- `JsonSchemaDraft4` — extends `JsonSchemaCommon`, adds `id`
- `JsonSchemaDraft6` — extends `JsonSchemaCommon`, adds `$id`, `const`, `contains`, `propertyNames`, `examples`
- `JsonSchemaDraft7` — extends `JsonSchemaDraft6`, adds `if`/`then`/`else`, `contentEncoding`/`contentMediaType`
- `JsonSchemaDraft201909` — extends `JsonSchemaDraft7`, adds `$defs`, `$anchor`, `$vocabulary`, `$recursiveAnchor`/`$recursiveRef`, `dependentSchemas`/`dependentRequired`, `unevaluatedItems`/`unevaluatedProperties`, `maxContains`/`minContains`
- `JsonSchemaDraft202012` — extends `JsonSchemaDraft201909`, adds `$dynamicAnchor`/`$dynamicRef`, `prefixItems`
- `JsonSchema` — union of all draft interfaces (public API type)
- `JsonSchemaAll` — manually defined superset interface with all draft-specific properties and `boolean | number` for `exclusiveMinimum`/`exclusiveMaximum`
- `JsonSchemaInternal` — `JsonSchemaAll & ZSchemaInternalProperties` — internal schema type with compiler metadata (`__$compiled`, `__$validationOptions`, etc.). The `__$` prefix is reserved: z-schema sets these keys on its own clone of a schema and leaves them out when it clones a caller's schema (Validation Pipeline, step 1).
- `ValidateError` — error class thrown/returned on validation failure, contains `.details` array of `SchemaErrorDetail`
- `SchemaErrorDetail` — individual error with `message`, `code`, `params`, `path`, `schemaPath`, `inner` (sub-errors for combiners)
- `ValidateResponse` — `{ valid: boolean; err?: ValidateError }` (returned by safe variants)
- `ZSchemaOptions` — all validator configuration options
- `SchemaReader` — `(uri: string) => JsonSchema | undefined` sync function for loading schemas on demand
- `FormatValidatorFn` — `(input: unknown) => boolean | PromiseLike<boolean>` format validator signature

## Public Exports (from `src/index.ts`)

Types: `ErrorCode`, `ErrorParam`, `Errors`, `FormatValidatorFn`, `FormatValidatorsOptions`, `JsonSchema`, `JsonSchemaCommon`, `JsonSchemaDraft4`, `JsonSchemaDraft6`, `JsonSchemaDraft7`, `JsonSchemaDraft201909`, `JsonSchemaDraft202012`, `JsonSchemaType`, `JsonSchemaVersion`, `Report`, `SchemaErrorDetail`, `ZSchema`, `ZSchemaAsync`, `ZSchemaAsyncSafe`, `ZSchemaSafe`, `ValidateOptions`, `ValidateResponse`, `ZSchemaOptions`, `SchemaReader`

Values: `ValidateError`, `getFormatValidators`, `getRegisteredFormats`, `getSupportedFormats`, `isFormatSupported`, `registerFormat`, `unregisterFormat`

Default export: `ZSchema`
