import type { JsonSchemaInternal } from '../json-schema-versions.js';
import type { Report } from '../report.js';
import type { ZSchemaBase } from '../z-schema-base.js';
import type { BuildState, Check } from './fast-shared.js';

import { expectNumber } from './fast-shared.js';
import { shouldSkipValidate } from './shared.js';

// ---------------------------------------------------------------------------
// multipleOf
// ---------------------------------------------------------------------------

// A divisor with at most 20 binary digits after the point is an integer once scaled by this.
const BINARY_FRACTION_SCALE = 2 ** 20;

// Up to this magnitude, a double has room for the 20 fraction bits of an exact divisor's multiples,
// so the quotient of a value that is not a multiple never rounds to an integer.
const MAX_QUOTIENT_CHECKED = 2 ** 32;

/**
 * Whether the double is the divisor that was written: an integer, or a short binary fraction such as 1.5 or 0.25,
 * with at most 20 binary digits after the point and 24 in all. The single-precision check sets the second limit.
 * It excludes large decimals such as 10000000000.1, whose double has few fraction bits left.
 */
const isExactDivisor = (multipleOf: number): boolean =>
  Number.isInteger(multipleOf) ||
  (Math.fround(multipleOf) === multipleOf && Number.isInteger(multipleOf * BINARY_FRACTION_SCALE));

const isMultipleOfExact = (json: number, multipleOf: number): boolean => {
  // Beyond this magnitude the quotient can round to an integer (1e20 / 3) or overflow.
  // The remainder of two doubles is exact at any magnitude, but costs more than the division.
  if (json > MAX_QUOTIENT_CHECKED || json < -MAX_QUOTIENT_CHECKED) {
    return json % multipleOf === 0;
  }
  const quotient = json / multipleOf;
  // A quotient of 0 is exact only for 0 itself; any other value underflowed.
  return Number.isInteger(quotient) && (quotient !== 0 || json === 0);
};

// The double only approximates a divisor such as 0.1, so a multiple can have a quotient that is not quite an integer.
const isMultipleOfApproximate = (json: number, multipleOf: number): boolean => {
  const quotient = json / multipleOf;
  // A non-zero remainder proves nothing here. A zero one decides when the quotient overflows.
  return Math.abs(quotient - Math.round(quotient)) < 1e-10 || json % multipleOf === 0;
};

/** The check behind `multipleOf` for this divisor: whether a number is a multiple of it. Call it with the same divisor. */
const multipleOfCheck = (multipleOf: number): ((json: number, multipleOf: number) => boolean) =>
  isExactDivisor(multipleOf) ? isMultipleOfExact : isMultipleOfApproximate;

export function multipleOfValidator(ctx: ZSchemaBase, report: Report, schema: JsonSchemaInternal, json: unknown) {
  // http://json-schema.org/latest/json-schema-validation.html#rfc.section.5.1.1.2
  if (shouldSkipValidate(ctx.validateOptions, ['MULTIPLE_OF'])) {
    return;
  }
  if (typeof json !== 'number') {
    return;
  }

  const multipleOf = schema.multipleOf!;
  if (!multipleOfCheck(multipleOf)(json, multipleOf)) {
    report.addError('MULTIPLE_OF', [json, multipleOf], undefined, schema, 'multipleOf');
  }
}

export function compileMultipleOf(_state: BuildState, node: JsonSchemaInternal, checks: Check[]): void {
  const multipleOf = expectNumber(node.multipleOf);
  const isMultiple = multipleOfCheck(multipleOf);
  checks.push((json) => typeof json !== 'number' || isMultiple(json, multipleOf));
}

// ---------------------------------------------------------------------------
// maximum
// ---------------------------------------------------------------------------

export function maximumValidator(ctx: ZSchemaBase, report: Report, schema: JsonSchemaInternal, json: unknown) {
  // http://json-schema.org/latest/json-schema-validation.html#rfc.section.5.1.2.2
  if (shouldSkipValidate(ctx.validateOptions, ['MAXIMUM', 'MAXIMUM_EXCLUSIVE'])) {
    return;
  }
  if (typeof json !== 'number') {
    return;
  }
  if (schema.exclusiveMaximum !== true) {
    if (json > schema.maximum!) {
      report.addError('MAXIMUM', [json, schema.maximum!], undefined, schema, 'maximum');
    }
  } else if (json >= schema.maximum!) {
    report.addError('MAXIMUM_EXCLUSIVE', [json, schema.maximum!], undefined, schema, 'maximum');
  }
}

