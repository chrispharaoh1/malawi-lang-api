import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adminGet, adminPost, staffWith } from '../../../tests/helpers/admin.js';
import { expectError } from '../../../tests/helpers/auth.js';
import { newClient, type Client } from '../../../tests/helpers/projects.js';
import { createUserWithRoles, type SignedInUser } from '../../../tests/helpers/staff.js';
import { app } from '../../app.js';
import { prisma } from '../../lib/prisma.js';

const api = request(app);
const someId = '00000000-0000-4000-8000-000000000000';

let client: Client;
let linguist: SignedInUser;

beforeAll(async () => {
  client = await newClient();
  linguist = await createUserWithRoles(['linguist'], 'linguist');
});
afterAll(async () => {
  await prisma.$disconnect();
});

describe('the admin area is for staff only', () => {
  it('refuses a client token even for permissions clients hold (requests:view)', async () => {
    // Clients hold requests:view, requests:create and files:download for their own portal.
    const routes: [string, () => request.Test][] = [
      ['GET /admin/requests', () => adminGet(client, '/requests')],
      ['GET /admin/roles', () => adminGet(client, '/roles')],
      ['GET /admin/dashboard', () => adminGet(client, '/dashboard')],
      ['GET /admin/projects', () => adminGet(client, '/projects')],
      ['POST /admin/projects', () => adminPost(client, '/projects', { title: 'x' })],
      ['GET /admin/quotes', () => adminGet(client, '/quotes')],
      ['GET /admin/tags', () => adminGet(client, '/tags')],
      ['GET /admin/requests/{id}', () => adminGet(client, `/requests/${someId}`)],
      ['GET /admin/projects/{id}/notes', () => adminGet(client, `/projects/${someId}/notes`)],
      ['POST /admin/projects/{id}/files', () => adminPost(client, `/projects/${someId}/files`)],
    ];
    for (const [name, call] of routes) {
      const res = await call();
      expect(res.status, name).toBe(403);
      expect(res.body.error.code, name).toBe('PERMISSION_DENIED');
    }
  });

  it('refuses linguists too', async () => {
    expectError(await adminGet(linguist, '/requests'), 403, 'PERMISSION_DENIED');
    expectError(await adminGet(linguist, '/dashboard/workload'), 403, 'PERMISSION_DENIED');
  });

  it('refuses clients and linguists on tasks, clients, users and linguists', async () => {
    // Linguists hold tasks:view and tasks:work (own) for their workspace: still no admin access.
    for (const user of [client, linguist]) {
      for (const path of ['/tasks', '/clients', '/users', '/linguists', `/tasks/${someId}`]) {
        expectError(await adminGet(user, path), 403, 'PERMISSION_DENIED');
      }
      expectError(
        await adminPost(user, `/requests/${someId}/generate-tasks`),
        403,
        'PERMISSION_DENIED',
      );
      expectError(await adminPost(user, '/users/invite', {}), 403, 'PERMISSION_DENIED');
    }
  });

  it('needs a token', async () => {
    expectError(await api.get('/api/v1/admin/requests'), 401, 'UNAUTHORIZED');
  });

  it('lets staff in with the permission, and names a missing one', async () => {
    const viewer = await staffWith(['requests:view']);
    expect((await adminGet(viewer, '/requests')).status).toBe(200);
    const denied = expectError(await adminGet(viewer, '/quotes'), 403, 'PERMISSION_DENIED');
    expect(denied.details).toEqual({ permission: 'quotes:view' });
  });
});
