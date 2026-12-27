import type { ValidateError } from '../../src/errors.ts';
import type { JsonSchema } from '../../src/json-schema-versions.ts';
import type { Report } from '../../src/report.ts';
import type { ZSchemaOptions } from '../../src/z-schema-options.ts';

import { ZSchema } from '../../src/z-schema.ts';
import { manyPaths } from '../lib/shared-schema-shapes.ts';

const CODE = 'MAX_REPEATED_CHECKS_EXCEEDED';

// The first 16 repeats for a value are free, so 18 references to the value under `a` count one.
const manyWays = (node: object = {}, ways = 18) => {
  const a = { $ref: '#/$defs/node' };
  const others = Array.from({ length: ways - 1 }, () => ({ properties: { a } }));
  return {
    $defs: { node: { ...node, type: 'object', properties: { a }, allOf: others } },
    $ref: '#/$defs/node',
  };
};

// `b` is missing at both levels. A failed result is not kept here, so every reference checks the inner object again.
// Without a `maxErrors` limit those failed repeats count.
const ONE_REPEAT = manyWays({ required: ['b'] });
const COUNTED = { maxErrors: Infinity } as const;
const DATA = { a: {} };

// Every level moves its own dynamic anchor, so no path can use the result of another.
const anchorPerLevel = (levels: number): JsonSchema => {
  const names = Array.from({ length: levels }, (_, i) => `x${i + 1}`);
  const defs: Record<string, object> = {
    leaf: {
      $id: 'http://e/leaf',
      allOf: names.map((k) => ({ $dynamicRef: `#${k}` })),
      $defs: Object.fromEntries(names.map((k) => [k, { $dynamicAnchor: k, type: 'string' }])),
    },
    a0: { $ref: 'http://e/leaf' },
  };
  for (let i = 1; i <= levels; i++) {
    defs[`b${i}`] = {
      $id: `http://e/r${i}`,
      $ref: `http://e/root#/$defs/a${i - 1}`,
      $defs: { t: { $dynamicAnchor: `x${i}`, type: 'string', minLength: 1 } },
    };
    defs[`a${i}`] = { allOf: [{ $ref: `http://e/root#/$defs/a${i - 1}` }, { $ref: `http://e/r${i}` }] };
  }
  return { $id: 'http://e/root', $defs: defs, $ref: `#/$defs/a${levels}` };
};

// above what one pass counts for `anchorPerLevel(8)`, below what five passes count
const LIMIT = 800;

const codes = (err: ValidateError | undefined) => err?.details?.map((d) => d.code);

const thrown = (run: () => unknown): ValidateError => {
  try {
    run();
  } catch (error) {
    return error as ValidateError;
  }
  throw new Error('nothing was thrown');
};

const queueTask = (report: Report) => {
  report.addAsyncTaskWithPath(
    (done: (result: unknown) => void) => setTimeout(done, 0, true),
    [],
    () => {}
  );
};

/** The error of an async validation, which runs through the callback path. */
const asyncError = async (options: ZSchemaOptions, data: unknown, schema: JsonSchema) => {
  const result = await ZSchema.create({ ...options, async: true, safe: true }).validate(data, schema);
  return result.err;
};

const run = (maxRepeatedChecks: number) =>
  asyncError({ maxRepeatedChecks, customValidator: queueTask }, DATA, manyWays());

/** The smallest `maxRepeatedChecks` under which a validation with a `customValidator` does not reach the limit. */
const smallestLimit = (node: object, options: ZSchemaOptions = {}) => {
  for (let limit = 0; limit < 1000; limit++) {
    const validator = ZSchema.create({
      ...COUNTED,
      ...options,
      safe: true,
      maxRepeatedChecks: limit,
      customValidator: () => {},
    });
    const { err } = validator.validate(DATA, manyWays(node));
    if (!codes(err)?.includes(CODE)) {
      return limit;
    }
  }
  throw new Error('no limit is high enough');
};

/** How often a validation with a `customValidator` reads a property of the data. */
const readsWith = (extra: ZSchemaOptions, node: object = {}) => {
  let reads = 0;
  const data = {
    get a() {
      reads++;
      return {};
    },
  };
  ZSchema.create({ ...extra, safe: true, customValidator: () => {} }).validate(data, manyWays(node));
  return reads;
};

