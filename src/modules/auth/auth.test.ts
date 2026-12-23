import { randomUUID } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import {
  PASSWORD,
  bearer,
  expectError,
  login,
  registerClient,
  registrationBody,
  uniqueEmail,
  uniquePhone,
} from '../../../tests/helpers/auth.js';
import { app } from '../../app.js';
import { errorHandler } from '../../middleware/error-handler.js';
import { createRateLimiter } from '../../middleware/rate-limit.js';
import { requestId } from '../../middleware/request-id.js';
import { prisma } from '../../lib/prisma.js';
import { notificationService } from '../../services/notification.service.js';
import { MAX_FAILED_LOGINS } from './auth.service.js';
import { googleService } from './google.service.js';
import { tokenService } from './token.service.js';

afterEach(() => {
  vi.restoreAllMocks();
});
afterAll(async () => {
  await prisma.$disconnect();
});

const api = request(app);

describe('POST /auth/register', () => {
  it('creates a client with role, consents and a verify_email token, and signs in', async () => {
    const sendVerification = vi.spyOn(notificationService, 'sendEmailVerification');
    const email = uniqueEmail();
    const res = await api
      .post('/api/v1/auth/register')
      .send(registrationBody({ email: `  ${email.toUpperCase()} `, marketing_opt_in: true }));

    expect(res.status).toBe(201);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toMatchObject({
      token_type: 'Bearer',
      expires_in: 900,
      user: {
        email, // trimmed and lowercased
        user_type: 'client',
        status: 'active',
        email_verified: false,
        marketing_opt_in: true,
      },
    });
    expect(res.body.access_token).toEqual(expect.any(String));
    expect(res.body.refresh_token).toHaveLength(64);
    expect(JSON.stringify(res.body)).not.toMatch(/password|hash/i);

    const userId = res.body.user.id as string;
    const roles = await prisma.user_roles.findMany({
      where: { user_id: userId },
      select: { roles: { select: { slug: true } } },
    });
    expect(roles.map((r) => r.roles.slug)).toEqual(['client']);

    const consents = await prisma.consent_records.findMany({
      where: { user_id: userId },
      orderBy: { consent_type: 'asc' },
    });
    expect(consents.map((c) => c.consent_type)).toEqual(['marketing', 'privacy', 'terms']);
    expect(consents.find((c) => c.consent_type === 'terms')?.evidence).toMatchObject({
      version: '2026-01',
    });

    // Only a hash of the emailed token is stored.
    expect(sendVerification).toHaveBeenCalledOnce();
    const token = sendVerification.mock.calls[0][0].token;
    const stored = await prisma.auth_tokens.findFirstOrThrow({
      where: { user_id: userId, token_type: 'verify_email' },
    });
    expect(stored.token_hash).not.toBe(token);
    expect(stored.token_hash).toBe(tokenService.hash('verify_email', token));
    expect(stored.expires_at.getTime() - Date.now()).toBeGreaterThan(23 * 3_600_000);
  });

  it('accepts a phone-only registration without sending an email', async () => {
    const sendVerification = vi.spyOn(notificationService, 'sendEmailVerification');
    const phone = uniquePhone();
    const res = await api
      .post('/api/v1/auth/register')
      .send(
        registrationBody({ email: undefined, phone: `${phone.slice(0, 7)} ${phone.slice(7)}` }),
      );
    expect(res.status).toBe(201);
    expect(res.body.user).toMatchObject({ phone, email: null });
    expect(sendVerification).not.toHaveBeenCalled();
  });

  it('rejects a duplicate email, whatever its case', async () => {
    const { email } = await registerClient();
    const res = await api
      .post('/api/v1/auth/register')
      .send(registrationBody({ email: email.toUpperCase() }));
    const error = expectError(res, 409, 'CONFLICT');
    expect(error.details).toEqual({ field: 'email' });
  });

  it.each([
    ['a short password', { password: 'short' }, 'password'],
    ['an invalid email', { email: 'not-an-email' }, 'email'],
    ['no email and no phone', { email: undefined }, 'email'],
    ['terms not accepted', { accept_terms: false }, 'accept_terms'],
    ['an unknown field', { user_type: 'staff' }, ''],
    ['a phone not in international format', { phone: '0991234567' }, 'phone'],
  ])('rejects %s with 400', async (_label, overrides, path) => {
    const res = await api.post('/api/v1/auth/register').send(registrationBody(overrides));
    const error = expectError(res, 400, 'VALIDATION_ERROR');
    const issues = (error.details as { issues: { path: string }[] }).issues;
    expect(issues.map((i) => i.path)).toContain(path);
  });
});

