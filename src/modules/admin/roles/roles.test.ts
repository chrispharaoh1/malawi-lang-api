import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PASSWORD, expectError, registerClient } from '../../../../tests/helpers/auth.js';
import {
  auditCount,
  createCustomRole,
  createUserWithRoles,
  roleId,
  type SignedInUser,
} from '../../../../tests/helpers/staff.js';
import { app } from '../../../app.js';
import { prisma } from '../../../lib/prisma.js';

const api = request(app);
const uniqueName = (prefix: string) => `${prefix} ${randomUUID().slice(0, 8)}`;

let superAdmin: SignedInUser;

beforeAll(async () => {
  superAdmin = await createUserWithRoles(['super_admin']);
});
afterAll(async () => {
  await prisma.$disconnect();
});

describe('access control', () => {
  it('401 without a token', async () => {
    expectError(await api.get('/api/v1/admin/roles'), 401, 'UNAUTHORIZED');
  });

  it('403 PERMISSION_DENIED naming the permission for a user without it', async () => {
    const client = await registerClient();
    const error = expectError(
      await api.get('/api/v1/admin/roles').set({ Authorization: `Bearer ${client.access_token}` }),
      403,
      'PERMISSION_DENIED',
    );
    expect(error.details).toEqual({ permission: 'roles:view' });
    expect(error.message).toContain('roles:view');
  });

  it('roles:view alone cannot change roles', async () => {
    const viewer = await createUserWithRoles([
      (await createCustomRole([{ code: 'roles:view', scope: 'all' }])).id,
    ]);
    expect((await api.get('/api/v1/admin/roles').set(viewer.auth)).status).toBe(200);
    const error = expectError(
      await api
        .post('/api/v1/admin/roles')
        .set(viewer.auth)
        .send({ name: uniqueName('X') }),
      403,
      'PERMISSION_DENIED',
    );
    expect(error.details).toEqual({ permission: 'roles:manage' });
  });
});

describe('reading roles and permissions', () => {
  it('GET /admin/permissions groups the catalogue by module with is_sensitive', async () => {
    const res = await api.get('/api/v1/admin/permissions').set(superAdmin.auth);
    expect(res.status).toBe(200);
    const modules = res.body.results as {
      module: string;
      permissions: { code: string; is_sensitive: boolean }[];
    }[];
    expect(modules[0].module).toBe('requests');
    const roles = modules.find((m) => m.module === 'roles')!;
    expect(roles.permissions).toEqual([
      expect.objectContaining({ code: 'roles:view', is_sensitive: false }),
      expect.objectContaining({ code: 'roles:manage', is_sensitive: true }),
    ]);
    expect(modules.flatMap((m) => m.permissions)).toHaveLength(48);
  });

  it('GET /admin/roles lists roles with user and permission counts', async () => {
    // Look the system roles up by q: custom test roles pile up and can fill page 1.
    type RoleRow = { slug: string; permission_count: number; user_count: number };
    const bySlug = new Map<string, RoleRow>();
    for (const q of ['super_admin', 'client']) {
      const res = await api.get(`/api/v1/admin/roles?page_size=100&q=${q}`).set(superAdmin.auth);
      expect(res.status).toBe(200);
      expect(res.body).toHaveProperty('count');
      for (const r of res.body.results as RoleRow[]) bySlug.set(r.slug, r);
    }
    expect(bySlug.get('super_admin')).toMatchObject({ permission_count: 48, is_system: true });
    expect(bySlug.get('super_admin')!.user_count).toBeGreaterThanOrEqual(1);
    expect(bySlug.get('client')).toMatchObject({ permission_count: 3 });
  });

  it('GET /admin/roles/{id} returns permissions with scopes, and 404 for unknown ids', async () => {
    const res = await api.get(`/api/v1/admin/roles/${await roleId('client')}`).set(superAdmin.auth);
    expect(res.status).toBe(200);
    expect(res.body.permissions).toEqual([
      expect.objectContaining({ code: 'requests:view', scope: 'org' }),
      expect.objectContaining({ code: 'requests:create', scope: 'org' }),
      expect.objectContaining({ code: 'files:download', scope: 'org' }),
    ]);
    expectError(
      await api.get(`/api/v1/admin/roles/${randomUUID()}`).set(superAdmin.auth),
      404,
      'NOT_FOUND',
    );
    expectError(
      await api.get('/api/v1/admin/roles/not-a-uuid').set(superAdmin.auth),
      400,
      'VALIDATION_ERROR',
    );
  });

  it('GET /admin/roles/{id}/users is paginated', async () => {
    const role = await createCustomRole([{ code: 'requests:view', scope: 'own' }]);
    await createUserWithRoles([role.id]);
    await createUserWithRoles([role.id]);
    const res = await api
      .get(`/api/v1/admin/roles/${role.id}/users?page_size=1`)
      .set(superAdmin.auth);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ count: 2, previous: null });
    expect(res.body.results).toHaveLength(1);
    expect(res.body.next).toContain('page=2');
    expect(JSON.stringify(res.body)).not.toMatch(/password/i);
  });
});

