import type { RequestHandler } from 'express';
import { ipKeyGenerator, rateLimit } from 'express-rate-limit';
import { RateLimitError } from '../common/errors.js';
import { env, isTest } from '../config/env.js';
import { RATE_LIMITS, signInLimits } from '../config/rate-limits.js';

interface LimiterOptions {
  /** Requests allowed per window. */
  limit: number;
  windowMs: number;
  /** Count per signed-in user instead of per IP (put the limiter after authenticate). */
  perUser?: boolean;
  /** Count per account: the "email" of the JSON body (lower-cased); per IP without one. */
  perAccount?: boolean;
  /** Limiters are off under NODE_ENV=test unless this is set (used by the limiter's own test). */
  enabledInTests?: boolean;
}

/**
 * Rate limiter answering 429 in the standard error shape.
 *
 * Uses the default in-memory store: counts are per process and reset on restart.
 * TODO: replace with a Redis store (rate-limit-redis) once Redis is available, so limits
 * hold across several API instances.
 */
export function createRateLimiter(options: LimiterOptions): RequestHandler {
  return rateLimit({
    windowMs: options.windowMs,
    limit: options.limit,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    skip: () => isTest && !options.enabledInTests,
    keyGenerator: (req) => {
      if (options.perUser && req.user) return `user:${req.user.id}`;
      const email = (req.body as { email?: unknown } | undefined)?.email;
      if (options.perAccount && typeof email === 'string' && email.trim()) {
        return `account:${email.trim().toLowerCase().slice(0, 254)}`;
      }
      return ipKeyGenerator(req.ip ?? 'unknown');
    },
    handler: (_req, _res, next) => {
      next(new RateLimitError());
    },
  });
}

/** Limits: src/config/rate-limits.ts. */
const L = RATE_LIMITS;

/** Sign-in limits may be raised outside production (SIGN_IN_RATE_LIMIT_* variables). */
const signIn = signInLimits(env);
export const signInLimiter = createRateLimiter(signIn.signIn);
export const signInAccountLimiter = createRateLimiter({
  ...signIn.signInPerAccount,
  perAccount: true,
});
export const registerLimiter = createRateLimiter(L.register);
export const passwordForgotLimiter = createRateLimiter(L.passwordForgot);
export const passwordForgotAccountLimiter = createRateLimiter({
  ...L.passwordForgotPerAccount,
  perAccount: true,
});
export const passwordResetLimiter = createRateLimiter(L.passwordReset);
export const verifyEmailLimiter = createRateLimiter(L.verifyEmail);
export const resendVerificationLimiter = createRateLimiter({
  ...L.resendVerification,
  perUser: true,
});
/** Signed-out resend (by email address): per IP and per account. */
export const resendVerificationPublicLimiter = createRateLimiter(L.resendVerificationPublic);
export const resendVerificationAccountLimiter = createRateLimiter({
  ...L.resendVerificationPerAccount,
  perAccount: true,
});
export const refreshLimiter = createRateLimiter(L.refresh);
export const invitationAcceptLimiter = createRateLimiter(L.invitationAccept);
export const invitationCheckLimiter = createRateLimiter(L.invitationCheck);
/** Template test sends, per staff member (after authenticate). */
export const templateTestLimiter = createRateLimiter({ ...L.templateTest, perUser: true });

/**
 * Public form POSTs and public uploads. Also on in tests, so the limit itself can be tested;
 * tests send a different X-Forwarded-For per request.
 */
export const publicFormLimiter = createRateLimiter({ ...L.publicForm, enabledInTests: true });
export const publicUploadLimiter = createRateLimiter({ ...L.publicUpload, enabledInTests: true });

export const uploadLimiter = createRateLimiter({ ...L.upload, perUser: true });
export const quoteRequestLimiter = createRateLimiter({ ...L.quoteRequest, perUser: true });
/** Also on in tests (counted per user, so other tests are not affected). */
export const messageLimiter = createRateLimiter({
  ...L.message,
  perUser: true,
  enabledInTests: true,
});
export const contentWriteLimiter = createRateLimiter({ ...L.contentWrite, perUser: true });
export const webhookLimiter = createRateLimiter(L.webhook);
