import type { ZSchemaOptions } from '../../src/z-schema-options.ts';
import type { Kind, Shape, Variant } from '../lib/shared-schema-shapes.ts';

import { ZSchema } from '../../src/z-schema.ts';
import { DATA, inAllOf, nestData, SHAPES, VERSIONS, viaReferences, writtenOut } from '../lib/shared-schema-shapes.ts';

const SLOW = 60_000;
const MAX_ERRORS = 5;

// The generated inputs of shared-schemas.spec.ts again, for what makes a repeated result harder to reuse. Node only: they
// are many, and do not depend on the engine.
type Input = Kind | 'positions';

interface Cause {
  name: string;
  group: 'async formats' | 'a customValidator' | 'dynamic scopes';
  versions: number[];
  inputs: Input[];
  format?: 'sync' | 'promise' | 'callback';
  hook?: 'read' | 'reject' | 'trim';
}

const EVERY_VERSION = [0, 1, 2, 3];
const EVERY_INPUT: Input[] = ['string', 'array', 'object', 'positions'];
const ANY = { versions: EVERY_VERSION, inputs: EVERY_INPUT };

const CAUSES: Cause[] = [
  { name: 'promise format', group: 'async formats', format: 'promise', ...ANY },
  { name: 'callback format', group: 'async formats', format: 'callback', ...ANY },
  { name: 'hook with a promise format', group: 'async formats', format: 'promise', hook: 'read', ...ANY },
  { name: 'hook that reads', group: 'a customValidator', hook: 'read', ...ANY },
  { name: 'hook that adds an error', group: 'a customValidator', hook: 'reject', ...ANY },
  { name: 'hook that trims', group: 'a customValidator', hook: 'trim', versions: EVERY_VERSION, inputs: ['object'] },
  { name: '$dynamicRef', group: 'dynamic scopes', format: 'sync', versions: [3], inputs: EVERY_INPUT },
  // a `$recursiveRef` on the same value would never end, so it needs a value with children
  { name: '$recursiveRef', group: 'dynamic scopes', format: 'sync', versions: [2], inputs: ['array', 'object'] },
];
const GROUPS: Array<Cause['group']> = ['async formats', 'a customValidator', 'dynamic scopes'];

const twice = (p: () => object, q: () => object, keyword: string) => ({
  allOf: [{ [keyword]: p() }, { [keyword]: q() }],
});

const EDGES: Shape[] = [
  ...SHAPES,
  { name: 'contains', from: 1, descends: 'items', level: (p, q) => twice(p, q, 'contains') },
  // a property name is a string, so only the lowest level can follow this edge
  {
    name: 'propertyNames',
    from: 1,
    level: (p, q) => ({ allOf: [p(), q()] }),
    lowest: (p, q) => twice(p, q, 'propertyNames'),
  },
  {
    name: 'unevaluatedProperties',
    from: 2,
    descends: 'properties',
    level: (p, q) => twice(p, q, 'unevaluatedProperties'),
  },
  { name: 'unevaluatedItems', from: 2, descends: 'items', level: (p, q) => twice(p, q, 'unevaluatedItems') },
];

interface Combination {
  label: string;
  cause: Cause;
  shape: Shape;
  version: number;
  kind: Kind;
  input: Input;
  inCycle: boolean;
  valid: boolean;
  breakOnFirstError: boolean;
}

function* combinations(group: Cause['group']): Generator<Combination> {
  for (const cause of CAUSES.filter((c) => c.group === group)) {
    for (const shape of EDGES) {
      for (const version of cause.versions.filter((v) => v >= shape.from)) {
        for (const input of cause.inputs) {
          if (shape.name === 'propertyNames' && input !== 'string') {
            continue;
          }
          const kind = input === 'positions' ? 'string' : input;
          for (const inCycle of [false, true]) {
            // a hook that adds no error leaves a valid run like that of a hook that reads
            for (const valid of cause.hook === 'reject' ? [false] : [true, false]) {
              // `breakOnFirstError` has no effect before the first error
              for (const breakOnFirstError of valid ? [false] : [false, true]) {
                const label = `${cause.name}, ${shape.name}, ${VERSIONS[version]}, ${input}, cycle ${inCycle}, valid ${valid}, break ${breakOnFirstError}`;
                yield { label, cause, shape, version, kind, input, inCycle, valid, breakOnFirstError };
              }
            }
          }
        }
      }
    }
  }
}

