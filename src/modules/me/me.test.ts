import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import {
  bearer,
  expectError,
  login,
  registerClient,
  uniquePhone,
} from '../../../tests/helpers/auth.js';
import { app } from '../../app.js';
import { prisma } from '../../lib/prisma.js';

afterAll(async () => {
  await prisma.$disconnect();
});

const api = request(app);

describe('GET /me', () => {
  it('returns 401 without a token or with a bad token', async () => {
    expectError(await api.get('/api/v1/me'), 401, 'UNAUTHORIZED');
    expectError(await api.get('/api/v1/me').set(bearer('not-a-jwt')), 401, 'UNAUTHORIZED');
  });

  it('returns profile, roles, permissions with scopes, organisation and unread counts', async () => {
    const { access_token, user } = await registerClient();
    const res = await api.get('/api/v1/me').set(bearer(access_token));

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      id: user.id,
      user_type: 'client',
      roles: ['client'],
      organisation: null,
      unread_counts: { notifications: 0 },
    });
    // From v_user_permissions: the client role has these three with scope "org".
    expect(res.body.permissions).toEqual([
      { code: 'files:download', scope: 'org' },
      { code: 'requests:create', scope: 'org' },
      { code: 'requests:view', scope: 'org' },
    ]);
    expect(JSON.stringify(res.body)).not.toMatch(/password|hash|google_sub/i);
  });
});

describe('PATCH /me', () => {
  it('updates name, phone, language and time zone', async () => {
    const { access_token } = await registerClient();
    const phone = uniquePhone();
    const res = await api
      .patch('/api/v1/me')
      .set(bearer(access_token))
      .send({ full_name: 'New Name', phone, language: 'ny', timezone: 'Africa/Johannesburg' });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      full_name: 'New Name',
      phone,
      language: 'ny',
      timezone: 'Africa/Johannesburg',
      phone_verified: false,
    });
  });

  it.each([
    ['an unknown time zone', { timezone: 'Mars/Olympus' }],
    ['an unsupported language', { language: 'fr' }],
    ['an undocumented field', { email: 'new@example.test' }],
    ['an empty body', {}],
  ])('rejects %s with 400', async (_label, body) => {
    const { access_token } = await registerClient();
    expectError(
      await api.patch('/api/v1/me').set(bearer(access_token)).send(body),
      400,
      'VALIDATION_ERROR',
    );
  });

  it('refuses to remove the only contact and a phone already in use', async () => {
    const phone = uniquePhone();
    const phoneOnly = await registerClient({ email: undefined, phone });
    expectError(
      await api.patch('/api/v1/me').set(bearer(phoneOnly.access_token)).send({ phone: null }),
      400,
      'VALIDATION_ERROR',
    );

    const other = await registerClient();
    expectError(
      await api.patch('/api/v1/me').set(bearer(other.access_token)).send({ phone }),
      409,
      'CONFLICT',
    );
  });
});

describe('PUT /me/password', () => {
  it('needs the current password and signs out other sessions', async () => {
    const { email, access_token } = await registerClient();
    const other = await login({ email });

    expectError(
      await api
        .put('/api/v1/me/password')
        .set(bearer(access_token))
        .send({ current_password: 'wrong-password', new_password: 'new-password-123' }),
      400,
      'INVALID_CURRENT_PASSWORD',
    );

    const res = await api
      .put('/api/v1/me/password')
      .set(bearer(access_token))
      .send({ current_password: 'correct-horse-battery', new_password: 'new-password-123' });
    expect(res.status).toBe(200);

    // This session keeps working; the other one has ended.
    expect((await api.get('/api/v1/me').set(bearer(access_token))).status).toBe(200);
    expectError(
      await api.get('/api/v1/me').set(bearer(other.body.access_token as string)),
      401,
      'SESSION_ENDED',
    );
    expect((await login({ email }, 'new-password-123')).status).toBe(200);
  });
});

