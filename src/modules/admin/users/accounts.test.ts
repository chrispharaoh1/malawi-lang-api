import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { seedNotificationTemplates } from '../../../../prisma/notification-templates.js';
import {
  adminGet,
  adminPatch,
  adminPost,
  idsOf,
  rowsOf,
  staffWith,
} from '../../../../tests/helpers/admin.js';
import {
  expectError,
  login,
  PASSWORD,
  uniqueEmail,
  uniquePhone,
} from '../../../../tests/helpers/auth.js';
import { queuedRequest } from '../../../../tests/helpers/linguists.js';
import { newClient } from '../../../../tests/helpers/projects.js';
import {
  auditCount,
  createUserWithRoles,
  roleId,
  type SignedInUser,
} from '../../../../tests/helpers/staff.js';
import { app } from '../../../app.js';
import { prisma } from '../../../lib/prisma.js';
import {
  notificationService,
  notificationsSettled,
} from '../../../services/notification.service.js';
import { usersRepository } from './users.repository.js';

const api = request(app);

let superAdmin: SignedInUser;
let admin: SignedInUser;
let officerRole: string;
let linguistRole: string;
let adminRole: string;

beforeAll(async () => {
  await seedNotificationTemplates(prisma);
  [superAdmin, admin] = await Promise.all([
    createUserWithRoles(['super_admin']),
    createUserWithRoles(['admin']),
  ]);
  [officerRole, linguistRole, adminRole] = await Promise.all([
    roleId('officer'),
    roleId('linguist'),
    roleId('admin'),
  ]);
});
afterEach(() => {
  vi.restoreAllMocks();
});
afterAll(async () => {
  await notificationsSettled();
  await prisma.$disconnect();
});

/** Invites through the API and returns the response and the raw invitation token. */
async function invite(actor: SignedInUser, body: Record<string, unknown>) {
  const spy = vi.spyOn(notificationService, 'sendInvitation');
  const res = await adminPost(actor, '/users/invite', body);
  const token = spy.mock.calls.at(-1)?.[0].token;
  spy.mockRestore();
  return { res, token };
}

const accept = (token: string) =>
  api.post('/api/v1/auth/invitations/accept').send({ token, password: PASSWORD });

