import { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma.js';

/** Columns we read for a user. password_hash is included for login only and never returned. */
const userSelect = {
  id: true,
  email: true,
  phone: true,
  password_hash: true,
  full_name: true,
  display_name: true,
  avatar_file_id: true,
  user_type: true,
  status: true,
  language: true,
  timezone: true,
  email_verified_at: true,
  phone_verified_at: true,
  two_factor_enabled: true,
  google_sub: true,
  marketing_opt_in: true,
  last_login_at: true,
  failed_login_count: true,
  locked_until: true,
  created_at: true,
  deleted_at: true,
} satisfies Prisma.usersSelect;

export type UserRecord = Prisma.usersGetPayload<{ select: typeof userSelect }>;

export type AuthTokenType = 'verify_email' | 'reset_password' | 'invite';
export type ConsentType = 'terms' | 'privacy' | 'marketing';

export interface NewSession {
  userId: string;
  refreshTokenHash: string;
  expiresAt: Date;
  ipAddress: string | null;
  userAgent: string | null;
}

export interface NewConsent {
  type: ConsentType;
  version: string | null;
  ipAddress: string | null;
  evidence: Record<string, string | null>;
}

/** Links a consent to legal_documents when a document with that type and version exists. */
async function findLegalDocumentId(
  tx: Prisma.TransactionClient,
  type: ConsentType,
  version: string | null,
): Promise<string | null> {
  if (!version || type === 'marketing') return null;
  const doc = await tx.legal_documents.findUnique({
    where: { doc_type_version: { doc_type: type, version } },
    select: { id: true },
  });
  return doc?.id ?? null;
}

async function insertConsents(
  tx: Prisma.TransactionClient,
  userId: string,
  consents: readonly NewConsent[],
): Promise<void> {
  for (const consent of consents) {
    // consent_records is append-only: insert only.
    await tx.consent_records.create({
      data: {
        user_id: userId,
        consent_type: consent.type,
        granted: true,
        document_id: await findLegalDocumentId(tx, consent.type, consent.version),
        ip_address: consent.ipAddress,
        evidence: { ...consent.evidence, version: consent.version },
      },
    });
  }
}

const sessionData = (s: NewSession) => ({
  user_id: s.userId,
  refresh_token_hash: s.refreshTokenHash,
  expires_at: s.expiresAt,
  ip_address: s.ipAddress,
  user_agent: s.userAgent,
  last_seen_at: new Date(),
});

export const authRepository = {
  /** Version of the terms in force today (is_current and effective), or null when none. */
  async currentTermsVersion(today: Date): Promise<string | null> {
    const doc = await prisma.legal_documents.findFirst({
      where: { doc_type: 'terms', is_current: true, effective_from: { lte: today } },
      select: { version: true },
      orderBy: [{ effective_from: 'desc' }, { created_at: 'desc' }],
    });
    return doc?.version ?? null;
  },

  /* ---- Users ---- */

  findUserById(id: string): Promise<UserRecord | null> {
    return prisma.users.findUnique({ where: { id }, select: userSelect });
  },

  /** users.email is citext, so this match is case-insensitive. */
  findUserByEmail(email: string): Promise<UserRecord | null> {
    return prisma.users.findUnique({ where: { email }, select: userSelect });
  },

  findUserByPhone(phone: string): Promise<UserRecord | null> {
    return prisma.users.findUnique({ where: { phone }, select: userSelect });
  },

  findUserByGoogleSub(googleSub: string): Promise<UserRecord | null> {
    return prisma.users.findUnique({ where: { google_sub: googleSub }, select: userSelect });
  },

  async emailOrPhoneTaken(
    email: string | undefined,
    phone: string | undefined,
  ): Promise<{ email: boolean; phone: boolean }> {
    const [byEmail, byPhone] = await Promise.all([
      email ? prisma.users.count({ where: { email } }) : 0,
      phone ? prisma.users.count({ where: { phone } }) : 0,
    ]);
    return { email: byEmail > 0, phone: byPhone > 0 };
  },

  /**
   * Creates a client with the client role, consents, an optional verify_email token and a
   * first session, all in one transaction.
   */
  createClientAccount(input: {
    user: {
      email: string | null;
      phone: string | null;
      passwordHash: string | null;
      fullName: string;
      language?: string;
      marketingOptIn: boolean;
      googleSub?: string;
      emailVerifiedAt?: Date;
    };
    consents: NewConsent[];
    verifyEmailToken: { hash: string; expiresAt: Date } | null;
    session: Omit<NewSession, 'userId'>;
  }): Promise<{ user: UserRecord; sessionId: string }> {
    return prisma.$transaction(async (tx) => {
      const role = await tx.roles.findUniqueOrThrow({
        where: { slug: 'client' },
        select: { id: true },
      });
      const user = await tx.users.create({
        data: {
          email: input.user.email,
          phone: input.user.phone,
          password_hash: input.user.passwordHash,
          full_name: input.user.fullName,
          user_type: 'client',
          status: 'active',
          marketing_opt_in: input.user.marketingOptIn,
          google_sub: input.user.googleSub ?? null,
          email_verified_at: input.user.emailVerifiedAt ?? null,
          last_login_at: new Date(),
          ...(input.user.language && { language: input.user.language }),
        },
        select: userSelect,
      });
      await tx.user_roles.create({ data: { user_id: user.id, role_id: role.id } });
      await insertConsents(tx, user.id, input.consents);
      if (input.verifyEmailToken) {
        await tx.auth_tokens.create({
          data: {
            user_id: user.id,
            token_type: 'verify_email',
            token_hash: input.verifyEmailToken.hash,
            expires_at: input.verifyEmailToken.expiresAt,
          },
        });
      }
      const session = await tx.user_sessions.create({
        data: sessionData({ ...input.session, userId: user.id }),
        select: { id: true },
      });
      return { user, sessionId: session.id };
    });
  },

  /* ---- Sign-in bookkeeping ---- */

  async recordLoginAttempt(attempt: {
    identifier: string;
    userId: string | null;
    ipAddress: string | null;
    succeeded: boolean;
    failureReason: string | null;
  }): Promise<void> {
    await prisma.login_attempts.create({
      data: {
        identifier: attempt.identifier.slice(0, 190),
        user_id: attempt.userId,
        ip_address: attempt.ipAddress,
        succeeded: attempt.succeeded,
        failure_reason: attempt.failureReason,
      },
    });
  },

  /** Adds one failed attempt (starting again from 1 if `restart`) and returns the new count. */
  async incrementFailedLogins(userId: string, restart: boolean): Promise<number> {
    const user = await prisma.users.update({
      where: { id: userId },
      data: restart
        ? { failed_login_count: 1, locked_until: null }
        : { failed_login_count: { increment: 1 } },
      select: { failed_login_count: true },
    });
    return user.failed_login_count;
  },

  async lockUser(userId: string, until: Date): Promise<void> {
    await prisma.users.update({ where: { id: userId }, data: { locked_until: until } });
  },

  async markLoginSuccess(userId: string, extra: { googleSub?: string; emailVerified?: boolean }) {
    await prisma.users.update({
      where: { id: userId },
      data: {
        failed_login_count: 0,
        locked_until: null,
        last_login_at: new Date(),
        ...(extra.googleSub && { google_sub: extra.googleSub }),
        ...(extra.emailVerified && { email_verified_at: new Date() }),
      },
    });
  },

  /* ---- Sessions ---- */

  async createSession(session: NewSession): Promise<string> {
    const row = await prisma.user_sessions.create({
      data: sessionData(session),
      select: { id: true },
    });
    return row.id;
  },

  findActiveSessionByRefreshHash(hash: string) {
    return prisma.user_sessions.findFirst({
      where: { refresh_token_hash: hash, revoked_at: null, expires_at: { gt: new Date() } },
      select: { id: true, user_id: true },
    });
  },

  findActiveSession(sessionId: string, userId: string) {
    return prisma.user_sessions.findFirst({
      where: { id: sessionId, user_id: userId, revoked_at: null, expires_at: { gt: new Date() } },
      select: { id: true },
    });
  },

  /**
   * Replaces the refresh token hash only if it is still the old one, so two concurrent
   * refreshes with the same token cannot both succeed. Returns false if it was already used.
   */
  async rotateSession(input: {
    sessionId: string;
    oldHash: string;
    newHash: string;
    expiresAt: Date;
    ipAddress: string | null;
    userAgent: string | null;
  }): Promise<boolean> {
    const result = await prisma.user_sessions.updateMany({
      where: { id: input.sessionId, refresh_token_hash: input.oldHash, revoked_at: null },
      data: {
        refresh_token_hash: input.newHash,
        expires_at: input.expiresAt,
        last_seen_at: new Date(),
        ip_address: input.ipAddress,
        user_agent: input.userAgent,
      },
    });
    return result.count === 1;
  },

  async revokeSession(sessionId: string, userId: string): Promise<void> {
    await prisma.user_sessions.updateMany({
      where: { id: sessionId, user_id: userId, revoked_at: null },
      data: { revoked_at: new Date() },
    });
  },

  async revokeAllSessions(userId: string, exceptSessionId?: string): Promise<number> {
    const result = await prisma.user_sessions.updateMany({
      where: {
        user_id: userId,
        revoked_at: null,
        ...(exceptSessionId && { id: { not: exceptSessionId } }),
      },
      data: { revoked_at: new Date() },
    });
    return result.count;
  },

  /* ---- Roles, permissions, organisation ---- */

  async findActiveRoleSlugs(userId: string): Promise<string[]> {
    const rows = await prisma.user_roles.findMany({
      where: { user_id: userId, OR: [{ expires_at: null }, { expires_at: { gt: new Date() } }] },
      select: { roles: { select: { slug: true, sort_order: true } } },
    });
    return rows
      .map((r) => r.roles)
      .sort((a, b) => a.sort_order - b.sort_order)
      .map((r) => r.slug);
  },

  /** From the v_user_permissions view (user_id, permission, scope); it skips expired roles. */
  findPermissions(userId: string): Promise<{ permission: string; scope: string }[]> {
    return prisma.$queryRaw<{ permission: string; scope: string }[]>`
      SELECT permission, scope FROM v_user_permissions WHERE user_id = ${userId}::uuid`;
  },

  findActiveOrganisationId(userId: string): Promise<{ organisation_id: string } | null> {
    return prisma.organisation_members.findFirst({
      where: { user_id: userId, status: 'active', organisations: { deleted_at: null } },
      orderBy: { joined_at: 'asc' },
      select: { organisation_id: true },
    });
  },

  /* ---- One-time tokens (auth_tokens) ---- */

  async createAuthToken(input: {
    userId: string;
    type: AuthTokenType;
    hash: string;
    expiresAt: Date;
    /** Marks the user's earlier unused tokens of this type as used, so only the newest works. */
    replacePrevious: boolean;
  }): Promise<void> {
    await prisma.$transaction(async (tx) => {
      if (input.replacePrevious) {
        await tx.auth_tokens.updateMany({
          where: { user_id: input.userId, token_type: input.type, used_at: null },
          data: { used_at: new Date() },
        });
      }
      await tx.auth_tokens.create({
        data: {
          user_id: input.userId,
          token_type: input.type,
          token_hash: input.hash,
          expires_at: input.expiresAt,
        },
      });
    });
  },

  /**
   * Marks a valid, unused, unexpired token as used and returns its user id, or null.
   * The conditional update makes each token single-use even under concurrent requests.
   */
  async consumeAuthToken(
    tx: Prisma.TransactionClient,
    type: AuthTokenType,
    hash: string,
  ): Promise<string | null> {
    const token = await tx.auth_tokens.findUnique({
      where: { token_hash: hash },
      select: { id: true, user_id: true, token_type: true, used_at: true, expires_at: true },
    });
    if (!token || token.token_type !== type || token.used_at || token.expires_at <= new Date()) {
      return null;
    }
    const updated = await tx.auth_tokens.updateMany({
      where: { id: token.id, used_at: null },
      data: { used_at: new Date() },
    });
    return updated.count === 1 ? token.user_id : null;
  },

  /** Verify email: consume the token and set email_verified_at. Returns the user id or null. */
  verifyEmailWithToken(hash: string): Promise<string | null> {
    return prisma.$transaction(async (tx) => {
      const userId = await authRepository.consumeAuthToken(tx, 'verify_email', hash);
      if (!userId) return null;
      await tx.users.update({ where: { id: userId }, data: { email_verified_at: new Date() } });
      return userId;
    });
  },

  /** Reset password: consume the token, set the hash, clear lockout, end every session. */
  resetPasswordWithToken(hash: string, passwordHash: string): Promise<string | null> {
    return prisma.$transaction(async (tx) => {
      const userId = await authRepository.consumeAuthToken(tx, 'reset_password', hash);
      if (!userId) return null;
      await tx.users.update({
        where: { id: userId },
        data: { password_hash: passwordHash, failed_login_count: 0, locked_until: null },
      });
      await tx.user_sessions.updateMany({
        where: { user_id: userId, revoked_at: null },
        data: { revoked_at: new Date() },
      });
      return userId;
    });
  },

  /**
   * An invite token with what POST /auth/invitations/check shows and what tells its problems
   * apart (used, expired, account state). The inviter is the person who added the
   * organisation membership, else who gave the first role. Null for an unknown token.
   */
  findInvitation(hash: string) {
    return prisma.auth_tokens.findFirst({
      where: { token_hash: hash, token_type: 'invite' },
      select: {
        expires_at: true,
        used_at: true,
        users: {
          select: {
            email: true,
            phone: true,
            full_name: true,
            user_type: true,
            status: true,
            deleted_at: true,
            user_roles_user_roles_user_idTousers: {
              select: {
                roles: { select: { slug: true, name: true } },
                users_user_roles_assigned_byTousers: { select: { full_name: true } },
              },
              orderBy: [{ assigned_at: 'asc' }, { role_id: 'asc' }],
              take: 1,
            },
            organisation_members_organisation_members_user_idTousers: {
              where: { status: { in: ['invited', 'active'] } },
              select: {
                organisations: { select: { name: true } },
                users_organisation_members_invited_byTousers: { select: { full_name: true } },
              },
              orderBy: { created_at: 'asc' },
              take: 1,
            },
          },
        },
      },
    });
  },

  /**
   * Accept an invitation: consume the token, activate an invited user with their password,
   * activate pending organisation memberships, and open a session.
   * Returns null if the token is not valid or the user is not in "invited" status.
   */
  acceptInvitationWithToken(input: {
    hash: string;
    passwordHash: string;
    fullName?: string;
    session: Omit<NewSession, 'userId'>;
  }): Promise<{ user: UserRecord; sessionId: string } | null> {
    return prisma
      .$transaction(async (tx) => {
        const userId = await authRepository.consumeAuthToken(tx, 'invite', input.hash);
        if (!userId) return null;
        const current = await tx.users.findUnique({
          where: { id: userId },
          select: { status: true, email: true, email_verified_at: true },
        });
        // Not invited any more: roll back, so the token stays as it was.
        if (current?.status !== 'invited') throw new NotInvited();

        const now = new Date();
        const user = await tx.users.update({
          where: { id: userId },
          data: {
            password_hash: input.passwordHash,
            status: 'active',
            last_login_at: now,
            failed_login_count: 0,
            locked_until: null,
            ...(input.fullName && { full_name: input.fullName }),
            // The invitation was delivered to this address, which proves it.
            ...(current.email && !current.email_verified_at && { email_verified_at: now }),
          },
          select: userSelect,
        });
        await tx.organisation_members.updateMany({
          where: { user_id: userId, status: 'invited' },
          data: { status: 'active', joined_at: now },
        });
        const session = await tx.user_sessions.create({
          data: sessionData({ ...input.session, userId }),
          select: { id: true },
        });
        return { user, sessionId: session.id };
      })
      .catch((err: unknown) => {
        if (err instanceof NotInvited) return null;
        throw err;
      });
  },
};

/** Thrown inside the accept transaction to roll it back (the account is not "invited"). */
class NotInvited extends Error {}

export const isUniqueViolation = (err: unknown): boolean =>
  err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';
