import type { ZSchemaOptions } from '../../src/z-schema-options.ts';

import { ZSchema } from '../../src/z-schema.ts';

type Version = NonNullable<ZSchemaOptions['version']>;
type Kind = 'string' | 'array' | 'object';

interface Detail {
  code?: string;
  path?: unknown;
  schemaPath?: unknown;
  params?: unknown;
  keyword?: string;
  inner?: Detail[];
}

interface Shape {
  name: string;
  // the first draft in VERSIONS order that has the keywords of the shape
  from: number;
  // whether the shape moves one level down in the data at each schema level
  descends?: 'properties' | 'items';
  level: (p: () => object, q: () => object) => object;
}

const VERSIONS: Version[] = ['draft-04', 'draft-07', 'draft2019-09', 'draft2020-12'];
const DRAFT_URIS = [
  'http://json-schema.org/draft-04/schema#',
  'http://json-schema.org/draft-07/schema#',
  'https://json-schema.org/draft/2019-09/schema',
  'https://json-schema.org/draft/2020-12/schema',
];

const SHAPES: Shape[] = [
  { name: 'allOf', from: 0, level: (p, q) => ({ allOf: [p(), q()] }) },
  { name: 'anyOf', from: 0, level: (p, q) => ({ anyOf: [p(), q()] }) },
  { name: 'oneOf', from: 0, level: (p, q) => ({ oneOf: [p(), { not: q() }] }) },
  { name: 'not', from: 0, level: (p, q) => ({ not: { allOf: [{ not: p() }, { not: q() }] } }) },
  // oxlint-disable-next-line unicorn/no-thenable -- a JSON Schema keyword
  { name: 'if/then', from: 1, level: (p, q) => ({ if: p(), then: q() }) },
  {
    name: 'dependentSchemas',
    from: 2,
    level: (p, q) => ({ dependentSchemas: { k: p() }, allOf: [q()] }),
  },
  {
    name: 'properties',
    from: 0,
    descends: 'properties',
    level: (p, q) => ({ properties: { k: p() }, allOf: [{ properties: { k: q() } }] }),
  },
  { name: 'items', from: 0, descends: 'items', level: (p, q) => ({ items: p(), allOf: [{ items: q() }] }) },
  { name: '$ref with a sibling', from: 2, level: (p, q) => ({ ...p(), allOf: [q()] }) },
];

// The `back` property, which no data has, closes a reference cycle without changing any result.
const leafOf = (kind: Kind, back?: object): Record<string, unknown> => ({
  type: kind,
  format: 'count',
  ...(back === undefined ? {} : { properties: { back } }),
});

const DATA: Record<Kind, unknown> = { string: 'x', array: [], object: { k: 1 } };

const nestData = (shape: Shape, levels: number, leaf: unknown): unknown => {
  let value = leaf;
  for (let i = 0; i < levels; i++) {
    if (shape.descends === 'properties') {
      value = { k: value };
    } else if (shape.descends === 'items') {
      value = [value];
    }
  }
  return value;
};

const viaReferences = (shape: Shape, version: number, levels: number, kind: Kind, inCycle: boolean): object => {
  const defs = version < 2 ? 'definitions' : '$defs';
  const ref = (i: number) => () => ({ $ref: `#/${defs}/L${i}` });
  const top = { $ref: `#/${defs}/L${levels}` };
  const table: Record<string, unknown> = { L0: leafOf(kind, inCycle ? top : undefined) };
  for (let i = 1; i <= levels; i++) {
    table[`L${i}`] = shape.level(ref(i - 1), ref(i - 1));
  }
  // parsed from JSON so that no schema object is shared between branches
  // oxlint-disable-next-line unicorn/prefer-structured-clone -- structuredClone keeps shared objects shared
  return JSON.parse(JSON.stringify({ $schema: DRAFT_URIS[version], allOf: [top], [defs]: table })) as object;
};