describe('POST /auth/login', () => {
  it('signs in with email or phone and records the attempt', async () => {
    const phone = uniquePhone();
    const { email, user } = await registerClient({ phone });

    const byEmail = await login({ email: email.toUpperCase() });
    expect(byEmail.status).toBe(200);
    expect(byEmail.body.user.id).toBe(user.id);

    const byPhone = await login({ phone });
    expect(byPhone.status).toBe(200);

    const attempts = await prisma.login_attempts.findMany({ where: { user_id: user.id } });
    expect(attempts).toHaveLength(2);
    expect(attempts.every((a) => a.succeeded)).toBe(true);
  });

  it('returns the same generic 401 for a wrong password and an unknown user', async () => {
    const { email, user } = await registerClient();

    const wrong = expectError(await login({ email }, 'wrong-password'), 401, 'INVALID_CREDENTIALS');
    const unknown = expectError(await login({ email: uniqueEmail() }), 401, 'INVALID_CREDENTIALS');
    expect(wrong.message).toBe(unknown.message);

    const attempt = await prisma.login_attempts.findFirstOrThrow({ where: { user_id: user.id } });
    expect(attempt).toMatchObject({ succeeded: false, failure_reason: 'invalid_password' });
  });

  it(`locks the account for 15 minutes after ${MAX_FAILED_LOGINS} failures`, async () => {
    const { email, user } = await registerClient();

    for (let i = 0; i < MAX_FAILED_LOGINS; i++) {
      expectError(await login({ email }, 'wrong-password'), 401, 'INVALID_CREDENTIALS');
    }
    const locked = await prisma.users.findUniqueOrThrow({ where: { id: user.id } });
    expect(locked.failed_login_count).toBe(MAX_FAILED_LOGINS);
    const minutes = (locked.locked_until!.getTime() - Date.now()) / 60_000;
    expect(minutes).toBeGreaterThan(14);
    expect(minutes).toBeLessThanOrEqual(15);

    // Even the right password fails while locked, with the same generic error.
    expectError(await login({ email }), 401, 'INVALID_CREDENTIALS');

    // Once the lock has expired the right password works and the counter resets.
    await prisma.users.update({
      where: { id: user.id },
      data: { locked_until: new Date(Date.now() - 1000) },
    });
    expect((await login({ email })).status).toBe(200);
    const unlocked = await prisma.users.findUniqueOrThrow({ where: { id: user.id } });
    expect(unlocked).toMatchObject({ failed_login_count: 0, locked_until: null });
  });

  it('blocks a suspended user, including existing tokens', async () => {
    const { email, user, access_token, refresh_token } = await registerClient();
    await prisma.users.update({ where: { id: user.id }, data: { status: 'suspended' } });

    expectError(await login({ email }), 403, 'ACCOUNT_SUSPENDED');
    expectError(await api.get('/api/v1/me').set(bearer(access_token)), 403, 'ACCOUNT_SUSPENDED');
    expectError(
      await api.post('/api/v1/auth/refresh').send({ refresh_token }),
      401,
      'INVALID_REFRESH_TOKEN',
    );
  });
});

describe('POST /auth/refresh', () => {
  it('rotates the refresh token in the same session and rejects the old one', async () => {
    const first = await registerClient();
    const before = await prisma.user_sessions.findFirstOrThrow({
      where: { user_id: first.user.id },
    });

    const rotated = await api
      .post('/api/v1/auth/refresh')
      .send({ refresh_token: first.refresh_token });
    expect(rotated.status).toBe(200);
    expect(rotated.body.refresh_token).not.toBe(first.refresh_token);
    expect(rotated.body.access_token).toEqual(expect.any(String));

    const sessions = await prisma.user_sessions.findMany({ where: { user_id: first.user.id } });
    expect(sessions).toHaveLength(1); // same row
    expect(sessions[0].id).toBe(before.id);
    expect(sessions[0].refresh_token_hash).not.toBe(before.refresh_token_hash);
    expect(sessions[0].expires_at.getTime()).toBeGreaterThanOrEqual(before.expires_at.getTime());

    // The old token no longer works; the new one does.
    expectError(
      await api.post('/api/v1/auth/refresh').send({ refresh_token: first.refresh_token }),
      401,
      'INVALID_REFRESH_TOKEN',
    );
    const again = await api
      .post('/api/v1/auth/refresh')
      .send({ refresh_token: rotated.body.refresh_token });
    expect(again.status).toBe(200);
  });

  it('rejects an unknown token and invalid input', async () => {
    expectError(
      await api.post('/api/v1/auth/refresh').send({ refresh_token: 'x'.repeat(64) }),
      401,
      'INVALID_REFRESH_TOKEN',
    );
    expectError(await api.post('/api/v1/auth/refresh').send({}), 400, 'VALIDATION_ERROR');
  });
});

