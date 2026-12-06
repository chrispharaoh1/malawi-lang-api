import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { toJsonSchema } from '../../scripts/docs-api/collect.js';
import { tsDeclaration, tsType, type JsonSchema } from '../../scripts/docs-api/emit-ts.js';
import { shapeOf, shapeToJsonSchema, mergeShapes } from '../../scripts/docs-api/shape.js';

const compact = (s: string) => s.replace(/\s+/g, ' ').trim();

describe('JSON Schema to TypeScript emitter (docs/api-reference/types)', () => {
  it('emits nullable fields as a union with null', () => {
    expect(tsType({ type: ['string', 'null'] })).toBe('string | null');
    expect(tsType({ anyOf: [{ type: 'integer' }, { type: 'null' }] })).toBe('number | null');
  });

  it('emits unions, literal enums and consts', () => {
    expect(tsType({ anyOf: [{ type: 'string' }, { type: 'number' }, { type: 'boolean' }] })).toBe(
      'string | number | boolean',
    );
    expect(tsType({ type: 'string', enum: ['draft', 'sent'] })).toBe('"draft" | "sent"');
    expect(tsType({ type: 'boolean', const: true })).toBe('true');
  });

  it('emits arrays of simple and complex items', () => {
    expect(tsType({ type: 'array', items: { type: 'string' } })).toBe('string[]');
    expect(
      tsType({ type: 'array', items: { anyOf: [{ type: 'string' }, { type: 'null' }] } }),
    ).toBe('Array<string | null>');
    expect(tsType({ type: 'array', prefixItems: [{ type: 'number' }, { type: 'string' }] })).toBe(
      '[number, string]',
    );
  });

  it('emits nested objects with required and optional fields, docs and records', () => {
    const schema: JsonSchema = {
      type: 'object',
      properties: {
        id: { type: 'string', format: 'uuid' },
        client: {
          type: 'object',
          properties: {
            name: { type: 'string', maxLength: 150 },
            email: { type: ['string', 'null'] },
          },
          required: ['name'],
        },
        tags: { type: 'object', additionalProperties: { type: 'number' } },
        'x-key': { type: 'string' },
      },
      required: ['id', 'client'],
      additionalProperties: false,
    };
    expect(compact(tsDeclaration('Thing', schema))).toBe(
      compact(`export type Thing = {
        /** format: uuid */ id: string;
        client: { /** max length 150 */ name: string; email?: string | null; };
        tags?: Record<string, number>;
        "x-key"?: string;
      };`),
    );
  });

  it('turns a Zod request schema into the same TypeScript a frontend would write', () => {
    const body = z
      .object({
        status: z.enum(['open', 'closed']),
        note: z.string().nullable().optional(),
        items: z.array(z.object({ quantity: z.number().int().positive() }).strict()).min(1),
      })
      .strict();
    expect(compact(tsDeclaration('Body', toJsonSchema(body)))).toBe(
      compact(`export type Body = {
        status: "open" | "closed";
        note?: string | null;
        /** min items 1 */
        items: { /** greater than 0 */ quantity: number; }[];
      };`),
    );
  });

  it('infers response types from recorded values: null widening, optional fields, nested arrays', () => {
    const a = shapeOf({ id: 'a1b2', total: '10.00', note: null, lines: [{ qty: 1 }] });
    const b = shapeOf({ id: 'c3d4', total: '12.00', note: 'Rush', lines: [], extra: true });
    const type = tsType(shapeToJsonSchema(mergeShapes(a, b)));
    expect(compact(type)).toBe(
      compact(`{
        id: string;
        /** format: decimal */ total: string;
        note: null | string;
        lines: { qty: number; }[];
        extra?: boolean;
      }`),
    );
  });
});
