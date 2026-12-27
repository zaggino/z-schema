import type { JsonSchemaInternal } from '../json-schema-versions.js';
import type { Report } from '../report.js';

import { findId, getId } from '../json-schema.js';
import { getRemotePath } from '../utils/uri.js';

// ---------------------------------------------------------------------------
// $dynamicRef helpers
// ---------------------------------------------------------------------------

export const getDynamicRefAnchorName = (dynamicRef: string) => {
  const hashIdx = dynamicRef.indexOf('#');
  if (hashIdx === -1) {
    return;
  }
  const fragment = dynamicRef.slice(hashIdx + 1);
  if (!fragment || fragment.startsWith('/')) {
    return;
  }
  return fragment;
};

export const findDynamicAnchorInScope = (scopeSchema: JsonSchemaInternal, anchorName: string) => {
  const scopeId = getId(scopeSchema);
  const scopeBaseUri = scopeId ? getRemotePath(scopeId) : undefined;
  const found = findId(scopeSchema, anchorName, scopeBaseUri, scopeBaseUri);
  if (found && found.$dynamicAnchor === anchorName) {
    return found;
  }
};

/** `findDynamicAnchorInScope`, remembered for the validation: it walks the whole scope. */
function anchorInScope(report: Report, scope: JsonSchemaInternal, name: string): JsonSchemaInternal | undefined {
  const { run } = report;
  if (!run.tracksAnchors) {
    return findDynamicAnchorInScope(scope, name);
  }
  run.anchorTargets ??= new Map();
  const targets = run.anchorTargets;
  let ofScope = targets.get(scope);
  if (ofScope === undefined) {
    ofScope = new Map();
    targets.set(scope, ofScope);
  }
  let target = ofScope.get(name);
  if (target === undefined) {
    target = findDynamicAnchorInScope(scope, name) ?? null;
    ofScope.set(name, target);
  }
  return target ?? undefined;
}

/** The key under which a `$recursiveRef` records its resolution; a `$dynamicAnchor` cannot be empty. */
export const RECURSIVE_ANCHOR = '';

/**
 * The anchor the current stacks of `report` give `name`: the outermost recursive anchor, or the first dynamic scope
 * that has a `$dynamicAnchor` of that name.
 * @param innermost - A scope to search after those on the stack.
 */
export function findOuterAnchor(
  report: Report,
  name: string,
  innermost?: JsonSchemaInternal
): JsonSchemaInternal | undefined {
  if (name === RECURSIVE_ANCHOR) {
    return report.__$recursiveAnchorStack[0];
  }
  const scopes = report.__$dynamicScopeStack;
  for (let i = 0; i < scopes.length; i++) {
    const target = anchorInScope(report, scopes[i], name);
    if (target) {
      return target;
    }
  }
  return innermost === undefined ? undefined : anchorInScope(report, innermost, name);
}

/**
 * The dynamic scope that a node enters: its resource root, or the node itself when it has an id or starts a report, as
 * the branches of `anyOf`, `oneOf` and `if` do. Validation and the collection of evaluated keys both follow it.
 */
export function enteredScope(schema: JsonSchemaInternal, startsReport: boolean): JsonSchemaInternal | undefined {
  return schema.__$resourceRoot || (startsReport || typeof getId(schema) === 'string' ? schema : undefined);
}

/** The node when it is a dynamic scope only because it starts a report. */
export function reportScope(schema: JsonSchemaInternal, startsReport: boolean): JsonSchemaInternal | undefined {
  return startsReport && enteredScope(schema, false) === undefined ? schema : undefined;
}

// ---------------------------------------------------------------------------
// $recursiveRef resolution
// ---------------------------------------------------------------------------

/**
 * Resolves the effective target for a $recursiveRef from the recursive anchor stack of `report`.
 */
export const resolveRecursiveRef = (schema: JsonSchemaInternal, report: Report): JsonSchemaInternal | undefined => {
  const resolved = schema.__$recursiveRefResolved;
  if (!resolved) {
    return undefined;
  }
  if (typeof resolved === 'object' && resolved.$recursiveAnchor === true) {
    report.recordAnchorRead(RECURSIVE_ANCHOR);
    return findOuterAnchor(report, RECURSIVE_ANCHOR) ?? resolved;
  }
  return resolved;
};

// ---------------------------------------------------------------------------
// $dynamicRef resolution
// ---------------------------------------------------------------------------

/**
 * Resolves the effective target for a $dynamicRef from the dynamic scope stack of `report`.
 */
export const resolveDynamicRef = (
  schema: JsonSchemaInternal,
  report: Report
): JsonSchemaInternal | boolean | undefined => {
  const resolved = schema.__$dynamicRefResolved as JsonSchemaInternal | boolean | undefined;
  if (resolved === undefined || !schema.$dynamicRef) {
    return resolved;
  }
  const anchorName = getDynamicRefAnchorName(schema.$dynamicRef);
  if (anchorName && typeof resolved === 'object' && resolved.$dynamicAnchor === anchorName) {
    report.recordAnchorRead(anchorName);
    return findOuterAnchor(report, anchorName) ?? resolved;
  }
  return resolved;
};

// ---------------------------------------------------------------------------
// Legacy-draft $ref chain
// ---------------------------------------------------------------------------

/** Maximum number of `$ref` hops followed on legacy drafts before the chain is rejected. */
const MAX_LEGACY_REF_HOPS = 99;

/**
 * Follows a legacy-draft `$ref` chain from `schema`. Returns the node where it stops: one without `$ref`, one whose
 * reference is unresolved, or one that references itself. `undefined` when the chain takes MAX_LEGACY_REF_HOPS hops.
 * The returned value can be a non-object (a boolean schema target).
 */
export function walkLegacyRef(schema: JsonSchemaInternal): JsonSchemaInternal | boolean | undefined {
  let current: JsonSchemaInternal | boolean = schema;
  for (let hops = 0; hops < MAX_LEGACY_REF_HOPS; hops++) {
    if (typeof current !== 'object' || !current.$ref) {
      return current;
    }
    const next: JsonSchemaInternal | boolean | undefined = current.__$refResolved;
    if (!next || next === current) {
      return current;
    }
    current = next;
  }
  return undefined;
}

/**
 * True when a legacy `$ref` walk ended on a schema object whose keywords apply (not a hop-limit, unresolved,
 * self-referencing or boolean stop).
 */
export const isResolvedLegacyTarget = (
  target: JsonSchemaInternal | boolean | undefined
): target is JsonSchemaInternal => typeof target === 'object' && !target.$ref;