describe('POST /auth/logout and /auth/logout-all', () => {
  it('logout ends the current session: its access and refresh tokens stop working', async () => {
    const { access_token, refresh_token } = await registerClient();

    const res = await api.post('/api/v1/auth/logout').set(bearer(access_token));
    expect(res.status).toBe(204);

    expectError(await api.get('/api/v1/me').set(bearer(access_token)), 401, 'SESSION_ENDED');
    expectError(
      await api.post('/api/v1/auth/refresh').send({ refresh_token }),
      401,
      'INVALID_REFRESH_TOKEN',
    );
  });

  it('logout requires a token', async () => {
    expectError(await api.post('/api/v1/auth/logout'), 401, 'UNAUTHORIZED');
  });

  it('logout-all ends every session of the user', async () => {
    const { email, access_token } = await registerClient();
    const second = await login({ email });

    const res = await api.post('/api/v1/auth/logout-all').set(bearer(access_token));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ sessions_ended: 2 });
    expectError(
      await api.get('/api/v1/me').set(bearer(second.body.access_token as string)),
      401,
      'SESSION_ENDED',
    );
  });
});

describe('email verification', () => {
  it('verifies once with the emailed token', async () => {
    const sendVerification = vi.spyOn(notificationService, 'sendEmailVerification');
    const { access_token } = await registerClient();
    const token = sendVerification.mock.calls[0][0].token;

    const res = await api.post('/api/v1/auth/verify-email').send({ token });
    expect(res.status).toBe(200);
    const me = await api.get('/api/v1/me').set(bearer(access_token));
    expect(me.body.email_verified).toBe(true);

    expectError(await api.post('/api/v1/auth/verify-email').send({ token }), 400, 'INVALID_TOKEN');
  });

  it('resend issues a new token and the old one stops working', async () => {
    const sendVerification = vi.spyOn(notificationService, 'sendEmailVerification');
    const { access_token } = await registerClient();
    const oldToken = sendVerification.mock.calls[0][0].token;

    const res = await api.post('/api/v1/auth/verify-email/resend').set(bearer(access_token));
    expect(res.status).toBe(202);
    const newToken = sendVerification.mock.calls[1][0].token;

    expectError(
      await api.post('/api/v1/auth/verify-email').send({ token: oldToken }),
      400,
      'INVALID_TOKEN',
    );
    expect((await api.post('/api/v1/auth/verify-email').send({ token: newToken })).status).toBe(
      200,
    );
    // Already verified now.
    expectError(
      await api.post('/api/v1/auth/verify-email/resend').set(bearer(access_token)),
      409,
      'CONFLICT',
    );
  });
});

describe('password reset', () => {
  it('forgot always answers 202, even for unknown addresses', async () => {
    const sendReset = vi.spyOn(notificationService, 'sendPasswordReset');
    const res = await api.post('/api/v1/auth/password/forgot').send({ email: uniqueEmail() });
    expect(res.status).toBe(202);
    expect(sendReset).not.toHaveBeenCalled();
  });

  it('reset works once, changes the password and ends all sessions', async () => {
    const sendReset = vi.spyOn(notificationService, 'sendPasswordReset');
    const { email, access_token } = await registerClient();

    const forgot = await api.post('/api/v1/auth/password/forgot').send({ email });
    expect(forgot.status).toBe(202);
    const { token } = sendReset.mock.calls[0][0];
    const stored = await prisma.auth_tokens.findFirstOrThrow({
      where: { token_hash: tokenService.hash('reset_password', token) },
    });
    const minutes = (stored.expires_at.getTime() - Date.now()) / 60_000;
    expect(minutes).toBeGreaterThan(59);
    expect(minutes).toBeLessThanOrEqual(60);

    const newPassword = 'a-brand-new-password';
    const reset = await api
      .post('/api/v1/auth/password/reset')
      .send({ token, password: newPassword });
    expect(reset.status).toBe(200);

    // Single use.
    expectError(
      await api.post('/api/v1/auth/password/reset').send({ token, password: 'another-password' }),
      400,
      'INVALID_TOKEN',
    );
    // Every session was ended.
    expectError(await api.get('/api/v1/me').set(bearer(access_token)), 401, 'SESSION_ENDED');
    // Old password fails, new one works.
    expectError(await login({ email }), 401, 'INVALID_CREDENTIALS');
    expect((await login({ email }, newPassword)).status).toBe(200);
  });
});

