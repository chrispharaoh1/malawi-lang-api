import { z } from 'zod';
import { CURRENCIES } from '../../../common/money.js';
import { pageQuerySchema, sortParam } from '../../../common/pagination.js';
import { PROJECT_STATUSES } from '../../../services/status-machine.js';
import { CONTACT_PREFERENCES, PROJECT_PURPOSES } from '../../projects/projects.schema.js';
import { startUploadBody } from '../../uploads/uploads.schema.js';
import { orderFilters } from '../requests/requests.schema.js';

export const projectIdParams = z.object({ projectId: z.uuid('Not a valid project id') });

const statusList = z.preprocess(
  (v) =>
    typeof v === 'string' && v.trim() !== ''
      ? v
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined,
  z.array(z.enum(PROJECT_STATUSES)).max(PROJECT_STATUSES.length).optional(),
);

/** Same filters as the request list; due_from / due_to look at the project deadline. */
export const listAdminProjectsQuery = pageQuerySchema
  .extend({
    ...orderFilters,
    status: statusList,
    sort: sortParam(
      ['created_at', 'updated_at', 'submitted_at', 'deadline_at'] as const,
      '-created_at',
    ),
  })
  .strict();
export type ListAdminProjectsQuery = z.infer<typeof listAdminProjectsQuery>;

const title = z.string().trim().min(1, 'Title is required').max(200);
const deadline = z.iso
  .datetime({ offset: true, message: 'Use an ISO date and time, e.g. 2026-12-31T17:00:00+02:00' })
  .transform((v) => new Date(v))
  .nullable();

const editable = {
  description: z.string().trim().max(5000).nullable().optional(),
  purpose: z.enum(PROJECT_PURPOSES).nullable().optional(),
  deadline_at: deadline.optional(),
  is_confidential: z.boolean().optional(),
  contact_preference: z.enum(CONTACT_PREFERENCES).optional(),
};

export const patchAdminProjectBody = z
  .object({ title: title.optional(), ...editable })
  .strict()
  .refine((b) => Object.keys(b).length > 0, 'Send at least one field to change');
export type PatchAdminProjectBody = z.infer<typeof patchAdminProjectBody>;

/** A project for an existing client (phone and WhatsApp orders). */
export const createAdminProjectBody = z
  .object({
    client_user_id: z.uuid('Not a valid user id').optional(),
    client_email: z.email('Not a valid email address').trim().toLowerCase().optional(),
    title,
    ...editable,
    currency: z.enum(CURRENCIES).optional(),
    /** Create it as submitted (terms were not accepted online; an internal note says so). */
    submit: z.boolean().default(false),
  })
  .strict()
  .refine((b) => (b.client_user_id ? 1 : 0) + (b.client_email ? 1 : 0) === 1, {
    message: 'Send either client_user_id or client_email',
    path: ['client_user_id'],
  });
export type CreateAdminProjectBody = z.infer<typeof createAdminProjectBody>;

export const projectStatusBody = z
  .object({
    to: z.enum(PROJECT_STATUSES),
    reason: z.string().trim().min(1, 'A reason is required').max(1000),
  })
  .strict();
export type ProjectStatusBody = z.infer<typeof projectStatusBody>;

/** Kinds staff may upload for a client here (deliverables have their own flow). */
export const STAFF_UPLOAD_KINDS = ['source', 'reference'] as const;

export const startStaffUploadBody = startUploadBody
  .omit({ project_id: true, kind: true })
  .extend({
    kind: z.enum(STAFF_UPLOAD_KINDS, {
      message: `Use one of: ${STAFF_UPLOAD_KINDS.join(', ')}`,
    }),
  })
  .strict();
export type StartStaffUploadBody = z.infer<typeof startStaffUploadBody>;
