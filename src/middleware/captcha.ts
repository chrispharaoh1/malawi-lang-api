import type { RequestHandler } from 'express';
import { AppError } from '../common/errors.js';
import { env } from '../config/env.js';
import { logger } from '../lib/logger.js';

/**
 * CAPTCHA check for public forms. Only active when CAPTCHA_SECRET is set; otherwise skipped.
 * The client sends the widget's token in the body field "captcha_token". It is verified with
 * the provider's siteverify endpoint (CAPTCHA_VERIFY_URL) and removed from the body.
 * The secret and token are never logged.
 */
export function verifyCaptcha(): RequestHandler {
  return async (req, _res, next) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const token = body.captcha_token;
    delete body.captcha_token;

    const secret = env.CAPTCHA_SECRET;
    if (!secret) {
      next();
      return;
    }
    if (typeof token !== 'string' || token.length === 0) {
      throw new AppError(400, 'CAPTCHA_REQUIRED', 'Please complete the CAPTCHA', {
        field: 'captcha_token',
      });
    }

    let success: boolean;
    try {
      const params = new URLSearchParams({ secret, response: token });
      if (req.ip) params.set('remoteip', req.ip);
      const response = await fetch(env.CAPTCHA_VERIFY_URL, {
        method: 'POST',
        body: params,
        signal: AbortSignal.timeout(5000),
      });
      const result = (await response.json()) as { success?: unknown };
      success = result.success === true;
    } catch (err) {
      logger.warn({ err: (err as Error).name }, 'CAPTCHA verification unavailable');
      throw new AppError(
        503,
        'CAPTCHA_UNAVAILABLE',
        'Could not check the CAPTCHA. Please try again.',
      );
    }
    if (!success) {
      throw new AppError(400, 'CAPTCHA_FAILED', 'The CAPTCHA check failed. Please try again.', {
        field: 'captcha_token',
      });
    }
    next();
  };
}