describe('inviting', () => {
  it('invites a linguist who accepts, stays "away" and cannot be assigned until available', async () => {
    const email = uniqueEmail();
    const { res, token } = await invite(admin, {
      full_name: 'New Linguist',
      email,
      user_type: 'linguist',
      role_ids: [linguistRole],
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toMatchObject({
      user_type: 'linguist',
      status: 'invited',
      roles: [{ slug: 'linguist' }],
      linguist: { tier: 'standard', availability: 'away', skills: [] },
      invitation: { sent_by: 'email' },
    });
    expect(res.body.note).toContain('"away"');
    const linguistId = res.body.id as string;
    const stored = await prisma.auth_tokens.findFirstOrThrow({
      where: { user_id: linguistId, token_type: 'invite' },
    });
    const days = (stored.expires_at.getTime() - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(6.9);
    expect(days).toBeLessThanOrEqual(7);
    expect(stored.token_hash).not.toBe(token);
    expect(JSON.stringify(res.body)).not.toMatch(/token|password/);
    expect(await auditCount(linguistId, 'user.invite')).toBe(1);

    // The linguist accepts; the account is active but still "away".
    const accepted = await accept(token!);
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
    const profile = await prisma.linguist_profiles.findUniqueOrThrow({
      where: { user_id: linguistId },
    });
    expect(profile.availability).toBe('away');

    // Staff give them a skill; assignment is refused while they are away.
    await api
      .put(`/api/v1/admin/linguists/${linguistId}/skills`)
      .set(admin.auth)
      .send({ skills: [{ service_code: 'transcription', language_code: 'ny' }] })
      .expect(200);
    const client = await newClient();
    const { requestId } = await queuedRequest(client.id, 'transcription');
    const generated = await adminPost(admin, `/requests/${requestId}/generate-tasks`);
    const transcribe = rowsOf<{ id: string; task_type: string }>(generated.body.results).find(
      (t) => t.task_type === 'transcribe',
    )!;
    expectError(
      await adminPost(admin, `/tasks/${transcribe.id}/assign`, { assignee_id: linguistId }),
      409,
      'LINGUIST_UNAVAILABLE',
    );
    await adminPatch(admin, `/linguists/${linguistId}`, { availability: 'available' }).expect(200);
    const assigned = await adminPost(admin, `/tasks/${transcribe.id}/assign`, {
      assignee_id: linguistId,
    });
    expect(assigned.status, JSON.stringify(assigned.body)).toBe(200);
  });

  it('invites staff by phone (SMS) with the role rules', async () => {
    const phone = uniquePhone();
    const { res } = await invite(admin, {
      full_name: 'Phone Officer',
      phone,
      user_type: 'staff',
      role_ids: [officerRole],
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toMatchObject({
      status: 'invited',
      linguist: null,
      invitation: { sent_by: 'sms' },
    });
    expect(res.body.note).toBeUndefined();
    await notificationsSettled();
    expect(
      await prisma.notification_deliveries.count({ where: { to_address: phone, channel: 'sms' } }),
    ).toBe(1);

    // Only a Super Admin assigns admin.
    const denied = await invite(admin, {
      full_name: 'X',
      email: uniqueEmail(),
      user_type: 'staff',
      role_ids: [adminRole],
    });
    expectError(denied.res, 403, 'SUPER_ADMIN_REQUIRED');
    const allowed = await invite(superAdmin, {
      full_name: 'New Admin',
      email: uniqueEmail(),
      user_type: 'staff',
      role_ids: [adminRole],
    });
    expect(allowed.res.status).toBe(201);

    // Nobody assigns more than they hold.
    const small = await staffWith(['users:create', 'users:view']);
    expectError(
      (
        await invite(small, {
          full_name: 'X',
          email: uniqueEmail(),
          user_type: 'staff',
          role_ids: [officerRole],
        })
      ).res,
      403,
      'ESCALATION_DENIED',
    );
    // Roles must fit the user type.
    expectError(
      (
        await invite(admin, {
          full_name: 'X',
          email: uniqueEmail(),
          user_type: 'staff',
          role_ids: [linguistRole],
        })
      ).res,
      409,
      'ROLE_NOT_APPLICABLE',
    );
  });

  it('refuses duplicates and bad bodies', async () => {
    expectError(
      (
        await invite(admin, {
          full_name: 'Dup',
          email: admin.email.toUpperCase(),
          user_type: 'staff',
          role_ids: [officerRole],
        })
      ).res,
      409,
      'ACCOUNT_EXISTS',
    );
    for (const body of [
      { full_name: 'No contact', user_type: 'staff', role_ids: [officerRole] },
      { full_name: 'Client', email: uniqueEmail(), user_type: 'client', role_ids: [officerRole] },
      { full_name: 'No roles', email: uniqueEmail(), user_type: 'staff', role_ids: [] },
      {
        full_name: 'X',
        email: uniqueEmail(),
        user_type: 'staff',
        role_ids: [officerRole],
        status: 'active',
      },
    ]) {
      expectError((await invite(admin, body)).res, 400, 'VALIDATION_ERROR');
    }
    const viewer = await staffWith(['users:view']);
    expectError(
      (
        await invite(viewer, {
          full_name: 'X',
          email: uniqueEmail(),
          user_type: 'staff',
          role_ids: [officerRole],
        })
      ).res,
      403,
      'PERMISSION_DENIED',
    );
  });
});

describe('listing and detail', () => {
  it('shows staff and linguists (never clients) with scope all', async () => {
    const client = await newClient();
    const linguist = await createUserWithRoles(['linguist'], 'linguist');
    const res = await adminGet(admin, `/users?q=${encodeURIComponent(linguist.email)}`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(idsOf(res.body.results)).toEqual([linguist.id]);
    expect(res.body.results[0]).toMatchObject({
      user_type: 'linguist',
      roles: [{ slug: 'linguist' }],
    });
    expect((await adminGet(admin, `/users?q=${encodeURIComponent(client.email)}`)).body.count).toBe(
      0,
    );
    expectError(await adminGet(admin, `/users/${client.id}`), 404, 'NOT_FOUND');
    expect(
      idsOf(
        (await adminGet(admin, `/users?role=admin&q=${encodeURIComponent(admin.email)}`)).body
          .results,
      ),
    ).toEqual([admin.id]);

    const detail = await adminGet(admin, `/users/${admin.id}`);
    expect(detail.status).toBe(200);
    expect(detail.body).toMatchObject({ id: admin.id, user_type: 'staff', open_tasks: 0 });
    expect(detail.body.active_sessions).toBeGreaterThan(0);
    const text = JSON.stringify(detail.body);
    for (const secret of ['password_hash', 'two_factor_secret_enc', 'google_sub', 'token']) {
      expect(text).not.toContain(secret);
    }
    expectError(await adminGet(admin, '/users?user_type=client'), 400, 'VALIDATION_ERROR');
  });

  it('gives a narrower scope only active linguists with limited fields', async () => {
    const officer = await staffWith(['users:view'], 'team');
    const linguist = await createUserWithRoles(['linguist'], 'linguist');
    const res = await adminGet(officer, `/users?q=${encodeURIComponent(linguist.email)}`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.results).toEqual([
      {
        id: linguist.id,
        full_name: expect.any(String),
        tier: null,
        availability: null,
        skills: [],
      },
    ]);
    expect(
      (await adminGet(officer, `/users?q=${encodeURIComponent(admin.email)}`)).body.count,
    ).toBe(0);
    expectError(await adminGet(officer, `/users/${admin.id}`), 404, 'NOT_FOUND');
    expect(Object.keys((await adminGet(officer, `/users/${linguist.id}`)).body).sort()).toEqual([
      'availability',
      'full_name',
      'id',
      'skills',
      'tier',
    ]);
  });
});

describe('editing', () => {
  it('changes name, phone and language only', async () => {
    const user = await createUserWithRoles(['officer']);
    const phone = uniquePhone();
    const res = await adminPatch(admin, `/users/${user.id}`, {
      full_name: 'Renamed Officer',
      phone,
      language: 'ny',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ full_name: 'Renamed Officer', phone, language: 'ny' });
    expect(await auditCount(user.id, 'user.update')).toBe(1);
    for (const body of [
      { email: uniqueEmail() },
      { status: 'active' },
      { user_type: 'linguist' },
      {},
    ]) {
      expectError(await adminPatch(admin, `/users/${user.id}`, body), 400, 'VALIDATION_ERROR');
    }
    expectError(
      await adminPatch(await staffWith(['users:view']), `/users/${user.id}`, { full_name: 'x' }),
      403,
      'PERMISSION_DENIED',
    );
  });
});

describe('suspending', () => {
  it('suspends, ends sessions and blocks sign-in; activate restores it', async () => {
    const user = await createUserWithRoles(['officer']);
    const res = await adminPost(admin, `/users/${user.id}/suspend`, { reason: 'Left the company' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ status: 'suspended', open_tasks_to_reassign: [] });
    expect(res.body.sessions_ended).toBeGreaterThan(0);
    expect(
      await prisma.user_sessions.count({ where: { user_id: user.id, revoked_at: null } }),
    ).toBe(0);
    expect((await api.get('/api/v1/me').set(user.auth)).status).toBe(401);
    expect((await login({ email: user.email })).status).toBe(403);
    expect(await auditCount(user.id, 'user.suspend')).toBe(1);
    expectError(await adminPost(admin, `/users/${user.id}/suspend`), 409, 'USER_ALREADY_SUSPENDED');

    const activated = await adminPost(admin, `/users/${user.id}/activate`);
    expect(activated.body.status).toBe('active');
    expect((await login({ email: user.email })).status).toBe(200);
    expectError(await adminPost(admin, `/users/${user.id}/activate`), 409, 'USER_NOT_SUSPENDED');
  });

  it('applies the safety rules', async () => {
    expectError(await adminPost(admin, `/users/${admin.id}/suspend`), 403, 'CANNOT_SUSPEND_SELF');
    const otherSuper = await createUserWithRoles(['super_admin']);
    expectError(
      await adminPost(admin, `/users/${otherSuper.id}/suspend`),
      403,
      'SUPER_ADMIN_REQUIRED',
    );
    // The last active Super Admin: the count of the others is forced to 0 here, because the
    // shared test database has many Super Admins.
    vi.spyOn(usersRepository, 'countOtherActiveSuperAdmins').mockResolvedValueOnce(0);
    expectError(
      await adminPost(superAdmin, `/users/${otherSuper.id}/suspend`),
      409,
      'LAST_SUPER_ADMIN',
    );
    expect((await adminPost(superAdmin, `/users/${otherSuper.id}/suspend`)).status).toBe(200);
    const noPermission = await staffWith(['users:view', 'users:edit']);
    expectError(
      await adminPost(noPermission, `/users/${otherSuper.id}/activate`),
      403,
      'PERMISSION_DENIED',
    );
  });

  it('lists a suspended linguist’s open tasks without changing them; invited users stay invited', async () => {
    const linguist = await createUserWithRoles(['linguist'], 'linguist');
    const client = await newClient();
    const { requestId } = await queuedRequest(client.id, 'transcription');
    const task = await prisma.tasks.create({
      data: { service_request_id: requestId, task_type: 'transcribe', assignee_id: linguist.id },
    });
    const res = await adminPost(admin, `/users/${linguist.id}/suspend`);
    expect(res.body.open_tasks_to_reassign).toEqual([
      expect.objectContaining({ id: task.id, status: 'queued', request: expect.any(Object) }),
    ]);
    expect((await prisma.tasks.findUniqueOrThrow({ where: { id: task.id } })).assignee_id).toBe(
      linguist.id,
    );

    const { res: invited } = await invite(admin, {
      full_name: 'Never Accepted',
      email: uniqueEmail(),
      user_type: 'staff',
      role_ids: [officerRole],
    });
    await adminPost(admin, `/users/${invited.body.id}/suspend`);
    const back = await adminPost(admin, `/users/${invited.body.id}/activate`);
    expect(back.body.status).toBe('invited');
  });
});

describe('sessions and passwords', () => {
  it('forces a logout', async () => {
    const user = await createUserWithRoles(['officer']);
    const res = await adminPost(admin, `/users/${user.id}/force-logout`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.sessions_ended).toBeGreaterThan(0);
    expect(res.body.note).toContain('15 minutes');
    expectError(await api.get('/api/v1/me').set(user.auth), 401, 'SESSION_ENDED');
    expect(await auditCount(user.id, 'user.force_logout')).toBe(1);
  });

  it('sends a password reset, or a new invitation to invited users', async () => {
    const user = await createUserWithRoles(['officer']);
    const res = await adminPost(admin, `/users/${user.id}/reset-password`);
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    expect(res.body).toEqual({ sent: 'password_reset', sent_by: 'email' });
    expect(
      await prisma.auth_tokens.count({ where: { user_id: user.id, token_type: 'reset_password' } }),
    ).toBe(1);

    const { res: invited, token: first } = await invite(admin, {
      full_name: 'Lost Invite',
      email: uniqueEmail(),
      user_type: 'staff',
      role_ids: [officerRole],
    });
    const spy = vi.spyOn(notificationService, 'sendInvitation');
    const resent = await adminPost(admin, `/users/${invited.body.id}/reset-password`);
    expect(resent.status).toBe(202);
    expect(resent.body).toMatchObject({ sent: 'invitation', sent_by: 'email' });
    const second = spy.mock.calls[0][0].token;
    // The resend replaced the first link.
    expectError(await accept(first!), 409, 'INVITATION_REVOKED');
    expect((await accept(second)).status).toBe(200);
    expectError(
      await adminPost(admin, `/users/${user.id}/reset-password`, { x: 1 }),
      400,
      'VALIDATION_ERROR',
    );
  });
});