const writtenOut = (shape: Shape, version: number, levels: number, kind: Kind): object => {
  const build = (i: number): object => {
    if (i === 0) {
      return leafOf(kind);
    }
    const below = () => build(i - 1);
    // a `$ref` with siblings behaves as the referenced schema inside one more `allOf`
    return shape.name === '$ref with a sibling' ? { allOf: [below(), below()] } : shape.level(below, below);
  };
  return { $schema: DRAFT_URIS[version], allOf: [build(levels)] };
};

// The format decides the result, so valid and invalid runs both reach the counted check.
const counting = (version: Version, valid: boolean, extra: ZSchemaOptions = {}) => {
  const counter = { calls: 0 };
  const validator = ZSchema.create({
    ...extra,
    version,
    safe: true,
    customFormats: {
      count: () => {
        counter.calls++;
        return valid;
      },
    },
  });
  return { counter, validator };
};

const project = (details: Detail[] | undefined, legacy: boolean): unknown[] =>
  (details ?? []).map(({ code, path, schemaPath, params, keyword, inner }) => ({
    code,
    path,
    // schema paths restart at each referenced schema in the legacy drafts
    schemaPath: legacy ? undefined : schemaPath,
    params,
    keyword,
    inner: project(inner, legacy),
  }));

const forEachInput = (run: (shape: Shape, version: number, kind: Kind, inCycle: boolean) => void) => {
  for (const shape of SHAPES) {
    for (let version = shape.from; version < VERSIONS.length; version++) {
      for (const kind of Object.keys(DATA) as Kind[]) {
        for (const inCycle of [false, true]) {
          run(shape, version, kind, inCycle);
        }
      }
    }
  }
};

/** Counts the reads of the properties and items of `value`. */
const countingReads = <T extends object>(value: T) => {
  const counter = { reads: 0 };
  const data = new Proxy(value, {
    get(target, key, receiver) {
      counter.reads++;
      return Reflect.get(target, key, receiver) as unknown;
    },
    getOwnPropertyDescriptor(target, key) {
      counter.reads++;
      return Reflect.getOwnPropertyDescriptor(target, key);
    },
    ownKeys(target) {
      counter.reads++;
      return Reflect.ownKeys(target);
    },
  });
  return { counter, data };
};

const LEVELS = 18;
const SLOW = 60_000;
const MAX_ERRORS = 5;

describe('definitions shared by many paths', () => {
  it('reuses the result of the leaf', { timeout: SLOW }, () => {
    const outside: string[] = [];
    forEachInput((shape, version, kind, inCycle) => {
      const schema = viaReferences(shape, version, LEVELS, kind, inCycle);
      const data = nestData(shape, LEVELS, DATA[kind]);
      for (const valid of [true, false]) {
        const { counter, validator } = counting(VERSIONS[version], valid, { maxErrors: MAX_ERRORS });
        const limit = valid ? 4 * LEVELS : 10 * MAX_ERRORS + 4 * LEVELS;
        for (const run of ['first', 'cached']) {
          counter.calls = 0;
          validator.validate(data, schema);
          if (counter.calls === 0 || counter.calls > limit) {
            outside.push(`${shape.name} ${VERSIONS[version]} ${kind} ${inCycle} ${valid} ${run}: ${counter.calls}`);
          }
        }
      }
    });
    expect(outside).toEqual([]);
  });

  // four levels stay below the path count that turns reuse on, seven are above it
  it.each([4, 7])(
    'gives the answers of the schema written out without references, %i levels',
    { timeout: SLOW },
    (levels) => {
      forEachInput((shape, version, kind, inCycle) => {
        const schema = viaReferences(shape, version, levels, kind, inCycle);
        const inlined = writtenOut(shape, version, levels, kind);
        const data = nestData(shape, levels, DATA[kind]);
        for (const valid of [true, false]) {
          const expected = counting(VERSIONS[version], valid).validator.validate(data, inlined);
          const { validator } = counting(VERSIONS[version], valid);
          for (const run of ['first', 'cached']) {
            const actual = validator.validate(data, schema);
            const label = `${shape.name} ${VERSIONS[version]} ${kind} ${inCycle} ${valid} ${run}`;
            const legacy = version < 2;
            expect({ label, valid: actual.valid, details: project(actual.err?.details, legacy) }).toEqual({
              label,
              valid: expected.valid,
              details: project(expected.err?.details, legacy),
            });
          }
        }
      });
    }
  );
});

