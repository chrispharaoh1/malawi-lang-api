import { z } from 'zod';
import { CURRENCIES } from '../../common/money.js';
import { pageQuerySchema, sortParam } from '../../common/pagination.js';
import { PROJECT_STATUSES } from '../../services/status-machine.js';
import { termsVersionField } from '../auth/auth.schema.js';

/* CHECK constraints of the projects table (docs/schema.sql). */
export const PROJECT_PURPOSES = [
  'education',
  'media',
  'research',
  'app',
  'business',
  'other',
] as const;
export const CONTACT_PREFERENCES = ['email', 'sms', 'whatsapp', 'phone'] as const;

const emptyToUndefined = (value: unknown) =>
  typeof value === 'string' && value.trim() === '' ? undefined : value;

export const projectIdParams = z.object({ projectId: z.uuid('Not a valid project id') });

const title = z.string().trim().min(1, 'Title is required').max(200);
const description = z.string().trim().max(5000).nullable();
const deadline = z.iso
  .datetime({ offset: true, message: 'Use an ISO date and time, e.g. 2026-12-31T17:00:00+02:00' })
  .transform((v) => new Date(v))
  .refine((d) => d.getTime() > Date.now(), 'The deadline must be in the future')
  .nullable();

const projectFields = {
  title,
  description: description.optional(),
  purpose: z.enum(PROJECT_PURPOSES).nullable().optional(),
  deadline_at: deadline.optional(),
  is_confidential: z.boolean().optional(),
  contact_preference: z.enum(CONTACT_PREFERENCES).optional(),
  currency: z.enum(CURRENCIES).optional(),
};

export const createProjectBody = z.object(projectFields).strict();
export type CreateProjectBody = z.infer<typeof createProjectBody>;

export const patchProjectBody = z
  .object({ ...projectFields, title: title.optional() })
  .strict()
  .refine((b) => Object.keys(b).length > 0, 'Send at least one field to change');
export type PatchProjectBody = z.infer<typeof patchProjectBody>;

/** Fields that may still change after the project is submitted. */
export const FIELDS_EDITABLE_AFTER_SUBMIT = ['description', 'contact_preference'] as const;

const isoDate = z.preprocess(emptyToUndefined, z.iso.date('Use YYYY-MM-DD').optional());

export const listProjectsQuery = pageQuerySchema
  .extend({
    status: z.preprocess(emptyToUndefined, z.enum(PROJECT_STATUSES).optional()),
    /** Only projects with a (not cancelled) service request for this service code. */
    service: z.preprocess(
      emptyToUndefined,
      z
        .string()
        .trim()
        .toLowerCase()
        .max(30)
        .regex(/^[a-z0-9_]+$/, 'Use a service code such as "transcription"')
        .optional(),
    ),
    from: isoDate,
    to: isoDate,
    sort: sortParam(['created_at', 'updated_at', 'title', 'deadline_at'] as const, '-created_at'),
  })
  .refine((q) => !q.from || !q.to || q.from <= q.to, {
    message: '"from" must be on or before "to"',
    path: ['from'],
  });
export type ListProjectsQuery = z.infer<typeof listProjectsQuery>;

export const submitProjectBody = z
  .object({
    accept_terms: z.literal(true, 'You must accept the terms to submit'),
    terms_version: termsVersionField,
  })
  .strict();
export type SubmitProjectBody = z.infer<typeof submitProjectBody>;

export const cancelProjectBody = z
  .object({ reason: z.string().trim().min(3, 'Tell us why you are cancelling').max(1000) })
  .strict();
export type CancelProjectBody = z.infer<typeof cancelProjectBody>;