/** `smallestLimit` in async mode. */
const smallestAsyncLimit = async (node: object, options: ZSchemaOptions) => {
  for (let limit = 0; limit < 1000; limit++) {
    const extra = { ...COUNTED, ...options, maxRepeatedChecks: limit, customValidator: () => {} };
    // oxlint-disable-next-line no-await-in-loop -- a limit is tried only after the one below it was reached
    if (!codes(await asyncError(extra, DATA, manyWays(node)))?.includes(CODE)) {
      return limit;
    }
  }
  throw new Error('no limit is high enough');
};

describe('maxRepeatedChecks', () => {
  it('is not affected by a registered format that the schema does not name', () => {
    const options = { customFormats: { unused: () => true } };
    expect(smallestLimit({ required: ['b'] }, options)).toBe(smallestLimit({ required: ['b'] }));
    expect(readsWith(options)).toBe(readsWith({}));
  });

  it('does not count the pass before the customValidator one for a custom format', () => {
    const options = { customFormats: { mine: () => true } };

    expect(smallestLimit({ required: ['b'], format: 'mine' }, options)).toBe(smallestLimit({ required: ['b'] }));
  });

  it('runs no pass for a custom format when formats are not asserted', () => {
    const options = { formatAssertions: false, customFormats: { mine: () => true } };
    expect(readsWith(options, { format: 'mine' })).toBe(readsWith({}));
  });

  it('allows as many repeats as the limit and ends the validation at one more', () => {
    const at = ZSchema.create({ ...COUNTED, safe: true, maxRepeatedChecks: 1 }).validate(DATA, ONE_REPEAT);
    expect(codes(at.err)).not.toContain(CODE);

    const over = ZSchema.create({ ...COUNTED, safe: true, maxRepeatedChecks: 0 }).validate(DATA, ONE_REPEAT);
    expect(over.valid).toBe(false);
    expect(over.err?.details).toHaveLength(1);
    expect(over.err?.details?.[0]).toMatchObject({
      code: CODE,
      params: [0],
      message: 'More subschemas were checked again for the same value than the maxRepeatedChecks limit (0) allows.',
      path: '#/a',
    });
  });

  it('reports the limit to throwing, promise and safe async callers', async () => {
    const options = { ...COUNTED, maxRepeatedChecks: 0 };
    expect(codes(thrown(() => ZSchema.create(options).validate(DATA, ONE_REPEAT)))).toEqual([CODE]);
    expect(codes(await asyncError(options, DATA, ONE_REPEAT))).toEqual([CODE]);
    await expect(ZSchema.create({ ...options, async: true }).validate(DATA, ONE_REPEAT)).rejects.toMatchObject({
      details: [{ code: CODE }],
    });
  });

  it('reports the limit reached after an async decision', async () => {
    const options: ZSchemaOptions = {
      ...COUNTED,
      maxRepeatedChecks: 0,
      customValidator: (report, schema) => {
        if ((schema as { title?: string }).title === 'condition') {
          queueTask(report);
        }
      },
    };
    const { $defs, $ref } = ONE_REPEAT;
    // oxlint-disable-next-line unicorn/no-thenable -- a JSON Schema keyword
    const schema = { $defs, if: { title: 'condition' }, then: { $ref } };
    expect(codes(await asyncError(options, DATA, schema))).toEqual([CODE]);
  });

  it('counts the runs that a customValidator with async tasks leaves without a result', async () => {
    expect(await run(1)).toBeUndefined();
    expect(codes(await run(0))).toEqual([CODE]);
  });

  it('ends a validation whose customValidator gives an async format a new value on every call', async () => {
    let calls = 0;
    const data = { a: { w: 'w', v: 'x' } };
    const options: ZSchemaOptions = {
      maxRepeatedChecks: 0,
      // oxlint-disable-next-line require-await -- an async format is what is under test
      customFormats: { later: async () => true },
      // `w` comes before `v`, so each check of `v` sees a value that has not been settled
      customValidator: () => {
        data.a.v = `x${++calls}`;
      },
    };
    const schema = manyWays();
    Object.assign(schema.$defs.node.properties, { w: { type: 'string' }, v: { type: 'string', format: 'later' } });
    expect(codes(await asyncError(options, data, schema))).toEqual([CODE]);
  });

  it('ends a validation in which no path can use the result of another, unless the limit is Infinity', () => {
    const schema = anchorPerLevel(8);
    const limited = ZSchema.create({ safe: true, maxRepeatedChecks: 20 }).validate('x', schema);
    expect(codes(limited.err)).toEqual([CODE]);
    expect(ZSchema.create({ safe: true, maxRepeatedChecks: Infinity }).validate('x', schema).valid).toBe(true);
  });

  it('leaves room for large invalid data, whose values repeat a few times each', () => {
    const items = { $ref: '#/$defs/node' };
    const schema = {
      $defs: { node: { type: ['array', 'number'], items, allOf: [{ items }, { items }] } },
      items,
    };
    const data = Array.from({ length: 200 }, () => ['x']);
    const { err } = ZSchema.create({ safe: true, maxErrors: Infinity, maxRepeatedChecks: 0 }).validate(data, schema);
    expect(new Set(codes(err))).toEqual(new Set(['INVALID_TYPE']));
  });

  it('does not count failed repeats that report their errors, which maxErrors limits', () => {
    const levels = 14;
    const { $defs, top } = manyPaths({ type: 'string' }, levels);
    const schema = { $defs, ...top };
    // more failures than the report holds, so some leave no detail
    const options = { safe: true, maxErrors: 100, maxRepeatedChecks: levels } as const;
    expect(new Set(codes(ZSchema.create(options).validate(1, schema).err))).toEqual(new Set(['INVALID_TYPE']));
    expect(codes(ZSchema.create({ ...options, maxErrors: Infinity }).validate(1, schema).err)).toEqual([CODE]);
  });

  it.each(['draft-07', 'draft2020-12'] as const)(
    'does not count failed type checks that report their errors under breakOnFirstError in %s',
    (version) => {
      const key = version === 'draft-07' ? 'definitions' : '$defs';
      const at = (i: number) => ({ $ref: `#/${key}/L${i}` });
      const defs: Record<string, object> = { L0: { type: 'string' } };
      for (let i = 1; i <= 10; i++) {
        defs[`L${i}`] = { allOf: [at(i - 1), at(i - 1)] };
      }
      const schema = { [key]: defs, items: { anyOf: [at(10), at(0), { type: 'number' }] } };
      const validator = ZSchema.create({ version, safe: true, breakOnFirstError: true, maxRepeatedChecks: 0 });
      const data = Array.from({ length: 200 }, () => 1);
      expect(validator.validate(data, schema).err).toBeUndefined();
    }
  );

  it('counts the repeated visits that collect evaluated properties under anchors that differ on every path', () => {
    const levels = 7;
    const names = Array.from({ length: levels }, (_, i) => `x${i + 1}`);
    const evaluated = { properties: { foo: true } };
    const defs: Record<string, JsonSchema> = {
      a0: {
        $id: 'http://e/a0',
        allOf: names.map((name) => ({ $dynamicRef: `#${name}` })),
        $defs: Object.fromEntries(names.map((name) => [name, { $dynamicAnchor: name, ...evaluated }])),
      },
    };
    names.forEach((name, i) => {
      for (const side of ['l', 'r']) {
        defs[side + name] = {
          $id: `http://e/${side}${name}`,
          $ref: `http://e/root#/$defs/a${i}`,
          $defs: { [name]: { $dynamicAnchor: name, ...evaluated } },
        };
      }
      defs[`a${i + 1}`] = { allOf: [{ $ref: `http://e/l${name}` }, { $ref: `http://e/r${name}` }] };
    });
    const schema = { $id: 'http://e/root', $ref: `#/$defs/a${levels}`, $defs: defs };
    // enough for the validation itself, which runs the leaf once for each of the 128 paths
    const validator = ZSchema.create({ safe: true, maxRepeatedChecks: 300 });

    expect(validator.validate({ foo: 1 }, schema).valid).toBe(true);
    expect(codes(validator.validate({ foo: 1 }, { ...schema, unevaluatedProperties: false }).err)).toEqual([CODE]);
  });

  it('leaves room for large data whose evaluated properties are collected a few times each', () => {
    const names = Array.from({ length: 16 }, (_, i) => `r${i}`);
    const resources = names.map((name) => [
      name,
      {
        $id: `http://e/${name}`,
        $defs: { own: { $dynamicAnchor: 'x', properties: { foo: true } } },
        $ref: 'http://e/leaf',
      },
    ]);
    const { $defs: shared, top } = manyPaths({}, 8);
    const schema = {
      $id: 'http://e/root',
      $defs: {
        ...shared,
        ...Object.fromEntries(resources),
        leaf: { $id: 'http://e/leaf', $defs: { base: { $dynamicAnchor: 'x' } }, $dynamicRef: '#x' },
      },
      items: { allOf: [top, ...names.map((name) => ({ $ref: `http://e/${name}` }))], unevaluatedProperties: false },
    };
    const validator = ZSchema.create({ safe: true, maxRepeatedChecks: 0 });

    const { err } = validator.validate([{ foo: 1 }, { foo: 1 }], schema);
    expect(err).toBeUndefined();
  });

  it('counts the failed repeats of a dropped branch only when maxErrors is Infinity', () => {
    const { $defs, top } = manyPaths({ type: 'string' }, 8);
    const schema = { $defs, anyOf: [top, { type: 'number' }] };
    const options = { safe: true, maxRepeatedChecks: 0 } as const;

    expect(ZSchema.create(options).validate(1, schema).valid).toBe(true);
    expect(codes(ZSchema.create({ ...options, maxErrors: Infinity }).validate(1, schema).err)).toEqual([CODE]);
  });

  it('does not count reused results', () => {
    const validator = ZSchema.create({ safe: true, maxRepeatedChecks: 0 });
    expect(validator.validate(DATA, manyWays({}, 40)).valid).toBe(true);
  });

  it('counts the repeats of all the passes that settle async formats', async () => {
    const options: ZSchemaOptions = {
      maxRepeatedChecks: LIMIT,
      customFormats: Object.fromEntries(
        // oxlint-disable-next-line require-await -- an async format is what is under test
        ['f1', 'f2', 'f3', 'f4'].map((name) => [name, async () => false])
      ),
    };
    const schema = anchorPerLevel(8) as object;
    // each condition is reached only after the one around it has settled
    let chain: object = {};
    for (const format of ['f4', 'f3', 'f2', 'f1']) {
      chain = { if: { format }, else: chain };
    }

    expect(await asyncError(options, 'x', schema)).toBeUndefined();
    expect(codes(await asyncError(options, 'x', { ...schema, allOf: [chain] }))).toEqual([CODE]);
  });

  it('adds the repeats counted before a wait to those of the customValidator pass', async () => {
    const node = { required: ['b'], format: 'mine' };
    const sync = smallestLimit(node, { customFormats: { mine: () => true } });
    const waiting = await smallestAsyncLimit(node, { customFormats: { mine: () => Promise.resolve(true) } });

    // the trial after the wait and the final pass repeat the same checks, the trial before it reuses all results
    expect(waiting).toBe(2 * sync);
  });

  it('gives the path of the item of contains in which the limit is passed', () => {
    const { $defs, top } = manyPaths({ required: ['b'] }, 8);
    const validator = ZSchema.create({ ...COUNTED, safe: true, maxRepeatedChecks: 0 });

    const { err } = validator.validate([{ b: 1 }, {}], { $defs, contains: top });
    expect(err?.details?.[0]).toMatchObject({ code: CODE, path: '#/1' });
  });

  it('counts failed repeats whose errors a customValidator added itself', () => {
    const { err } = ZSchema.create({
      safe: true,
      maxRepeatedChecks: 1,
      customValidator: (report, schema, json) => {
        if ((schema as { title?: string }).title === 'node' && json !== DATA) {
          report.errors.push({ code: 'OWN', message: 'own', params: [], path: '#/' });
        }
      },
    }).validate(DATA, manyWays({ title: 'node' }, 19));
    expect(codes(err)).toEqual([CODE]);
  });

  it.each([
    [undefined, 100_000],
    [Number.NaN, 100_000],
    ['5', 100_000],
    [-3, 0],
    [2.9, 2],
    [Infinity, Infinity],
  ])('reads the value %s as %s', (value, limit) => {
    const validator = ZSchema.create({ maxRepeatedChecks: value as number });
    expect(validator.options.maxRepeatedChecks).toBe(limit);
  });

  it('reads an option changed on a live validator', () => {
    const validator = ZSchema.create({ ...COUNTED, safe: true });
    expect(codes(validator.validate(DATA, ONE_REPEAT).err)).not.toContain(CODE);
    validator.options.maxRepeatedChecks = 0.5;
    expect(codes(validator.validate(DATA, ONE_REPEAT).err)).toEqual([CODE]);
  });
});
