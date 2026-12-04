import { z } from 'zod';
import { CURRENCIES } from '../../../common/money.js';
import { pageQuerySchema, sortParam } from '../../../common/pagination.js';
import { PROJECT_STATUSES } from '../../../services/status-machine.js';
import { emailField, fullNameField, languageField, phoneField } from '../../auth/auth.schema.js';

const emptyToUndefined = (value: unknown) =>
  typeof value === 'string' && value.trim() === '' ? undefined : value;

/** CHECK constraints (docs/schema.sql). */
export const CLIENT_STATUSES = ['active', 'invited', 'suspended'] as const;
export const ORG_ROLES = ['owner', 'manager', 'billing', 'member'] as const;
export const INVOICE_STATUSES = [
  'draft',
  'issued',
  'partially_paid',
  'paid',
  'overdue',
  'void',
] as const;

export const clientIdParams = z.object({ userId: z.uuid('User id must be a UUID') });

export const listClientsQuery = pageQuerySchema
  .extend({
    organisation_id: z.preprocess(
      emptyToUndefined,
      z.uuid('Not a valid organisation id').optional(),
    ),
    status: z.preprocess(emptyToUndefined, z.enum(CLIENT_STATUSES).optional()),
    has_active_projects: z.preprocess(emptyToUndefined, z.enum(['true', 'false']).optional()),
    sort: sortParam(['created_at', 'full_name', 'last_login_at'] as const, '-created_at'),
  })
  .strict();
export type ListClientsQuery = z.infer<typeof listClientsQuery>;

export const createClientBody = z
  .object({
    full_name: fullNameField,
    email: emailField.optional(),
    phone: phoneField.optional(),
    language: languageField.default('en'),
    /** Joins the organisation as a member. */
    organisation_id: z.uuid('Not a valid organisation id').optional(),
  })
  .strict()
  .refine((b) => b.email || b.phone, {
    message: 'Give an email address or a phone number',
    path: ['email'],
  });
export type CreateClientBody = z.infer<typeof createClientBody>;

/** Email and status are not edited here (email: TODO phase 2; status: not by this endpoint). */
export const patchClientBody = z
  .object({
    full_name: fullNameField.optional(),
    phone: phoneField.nullable().optional(),
    language: languageField.optional(),
    marketing_opt_in: z.boolean().optional(),
    /** Moves the client to this organisation; null removes them from their organisation. */
    organisation_id: z.uuid('Not a valid organisation id').nullable().optional(),
    org_role: z.enum(ORG_ROLES).optional(),
  })
  .strict()
  .refine((b) => Object.keys(b).length > 0, 'Send at least one field to change')
  .refine((b) => !(b.org_role && b.organisation_id === null), {
    message: 'org_role needs an organisation',
    path: ['org_role'],
  });
export type PatchClientBody = z.infer<typeof patchClientBody>;

const list = <T extends readonly [string, ...string[]]>(values: T) =>
  z.preprocess(
    (v) =>
      typeof v === 'string' && v.trim() !== ''
        ? v
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
        : undefined,
    z.array(z.enum(values)).max(values.length).optional(),
  );

export const clientProjectsQuery = pageQuerySchema
  .extend({
    status: list(PROJECT_STATUSES),
    sort: sortParam(['created_at', 'updated_at', 'submitted_at'] as const, '-created_at'),
  })
  .strict();
export type ClientProjectsQuery = z.infer<typeof clientProjectsQuery>;

export const clientInvoicesQuery = pageQuerySchema
  .extend({
    status: list(INVOICE_STATUSES),
    currency: z.preprocess(emptyToUndefined, z.enum(CURRENCIES).optional()),
    sort: sortParam(['created_at', 'due_at', 'issued_at'] as const, '-created_at'),
  })
  .strict();
export type ClientInvoicesQuery = z.infer<typeof clientInvoicesQuery>;