describe('runs that breakOnFirstError has stopped', () => {
  // `first` fails before `second` is checked
  const schemaOf = (level: Shape['level'], levels: number, byReference: boolean): object => {
    const build = (i: number): object => {
      if (i === 0) {
        return { format: 'count' };
      }
      const below = () => (byReference ? { $ref: `#/$defs/L${i - 1}` } : build(i - 1));
      return level(below, below);
    };
    const $defs: Record<string, unknown> = {};
    if (byReference) {
      for (let i = 0; i <= levels; i++) {
        $defs[`L${i}`] = build(i);
      }
    }
    return {
      properties: { first: { type: 'string' }, second: byReference ? { $ref: `#/$defs/L${levels}` } : build(levels) },
      $defs,
    };
  };
  const data = { first: 1, second: { a: 1, b: 1 } };

  it.each<[string, Shape['level']]>([
    ['dependentSchemas', (p, q) => ({ dependentSchemas: { a: p(), b: q() } })],
    ['allOf', (p, q) => ({ allOf: [p(), q()] })],
  ])('reuse results with %s', (_name, level) => {
    const { counter, validator } = counting('draft2020-12', true, { breakOnFirstError: true });
    expect(validator.validate(data, schemaOf(level, LEVELS, true)).valid).toBe(false);
    expect(counter.calls).toBeGreaterThan(0);
    expect(counter.calls).toBeLessThan(4 * LEVELS);

    const details = [true, false].map((byReference) => {
      const run = counting('draft2020-12', false, { breakOnFirstError: true }).validator;
      return project(run.validate(data, schemaOf(level, 7, byReference)).err?.details, true);
    });
    expect(details[0]).toEqual(details[1]);
  });

  // The first branch fails at `first`, so its run of `shared` is stopped and checks only `minProperties`, which holds.
  // The full run in the second branch fails.
  it('keep their results apart from those of full runs', () => {
    const shared = { $ref: '#/$defs/shared' };
    const branch = (first: object) => ({ properties: { first, second: shared } });
    const schema = {
      anyOf: [branch({ type: 'string' }), branch({})],
      $defs: { shared: { minProperties: 0, required: ['z'], properties: { back: shared, again: shared } } },
    };
    expect(ZSchema.create({ safe: true, breakOnFirstError: true }).validate(data, schema).valid).toBe(false);
  });
});

describe('references that move to an outer anchor', () => {
  it.each([
    ['$recursiveRef', 'draft2019-09', { $recursiveAnchor: true }, { $recursiveRef: '#' }],
    ['$dynamicRef', 'draft2020-12', { $dynamicAnchor: 'node' }, { $dynamicRef: '#node' }],
  ] as const)('reuse results with %s', (_name, version, anchor, reference) => {
    const schema = {
      $id: 'https://example.com/outer',
      ...anchor,
      allOf: [{ $ref: 'inner' }, { $ref: 'inner' }],
      $defs: { inner: { $id: 'inner', ...anchor, format: 'count', properties: { a: reference } } },
    };
    let data: object = {};
    for (let i = 0; i < LEVELS; i++) {
      data = { a: data };
    }
    for (const valid of [true, false]) {
      const { counter, validator } = counting(version, valid, { maxErrors: MAX_ERRORS });
      expect(validator.validate(data, schema).valid).toBe(valid);
      expect(counter.calls).toBeGreaterThanOrEqual(LEVELS);
      expect(counter.calls).toBeLessThan(10 * MAX_ERRORS + 4 * LEVELS);
    }
  });
});

