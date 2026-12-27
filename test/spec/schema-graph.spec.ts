import type { JsonSchemaInternal } from '../../src/json-schema-versions.ts';
import type { ZSchemaOptions } from '../../src/z-schema-options.ts';

import { markRepeatedNodes } from '../../src/schema-graph.ts';
import { ZSchema } from '../../src/z-schema.ts';

const compiled = (schema: object, options: ZSchemaOptions = {}): JsonSchemaInternal => {
  const v = ZSchema.create(options);
  v.validateSafe({}, schema);
  return v.compiledSchemaCache.getEntry(v.compiledSchemaCache.keyOf(schema)!, v.options)!.schema;
};

const members = (ref: (name: string) => string) => ({
  Filter: { anyOf: [{ $ref: ref('Group') }, { $ref: ref('Negation') }, { $ref: ref('Term') }] },
  Group: {
    type: 'object',
    required: ['op', 'filters'],
    properties: { op: { enum: ['and', 'or'] }, filters: { type: 'array', items: { $ref: ref('Filter') } } },
  },
  Negation: {
    type: 'object',
    required: ['negate', 'filters'],
    properties: { negate: { type: 'boolean' }, filters: { type: 'array', items: { $ref: ref('Filter') } } },
  },
  Term: { type: 'object', required: ['field', 'value'], properties: { field: { type: 'string' } } },
});

const marked = (node: unknown): boolean => (node as JsonSchemaInternal).__$repeated !== undefined;
const markedForAll = (node: unknown): boolean => (node as JsonSchemaInternal).__$repeated === 'all';

// L0 is the leaf, and each level above it reaches the one below through two references.
const doubling = (levels: number): Record<string, unknown> => {
  const $defs: Record<string, unknown> = { L0: { type: 'string' } };
  for (let i = 1; i <= levels; i++) {
    $defs[`L${i}`] = { allOf: [{ $ref: `#/$defs/L${i - 1}` }, { $ref: `#/$defs/L${i - 1}` }] };
  }
  return $defs;
};

const aliasItems = () => ({ items: { $ref: '#/definitions/Alias' } });

const resource = (name: string) => ({
  $id: name,
  properties: { a: { $dynamicRef: '#node' } },
  $defs: { node: { $dynamicAnchor: 'node' } },
});

