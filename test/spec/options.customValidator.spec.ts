import type { JsonSchema } from '../../src/json-schema-versions.ts';
import type { Report } from '../../src/report.ts';
import type { ZSchemaOptions } from '../../src/z-schema-options.ts';

import { ZSchema } from '../../src/z-schema.ts';

/** Trims the string properties named by the `trim` keyword of the schema. */
const trimStrings = (_report: Report, schema: unknown, json: unknown) => {
  const { trim } = schema as { trim?: unknown };
  if (Array.isArray(trim)) {
    const holder = json as Record<string, unknown>;
    for (let i = 0; i < trim.length; i++) {
      const value = holder[trim[i]];
      if (typeof value === 'string') {
        holder[trim[i]] = value.trim();
      }
    }
  }
};

const trimSchema = {
  type: 'object',
  properties: { name: { type: 'string', maxLength: 10 } },
  trim: ['name'],
} as JsonSchema;

/** Records the `tag` keyword of every schema the custom validator is called for (the meta-schemas have none). */
const recordTags = (seen: string[]) => (_report: Report, schema: unknown) => {
  const { tag } = schema as { tag?: unknown };
  if (typeof tag === 'string') {
    seen.push(tag);
  }
};

const byText = (a: string, b: string) => a.localeCompare(b);

/** A schema that uses the `tag` keyword, which the schema types do not know. */
const tagged = (schema: Record<string, unknown>) => schema as JsonSchema;

describe('customValidator option: changing the value', () => {
  it('changes the value through the object that holds it', () => {
    const validator = ZSchema.create({ customValidator: trimStrings, safe: true });
    const user = { name: '  Ada  ' };
    expect(validator.validate(user, trimSchema).valid).toBe(true);
    expect(user).toEqual({ name: 'Ada' });
  });

  it('changes the value on every call of a validator and of a compiled function', () => {
    const validator = ZSchema.create({ customValidator: trimStrings, safe: true });
    const compiled = validator.compile(trimSchema);
    for (let i = 0; i < 3; i++) {
      const direct = { name: ' a ' };
      const viaCompiled = { name: ' b ' };
      expect(validator.validate(direct, trimSchema).valid).toBe(true);
      expect(compiled(viaCompiled).valid).toBe(true);
      expect(direct).toEqual({ name: 'a' });
      expect(viaCompiled).toEqual({ name: 'b' });
    }
  });

  it('does not validate the changed value again', () => {
    const validator = ZSchema.create({ customValidator: trimStrings, safe: true });
    // 13 characters as passed in, 10 after trimming: maxLength saw the string as it was passed in
    const user = { name: ' 0123456789  ' };
    const result = validator.validate(user, trimSchema);
    expect(result.valid).toBe(false);
    expect(result.err?.details?.[0].code).toBe('MAX_LENGTH');
  });

  it('runs for every sub-schema of a validation that finishes without errors', () => {
    const seen: string[] = [];
    const validator = ZSchema.create({
      safe: true,
      customValidator: recordTags(seen),
    });
    const schema = tagged({
      tag: 'root',
      properties: {
        a: {
          tag: 'a',
          anyOf: [
            { tag: 'no', type: 'number' },
            { tag: 'yes', type: 'string' },
          ],
        },
      },
      items: { tag: 'item' },
    });
    expect(validator.validate({ a: 'x' }, schema).valid).toBe(true);
    expect(seen.toSorted(byText)).toEqual(['a', 'no', 'root', 'yes']);
  });

  it('may not run for a value once a validation has an error', () => {
    const seen: string[] = [];
    const validator = ZSchema.create({
      safe: true,
      breakOnFirstError: true,
      customValidator: recordTags(seen),
    });
    const schema = tagged({ tag: 'root', type: 'object', properties: { a: { tag: 'a' } }, required: ['b'] });
    expect(validator.validate({ a: 1 }, schema).valid).toBe(false);
    expect(seen).toEqual(['root']);
  });

  it('does not run for a value of the wrong type with breakOnFirstError', () => {
    const seen: string[] = [];
    const validator = ZSchema.create({ safe: true, breakOnFirstError: true, customValidator: recordTags(seen) });
    expect(validator.validate(1, tagged({ tag: 'root', type: 'object' })).valid).toBe(false);
    expect(seen).toEqual([]);
  });
});

// Each level reaches the one below twice, so the leaf is a subschema that many paths lead to.
const manyPaths = (leaf: Record<string, unknown>, levels = 10) => {
  const $defs: Record<string, JsonSchema> = { L0: tagged({ tag: 'leaf', ...leaf }) };
  for (let i = 1; i <= levels; i++) {
    const below = { $ref: `#/$defs/L${i - 1}` };
    $defs[`L${i}`] = { allOf: [below, below] };
  }
  return { $defs, top: { $ref: `#/$defs/L${levels}` } };
};

/** A custom validator that records the data path and value of every call for the leaf of `manyPaths`. */
const leafRecorder = (onLeaf?: (report: Report, json: unknown) => void) => {
  const calls: Array<{ path: string; json: unknown }> = [];
  const customValidator = (report: Report, schema: unknown, json: unknown) => {
    if ((schema as { tag?: unknown }).tag === 'leaf') {
      calls.push({ path: report.getPath() as string, json });
      onLeaf?.(report, json);
    }
  };
  return { calls, customValidator };
};

const leafCalls = (options: ZSchemaOptions = {}, onLeaf?: (report: Report, json: unknown) => void) => {
  const { calls, customValidator } = leafRecorder(onLeaf);
  return { calls, validator: ZSchema.create({ ...options, safe: true, customValidator }) };
};

const byUri = (ref: string) => ({ $ref: `http://e/${ref}` });

