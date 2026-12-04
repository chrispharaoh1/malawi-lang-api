import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedNotificationTemplates } from '../../../prisma/notification-templates.js';
import { expectError } from '../../../tests/helpers/auth.js';
import { setOrgRole } from '../../../tests/helpers/billing.js';
import { queuedProject } from '../../../tests/helpers/deliverables.js';
import { createOrganisation } from '../../../tests/helpers/files.js';
import { newClient, pricedService, relogin, type Client } from '../../../tests/helpers/projects.js';
import {
  createCustomRole,
  createUserWithRoles,
  type SignedInUser,
} from '../../../tests/helpers/staff.js';
import { app } from '../../app.js';
import { prisma } from '../../lib/prisma.js';
import { notificationsSettled } from '../../services/notification.service.js';
import { settingsService } from '../../services/settings.service.js';

const api = request(app);

/** A typed view of a JSON array in a response. */
const rows = <T>(value: unknown) => value as T[];

let owner: Client;
let member: Client;
let stranger: Client;
let staff: SignedInUser;
let serviceCode: string;

beforeAll(async () => {
  await seedNotificationTemplates(prisma);
  [owner, member, stranger] = await Promise.all([newClient(), newClient(), newClient()]);
  await createOrganisation([owner.id, member.id]);
  await setOrgRole(member.id, 'member');
  await Promise.all([relogin(owner), relogin(member)]);
  serviceCode = (await pricedService()).code;
  const role = await createCustomRole([{ code: 'support:view', scope: 'all' }]);
  staff = await createUserWithRoles([role.id]);
});
afterAll(async () => {
  await notificationsSettled();
  await prisma.$disconnect();
});

const get = (client: Client, path: string) => api.get(`/api/v1${path}`).set(client.auth);
const post = (client: Client, path: string, body: object = {}) =>
  api.post(`/api/v1${path}`).set(client.auth).send(body);
const ticketBody = (overrides: object = {}) => ({
  subject: 'Cannot download my transcript',
  description: 'The download button does nothing.',
  category: 'technical',
  ...overrides,
});
async function openTicket(client: Client, overrides: object = {}) {
  const res = await post(client, '/support/tickets', ticketBody(overrides));
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body as { id: string; conversation_id: string; status: string };
}
const setStatus = (id: string, status: string) =>
  prisma.support_tickets.update({ where: { id }, data: { status } });

describe('opening tickets', () => {
  it('creates the ticket, its support conversation and the first message', async () => {
    const before = Date.now();
    const res = await post(owner, '/support/tickets', ticketBody());
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toMatchObject({
      subject: 'Cannot download my transcript',
      category: 'technical',
      priority: 'normal',
      status: 'open',
      source: 'portal',
      project: null,
    });
    expect(res.body.reference).toMatch(/^TCK/);
    const hours = await settingsService.supportFirstResponseHours();
    const due = new Date(res.body.first_response_due_at as string).getTime();
    expect(due).toBeGreaterThanOrEqual(before + hours * 3_600_000 - 1000);
    expect(due).toBeLessThanOrEqual(Date.now() + hours * 3_600_000 + 1000);
    expect(res.body.messages).toHaveLength(1);
    expect(res.body.messages[0]).toMatchObject({
      body: 'The download button does nothing.',
      sender: { id: owner.id },
    });
    const conversation = await prisma.conversations.findUniqueOrThrow({
      where: { id: res.body.conversation_id as string },
      include: { conversation_participants: true },
    });
    expect(conversation).toMatchObject({ conversation_type: 'support', ticket_id: res.body.id });
    expect(conversation.conversation_participants.map((p) => p.user_id)).toEqual([owner.id]);
    await notificationsSettled();
    expect(
      await prisma.notifications.count({
        where: { user_id: staff.id, event_type: 'ticket_created', entity_id: res.body.id },
      }),
    ).toBe(1);
  });

  it('links a project the user can see, and 404s for others', async () => {
    const { projectId } = await queuedProject(owner, serviceCode);
    const linked = await post(member, '/support/tickets', ticketBody({ project_id: projectId }));
    expect(linked.status, JSON.stringify(linked.body)).toBe(201);
    expect(linked.body.project.id).toBe(projectId);
    expectError(
      await post(stranger, '/support/tickets', ticketBody({ project_id: projectId })),
      404,
      'NOT_FOUND',
    );
  });

  it('validates the body', async () => {
    for (const body of [
      ticketBody({ subject: '' }),
      ticketBody({ category: 'complaint' }),
      ticketBody({ priority: 'urgent' }),
      ticketBody({ project_id: 'x' }),
      { subject: 'No description' },
    ]) {
      expectError(await post(owner, '/support/tickets', body), 400, 'VALIDATION_ERROR');
    }
    expectError(await api.post('/api/v1/support/tickets').send(ticketBody()), 401, 'UNAUTHORIZED');
  });

  it('is open to staff and linguist accounts too (own tickets only)', async () => {
    const linguist = await createUserWithRoles([], 'linguist');
    const res = await api.post('/api/v1/support/tickets').set(linguist.auth).send(ticketBody());
    expect(res.status).toBe(201);
    const list = await api.get('/api/v1/support/tickets').set(linguist.auth);
    expect(rows<{ id: string }>(list.body.results).map((t) => t.id)).toEqual([res.body.id]);
  });
});

