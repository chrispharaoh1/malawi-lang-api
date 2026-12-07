import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma.js';

/** idempotency_keys: one row per user, endpoint (scope) and key. */
export const idempotencyRepository = {
  find(userId: string, scope: string, keyHash: string) {
    return prisma.idempotency_keys.findUnique({
      where: {
        user_id_scope_key_hash: { user_id: userId, scope, key_hash: keyHash },
      },
      select: {
        id: true,
        request_hash: true,
        status: true,
        response_status: true,
        response_body: true,
        expires_at: true,
      },
    });
  },

  /** Claims the key: the new row's id, or null when a row already exists (unique violation). */
  async claim(data: {
    userId: string;
    scope: string;
    keyHash: string;
    requestHash: string;
    expiresAt: Date;
  }): Promise<string | null> {
    try {
      const row = await prisma.idempotency_keys.create({
        data: {
          user_id: data.userId,
          scope: data.scope,
          key_hash: data.keyHash,
          request_hash: data.requestHash,
          expires_at: data.expiresAt,
        },
        select: { id: true },
      });
      return row.id;
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        return null;
      }
      throw err;
    }
  },

  complete(id: string, status: number, body: Prisma.InputJsonValue) {
    return prisma.idempotency_keys.update({
      where: { id },
      data: { status: 'completed', response_status: status, response_body: body },
      select: { id: true },
    });
  },

  release(id: string) {
    return prisma.idempotency_keys.deleteMany({ where: { id } });
  },

  /** An expired row (any status) for this key, so the key can be used again. */
  removeExpired(id: string, now: Date) {
    return prisma.idempotency_keys.deleteMany({ where: { id, expires_at: { lt: now } } });
  },

  /** Housekeeping: rows past expiry. */
  async purgeExpired(now: Date): Promise<number> {
    const result = await prisma.idempotency_keys.deleteMany({ where: { expires_at: { lt: now } } });
    return result.count;
  },
};