describe('create, rename, delete', () => {
  it('creates a custom role (never a system role) and writes one audit row', async () => {
    const name = uniqueName('Field Reviewers');
    const res = await api
      .post('/api/v1/admin/roles')
      .set(superAdmin.auth)
      .send({ name, description: 'Checks field recordings', applies_to: 'staff' });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      name,
      slug: name.toLowerCase().replace(/ /g, '_'),
      is_system: false,
      permissions: [],
    });
    expect(await auditCount(res.body.id as string, 'role.create')).toBe(1);

    expectError(
      await api.post('/api/v1/admin/roles').set(superAdmin.auth).send({ name }),
      409,
      'CONFLICT',
    );
    expectError(
      await api.post('/api/v1/admin/roles').set(superAdmin.auth).send({ name, is_system: true }),
      400,
      'VALIDATION_ERROR',
    );
  });

  it('renames a custom role; system roles only accept a new description', async () => {
    const role = await createCustomRole([]);
    const renamed = await api
      .patch(`/api/v1/admin/roles/${role.id}`)
      .set(superAdmin.auth)
      .send({ name: uniqueName('Renamed') });
    expect(renamed.status).toBe(200);
    expect(await auditCount(role.id, 'role.update')).toBe(1);

    const officer = await roleId('officer');
    expectError(
      await api
        .patch(`/api/v1/admin/roles/${officer}`)
        .set(superAdmin.auth)
        .send({ name: 'Agent' }),
      409,
      'CONFLICT',
    );
    expectError(
      await api
        .patch(`/api/v1/admin/roles/${officer}`)
        .set(superAdmin.auth)
        .send({ slug: 'agent' }),
      409,
      'CONFLICT',
    );
    const described = await api.patch(`/api/v1/admin/roles/${officer}`).set(superAdmin.auth).send({
      description: 'Front-line operations: requests, quotes, assignments and client contact.',
    });
    expect(described.status).toBe(200);
  });

  it('deletes an unused custom role, but not one in use or a system role', async () => {
    const unused = await createCustomRole([{ code: 'requests:view', scope: 'own' }]);
    expect((await api.delete(`/api/v1/admin/roles/${unused.id}`).set(superAdmin.auth)).status).toBe(
      204,
    );
    expect(await prisma.roles.findUnique({ where: { id: unused.id } })).toBeNull();
    expect(await auditCount(unused.id, 'role.delete')).toBe(1);

    const inUse = await createCustomRole([]);
    await createUserWithRoles([inUse.id]);
    const error = expectError(
      await api.delete(`/api/v1/admin/roles/${inUse.id}`).set(superAdmin.auth),
      409,
      'ROLE_IN_USE',
    );
    expect(error.details).toEqual({ user_count: 1 });

    expectError(
      await api.delete(`/api/v1/admin/roles/${await roleId('linguist')}`).set(superAdmin.auth),
      409,
      'CONFLICT',
    );
  });

  it('duplicates a role with its permissions (re-auth when it has sensitive ones)', async () => {
    const admin = await roleId('admin');
    const name = uniqueName('Admin copy');

    expectError(
      await api.post(`/api/v1/admin/roles/${admin}/duplicate`).set(superAdmin.auth).send({ name }),
      403,
      'REAUTH_REQUIRED',
    );

    const res = await api
      .post(`/api/v1/admin/roles/${admin}/duplicate`)
      .set(superAdmin.auth)
      .send({ name, current_password: PASSWORD });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ name, is_system: false, applies_to: 'staff' });
    expect(res.body.permissions).toHaveLength(46);
    expect(await auditCount(res.body.id as string, 'role.duplicate')).toBe(1);
  });
});