describe('markRepeatedNodes', () => {
  it('marks only the recursive subschema that two branches reach', () => {
    const { Filter, Group, Negation, Term } = members((n) => `#/$defs/${n}`);
    const schema = { $ref: '#/$defs/Filter', $defs: { Filter, Group, Negation, Term } };
    const root = compiled(schema);
    markRepeatedNodes(root, false);
    const defs = root.$defs as Record<string, unknown>;
    expect(marked(defs.Filter)).toBe(true);
    expect(marked(defs.Group)).toBe(false);
    expect(marked(defs.Negation)).toBe(false);
    expect(marked(defs.Term)).toBe(false);
    expect(marked(root)).toBe(false);
  });

  it('marks a node that two references inside its cycle reach without a combinator', () => {
    const schema = {
      $ref: '#/$defs/X',
      $defs: {
        X: { properties: { a: { $ref: '#/$defs/Y' }, b: { $ref: '#/$defs/Y' } } },
        Y: { properties: { x: { $ref: '#/$defs/X' } } },
      },
    };
    const root = compiled(schema);
    markRepeatedNodes(root, false);
    const defs = root.$defs as Record<string, unknown>;
    expect(marked(defs.Y)).toBe(true);
    expect(marked(defs.X)).toBe(false);
  });

  it('marks the same shape under draft-04 definitions', () => {
    const { Filter, Group, Negation, Term } = members((n) => `#/definitions/${n}`);
    const schema = {
      $schema: 'http://json-schema.org/draft-04/schema#',
      $ref: '#/definitions/Filter',
      definitions: { Filter, Group, Negation, Term },
    };
    const root = compiled(schema, { version: 'draft-04' });
    markRepeatedNodes(root, true);
    const defs = root.definitions as Record<string, unknown>;
    expect(marked(defs.Filter)).toBe(true);
    expect(marked(defs.Group)).toBe(false);
    expect(marked(root)).toBe(false);
  });

  // The next two tests guard against marking nodes where reuse cannot pay off. An extra mark only costs lookups.
  it('marks nothing in a tree with a single path to the recursive node', () => {
    const root = compiled({
      $ref: '#/$defs/Node',
      $defs: {
        Node: { type: 'object', properties: { children: { type: 'array', items: { $ref: '#/$defs/Node' } } } },
      },
    });
    markRepeatedNodes(root, false);
    expect(marked((root.$defs as Record<string, unknown>).Node)).toBe(false);
    expect(marked(root)).toBe(false);
  });

  it('marks nothing for a shared definition that is not recursive', () => {
    const root = compiled({
      type: 'object',
      properties: { billing: { $ref: '#/$defs/address' }, shipping: { $ref: '#/$defs/address' } },
      $defs: { address: { type: 'object', properties: { street: { type: 'string' } } } },
    });
    markRepeatedNodes(root, false);
    expect(marked((root.$defs as Record<string, unknown>).address)).toBe(false);
    expect(marked(root)).toBe(false);
  });

  it('marks definitions that the paths double through', () => {
    const root = compiled({ $ref: '#/$defs/L12', $defs: doubling(12) });
    markRepeatedNodes(root, false);
    const defs = root.$defs as Record<string, unknown>;
    for (let i = 0; i < 12; i++) {
      expect(marked(defs[`L${i}`])).toBe(true);
    }
    expect(marked(defs.L12)).toBe(false);
  });

  it('marks for primitives only where paths meet on one data value', () => {
    const items = { $ref: '#/$defs/Value' };
    const Value = { anyOf: [{ type: 'string' }, { items }, { additionalProperties: { ...items } }] };
    const recursive = compiled({ $ref: '#/$defs/Value', $defs: { Value } });
    markRepeatedNodes(recursive, false);
    const value = (recursive.$defs as Record<string, unknown>).Value;
    expect(marked(value)).toBe(true);
    expect(markedForAll(value)).toBe(false);

    // the doubling levels are reached through `items`, inside a reference cycle
    const levels = doubling(12);
    levels.L0 = { type: ['string', 'array'], items: { $ref: '#/$defs/L12' } };
    const inCycle = compiled({ $ref: '#/$defs/L12', $defs: levels });
    markRepeatedNodes(inCycle, false);
    expect(markedForAll((inCycle.$defs as Record<string, unknown>).L0)).toBe(true);
  });

  it('marks nothing for many references to one definition', () => {
    const allOf = Array.from({ length: 2000 }, () => ({ $ref: '#/$defs/name' }));
    const root = compiled({ allOf, $defs: { name: { type: 'string' } } });
    markRepeatedNodes(root, false);
    expect(marked((root.$defs as Record<string, unknown>).name)).toBe(false);
  });

  it('marks definitions that the paths double through below a recursive node', () => {
    const Node = { properties: { child: { $ref: '#/$defs/Node' }, value: { $ref: '#/$defs/L12' } } };
    const root = compiled({ $ref: '#/$defs/Node', $defs: { Node, ...doubling(12) } });
    markRepeatedNodes(root, false);
    const defs = root.$defs as Record<string, unknown>;
    expect(marked(defs.L0)).toBe(true);
    expect(marked(defs.L11)).toBe(true);
  });

  it('finds the reference cycle of a long chain', () => {
    const chain: JsonSchemaInternal[] = [{ type: 'string' }];
    for (let i = 1; i < 5000; i++) {
      chain.push({ $ref: '#', __$refResolved: chain[i - 1] });
    }
    const last = chain.at(-1)!;
    chain[0].properties = { a: last, b: last };
    markRepeatedNodes(last, false);
    expect(chain.filter(marked)).toEqual([last]);
  });

  it('walks a long chain of resolved references and marks nothing', () => {
    const chain: JsonSchemaInternal[] = [{ type: 'string' }];
    for (let i = 1; i < 5000; i++) {
      chain.push({ $ref: '#', __$refResolved: chain[i - 1] });
    }
    markRepeatedNodes(chain.at(-1)!, false);
    expect(chain.filter(marked)).toEqual([]);
  });

  it('marks the target behind an alias of a marked definition', () => {
    const root = compiled(
      {
        $schema: 'http://json-schema.org/draft-07/schema#',
        $ref: '#/definitions/Top',
        definitions: {
          Top: { allOf: [aliasItems(), aliasItems()] },
          Alias: { $ref: '#/definitions/Filter' },
          Filter: { anyOf: [{ $ref: '#/definitions/Top' }, { type: 'string' }] },
        },
      },
      { version: 'draft-07' }
    );
    markRepeatedNodes(root, true);
    const defs = root.definitions as Record<string, unknown>;
    expect(marked(defs.Filter)).toBe(true);
  });

  it('marks for primitives behind the aliases of a legacy draft', () => {
    const definitions: Record<string, unknown> = { L0: { type: 'string' } };
    for (let i = 1; i <= 12; i++) {
      definitions[`A${i}`] = { $ref: `#/definitions/L${i - 1}` };
      definitions[`L${i}`] = { allOf: [{ $ref: `#/definitions/A${i}` }, { $ref: `#/definitions/A${i}` }] };
    }
    const schema = { $schema: 'http://json-schema.org/draft-07/schema#', $ref: '#/definitions/L12', definitions };
    const root = compiled(schema, { version: 'draft-07' });
    markRepeatedNodes(root, true);
    expect(markedForAll((root.definitions as Record<string, unknown>).L0)).toBe(true);
  });

  // validation applies the keywords beside a `$ref` that resolves to its own node
  it('marks below a legacy node that references itself', () => {
    const definitions = JSON.parse(JSON.stringify(doubling(12)).replaceAll('$defs', 'definitions')) as object;
    const root = compiled(
      {
        $schema: 'http://json-schema.org/draft-07/schema#',
        $ref: '#',
        allOf: [{ $ref: '#/definitions/L12' }],
        definitions,
      },
      { version: 'draft-07' }
    );
    markRepeatedNodes(root, true);
    expect(markedForAll((root.definitions as Record<string, unknown>).L0)).toBe(true);
  });

  // The two references resolve to the anchors of `one` and `two`, and move to the one in the unreferenced `outer`.
  it('marks an anchor where dynamic references meet at run time', () => {
    const root = compiled({
      $id: 'https://example.com/root',
      allOf: [{ $ref: 'one' }, { $ref: 'two' }],
      $defs: {
        outer: { $dynamicAnchor: 'node', allOf: [{ $ref: 'one' }, { $ref: 'two' }] },
        one: resource('one'),
        two: resource('two'),
      },
    });
    markRepeatedNodes(root, false);
    expect(marked((root.$defs as Record<string, unknown>).outer)).toBe(true);
  });
});