// Data with an unevaluated property or item is invalid. The rows use no custom format, so cached runs take the compiled
// validator too.
const EVALUATED = [
  { keyword: 'unevaluatedProperties', valid: { a: 1 }, invalid: { a: 1, b: 2 } },
  { keyword: 'unevaluatedItems', valid: [1], invalid: [1, 2] },
];
const EVALUATED_VERSIONS = [2, 3];
const EVALUATED_ROWS = EVALUATED.flatMap((row) =>
  EVALUATED_VERSIONS.flatMap((version) => [true, false].map((everyLevel) => ({ ...row, version, everyLevel })))
);
type EvaluatedRow = (typeof EVALUATED_ROWS)[number];

const evaluatingLeaf = ({ keyword, version }: EvaluatedRow): object => {
  if (keyword === 'unevaluatedProperties') {
    return { properties: { a: {} } };
  }
  return version === 2 ? { items: [{}] } : { prefixItems: [{}] };
};

const evaluatedSchema = (row: EvaluatedRow, levels: number, byReference: boolean): object => {
  const own = row.everyLevel ? { [row.keyword]: false } : {};
  const build = (i: number): object => {
    if (i === 0) {
      return evaluatingLeaf(row);
    }
    const below = () => (byReference ? { $ref: `#/$defs/L${i - 1}` } : build(i - 1));
    return { allOf: [below(), below()], ...own };
  };
  const table: Record<string, unknown> = {};
  if (byReference) {
    for (let i = 0; i <= levels; i++) {
      table[`L${i}`] = build(i);
    }
  }
  return {
    $schema: DRAFT_URIS[row.version],
    allOf: [byReference ? { $ref: `#/$defs/L${levels}` } : build(levels)],
    [row.keyword]: false,
    $defs: table,
  };
};

