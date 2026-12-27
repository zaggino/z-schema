import type { JsonSchema } from '../../src/json-schema-versions.ts';
import type { ZSchemaOptions } from '../../src/z-schema-options.ts';

import { describe, expect, it } from 'vitest';

import { ZSchema } from '../../src/z-schema.ts';
import { manyPaths } from '../lib/shared-schema-shapes.ts';

const { $defs, top } = manyPaths({ format: 'later' }, 8);

function setup(options: ZSchemaOptions = {}, later: (value: unknown) => unknown = (value) => Promise.resolve(!value)) {
  const calls: unknown[] = [];
  const validator = ZSchema.create({ async: true, safe: true, ...options });
  validator.registerFormat('later', (value: unknown) => {
    calls.push(value);
    return later(value) as Promise<boolean>;
  });
  return { calls, validator };
}

const trimHook: ZSchemaOptions['customValidator'] = (_report, schema, json) => {
  if ((schema as { title?: string }).title === 'trim') {
    (json as { name: string }).name = (json as { name: string }).name.trim();
  }
};

/** A schema for a binary tree whose nodes each have a value under `v`. */
const treeOf = (v: object) => ({ type: 'object', properties: { left: { $ref: '#' }, right: { $ref: '#' }, v } });

function tree(depth: number, valueOf: () => unknown): object {
  const node: Record<string, unknown> = { v: valueOf() };
  if (depth > 0) {
    node.left = tree(depth - 1, valueOf);
    node.right = tree(depth - 1, valueOf);
  }
  return node;
}

/** Registers formats that answer on a timer, and counts the calls made after an earlier call has answered. */
function timedFormats(validator: ReturnType<typeof setup>['validator'], answers: Record<string, boolean>) {
  const count = { calls: 0, late: 0 };
  const state = { answered: false };
  for (const [name, answer] of Object.entries(answers)) {
    validator.registerFormat(name, () => {
      count.calls++;
      if (state.answered) {
        count.late++;
      }
      return new Promise<boolean>((resolve) => {
        setTimeout(() => {
          state.answered = true;
          resolve(answer);
        }, 0);
      });
    });
  }
  return count;
}

