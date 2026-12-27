import type { JsonSchemaInternal } from './json-schema-versions.js';
import type { StoredResults } from './validation/result-reuse.js';
import type { FormatResults } from './validation/settle-formats.js';

/**
 * The limits of one data validation, each the resolved value of the option of the same name.
 *
 * @internal
 */
export interface ValidationLimits {
  maxErrors: number;
  maxDataDepth: number;
  maxRepeatedChecks: number;
}

/**
 * The kind of a data validation. `'final'` produces the result. A `'trial'` settles async formats, without the
 * `customValidator`: what depends on a format that has not answered stays undecided.
 *
 * @internal
 */
export type ValidationPass = 'final' | 'trial';

/**
 * The anchor names that references resolved against the dynamic scope or recursive anchor stacks, in the order of their
 * first resolution. `readAt[i]` is the value `anchorReadCount` had at the last resolution of `names[i]`: a run resolved
 * the names with a value above the count at its start.
 *
 * @internal
 */
export interface AnchorReads {
  readonly names: string[];
  readonly readAt: number[];
  /** The index of each name in `names`. */
  readonly indexes: Map<string, number>;
}

/**
 * What a data validation starts with, besides its limits.
 *
 * @internal
 */
export interface RunOptions {
  /** Whether the schema has repeated subschemas. */
  reuses: boolean;
  /** Whether a reference of the schema can move to another anchor at run time. */
  movable: boolean;
  pass?: ValidationPass;
  formats?: FormatResults;
  repeatedChecks?: number;
}

/**
 * State of one data validation, shared by its root report and every sub-report.
 *
 * @internal
 */
export interface ValidationRun {
  /**
   * Error details built so far, or left out for lack of room, in all reports of the validation (those of
   * combinator branches that are later dropped included).
   */
  built: number;
  /** The most error details the validation may build: `maxErrors` times `ERROR_BUILD_FACTOR`. */
  limit: number;
  /** How often repeated subschemas have run again for the same value, without the free repeats of each value. */
  repeatedChecks: number;
  /** The most `repeatedChecks` allowed (`maxRepeatedChecks`). */
  maxRepeatedChecks: number;
  /** Whether the schema has repeated subschemas, whose results are reused. */
  reuses: boolean;
  /**
   * Whether outcomes are kept with the anchors they depend on, and evaluated keys are collected in the scopes that
   * validation entered: for a schema with repeated subschemas or with a reference that can move to another anchor.
   */
  tracksAnchors: boolean;
  pass: ValidationPass;
  /** Goes up with each `customValidator` call and each settled async task, the points where user code may change the data. */
  dataEpoch: number;
  /** Results of repeated subschemas; created on first use. */
  results: StoredResults | undefined;
  /** Created by the first name a reference resolves when `tracksAnchors` is set. */
  anchorReads: AnchorReads | undefined;
  anchorReadCount: number;
  /** The `$dynamicAnchor` each scope has under a name, `null` for none; created on first use. */
  anchorTargets: Map<JsonSchemaInternal, Map<string, JsonSchemaInternal | null>> | undefined;
  /** Set for a schema with repeated subschemas that names a custom format. */
  formats: FormatResults | undefined;
}

/** Drops what `formats` holds, which tasks can still lead to. */
export function releaseFormats(formats: FormatResults): void {
  formats.outcomes.clear();
  formats.records?.clear();
}

/** The options of a run that neither reuses results nor tracks anchors, as in the schema phase. */
const PLAIN_RUN: RunOptions = { reuses: false, movable: false };

export const newRun = (
  limit: number,
  maxRepeatedChecks: number,
  { reuses, movable, pass = 'final', formats, repeatedChecks = 0 }: RunOptions = PLAIN_RUN
): ValidationRun => ({
  built: 0,
  limit,
  repeatedChecks,
  maxRepeatedChecks,
  reuses,
  tracksAnchors: reuses || movable,
  pass,
  dataEpoch: 0,
  results: undefined,
  anchorReads: undefined,
  anchorReadCount: 0,
  anchorTargets: undefined,
  formats,
});
