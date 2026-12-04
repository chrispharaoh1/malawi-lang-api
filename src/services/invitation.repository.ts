import type { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma.js';

type Tx = Prisma.TransactionClient;

export const invitationRepository = {
  /** Stores a new invite token (hash only); earlier unused invite tokens stop working. */
  async createInviteToken(
    tx: Tx,
    input: { userId: string; hash: string; expiresAt: Date },
  ): Promise<void> {
    await tx.auth_tokens.updateMany({
      where: { user_id: input.userId, token_type: 'invite', used_at: null },
      data: { used_at: new Date() },
    });
    await tx.auth_tokens.create({
      data: {
        user_id: input.userId,
        token_type: 'invite',
        token_hash: input.hash,
        expires_at: input.expiresAt,
      },
    });
  },

  inviterName(userId: string) {
    return prisma.users.findUnique({ where: { id: userId }, select: { full_name: true } });
  },
};
