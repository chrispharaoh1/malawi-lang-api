import { isIP } from 'node:net';
import { businessToday } from '../../common/dates.js';
import { LOGIN_LOCKOUT } from '../../config/rate-limits.js';
import {
  AppError,
  ConflictError,
  ForbiddenError,
  UnauthorizedError,
  ValidationError,
} from '../../common/errors.js';
import { generateToken, hashPassword, verifyPassword } from '../../common/crypto.js';
import type { AuthUser } from '../../common/types.js';
import type { UserType } from '../../config/constants.js';
import { logger } from '../../lib/logger.js';
import { DEFAULT_LANGUAGE, type Language } from '../../middleware/language.js';
import { maintenanceModeService } from '../../services/maintenance-mode.service.js';
import { notificationService } from '../../services/notification.service.js';
import { getUserPermissions } from '../../services/permission.service.js';
import {
  authRepository,
  isUniqueViolation,
  type NewConsent,
  type UserRecord,
} from './auth.repository.js';
import type {
  AcceptInvitationBody,
  GoogleBody,
  InvitationCheckResponse,
  LoginBody,
  PasswordForgotBody,
  PasswordResetBody,
  RegisterBody,
  TokenResponse,
  UserResponse,
} from './auth.schema.js';
import { googleService } from './google.service.js';
import { tokenService } from './token.service.js';

/** From src/config/rate-limits.ts. */
export const MAX_FAILED_LOGINS = LOGIN_LOCKOUT.maxFailures;
export const LOCK_MINUTES = LOGIN_LOCKOUT.lockMinutes;
const VERIFY_EMAIL_HOURS = 24;
const RESET_PASSWORD_HOURS = 1;

/** Where a request came from; recorded on sessions, login attempts and consents. */
export interface ClientInfo {
  ip: string | null;
  userAgent: string | null;
}

export function clientInfo(ip: string | undefined, userAgent: string | undefined): ClientInfo {
  return {
    // inet columns reject anything that is not an IP address.
    ip: ip && isIP(ip) ? ip : null,
    userAgent: userAgent ? userAgent.slice(0, 500) : null,
  };
}

const invalidCredentials = () =>
  new AppError(401, 'INVALID_CREDENTIALS', 'Incorrect email, phone or password');
const invalidToken = () =>
  new AppError(400, 'INVALID_TOKEN', 'This link is invalid or has expired');

type InvitationRow = NonNullable<Awaited<ReturnType<typeof authRepository.findInvitation>>>;

/** details.action on invitation errors where the person already has an account. */
const SIGN_IN_HINT = { action: 'sign_in' } as const;

/**
 * Why an invite token cannot be used, or null when it can. Shared by check and accept so both
 * answer the same code:
 *  - 400 INVALID_TOKEN: no such invitation (unknown or mistyped token).
 *  - 409 INVITATION_REVOKED: the account was suspended or removed, or a newer invitation
 *    replaced this one (details.reason account_closed or replaced).
 *  - 409 INVITATION_ALREADY_ACCEPTED: used, and the account is active (details.action sign_in).
 *  - 409 EMAIL_ALREADY_REGISTERED: not used, but the account is already active, e.g. the
 *    person signed in with Google (details.action sign_in).
 *  - 400 INVITATION_EXPIRED: older than 7 days; staff can send a new one.
 */
function invitationProblem(row: InvitationRow | null, now = new Date()): AppError | null {
  if (!row) return invalidToken();
  const user = row.users;
  if (user.status === 'suspended' || user.status === 'deleted' || user.deleted_at) {
    return new AppError(409, 'INVITATION_REVOKED', 'This invitation was withdrawn', {
      reason: 'account_closed',
    });
  }
  if (row.used_at) {
    if (user.status === 'active') {
      return new AppError(
        409,
        'INVITATION_ALREADY_ACCEPTED',
        'This invitation was already accepted. Sign in with your email or phone and password.',
        SIGN_IN_HINT,
      );
    }
    return new AppError(
      409,
      'INVITATION_REVOKED',
      'A newer invitation was sent. Use the link in the latest message.',
      { reason: 'replaced' },
    );
  }
  if (user.status !== 'invited') {
    return new AppError(
      409,
      'EMAIL_ALREADY_REGISTERED',
      'An account with this email address already exists. Sign in instead.',
      SIGN_IN_HINT,
    );
  }
  if (row.expires_at <= now) {
    return new AppError(
      400,
      'INVITATION_EXPIRED',
      'This invitation has expired. Ask the person who invited you to send a new one.',
    );
  }
  return null;
}

