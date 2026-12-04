import { z } from 'zod';
import { pageQuerySchema, sortParam } from '../../../common/pagination.js';
import { emailField, fullNameField, languageField, phoneField } from '../../auth/auth.schema.js';

export const userIdParams = z.object({ userId: z.uuid('User id must be a UUID') });

export const replaceUserRolesBody = z
  .object({
    /** The complete list of roles the user should hold; [] removes all. */
    role_ids: z.array(z.uuid('Role id must be a UUID')).max(20),
    /** Checked and removed by require-reauth before the service runs. */
    current_password: z.string().max(256).optional(),
  })
  .strict()
  .refine((body) => new Set(body.role_ids).size === body.role_ids.length, {
    message: 'Each role may appear only once',
    path: ['role_ids'],
  });
export type ReplaceUserRolesBody = z.infer<typeof replaceUserRolesBody>;

export interface UserRolesResponse {
  user_id: string;
  roles: {
    id: string;
    slug: string;
    name: string;
    assigned_at: string;
    assigned_by: string | null;
    expires_at: string | null;
  }[];
}

/* ---- Staff and linguist accounts (GET/POST /admin/users, detail, edit, suspend, ...) ---- */

const emptyToUndefined = (value: unknown) =>
  typeof value === 'string' && value.trim() === '' ? undefined : value;

/** CHECK constraints of users (docs/schema.sql). */
export const USER_STATUSES = ['active', 'invited', 'suspended'] as const;
export const STAFF_USER_TYPES = ['staff', 'linguist'] as const;

/* Same rules as sign-up (auth.schema.ts). */
const fullName = fullNameField;
const email = emailField;
const language = languageField;

export const listUsersQuery = pageQuerySchema
  .extend({
    user_type: z.preprocess(emptyToUndefined, z.enum(STAFF_USER_TYPES).optional()),
    /** A role slug, e.g. officer. */
    role: z.preprocess(
      emptyToUndefined,
      z
        .string()
        .trim()
        .regex(/^[a-z0-9_]{1,60}$/, 'Use a role slug such as "officer"')
        .optional(),
    ),
    status: z.preprocess(emptyToUndefined, z.enum(USER_STATUSES).optional()),
    sort: sortParam(['created_at', 'full_name', 'last_login_at'] as const, 'full_name'),
  })
  .strict();
export type ListUsersQuery = z.infer<typeof listUsersQuery>;

export const inviteUserBody = z
  .object({
    full_name: fullName,
    email: email.optional(),
    phone: phoneField.optional(),
    user_type: z.enum(STAFF_USER_TYPES),
    role_ids: z
      .array(z.uuid('Role id must be a UUID'))
      .min(1, 'Give at least one role')
      .max(20)
      .refine((ids) => new Set(ids).size === ids.length, 'Each role may appear only once'),
    language: language.default('en'),
  })
  .strict()
  .refine((b) => b.email || b.phone, {
    message: 'Give an email address or a phone number',
    path: ['email'],
  });
export type InviteUserBody = z.infer<typeof inviteUserBody>;

export const patchUserBody = z
  .object({
    full_name: fullName.optional(),
    phone: phoneField.nullable().optional(),
    language: language.optional(),
  })
  .strict()
  .refine((b) => Object.keys(b).length > 0, 'Send at least one field to change');
export type PatchUserBody = z.infer<typeof patchUserBody>;

export const suspendUserBody = z
  .object({ reason: z.string().trim().min(1).max(1000).optional() })
  .strict();
export type SuspendUserBody = z.infer<typeof suspendUserBody>;

export const emptyUserBody = z.object({}).strict();
