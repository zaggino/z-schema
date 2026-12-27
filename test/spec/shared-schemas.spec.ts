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

const LEVELS = 18;
const SLOW = 60_000;
const MAX_ERRORS = 5;

describe('definitions shared by many paths', () => {
  it('checks the leaf a number of times linear in the schema levels', { timeout: SLOW }, () => {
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
  for (let i = 0; i <= (byReference ? levels : -1); i++) {
    table[`L${i}`] = build(i);
  }
  return {
    $schema: DRAFT_URIS[row.version],
    allOf: [byReference ? { $ref: `#/$defs/L${levels}` } : build(levels)],
    [row.keyword]: false,
    $defs: table,
  };
};

describe('evaluated keys of definitions shared by many paths', () => {
  it('reads the data a number of times polynomial in the schema levels', () => {
    const levels = 16;
    const outside: string[] = [];
    for (const row of EVALUATED_ROWS) {
      const schema = evaluatedSchema(row, levels, true);
      for (const valid of [true, false]) {
        let reads = 0;
        const data = new Proxy(valid ? row.valid : row.invalid, {
          get(target, key, receiver) {
            reads++;
            return Reflect.get(target, key, receiver) as unknown;
          },
          getOwnPropertyDescriptor(target, key) {
            reads++;
            return Reflect.getOwnPropertyDescriptor(target, key);
          },
          ownKeys(target) {
            reads++;
            return Reflect.ownKeys(target);
          },
        });
        const validator = ZSchema.create({ version: VERSIONS[row.version], safe: true, maxErrors: MAX_ERRORS });
        for (const run of ['first', 'cached']) {
          reads = 0;
          const result = validator.validate(data, schema);
          if (result.valid !== valid || reads > 10 * levels * levels) {
            outside.push(`${row.keyword} ${VERSIONS[row.version]} ${row.everyLevel} ${valid} ${run}: ${reads}`);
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

  it('stops collecting past the depth limit once the error details are used up', () => {
    const levels = 40;
    const table: Record<string, unknown> = { L0: { properties: { a: {} } } };
    for (let i = 1; i <= levels; i++) {
      const below = { $ref: `#/$defs/L${i - 1}` };
      table[`L${i}`] = { properties: { a: {} }, allOf: [below, { ...below }] };
    }
    const schema = { allOf: [{ $ref: `#/$defs/L${levels}` }], unevaluatedProperties: false, $defs: table };
    const readsAt = (maxRecursionDepth: number) => {
      let reads = 0;
      const data = new Proxy(
        { a: 1 },
        {
          getOwnPropertyDescriptor(target, key) {
            reads++;
            return Reflect.getOwnPropertyDescriptor(target, key);
          },
        }
      );
      const result = ZSchema.create({ safe: true, maxRecursionDepth, maxErrors: MAX_ERRORS }).validate(data, schema);
      expect(result.err?.details?.[0]?.code).toBe('COLLECT_EVALUATED_DEPTH_EXCEEDED');
      expect(result.err?.truncated).toBe(true);
      return reads;
    };

    // the reads grow with the depth, not with the number of paths
    expect(readsAt(32)).toBeLessThan(2 * readsAt(24));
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
