import type { Report } from '../report.js';
import type { ResolvedAnchors } from './ref.js';

import { anchorsHold, replayAnchorReads, resolvedAnchorsSince, sameAnchors } from './ref.js';

/** Whether a branch passed, with the anchors that outcome depends on. */
interface Verdict {
  readonly anchors: ResolvedAnchors | undefined;
  readonly passed: boolean;
}

/** The most verdicts kept for one branch and value, for different anchors. */
const MAX_VERDICTS = 8;

/**
 * Whether each combinator branch or `contains` schema passed for a value, read when evaluated properties and items are
 * collected. A verdict that depends on no anchors is a plain boolean; the others are kept oldest first.
 *
 * @internal
 */
export type BranchVerdicts = Map<unknown, Map<unknown, boolean | Verdict[]>>;

/**
 * Keeps the verdict of a branch.
 * @param anchorReadCount - `ValidationRun.anchorReadCount` from before the branch ran.
 */
export function cacheValidationResult(
  report: Report,
  schema: unknown,
  json: unknown,
  passed: boolean,
  anchorReadCount: number
): void {
  let schemaMap = report.__validationResultCache.get(schema);
  if (!schemaMap) {
    schemaMap = new Map();
    report.__validationResultCache.set(schema, schemaMap);
  }
  // without `ValidationRun.tracksAnchors` no reads are recorded, so this is always a boolean then
  const anchors = resolvedAnchorsSince(report, anchorReadCount);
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
    let same = stored.length - 1;
    while (same >= 0 && !sameAnchors(stored[same].anchors, anchors)) {
      same--;
    }
    if (same >= 0) {
      stored.splice(same, 1);
    } else if (stored.length === MAX_VERDICTS) {
      stored.shift();
    }
    stored.push(verdict);
  }
}

/** The newest verdict that holds under the current stacks of `report`. */
export function getCachedValidationResult(report: Report, schema: unknown, json: unknown): boolean | undefined {
  const stored = report.__validationResultCache.get(schema)?.get(json);
  if (stored === undefined || typeof stored === 'boolean') {
    return stored;
  }
  for (let i = stored.length - 1; i >= 0; i--) {
    const { anchors, passed } = stored[i];
    if (anchors === undefined) {
      return passed;
    }
    if (anchorsHold(report, anchors)) {
      replayAnchorReads(report, anchors);
      return passed;
    }
  }
  return undefined;
}
