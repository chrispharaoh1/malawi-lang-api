import type { Prisma } from '@prisma/client';
import { tokenService } from '../modules/auth/token.service.js';
import { invitationRepository } from './invitation.repository.js';
import { notificationService } from './notification.service.js';

/** Days an invitation link works. */
export const INVITE_DAYS = 7;

export interface Invitee {
  id: string;
  full_name: string;
  email: string | null;
  phone: string | null;
  language: string;
}

/**
 * Invitations for accounts created by staff (POST /admin/clients, POST /admin/users/invite,
 * and resending from POST /admin/users/{id}/reset-password). The person sets a password with
 * the existing POST /auth/invitations/accept. Only the token's hash is stored.
 */
export const invitationService = {
  /** Creates the invite token inside the caller's transaction; returns the raw token. */
  async createToken(tx: Prisma.TransactionClient, userId: string) {
    const token = tokenService.generateOpaqueToken();
    const expiresAt = new Date(Date.now() + INVITE_DAYS * 86_400_000);
    await invitationRepository.createInviteToken(tx, {
      userId,
      hash: tokenService.hash('invite', token),
      expiresAt,
    });
    return { token, expiresAt };
  },

  /** Sends the invitation (email, or SMS when there is no email), after the commit. */
  async send(invitee: Invitee, token: string, invitedById: string) {
    const inviter = await invitationRepository.inviterName(invitedById);
    notificationService.sendInvitation({
      email: invitee.email,
      phone: invitee.phone,
      name: invitee.full_name,
      token,
      invitedBy: inviter?.full_name,
      language: invitee.language,
    });
  },

  /** What the API answers about the invitation (never the token). */
  summary(invitee: Pick<Invitee, 'email'>, expiresAt: Date) {
    return { sent_by: invitee.email ? 'email' : 'sms', expires_at: expiresAt.toISOString() };
  },
};
