import type { ZSchemaOptions } from '../../src/z-schema-options.ts';

import { ZSchema } from '../../src/z-schema.ts';

interface DetailLike {
  code?: string;
  path?: string | Array<string | number>;
  schemaPath?: unknown;
  params?: unknown;
  keyword?: string;
  inner?: DetailLike[];
}

type Keyword = 'anyOf' | 'oneOf';

const countDetails = (details: DetailLike[] | undefined): number => {
  const list = details ?? [];
  let total = 0;
  for (let i = 0; i < list.length; i++) {
    total += 1 + countDetails(list[i].inner);
  }
  return total;
};

const projectDeep = (details: DetailLike[] | undefined): unknown[] =>
  (details ?? []).map(({ code, path, schemaPath, params, keyword, inner }) => ({
    code,
    path,
    schemaPath,
    params,
    keyword,
    inner: projectDeep(inner),
  }));

const withoutSchemaPaths = (details: DetailLike[] | undefined): unknown[] =>
  (details ?? []).map(({ code, path, params, keyword, inner }) => ({
    code,
    path,
    params,
    keyword,
    inner: withoutSchemaPaths(inner),
  }));

const node = (properties: Record<string, unknown>) => ({
  type: 'object',
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
});

const DEFAULT_OP = { enum: ['and', 'or'] };

const filterSchema = (
  keyword: Keyword,
  groupOp: Record<string, unknown> = DEFAULT_OP,
  defs: '$defs' | 'definitions' = '$defs'
) => {
  const ref = (name: string) => ({ $ref: `#/${defs}/${name}` });
  const filters = { type: 'array', items: ref('Filter') };
  return {
    ...ref('Filter'),
    [defs]: {
      Filter: { [keyword]: [ref('Group'), ref('Negation'), ref('Term')] },
      Group: node({ op: groupOp, filters }),
      Negation: node({ negate: { type: 'boolean' }, filters }),
      Term: node({ field: { type: 'string' }, value: { type: 'string' } }),
    },
  } as { $ref: string; $defs: Record<string, unknown> };
};

// Schema objects parsed from JSON are all distinct, where the literal above shares `filters` between two branches.
const legacyFilterSchema = (keyword: Keyword, groupOp: Record<string, unknown> = DEFAULT_OP) =>
  // oxlint-disable-next-line unicorn/prefer-structured-clone -- structuredClone keeps shared objects shared
  JSON.parse(JSON.stringify(filterSchema(keyword, groupOp, 'definitions'))) as ReturnType<typeof filterSchema>;

// The same filter without any $ref. The bottom level admits no children, so data must be shallower than `levels`.
const inlinedFilterSchema = (keyword: Keyword, levels: number, bottom: unknown = false): Record<string, unknown> => {
  const term = node({ field: { type: 'string' }, value: { type: 'string' } });
  let filter: Record<string, unknown> | undefined;
  for (let level = 0; level <= levels; level++) {
    const filters = { type: 'array', items: level === 0 ? bottom : filter };
    filter = {
      [keyword]: [node({ op: { enum: ['and', 'or'] }, filters }), node({ negate: { type: 'boolean' }, filters }), term],
    };
  }
  return filter!;
};

const nest = (depth: number, leaf: unknown): unknown => {
  let value = leaf;
  for (let i = 0; i < depth; i++) {
    value = { op: 'and', filters: [value] };
  }
  return value;
};

const validTerm = { field: 'a', value: 'b' };
const invalidTerm = { field: 'a', value: 5 };

const customValidatorCalls = (depth: number) => {
  let calls = 0;
  const validator = ZSchema.create({
    safe: true,
    customValidator: () => {
      calls++;
    },
  });
  expect(validator.validate(nest(depth, validTerm), filterSchema('anyOf')).valid).toBe(true);
  return calls;
};

const invalidDataCalls = (depth: number) => {
  let calls = 0;
  const validator = ZSchema.create({
    safe: true,
    maxErrors: 1,
    customValidator: () => {
      calls++;
    },
  });
  expect(validator.validate(nest(depth, invalidTerm), filterSchema('anyOf')).valid).toBe(false);
  return calls;
};