// The leaf as written in the schema, and as written without any reference.
const leavesOf = ({ cause, kind, valid }: Combination) => {
  const format = cause.format === undefined ? {} : { format: 'count' };
  const plain: Record<string, unknown> = { type: kind, ...format };
  if (cause.name === '$dynamicRef') {
    const leaf = {
      $id: 'http://e/leaf',
      $dynamicRef: '#x',
      ...format,
      $defs: { x: { $dynamicAnchor: 'x', type: kind } },
    };
    return { leaf, inline: plain };
  }
  if (cause.name === '$recursiveRef') {
    const children = (child: object) => (kind === 'object' ? { properties: { k: child } } : { items: child });
    const leaf = { $id: 'http://e/leaf', $recursiveAnchor: true, ...plain, ...children({ $recursiveRef: '#' }) };
    // the data has one level of children
    return { leaf, inline: { ...plain, ...children({ ...plain, ...children(plain) }) } };
  }
  if (cause.hook !== undefined) {
    plain.title = 'leaf';
  }
  if (cause.hook === 'read' && cause.format === undefined && !valid) {
    plain.not = {};
  }
  if (cause.hook === 'trim') {
    plain.properties = { name: { type: 'string', maxLength: valid ? 3 : 1 } };
  }
  return { leaf: plain, inline: plain };
};

const dataOf = ({ cause, shape, input, kind }: Combination, levels: number): unknown => {
  const leafData = (): unknown => {
    if (shape.name === 'propertyNames') {
      return { x: 1 };
    }
    if (cause.hook === 'trim') {
      return { name: 'ab ' };
    }
    if (cause.name === '$recursiveRef') {
      return kind === 'object' ? { k: {} } : [[]];
    }
    return structuredClone(DATA[kind]);
  };
  const one = () => nestData(shape, levels, leafData());
  return input === 'positions' ? [one(), one()] : one();
};

const variantOf = (combination: Combination, leaf: Record<string, unknown>): Variant => ({
  leaf,
  scoped: combination.cause.group === 'dynamic scopes',
  root: combination.input === 'positions' ? (top) => ({ items: top }) : inAllOf,
});

const run = async (combination: Combination, levels: number, schema: object) => {
  const { cause, version, valid, breakOnFirstError } = combination;
  const counter = { format: 0, hook: 0 };
  const count = () => {
    counter.format++;
    return valid;
  };
  const formats = {
    sync: () => count(),
    promise: () => Promise.resolve(count()),
    callback: (_value: unknown, done: (result: boolean) => void) => {
      done(count());
    },
  };
  const options: ZSchemaOptions = { version: VERSIONS[version], breakOnFirstError, maxErrors: MAX_ERRORS };
  if (cause.format !== undefined) {
    options.customFormats = { count: formats[cause.format] as () => boolean };
  }
  if (cause.hook !== undefined) {
    options.customValidator = (report, node, json) => {
      if ((node as { title?: string }).title !== 'leaf') {
        return;
      }
      counter.hook++;
      if (cause.hook === 'reject') {
        report.addCustomError('PATTERN', 'rejected');
      } else if (cause.hook === 'trim') {
        const holder = json as { name: string };
        holder.name = holder.name.trim();
      }
    };
  }
  // runs share the event loop, so one may wait for many others
  const validator =
    cause.format === 'promise' || cause.format === 'callback'
      ? ZSchema.create({ ...options, async: true, asyncTimeout: SLOW, safe: true })
      : ZSchema.create({ ...options, safe: true });
  const result = await validator.validate(dataOf(combination, levels), schema);
  return { result, counter };
};