describe('PUT /admin/roles/{id}/permissions', () => {
  it('replaces the list, writes one audit row with before and after, no password', async () => {
    const role = await createCustomRole([{ code: 'requests:view', scope: 'own' }]);
    const res = await api
      .put(`/api/v1/admin/roles/${role.id}/permissions`)
      .set(superAdmin.auth)
      .send({
        permissions: [
          { permission: 'requests:view', scope: 'all' },
          { permission: 'tasks:view', scope: 'team' },
        ],
      });
    expect(res.status).toBe(200);
    const perms = res.body.permissions as { code: string; scope: string }[];
    expect(perms.map((p) => [p.code, p.scope])).toEqual([
      ['requests:view', 'all'],
      ['tasks:view', 'team'],
    ]);

    const rows = await prisma.audit_logs.findMany({
      where: { entity_id: role.id, action: 'role.permissions.replace' },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      actor_id: superAdmin.id,
      before_data: [{ permission: 'requests:view', scope: 'own' }],
      after_data: [
        { permission: 'requests:view', scope: 'all' },
        { permission: 'tasks:view', scope: 'team' },
      ],
    });
  });

  it('never changes the super_admin role', async () => {
    expectError(
      await api
        .put(`/api/v1/admin/roles/${await roleId('super_admin')}/permissions`)
        .set(superAdmin.auth)
        .send({ permissions: [], current_password: PASSWORD }),
      403,
      'ROLE_LOCKED',
    );
  });

  it('validates codes, scopes and duplicates', async () => {
    const role = await createCustomRole([]);
    const url = `/api/v1/admin/roles/${role.id}/permissions`;
    expectError(
      await api
        .put(url)
        .set(superAdmin.auth)
        .send({ permissions: [{ permission: 'nope:x', scope: 'all' }] }),
      400,
      'VALIDATION_ERROR',
    );
    expectError(
      await api
        .put(url)
        .set(superAdmin.auth)
        .send({ permissions: [{ permission: 'requests:view', scope: 'everyone' }] }),
      400,
      'VALIDATION_ERROR',
    );
    expectError(
      await api
        .put(url)
        .set(superAdmin.auth)
        .send({
          permissions: [
            { permission: 'requests:view', scope: 'all' },
            { permission: 'requests:view', scope: 'own' },
          ],
        }),
      400,
      'VALIDATION_ERROR',
    );
  });

  it('requires re-auth for sensitive permissions: missing or wrong password is rejected', async () => {
    const role = await createCustomRole([]);
    const url = `/api/v1/admin/roles/${role.id}/permissions`;
    const permissions = [{ permission: 'finance:refund', scope: 'all' }];

    expectError(
      await api.put(url).set(superAdmin.auth).send({ permissions }),
      403,
      'REAUTH_REQUIRED',
    );
    expectError(
      await api.put(url).set(superAdmin.auth).send({ permissions, current_password: 'wrong-one' }),
      403,
      'REAUTH_REQUIRED',
    );
    const ok = await api
      .put(url)
      .set(superAdmin.auth)
      .send({ permissions, current_password: PASSWORD });
    expect(ok.status).toBe(200);
    const audit = await prisma.audit_logs.findFirstOrThrow({ where: { entity_id: role.id } });
    expect(JSON.stringify([audit.before_data, audit.after_data, audit.user_agent])).not.toContain(
      PASSWORD,
    );
  });

  it('escalation rule 1: cannot grant a permission or scope the actor does not hold', async () => {
    const managerRole = await createCustomRole([
      { code: 'roles:view', scope: 'all' },
      { code: 'roles:manage', scope: 'all' },
      { code: 'requests:view', scope: 'own' },
    ]);
    const manager = await createUserWithRoles([managerRole.id]);
    const target = await createCustomRole([]);
    const url = `/api/v1/admin/roles/${target.id}/permissions`;

    const wider = expectError(
      await api
        .put(url)
        .set(manager.auth)
        .send({ permissions: [{ permission: 'requests:view', scope: 'all' }] }),
      403,
      'ESCALATION_DENIED',
    );
    expect(wider.details).toEqual({
      permissions: [{ permission: 'requests:view', scope: 'all', actor_scope: 'own' }],
    });
    expectError(
      await api
        .put(url)
        .set(manager.auth)
        .send({ permissions: [{ permission: 'tasks:view', scope: 'own' }] }),
      403,
      'ESCALATION_DENIED',
    );
    expect(
      (
        await api
          .put(url)
          .set(manager.auth)
          .send({ permissions: [{ permission: 'requests:view', scope: 'own' }] })
      ).status,
    ).toBe(200);
  });

  it('takes effect on the next request (permission cache invalidated)', async () => {
    const role = await createCustomRole([{ code: 'requests:view', scope: 'own' }]);
    const member = await createUserWithRoles([role.id]);

    // First request caches "no roles:view" for this user.
    expectError(await api.get('/api/v1/admin/roles').set(member.auth), 403, 'PERMISSION_DENIED');

    const changed = await api
      .put(`/api/v1/admin/roles/${role.id}/permissions`)
      .set(superAdmin.auth)
      .send({ permissions: [{ permission: 'roles:view', scope: 'all' }] });
    expect(changed.status).toBe(200);

    expect((await api.get('/api/v1/admin/roles').set(member.auth)).status).toBe(200);
  });
});
