import type { JsonSchemaInternal } from '../../src/json-schema-versions.ts';
import type { ZSchemaOptions } from '../../src/z-schema-options.ts';

import { markRepeatedRecursiveNodes } from '../../src/schema-graph.ts';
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

const marked = (node: unknown): boolean => (node as JsonSchemaInternal).__$repeated === true;

describe('markRepeatedRecursiveNodes', () => {
  it('marks only the recursive subschema that two branches reach', () => {
    const { Filter, Group, Negation, Term } = members((n) => `#/$defs/${n}`);
    const schema = { $ref: '#/$defs/Filter', $defs: { Filter, Group, Negation, Term } };
    const root = compiled(schema);
    markRepeatedRecursiveNodes(root);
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
    markRepeatedRecursiveNodes(root);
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
    markRepeatedRecursiveNodes(root);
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
    markRepeatedRecursiveNodes(root);
    expect(marked((root.$defs as Record<string, unknown>).Node)).toBe(false);
    expect(marked(root)).toBe(false);
  });

  it('marks nothing for a shared definition that is not recursive', () => {
    const root = compiled({
      type: 'object',
      properties: { billing: { $ref: '#/$defs/address' }, shipping: { $ref: '#/$defs/address' } },
      $defs: { address: { type: 'object', properties: { street: { type: 'string' } } } },
    });
    markRepeatedRecursiveNodes(root);
    expect(marked((root.$defs as Record<string, unknown>).address)).toBe(false);
    expect(marked(root)).toBe(false);
  });
});
