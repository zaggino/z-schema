import { ZSchema } from '../../src/z-schema.ts';

describe('Option breakOnFirstError tests', () => {
  it('Should break on first error when breakOnFirstError is true', () => {
    const validator = ZSchema.create({ breakOnFirstError: true });
    const schema = { type: 'number', maximum: 5, minimum: 15 };
    const invalidData = 10; // violates maximum, would violate minimum too

    const result = validator.validateSafe(invalidData, schema);
    expect(result.valid).toBe(false);
    expect(result.err!.details!.length).toBe(1); // Only maximum error
  });

  it('Should not break on first error when breakOnFirstError is false', () => {
    const validator = ZSchema.create({ breakOnFirstError: false });
    const schema = { type: 'number', maximum: 5, minimum: 15 };
    const invalidData = 10;

    const result = validator.validateSafe(invalidData, schema);
    expect(result.valid).toBe(false);
    expect(result.err!.details!.length).toBe(2); // Both maximum and minimum errors
  });

  it('stops an allOf at a schema that is false when its error is excluded', () => {
    const validator = ZSchema.create({ breakOnFirstError: true, safe: true });
    const { valid } = validator.validate(
      1,
      { allOf: [false as never, { type: 'string' }] },
      { excludeErrors: ['SCHEMA_IS_FALSE'] }
    );
    expect(valid).toBe(true);
  });
});