describe('evaluated keys of definitions shared by many paths', () => {
  it('visits a shared definition once per collection', () => {
    const levels = 16;
    const outside: string[] = [];
    for (const row of EVALUATED_ROWS) {
      const schema = evaluatedSchema(row, levels, true);
      for (const valid of [true, false]) {
        const { data, counter } = countingReads(valid ? row.valid : row.invalid);
        const validator = ZSchema.create({ version: VERSIONS[row.version], safe: true, maxErrors: MAX_ERRORS });
        for (const run of ['first', 'cached']) {
          counter.reads = 0;
          const result = validator.validate(data, schema);
          if (result.valid !== valid || counter.reads > 10 * levels * levels) {
            outside.push(`${row.keyword} ${VERSIONS[row.version]} ${row.everyLevel} ${valid} ${run}: ${counter.reads}`);
          }
        }
      }
    }
    expect(outside).toEqual([]);
  });

  it.each([4, 8])('gives the answers of the schema written out without references, %i levels', (levels) => {
    for (const row of EVALUATED_ROWS) {
      const schema = evaluatedSchema(row, levels, true);
      const inlined = evaluatedSchema(row, levels, false);
      for (const data of [row.valid, row.invalid]) {
        const options = { version: VERSIONS[row.version], safe: true as const };
        const expected = ZSchema.create(options).validate(data, inlined);
        const validator = ZSchema.create(options);
        for (const run of ['first', 'cached']) {
          const actual = validator.validate(data, schema);
          const label = `${row.keyword} ${VERSIONS[row.version]} ${row.everyLevel} ${run}`;
          expect({ label, valid: actual.valid, details: project(actual.err?.details, false) }).toEqual({
            label,
            valid: expected.valid,
            details: project(expected.err?.details, false),
          });
        }
      }
    }
  });

  // `hop` reaches the definition through four more references than `target`, past the limit
  it.each([
    ['a path that reaches a definition deeper than an earlier one', ['target', 'hop'], ['depth']],
    ['a path that reaches a definition shallower than a cut off one', ['hop', 'target'], ['depth']],
    ['two paths that are both cut off', ['hop', 'hop'], ['depth', 'depth', 'unevaluated']],
  ])('keeps the depth limit errors of %s', (_name, paths, expected) => {
    const target = { $ref: '#/$defs/shared' };
    const refs: Record<string, object> = { target, hop: { $ref: '#/$defs/n0' } };
    const schema = {
      allOf: paths.map((path) => refs[path]),
      unevaluatedProperties: false,
      $defs: {
        // the two `back` references, which no data has, make this a definition whose results are reused
        shared: { allOf: [{ $ref: '#/$defs/leaf' }], properties: { back: target, again: target } },
        leaf: { properties: { a: {} } },
        n0: { $ref: '#/$defs/n1' },
        n1: { $ref: '#/$defs/n2' },
        n2: { $ref: '#/$defs/n3' },
        n3: target,
      },
    };
    const codes: Record<string, string> = {
      depth: 'COLLECT_EVALUATED_DEPTH_EXCEEDED',
      unevaluated: 'OBJECT_UNEVALUATED_PROPERTIES',
    };
    const validator = ZSchema.create({ safe: true, maxRecursionDepth: 6 });
    for (let run = 0; run < 2; run++) {
      const details = validator.validate({ a: 1 }, schema).err?.details;
      expect(details?.map(({ code }) => code)).toEqual(expected.map((name) => codes[name]));
    }
  });

  // The failed `anyOf` members use up the detail budget before the depth errors are reported.
  it.each([2, 6, 10, 50])(
    'keeps the depth limit errors when the detail budget is used up, maxErrors %i',
    (maxErrors) => {
      const failing = Array.from({ length: 600 }, () => ({ type: 'string' }));
      const target = { $ref: '#/$defs/shared' };
      // `shared` sits at the limit, so its four members are past it
      const chain: Record<string, object> = { n5: target };
      for (let i = 0; i < 5; i++) {
        chain[`n${i}`] = { $ref: `#/$defs/n${i + 1}` };
      }
      const outcome = (reused: boolean) => {
        const back = reused ? { properties: { back: target, again: target } } : {};
        const schema = {
          allOf: [{ anyOf: [...failing, true] }, { $ref: '#/$defs/n0' }, { $ref: '#/$defs/n0' }],
          unevaluatedProperties: false,
          $defs: {
            ...chain,
            shared: { allOf: [{ title: '1' }, { title: '2' }, { title: '3' }, { title: '4' }], ...back },
          },
        };
        const { err } = ZSchema.create({ safe: true, maxRecursionDepth: 8, maxErrors }).validate(
          { a: 1 },
          schema as object
        );
        return { codes: err?.details?.map(({ code }) => code), truncated: err?.truncated };
      };
      expect(outcome(true)).toEqual(outcome(false));
      expect(outcome(true).codes).toContain('COLLECT_EVALUATED_DEPTH_EXCEEDED');
    }
  );

  it.each([
    ['reported', undefined, 'COLLECT_EVALUATED_DEPTH_EXCEEDED'],
    ['excluded', { excludeErrors: ['COLLECT_EVALUATED_DEPTH_EXCEEDED' as const] }, 'OBJECT_UNEVALUATED_PROPERTIES'],
  ])('visits a definition past the depth limit once per depth, errors %s', (_name, filter, code) => {
    const levels = 20;
    const table: Record<string, unknown> = { L0: { properties: { a: {} } } };
    for (let i = 1; i <= levels; i++) {
      const below = { $ref: `#/$defs/L${i - 1}` };
      table[`L${i}`] = { properties: { a: {} }, allOf: [below, { ...below }] };
    }
    const schema = { allOf: [{ $ref: `#/$defs/L${levels}` }], unevaluatedProperties: false, $defs: table };
    const { data, counter } = countingReads({ a: 1, b: 2 });
    const validator = ZSchema.create({ safe: true, maxRecursionDepth: 2 * levels - 4, maxErrors: MAX_ERRORS });
    const result = validator.validate(data, schema, filter);
    expect(result.err?.details?.[0]?.code).toBe(code);
    expect(counter.reads).toBeLessThan(10 * levels * levels);
  });

  it('collects inside `contains` independently of the collection that runs it', () => {
    const levels = 8;
    const row = EVALUATED_ROWS.find((r) => r.keyword === 'unevaluatedItems' && r.version === 3 && !r.everyLevel)!;
    const withContains = (byReference: boolean): object => {
      const schema = evaluatedSchema(row, levels, byReference) as { allOf: object[] };
      const inner = evaluatedSchema(row, levels, byReference) as { allOf: object[] };
      const contains = { allOf: inner.allOf, unevaluatedItems: false };
      return { ...schema, allOf: schema.allOf.concat({ contains }) };
    };
    const validator = ZSchema.create({ safe: true });
    for (const data of [
      [[1], [1]],
      [[1], [1, 2]],
    ]) {
      const expected = validator.validate(data, withContains(false));
      const actual = validator.validate(data, withContains(true));
      expect(actual.valid).toBe(data[1].length === 1);
      expect(project(actual.err?.details, false)).toEqual(project(expected.err?.details, false));
    }
  });
});