export function compileMaximum(_state: BuildState, node: JsonSchemaInternal, checks: Check[]): void {
  const maximum = expectNumber(node.maximum);
  if (node.exclusiveMaximum === true) {
    checks.push((json) => typeof json !== 'number' || !(json >= maximum));
  } else {
    checks.push((json) => typeof json !== 'number' || !(json > maximum));
  }
}

// ---------------------------------------------------------------------------
// exclusiveMaximum
// ---------------------------------------------------------------------------

export function exclusiveMaximumValidator(ctx: ZSchemaBase, report: Report, schema: JsonSchemaInternal, json: unknown) {
  // In draft-06+, exclusiveMaximum is a standalone number
  if (typeof schema.exclusiveMaximum === 'number') {
    if (shouldSkipValidate(ctx.validateOptions, ['MAXIMUM_EXCLUSIVE'])) {
      return;
    }
    if (typeof json !== 'number') {
      return;
    }
    if (json >= schema.exclusiveMaximum) {
      report.addError('MAXIMUM_EXCLUSIVE', [json, schema.exclusiveMaximum], undefined, schema, 'exclusiveMaximum');
    }
  }
  // In draft-04, exclusiveMaximum is a boolean handled inside the `maximum` validator
}

export function compileExclusiveMaximum(_state: BuildState, node: JsonSchemaInternal, checks: Check[]): void {
  const bound = node.exclusiveMaximum;
  if (typeof bound === 'number') {
    checks.push((json) => typeof json !== 'number' || !(json >= bound));
  }
}

// ---------------------------------------------------------------------------
// minimum
// ---------------------------------------------------------------------------

export function minimumValidator(ctx: ZSchemaBase, report: Report, schema: JsonSchemaInternal, json: unknown) {
  // http://json-schema.org/latest/json-schema-validation.html#rfc.section.5.1.3.2
  if (shouldSkipValidate(ctx.validateOptions, ['MINIMUM', 'MINIMUM_EXCLUSIVE'])) {
    return;
  }
  if (typeof json !== 'number') {
    return;
  }
  if (schema.exclusiveMinimum !== true) {
    if (json < schema.minimum!) {
      report.addError('MINIMUM', [json, schema.minimum!], undefined, schema, 'minimum');
    }
  } else if (json <= schema.minimum!) {
    report.addError('MINIMUM_EXCLUSIVE', [json, schema.minimum!], undefined, schema, 'minimum');
  }
}

export function compileMinimum(_state: BuildState, node: JsonSchemaInternal, checks: Check[]): void {
  const minimum = expectNumber(node.minimum);
  // Negated comparisons, exactly as the interpreter's error conditions, so NaN passes in both.
  if (node.exclusiveMinimum === true) {
    checks.push((json) => typeof json !== 'number' || !(json <= minimum));
  } else {
    checks.push((json) => typeof json !== 'number' || !(json < minimum));
  }
}

// ---------------------------------------------------------------------------
// exclusiveMinimum
// ---------------------------------------------------------------------------

export function exclusiveMinimumValidator(ctx: ZSchemaBase, report: Report, schema: JsonSchemaInternal, json: unknown) {
  // In draft-06+, exclusiveMinimum is a standalone number
  if (typeof schema.exclusiveMinimum === 'number') {
    if (shouldSkipValidate(ctx.validateOptions, ['MINIMUM_EXCLUSIVE'])) {
      return;
    }
    if (typeof json !== 'number') {
      return;
    }
    if (json <= schema.exclusiveMinimum) {
      report.addError('MINIMUM_EXCLUSIVE', [json, schema.exclusiveMinimum], undefined, schema, 'exclusiveMinimum');
    }
  }
  // In draft-04, exclusiveMinimum is a boolean handled inside the `minimum` validator
}

// draft-06+ standalone numeric form; the draft-04 boolean form is handled by minimum/maximum
export function compileExclusiveMinimum(_state: BuildState, node: JsonSchemaInternal, checks: Check[]): void {
  const bound = node.exclusiveMinimum;
  if (typeof bound === 'number') {
    checks.push((json) => typeof json !== 'number' || !(json <= bound));
  }
}
