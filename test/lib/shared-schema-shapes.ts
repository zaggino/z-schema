import type { JsonSchema } from '../../src/json-schema-versions.ts';
import type { ZSchemaOptions } from '../../src/z-schema-options.ts';

export type Version = NonNullable<ZSchemaOptions['version']>;
export type Kind = 'string' | 'array' | 'object';

export interface Shape {
  name: string;
  // the first draft in VERSIONS order that has the keywords of the shape
  from: number;
  // whether the shape moves one level down in the data at each schema level
  descends?: 'properties' | 'items';
  level: (p: () => object, q: () => object) => object;
  // used at the lowest level instead of `level`
  lowest?: Shape['level'];
}

export const VERSIONS: Version[] = ['draft-04', 'draft-07', 'draft2019-09', 'draft2020-12'];
export const DRAFT_URIS = [
  'http://json-schema.org/draft-04/schema#',
  'http://json-schema.org/draft-07/schema#',
  'https://json-schema.org/draft/2019-09/schema',
  'https://json-schema.org/draft/2020-12/schema',
];

export const SHAPES: Shape[] = [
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

/** `levels` definitions over `leaf`, each listing the previous one twice, so that many paths meet at each. */
export const manyPaths = (leaf: JsonSchema, levels: number) => {
  const $defs: Record<string, JsonSchema> = { L0: leaf };
  for (let i = 1; i <= levels; i++) {
    const below = { $ref: `#/$defs/L${i - 1}` };
    $defs[`L${i}`] = { allOf: [below, below] };
  }
  return { $defs, top: { $ref: `#/$defs/L${levels}` } };
};

export const leafOf = (kind: Kind): Record<string, unknown> => ({
  type: kind,
  format: 'count',
});

export const DATA: Record<Kind, unknown> = { string: 'x', array: [], object: { k: 1 } };

export const nestData = (shape: Shape, levels: number, leaf: unknown): unknown => {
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

const levelOf = (shape: Shape, i: number) => (i === 1 && shape.lowest !== undefined ? shape.lowest : shape.level);

export interface Variant {
  leaf?: Record<string, unknown>;
  // the second reference of each level goes through a resource of its own, so the paths differ in dynamic scope
  scoped?: boolean;
  root?: (top: object) => object;
}

export const inAllOf = (top: object): object => ({ allOf: [top] });

export const viaReferences = (
  shape: Shape,
  version: number,
  levels: number,
  kind: Kind,
  inCycle: boolean,
  { leaf = leafOf(kind), scoped = false, root = inAllOf }: Variant = {}
): object => {
  const defs = version < 2 ? 'definitions' : '$defs';
  const base = scoped ? 'http://e/root' : '';
  const ref = (i: number) => () => ({ $ref: `${base}#/${defs}/L${i}` });
  const top = ref(levels)();
  const table: Record<string, unknown> = {
    // the `back` property, which no data has, closes a reference cycle without changing any result
    L0: inCycle ? { ...leaf, properties: { ...(leaf.properties as object), back: top } } : leaf,
  };
  for (let i = 1; i <= levels; i++) {
    if (scoped) {
      table[`R${i}`] = { $id: `http://e/r${i}`, ...ref(i - 1)() };
    }
    table[`L${i}`] = levelOf(shape, i)(ref(i - 1), scoped ? () => ({ $ref: `http://e/r${i}` }) : ref(i - 1));
  }
  const id = scoped ? { $id: base } : {};
  // parsed from JSON so that no schema object is shared between branches
  // oxlint-disable-next-line unicorn/prefer-structured-clone -- structuredClone keeps shared objects shared
  return JSON.parse(JSON.stringify({ $schema: DRAFT_URIS[version], ...id, ...root(top), [defs]: table })) as object;
};

export const writtenOut = (
  shape: Shape,
  version: number,
  levels: number,
  kind: Kind,
  { leaf = leafOf(kind), root = inAllOf }: Variant = {}
): object => {
  const build = (i: number): object => {
    if (i === 0) {
      return leaf;
    }
    const below = () => build(i - 1);
    // a `$ref` with siblings behaves as the referenced schema inside one more `allOf`
    return shape.name === '$ref with a sibling' ? { allOf: [below(), below()] } : levelOf(shape, i)(below, below);
  };
  return { $schema: DRAFT_URIS[version], ...root(build(levels)) };
};
