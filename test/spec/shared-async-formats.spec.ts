import type { JsonSchema } from '../../src/json-schema-versions.ts';
import type { ZSchemaOptions } from '../../src/z-schema-options.ts';

import { describe, expect, it } from 'vitest';

import { ZSchema } from '../../src/z-schema.ts';

/** `levels` definitions, each listing the previous one twice, so that many paths meet at each. */
function manyPaths(leaf: JsonSchema, levels = 8) {
  const $defs: Record<string, JsonSchema> = { d0: leaf };
  for (let i = 1; i <= levels; i++) {
    $defs[`d${i}`] = { allOf: [{ $ref: `#/$defs/d${i - 1}` }, { $ref: `#/$defs/d${i - 1}` }] };
  }
  return { $defs, top: { $ref: `#/$defs/d${levels}` } };
}

const { $defs, top } = manyPaths({ format: 'later' });

function setup(options: ZSchemaOptions = {}, later: (value: unknown) => unknown = (value) => Promise.resolve(!value)) {
  const calls: unknown[] = [];
  const validator = ZSchema.create({ async: true, safe: true, ...options });
  validator.registerFormat('later', (value: unknown) => {
    calls.push(value);
    return later(value) as Promise<boolean>;
  });
  return { calls, validator };
}

const codes = (result: { err?: { details?: Array<{ code: string }> } }) =>
  result.err?.details?.map(({ code }) => code) ?? [];

describe('async formats in shared definitions', () => {
  it('calls a promise format once for a value that many paths reach', async () => {
    const { calls, validator } = setup({}, () => Promise.resolve(true));
    const many = manyPaths({ format: 'later' }, 16);

    const { valid: passed } = await validator.validate('x', { $defs: many.$defs, ...many.top });
    expect(passed).toBe(true);
    expect(calls).toEqual(['x']);
  });

  it('calls a callback format once for a value that many paths reach', async () => {
    let calls = 0;
    const validator = ZSchema.create({ async: true, safe: true });
    validator.registerFormat('later', ((_value: unknown, done: (valid: boolean) => void) => {
      calls++;
      done(false);
    }) as never);
    const many = manyPaths({ format: 'later' }, 16);

    const result = await validator.validate('x', { $defs: many.$defs, ...many.top });
    expect(codes(result)[0]).toBe('INVALID_FORMAT');
    expect(calls).toBe(1);
  });

  it('calls a format of a recursive filter once for each distinct value', async () => {
    const { calls, validator } = setup({}, () => Promise.resolve(true));
    const schema = {
      $defs: {
        filter: {
          format: 'later',
          anyOf: [
            { properties: { and: { $ref: '#/$defs/filter' } } },
            { properties: { and: { $ref: '#/$defs/filter' } } },
          ],
        },
      },
      $ref: '#/$defs/filter',
    };
    let data: object = {};
    for (let i = 0; i < 12; i++) {
      data = { and: data };
    }

    const { valid: passed } = await validator.validate(data, schema);
    expect(passed).toBe(true);
    expect(calls).toHaveLength(13);
  });

  it.each([
    ['not', { not: top }, 'x', true],
    ['not', { not: top }, '', false],
    ['oneOf', { oneOf: [top, { type: 'string' }] }, 'x', true],
    ['oneOf', { oneOf: [top, { type: 'string' }] }, '', false],
    ['if with an async condition', { if: top, else: { if: top, else: { format: 'never' } } }, 'x', false],
    ['if with an async condition', { if: top, else: { format: 'never' } }, '', true],
  ])('uses the settled result inside %s (%j, %j)', async (_name, schema, value, valid) => {
    const { validator } = setup();
    validator.registerFormat('never', () => Promise.resolve(false));

    const { valid: passed } = await validator.validate(value, { $defs, ...(schema as object) });
    expect(passed).toBe(valid);
  });

  it('treats a rejected promise as an invalid value', async () => {
    const { validator } = setup({}, () => Promise.reject(new Error('no')));

    const result = await validator.validate('x', { $defs, ...top });
    expect(codes(result)[0]).toBe('INVALID_FORMAT');
  });

  it('passes on what a format throws after an async one has settled', async () => {
    const { validator } = setup({}, () => Promise.resolve(true));
    const thrown = new Error('broken');
    validator.registerFormat('broken', () => {
      throw thrown;
    });

    const result = await validator.validate('x', { $defs, if: top, then: { format: 'broken' } });
    expect((result.err as { cause?: unknown }).cause).toBe(thrown);
  });

  it('reports only the timeout for a format that never answers', async () => {
    const { validator } = setup({ asyncTimeout: 30 }, () => new Promise(() => {}));

    const result = await validator.validate('x', { $defs, allOf: [{ not: top }, { type: 'number' }] });
    expect(codes(result)).toEqual(['ASYNC_TIMEOUT']);
  });

  it('does not wait for a format behind an error that stops validation', async () => {
    const { calls, validator } = setup({ breakOnFirstError: true }, () => new Promise(() => {}));

    const result = await validator.validate('x', { $defs, allOf: [{ type: 'number' }, top] });
    expect(codes(result)).toEqual(['INVALID_TYPE']);
    expect(calls).toHaveLength(0);
  });

  it('checks the value that a customValidator put in place of another', async () => {
    const { calls, validator } = setup({
      customValidator: (_report, schema, json) => {
        if ((schema as { title?: string }).title === 'trim') {
          (json as { name: string }).name = (json as { name: string }).name.trim();
        }
      },
    });
    const data = { name: ' ' };
    // the hook of the first branch runs before the second branch checks the property
    const schema = { $defs, allOf: [{ title: 'trim' }, { properties: { name: top } }] };

    const { valid: passed } = await validator.validate(data, schema);
    expect(passed).toBe(true);
    expect(new Set(calls)).toEqual(new Set([' ', '']));
  });

  it('shows a customValidator the settled format error of its node', async () => {
    const seen: string[][] = [];
    const { validator } = setup({
      customValidator: (report, schema) => {
        if ((schema as { format?: string }).format === 'later') {
          seen.push(report.errors.map(({ code }) => code));
        }
      },
    });

    await validator.validate('x', { $defs, ...top });
    expect(seen[0]).toEqual(['INVALID_FORMAT']);
  });

  it('requires a callback when a format is async', () => {
    const validator = ZSchema.create();
    validator.registerFormat('later', () => Promise.resolve(true));

    expect(() => validator.validate('x', { $defs, not: top })).toThrow('cannot be done in sync mode');
  });
});