// `gen` accepts anything by its own anchor; `str` and `num` move its reference to theirs.
const anchored = (
  allOf: object[],
  extra: Record<string, unknown> = {},
  constraint = (type: string): object => ({ type })
): object => {
  const override = (name: string, type: string) => ({
    $id: `http://e/${name}`,
    $ref: 'http://e/gen',
    $defs: {
      x: { $dynamicAnchor: 'x', ...constraint(type) },
      w1: { $ref: 'http://e/gen' },
      w2: { $ref: 'http://e/gen' },
    },
  });
  const $defs: Record<string, unknown> = {
    gen: {
      $id: 'http://e/gen',
      $dynamicRef: '#x',
      format: 'count',
      $defs: { x: { $dynamicAnchor: 'x' } },
    },
    str: override('str', 'string'),
    num: override('num', 'number'),
    p0: {},
    ...extra,
  };
  // enough paths meet in this chain for the schema to get its reuse marks
  for (let i = 1; i <= 8; i++) {
    $defs[`p${i}`] = {
      allOf: [{ $ref: `#/$defs/p${i - 1}` }, { $ref: `#/$defs/p${i - 1}` }],
    };
  }
  return {
    $id: 'http://e/root',
    allOf: [...allOf, { $ref: '#/$defs/p8' }],
    $defs,
  };
};

const at = (ref: string) => ({ $ref: `http://e/${ref}` });

// A resource that moves the references of `target` to its own anchor `x`.
const moving = (name: string, target: string, x: object) => ({
  $id: `http://e/${name}`,
  $ref: `http://e/${target}`,
  $defs: { x: { $dynamicAnchor: 'x', ...x } },
});

// A resource whose anchor `x` is in scope for `direct` and `w`.
const scoped = (name: string, type: string) => ({
  $id: `http://e/${name}`,
  $defs: {
    x: { $dynamicAnchor: 'x', type },
    direct: at('gen'),
    w: at('root#/$defs/outer'),
  },
});

const recursing = (name: string, maxProperties: number) => ({
  $id: `http://e/${name}`,
  $recursiveAnchor: true,
  maxProperties,
  $ref: 'http://e/gen',
});