describe('POST /auth/invitations/accept', () => {
  it('activates an invited user once', async () => {
    const email = uniqueEmail();
    const invited = await prisma.users.create({
      data: { email, full_name: 'Invited Officer', user_type: 'staff', status: 'invited' },
    });
    const token = tokenService.generateOpaqueToken();
    await prisma.auth_tokens.create({
      data: {
        user_id: invited.id,
        token_type: 'invite',
        token_hash: tokenService.hash('invite', token),
        expires_at: new Date(Date.now() + 3_600_000),
      },
    });

    expectError(await login({ email }), 401, 'INVALID_CREDENTIALS'); // no password yet

    const res = await api
      .post('/api/v1/auth/invitations/accept')
      .send({ token, password: PASSWORD, full_name: 'Officer Banda' });
    expect(res.status).toBe(200);
    expect(res.body.user).toMatchObject({
      status: 'active',
      full_name: 'Officer Banda',
      email_verified: true,
    });

    const again = expectError(
      await api.post('/api/v1/auth/invitations/accept').send({ token, password: PASSWORD }),
      409,
      'INVITATION_ALREADY_ACCEPTED',
    );
    expect(again.details).toEqual({ action: 'sign_in' });
    expect((await login({ email })).status).toBe(200);
  });

  it('tells the invitation problems apart; a refused accept never uses the token', async () => {
    const accept = (token: string) =>
      api.post('/api/v1/auth/invitations/accept').send({ token, password: PASSWORD });
    const check = (token: string) => api.post('/api/v1/auth/invitations/check').send({ token });

    expectError(await accept(tokenService.generateOpaqueToken()), 400, 'INVALID_TOKEN');
    expectError(await check(tokenService.generateOpaqueToken()), 400, 'INVALID_TOKEN');

    const expired = await invite({ expiresInMs: -1000 });
    expectError(await check(expired.token), 400, 'INVITATION_EXPIRED');
    expectError(await accept(expired.token), 400, 'INVITATION_EXPIRED');

    const suspended = await invite({ status: 'suspended' });
    const revoked = expectError(await check(suspended.token), 409, 'INVITATION_REVOKED');
    expect(revoked.details).toEqual({ reason: 'account_closed' });
    expectError(await accept(suspended.token), 409, 'INVITATION_REVOKED');

    // A newer invitation replaces the older link (the resend marks it used).
    const replaced = await invite({ used: true });
    const old = expectError(await check(replaced.token), 409, 'INVITATION_REVOKED');
    expect(old.details).toEqual({ reason: 'replaced' });

    // Already active (e.g. signed in with Google): the unused link cannot take the account over.
    const active = await invite({ status: 'active' });
    const taken = expectError(await accept(active.token), 409, 'EMAIL_ALREADY_REGISTERED');
    expect(taken.details).toEqual({ action: 'sign_in' });
    expectError(await check(active.token), 409, 'EMAIL_ALREADY_REGISTERED');
    const row = await prisma.auth_tokens.findUniqueOrThrow({
      where: { token_hash: tokenService.hash('invite', active.token) },
      select: { used_at: true },
    });
    expect(row.used_at).toBeNull();
  });
});

/** An invited user and their invite token (raw), as POST /admin/users/invite would create. */
async function invite(
  options: { status?: string; expiresInMs?: number; used?: boolean; fullName?: string } = {},
) {
  const user = await prisma.users.create({
    data: {
      email: uniqueEmail(),
      full_name: options.fullName ?? 'Invited Person',
      user_type: 'staff',
      status: options.status ?? 'invited',
    },
  });
  const token = tokenService.generateOpaqueToken();
  await prisma.auth_tokens.create({
    data: {
      user_id: user.id,
      token_type: 'invite',
      token_hash: tokenService.hash('invite', token),
      expires_at: new Date(Date.now() + (options.expiresInMs ?? 3_600_000)),
      used_at: options.used ? new Date() : null,
    },
  });
  return { user, token };
}

