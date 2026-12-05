/*
 * Every rate limit and the login lockout in one place. Per IP unless marked "per user" (the
 * signed-in user) or "per account" (the email address in the request body, so one account
 * cannot be attacked from many addresses). Limiters answer 429 RATE_LIMITED.
 * OTP limits (phone verification, two-factor) come with those Phase 2 endpoints.
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

export interface RateLimit {
  limit: number;
  windowMs: number;
}

export const RATE_LIMITS = {
  /** POST /auth/login and /auth/google. */
  signIn: { limit: 10, windowMs: MINUTE },
  /** POST /auth/login, per account (any IP). */
  signInPerAccount: { limit: 20, windowMs: 15 * MINUTE },
  /** POST /auth/register. */
  register: { limit: 5, windowMs: MINUTE },
  /** POST /auth/password/forgot. */
  passwordForgot: { limit: 5, windowMs: MINUTE },
  /** POST /auth/password/forgot, per account: at most 3 reset emails an hour. */
  passwordForgotPerAccount: { limit: 3, windowMs: HOUR },
  /** POST /auth/password/reset (guessing tokens). */
  passwordReset: { limit: 10, windowMs: MINUTE },
  /** POST /auth/verify-email (guessing tokens). */
  verifyEmail: { limit: 10, windowMs: MINUTE },
  /** POST /auth/verify-email/resend, per user. */
  resendVerification: { limit: 3, windowMs: 15 * MINUTE },
  /** POST /auth/refresh. */
  refresh: { limit: 30, windowMs: MINUTE },
  /** POST /auth/invitations/accept (guessing tokens). */
  invitationAccept: { limit: 10, windowMs: MINUTE },
  /** Public form POSTs (enquiries, quote requests, auditions, casting). */
  publicForm: { limit: 5, windowMs: MINUTE },
  /** POST /public/uploads. */
  publicUpload: { limit: 5, windowMs: MINUTE },
  /** Signed-in uploads (start, part URLs, complete), per user. */
  upload: { limit: 120, windowMs: MINUTE },
  /** POST /projects/{id}/quote-requests, per user. */
  quoteRequest: { limit: 5, windowMs: MINUTE },
  /** Messages and support replies, per user. */
  message: { limit: 30, windowMs: MINUTE },
  /** CMS and voice artist writes, per staff member. */
  contentWrite: { limit: 120, windowMs: MINUTE },
  /** POST /webhooks/payments/{provider}. */
  webhook: { limit: 300, windowMs: MINUTE },
} as const satisfies Record<string, RateLimit>;

/** Failed passwords in a row before the account is locked, and for how long. */
export const LOGIN_LOCKOUT = { maxFailures: 10, lockMinutes: 15 } as const;