describe('customValidator option: a subschema that many paths lead to', () => {
  it.each(['draft-07', 'draft2020-12'] as const)(
    'calls it once for equal strings at each position in %s',
    (version) => {
      const { $defs, top } = manyPaths({ type: 'string' });
      const key = version === 'draft-07' ? 'definitions' : '$defs';
      const schema = JSON.parse(JSON.stringify({ [key]: $defs, items: top }).replaceAll('$defs', key)) as JsonSchema;
      const { calls, validator } = leafCalls({ version });

      expect(validator.validate(['x', 'x'], schema).valid).toBe(true);
      expect(calls.map(({ path }) => path)).toEqual(['#/0', '#/1']);
    }
  );

  it.each<[string, unknown, (top: object) => object]>([
    ['contains', ['x', 'x'], (top) => ({ contains: top })],
    ['unevaluatedItems', ['x', 'x'], (top) => ({ unevaluatedItems: top })],
    ['unevaluatedProperties', { a: 'x', b: 'x' }, (top) => ({ unevaluatedProperties: top })],
  ])('calls it once for each of two equal values under %s', (_keyword, data, wrap) => {
    const { $defs, top } = manyPaths({ type: 'string' });
    const { calls, validator } = leafCalls();

    expect(validator.validate(data, tagged({ $defs, ...wrap(top) })).valid).toBe(true);
    expect(calls).toHaveLength(2);
  });

  it('calls it at each position when a branch continues after an async format', async () => {
    const { $defs, top } = manyPaths({ type: 'string' });
    const { calls, customValidator } = leafRecorder();
    const validator = ZSchema.create({ async: true, safe: true, customValidator });
    validator.registerFormat('later', () => Promise.resolve(true));
    const schema = tagged({ $defs, items: { anyOf: [{ if: { format: 'later' }, then: top }] } });

    await validator.validate(['x', 'x'], schema);
    expect(calls).toHaveLength(2);
  });

  it('calls it once at each location of one object', () => {
    const { $defs, top } = manyPaths({ type: 'object' });
    const { calls, validator } = leafCalls();
    const shared = {};

    expect(validator.validate({ a: shared, b: shared }, { $defs, properties: { a: top, b: top } }).valid).toBe(true);
    expect(calls.map(({ path }) => path)).toEqual(['#/a', '#/b']);
  });

  it('calls it once for each property name', () => {
    const { $defs, top } = manyPaths({ type: 'string' });
    const { calls, validator } = leafCalls();
    const names = Array.from({ length: 50 }, (_, i) => `p${i}`);
    const data = Object.fromEntries(names.map((name) => [name, 1]));

    expect(validator.validate(data, tagged({ $defs, propertyNames: top })).valid).toBe(true);
    expect(calls.map(({ json }) => json)).toEqual(names);
  });

  it('keeps a value it changed in an object that two paths share', () => {
    const { $defs, top } = manyPaths({ type: 'object', properties: { name: { type: 'string', maxLength: 3 } } });
    const { calls, validator } = leafCalls({}, (_report, json) => {
      const holder = json as { name: string };
      holder.name = holder.name.trim();
    });
    const data = { name: 'ab ' };

    expect(validator.validate(data, { $defs, ...top }).valid).toBe(true);
    expect(data.name).toBe('ab');
    expect(calls).toHaveLength(1);
  });

  it('reports only the location it fails', () => {
    const { $defs, top } = manyPaths({ type: 'string' });
    const { validator } = leafCalls({}, (report) => {
      if (report.getPath() === '#/1') {
        report.addCustomError('PATTERN', 'rejected');
      }
    });

    const result = validator.validate(['x', 'x', 'x'], tagged({ $defs, items: top }));

    expect(result.valid).toBe(false);
    expect(new Set(result.err?.details?.map(({ path }) => path))).toEqual(new Set(['#/1']));
  });

  it('invalidates a branch it rejects after the detail budget is used up', () => {
    const seen: string[] = [];
    const validator = ZSchema.create({
      safe: true,
      maxErrors: 1,
      customValidator: (report: Report, schema: unknown) => {
        const { tag } = schema as { tag?: unknown };
        if (tag === 'first' || tag === 'second') {
          report.addCustomError('PATTERN', 'rejected');
          // a hook may rewrite the errors of the report it gets
          report.errors[0].message = 'rewritten';
          seen.push(tag);
        }
      },
    });
    const failing = Array.from({ length: 12 }, () => ({ type: 'number' }));
    const { $defs, top } = manyPaths({});
    const schema = tagged({
      $defs,
      allOf: [top, { anyOf: [...failing, { type: 'string' }] }, { anyOf: [{ tag: 'first' }, { tag: 'second' }] }],
    });

    expect(validator.validate('x', schema).valid).toBe(false);
    expect(seen).toEqual(['first', 'second']);
  });

  it('keeps the number of calls small when every level adds a dynamic scope', () => {
    const levels = 16;
    const $defs: Record<string, unknown> = {
      leaf: {
        $id: 'http://e/leaf',
        $dynamicRef: '#x',
        tag: 'leaf',
        $defs: { x: { $dynamicAnchor: 'x', type: 'string' } },
      },
      a0: byUri('leaf'),
    };
    for (let i = 1; i <= levels; i++) {
      $defs[`b${i}`] = { $id: `http://e/r${i}`, $ref: `http://e/root#/$defs/a${i - 1}` };
      $defs[`a${i}`] = { allOf: [byUri(`root#/$defs/a${i - 1}`), byUri(`r${i}`)] };
    }
    const { calls, validator } = leafCalls({ version: 'draft2020-12' });

    expect(validator.validate('x', tagged({ $id: 'http://e/root', $ref: `#/$defs/a${levels}`, $defs })).valid).toBe(
      true
    );
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.length).toBeLessThan(4 * levels);
  });
});
