import type { RequestHandler } from 'express';
import { AppError } from '../common/errors.js';
import { requireUser } from '../common/request.js';
import { logger } from '../lib/logger.js';
import { idempotencyService } from '../services/idempotency.service.js';

/** 8 to 64 visible ASCII characters (a UUID is a good choice), as for payments. */
const VALID_KEY = /^[\x21-\x7e]{8,64}$/;

/** Marks the handlers optionalIdempotency() makes (read by the API reference generator). */
export const OPTIONAL_IDEMPOTENCY = Symbol.for('malawi-lang-api.optionalIdempotency');

/**
 * Optional Idempotency-Key support (services/idempotency.service.ts) for one endpoint.
 * `scope` names the endpoint (e.g. "POST /projects/{projectId}/submit"); path parameters and
 * the validated body make up the request that must match on a retry. Put it after
 * authenticate and validate, so invalid requests never use a key.
 */
export function optionalIdempotency(scope: string): RequestHandler {
  const handler: RequestHandler = async (req, res, next) => {
    const key = req.get('Idempotency-Key');
    if (key === undefined) {
      next();
      return;
    }
    if (!VALID_KEY.test(key)) {
      throw new AppError(
        400,
        'IDEMPOTENCY_KEY_INVALID',
        'Send an Idempotency-Key header of 8 to 64 characters (for example a UUID), or none',
      );
    }
    const start = await idempotencyService.begin({
      userId: requireUser(req).id,
      scope,
      key,
      request: { params: req.params, body: req.body as unknown },
    });
    if (start.type === 'replay') {
      res.setHeader('Idempotent-Replayed', 'true');
      res.status(start.status).json(start.body);
      return;
    }

    // Store the first successful answer before it is sent; forget the key on errors.
    const send = res.json.bind(res);
    let settled = false;
    res.json = (body: unknown) => {
      if (settled) return send(body);
      settled = true;
      const ok = res.statusCode >= 200 && res.statusCode < 300;
      const work = ok
        ? idempotencyService.complete(start.id, res.statusCode, body)
        : idempotencyService.release(start.id);
      void work
        .catch((err: unknown) =>
          logger.warn(
            { event: 'idempotency.store_failed', scope, error: (err as Error).message },
            'Could not store the Idempotency-Key result',
          ),
        )
        .finally(() => send(body));
      return res;
    };
    res.on('close', () => {
      if (!settled) {
        settled = true;
        void idempotencyService.release(start.id).catch(() => undefined);
      }
    });
    next();
  };
  Object.defineProperty(handler, OPTIONAL_IDEMPOTENCY, { value: scope });
  return handler;
}
