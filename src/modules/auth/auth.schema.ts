import { z } from 'zod';
import { SUPPORTED_LANGUAGES } from '../../middleware/language.js';
import type { UserType } from '../../config/constants.js';

/* ---- Field rules (mirror the users table and its CHECK constraints) ---- */

/** Trimmed, lowercased email (users.email is citext; we still store it lowercased). */
export const emailField = z
  .string()
  .trim()
  .toLowerCase()
  .max(254, 'Email must be at most 254 characters')
  .pipe(z.email('Enter a valid email address'));

/** E.164 phone, e.g. +265991234567 (users.phone varchar(20)). Spaces and dashes are removed. */
export const phoneField = z
  .string()
  .transform((value) => value.replace(/[\s\-().]/g, ''))
  .pipe(
    z
      .string()
      .regex(
        /^\+[1-9]\d{7,14}$/,
        'Enter the phone number in international format, e.g. +265991234567',
      ),
  );

/** Minimum 8 characters; upper bound only to stop abusive input. */
export const passwordField = z
  .string()
  .min(8, 'Password must be at least 8 characters')
  .max(256, 'Password must be at most 256 characters');

/** users.full_name varchar(150) NOT NULL. */
export const fullNameField = z
  .string()
  .trim()
  .min(1, 'Name is required')
  .max(150, 'Name must be at most 150 characters');

export const languageField = z.enum(SUPPORTED_LANGUAGES);

/** One-time and refresh tokens are 64-character base64url strings. */
export const tokenField = z
  .string()
  .trim()
  .min(20, 'Token is not valid')
  .max(200, 'Token is not valid');

/** legal_documents.version varchar(20). */
export const termsVersionField = z.string().trim().min(1).max(20);

/** users CHECK ck_users_rule1: email IS NOT NULL OR phone IS NOT NULL. */
const emailOrPhone = {
  check: (v: { email?: string; phone?: string }) => Boolean(v.email || v.phone),
  message: { message: 'Provide an email address or a phone number', path: ['email'] },
};
const exactlyOneOfEmailOrPhone = {
  check: (v: { email?: string; phone?: string }) => Boolean(v.email) !== Boolean(v.phone),
  message: { message: 'Provide either an email address or a phone number', path: ['email'] },
};

/* ---- Request bodies ---- */

export const registerBody = z
  .object({
    full_name: fullNameField,
    email: emailField.optional(),
    phone: phoneField.optional(),
    password: passwordField,
    language: languageField.optional(),
    /**
     * Version of the terms the person accepted (GET /public/config terms_version). Missing:
     * 400 TERMS_VERSION_REQUIRED; not the current version: 409 TERMS_VERSION_OUTDATED.
     */
    terms_version: termsVersionField.optional(),
    accept_terms: z.literal(true, 'You must accept the terms of service'),
    accept_privacy: z.literal(true, 'You must accept the privacy policy'),
    marketing_opt_in: z.boolean().optional(),
  })
  .strict()
  .refine(emailOrPhone.check, emailOrPhone.message);
export type RegisterBody = z.infer<typeof registerBody>;

export const loginBody = z
  .object({
    email: emailField.optional(),
    phone: phoneField.optional(),
    password: z.string().min(1, 'Password is required').max(256),
  })
  .strict()
  .refine(exactlyOneOfEmailOrPhone.check, exactlyOneOfEmailOrPhone.message);
export type LoginBody = z.infer<typeof loginBody>;

export const googleBody = z
  .object({
    id_token: z.string().min(1).max(4096),
    // Needed only when the Google account is new to us (creates a client account).
    terms_version: termsVersionField.optional(),
    accept_terms: z.literal(true).optional(),
    accept_privacy: z.literal(true).optional(),
    marketing_opt_in: z.boolean().optional(),
  })
  .strict();
export type GoogleBody = z.infer<typeof googleBody>;

export const refreshBody = z.object({ refresh_token: tokenField }).strict();
export type RefreshBody = z.infer<typeof refreshBody>;

export const emptyBody = z.object({}).strict();

/**
 * POST /auth/verify-email/resend. Signed in: no body (the account's own address). Signed out:
 * the email address; the answer is the same whether or not an account exists.
 */
export const resendVerificationBody = z.object({ email: emailField.optional() }).strict();
export type ResendVerificationBody = z.infer<typeof resendVerificationBody>;

export const verifyEmailBody = z.object({ token: tokenField }).strict();
export type VerifyEmailBody = z.infer<typeof verifyEmailBody>;

export const passwordForgotBody = z
  .object({ email: emailField.optional(), phone: phoneField.optional() })
  .strict()
  .refine(exactlyOneOfEmailOrPhone.check, exactlyOneOfEmailOrPhone.message);
export type PasswordForgotBody = z.infer<typeof passwordForgotBody>;

export const passwordResetBody = z.object({ token: tokenField, password: passwordField }).strict();
export type PasswordResetBody = z.infer<typeof passwordResetBody>;

export const acceptInvitationBody = z
  .object({ token: tokenField, password: passwordField, full_name: fullNameField.optional() })
  .strict();
export type AcceptInvitationBody = z.infer<typeof acceptInvitationBody>;

/** POST /auth/invitations/check: the token travels in the body, never in a URL. */
export const checkInvitationBody = z.object({ token: tokenField }).strict();
export type CheckInvitationBody = z.infer<typeof checkInvitationBody>;

/* ---- Responses ---- */

export interface UserResponse {
  id: string;
  email: string | null;
  phone: string | null;
  full_name: string;
  display_name: string | null;
  user_type: string;
  status: string;
  language: string;
  timezone: string;
  email_verified: boolean;
  phone_verified: boolean;
  two_factor_enabled: boolean;
  marketing_opt_in: boolean;
  avatar_file_id: string | null;
  last_login_at: string | null;
  created_at: string;
}

/** POST /auth/invitations/check. No token, hash or id. */
export interface InvitationCheckResponse {
  email: string | null;
  full_name: string;
  user_type: UserType;
  role: { slug: string; name: string } | null;
  organisation: { name: string } | null;
  invited_by: { full_name: string } | null;
  expires_at: string;
  /** True only when the account has no name yet: send full_name with accept. */
  name_required: boolean;
}

export interface TokenResponse {
  token_type: 'Bearer';
  access_token: string;
  /** Seconds until the access token expires. */
  expires_in: number;
  refresh_token: string;
  refresh_token_expires_at: string;
  user: UserResponse;
}
