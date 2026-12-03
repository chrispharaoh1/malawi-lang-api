import type { Prisma } from '@prisma/client';
import {
  AppError,
  ConflictError,
  NotFoundError,
  NotImplementedError,
  UnauthorizedError,
  ValidationError,
} from '../../common/errors.js';
import { hashPassword, verifyPassword } from '../../common/crypto.js';
import { buildPage, pageArgs, type Page } from '../../common/pagination.js';
import type { AuthUser } from '../../common/types.js';
import { isUniqueViolation } from '../auth/auth.repository.js';
import { toUserResponse, type ClientInfo } from '../auth/auth.service.js';
import type { UserResponse } from '../auth/auth.schema.js';
import { meRepository, type ConsentRecord } from './me.repository.js';
import type {
  ChangePasswordBody,
  ConsentResponse,
  ListConsentsQuery,
  MeResponse,
  PatchMeBody,
  RecordConsentBody,
} from './me.schema.js';

const DOCUMENT_CONSENTS = new Set(['terms', 'privacy']);

function toConsentResponse(record: ConsentRecord): ConsentResponse {
  const evidence = (record.evidence ?? {}) as Record<string, unknown>;
  return {
    id: record.id,
    consent_type: record.consent_type,
    granted: record.granted,
    version: typeof evidence.version === 'string' ? evidence.version : null,
    document_id: record.document_id,
    project_id: record.project_id,
    withdraws: typeof evidence.withdraws === 'string' ? evidence.withdraws : null,
    granted_at: record.granted_at.toISOString(),
    withdrawn_at: record.withdrawn_at?.toISOString() ?? null,
  };
}

async function loadUser(userId: string) {
  const user = await meRepository.findUser(userId);
  if (!user) throw new UnauthorizedError('The access token is not valid');
  return user;
}

export const meService = {
  async getMe(authUser: AuthUser): Promise<MeResponse> {
    const [user, membership, unreadNotifications] = await Promise.all([
      loadUser(authUser.id),
      meRepository.findOrganisation(authUser.id),
      meRepository.countUnreadNotifications(authUser.id),
    ]);
    return {
      ...toUserResponse(user),
      roles: authUser.roles,
      permissions: Object.entries(authUser.permissions)
        .map(([code, scope]) => ({ code, scope }))
        .sort((a, b) => a.code.localeCompare(b.code)),
      organisation: membership
        ? {
            id: membership.organisations.id,
            name: membership.organisations.name,
            org_role: membership.org_role,
          }
        : null,
      // TODO: add unread message counts when the messaging module exists.
      unread_counts: { notifications: unreadNotifications },
    };
  },

  async updateMe(authUser: AuthUser, body: PatchMeBody): Promise<UserResponse> {
    const user = await loadUser(authUser.id);
    const data: Prisma.usersUpdateInput = {};

    if (body.full_name !== undefined) data.full_name = body.full_name;
    if (body.display_name !== undefined) data.display_name = body.display_name;
    if (body.language !== undefined) data.language = body.language;
    if (body.timezone !== undefined) data.timezone = body.timezone;
    if (body.phone !== undefined && body.phone !== user.phone) {
      // CHECK ck_users_rule1: an account needs an email or a phone.
      if (body.phone === null && !user.email) {
        throw new ValidationError('Your account needs an email address or a phone number', {
          issues: [
            { path: 'phone', code: 'invalid_value', message: 'Cannot remove the only contact' },
          ],
        });
      }
      data.phone = body.phone;
      data.phone_verified_at = null; // a new number must be verified again (phase 2)
    }

    try {
      return toUserResponse(await meRepository.updateProfile(authUser.id, data));
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new ConflictError('This phone number is used by another account', {
          field: 'phone',
        });
      }
      throw err;
    }
  },

  uploadAvatar(): never {
    // TODO: build once the uploads module exists (POST /uploads flow, then link the file id).
    throw new NotImplementedError('Profile photos are not available yet');
  },

  removeAvatar(): never {
    // TODO: clear users.avatar_file_id once file handling exists.
    throw new NotImplementedError('Profile photos are not available yet');
  },

  /** Changes the password and signs out every other session (this one stays). */
  async changePassword(authUser: AuthUser, body: ChangePasswordBody): Promise<void> {
    const user = await loadUser(authUser.id);
    if (user.password_hash) {
      if (!body.current_password) {
        throw new ValidationError('Enter your current password', {
          issues: [{ path: 'current_password', code: 'required', message: 'Required' }],
        });
      }
      if (!(await verifyPassword(user.password_hash, body.current_password))) {
        throw new AppError(400, 'INVALID_CURRENT_PASSWORD', 'Your current password is incorrect');
      }
      if (body.current_password === body.new_password) {
        throw new ValidationError('The new password must be different from the current one');
      }
    }
    await meRepository.changePassword(
      authUser.id,
      await hashPassword(body.new_password),
      authUser.sessionId,
    );
  },

  /* ---- Consents ---- */

  async listConsents(
    authUser: AuthUser,
    query: ListConsentsQuery,
    url: string,
  ): Promise<Page<ConsentResponse>> {
    const { rows, count } = await meRepository.listConsents(
      authUser.id,
      { consentType: query.consent_type },
      pageArgs(query),
    );
    return buildPage(rows.map(toConsentResponse), count, query, url);
  },

  async recordConsent(
    authUser: AuthUser,
    body: RecordConsentBody,
    client: ClientInfo,
  ): Promise<ConsentResponse> {
    const version = body.version ?? null;
    const document =
      version && DOCUMENT_CONSENTS.has(body.consent_type)
        ? await meRepository.findLegalDocumentId(body.consent_type, version)
        : null;

    const record = await meRepository.insertConsent(authUser.id, {
      consentType: body.consent_type,
      granted: true,
      documentId: document?.id ?? null,
      projectId: null,
      ipAddress: client.ip,
      evidence: { source: 'me', version, user_agent: client.userAgent },
      withdrawnAt: null,
    });
    return toConsentResponse(record);
  },

  /**
   * consent_records is append-only, so withdrawing inserts a new record (granted = false,
   * withdrawn_at = now, evidence.withdraws = original id). The original is never changed.
   */
  async withdrawConsent(
    authUser: AuthUser,
    consentId: string,
    client: ClientInfo,
  ): Promise<ConsentResponse> {
    const consent = await meRepository.findConsent(consentId, authUser.id);
    if (!consent) throw new NotFoundError('Consent not found');
    if (!consent.granted) {
      throw new ConflictError('This record is itself a withdrawal');
    }

    const latest = await meRepository.findLatestConsent(
      authUser.id,
      consent.consent_type,
      consent.project_id,
    );
    if (latest && !latest.granted) {
      throw new ConflictError('This consent has already been withdrawn');
    }

    const now = new Date();
    const record = await meRepository.insertConsent(authUser.id, {
      consentType: consent.consent_type,
      granted: false,
      documentId: consent.document_id,
      projectId: consent.project_id,
      ipAddress: client.ip,
      evidence: { source: 'me', withdraws: consent.id, user_agent: client.userAgent },
      withdrawnAt: now,
    });
    return toConsentResponse(record);
  },
};
