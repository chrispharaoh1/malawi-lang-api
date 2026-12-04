import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedNotificationTemplates } from '../../../prisma/notification-templates.js';
import { expectError } from '../../../tests/helpers/auth.js';
import { newClient, type Client } from '../../../tests/helpers/projects.js';
import { app } from '../../app.js';
import { prisma } from '../../lib/prisma.js';
import { notificationsSettled, notify } from '../../services/notification.service.js';

const api = request(app);
const idsOf = (res: request.Response) =>
  (res.body as { results: { id: string }[] }).results.map((n) => n.id);

let owner: Client;
let other: Client;
const ids: string[] = [];

async function addNotification(user: Client, eventKey: 'project_submitted' | 'payment_failed') {
  const data =
    eventKey === 'project_submitted'
      ? { project_reference: 'PRJ-1', project_title: 'Radio', project_link: 'http://x/p' }
      : {
          payment_reference: 'PAY-1',
          invoice_reference: 'INV-1',
          amount: '10.00',
          currency: 'MWK',
          reason: 'Declined',
          invoice_link: 'http://x/i',
        };
  const result = await notify({
    userId: user.id,
    eventKey,
    data,
    entity: { type: 'project', id: randomUUID() },
  });
  return result.notificationId!;
}

beforeAll(async () => {
  await seedNotificationTemplates(prisma);
  owner = await newClient();
  other = await newClient();
  ids.push(await addNotification(owner, 'project_submitted'));
  ids.push(await addNotification(owner, 'payment_failed'));
  ids.push(await addNotification(owner, 'project_submitted'));
  await addNotification(other, 'project_submitted');
});
afterAll(async () => {
  await notificationsSettled();
  await prisma.$disconnect();
});

describe('GET /notifications', () => {
  it('lists only my notifications, newest first', async () => {
    const res = await api.get('/api/v1/notifications').set(owner.auth);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(idsOf(res)).toEqual([...ids].reverse());
    expect(res.body.results[0]).toMatchObject({
      event_type: 'project_submitted',
      title: 'We received your project',
      is_read: false,
      read_at: null,
      entity: { type: 'project' },
    });
    expect(res.body.results[0]).not.toHaveProperty('user_id');
  });

  it('filters by event_type and is_read', async () => {
    const byType = await api.get('/api/v1/notifications?event_type=payment_failed').set(owner.auth);
    expect(idsOf(byType)).toEqual([ids[1]]);
    const read = await api.get('/api/v1/notifications?is_read=true').set(owner.auth);
    expect(read.status).toBe(200);
  });

  it('paginates', async () => {
    const res = await api.get('/api/v1/notifications?page=1&page_size=2').set(owner.auth);
    expect(res.body.results).toHaveLength(2);
    expect(res.body.count).toBe(3);
    expect(res.body.next).toContain('page=2');
  });

  it('rejects invalid filters', async () => {
    expectError(
      await api.get('/api/v1/notifications?is_read=maybe').set(owner.auth),
      400,
      'VALIDATION_ERROR',
    );
    expectError(
      await api.get('/api/v1/notifications?page_size=500').set(owner.auth),
      400,
      'VALIDATION_ERROR',
    );
  });

  it('needs a signed-in user', async () => {
    expectError(await api.get('/api/v1/notifications'), 401, 'UNAUTHORIZED');
    expectError(await api.get('/api/v1/notifications/unread-count'), 401, 'UNAUTHORIZED');
    expectError(await api.post('/api/v1/notifications/read-all'), 401, 'UNAUTHORIZED');
  });
});

describe('reading notifications', () => {
  it('counts, marks one read, then all', async () => {
    const count = async (client: Client) =>
      (await api.get('/api/v1/notifications/unread-count').set(client.auth)).body.unread as number;
    expect(await count(owner)).toBe(3);

    const one = await api.post(`/api/v1/notifications/${ids[0]}/read`).set(owner.auth);
    expect(one.status, JSON.stringify(one.body)).toBe(200);
    expect(one.body).toMatchObject({ id: ids[0], is_read: true });
    expect(one.body.read_at).not.toBeNull();
    // Again: still read, read_at kept.
    const again = await api.post(`/api/v1/notifications/${ids[0]}/read`).set(owner.auth);
    expect(again.body.read_at).toBe(one.body.read_at);
    expect(await count(owner)).toBe(2);

    const unread = await api.get('/api/v1/notifications?is_read=false').set(owner.auth);
    expect(unread.body.results).toHaveLength(2);

    const all = await api.post('/api/v1/notifications/read-all').set(owner.auth);
    expect(all.status).toBe(200);
    expect(all.body).toEqual({ marked: 2, unread: 0 });
    expect(await count(owner)).toBe(0);
    // The other user's notifications are untouched.
    expect(await count(other)).toBe(1);
  });

  it("returns 404 for someone else's notification", async () => {
    const theirs = await prisma.notifications.findFirstOrThrow({ where: { user_id: other.id } });
    expectError(
      await api.post(`/api/v1/notifications/${theirs.id}/read`).set(owner.auth),
      404,
      'NOT_FOUND',
    );
    expectError(
      await api.post(`/api/v1/notifications/${randomUUID()}/read`).set(owner.auth),
      404,
      'NOT_FOUND',
    );
    const row = await prisma.notifications.findUniqueOrThrow({ where: { id: theirs.id } });
    expect(row.is_read).toBe(false);
  });

  it('rejects a bad id and a body with fields', async () => {
    expectError(
      await api.post('/api/v1/notifications/not-a-uuid/read').set(owner.auth),
      400,
      'VALIDATION_ERROR',
    );
    expectError(
      await api
        .post('/api/v1/notifications/read-all')
        .set(owner.auth)
        .send({ ids: [ids[0]] }),
      400,
      'VALIDATION_ERROR',
    );
  });
});
