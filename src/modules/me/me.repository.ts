import type { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma.js';
import { authRepository, type UserRecord } from '../auth/auth.repository.js';

const consentSelect = {
  id: true,
  consent_type: true,
  granted: true,
  document_id: true,
  project_id: true,
  evidence: true,
  granted_at: true,
  withdrawn_at: true,
  created_at: true,
} satisfies Prisma.consent_recordsSelect;

export type ConsentRecord = Prisma.consent_recordsGetPayload<{ select: typeof consentSelect }>;

export const meRepository = {
  findUser(userId: string): Promise<UserRecord | null> {
    return authRepository.findUserById(userId);
  },

  findOrganisation(userId: string) {
    return prisma.organisation_members.findFirst({
      where: { user_id: userId, status: 'active', organisations: { deleted_at: null } },
      orderBy: { joined_at: 'asc' },
      select: { org_role: true, organisations: { select: { id: true, name: true } } },
    });
  },

  countUnreadNotifications(userId: string): Promise<number> {
    return prisma.notifications.count({ where: { user_id: userId, is_read: false } });
  },

  /**
   * Points users.avatar_file_id at `fileId` (null removes it) and soft-deletes the previous
   * avatar file, in one transaction. Returns the previous avatar's storage key, if any.
   */
  async replaceAvatar(userId: string, fileId: string | null): Promise<string | null> {
    return prisma.$transaction(async (tx) => {
      const user = await tx.users.findUniqueOrThrow({
        where: { id: userId },
        select: { avatar_file_id: true },
      });
      await tx.users.update({ where: { id: userId }, data: { avatar_file_id: fileId } });
      if (!user.avatar_file_id || user.avatar_file_id === fileId) return null;
      const old = await tx.files.update({
        where: { id: user.avatar_file_id },
        data: { deleted_at: new Date() },
        select: { storage_key: true },
      });
      return old.storage_key;
    });
  },

  async updateProfile(userId: string, data: Prisma.usersUpdateInput): Promise<UserRecord> {
    await prisma.users.update({ where: { id: userId }, data });
    return (await authRepository.findUserById(userId))!;
  },

  /** Sets the new hash and ends every other session of the user, in one transaction. */
  async changePassword(userId: string, passwordHash: string, keepSessionId: string) {
    await prisma.$transaction([
      prisma.users.update({
        where: { id: userId },
        data: { password_hash: passwordHash, failed_login_count: 0, locked_until: null },
      }),
      prisma.user_sessions.updateMany({
        where: { user_id: userId, revoked_at: null, id: { not: keepSessionId } },
        data: { revoked_at: new Date() },
      }),
    ]);
  },

  /* ---- Consents (append-only: insert and read, never update or delete) ---- */

  async listConsents(
    userId: string,
    filter: { consentType?: string },
    page: { skip: number; take: number },
  ): Promise<{ rows: ConsentRecord[]; count: number }> {
    const where: Prisma.consent_recordsWhereInput = {
      user_id: userId,
      ...(filter.consentType && { consent_type: filter.consentType }),
    };
    const [rows, count] = await Promise.all([
      prisma.consent_records.findMany({
        where,
        select: consentSelect,
        orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
        ...page,
      }),
      prisma.consent_records.count({ where }),
    ]);
    return { rows, count };
  },

  findConsent(consentId: string, userId: string): Promise<ConsentRecord | null> {
    return prisma.consent_records.findFirst({
      where: { id: consentId, user_id: userId },
      select: consentSelect,
    });
  },

  /** The newest record for a consent type (and project): it decides the current state. */
  findLatestConsent(
    userId: string,
    consentType: string,
    projectId: string | null,
  ): Promise<ConsentRecord | null> {
    return prisma.consent_records.findFirst({
      where: { user_id: userId, consent_type: consentType, project_id: projectId },
      select: consentSelect,
      orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
    });
  },

  findLegalDocumentId(docType: string, version: string): Promise<{ id: string } | null> {
    return prisma.legal_documents.findFirst({
      where: { doc_type: docType, version },
      select: { id: true },
    });
  },

  /**
   * Inserts a consent record. Marketing consent also keeps users.marketing_opt_in in step.
   */
  async insertConsent(
    userId: string,
    data: {
      consentType: string;
      granted: boolean;
      documentId: string | null;
      projectId: string | null;
      ipAddress: string | null;
      evidence: Prisma.InputJsonObject;
      withdrawnAt: Date | null;
    },
  ): Promise<ConsentRecord> {
    return prisma.$transaction(async (tx) => {
      const record = await tx.consent_records.create({
        data: {
          user_id: userId,
          consent_type: data.consentType,
          granted: data.granted,
          document_id: data.documentId,
          project_id: data.projectId,
          ip_address: data.ipAddress,
          evidence: data.evidence,
          withdrawn_at: data.withdrawnAt,
        },
        select: consentSelect,
      });
      if (data.consentType === 'marketing') {
        await tx.users.update({
          where: { id: userId },
          data: { marketing_opt_in: data.granted },
        });
      }
      return record;
    });
  },
};