const draft07CustomValidatorCalls = (data: unknown, schema: object) => {
  let calls = 0;
  const validator = ZSchema.create({
    version: 'draft-07',
    safe: true,
    customValidator: () => {
      calls++;
    },
  });
  expect(validator.validate(data, schema as never).valid).toBe(true);
  return calls;
};

const STRING_KIND = { type: 'string' };

const childOnlySchema = (keyword: 'anyOf' | 'allOf', kind: Record<string, unknown> = STRING_KIND) => {
  const filters = { type: 'array', items: { $ref: '#/$defs/Filter' } };
  return {
    $ref: '#/$defs/Filter',
    $defs: {
      Filter: { [keyword]: [{ $ref: '#/$defs/A' }, { $ref: '#/$defs/B' }] },
      A: { type: 'object', properties: { filters, value: { type: 'string' }, kind } },
      B: { type: 'object', properties: { filters, value: { type: 'string', minLength: 1 }, kind } },
    },
  };
};

const nestChildren = (depth: number, leaf: unknown, extra: Record<string, unknown> = {}): unknown => {
  let value = leaf;
  for (let i = 0; i < depth; i++) {
    value = { filters: [value], ...extra };
  }
  return value;
};

const nestKinds = (depth: number, value: unknown): unknown => nestChildren(depth, { value, kind: 'k' }, { kind: 'k' });

// Format calls on `kind` for data whose `c` is checked in the root report after its sibling properties.
const kindCallsAfterSiblings = (data: unknown) => {
  let calls = 0;
  const validator = ZSchema.create({
    safe: true,
    maxErrors: 2,
    customFormats: {
      count: () => {
        calls++;
        return true;
      },
    },
  });
  const { $defs } = childOnlySchema('allOf', { type: 'string', format: 'count' });
  const properties = { a: STRING_KIND, b: STRING_KIND, d: STRING_KIND, c: { $ref: '#/$defs/Filter' } };
  validator.validate(data, { $defs, properties });
  return calls;
};

// A cycle of `levels` nodes, each reaching the one below through two references, so every node is repeated.
const chainSchema = (levels: number, bottom: Record<string, unknown>, level: (below: object) => object) => {
  const $defs: Record<string, unknown> = { L0: bottom };
  for (let i = 1; i <= levels; i++) {
    $defs[`L${i}`] = level({ $ref: `#/$defs/L${i - 1}` });
  }
  return { $defs, $ref: `#/$defs/L${levels}` };
};

// The same schema without any $ref. The bottom level admits no nested value.
const inlinedChain = (
  levels: number,
  depth: number,
  bottom: (nested: unknown) => object,
  level: (below: object) => object
) => {
  let schema: unknown = false;
  for (let d = 0; d <= depth; d++) {
    let current = bottom(schema);
    for (let i = 0; i < levels; i++) {
      current = level(current);
    }
    schema = current;
  }
  return schema as Record<string, unknown>;
};

const twice = (below: object) => ({ allOf: [below, below] });

const eitherOfTwo = (below: object) => ({ anyOf: [{ allOf: [below, below] }, { type: 'boolean' }] });

const unevaluatedBottom = (next: unknown) => ({
  type: 'object',
  properties: { k: { type: 'string', format: 'count' }, next },
});

const outsideAndInside = (below: object) => ({
  allOf: [below, { allOf: [below], unevaluatedProperties: false }],
});

const unevaluatedSchema = (levels: number) =>
  chainSchema(levels, unevaluatedBottom({ $ref: `#/$defs/L${levels}` }), outsideAndInside);

const leafList = (levels: number) => ({
  type: ['string', 'array'],
  format: 'count',
  items: { $ref: `#/$defs/L${levels}` },
});

// Records every value the `count` format is called with.
const countingValidator = (extra: ZSchemaOptions = {}) => {
  const seen: unknown[] = [];
  const validator = ZSchema.create({
    ...extra,
    safe: true,
    customFormats: {
      count: (value: unknown) => {
        seen.push(value);
        return true;
      },
    },
  });
  return { seen, validator };
};

const META_URI = 'http://localhost:1234/recursive-schemas-meta.json';

const KEYWORDS = ['anyOf', 'oneOf'] as const;
const CODES = { anyOf: 'ANY_OF_MISSING', oneOf: 'ONE_OF_MISSING' } as const;
const SLOW = 60_000;
// A custom validator is called once per subschema and data location where many paths meet.
const CALLS = { empty: 9, recursive: 103 };

