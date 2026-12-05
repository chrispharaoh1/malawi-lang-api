import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adminGet, staffWith } from '../../../../tests/helpers/admin.js';
import { expectError } from '../../../../tests/helpers/auth.js';
import { newClient, type Client } from '../../../../tests/helpers/projects.js';
import type { SignedInUser } from '../../../../tests/helpers/staff.js';
import { app } from '../../../app.js';
import { prisma } from '../../../lib/prisma.js';

const api = request(app);
let auditor: SignedInUser;
let ownAuditor: SignedInUser;
let client: Client;
const tag = `t${randomUUID().slice(0, 8)}`;
const entityId = randomUUID();

/** A fixture row; written directly because the API never writes arbitrary entries. */
const entry = (data: { actor?: string | null; action: string; at: string; after?: object }) =>
  prisma.audit_logs.create({
    data: {
      actor_id: data.actor ?? null,
      action: data.action,
      entity_type: 'fixture',
      entity_id: entityId,
      after_data: data.after ?? {},
      occurred_at: new Date(data.at),
    },
  });

beforeAll(async () => {
  [auditor, ownAuditor, client] = await Promise.all([
    staffWith(['audit:view']),
    staffWith(['audit:view'], 'own'),
    newClient(),
  ]);
  await entry({ actor: auditor.id, action: `${tag}.create`, at: '2026-03-01T10:00:00+02:00' });
  await entry({ actor: ownAuditor.id, action: `${tag}.update`, at: '2026-03-02T23:30:00+02:00' });
  await entry({
    actor: null,
    action: `${tag}.secret`,
    at: '2026-03-03T09:00:00+02:00',
    after: {
      password: 'hunter2',
      nested: { api_key: 'k-123', refresh_token: 'r-1', list: ['Bearer abc.def', 'plain'] },
      jwt_copy: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl',
      stripe: 'sk_live_51abcdef',
      key_pem: '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----',
      note: 'fine',
      count: 3,
    },
  });
});
afterAll(async () => {
  await prisma.$disconnect();
});

const ids = (res: request.Response) =>
  (res.body.results as { action: string }[]).map((r) => r.action);

describe('audit logs', () => {
  it('needs staff with audit:view', async () => {
    expectError(
      await api.get('/api/v1/admin/audit-logs').set(client.auth),
      403,
      'PERMISSION_DENIED',
    );
    const other = await staffWith(['settings:view']);
    expectError(await adminGet(other, '/audit-logs'), 403, 'PERMISSION_DENIED');
    expectError(await adminGet(other, '/audit-logs/1'), 403, 'PERMISSION_DENIED');
  });

  it('filters by actor, action prefix, entity and Malawi date range, newest first', async () => {
    const all = await adminGet(
      auditor,
      `/audit-logs?action=${tag}.&entity_type=fixture&entity_id=${entityId}`,
    );
    expect(all.status, JSON.stringify(all.body)).toBe(200);
    expect(ids(all)).toEqual([`${tag}.secret`, `${tag}.update`, `${tag}.create`]);
    expect(all.body.results[0]).not.toHaveProperty('after');

    expect(ids(await adminGet(auditor, `/audit-logs?action=${tag}.&actor=${auditor.id}`))).toEqual([
      `${tag}.create`,
    ]);
    expect(ids(await adminGet(auditor, `/audit-logs?action=${tag}.up`))).toEqual([`${tag}.update`]);
    // 23:30 Malawi time on 2 March is still 2 March.
    expect(
      ids(await adminGet(auditor, `/audit-logs?action=${tag}.&from=2026-03-02&to=2026-03-02`)),
    ).toEqual([`${tag}.update`]);
    const paged = await adminGet(auditor, `/audit-logs?action=${tag}.&page_size=2&page=2`);
    expect(paged.body).toMatchObject({ count: 3, results: [{ action: `${tag}.create` }] });

    // Scope own: only the staff member's own actions.
    expect(ids(await adminGet(ownAuditor, `/audit-logs?action=${tag}.`))).toEqual([
      `${tag}.update`,
    ]);

    for (const query of [
      'actor=nobody',
      'from=2026-03-05&to=2026-03-01',
      'action=Bad Action',
      'request_id=abc',
      'sort=action',
    ]) {
      expectError(await adminGet(auditor, `/audit-logs?${query}`), 400, 'VALIDATION_ERROR');
    }
  });

  it('detail redacts secret keys and secret-looking values again on read', async () => {
    const list = await adminGet(auditor, `/audit-logs?action=${tag}.secret`);
    const id = list.body.results[0].id as string;
    const res = await adminGet(auditor, `/audit-logs/${id}`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.after).toEqual({
      password: '[REDACTED]',
      nested: { api_key: '[REDACTED]', refresh_token: '[REDACTED]', list: ['[REDACTED]', 'plain'] },
      jwt_copy: '[REDACTED]',
      stripe: '[REDACTED]',
      key_pem: '[REDACTED]',
      note: 'fine',
      count: 3,
    });
    for (const secret of ['hunter2', 'k-123', 'sk_live', 'eyJhbGci', 'PRIVATE KEY']) {
      expect(JSON.stringify(res.body)).not.toContain(secret);
    }
    expectError(await adminGet(auditor, '/audit-logs/abc'), 400, 'VALIDATION_ERROR');
    expectError(await adminGet(auditor, '/audit-logs/999999999999999'), 404, 'NOT_FOUND');
    const other = (await adminGet(auditor, `/audit-logs?action=${tag}.create`)).body.results[0]
      .id as string;
    expectError(await adminGet(ownAuditor, `/audit-logs/${other}`), 404, 'NOT_FOUND');
  });

  it('is read only: no route changes or deletes an entry', async () => {
    const id = (await adminGet(auditor, `/audit-logs?action=${tag}.create`)).body.results[0]
      .id as string;
    const admin = await staffWith(['audit:view', 'settings:edit', 'users:edit']);
    for (const method of ['put', 'patch', 'delete'] as const) {
      const res = await api[method](`/api/v1/admin/audit-logs/${id}`)
        .set(admin.auth)
        .send({ action: 'x' });
      expect(res.status).toBe(404);
    }
    expect((await api.post('/api/v1/admin/audit-logs').set(admin.auth).send({})).status).toBe(404);
    expect(await prisma.audit_logs.count({ where: { action: `${tag}.create` } })).toBe(1);
  });
});