describe('seeing tickets', () => {
  it('shows own and organisation tickets, filters by status, hides others', async () => {
    const mine = await openTicket(owner, { subject: 'Org ticket' });
    const closed = await openTicket(owner, { subject: 'Closed one' });
    await setStatus(closed.id, 'closed');

    const list = await get(member, '/support/tickets?page_size=100');
    const ids = rows<{ id: string }>(list.body.results).map((t) => t.id);
    expect(ids).toEqual(expect.arrayContaining([mine.id, closed.id]));
    const open = await get(member, '/support/tickets?status=closed&page_size=100');
    expect(rows<{ status: string }>(open.body.results).every((t) => t.status === 'closed')).toBe(
      true,
    );
    expect((await get(member, `/support/tickets/${mine.id}`)).status).toBe(200);

    expect(
      rows<{ id: string }>((await get(stranger, '/support/tickets')).body.results).map((t) => t.id),
    ).not.toContain(mine.id);
    expectError(await get(stranger, `/support/tickets/${mine.id}`), 404, 'NOT_FOUND');
    expectError(
      await post(stranger, `/support/tickets/${mine.id}/replies`, { body: 'Hi' }),
      404,
      'NOT_FOUND',
    );
    expectError(await post(stranger, `/support/tickets/${mine.id}/close`), 404, 'NOT_FOUND');
    expectError(await get(owner, '/support/tickets?status=lost'), 400, 'VALIDATION_ERROR');
  });

  it('never shows internal notes in the thread', async () => {
    const ticket = await openTicket(owner);
    await prisma.messages.create({
      data: {
        conversation_id: ticket.conversation_id,
        sender_id: staff.id,
        message_type: 'internal',
        body: 'Internal: known bug',
      },
    });
    const res = await get(owner, `/support/tickets/${ticket.id}`);
    expect(res.body.messages).toHaveLength(1);
    expect(JSON.stringify(res.body)).not.toContain('Internal');
  });
});

describe('replies and closing', () => {
  it('adds replies; a resolved or waiting ticket opens again', async () => {
    const ticket = await openTicket(owner);
    for (const before of ['resolved', 'waiting']) {
      await setStatus(ticket.id, before);
      const res = await post(member, `/support/tickets/${ticket.id}/replies`, {
        body: `Still broken (${before})`,
      });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      expect(res.body.ticket.status).toBe('open');
      expect(res.body.message.body).toBe(`Still broken (${before})`);
    }
    const detail = await get(owner, `/support/tickets/${ticket.id}`);
    expect(detail.body.messages).toHaveLength(3);
    await notificationsSettled();
    expect(
      await prisma.notifications.count({
        where: { user_id: staff.id, event_type: 'ticket_reply', entity_id: ticket.id },
      }),
    ).toBe(2);
    // The replying member became a participant of the support conversation.
    expect(
      await prisma.conversation_participants.count({
        where: { conversation_id: ticket.conversation_id, user_id: member.id },
      }),
    ).toBe(1);
    expectError(
      await post(owner, `/support/tickets/${ticket.id}/replies`, { body: '' }),
      400,
      'VALIDATION_ERROR',
    );
  });

  it('closes a ticket; a closed ticket refuses replies and closing again', async () => {
    const ticket = await openTicket(owner);
    const closed = await post(owner, `/support/tickets/${ticket.id}/close`);
    expect(closed.status, JSON.stringify(closed.body)).toBe(200);
    expect(closed.body.status).toBe('closed');
    expect(closed.body.resolved_at).not.toBeNull();
    expectError(
      await post(owner, `/support/tickets/${ticket.id}/replies`, { body: 'One more thing' }),
      409,
      'TICKET_CLOSED',
    );
    // The generic conversation endpoint refuses too.
    expectError(
      await post(owner, `/conversations/${ticket.conversation_id}/messages`, { body: 'Hi' }),
      409,
      'TICKET_CLOSED',
    );
    expectError(await post(owner, `/support/tickets/${ticket.id}/close`), 409, 'TICKET_CLOSED');
    expectError(
      await post(owner, `/support/tickets/${ticket.id}/close`, { reason: 'x' }),
      400,
      'VALIDATION_ERROR',
    );
  });

  it('refuses attachments on support conversations (phase 1)', async () => {
    const ticket = await openTicket(owner);
    expectError(
      await post(owner, `/conversations/${ticket.conversation_id}/messages`, {
        body: 'Screenshot',
        file_ids: [crypto.randomUUID()],
      }),
      400,
      'VALIDATION_ERROR',
    );
  });
});
