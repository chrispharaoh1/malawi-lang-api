import { z } from 'zod';
import { pickText } from '../../common/localize.js';
import type { Language } from '../../middleware/language.js';

/*
 * services.options_schema: the fields the project wizard shows for a service.
 *
 *   {
 *     "fields": [
 *       { "key": "difficulty", "type": "select", "label": { "en": "Audio quality", "ny": null },
 *         "required": false, "default": "normal",
 *         "choices": [ { "value": "normal", "label": { "en": "Clear", "ny": null } }, ... ],
 *         "help": { "en": "...", "ny": null } },
 *       { "key": "speakers", "type": "number", "min": 1, "max": 50, ... },
 *       { "key": "verbatim", "type": "boolean", ... },
 *       { "key": "notes", "type": "text", "max_length": 500, ... }
 *     ]
 *   }
 *
 * Keys used by price_modifiers conditions: difficulty, speakers, timestamps, usage.
 */

export const OPTION_TYPES = ['select', 'boolean', 'number', 'text'] as const;

const text = z.object({ en: z.string().min(1), ny: z.string().nullable().optional() }).strict();
const primitive = z.union([z.string(), z.number(), z.boolean()]);

const fieldSchema = z
  .object({
    key: z.string().regex(/^[a-z][a-z0-9_]{0,39}$/),
    type: z.enum(OPTION_TYPES),
    label: text,
    required: z.boolean().default(false),
    choices: z
      .array(z.object({ value: z.string().min(1).max(40), label: text }).strict())
      .min(1)
      .optional(),
    default: primitive.optional(),
    help: text.optional(),
    min: z.number().optional(),
    max: z.number().optional(),
    integer: z.boolean().optional(),
    max_length: z.number().int().positive().max(5000).optional(),
  })
  .strict()
  .refine((f) => f.type !== 'select' || (f.choices?.length ?? 0) > 0, {
    message: 'A select field needs choices',
  });
export type OptionField = z.infer<typeof fieldSchema>;

/** The stored format. An empty object ({}) means "no schema yet". */
export const optionsSchemaFormat = z.object({ fields: z.array(fieldSchema).max(50) }).strict();
export type OptionsSchema = z.infer<typeof optionsSchemaFormat>;

export interface OptionsWarning {
  code: string;
  message: string;
}

/** The parsed schema, or null when the service has none (empty or not in this format). */
export function parseOptionsSchema(value: unknown): OptionsSchema | null {
  const parsed = optionsSchemaFormat.safeParse(value);
  return parsed.success && parsed.data.fields.length ? parsed.data : null;
}

function fieldValidator(field: OptionField): z.ZodType {
  switch (field.type) {
    case 'select': {
      const values = field.choices!.map((c) => c.value);
      return z.enum(values as [string, ...string[]], {
        message: `Use one of: ${values.join(', ')}`,
      });
    }
    case 'boolean':
      return z.boolean();
    case 'number': {
      let n = z.number();
      if (field.integer) n = n.int();
      if (field.min !== undefined) n = n.min(field.min);
      if (field.max !== undefined) n = n.max(field.max);
      return n;
    }
    case 'text':
      return z
        .string()
        .trim()
        .max(field.max_length ?? 500);
  }
}

/** Builds a strict Zod validator from a service's options schema (defaults filled in). */
export function buildOptionsValidator(schema: OptionsSchema) {
  const shape: Record<string, z.ZodType> = {};
  for (const field of schema.fields) {
    const base = fieldValidator(field);
    shape[field.key] =
      field.default !== undefined
        ? base.optional().default(field.default as never)
        : field.required
          ? base
          : base.optional();
  }
  return z.object(shape).strict();
}

/** Any options when a service has no schema yet: simple values only, at most 30 keys. */
const anyOptions = z
  .record(z.string().regex(/^[a-z][a-z0-9_]{0,39}$/, 'Option keys are lower_snake_case'), primitive)
  .refine((o) => Object.keys(o).length <= 30, 'At most 30 options');

export type ValidatedOptions =
  | { ok: true; options: Record<string, string | number | boolean>; warnings: OptionsWarning[] }
  | { ok: false; issues: { path: string; code: string; message: string }[] };

/**
 * Validates request options against the service's options_schema.
 * With no schema, any simple options are accepted with a warning.
 */
export function validateOptions(schemaValue: unknown, options: unknown): ValidatedOptions {
  const schema = parseOptionsSchema(schemaValue);
  const validator = schema ? buildOptionsValidator(schema) : anyOptions;
  const result = validator.safeParse(options ?? {});
  if (!result.success) {
    return {
      ok: false,
      issues: result.error.issues.map((issue) => ({
        path: ['options', ...issue.path.map(String)].join('.'),
        code: issue.code,
        message: issue.message,
      })),
    };
  }
  return {
    ok: true,
    options: result.data as Record<string, string | number | boolean>,
    warnings: schema
      ? []
      : [
          {
            code: 'OPTIONS_NOT_VALIDATED',
            message: 'This service has no options schema yet; the options were not checked',
          },
        ],
  };
}

/** The options schema with labels in the request's language, for the wizard. */
export function localizeOptionsSchema(schemaValue: unknown, language: Language) {
  const schema = parseOptionsSchema(schemaValue);
  if (!schema) return { fields: [] };
  return {
    fields: schema.fields.map((f) => ({
      key: f.key,
      type: f.type,
      label: pickText(f.label, language),
      required: f.required,
      default: f.default ?? null,
      help: f.help ? pickText(f.help, language) : null,
      ...(f.choices && {
        choices: f.choices.map((c) => ({ value: c.value, label: pickText(c.label, language) })),
      }),
      ...(f.type === 'number' && {
        min: f.min ?? null,
        max: f.max ?? null,
        integer: f.integer ?? false,
      }),
      ...(f.type === 'text' && { max_length: f.max_length ?? 500 }),
    })),
  };
}