// A small maxErrors keeps the invalid runs short: the tests count calls, not the default budget.
const describeChildWorkDone = (extra: ZSchemaOptions = {}) => {
  // Schema objects parsed from JSON are all distinct, where the literal shares `filters` and `kind` between members.
  const build =
    extra.version === undefined
      ? <T>(schema: T) => schema
      : <T>(schema: T) => JSON.parse(JSON.stringify(schema).replaceAll('$defs', 'definitions')) as T;

  describe('members that fail only through their children, work done per validation', () => {
    for (const keyword of ['allOf', 'anyOf'] as const) {
      const setup = () => {
        const counter = { calls: 0 };
        const validator = ZSchema.create({
          ...extra,
          safe: true,
          maxErrors: 20,
          customFormats: {
            count: () => {
              counter.calls++;
              return true;
            },
          },
        });
        return { counter, validator, schema: build(childOnlySchema(keyword, { type: 'string', format: 'count' })) };
      };
      const depth = extra.version === undefined ? 20 : 8;
      const limit = 10 * depth;

      it(
        `evaluates each level a bounded number of times for valid data (${keyword})`,
        () => {
          const { counter, validator, schema } = setup();

          expect(validator.validate(nestKinds(depth, 'x'), schema).valid).toBe(true);
          expect(counter.calls).toBeGreaterThan(0);
          expect(counter.calls).toBeLessThanOrEqual(limit);

          counter.calls = 0;
          expect(validator.validate(nestKinds(depth, 'x'), schema).valid).toBe(true);
          expect(counter.calls).toBeLessThanOrEqual(limit);
        },
        SLOW
      );

      it(
        `evaluates each level a bounded number of times for invalid data (${keyword})`,
        () => {
          const { counter, validator, schema } = setup();

          expect(validator.validate(nestKinds(depth, 5), schema).valid).toBe(false);
          const shallow = counter.calls;
          expect(shallow).toBeGreaterThan(0);

          counter.calls = 0;
          expect(validator.validate(nestKinds(depth * 2, 5), schema).valid).toBe(false);
          expect(counter.calls - shallow).toBeLessThanOrEqual(limit);
        },
        SLOW
      );
    }
  });
};

// The filter schema with every reference to Filter going through a definition that only references it.
const aliasedFilterSchema = () => {
  const base = legacyFilterSchema('anyOf', { enum: ['and', 'or'], format: 'count' });
  const { definitions } = base as unknown as { definitions: Record<string, unknown> };
  const json = JSON.stringify(definitions).replaceAll('#/definitions/Filter', '#/definitions/Alias');
  return {
    $ref: '#/definitions/Alias',
    definitions: { ...(JSON.parse(json) as object), Alias: { $ref: '#/definitions/Filter' } },
  };
};

