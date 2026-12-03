import { z } from 'zod';
import { pageQuerySchema } from '../../common/pagination.js';
import type { Scope } from '../../config/permissions.js';
import {
  fullNameField,
  languageField,
  passwordField,
  phoneField,
  termsVersionField,
  type UserResponse,
} from '../auth/auth.schema.js';

const TIME_ZONES = new Set([...Intl.supportedValuesOf('timeZone'), 'UTC']);

/** users.timezone varchar(40); must be a real IANA zone such as Africa/Blantyre. */
const timezoneField = z
  .string()
  .trim()
  .max(40)
  .refine((tz) => TIME_ZONES.has(tz), 'Unknown time zone (use an IANA name, e.g. Africa/Blantyre)');

export const patchMeBody = z
  .object({
    full_name: fullNameField.optional(),
    /** users.display_name varchar(80); null clears it. */
    display_name: z.string().trim().min(1).max(80).nullable().optional(),
    /** null removes the phone (only allowed when the account has an email). */
    phone: phoneField.nullable().optional(),
    language: languageField.optional(),
    timezone: timezoneField.optional(),
  })
  .strict()
  .refine((body) => Object.keys(body).length > 0, 'Provide at least one field to update');
export type PatchMeBody = z.infer<typeof patchMeBody>;

export const changePasswordBody = z
  .object({
    /** Required when the account has a password (not needed for Google-only accounts). */
    current_password: z.string().min(1).max(256).optional(),
    new_password: passwordField,
  })
  .strict();
export type ChangePasswordBody = z.infer<typeof changePasswordBody>;

/**
 * Consents a user records for themselves (API_Endpoints.md: terms, privacy, AI training,
 * portfolio use, marketing). nda and voice_licence are project consents for later modules.
 */
export const SELF_CONSENT_TYPES = [
  'terms',
  'privacy',
  'ai_training',
  'portfolio_use',
  'marketing',
] as const;
export type SelfConsentType = (typeof SELF_CONSENT_TYPES)[number];

export const recordConsentBody = z
  .object({
    consent_type: z.enum(SELF_CONSENT_TYPES),
    /** Version of the document agreed to (legal_documents.version), if any. */
    version: termsVersionField.optional(),
  })
  .strict();
export type RecordConsentBody = z.infer<typeof recordConsentBody>;

export const consentIdParams = z.object({ consentId: z.uuid('Consent id must be a UUID') });

export const listConsentsQuery = pageQuerySchema.extend({
  consent_type: z.enum(SELF_CONSENT_TYPES).optional(),
});
export type ListConsentsQuery = z.infer<typeof listConsentsQuery>;

/* ---- Responses ---- */

export interface MeResponse extends UserResponse {
  roles: string[];
  permissions: { code: string; scope: Scope }[];
  organisation: { id: string; name: string; org_role: string } | null;
  unread_counts: { notifications: number };
}

export interface ConsentResponse {
  id: string;
  consent_type: string;
  granted: boolean;
  version: string | null;
  document_id: string | null;
  project_id: string | null;
  /** For a withdrawal record: the consent it withdraws. */
  withdraws: string | null;
  granted_at: string;
  withdrawn_at: string | null;
}
