import type { RequestHandler } from 'express';
import { ipKeyGenerator, rateLimit } from 'express-rate-limit';
import { RateLimitError } from '../common/errors.js';
import { isTest } from '../config/env.js';

interface LimiterOptions {
  /** Requests allowed per window. */
  limit: number;
  windowMs: number;
  /** Count per signed-in user instead of per IP (put the limiter after authenticate). */
  perUser?: boolean;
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
    keyGenerator: (req) =>
      options.perUser && req.user ? `user:${req.user.id}` : ipKeyGenerator(req.ip ?? 'unknown'),
    handler: (_req, _res, next) => {
      next(new RateLimitError());
    },
  });
}

const MINUTE = 60_000;

/** 10 sign-in attempts per minute per IP (login and Google). */
export const signInLimiter = createRateLimiter({ limit: 10, windowMs: MINUTE });

/** 5 per minute per IP: register and password-forgot. */
export const registerLimiter = createRateLimiter({ limit: 5, windowMs: MINUTE });
export const passwordForgotLimiter = createRateLimiter({ limit: 5, windowMs: MINUTE });

/**
 * 5 per minute per IP across the public form POSTs (enquiries, quote requests, auditions,
 * casting). Also on in tests, so the limit itself can be tested; tests send a different
 * X-Forwarded-For per request.
 */
export const publicFormLimiter = createRateLimiter({
  limit: 5,
  windowMs: MINUTE,
  enabledInTests: true,
});

/** 5 per minute per IP: POST /public/uploads (separate from the form limit). */
export const publicUploadLimiter = createRateLimiter({
  limit: 5,
  windowMs: MINUTE,
  enabledInTests: true,
});

/** 3 verification emails per 15 minutes per user. */
export const resendVerificationLimiter = createRateLimiter({
  limit: 3,
  windowMs: 15 * MINUTE,
  perUser: true,
});

/** 5 custom quote requests per minute per user (POST /projects/{id}/quote-requests). */
export const quoteRequestLimiter = createRateLimiter({
  limit: 5,
  windowMs: MINUTE,
  perUser: true,
});

/**
 * 30 messages per minute per user: POST /conversations/{id}/messages and support replies.
 * Also on in tests (counted per user, so other tests are not affected).
 */
export const messageLimiter = createRateLimiter({
  limit: 30,
  windowMs: MINUTE,
  perUser: true,
  enabledInTests: true,
});

/**
 * 120 writes per minute per staff member on website content and voice artists (CMS saves,
 * uploads, publishing). Generous for editing, but stops a runaway script.
 */
export const contentWriteLimiter = createRateLimiter({
  limit: 120,
  windowMs: MINUTE,
  perUser: true,
});
