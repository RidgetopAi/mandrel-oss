/**
 * The one zod -> published JSON Schema converter. Each case pins one
 * NORMALISATION rule of config/jsonSchemaConvert.ts against the zod-3-era published shape;
 * the whole-surface byte identity is held by toolSurfaceGolden / declaredLimbs goldens.
 */
import { describe, expect, test } from 'vitest';
import { z } from 'zod';
import { zodToPublishedJsonSchema } from '../config/jsonSchemaConvert.js';

const conv = (shape: z.ZodRawShape) => zodToPublishedJsonSchema(z.object(shape));

describe('zodToPublishedJsonSchema', () => {
  test('no $schema; closed object; description/default tail key order', () => {
    const j = conv({ a: z.string().max(5).default('x').describe('d') });
    expect(j.$schema).toBeUndefined();
    expect(j.additionalProperties).toBe(false);
    expect(Object.keys(j.properties.a)).toEqual(['type', 'maxLength', 'default', 'description']);
  });

  test('nullable bare primitive stays a type array; nullable with checks stays anyOf', () => {
    const j = conv({ a: z.string().nullable(), b: z.string().datetime().nullable() });
    expect(j.properties.a).toEqual({ type: ['string', 'null'] });
    expect(j.properties.b.anyOf).toEqual([{ type: 'string', format: 'date-time' }, { type: 'null' }]);
  });

  test('a union holding a transform publishes anyOf and keeps its default', () => {
    const j = conv({ a: z.union([z.boolean(), z.string().transform((v) => v === 'true')]).optional().default(false) });
    expect(j.properties.a).toEqual({ anyOf: [{ type: 'boolean' }, { type: 'string' }], default: false });
  });

  test('z.any() keys are optional; passthrough is open (true); a record stays {} without propertyNames', () => {
    const j = conv({
      a: z.any().optional(),
      b: z.any(),
      c: z.object({ x: z.string() }).passthrough(),
      d: z.record(z.string(), z.any()),
    });
    expect(j.required).toEqual(['c', 'd']); // the z.any() keys 'a' and 'b' are not listed
    expect(j.properties.c.additionalProperties).toBe(true);
    expect(j.properties.d.additionalProperties).toEqual({});
    expect(j.properties.d.propertyNames).toBeUndefined();
  });

  test('integer keeps its bounds but not zod 4 safe-int bounds; guid/uuid publish format uuid only', () => {
    const j = conv({ n: z.number().int().min(0), g: z.guid(), u: z.uuid() });
    expect(j.properties.n).toEqual({ type: 'integer', minimum: 0 });
    expect(j.properties.g).toEqual({ type: 'string', format: 'uuid' });
    expect(j.properties.u).toEqual({ type: 'string', format: 'uuid' });
  });
});