// Compared against when the user does not exist, so both paths take about as long.
let dummyHashPromise: Promise<string> | null = null;
const dummyHash = () => (dummyHashPromise ??= hashPassword(generateToken(16)));

const hoursFromNow = (hours: number) => new Date(Date.now() + hours * 3_600_000);

/** Public view of a user. Never includes password_hash, google_sub or lockout counters. */
export function toUserResponse(user: UserRecord): UserResponse {
  return {
    id: user.id,
    email: user.email,
    phone: user.phone,
    full_name: user.full_name,
    display_name: user.display_name,
    user_type: user.user_type,
    status: user.status,
    language: user.language,
    timezone: user.timezone,
    email_verified: user.email_verified_at !== null,
    phone_verified: user.phone_verified_at !== null,
    two_factor_enabled: user.two_factor_enabled,
    marketing_opt_in: user.marketing_opt_in,
    avatar_file_id: user.avatar_file_id,
    last_login_at: user.last_login_at?.toISOString() ?? null,
    created_at: user.created_at.toISOString(),
  };
}

/**
 * Rejects accounts that may not sign in. Deleted users look like unknown users. Only reached
 * after the password (or Google identity) was checked, so the codes reveal nothing to a guesser:
 *  - 403 ACCOUNT_SUSPENDED: suspended by staff;
 *  - 403 INVITATION_NOT_ACCEPTED: invited, the invitation link was not used yet.
 * Wrong passwords and locked accounts stay 401 INVALID_CREDENTIALS.
 */
function assertCanSignIn(user: UserRecord): void {
  if (user.status === 'deleted' || user.deleted_at) throw invalidCredentials();
  if (user.status === 'suspended') {
    throw new AppError(
      403,
      'ACCOUNT_SUSPENDED',
      'This account has been suspended. Please contact support.',
    );
  }
  if (user.status === 'invited') {
    throw new AppError(
      403,
      'INVITATION_NOT_ACCEPTED',
      'Accept your invitation before signing in. Use the link in the invitation email.',
    );
  }
}

/**
 * The terms version sent at registration must be the one in force (legal_documents, doc_type
 * terms, is_current). When no terms are published yet, any version is accepted and recorded.
 */
async function assertCurrentTerms(version: string | undefined): Promise<string> {
  if (!version) {
    throw new AppError(
      400,
      'TERMS_VERSION_REQUIRED',
      'Send terms_version: the version of the terms you accepted',
      { field: 'terms_version' },
    );
  }
  const current = await authRepository.currentTermsVersion(businessToday());
  if (current && current !== version) {
    throw new AppError(
      409,
      'TERMS_VERSION_OUTDATED',
      'The terms have changed. Please read and accept the current version.',
      { field: 'terms_version', current_version: current },
    );
  }
  return version;
}

async function issueTokens(
  user: UserRecord,
  sessionId: string,
  refreshToken: string,
  refreshExpiresAt: Date,
): Promise<TokenResponse> {
  const roles = await authRepository.findActiveRoleSlugs(user.id);
  const access = tokenService.signAccessToken({ sub: user.id, sid: sessionId, roles });
  return {
    token_type: 'Bearer',
    access_token: access.token,
    expires_in: access.expiresIn,
    refresh_token: refreshToken,
    refresh_token_expires_at: refreshExpiresAt.toISOString(),
    user: toUserResponse(user),
  };
}

/** Opens a new session and returns tokens for it. */
async function startSession(user: UserRecord, client: ClientInfo): Promise<TokenResponse> {
  const refreshToken = tokenService.generateOpaqueToken();
  const expiresAt = tokenService.refreshTokenExpiry();
  const sessionId = await authRepository.createSession({
    userId: user.id,
    refreshTokenHash: tokenService.hash('refresh', refreshToken),
    expiresAt,
    ipAddress: client.ip,
    userAgent: client.userAgent,
  });
  return issueTokens(user, sessionId, refreshToken, expiresAt);
}

function sendVerificationEmail(
  user: { id: string; email: string; full_name: string },
  token: string,
) {
  try {
    notificationService.sendEmailVerification({
      userId: user.id,
      email: user.email,
      name: user.full_name,
      token,
    });
  } catch (err) {
    // The account exists either way; the user can ask for a new email.
    logger.error({ err, user_id: user.id }, 'Could not queue verification email');
  }
}