describe('avatar', () => {
  const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
  const sendAvatar = (token: string, data: Buffer, filename: string, contentType: string) =>
    api
      .post('/api/v1/me/avatar')
      .set(bearer(token))
      .attach('file', data, { filename, contentType });

  it('uploads a photo, replaces the old one and removes it', async () => {
    const { access_token, user } = await registerClient();

    const first = await sendAvatar(access_token, PNG, 'me.png', 'image/png');
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    const firstId = first.body.avatar_file_id as string;
    expect(firstId).toBeTruthy();
    const file = await prisma.files.findUniqueOrThrow({ where: { id: firstId } });
    expect(file).toMatchObject({ kind: 'asset', uploaded_by: user.id, upload_status: 'complete' });
    expect(file.storage_key.startsWith(`avatars/${user.id}/${firstId}/`)).toBe(true);

    const second = await sendAvatar(access_token, PNG, 'new.webp', 'image/webp');
    expect(second.status).toBe(200);
    expect(second.body.avatar_file_id).not.toBe(firstId);
    const old = await prisma.files.findUniqueOrThrow({ where: { id: firstId } });
    expect(old.deleted_at).not.toBeNull();

    expect((await api.delete('/api/v1/me/avatar').set(bearer(access_token))).status).toBe(204);
    const me = await api.get('/api/v1/me').set(bearer(access_token));
    expect(me.body.user?.avatar_file_id ?? me.body.avatar_file_id).toBeNull();
    const removed = await prisma.files.findUniqueOrThrow({
      where: { id: second.body.avatar_file_id as string },
    });
    expect(removed.deleted_at).not.toBeNull();
  });

  it('accepts images up to 2 MB only', async () => {
    const { access_token } = await registerClient();
    expectError(
      await sendAvatar(access_token, Buffer.from('%PDF'), 'cv.pdf', 'application/pdf'),
      415,
      'UNSUPPORTED_FILE_TYPE',
    );
    expectError(
      await sendAvatar(access_token, PNG, 'me.png', 'image/jpeg'),
      415,
      'UNSUPPORTED_FILE_TYPE',
    );
    expectError(
      await sendAvatar(access_token, Buffer.alloc(2 * 1024 * 1024 + 1), 'big.png', 'image/png'),
      413,
      'FILE_TOO_LARGE',
    );
    expectError(
      await api.post('/api/v1/me/avatar').set(bearer(access_token)),
      400,
      'VALIDATION_ERROR',
    );
  });

  it('needs sign-in', async () => {
    expectError(await api.post('/api/v1/me/avatar'), 401, 'UNAUTHORIZED');
    expectError(await api.delete('/api/v1/me/avatar'), 401, 'UNAUTHORIZED');
  });
});

describe('consents', () => {
  it('lists, records and withdraws by inserting new records only', async () => {
    const { access_token, user } = await registerClient({ marketing_opt_in: true });
    const auth = bearer(access_token);

    const list = await api.get('/api/v1/me/consents').set(auth);
    expect(list.status).toBe(200);
    expect(list.body).toMatchObject({ count: 3, next: null, previous: null });

    const recorded = await api
      .post('/api/v1/me/consents')
      .set(auth)
      .send({ consent_type: 'ai_training' });
    expect(recorded.status).toBe(201);
    expect(recorded.body).toMatchObject({ consent_type: 'ai_training', granted: true });

    // Withdraw marketing: a new record, and users.marketing_opt_in follows.
    const marketing = (list.body.results as { id: string; consent_type: string }[]).find(
      (c) => c.consent_type === 'marketing',
    )!;
    const withdrawn = await api.post(`/api/v1/me/consents/${marketing.id}/withdraw`).set(auth);
    expect(withdrawn.status).toBe(201);
    expect(withdrawn.body).toMatchObject({
      consent_type: 'marketing',
      granted: false,
      withdraws: marketing.id,
      withdrawn_at: expect.any(String),
    });
    expect(withdrawn.body.id).not.toBe(marketing.id);

    const original = await prisma.consent_records.findUniqueOrThrow({
      where: { id: marketing.id },
    });
    expect(original).toMatchObject({ granted: true, withdrawn_at: null }); // untouched
    const dbUser = await prisma.users.findUniqueOrThrow({ where: { id: user.id } });
    expect(dbUser.marketing_opt_in).toBe(false);

    expectError(
      await api.post(`/api/v1/me/consents/${marketing.id}/withdraw`).set(auth),
      409,
      'CONFLICT',
    );

    const filtered = await api.get('/api/v1/me/consents?consent_type=marketing').set(auth);
    expect(filtered.body.count).toBe(2);
  });

  it('validates input and hides other users’ consents', async () => {
    const a = await registerClient();
    const b = await registerClient();

    expectError(
      await api
        .post('/api/v1/me/consents')
        .set(bearer(a.access_token))
        .send({ consent_type: 'everything' }),
      400,
      'VALIDATION_ERROR',
    );
    expectError(
      await api.post('/api/v1/me/consents/not-a-uuid/withdraw').set(bearer(a.access_token)),
      400,
      'VALIDATION_ERROR',
    );

    const bConsent = await prisma.consent_records.findFirstOrThrow({
      where: { user_id: b.user.id },
    });
    expectError(
      await api.post(`/api/v1/me/consents/${bConsent.id}/withdraw`).set(bearer(a.access_token)),
      404,
      'NOT_FOUND',
    );
  });
});