describe('POST /auth/invitations/check', () => {
  it('shows who invited whom, with which role and organisation; never the token or ids', async () => {
    const inviter = await prisma.users.create({
      data: { email: uniqueEmail(), full_name: 'Chikondi Admin', user_type: 'staff' },
    });
    const { user, token } = await invite();
    const role = await prisma.roles.findFirstOrThrow({
      where: { applies_to: 'staff' },
      select: { id: true, slug: true, name: true },
    });
    await prisma.user_roles.create({
      data: { user_id: user.id, role_id: role.id, assigned_by: inviter.id },
    });

    const res = await api.post('/api/v1/auth/invitations/check').send({ token });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.headers['cache-control']).toMatch(/no-store/);
    expect(res.body).toEqual({
      email: user.email,
      full_name: 'Invited Person',
      user_type: 'staff',
      role: { slug: role.slug, name: role.name },
      organisation: null,
      invited_by: { full_name: 'Chikondi Admin' },
      expires_at: expect.any(String),
      name_required: false,
    });
    const text = JSON.stringify(res.body);
    expect(text).not.toContain(token);
    expect(text).not.toContain(user.id);
    expect(text).not.toContain(inviter.id);

    // Checking does not use the invitation up.
    expect((await api.post('/api/v1/auth/invitations/check').send({ token })).status).toBe(200);
  });

  it('names the organisation and who added the member', async () => {
    const inviter = await prisma.users.create({
      data: { email: uniqueEmail(), full_name: 'Org Owner', user_type: 'client' },
    });
    const { user, token } = await invite();
    const org = await prisma.organisations.create({ data: { name: 'Blantyre Media Ltd' } });
    await prisma.organisation_members.create({
      data: {
        organisation_id: org.id,
        user_id: user.id,
        status: 'invited',
        invited_by: inviter.id,
      },
    });
    const res = await api.post('/api/v1/auth/invitations/check').send({ token });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      organisation: { name: 'Blantyre Media Ltd' },
      invited_by: { full_name: 'Org Owner' },
      role: null,
    });
  });

  it('400 for a missing token or an unknown field', async () => {
    expectError(await api.post('/api/v1/auth/invitations/check').send({}), 400, 'VALIDATION_ERROR');
    expectError(
      await api
        .post('/api/v1/auth/invitations/check')
        .send({ token: tokenService.generateOpaqueToken(), email: 'a@b.mw' }),
      400,
      'VALIDATION_ERROR',
    );
  });
});

describe('POST /auth/google', () => {
  it('returns 503 PROVIDER_NOT_CONFIGURED when GOOGLE_CLIENT_ID is not set', async () => {
    const res = await api.post('/api/v1/auth/google').send({ id_token: 'anything' });
    const error = expectError(res, 503, 'PROVIDER_NOT_CONFIGURED');
    expect(error.message).toMatch(/GOOGLE_CLIENT_ID/);
    // The login screen can hide the Google button.
    const config = await api.get('/api/v1/public/config').expect(200);
    expect(config.body.auth_methods).toEqual({ password: true, google: false });
  });

  it('creates a client account from a verified Google identity, then signs it in', async () => {
    // Stubbed verifier: the real one checks Google's signature against GOOGLE_CLIENT_ID.
    const sub = `google-${randomUUID()}`;
    const email = uniqueEmail();
    vi.spyOn(googleService, 'isConfigured').mockReturnValue(true);
    vi.spyOn(googleService, 'verifyIdToken').mockResolvedValue({
      sub,
      email,
      emailVerified: true,
      name: 'Chikondi Banda',
    });

    // New to us: terms are required.
    expectError(
      await api.post('/api/v1/auth/google').send({ id_token: 'stub' }),
      400,
      'VALIDATION_ERROR',
    );
    const created = await api.post('/api/v1/auth/google').send({
      id_token: 'stub',
      terms_version: '2026-01',
      accept_terms: true,
      accept_privacy: true,
    });
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    expect(created.body).toMatchObject({
      access_token: expect.any(String),
      refresh_token: expect.any(String),
      user: { email, full_name: 'Chikondi Banda', user_type: 'client' },
    });
    expect(created.body.user).not.toHaveProperty('google_sub');

    // Same Google account again: signs in to the same user, no terms needed.
    const again = await api.post('/api/v1/auth/google').send({ id_token: 'stub' });
    expect(again.status).toBe(200);
    expect(again.body.user.id).toBe(created.body.user.id);

    const config = await api.get('/api/v1/public/config').expect(200);
    expect(config.body.auth_methods.google).toBe(true);
  });
});

describe('rate limiting', () => {
  it('answers 429 in the standard error shape once the limit is reached', async () => {
    const mini = express();
    mini.use(requestId);
    mini.post(
      '/x',
      createRateLimiter({ limit: 2, windowMs: 60_000, enabledInTests: true }),
      (_req, res) => {
        res.json({ ok: true });
      },
    );
    mini.use(errorHandler);

    expect((await request(mini).post('/x')).status).toBe(200);
    expect((await request(mini).post('/x')).status).toBe(200);
    expectError(await request(mini).post('/x'), 429, 'RATE_LIMITED');
  });
});
