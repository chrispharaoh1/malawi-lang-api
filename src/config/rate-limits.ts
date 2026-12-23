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
  /** POST /auth/verify-email/resend signed out (by email address), per IP. */
  resendVerificationPublic: { limit: 5, windowMs: MINUTE },
  /** POST /auth/verify-email/resend signed out, per account: at most 3 emails an hour. */
  resendVerificationPerAccount: { limit: 3, windowMs: HOUR },
  /** POST /auth/refresh. */
  refresh: { limit: 30, windowMs: MINUTE },
  /** POST /auth/invitations/accept (guessing tokens). */
  invitationAccept: { limit: 10, windowMs: MINUTE },
  /** POST /auth/invitations/check (guessing tokens). */
  invitationCheck: { limit: 10, windowMs: MINUTE },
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
  /** POST /admin/notification-templates/{id}/test, per staff member. */
  templateTest: { limit: 5, windowMs: 10 * MINUTE },
  /** POST /webhooks/payments/{provider}. */
  webhook: { limit: 300, windowMs: MINUTE },
} as const satisfies Record<string, RateLimit>;

/** Environment variables that may raise the sign-in limits outside production. */
export const SIGN_IN_LIMIT_VARIABLES = [
  'SIGN_IN_RATE_LIMIT_PER_MINUTE',
  'SIGN_IN_RATE_LIMIT_PER_ACCOUNT',
] as const;

export interface SignInLimitEnv {
  NODE_ENV: 'development' | 'test' | 'production';
  SIGN_IN_RATE_LIMIT_PER_MINUTE?: number;
  SIGN_IN_RATE_LIMIT_PER_ACCOUNT?: number;
}

/**
 * The sign-in limits in force. SIGN_IN_RATE_LIMIT_PER_MINUTE (per IP, one minute) and
 * SIGN_IN_RATE_LIMIT_PER_ACCOUNT (per account, 15 minutes) replace the defaults only when
 * NODE_ENV is development or test. In production they are ignored and listed in `ignored`,
 * so the server can warn at startup. The account lockout is never changed.
 */
export function signInLimits(env: SignInLimitEnv): {
  signIn: RateLimit;
  signInPerAccount: RateLimit;
  ignored: string[];
} {
  const allowed = env.NODE_ENV !== 'production';
  const ignored = allowed ? [] : SIGN_IN_LIMIT_VARIABLES.filter((k) => env[k] !== undefined);
  const pick = (base: RateLimit, value: number | undefined): RateLimit =>
    allowed && value !== undefined ? { ...base, limit: value } : base;
  return {
    signIn: pick(RATE_LIMITS.signIn, env.SIGN_IN_RATE_LIMIT_PER_MINUTE),
    signInPerAccount: pick(RATE_LIMITS.signInPerAccount, env.SIGN_IN_RATE_LIMIT_PER_ACCOUNT),
    ignored,
  };
}

/** Failed passwords in a row before the account is locked, and for how long. */
export const LOGIN_LOCKOUT = { maxFailures: 10, lockMinutes: 15 } as const;
