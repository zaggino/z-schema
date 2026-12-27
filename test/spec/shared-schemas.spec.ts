import type { ZSchemaOptions } from '../../src/z-schema-options.ts';

import { ZSchema } from '../../src/z-schema.ts';

// Left out: async formats, customValidator, differing dynamic scopes and maxErrors Infinity.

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
const MAX_ERRORS = 5;

describe('definitions shared by many paths', () => {
  it('checks the leaf a number of times linear in the schema levels', () => {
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

  it.each([4, 8])('gives the answers of the schema written out without references, %i levels', (levels) => {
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
  });
});
