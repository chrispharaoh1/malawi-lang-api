import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PASSWORD,
  bearer,
  expectError,
  login,
  registerClient,
  registrationBody,
  uniqueEmail,
} from '../../../tests/helpers/auth.js';
import { app } from '../../app.js';
import { hashPassword } from '../../common/crypto.js';
import { businessToday } from '../../common/dates.js';
import { RATE_LIMITS, signInLimits } from '../../config/rate-limits.js';
import { prisma } from '../../lib/prisma.js';
import { notificationService } from '../../services/notification.service.js';

const api = request(app);

/** The version the test helpers register with; published here as the current terms. */
const CURRENT_TERMS = '2026-01';

async function publishCurrentTerms(): Promise<void> {
  const existing = await prisma.legal_documents.findFirst({
    where: { doc_type: 'terms', version: CURRENT_TERMS },
    select: { id: true },
  });
  if (existing) {
    await prisma.legal_documents.update({
      where: { id: existing.id },
      data: { is_current: true, effective_from: new Date('2026-01-01') },
    });
  } else {
    await prisma.legal_documents.create({
      data: {
        doc_type: 'terms',
        version: CURRENT_TERMS,
        body: 'Test terms.',
        effective_from: new Date('2026-01-01'),
        is_current: true,
      },
    });
  }
  // No other current terms may be newer than the test version.
  await prisma.legal_documents.updateMany({
    where: { doc_type: 'terms', version: { not: CURRENT_TERMS }, is_current: true },
    data: { is_current: false },
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('registration terms version', () => {
  it('accepts the current version and rejects a missing or old one', async () => {
    await publishCurrentTerms();
    expect(businessToday() >= new Date('2026-01-01')).toBe(true);

    const ok = await api.post('/api/v1/auth/register').send(registrationBody());
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);

    const { terms_version: _omit, ...noVersion } = registrationBody();
    expectError(
      await api.post('/api/v1/auth/register').send(noVersion),
      400,
      'TERMS_VERSION_REQUIRED',
    );

    const old = expectError(
      await api.post('/api/v1/auth/register').send(registrationBody({ terms_version: '2025-01' })),
      409,
      'TERMS_VERSION_OUTDATED',
    );
    expect(old.details).toMatchObject({ current_version: CURRENT_TERMS });
  });

  it('GET /public/config tells the client which version to send', async () => {
    await publishCurrentTerms();
    const res = await api.get('/api/v1/public/config');
    expect(res.status).toBe(200);
    expect(res.body.terms_version).toBe(CURRENT_TERMS);
  });

  it('rejects an invalid terms_version type', async () => {
    expectError(
      await api.post('/api/v1/auth/register').send(registrationBody({ terms_version: 12 })),
      400,
      'VALIDATION_ERROR',
    );
  });
});

describe('sign-in error codes', () => {
  it('ACCOUNT_SUSPENDED after a correct password; INVALID_CREDENTIALS for a wrong one', async () => {
    const { email, user } = await registerClient();
    await prisma.users.update({ where: { id: user.id }, data: { status: 'suspended' } });
    expectError(await login({ email }), 403, 'ACCOUNT_SUSPENDED');
    expectError(await login({ email }, 'wrong-password-123'), 401, 'INVALID_CREDENTIALS');
  });

  it('INVITATION_NOT_ACCEPTED for an invited account with a password', async () => {
    const email = uniqueEmail();
    await prisma.users.create({
      data: {
        email,
        full_name: 'Invited',
        user_type: 'staff',
        status: 'invited',
        password_hash: await hashPassword(PASSWORD),
      },
    });
    expectError(await login({ email }), 403, 'INVITATION_NOT_ACCEPTED');
  });

  it('a locked account answers INVALID_CREDENTIALS', async () => {
    const { email, user } = await registerClient();
    await prisma.users.update({
      where: { id: user.id },
      data: { locked_until: new Date(Date.now() + 60_000) },
    });
    expectError(await login({ email }), 401, 'INVALID_CREDENTIALS');
  });
});

describe('POST /auth/verify-email/resend signed out', () => {
  it('sends to an unverified account and answers the same for unknown addresses', async () => {
    const send = vi.spyOn(notificationService, 'sendEmailVerification');
    const { email } = await registerClient();
    send.mockClear();

    const known = await api
      .post('/api/v1/auth/verify-email/resend')
      .set('X-Forwarded-For', '203.0.113.71')
      .send({ email });
    const unknown = await api
      .post('/api/v1/auth/verify-email/resend')
      .set('X-Forwarded-For', '203.0.113.72')
      .send({ email: uniqueEmail() });
    expect(known.status).toBe(202);
    expect(unknown.status).toBe(202);
    expect(unknown.body).toEqual(known.body);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('needs an email when signed out, and refuses one when signed in', async () => {
    expectError(await api.post('/api/v1/auth/verify-email/resend').send({}), 400, 'VALIDATION_ERROR');
    const { access_token } = await registerClient();
    expectError(
      await api
        .post('/api/v1/auth/verify-email/resend')
        .set(bearer(access_token))
        .send({ email: uniqueEmail() }),
      400,
      'VALIDATION_ERROR',
    );
    expectError(
      await api.post('/api/v1/auth/verify-email/resend').send({ email: 'not-an-email' }),
      400,
      'VALIDATION_ERROR',
    );
  });
});

describe('sign-in limit variables', () => {
  const overrides = { SIGN_IN_RATE_LIMIT_PER_MINUTE: 500, SIGN_IN_RATE_LIMIT_PER_ACCOUNT: 900 };

  it('are honoured in development and test', () => {
    for (const NODE_ENV of ['development', 'test'] as const) {
      const limits = signInLimits({ NODE_ENV, ...overrides });
      expect(limits.signIn.limit).toBe(500);
      expect(limits.signInPerAccount.limit).toBe(900);
      expect(limits.ignored).toEqual([]);
    }
  });

  it('are ignored in production, and reported for the startup warning', () => {
    const limits = signInLimits({ NODE_ENV: 'production', ...overrides });
    expect(limits.signIn).toEqual(RATE_LIMITS.signIn);
    expect(limits.signInPerAccount).toEqual(RATE_LIMITS.signInPerAccount);
    expect(limits.ignored).toEqual([
      'SIGN_IN_RATE_LIMIT_PER_MINUTE',
      'SIGN_IN_RATE_LIMIT_PER_ACCOUNT',
    ]);
    expect(signInLimits({ NODE_ENV: 'production' }).ignored).toEqual([]);
  });
});
