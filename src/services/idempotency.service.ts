import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { AppError } from '../common/errors.js';
import { idempotencyRepository } from './idempotency.repository.js';

/*
 * Idempotency-Key for client endpoints that create or change orders (POST /projects,
 * project submit, service request create, quote accept and decline). The header is optional
 * there; payments keep their own, required key (payments.idempotency_key).
 *
 *  - First request with a key: runs normally. A successful (2xx) response is stored for 24
 *    hours; an error response is not, so the same key can be retried after fixing the cause.
 *  - Same key, same endpoint and same request (path parameters and body): the stored
 *    response is returned again, with the header Idempotent-Replayed: true. Nothing runs twice.
 *  - Same key with a different request: 422 IDEMPOTENCY_KEY_REUSED (as for payments).
 *  - Same key while the first request is still running: 409 IDEMPOTENCY_REQUEST_IN_PROGRESS.
 * Keys are per user and per endpoint, stored hashed.
 */

export const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

/** JSON with object keys sorted, so the same body in another key order hashes the same. */
function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object' && !(value instanceof Date)) {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

export type IdempotencyStart =
  | { type: 'new'; id: string }
  | { type: 'replay'; status: number; body: unknown };

export const idempotencyService = {
  async begin(input: {
    userId: string;
    scope: string;
    key: string;
    request: unknown;
    now?: Date;
  }): Promise<IdempotencyStart> {
    const now = input.now ?? new Date();
    const keyHash = sha256(`${input.userId}:${input.key}`);
    const requestHash = sha256(stableJson(input.request));
    const claim = () =>
      idempotencyRepository.claim({
        userId: input.userId,
        scope: input.scope,
        keyHash,
        requestHash,
        expiresAt: new Date(now.getTime() + IDEMPOTENCY_TTL_MS),
      });

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const id = await claim();
      if (id) return { type: 'new', id };
      const existing = await idempotencyRepository.find(input.userId, input.scope, keyHash);
      if (!existing) continue; // released meanwhile: claim again
      if (existing.expires_at < now) {
        await idempotencyRepository.removeExpired(existing.id, now);
        continue;
      }
      if (existing.request_hash !== requestHash) {
        throw new AppError(
          422,
          'IDEMPOTENCY_KEY_REUSED',
          'This Idempotency-Key was already used for a different request; use a new key',
        );
      }
      if (existing.status !== 'completed' || existing.response_status === null) {
        throw new AppError(
          409,
          'IDEMPOTENCY_REQUEST_IN_PROGRESS',
          'A request with this Idempotency-Key is still being processed; try again shortly',
        );
      }
      return { type: 'replay', status: existing.response_status, body: existing.response_body };
    }
    throw new AppError(409, 'IDEMPOTENCY_REQUEST_IN_PROGRESS', 'Please try again');
  },

  /** Stores a successful response for replays. */
  async complete(id: string, status: number, body: unknown): Promise<void> {
    const json = JSON.parse(JSON.stringify(body ?? {})) as Prisma.InputJsonValue;
    await idempotencyRepository.complete(id, status, json);
  },

  /** Forgets the key (the request failed), so a retry runs again. */
  async release(id: string): Promise<void> {
    await idempotencyRepository.release(id);
  },

  /** Housekeeping: removes keys past their 24 hours. */
  purgeExpired(now = new Date()): Promise<number> {
    return idempotencyRepository.purgeExpired(now);
  },
};