const nested = (levels: number): unknown => (levels === 0 ? 1 : { a: nested(levels - 1) });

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

  it.each([
    [
      'answers again',
      (done: (valid: boolean) => void) => {
        done(true);
      },
    ],
    [
      'throws',
      () => {
        throw new Error('late');
      },
    ],
  ])('keeps the first answer of a callback format that then %s', async (_name, then) => {
    const validator = ZSchema.create({ async: true, safe: true });
    validator.registerFormat('later', ((value: unknown, done: (valid: boolean) => void) => {
      if (value === 'b') {
        setTimeout(done, 0, false);
        return;
      }
      done(false);
      then(done);
    }) as never);

    const result = await validator.validate({ a: 'a', b: 'b' }, { $defs, properties: { a: top, b: top } });
    expect(result.valid).toBe(false);
    const paths = result.err?.details?.map(({ path }) => path);
    expect(new Set(paths)).toEqual(new Set(['#/a', '#/b']));
  });

  it('passes on what a callback format throws', async () => {
    const error = new Error('broken');
    const validator = ZSchema.create({ async: true, safe: true });
    validator.registerFormat('later', ((_value: unknown, _done: (valid: boolean) => void) => {
      throw error;
    }) as never);

    const result = await validator.validate('x', { $defs, ...top });
    expect(result.valid).toBe(false);
    expect(result.err?.cause).toBe(error);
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
    const { calls, validator } = setup({ customValidator: trimHook });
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

  it('does not call a callback format when there is no callback to report to', () => {
    let calls = 0;
    const validator = ZSchema.create();
    validator.registerFormat('later', ((_value: unknown, done: (valid: boolean) => void) => {
      calls++;
      done(true);
    }) as never);

    expect(() => validator.validate('x', { $defs, ...top })).toThrow('cannot be done in sync mode');
    expect(calls).toBe(0);
  });

  it.each([1, 8])('checks an object that a customValidator changed in place, %i levels', async (levels) => {
    const { validator } = setup(
      {
        customValidator: (_report, schema, json) => {
          if ((schema as { title?: string }).title === 'change') {
            (json as { o: { v: string } }).o.v = 'bad';
          }
        },
      },
      (value) => Promise.resolve((value as { v: string }).v !== 'bad')
    );
    const many = manyPaths({ format: 'later' }, levels);
    const schema = { $defs: many.$defs, allOf: [{ title: 'change' }, { properties: { o: many.top } }] };

    const { valid: passed } = await validator.validate({ o: { v: 'good' } }, schema);
    expect(passed).toBe(false);
  });

  it.each([1, 8])(
    'checks an object again after a customValidator changed its checked grandchild, %i levels',
    async (levels) => {
      const seen: string[] = [];
      const { validator } = setup(
        {
          customValidator: (_report, schema, json) => {
            if ((schema as { title?: string }).title === 'change') {
              (json as { o: { p: { v: string } } }).o.p.v = 'bad';
            }
          },
        },
        (value) => {
          const text = JSON.stringify(value);
          seen.push(text);
          return Promise.resolve(!text.includes('bad'));
        }
      );
      const many = manyPaths({ format: 'later' }, levels);
      const inner = { properties: { o: { properties: { p: many.top } } } };
      const schema = {
        $defs: many.$defs,
        allOf: [inner, { title: 'change' }, { properties: { o: many.top } }],
      };

      const { valid: passed } = await validator.validate({ o: { p: { v: 'good' } } }, schema);
      expect(passed).toBe(false);
      expect(seen).toContain('{"p":{"v":"bad"}}');
    }
  );

  it.each([{ breakOnFirstError: true }, { maxErrors: 1 }])(
    'calls the formats of a whole tree before the first one answers, %j',
    async (options) => {
      const validator = ZSchema.create({ async: true, safe: true, ...options });
      const count = timedFormats(validator, { isA: true, isB: false });
      let next = 0;
      const data = tree(6, () => `v${next++}`);

      const { valid: passed } = await validator.validate(
        data,
        treeOf({ oneOf: [{ format: 'isA' }, { format: 'isB' }] })
      );
      expect(passed).toBe(true);
      expect(count).toEqual({ calls: 254, late: 0 });
    }
  );

  it.each([
    ['a format', { format: 'throws' }],
    ['data past maxDataDepth', { $ref: '#/$defs/deep' }],
  ])('finds all formats at once behind a condition that leads to what %s throws', async (_name, then) => {
    const validator = ZSchema.create({ async: true, safe: true, maxDataDepth: 10 });
    const count = timedFormats(validator, { no: false });
    validator.registerFormat('throws', () => {
      throw new Error('broken');
    });
    const definitions = { deep: { properties: { a: { $ref: '#/$defs/deep' } } } };
    // oxlint-disable-next-line unicorn/no-thenable -- a JSON Schema keyword
    const schema = { $defs: definitions, ...treeOf({ if: { format: 'no' }, then }) };

    const { valid: passed } = await validator.validate(
      tree(6, () => nested(12)),
      schema
    );
    expect(passed).toBe(true);
    expect(count).toEqual({ calls: 127, late: 0 });
  });

  it('finds all formats of the unevaluated items behind an undecided one at once', async () => {
    const validator = ZSchema.create({ async: true, safe: true });
    const count = timedFormats(validator, { no: false });
    let next = 0;
    const data = tree(2, () => [`v${next++}`, `v${next++}`, `v${next++}`]);

    const { valid: passed } = await validator.validate(data, treeOf({ unevaluatedItems: { not: { format: 'no' } } }));
    expect(passed).toBe(true);
    expect(count).toEqual({ calls: 21, late: 0 });
  });

  const deep = { properties: { a: { properties: { b: { type: 'number' } } } } };

  it.each([
    ['a format', 1, { format: 'broken' }, 'x'],
    ['a format', 8, { format: 'broken' }, 'x'],
    ['data past maxDataDepth', 1, deep, { a: { b: 1 } }],
    ['data past maxDataDepth', 8, deep, { a: { b: 1 } }],
  ])('ignores what %s throws behind an async condition that fails, %i levels', async (_name, levels, then, data) => {
    const { validator } = setup({ maxDataDepth: 1 }, () => Promise.resolve(false));
    validator.registerFormat('broken', () => {
      throw new Error('broken');
    });
    const many = manyPaths({ format: 'later' }, levels);
    // oxlint-disable-next-line unicorn/no-thenable -- a JSON Schema keyword
    const schema = { $defs: many.$defs, if: many.top, then };

    const { valid: passed } = await validator.validate(data, schema);
    expect(passed).toBe(true);
  });

  it('gives a format the value that a customValidator has prepared for it', async () => {
    const { validator } = setup({ customValidator: trimHook });
    validator.registerFormat('trimmed', (value: unknown) => {
      if (value !== (value as string).trim()) {
        throw new Error('not trimmed');
      }
      return true;
    });
    const many = manyPaths({ format: 'trimmed' }, 8);
    const schema = { $defs: many.$defs, allOf: [{ title: 'trim' }, { properties: { name: many.top } }] };

    const { valid: passed } = await validator.validate({ name: ' x ' }, schema);
    expect(passed).toBe(true);
  });

  it.each([
    [
      'maxItems',
      { type: 'array', maxItems: 1, items: { format: 'later' } },
      ['x', 'y'],
      ['x', 'y'],
      'ARRAY_LENGTH_LONG',
    ],
    ['maxLength', { maxLength: 1, format: 'later' }, 'xyz', ['xyz'], 'MAX_LENGTH'],
  ])('calls a format once for each value over %s with a customValidator', async (_name, leaf, data, values, code) => {
    const { calls, validator } = setup({ customValidator: () => {} }, () => Promise.resolve(true));
    const many = manyPaths(leaf, 12);

    const result = await validator.validate(data, { $defs: many.$defs, ...many.top });
    expect(codes(result)).toContain(code);
    expect(calls).toEqual(values);
  });

  it.each(['promise', 'callback'])(
    'calls a %s format once for a value that a customValidator put in place',
    async (kind) => {
      const calls: unknown[] = [];
      const validator = ZSchema.create({ async: true, safe: true, customValidator: trimHook });
      const callback = (value: unknown, done: (valid: boolean) => void) => {
        calls.push(value);
        done(true);
      };
      const promised = (value: unknown) => {
        calls.push(value);
        return Promise.resolve(true);
      };
      validator.registerFormat('later', (kind === 'promise' ? promised : callback) as never);
      const schema = { $defs, allOf: [{ title: 'trim' }, { properties: { name: top } }] };

      const { valid: passed } = await validator.validate({ name: ' x ' }, schema);
      expect(passed).toBe(true);
      expect(calls).toEqual([' x ', 'x']);
    }
  );

  // `b` is a number: the second member of `guarded` rejects it, so the third one is never reached with it
  const guarded: object = {
    allOf: [{ properties: { a: top } }, { properties: { b: { type: 'string' } } }, { properties: { b: top } }],
  };

  it.each([
    ['alone', guarded, ['INVALID_TYPE']],
    ['as one of two alternatives', { anyOf: [guarded, { required: ['a'] }] }, []],
  ])('does not call a format on a value behind the first error, %s', async (_name, schema, expected) => {
    const { calls, validator } = setup({ breakOnFirstError: true, asyncTimeout: 100 }, (value) =>
      typeof value === 'number' ? new Promise(() => {}) : Promise.resolve(true)
    );

    const result = await validator.validate({ a: 'a', b: 5 }, { $defs, ...schema });
    expect(codes(result)).toEqual(expected);
    expect(calls).not.toContain(5);
  });

  it.each([
    ['x', { not: top }],
    ['', { if: top, else: { format: 'never' } }],
  ])('does not stop at an error that an unanswered format can change, %j in %j', async (value, schema) => {
    const { validator } = setup({ breakOnFirstError: true });
    validator.registerFormat('never', () => Promise.resolve(false));

    const { valid: passed } = await validator.validate(value, { $defs, ...schema });
    expect(passed).toBe(true);
  });

  const beforeError = { $defs, allOf: [{ properties: { a: top } }, { type: 'array' }] };

  it('does not wait for a format in front of the first error', async () => {
    const { validator } = setup({ breakOnFirstError: true, asyncTimeout: 100 }, () => new Promise(() => {}));

    const result = await validator.validate({ a: 'a' }, beforeError);
    expect(codes(result)).toEqual(['INVALID_TYPE']);
  });

  it('requires a callback when an async format is in front of the first error', () => {
    const validator = ZSchema.create({ breakOnFirstError: true });
    validator.registerFormat('later', () => Promise.resolve(true));

    expect(() => validator.validate({ a: 'a' }, beforeError)).toThrow('cannot be done in sync mode');
  });

  it.each(['promise', 'callback'])(
    'ends when every read of the data gives a new value to a %s format',
    async (kind) => {
      let calls = 0;
      const callback = (_value: unknown, done: (valid: boolean) => void) => {
        calls++;
        done(true);
      };
      const promised = () => {
        calls++;
        return Promise.resolve(true);
      };
      const validator = ZSchema.create({ async: true, safe: true, asyncTimeout: 60_000 });
      validator.registerFormat('later', (kind === 'promise' ? promised : callback) as never);
      // a test timeout cannot stop a validation that never waits, so the values stop changing at some point
      const limit = 10_000;
      const last = ['x'];
      const data = {
        get a() {
          return calls < limit ? ['x'] : last;
        },
      };

      const { valid: passed } = await validator.validate(data, { $defs, properties: { a: top } });
      expect(passed).toBe(true);
      expect(calls).toBeLessThan(limit);
    }
  );

  it('reuses the result of a definition that waits for a format', async () => {
    const levels = 16;
    const validator = ZSchema.create({ async: true, safe: true });
    validator.registerFormat('isA', () => Promise.resolve(true));
    validator.registerFormat('isB', () => Promise.resolve(false));
    let reads = 0;
    const data = {
      get a() {
        reads++;
        return 'x';
      },
    };
    const many = manyPaths({ properties: { a: { oneOf: [{ format: 'isA' }, { format: 'isB' }] } } }, levels);

    const { valid: passed } = await validator.validate(data, { $defs: many.$defs, ...many.top });
    expect(passed).toBe(true);
    expect(reads).toBeLessThan(10 * levels);
  });

  it('asks a format again about an object that an async task of a customValidator changed', async () => {
    const data = { o: { v: 'good' } };
    const { validator } = setup(
      {
        customValidator: (report, schema) => {
          const { title } = schema as { title?: string };
          if (title === 'wait') {
            report.addAsyncTaskWithPath(
              (done: (result: unknown) => void) => {
                done(null);
              },
              [],
              () => {}
            );
          }
          if (title === 'change') {
            report.addAsyncTaskWithPath(
              (done: (result: unknown) => void) => {
                data.o.v = 'bad';
                done(null);
              },
              [],
              () => {}
            );
          }
        },
      },
      (value) => Promise.resolve((value as { v: string }).v !== 'bad')
    );
    // `then` is decided after the change, and the check before the change is that of `allOf`
    const o = { allOf: [{ title: 'change' }], format: 'later' };
    // oxlint-disable-next-line unicorn/no-thenable -- a JSON Schema keyword
    const condition = { if: { title: 'wait' }, then: { properties: { o: { format: 'later' } } } };
    const schema = { $defs, properties: { unused: top }, allOf: [condition, { properties: { o } }] };

    const { valid: passed } = await validator.validate(data, schema);
    expect(passed).toBe(false);
  });

  it('calls a globally registered format once for a value that many paths reach', async () => {
    const calls: unknown[] = [];
    ZSchema.registerFormat('shared-global', (value: unknown) => {
      calls.push(value);
      return Promise.resolve(true);
    });
    try {
      const many = manyPaths({ format: 'shared-global' }, 8);
      const validator = ZSchema.create({ async: true, safe: true });

      const { valid: passed } = await validator.validate('x', { $defs: many.$defs, ...many.top });
      expect(passed).toBe(true);
      expect(calls).toEqual(['x']);
    } finally {
      ZSchema.unregisterFormat('shared-global');
    }
  });

  it('keeps the options of each of two validations that overlap', async () => {
    const { validator } = setup({}, () => Promise.resolve(false));
    const schema = { $defs, ...top };

    const [first, second] = await Promise.all([
      validator.validate('x', schema),
      validator.validate('x', schema, { includeErrors: ['INVALID_TYPE'] }),
    ]);
    expect(first.valid).toBe(false);
    expect(second.valid).toBe(true);
  });

  // each resource gives the one branch another target; `doubled` adds definitions that many paths reach
  it.each([
    { doubled: false, trimmed: false },
    { doubled: true, trimmed: false },
    { doubled: true, trimmed: true },
  ])('counts the keys of a branch that leads to twelve targets, %o', async ({ doubled, trimmed }) => {
    const { calls, validator } = setup(trimmed ? { customValidator: trimHook } : {}, (value) =>
      Promise.resolve(value === 'x')
    );
    const { $defs: shared, top: sharedTop } = manyPaths({ type: 'object' }, 8);
    const resources: Record<string, JsonSchema> = {
      generic: {
        $id: 'http://e/generic',
        $defs: { base: { $dynamicAnchor: 'T' } },
        anyOf: [{ properties: { name: { format: 'later' } }, $dynamicRef: '#T' }],
      },
    };
    const allOf: JsonSchema[] = [{ title: 'trim' }];
    const data: Record<string, unknown> = { name: trimmed ? ' x ' : 'x' };
    for (let i = 0; i < 12; i++) {
      resources[`r${i}`] = {
        $id: `http://e/r${i}`,
        $defs: { own: { $dynamicAnchor: 'T', properties: { [`p${i}`]: true } } },
        $ref: 'http://e/generic',
      };
      allOf.push({ $ref: `http://e/r${i}` });
      data[`p${i}`] = 1;
    }
    const schema = {
      $id: 'http://e/root',
      $defs: { ...resources, ...(doubled ? shared : {}) },
      allOf: doubled ? allOf.concat({ $ref: `http://e/root${sharedTop.$ref}` }) : allOf,
      properties: { name: true },
      unevaluatedProperties: false,
    };

    const { err, valid } = await validator.validate(data, schema);
    expect(err?.details).toBeUndefined();
    expect(valid).toBe(true);
    expect(calls).toContain('x');
  });

  it.each([true, false])(
    'reads the data a bounded number of times below nested async conditions, valid %s',
    async (ok) => {
      const { calls, validator } = setup({}, (value) => Promise.resolve(value !== 'bad'));
      const node = {
        properties: { other: { $ref: '#' } },
        if: { properties: { v: { format: 'later' } } },
        then: { properties: { next: { $ref: '#' }, other: { $ref: '#' } } },
        else: { properties: { v: false } },
      };
      let reads = 0;
      let data: object = { v: ok ? 'last' : 'bad' };
      for (let i = 0; i < 100; i++) {
        data = { v: `v${i}`, next: data };
      }
      const root = {
        ...data,
        get other() {
          reads++;
          return {};
        },
      };

      const { valid } = await validator.validate(root, node);
      expect(valid).toBe(ok);
      expect(new Set(calls).size).toBe(calls.length);
      expect(reads).toBeLessThan(200);
    }
  );

  it('asks a format again about an object that a customValidator made unreadable', async () => {
    let unreadable = false;
    const inner = {
      get v() {
        if (unreadable) {
          throw new Error('unreadable');
        }
        return 'good';
      },
    };
    const { calls, validator } = setup(
      {
        customValidator: (_report, schema) => {
          unreadable ||= (schema as { title?: string }).title === 'change';
        },
      },
      () => Promise.resolve(!unreadable)
    );
    const schema = { $defs, allOf: [{ title: 'change' }, { properties: { o: top } }] };

    const { valid } = await validator.validate({ o: { inner } }, schema);
    expect(valid).toBe(false);
    expect(calls).toHaveLength(2);
  });

  it('checks an object that contains itself', async () => {
    const { validator } = setup({ customValidator: trimHook }, () => Promise.resolve(true));
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;

    // the hook runs for the first schema, so the final pass compares the object before it uses the answer
    const { valid } = await validator.validate(cyclic, { $defs, allOf: [{ title: 'read' }, top] });
    expect(valid).toBe(true);
  });
});