// An async result arrives on a timer, so runs that wait one after another would spend most of the test idle.
const forEachCombination = async (group: Cause['group'], check: (combination: Combination) => Promise<void>) => {
  const all = [...combinations(group)];
  for (let i = 0; i < all.length; i += 200) {
    // oxlint-disable-next-line no-await-in-loop -- batches bound the runs that wait at once
    await Promise.all(all.slice(i, i + 200).map(check));
  }
};

describe('definitions shared by many paths that are harder to reuse', { timeout: SLOW }, () => {
  it.each(GROUPS)('calls the checks of the leaf a number of times linear in the levels, with %s', async (group) => {
    const levels = 16;
    const outside: string[] = [];
    await forEachCombination(group, async (combination) => {
      const { cause, input, valid, label } = combination;
      const { leaf } = leavesOf(combination);
      const variant = variantOf(combination, leaf);
      const schema = viaReferences(
        combination.shape,
        combination.version,
        levels,
        combination.kind,
        combination.inCycle,
        variant
      );
      const { result, counter } = await run(combination, levels, schema);
      const locations = input === 'positions' || cause.name === '$recursiveRef' ? 2 : 1;
      // failed runs build details, up to ten times `maxErrors`, before they reuse failed results
      const limit = levels * locations + (valid ? 0 : 10 * MAX_ERRORS);
      const calls: number[] = [];
      if (cause.format !== undefined) {
        calls.push(counter.format);
      }
      if (cause.hook !== undefined) {
        calls.push(counter.hook);
      }
      if (
        calls.some((n) => n === 0 || n > limit) ||
        result.err?.details?.some(({ code }) => code === 'MAX_REPEATED_CHECKS_EXCEEDED')
      ) {
        outside.push(`${label}: ${calls.join(' and ')}`);
      }
    });
    expect(outside).toEqual([]);
  });

  it.each(GROUPS)('gives the validity of the schema written out without references, with %s', async (group) => {
    const differing: string[] = [];
    await forEachCombination(group, async (combination) => {
      const { shape, version, kind, inCycle, label } = combination;
      // the written out schemas are large: one old and one new draft in a cycle, and the new one outside
      const { versions } = combination.cause;
      if (version !== versions.at(-1) && (!inCycle || version !== shape.from)) {
        return;
      }
      const { leaf, inline } = leavesOf(combination);
      // a cycle turns reuse on at four levels, without one it takes seven
      const levels = inCycle ? 4 : 7;
      const schema = viaReferences(shape, version, levels, kind, inCycle, variantOf(combination, leaf));
      const written = writtenOut(shape, version, levels, kind, variantOf(combination, inline));
      const expected = await run(combination, levels, written);
      const actual = await run(combination, levels, schema);
      if (actual.result.valid !== expected.result.valid) {
        differing.push(`${label}: ${actual.result.valid}`);
      }
    });
    expect(differing).toEqual([]);
  });
});

describe('a customValidator on shared definitions', () => {
  it('validates below a property with a very long name', () => {
    const $defs: Record<string, object> = { d0: { type: 'object' } };
    for (let i = 1; i <= 8; i++) {
      $defs[`d${i}`] = { allOf: [{ $ref: `#/$defs/d${i - 1}` }, { $ref: `#/$defs/d${i - 1}` }] };
    }
    let calls = 0;
    const validator = ZSchema.create({
      safe: true,
      customValidator: () => {
        calls++;
      },
    });
    // escaped in JSON, the name is longer than a string can be
    const name = '\u0001'.repeat(90_000_000);
    const schema = { $defs, additionalProperties: { additionalProperties: { $ref: '#/$defs/d8' } } };

    expect(validator.validate({ [name]: { p: {} } }, schema).valid).toBe(true);
    expect(calls).toBeGreaterThan(0);
  });
});