describe('definitions reached under different dynamic scopes', () => {
  it('runs a definition once for each target its reference moves to', () => {
    const paths = ['str#/$defs/w1', 'num#/$defs/w1', 'str#/$defs/w2', 'num#/$defs/w2'].map(at);
    // both targets accept the value: an invalid result is validated again to build its details
    const schema = anchored(paths, {}, () => ({}));
    const { counter, validator } = counting('draft2020-12', true);
    expect(validator.validate(1, schema).valid).toBe(true);
    counter.calls = 0;
    validator.validate(1, schema);
    expect(counter.calls).toBe(2);
  });

  it('keeps the number of runs small when every level adds a scope', () => {
    const levels = 16;
    const $defs: Record<string, unknown> = {
      leaf: {
        $id: 'http://e/leaf',
        $dynamicRef: '#x',
        format: 'count',
        $defs: { x: { $dynamicAnchor: 'x', type: 'string' } },
      },
      a0: at('leaf'),
    };
    for (let i = 1; i <= levels; i++) {
      $defs[`b${i}`] = {
        $id: `http://e/r${i}`,
        $ref: `http://e/root#/$defs/a${i - 1}`,
      };
      $defs[`a${i}`] = { allOf: [at(`root#/$defs/a${i - 1}`), at(`r${i}`)] };
    }
    const { counter, validator } = counting('draft2020-12', true);
    const schema = { $id: 'http://e/root', $ref: `#/$defs/a${levels}`, $defs };
    expect(validator.validate('x', schema).valid).toBe(true);
    expect(counter.calls).toBeGreaterThan(0);
    expect(counter.calls).toBeLessThan(4 * levels);
  });

  it('does not reuse a result under a scope that has an anchor the earlier run only found inside itself', () => {
    const inner = 'root#/$defs/inner';
    const schema = anchored([at(inner), at('str#/$defs/w')], {
      inner: at('gen'),
      str: {
        $id: 'http://e/str',
        $defs: { x: { $dynamicAnchor: 'x', type: 'string' }, w: at(inner) },
      },
    });
    expect(counting('draft2020-12', true).validator.validate(1, schema).valid).toBe(false);
  });

  it('does not reuse a result that holds a reused result whose reference moves elsewhere', () => {
    const schema = anchored([at('str#/$defs/direct'), at('str#/$defs/w'), at('num#/$defs/w')], {
      outer: { allOf: [at('gen')] },
      str: scoped('str', 'string'),
      num: scoped('num', 'number'),
    });
    expect(counting('draft2020-12', true).validator.validate('v', schema).valid).toBe(false);
  });

  // As the first node of an `anyOf` branch, `shared` is a dynamic scope itself, so the anchor inside it counts.
  it('keeps the result of a definition that starts a branch apart from its other results', () => {
    const $schema = DRAFT_URIS[3];
    const shared = {
      $schema,
      allOf: [{ $ref: 'http://e/gen' }],
      $defs: {
        own: { $id: 'http://e/own', $dynamicAnchor: 'x', type: 'string' },
      },
    };
    const schema = { $schema, ...anchored([shared, { anyOf: [shared] }]) };
    expect(counting('draft2020-12', true).validator.validate(1, schema).valid).toBe(false);
  });

  it('keeps the results of a $recursiveRef apart by the outer anchor', () => {
    const schema = {
      $id: 'http://e/root',
      allOf: [at('num'), at('str'), { $ref: '#/$defs/p8' }],
      $defs: {
        gen: {
          $id: 'http://e/gen',
          $recursiveAnchor: true,
          properties: { next: { $recursiveRef: '#' } },
        },
        num: recursing('num', 2),
        str: recursing('str', 1),
        p0: {},
        ...Object.fromEntries(
          Array.from({ length: 8 }, (_, i) => [
            `p${i + 1}`,
            { allOf: [{ $ref: `#/$defs/p${i}` }, { $ref: `#/$defs/p${i}` }] },
          ])
        ),
      },
    };
    const { validator } = counting('draft2019-09', true);
    expect(validator.validate({ next: { a: 1, b: 2 } }, schema).valid).toBe(false);
  });

  it('collects the evaluated properties of the target that the current scope gives', () => {
    const schema = anchored([at('str'), at('num')], {
      closed: {
        $id: 'http://e/closed',
        $dynamicRef: '#x',
        unevaluatedProperties: false,
        $defs: { x: { $dynamicAnchor: 'x' } },
      },
      str: moving('str', 'closed', { properties: { a: {} } }),
      num: moving('num', 'closed', { properties: { b: {} } }),
    });
    const { validator } = counting('draft2020-12', true);
    expect(validator.validate({ a: 1 }, schema).err?.details?.map(({ code }) => code)).toEqual([
      'OBJECT_UNEVALUATED_PROPERTIES',
    ]);
  });
});
