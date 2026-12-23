import { z } from 'zod';
import { MAX_SEARCH_LENGTH, pageQuerySchema } from '../../../common/pagination.js';
import { SUPPORTED_LANGUAGES } from '../../../middleware/language.js';
import { NOTIFICATION_EVENTS, type EventKey } from '../../../services/notification-events.js';
import { TEMPLATE_CHANNELS } from '../../../services/notification-template-rules.js';

const emptyToUndefined = (value: unknown) => (value === '' || value === null ? undefined : value);
const optional = <T extends z.ZodType>(schema: T) =>
  z.preprocess(emptyToUndefined, schema.optional());
const booleanQuery = z.preprocess(
  (v) => (v === 'true' ? true : v === 'false' ? false : emptyToUndefined(v)),
  z.boolean().optional(),
);

const EVENT_KEYS = Object.keys(NOTIFICATION_EVENTS) as [EventKey, ...EventKey[]];
const event = z.enum(EVENT_KEYS);
const channel = z.enum(TEMPLATE_CHANNELS);
const language = z.enum(SUPPORTED_LANGUAGES);
/** Lengths per channel are checked by the template rules (422 with details.issues). */
const subject = z.string().max(1_000).nullable();
const body = z.string().max(50_000);
const version = z.number().int().min(1);

export const templateIdParams = z.object({ id: z.uuid('Not a valid template id') }).strict();

/** GET /admin/notification-templates: a lookup list (every match, no pages). */
export const listTemplatesQuery = z
  .object({
    event: optional(event),
    channel: optional(channel),
    language: optional(language),
    is_active: booleanQuery,
    /** Searches the event code, subject and body (any case). */
    q: optional(z.string().trim().max(MAX_SEARCH_LENGTH)),
  })
  .strict();
export type ListTemplatesQuery = z.infer<typeof listTemplatesQuery>;

/** POST /admin/notification-templates: a language version that does not exist yet. */
export const createTemplateBody = z
  .object({
    event,
    channel,
    language,
    subject: subject.optional(),
    body,
    is_active: z.boolean().optional(),
  })
  .strict();
export type CreateTemplateBody = z.infer<typeof createTemplateBody>;

/** PATCH /admin/notification-templates/{id}: version is the one you edited (409 when old). */
export const patchTemplateBody = z
  .object({
    subject: subject.optional(),
    body: body.optional(),
    is_active: z.boolean().optional(),
    version,
  })
  .strict()
  .refine(
    (b) => b.subject !== undefined || b.body !== undefined || b.is_active !== undefined,
    'Send subject, body or is_active',
  );
export type PatchTemplateBody = z.infer<typeof patchTemplateBody>;

/** POST /admin/notification-templates/preview: unsaved text, rendered with sample values. */
export const previewTemplateBody = z
  .object({
    event,
    channel,
    language: language.optional(),
    subject: subject.optional(),
    body,
  })
  .strict();
export type PreviewTemplateBody = z.infer<typeof previewTemplateBody>;

/** POST /admin/notification-templates/{id}/reset: version optional (checked when sent). */
export const resetTemplateBody = z.object({ version: version.optional() }).strict();
export type ResetTemplateBody = z.infer<typeof resetTemplateBody>;

export const emptyBody = z.object({}).strict();

export const versionsQuery = pageQuerySchema.omit({ q: true }).strict();
export type VersionsQuery = z.infer<typeof versionsQuery>;