describe('recursive schemas with repeated subschemas', () => {
  for (const keyword of KEYWORDS) {
    describe(keyword, () => {
      it(`matches the inlined schema for nested invalid data (${keyword})`, () => {
        for (const depth of [1, 2, 3]) {
          const data = nest(depth, invalidTerm);
          const viaRef = ZSchema.create({ safe: true }).validate(data, filterSchema(keyword));
          const inlined = ZSchema.create({ safe: true }).validate(data, inlinedFilterSchema(keyword, 6));

          expect(viaRef.valid).toBe(false);
          expect(inlined.valid).toBe(false);
          expect(projectDeep(viaRef.err?.details)).toEqual(projectDeep(inlined.err?.details));
        }
        const valid = nest(3, validTerm);
        expect(ZSchema.create({ safe: true }).validate(valid, filterSchema(keyword)).valid).toBe(true);
        expect(ZSchema.create({ safe: true }).validate(valid, inlinedFilterSchema(keyword, 6)).valid).toBe(true);
      });

      it.each([10, 12, 14, 16, 20, 64])(
        `reports a bounded set of details for invalid nested data at depth %i (${keyword})`,
        (depth) => {
          const result = ZSchema.create({ safe: true }).validate(nest(depth, invalidTerm), filterSchema(keyword));

          expect(result.valid).toBe(false);
          expect(result.err?.details?.[0]?.code).toBe(CODES[keyword]);
          expect(countDetails(result.err?.details)).toBeLessThanOrEqual(1000);
        },
        SLOW
      );

      it.each([10, 12, 14, 16, 20, 64])(
        `accepts valid nested data at depth %i on the first validation (${keyword})`,
        (depth) => {
          const result = ZSchema.create({ safe: true }).validate(nest(depth, validTerm), filterSchema(keyword));

          expect(result.valid).toBe(true);
        },
        SLOW
      );

      it(
        `gives the same answers once the schema is cached (${keyword})`,
        () => {
          const validator = ZSchema.create({ safe: true });
          const schema = filterSchema(keyword);

          expect(validator.validate(nest(1, validTerm), schema).valid).toBe(true);
          expect(validator.validate(nest(64, validTerm), schema).valid).toBe(true);
          expect(validator.validate(nest(64, validTerm), schema).valid).toBe(true);
        },
        SLOW
      );

      it(
        `accepts valid nested data when an error filter keeps the interpreter (${keyword})`,
        () => {
          const validator = ZSchema.create({ safe: true });
          const schema = filterSchema(keyword);
          const options = { excludeErrors: ['PATTERN' as const] };

          expect(validator.validate(nest(64, validTerm), schema, options).valid).toBe(true);
          expect(validator.validate(nest(64, validTerm), schema, options).valid).toBe(true);
        },
        SLOW
      );

      it(
        `validates nested data asynchronously (${keyword})`,
        async () => {
          const validator = ZSchema.create({ async: true, safe: true });
          const schema = filterSchema(keyword);

          const invalid = await validator.validate(nest(64, invalidTerm), schema);
          expect(invalid.valid).toBe(false);
          expect(invalid.err?.details?.[0]?.code).toBe(CODES[keyword]);

          const valid = await validator.validate(nest(64, validTerm), schema);
          expect(valid.valid).toBe(true);
        },
        SLOW
      );

      it('reports the same details as an unlimited run while the limit is far', () => {
        const schema = filterSchema(keyword);
        const data = nest(3, invalidTerm);
        const limited = ZSchema.create({ safe: true }).validate(data, schema);
        const unlimited = ZSchema.create({ safe: true, maxErrors: Infinity }).validate(data, schema);

        expect(limited.valid).toBe(false);
        expect(limited.err?.truncated).toBeUndefined();
        expect(projectDeep(limited.err?.details)).toEqual(projectDeep(unlimited.err?.details));
      });

      // The nested data reaches the Filter schema through two branches at every level. A format function that
      // counts its calls shows how many times the schema is evaluated. A small maxErrors keeps the
      // invalid runs short.
      describe('work done per validation', () => {
        const setup = () => {
          const counter = { calls: 0 };
          const validator = ZSchema.create({
            safe: true,
            maxErrors: 20,
            customFormats: {
              'filter-op': () => {
                counter.calls++;
                return true;
              },
            },
          });
          return { counter, validator, schema: filterSchema(keyword, { enum: ['and', 'or'], format: 'filter-op' }) };
        };
        const depth = 20;
        const limit = 10 * depth;

        it(
          `evaluates each level a bounded number of times for valid data (${keyword})`,
          () => {
            const { counter, validator, schema } = setup();

            expect(validator.validate(nest(depth, validTerm), schema).valid).toBe(true);
            expect(counter.calls).toBeGreaterThan(0);
            expect(counter.calls).toBeLessThanOrEqual(limit);

            counter.calls = 0;
            expect(validator.validate(nest(depth, validTerm), schema).valid).toBe(true);
            expect(counter.calls).toBeLessThanOrEqual(limit);
          },
          SLOW
        );

        it(
          `evaluates each level a bounded number of times for invalid data (${keyword})`,
          () => {
            // Details are collected for every branch until ten times maxErrors have been built; after that each
            // level is checked once more. The count therefore grows with the depth, not with the number of branches.
            const { counter, validator, schema } = setup();

            expect(validator.validate(nest(depth, invalidTerm), schema).valid).toBe(false);
            const shallow = counter.calls;
            expect(shallow).toBeGreaterThan(0);

            counter.calls = 0;
            expect(validator.validate(nest(depth * 2, invalidTerm), schema).valid).toBe(false);
            expect(counter.calls - shallow).toBeLessThanOrEqual(limit);
          },
          SLOW
        );
      });
    });
  }

  it('keeps validity and the first detail once dropped branches have used up the error budget', () => {
    // every item matches the third branch after failing the first two, which builds details that are dropped
    const schema = {
      type: 'array',
      items: { anyOf: [{ type: 'string' }, { type: 'boolean' }, { type: 'integer', minimum: 0 }] },
    };
    const numbers = Array.from({ length: 500 }, (_, i) => i);
    const validator = ZSchema.create({ safe: true, maxErrors: 5 });

    expect(validator.validate(numbers, schema).valid).toBe(true);

    const result = validator.validate(numbers.concat([-1], numbers, [-2]), schema);
    expect(result.valid).toBe(false);
    expect(result.err?.details?.[0]?.code).toBe('ANY_OF_MISSING');
    expect(result.err?.details?.[0]?.path).toEqual('#/500');
    expect(result.err?.truncated).toBe(true);

    expect(ZSchema.create({ safe: true, maxErrors: Infinity }).validate(numbers, schema).valid).toBe(true);
  });

  it('reuses a result in a report that has already left out a detail', () => {
    // with maxErrors 2, the third invalid property leaves out a detail before `c` is checked in the same report
    const invalid = { a: 1, b: 2, d: 3, c: nestKinds(8, 'x') };
    const valid = { a: 'x', b: 'y', d: 'z', c: nestKinds(8, 'x') };

    expect(kindCallsAfterSiblings(invalid)).toBe(kindCallsAfterSiblings(valid));
  });

  it('counts only data details against the error budget', () => {
    // checking the schema against its meta-schema builds details of its own on a first validation
    const schema = {
      $defs: filterSchema('anyOf').$defs,
      properties: { a: { type: 'string' }, c: { $ref: '#/$defs/Filter' } },
    };
    const result = ZSchema.create({ safe: true, maxErrors: 1 }).validate({ a: 1, c: validTerm }, schema);

    expect(result.err?.details).toHaveLength(1);
    expect(result.err?.truncated).toBeUndefined();
  });

  // Group and Negation both validate the filters of each level
  it('calls a custom validator a constant number of times more for each level of nesting', () => {
    const [d4, d5, d6] = [customValidatorCalls(4), customValidatorCalls(5), customValidatorCalls(6)];

    expect(d5).toBeGreaterThan(d4);
    expect(d6 - d5).toBe(d5 - d4);
  });

  it('calls a custom validator a constant number of times more for each level of invalid data', () => {
    const [d8, d9, d10] = [invalidDataCalls(8), invalidDataCalls(9), invalidDataCalls(10)];

    expect(d9).toBeGreaterThan(d8);
    expect(d10 - d9).toBe(d9 - d8);
  });

  it('reuses the result for an object that two siblings share on the cached path', () => {
    const counter = { reads: 0 };
    const watch = (value: object): object =>
      new Proxy(value, {
        get(target, key, receiver) {
          counter.reads++;
          return Reflect.get(target, key, receiver);
        },
      });
    const shared = () => {
      let value = watch({ value: 'x' });
      for (let i = 0; i < 6; i++) {
        value = watch({ filters: [value] });
      }
      return value;
    };
    const readsOfShared = (siblings: number) => {
      const validator = ZSchema.create({ safe: true });
      const schema = childOnlySchema('allOf');
      const build = (child: object) => {
        const filters = [];
        for (let i = 0; i < siblings; i++) {
          filters.push({ filters: [child] });
        }
        return { filters };
      };
      expect(validator.validate(build(shared()), schema).valid).toBe(true);
      const data = build(shared());
      counter.reads = 0;
      expect(validator.validate(data, schema).valid).toBe(true);
      return counter.reads;
    };

    expect(readsOfShared(2)).toBeLessThan(2 * readsOfShared(1));
  });

  describeChildWorkDone();

  it('finds a failing async format below a reused subschema', async () => {
    const validator = ZSchema.create({
      async: true,
      safe: true,
      customFormats: { 'not-bad': (value) => Promise.resolve(value !== 'bad') },
    });
    const schema = childOnlySchema('allOf', { type: 'string', format: 'not-bad' });
    const leaf = { value: 'x', kind: 'bad' };

    const invalid = await validator.validate(nestChildren(4, leaf, { kind: 'good' }), schema);
    expect(invalid.valid).toBe(false);
    const hasFormatError = (details: DetailLike[] | undefined): boolean =>
      (details ?? []).some((d) => d.code === 'INVALID_FORMAT' || hasFormatError(d.inner));
    expect(hasFormatError(invalid.err?.details)).toBe(true);

    const valid = await validator.validate(nestChildren(4, { value: 'x', kind: 'good' }, { kind: 'good' }), schema);
    expect(valid.valid).toBe(true);
  });

  describe('one value reached through several paths', () => {
    const LEVELS = 16;
    const schema = chainSchema(LEVELS, leafList(LEVELS), twice);

    // the first validation runs the interpreter, the second one the cached validator
    const callsPerValidation = (data: unknown) => {
      const { seen, validator } = countingValidator();
      return [1, 2].map(() => {
        seen.length = 0;
        expect(validator.validate(data, schema).valid).toBe(true);
        return seen.filter((value) => typeof value === 'string').length;
      });
    };

    it(
      'checks a string once for all the data depths it appears at',
      () => {
        expect(callsPerValidation(['x', ['x']])).toEqual(callsPerValidation(['x']));
      },
      SLOW
    );

    it(
      'evaluates an object shared by two data depths a bounded number of times',
      () => {
        const shared: unknown[] = [];
        const { seen, validator } = countingValidator();
        for (let run = 0; run < 2; run++) {
          seen.length = 0;
          expect(validator.validate([shared, [shared]], schema).valid).toBe(true);
          expect(seen.filter((value) => value === shared).length).toBeLessThanOrEqual(2 * LEVELS);
        }
      },
      SLOW
    );

    it('accepts a primitive at the data depth limit', () => {
      const { validator } = countingValidator({ maxDataDepth: 2 });

      expect(validator.validate(['x', ['x']], schema).valid).toBe(true);
      expect(validator.validate(['x', ['x']], schema).valid).toBe(true);
    });

    it('reports the details of the inlined schema for an invalid primitive', () => {
      for (const level of [twice, eitherOfTwo]) {
        const viaRef = chainSchema(3, leafList(3), level);
        const expanded = inlinedChain(3, 2, (items) => ({ type: ['string', 'array'], format: 'count', items }), level);
        const { validator } = countingValidator();
        const expected = countingValidator().validator.validate([5, [5]], expanded);

        expect(expected.valid).toBe(false);
        for (let run = 0; run < 2; run++) {
          const result = validator.validate([5, [5]], viaRef);
          expect(result.valid).toBe(false);
          expect(withoutSchemaPaths(result.err?.details)).toEqual(withoutSchemaPaths(expected.err?.details));
        }
      }
    });
  });

  describe('one object checked inside and outside unevaluatedProperties', () => {
    it(
      'evaluates the leaf a bounded number of times',
      () => {
        const levels = 16;
        const { seen, validator } = countingValidator();
        const data = { k: 'x' };
        for (let run = 0; run < 2; run++) {
          seen.length = 0;
          expect(validator.validate(data, unevaluatedSchema(levels)).valid).toBe(true);
          expect(seen.length).toBeGreaterThan(0);
          expect(seen.length).toBeLessThanOrEqual(10 * levels);
        }
      },
      SLOW
    );

    it('gives the answers of the schema written out without references', () => {
      for (const data of [{ k: 'x', next: { k: 'y' } }, { k: 'x', other: 1 }, { next: { k: 5 } }]) {
        const viaRef = countingValidator().validator;
        const expected = countingValidator().validator.validate(
          data,
          inlinedChain(3, 2, unevaluatedBottom, outsideAndInside)
        );
        for (let run = 0; run < 2; run++) {
          const result = viaRef.validate(data, unevaluatedSchema(3));
          expect(result.valid).toBe(expected.valid);
          expect(result.err?.details?.map(({ code, path }) => ({ code, path }))).toEqual(
            expected.err?.details?.map(({ code, path }) => ({ code, path }))
          );
        }
      }
    });
  });

  describe('maxDataDepth with one object at two depths', () => {
    const leaf = { field: 'a', value: 'b' };
    const data = { op: 'and', filters: [leaf, { op: 'and', filters: [{ op: 'and', filters: [leaf] }] }] };

    it('rejects data that is too deep on a fresh validator', () => {
      const result = ZSchema.create({ safe: true, maxDataDepth: 4 }).validate(data, filterSchema('anyOf'));

      expect(result.valid).toBe(false);
      expect(result.err?.details?.[0]?.code).toBe('MAX_DATA_DEPTH_EXCEEDED');
    });

    it('rejects data that is too deep once the schema is cached', () => {
      const validator = ZSchema.create({ safe: true, maxDataDepth: 4 });
      const schema = filterSchema('anyOf');

      expect(validator.validate(nest(1, leaf), schema).valid).toBe(true);
      const result = validator.validate(data, schema);
      expect(result.valid).toBe(false);
      expect(result.err?.details?.[0]?.code).toBe('MAX_DATA_DEPTH_EXCEEDED');
    });

    it('accepts the same data within the limit', () => {
      const validator = ZSchema.create({ safe: true, maxDataDepth: 8 });
      const schema = filterSchema('anyOf');

      expect(validator.validate(data, schema).valid).toBe(true);
      expect(validator.validate(data, schema).valid).toBe(true);
    });
  });

  it('sees a change made to the data between two validations of the same object', () => {
    const validator = ZSchema.create({ safe: true });
    const schema = filterSchema('anyOf');
    const leaf: Record<string, unknown> = { field: 'a', value: 'b' };
    const data = nest(3, leaf);

    expect(validator.validate(data, schema).valid).toBe(true);
    expect(validator.validate(data, schema).valid).toBe(true);
    leaf.value = 5;
    expect(validator.validate(data, schema).valid).toBe(false);
    leaf.value = 'b';
    expect(validator.validate(data, schema).valid).toBe(true);
  });

  describe('nodes that count as evaluated for unevaluatedProperties', () => {
    // R is reached plainly and as the instance of U, which has unevaluatedProperties. U counts the properties that
    // the lone `if` of R matches as evaluated, so reusing a result of R across the two must not change what U sees.
    const IF = { required: ['x'], properties: { x: { type: 'string' } } };

    const viaRef = {
      $defs: {
        R: { if: IF, properties: { child: { $ref: '#/$defs/Both' } } },
        U: { allOf: [{ $ref: '#/$defs/R' }], unevaluatedProperties: false },
        Both: { allOf: [{ $ref: '#/$defs/R' }, { $ref: '#/$defs/U' }] },
      },
      $ref: '#/$defs/Both',
    };

    const inlined = (levels: number): Record<string, unknown> => {
      let both: unknown = false;
      for (let level = 0; level < levels; level++) {
        const r = { if: IF, properties: { child: both } };
        both = { allOf: [r, { allOf: [r], unevaluatedProperties: false }] };
      }
      return both as Record<string, unknown>;
    };

    it('gives the answers of the schema written out without references', () => {
      const cases = [
        { x: 'a' },
        { x: 'a', child: { x: 'b', child: { x: 'c' } } },
        { x: 'a', child: { x: 'b', y: 1 } },
        { y: 1 },
        { child: { x: 'b' } },
      ];
      for (const data of cases) {
        const reference = ZSchema.create({ safe: true }).validate(data, viaRef);
        const expected = ZSchema.create({ safe: true }).validate(data, inlined(4));

        expect(reference.valid).toBe(expected.valid);
        expect(projectDeep(reference.err?.details)).toEqual(projectDeep(expected.err?.details));
      }
      expect(ZSchema.create({ safe: true }).validate(cases[0], viaRef).valid).toBe(true);
      expect(ZSchema.create({ safe: true }).validate(cases[2], viaRef).valid).toBe(false);
    });
  });

  describe('a meta-schema without the validation vocabulary', () => {
    const DRAFT = 'https://json-schema.org/draft/2020-12/schema';
    const CORE = 'https://json-schema.org/draft/2020-12/vocab/core';

    // N is reached through allOf in the root report and through an anyOf member in a sub-report, whose root is
    // the member itself and so has no meta-schema listing vocabularies.
    const schema = {
      $schema: META_URI,
      $defs: {
        N: { type: 'array', properties: { a: { $ref: '#/$defs/N' }, b: { $ref: '#/$defs/N' } } },
      },
      allOf: [{ $ref: '#/$defs/N' }],
      anyOf: [{ $ref: '#/$defs/N' }],
    };

    it('does not reuse a result under a root with another meta-schema', () => {
      const validator = ZSchema.create({ safe: true });
      validator.setRemoteReference(META_URI, {
        $id: META_URI,
        $schema: DRAFT,
        $vocabulary: { [CORE]: true },
        $dynamicAnchor: 'meta',
        allOf: [{ $ref: 'https://json-schema.org/draft/2020-12/meta/core' }],
      });

      expect(validator.validate({}, schema as never).valid).toBe(false);
    });
  });

  describe.each(['draft-04', 'draft-06', 'draft-07'] as const)('references in %s', (version) => {
    const schemaPaths = (details: DetailLike[] | undefined): string[] =>
      (details ?? []).flatMap(({ schemaPath, inner }) => [String(schemaPath), ...schemaPaths(inner)]);

    describeChildWorkDone({ version });

    for (const keyword of KEYWORDS) {
      describe(keyword, () => {
        // draft-04 has no boolean schemas; the data never reaches the bottom level
        const inlined = inlinedFilterSchema(keyword, 6, { not: {} });

        it.each([false, true])('matches the inlined schema for nested data, breakOnFirstError %s', (first) => {
          const options = { version, safe: true, breakOnFirstError: first } as const;
          const schema = legacyFilterSchema(keyword);
          for (const depth of [1, 2, 3]) {
            const viaRef = ZSchema.create(options).validate(nest(depth, invalidTerm), schema);
            const expected = ZSchema.create(options).validate(nest(depth, invalidTerm), inlined);

            expect(viaRef.valid).toBe(false);
            expect(withoutSchemaPaths(viaRef.err?.details)).toEqual(withoutSchemaPaths(expected.err?.details));
          }
          expect(ZSchema.create(options).validate(nest(3, validTerm), schema).valid).toBe(true);
        });

        // schema paths restart at each referenced schema
        it('reports schema paths relative to the referenced schema', () => {
          const schema = legacyFilterSchema(keyword);
          const result = ZSchema.create({ version, safe: true }).validate(nest(1, invalidTerm), schema);

          expect(new Set(schemaPaths(result.err?.details))).toEqual(new Set(['', 'properties,value,type']));
        });

        it(
          'validates nested data asynchronously',
          async () => {
            const validator = ZSchema.create({ version, async: true, safe: true });
            const schema = legacyFilterSchema(keyword);

            const invalid = await validator.validate(nest(8, invalidTerm), schema);
            expect(invalid.valid).toBe(false);
            const valid = await validator.validate(nest(8, validTerm), schema);
            expect(valid.valid).toBe(true);
          },
          SLOW
        );
      });
    }
  });

  describe('an alias definition between draft-07 references', () => {
    it(
      'checks each level a bounded number of times',
      () => {
        const depth = 10;
        const { seen, validator } = countingValidator({ version: 'draft-07' });
        const viaAlias = aliasedFilterSchema();

        for (let run = 0; run < 2; run++) {
          seen.length = 0;
          expect(validator.validate(nest(depth, validTerm), viaAlias).valid).toBe(true);
          expect(seen.length).toBeGreaterThan(0);
          expect(seen.length).toBeLessThanOrEqual(10 * depth);
        }
      },
      SLOW
    );
  });

  it('reports the id of the root schema for errors behind a draft-07 root reference', () => {
    const $id = 'http://localhost:1234/filter.json';
    const schema = { ...legacyFilterSchema('anyOf'), $id };
    const result = ZSchema.create({ version: 'draft-07', safe: true }).validate(nest(1, invalidTerm), schema);

    expect(result.err?.details?.map(({ schemaId }) => schemaId)).toEqual([$id]);
  });

  it('calls a custom validator the same number of times behind draft-07 references', () => {
    const emptyTarget = { definitions: { Any: {} }, properties: { a: { $ref: '#/definitions/Any' } } };

    expect(draft07CustomValidatorCalls({ a: { b: 1 } }, emptyTarget)).toBe(CALLS.empty);
    expect(draft07CustomValidatorCalls(nest(4, validTerm), legacyFilterSchema('anyOf'))).toBe(CALLS.recursive);
  });
});
