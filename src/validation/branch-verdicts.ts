import type { Report } from '../report.js';
import type { ResolvedAnchors } from './anchored-outcomes.js';

import { dependOnSameAnchors, findHolding, keepNewest, MAX_KEPT } from './anchored-outcomes.js';

/** Whether a branch passed, with the anchors that outcome depends on. */
interface Verdict {
  readonly anchors: ResolvedAnchors | undefined;
  readonly passed: boolean;
}

/**
 * Whether each combinator branch or `contains` schema passed for a value, read when evaluated properties and items are
 * collected. A verdict that depends on no anchors is a plain boolean; the others are kept oldest first.
 *
 * @internal
 */
export type BranchVerdicts = Map<unknown, Map<unknown, boolean | Verdict[]>>;

/**
 * Keeps the verdict of a branch.
 * @param anchors - What `resolvedAnchorsSince` returns for the start of the run of all branches; always `undefined`
 * without `ValidationRun.tracksAnchors`.
 */
export function cacheValidationResult(
  report: Report,
  schema: unknown,
  json: unknown,
  passed: boolean,
  anchors: ResolvedAnchors | undefined
): void {
  let schemaMap = report.__validationResultCache.get(schema);
  if (!schemaMap) {
    schemaMap = new Map();
    report.__validationResultCache.set(schema, schemaMap);
  }
  if (anchors === undefined) {
    schemaMap.set(json, passed);
    return;
  }
  const verdict: Verdict = { anchors, passed };
  const stored = schemaMap.get(json);
  if (stored === undefined) {
    schemaMap.set(json, [verdict]);
  } else if (typeof stored === 'boolean') {
    schemaMap.set(json, [{ anchors: undefined, passed: stored }, verdict]);
  } else {
    // A dropped verdict is worked out again by validating the branch, which gives no answer while an async format is
    // pending. Schemas with repeated subschemas know the answers by then; in others, the paths of the schema bound the list.
    keepNewest(stored, verdict, dependOnSameAnchors, report.run.reuses ? MAX_KEPT : Infinity);
  }
}

/** The newest verdict that holds under the current stacks of `report`. */
export function getCachedValidationResult(report: Report, schema: unknown, json: unknown): boolean | undefined {
  const stored = report.__validationResultCache.get(schema)?.get(json);
  if (stored === undefined || typeof stored === 'boolean') {
    return stored;
  }
  return findHolding(report, stored)?.passed;
}
