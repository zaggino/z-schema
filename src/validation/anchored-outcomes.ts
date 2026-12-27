import type { JsonSchemaInternal } from '../json-schema-versions.js';
import type { Report } from '../report.js';

import { findOuterAnchor } from './ref.js';

// ---------------------------------------------------------------------------
// Anchors a result depends on
// ---------------------------------------------------------------------------

/** Anchor names that references resolved, each with the anchor the stacks outside the resolving run gave it. */
export interface ResolvedAnchors {
  readonly names: string[];
  readonly targets: Array<JsonSchemaInternal | undefined>;
}

/**
 * The names resolved since `anchorReadCount` had the given value, with their anchors under the current stacks of
 * `report`; `undefined` when there are none.
 * @param innermost - A scope to search after those on the stack.
 */
export function resolvedAnchorsSince(
  report: Report,
  anchorReadCount: number,
  innermost?: JsonSchemaInternal
): ResolvedAnchors | undefined {
  const { run } = report;
  if (run.anchorReadCount === anchorReadCount) {
    return undefined;
  }
  const names: string[] = [];
  const targets: Array<JsonSchemaInternal | undefined> = [];
  const reads = run.anchorReads!;
  for (let i = 0; i < reads.names.length; i++) {
    if (reads.readAt[i] > anchorReadCount) {
      names.push(reads.names[i]);
      targets.push(findOuterAnchor(report, reads.names[i], innermost));
    }
  }
  return { names, targets };
}

/** Whether the current stacks of `report` give every name the same anchor as in `anchors`. */
function anchorsHold(report: Report, anchors: ResolvedAnchors, innermost?: JsonSchemaInternal): boolean {
  const { names, targets } = anchors;
  for (let i = 0; i < names.length; i++) {
    if (findOuterAnchor(report, names[i], innermost) !== targets[i]) {
      return false;
    }
  }
  return true;
}

/** Records the names of `anchors` again, so that a run using an earlier outcome depends on them too. */
function replayAnchorReads(report: Report, anchors: ResolvedAnchors): void {
  const { names } = anchors;
  for (let i = 0; i < names.length; i++) {
    report.recordAnchorRead(names[i]);
  }
}

/**
 * Whether an outcome that depends on `anchors` can be used under the current stacks of `report`. When it can, the names
 * are recorded again, because an enclosing run that gets stored depends on them too. `undefined` holds under any stacks.
 * @param innermost - A scope to search after those on the stack.
 */
export function holdsAndReplays(
  report: Report,
  anchors: ResolvedAnchors | undefined,
  innermost?: JsonSchemaInternal
): boolean {
  if (anchors === undefined) {
    return true;
  }
  if (!anchorsHold(report, anchors, innermost)) {
    return false;
  }
  replayAnchorReads(report, anchors);
  return true;
}

/** The newest outcome of `list` that `holdsAndReplays`; `undefined` when none does. */
export function findHolding<T extends { readonly anchors: ResolvedAnchors | undefined }>(
  report: Report,
  list: T[],
  innermost?: JsonSchemaInternal
): T | undefined {
  for (let i = list.length - 1; i >= 0; i--) {
    if (holdsAndReplays(report, list[i].anchors, innermost)) {
      return list[i];
    }
  }
  return undefined;
}

/** Whether both hold the same names with the same anchors. */
export function sameAnchors(a: ResolvedAnchors | undefined, b: ResolvedAnchors | undefined): boolean {
  if (a === undefined || b === undefined) {
    return a === b;
  }
  if (a.names.length !== b.names.length) {
    return false;
  }
  for (let i = 0; i < a.names.length; i++) {
    if (a.names[i] !== b.names[i] || a.targets[i] !== b.targets[i]) {
      return false;
    }
  }
  return true;
}

/** `sameAnchors` for two outcomes. */
export const dependOnSameAnchors = (
  a: { readonly anchors: ResolvedAnchors | undefined },
  b: { readonly anchors: ResolvedAnchors | undefined }
): boolean => sameAnchors(a.anchors, b.anchors);

// ---------------------------------------------------------------------------
// Bounded lists of outcomes for different anchors
// ---------------------------------------------------------------------------

/** The most outcomes kept for different anchors: results and branch verdicts of a value, visits of a collection. */
export const MAX_KEPT = 8;

/**
 * Appends `entry` to `list`, oldest first. It replaces the newest entry with the same conditions, else the oldest one is
 * dropped when the list holds `most` entries.
 */
export function keepNewest<T>(list: T[], entry: T, same: (a: T, b: T) => boolean, most = MAX_KEPT): void {
  let index = list.length - 1;
  while (index >= 0 && !same(list[index], entry)) {
    index--;
  }
  if (index >= 0) {
    list.splice(index, 1);
  } else if (list.length >= most) {
    list.shift();
  }
  list.push(entry);
}