function registrationConsents(
  input: { termsVersion: string; marketing: boolean; source: string },
  client: ClientInfo,
): NewConsent[] {
  const evidence = { source: input.source, user_agent: client.userAgent };
  const consents: NewConsent[] = [
    { type: 'terms', version: input.termsVersion, ipAddress: client.ip, evidence },
    { type: 'privacy', version: input.termsVersion, ipAddress: client.ip, evidence },
  ];
  if (input.marketing) {
    consents.push({ type: 'marketing', version: null, ipAddress: client.ip, evidence });
  }
  return consents;
}

export const authService = {
  /* ---- Register ---- */

  async register(body: RegisterBody, client: ClientInfo): Promise<TokenResponse> {
    const termsVersion = await assertCurrentTerms(body.terms_version);
    const taken = await authRepository.emailOrPhoneTaken(body.email, body.phone);
    if (taken.email) {
      throw new ConflictError('An account with this email address already exists', {
        field: 'email',
      });
    }
    if (taken.phone) {
      throw new ConflictError('An account with this phone number already exists', {
        field: 'phone',
      });
    }

    const passwordHash = await hashPassword(body.password);
    const refreshToken = tokenService.generateOpaqueToken();
    const refreshExpiresAt = tokenService.refreshTokenExpiry();
    const verifyToken = body.email ? tokenService.generateOpaqueToken() : null;

    let created: Awaited<ReturnType<typeof authRepository.createClientAccount>>;
    try {
      created = await authRepository.createClientAccount({
        user: {
          email: body.email ?? null,
          phone: body.phone ?? null,
          passwordHash,
          fullName: body.full_name,
          language: body.language,
          marketingOptIn: body.marketing_opt_in ?? false,
        },
        consents: registrationConsents(
          {
            termsVersion,
            marketing: body.marketing_opt_in ?? false,
            source: 'register',
          },
          client,
        ),
        verifyEmailToken: verifyToken
          ? {
              hash: tokenService.hash('verify_email', verifyToken),
              expiresAt: hoursFromNow(VERIFY_EMAIL_HOURS),
            }
          : null,
        session: {
          refreshTokenHash: tokenService.hash('refresh', refreshToken),
          expiresAt: refreshExpiresAt,
          ipAddress: client.ip,
          userAgent: client.userAgent,
        },
      });
    } catch (err) {
      // Someone registered the same email or phone at the same moment.
      if (isUniqueViolation(err)) {
        throw new ConflictError('An account with this email or phone number already exists');
      }
      throw err;
    }

    const { user, sessionId } = created;
    if (verifyToken && user.email) {
      sendVerificationEmail(
        { id: user.id, email: user.email, full_name: user.full_name },
        verifyToken,
      );
    }
    // TODO(phase-2): phone-only accounts get an SMS verification code.
    return issueTokens(user, sessionId, refreshToken, refreshExpiresAt);
  },

  /* ---- Login ---- */

  async login(
    body: LoginBody,
    client: ClientInfo,
    language: Language = DEFAULT_LANGUAGE,
  ): Promise<TokenResponse> {
    const identifier = body.email ?? body.phone ?? '';
    const user = body.email
      ? await authRepository.findUserByEmail(body.email)
      : await authRepository.findUserByPhone(body.phone ?? '');

    const fail = async (reason: string, userId: string | null): Promise<never> => {
      await authRepository.recordLoginAttempt({
        identifier,
        userId,
        ipAddress: client.ip,
        succeeded: false,
        failureReason: reason,
      });
      throw invalidCredentials();
    };

    if (!user || user.status === 'deleted' || user.deleted_at) {
      await verifyPassword(await dummyHash(), body.password);
      return fail(user ? 'deleted' : 'unknown_user', user?.id ?? null);
    }

    const now = new Date();
    const lockActive = user.locked_until !== null && user.locked_until > now;
    if (lockActive) {
      // Same generic error as a wrong password, so a lock does not reveal the account.
      await verifyPassword(await dummyHash(), body.password);
      return fail('locked', user.id);
    }

    if (!user.password_hash) {
      // Google-only or invited account with no password yet.
      await verifyPassword(await dummyHash(), body.password);
      return fail('no_password', user.id);
    }

    if (!(await verifyPassword(user.password_hash, body.password))) {
      // A lock that has run out starts the count again.
      const lockExpired = user.locked_until !== null && user.locked_until <= now;
      const count = await authRepository.incrementFailedLogins(user.id, lockExpired);
      if (count >= MAX_FAILED_LOGINS) {
        await authRepository.lockUser(user.id, new Date(Date.now() + LOCK_MINUTES * 60_000));
        logger.warn({ user_id: user.id }, 'Account locked after repeated failed sign-ins');
      }
      return fail('invalid_password', user.id);
    }

    if (user.status !== 'active') {
      await authRepository.recordLoginAttempt({
        identifier,
        userId: user.id,
        ipAddress: client.ip,
        succeeded: false,
        failureReason: `status_${user.status}`,
      });
      assertCanSignIn(user);
    }

    // Maintenance mode: only allowed staff may open a session (503 MAINTENANCE_MODE).
    await maintenanceModeService.assertMaySignIn(user, language);
    await authRepository.markLoginSuccess(user.id, {});
    await authRepository.recordLoginAttempt({
      identifier,
      userId: user.id,
      ipAddress: client.ip,
      succeeded: true,
      failureReason: null,
    });
    return startSession(user, client);
  },

  /* ---- Google ---- */

  async loginWithGoogle(
    body: GoogleBody,
    client: ClientInfo,
    language: Language = DEFAULT_LANGUAGE,
  ): Promise<TokenResponse> {
    const identity = await googleService.verifyIdToken(body.id_token);
    const identifier = identity.email ?? `google:${identity.sub}`;

    let user = await authRepository.findUserByGoogleSub(identity.sub);
    let linkGoogle = false;
    if (!user && identity.email && identity.emailVerified) {
      // Same, Google-verified email: link the Google account to the existing user.
      user = await authRepository.findUserByEmail(identity.email);
      if (user?.google_sub && user.google_sub !== identity.sub) {
        throw new ConflictError('This email is linked to a different Google account');
      }
      linkGoogle = user !== null;
    }

    if (user) {
      if (user.status !== 'active' || user.deleted_at) {
        await authRepository.recordLoginAttempt({
          identifier,
          userId: user.id,
          ipAddress: client.ip,
          succeeded: false,
          failureReason: `google_status_${user.status}`,
        });
        assertCanSignIn(user);
      }
      await maintenanceModeService.assertMaySignIn(user, language);
      await authRepository.markLoginSuccess(user.id, {
        ...(linkGoogle && { googleSub: identity.sub }),
        emailVerified: identity.emailVerified && !user.email_verified_at,
      });
      await authRepository.recordLoginAttempt({
        identifier,
        userId: user.id,
        ipAddress: client.ip,
        succeeded: true,
        failureReason: null,
      });
      return startSession(user, client);
    }

    // New account from Google: never during maintenance (a new account is a client).
    await maintenanceModeService.assertMaySignIn(null, language);
    // New account from Google: needs a verified email and accepted terms, as in register.
    if (!identity.email || !identity.emailVerified) {
      throw new ValidationError('Your Google account has no verified email address');
    }
    if (!body.accept_terms || !body.accept_privacy || !body.terms_version) {
      throw new ValidationError('Accept the terms and privacy policy to create an account', {
        code: 'TERMS_REQUIRED',
        issues: [
          { path: 'accept_terms', code: 'required', message: 'Required for new accounts' },
          { path: 'accept_privacy', code: 'required', message: 'Required for new accounts' },
          { path: 'terms_version', code: 'required', message: 'Required for new accounts' },
        ],
      });
    }
    const termsVersion = await assertCurrentTerms(body.terms_version);

    const refreshToken = tokenService.generateOpaqueToken();
    const refreshExpiresAt = tokenService.refreshTokenExpiry();
    try {
      const created = await authRepository.createClientAccount({
        user: {
          email: identity.email,
          phone: null,
          passwordHash: null,
          fullName: identity.name || identity.email,
          marketingOptIn: body.marketing_opt_in ?? false,
          googleSub: identity.sub,
          emailVerifiedAt: new Date(),
        },
        consents: registrationConsents(
          {
            termsVersion,
            marketing: body.marketing_opt_in ?? false,
            source: 'google',
          },
          client,
        ),
        verifyEmailToken: null,
        session: {
          refreshTokenHash: tokenService.hash('refresh', refreshToken),
          expiresAt: refreshExpiresAt,
          ipAddress: client.ip,
          userAgent: client.userAgent,
        },
      });
      await authRepository.recordLoginAttempt({
        identifier,
        userId: created.user.id,
        ipAddress: client.ip,
        succeeded: true,
        failureReason: null,
      });
      return issueTokens(created.user, created.sessionId, refreshToken, refreshExpiresAt);
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new ConflictError('An account with this email address already exists');
      }
      throw err;
    }
  },

  /* ---- Refresh, logout ---- */

  /**
   * Rotates the refresh token: the same session row gets a new hash and a new expiry, so the
   * old token stops working at once.
   *
   * TODO: full reuse detection (revoking the session when an old token is presented) needs a
   * record of previous token hashes, which user_sessions does not have. For now a reused
   * token simply fails with 401.
   */
  async refresh(refreshToken: string, client: ClientInfo): Promise<TokenResponse> {
    const invalid = () =>
      new AppError(401, 'INVALID_REFRESH_TOKEN', 'The refresh token is not valid or has expired');

    const oldHash = tokenService.hash('refresh', refreshToken);
    const session = await authRepository.findActiveSessionByRefreshHash(oldHash);
    if (!session) throw invalid();

    const user = await authRepository.findUserById(session.user_id);
    if (!user || user.status !== 'active' || user.deleted_at) {
      await authRepository.revokeSession(session.id, session.user_id);
      throw invalid();
    }

    const newToken = tokenService.generateOpaqueToken();
    const expiresAt = tokenService.refreshTokenExpiry();
    const rotated = await authRepository.rotateSession({
      sessionId: session.id,
      oldHash,
      newHash: tokenService.hash('refresh', newToken),
      expiresAt,
      ipAddress: client.ip,
      userAgent: client.userAgent,
    });
    if (!rotated) throw invalid(); // used by a concurrent request a moment ago

    return issueTokens(user, session.id, newToken, expiresAt);
  },

  async logout(user: AuthUser): Promise<void> {
    await authRepository.revokeSession(user.sessionId, user.id);
  },

  async logoutAll(user: AuthUser): Promise<{ sessions_ended: number }> {
    return { sessions_ended: await authRepository.revokeAllSessions(user.id) };
  },

  /* ---- Email verification ---- */

  async verifyEmail(token: string): Promise<{ email_verified: true }> {
    const userId = await authRepository.verifyEmailWithToken(
      tokenService.hash('verify_email', token),
    );
    if (!userId) throw invalidToken();
    return { email_verified: true };
  },

  /**
   * Signed-out resend by email address. Always the same outcome for the caller: nothing is
   * sent when there is no such account, it is not active, or it is already verified.
   */
  async resendVerificationByEmail(email: string): Promise<void> {
    const user = await authRepository.findUserByEmail(email);
    if (!user?.email || user.status !== 'active' || user.deleted_at || user.email_verified_at) {
      return;
    }
    const token = tokenService.generateOpaqueToken();
    await authRepository.createAuthToken({
      userId: user.id,
      type: 'verify_email',
      hash: tokenService.hash('verify_email', token),
      expiresAt: hoursFromNow(VERIFY_EMAIL_HOURS),
      replacePrevious: true,
    });
    sendVerificationEmail({ id: user.id, email: user.email, full_name: user.full_name }, token);
  },

  async resendVerification(authUser: AuthUser): Promise<void> {
    const user = await authRepository.findUserById(authUser.id);
    if (!user?.email) {
      throw new ValidationError('Your account has no email address to verify');
    }
    if (user.email_verified_at) {
      throw new ConflictError('Your email address is already verified');
    }
    const token = tokenService.generateOpaqueToken();
    await authRepository.createAuthToken({
      userId: user.id,
      type: 'verify_email',
      hash: tokenService.hash('verify_email', token),
      expiresAt: hoursFromNow(VERIFY_EMAIL_HOURS),
      replacePrevious: true,
    });
    sendVerificationEmail({ id: user.id, email: user.email, full_name: user.full_name }, token);
  },

  /* ---- Password reset ---- */

  /** Always succeeds from the caller's view, so it never reveals whether an account exists. */
  async forgotPassword(body: PasswordForgotBody): Promise<void> {
    const user = body.email
      ? await authRepository.findUserByEmail(body.email)
      : await authRepository.findUserByPhone(body.phone ?? '');
    if (!user || user.status === 'deleted' || user.status === 'suspended' || user.deleted_at) {
      return;
    }

    const token = tokenService.generateOpaqueToken();
    await authRepository.createAuthToken({
      userId: user.id,
      type: 'reset_password',
      hash: tokenService.hash('reset_password', token),
      expiresAt: hoursFromNow(RESET_PASSWORD_HOURS),
      replacePrevious: true,
    });

    try {
      if (body.email && user.email) {
        notificationService.sendPasswordReset({
          userId: user.id,
          email: user.email,
          name: user.full_name,
          token,
        });
      } else {
        notificationService.sendPasswordResetSms({ userId: user.id });
      }
    } catch (err) {
      logger.error({ err, user_id: user.id }, 'Could not queue password reset');
    }
  },

  async resetPassword(body: PasswordResetBody): Promise<void> {
    const userId = await authRepository.resetPasswordWithToken(
      tokenService.hash('reset_password', body.token),
      await hashPassword(body.password),
    );
    if (!userId) throw invalidToken();
  },

  /* ---- Invitations ---- */

  /**
   * POST /auth/invitations/check: what the accept page shows before the person sets a
   * password. Never the token, hashes or ids. Same errors as accept.
   */
  async checkInvitation(token: string): Promise<InvitationCheckResponse> {
    const row = await authRepository.findInvitation(tokenService.hash('invite', token));
    const problem = invitationProblem(row);
    if (problem || !row) throw problem ?? invalidToken();
    const user = row.users;
    const role = user.user_roles_user_roles_user_idTousers[0];
    const membership = user.organisation_members_organisation_members_user_idTousers[0];
    const inviter =
      membership?.users_organisation_members_invited_byTousers ??
      role?.users_user_roles_assigned_byTousers ??
      null;
    return {
      email: user.email,
      full_name: user.full_name,
      user_type: user.user_type as UserType,
      role: role ? { slug: role.roles.slug, name: role.roles.name } : null,
      organisation: membership ? { name: membership.organisations.name } : null,
      invited_by: inviter ? { full_name: inviter.full_name } : null,
      expires_at: row.expires_at.toISOString(),
      name_required: user.full_name.trim() === '',
    };
  },

  async acceptInvitation(body: AcceptInvitationBody, client: ClientInfo): Promise<TokenResponse> {
    const hash = tokenService.hash('invite', body.token);
    const problem = invitationProblem(await authRepository.findInvitation(hash));
    if (problem) throw problem;
    const refreshToken = tokenService.generateOpaqueToken();
    const refreshExpiresAt = tokenService.refreshTokenExpiry();
    const result = await authRepository.acceptInvitationWithToken({
      hash: tokenService.hash('invite', body.token),
      passwordHash: await hashPassword(body.password),
      fullName: body.full_name,
      session: {
        refreshTokenHash: tokenService.hash('refresh', refreshToken),
        expiresAt: refreshExpiresAt,
        ipAddress: client.ip,
        userAgent: client.userAgent,
      },
    });
    // Someone else used the token in the meantime: say what happened.
    if (!result)
      throw invitationProblem(await authRepository.findInvitation(hash)) ?? invalidToken();
    return issueTokens(result.user, result.sessionId, refreshToken, refreshExpiresAt);
  },

  /* ---- Re-authentication (used by the require-reauth middleware) ---- */

  /** True if `password` is the signed-in user's current password. Never logs it. */
  async verifyCurrentPassword(userId: string, password: string): Promise<boolean> {
    const user = await authRepository.findUserById(userId);
    if (!user?.password_hash) {
      // No password (e.g. Google-only account): compare anyway to keep timing similar.
      await verifyPassword(await dummyHash(), password);
      return false;
    }
    return verifyPassword(user.password_hash, password);
  },

  /* ---- Access tokens (used by the authenticate middleware) ---- */

  async authenticateAccessToken(accessToken: string): Promise<AuthUser> {
    const claims = tokenService.verifyAccessToken(accessToken);

    const [session, user] = await Promise.all([
      authRepository.findActiveSession(claims.sid, claims.sub),
      authRepository.findUserById(claims.sub),
    ]);
    if (!session)
      throw new AppError(401, 'SESSION_ENDED', 'Your session has ended. Sign in again.');
    if (!user || user.status === 'deleted' || user.deleted_at) {
      throw new UnauthorizedError('The access token is not valid');
    }
    if (user.status === 'suspended') {
      throw new AppError(403, 'ACCOUNT_SUSPENDED', 'This account has been suspended');
    }
    if (user.status !== 'active') {
      throw new ForbiddenError('This account is not active');
    }

    const [roles, permissions, membership] = await Promise.all([
      authRepository.findActiveRoleSlugs(user.id),
      getUserPermissions(user.id), // cached for 60 s; invalidated when roles change
      authRepository.findActiveOrganisationId(user.id),
    ]);
    return {
      id: user.id,
      userType: user.user_type as UserType,
      roles,
      permissions,
      organisationId: membership?.organisation_id ?? null,
      sessionId: session.id,
      emailVerified: user.email_verified_at !== null,
    };
  },
};
