import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { adminGet, adminPatch, adminPost, staffWith } from '../../../../tests/helpers/admin.js';
import { expectError, uniqueEmail } from '../../../../tests/helpers/auth.js';
import {
  createProjectApi,
  newClient,
  sourceFile,
  type Client,
} from '../../../../tests/helpers/projects.js';
import { testIp } from '../../../../tests/helpers/public.js';
import {
  auditCount,
  createUserWithRoles,
  type SignedInUser,
} from '../../../../tests/helpers/staff.js';
import { seedNotificationTemplates } from '../../../../prisma/notification-templates.js';
import { app } from '../../../app.js';
import { prisma } from '../../../lib/prisma.js';
import { notificationsSettled } from '../../../services/notification.service.js';

const api = request(app);
// Staff alerts (ticket_created, new_enquiry) go to every matching staff member in the shared
// test database, one at a time.
vi.setConfig({ testTimeout: 30_000 });

const SUPPORT = ['support:view', 'support:reply', 'support:assign', 'requests:create'];
let client: Client;
let agent: SignedInUser;
let ownAgent: SignedInUser;
let viewer: SignedInUser;

beforeAll(async () => {
  // Reply emails need the new_message template (a fresh test database has none).
  await seedNotificationTemplates(prisma);
  [client, agent, ownAgent, viewer] = await Promise.all([
    newClient(),
    staffWith(SUPPORT),
    staffWith(SUPPORT, 'own'),
    staffWith(['support:view']),
  ]);
});
afterAll(async () => {
  await notificationsSettled();
  await prisma.$disconnect();
});

async function openTicket(owner: Client = client, subject = 'Cannot download my file') {
  const res = await api
    .post('/api/v1/support/tickets')
    .set(owner.auth)
    .send({ subject, description: 'The download link says expired.', category: 'delivery' });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return { id: res.body.id as string, conversationId: res.body.conversation_id as string };
}
const clientTicket = (id: string, owner: Client = client) =>
  api.get(`/api/v1/support/tickets/${id}`).set(owner.auth);
const ticketStatus = async (id: string) =>
  prisma.support_tickets.findUniqueOrThrow({
    where: { id },
    select: { status: true, first_responded_at: true, resolved_at: true, assigned_to: true },
  });

async function clientEvents(userId: string, conversationId: string) {
  await notificationsSettled();
  const rows = await prisma.notifications.findMany({
    where: { user_id: userId, event_type: 'new_message', entity_id: conversationId },
    select: { id: true, title: true, body: true, data: true },
  });
  const emails = await prisma.notification_deliveries.count({
    where: { notification_id: { in: rows.map((r) => r.id) }, channel: 'email' },
  });
  return { rows, emails };
}

describe('access', () => {
  it('needs staff with the spec permission; bad input is 400', async () => {
    const { id } = await openTicket();
    expectError(
      await api.get('/api/v1/admin/support/tickets').set(client.auth),
      403,
      'PERMISSION_DENIED',
    );
    expectError(
      await api.get('/api/v1/admin/enquiries').set(client.auth),
      403,
      'PERMISSION_DENIED',
    );
    const other = await staffWith(['finance:view']);
    for (const path of ['/support/tickets', '/enquiries', '/conversations']) {
      expectError(await adminGet(other, path), 403, 'PERMISSION_DENIED');
      expect((await adminGet(viewer, path)).status).toBe(200);
    }
    expectError(
      await adminPost(viewer, `/support/tickets/${id}/reply`, { body: 'Hi' }),
      403,
      'PERMISSION_DENIED',
    );
    expectError(
      await adminPost(viewer, `/support/tickets/${id}/note`, { body: 'Hi' }),
      403,
      'PERMISSION_DENIED',
    );
    expectError(
      await adminPost(viewer, `/support/tickets/${id}/assign`, { assignee_id: null }),
      403,
      'PERMISSION_DENIED',
    );
    const linguist = await createUserWithRoles(['linguist'], 'linguist');
    expectError(await adminGet(linguist, '/support/tickets'), 403, 'PERMISSION_DENIED');

    expectError(await adminGet(agent, '/support/tickets?status=lost'), 400, 'VALIDATION_ERROR');
    expectError(
      await adminGet(agent, '/support/tickets?from=2026-02-02&to=2026-02-01'),
      400,
      'VALIDATION_ERROR',
    );
    expectError(
      await adminPost(agent, `/support/tickets/${id}/reply`, { body: '  ' }),
      400,
      'VALIDATION_ERROR',
    );
    expectError(
      await adminPost(agent, `/support/tickets/${id}/reply`, {
        body: 'Hi',
        file_ids: [randomUUID()],
      }),
      400,
      'VALIDATION_ERROR',
    );
    expectError(
      await adminPatch(agent, `/support/tickets/${id}`, { status: 'resolved' }),
      400,
      'VALIDATION_ERROR',
    );
    expectError(await adminPatch(agent, `/support/tickets/${id}`, {}), 400, 'VALIDATION_ERROR');
    expectError(await adminGet(agent, `/support/tickets/${randomUUID()}`), 404, 'NOT_FOUND');
  });

  it('scope own: only tickets assigned to the staff member', async () => {
    const mine = await openTicket();
    const notMine = await openTicket();
    const assigned = await adminPost(agent, `/support/tickets/${mine.id}/assign`, {
      assignee_id: ownAgent.id,
    });
    expect(assigned.status, JSON.stringify(assigned.body)).toBe(200);
    expect(assigned.body).toMatchObject({
      changed: true,
      ticket: { assignee: { id: ownAgent.id } },
    });
    expect(await auditCount(mine.id, 'ticket.assign')).toBe(1);

    const list = await adminGet(ownAgent, '/support/tickets?page_size=100');
    const ids = (list.body.results as { id: string }[]).map((t) => t.id);
    expect(ids).toContain(mine.id);
    expect(ids).not.toContain(notMine.id);
    expect(
      (list.body.results as { assignee: { id: string } }[]).every(
        (t) => t.assignee.id === ownAgent.id,
      ),
    ).toBe(true);
    expect((await adminGet(ownAgent, `/support/tickets/${mine.id}`)).status).toBe(200);
    expectError(await adminGet(ownAgent, `/support/tickets/${notMine.id}`), 404, 'NOT_FOUND');
    expectError(
      await adminPost(ownAgent, `/support/tickets/${notMine.id}/reply`, { body: 'Hi' }),
      404,
      'NOT_FOUND',
    );
    const filtered = await adminGet(
      agent,
      `/support/tickets?assignee=${ownAgent.id}&category=delivery`,
    );
    expect((filtered.body.results as { id: string }[]).map((t) => t.id)).toEqual([mine.id]);
    // The assignee joined the ticket's conversation, so client replies reach them.
    expect(
      await prisma.conversation_participants.count({
        where: { conversation_id: mine.conversationId, user_id: ownAgent.id },
      }),
    ).toBe(1);
    expectError(
      await adminPost(agent, `/support/tickets/${mine.id}/assign`, { assignee_id: client.id }),
      422,
      'INVALID_ASSIGNEE',
    );
  });
});

describe('replies and internal notes', () => {
  it('a reply is the first response and notifies the client (email throttled); notes never leak', async () => {
    const { id, conversationId } = await openTicket();
    const reply = await adminPost(agent, `/support/tickets/${id}/reply`, {
      body: 'We are sending a new link.',
    });
    expect(reply.status, JSON.stringify(reply.body)).toBe(201);
    expect(reply.body).toMatchObject({
      ticket: { status: 'in_progress' },
      message: { internal: false },
    });
    const state = await ticketStatus(id);
    expect(state.first_responded_at).not.toBeNull();
    expect(
      await prisma.status_history.count({
        where: { entity_type: 'ticket', entity_id: id, to_status: 'in_progress' },
      }),
    ).toBe(1);
    expect(await auditCount(id, 'ticket.reply')).toBe(1);

    // The throttle reads earlier deliveries: let the first email be recorded.
    await notificationsSettled();
    const second = await adminPost(agent, `/support/tickets/${id}/reply`, { body: 'Here it is.' });
    expect(second.status).toBe(201);
    const afterReplies = await clientEvents(client.id, conversationId);
    expect(afterReplies.rows).toHaveLength(2);
    expect(afterReplies.emails).toBe(1); // at most one email per 15 minutes per conversation

    const SECRET = `INTERNAL-${randomUUID()}`;
    const note = await adminPost(agent, `/support/tickets/${id}/note`, {
      body: `Client is upset. ${SECRET}`,
    });
    expect(note.status, JSON.stringify(note.body)).toBe(201);
    expect(note.body.message).toMatchObject({ internal: true, message_type: 'internal' });
    expect(await auditCount(id, 'ticket.note')).toBe(1);

    // Staff see the note in the thread.
    const staffView = await adminGet(agent, `/support/tickets/${id}`);
    expect(
      (staffView.body.messages as { internal: boolean }[]).filter((m) => m.internal),
    ).toHaveLength(1);

    // The client sees it nowhere: ticket, conversation messages, conversation list, notifications.
    const views = [
      await clientTicket(id),
      await api.get(`/api/v1/conversations/${conversationId}/messages`).set(client.auth),
      await api.get('/api/v1/conversations').set(client.auth),
      await api.get('/api/v1/support/tickets').set(client.auth),
      await api.get('/api/v1/notifications').set(client.auth),
    ];
    for (const res of views) {
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(JSON.stringify(res.body)).not.toContain(SECRET);
    }
    expect((await clientTicket(id)).body.messages).toHaveLength(3); // description + 2 replies
    const afterNote = await clientEvents(client.id, conversationId);
    expect(afterNote.rows).toHaveLength(2); // no notification for the note
    expect(JSON.stringify(afterNote.rows)).not.toContain(SECRET);
    const deliveries = await prisma.notification_deliveries.findMany({
      where: { user_id: client.id },
    });
    expect(JSON.stringify(deliveries)).not.toContain(SECRET);
    // The note does not count as unread for the client.
    const list = await api.get('/api/v1/conversations').set(client.auth);
    const convo = (list.body.results as { id: string; unread_count: number }[]).find(
      (c) => c.id === conversationId,
    )!;
    expect(convo.unread_count).toBe(2);
  });
});

describe('status, resolve and reopen', () => {
  it('patches with history; resolves with a closing message; a client reply reopens it', async () => {
    const { id } = await openTicket();
    const patched = await adminPatch(agent, `/support/tickets/${id}`, {
      priority: 'high',
      category: 'billing',
      status: 'waiting',
      reason: 'Asked for the invoice number',
    });
    expect(patched.status, JSON.stringify(patched.body)).toBe(200);
    expect(patched.body).toMatchObject({
      priority: 'high',
      category: 'billing',
      status: 'waiting',
    });
    expect(await auditCount(id, 'ticket.update')).toBe(1);

    const resolved = await adminPost(agent, `/support/tickets/${id}/resolve`, {
      message: 'Fixed, closing this.',
    });
    expect(resolved.status, JSON.stringify(resolved.body)).toBe(200);
    expect(resolved.body).toMatchObject({
      changed: true,
      ticket: { status: 'resolved' },
      message: { body: 'Fixed, closing this.' },
    });
    expect((await ticketStatus(id)).resolved_at).not.toBeNull();
    expect(await auditCount(id, 'ticket.resolve')).toBe(1);
    const again = await adminPost(agent, `/support/tickets/${id}/resolve`, {});
    expect(again.body.changed).toBe(false);

    const clientReply = await api
      .post(`/api/v1/support/tickets/${id}/replies`)
      .set(client.auth)
      .send({ body: 'It still does not work.' });
    expect(clientReply.status, JSON.stringify(clientReply.body)).toBe(201);
    expect(await ticketStatus(id)).toMatchObject({ status: 'open', resolved_at: null });

    const closed = await api.post(`/api/v1/support/tickets/${id}/close`).set(client.auth).send({});
    expect(closed.status).toBe(200);
    expectError(
      await adminPost(agent, `/support/tickets/${id}/reply`, { body: 'Hello?' }),
      409,
      'TICKET_CLOSED',
    );
    expectError(
      await adminPatch(agent, `/support/tickets/${id}`, { priority: 'low' }),
      409,
      'TICKET_CLOSED',
    );
    expectError(await adminPost(agent, `/support/tickets/${id}/resolve`, {}), 409, 'TICKET_CLOSED');
  });
});

describe('enquiries', () => {
  const submit = (body: object) =>
    api
      .post('/api/v1/public/enquiries')
      .set('X-Forwarded-For', testIp())
      .send({
        name: 'Thoko Phiri',
        consent_privacy: true,
        message: 'Please call me.',
        ...body,
      });

  it('lists untrusted text verbatim as plain text; patch adds status, assignee and a note', async () => {
    const email = uniqueEmail();
    const html = '<script>alert("x")</script><b>Hello</b>';
    // Every utm key, so the reference documents them all.
    const utm = {
      utm_source: 'facebook',
      utm_medium: 'social',
      utm_campaign: 'launch',
      utm_term: 'transcription',
      utm_content: 'banner',
    };
    const sent = await submit({ email, subject: 'Quote <i>please</i>', message: html, utm });
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);
    const list = await adminGet(viewer, `/enquiries?q=${encodeURIComponent(email)}`);
    expect(list.status).toBe(200);
    expect(list.body.results).toHaveLength(1);
    expect(list.body.results[0]).toMatchObject({
      message: html,
      message_format: 'text',
      status: 'new',
      utm,
    });

    const id = sent.body.id as string;
    expectError(
      await adminPatch(viewer, `/enquiries/${id}`, { status: 'contacted' }),
      403,
      'PERMISSION_DENIED',
    );
    expectError(
      await adminPatch(agent, `/enquiries/${id}`, { status: 'converted' }),
      400,
      'VALIDATION_ERROR',
    );
    expectError(
      await adminPatch(agent, `/enquiries/${id}`, { notes: 'x' }),
      400,
      'VALIDATION_ERROR',
    );
    const res = await adminPatch(agent, `/enquiries/${id}`, {
      status: 'contacted',
      assigned_to: agent.id,
      note: 'Called, left a voicemail',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ status: 'contacted', assignee: { id: agent.id } });
    expect(
      await prisma.internal_notes.count({ where: { entity_type: 'enquiry', entity_id: id } }),
    ).toBe(1);
    expect(await auditCount(id, 'enquiry.update')).toBe(1);
    const filtered = await adminGet(
      agent,
      `/enquiries?status=contacted&assignee=me&q=${encodeURIComponent(email)}`,
    );
    expect(filtered.body.count).toBe(1);
  });

  it('GET /admin/enquiries/{id}: the list item; 404 outside scope; 403 and 400', async () => {
    const email = uniqueEmail();
    const sent = await submit({ email, subject: 'One enquiry' });
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);
    const id = sent.body.id as string;

    const one = await adminGet(viewer, `/enquiries/${id}`);
    expect(one.status, JSON.stringify(one.body)).toBe(200);
    expect(one.body).toMatchObject({ id, subject: 'One enquiry', message_format: 'text' });
    const list = await adminGet(viewer, `/enquiries?q=${encodeURIComponent(email)}`);
    expect(one.body).toEqual(list.body.results[0]);

    // Scope own: not assigned to ownAgent yet, so 404 (never 403); visible once assigned.
    expectError(await adminGet(ownAgent, `/enquiries/${id}`), 404, 'NOT_FOUND');
    await adminPatch(agent, `/enquiries/${id}`, { assigned_to: ownAgent.id });
    expect((await adminGet(ownAgent, `/enquiries/${id}`)).status).toBe(200);

    expectError(await adminGet(viewer, `/enquiries/${randomUUID()}`), 404, 'NOT_FOUND');
    expectError(
      await api.get(`/api/v1/admin/enquiries/${id}`).set(client.auth),
      403,
      'PERMISSION_DENIED',
    );
    expectError(await adminGet(viewer, '/enquiries/not-a-uuid'), 400, 'VALIDATION_ERROR');
  });

  it('converts to an invited client and a draft project; never duplicates an account', async () => {
    const email = uniqueEmail();
    const first = await submit({
      email: email.toUpperCase(),
      phone: '+265 881 000 111'.replace('000', String(Date.now()).slice(-3)),
      subject: 'Interview transcripts',
    });
    const id = first.body.id as string;
    expectError(await adminPost(viewer, `/enquiries/${id}/convert`, {}), 403, 'PERMISSION_DENIED');
    expectError(
      await adminPost(agent, `/enquiries/${id}/convert`, { title: '' }),
      400,
      'VALIDATION_ERROR',
    );
    const res = await adminPost(agent, `/enquiries/${id}/convert`, { currency: 'USD' });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toMatchObject({
      enquiry: { status: 'converted' },
      client: { created: true, status: 'invited', email },
      project: { title: 'Interview transcripts', status: 'draft' },
      invitation: { sent_by: 'email' },
    });
    const clientId = res.body.client.id as string;
    expect(await auditCount(id, 'enquiry.convert')).toBe(1);
    expect(await auditCount(clientId, 'client.create')).toBe(1);
    expectError(
      await adminPost(agent, `/enquiries/${id}/convert`, {}),
      409,
      'ENQUIRY_ALREADY_CONVERTED',
    );
    expectError(
      await adminPatch(agent, `/enquiries/${id}`, { status: 'closed' }),
      409,
      'ENQUIRY_CONVERTED',
    );

    // Same email, other case: linked to the same account.
    const second = await submit({ email, subject: 'Another job' });
    const linked = await adminPost(agent, `/enquiries/${second.body.id}/convert`, {});
    expect(linked.status, JSON.stringify(linked.body)).toBe(201);
    expect(linked.body.client).toMatchObject({ id: clientId, created: false });
    expect(
      await prisma.users.count({ where: { email: { equals: email, mode: 'insensitive' } } }),
    ).toBe(1);

    // Phone only, matching the same account.
    const phone = (await prisma.users.findUniqueOrThrow({ where: { id: clientId } })).phone!;
    const third = await submit({ phone, subject: 'By phone' });
    const byPhone = await adminPost(agent, `/enquiries/${third.body.id}/convert`, {});
    expect(byPhone.body.client).toMatchObject({ id: clientId, created: false });
    expect(await prisma.projects.count({ where: { client_user_id: clientId } })).toBe(3);

    // An existing client (active) is linked too; a staff email is refused.
    const existing = await submit({ email: client.email, subject: 'From an existing client' });
    const toExisting = await adminPost(agent, `/enquiries/${existing.body.id}/convert`, {});
    expect(toExisting.body.client).toMatchObject({ id: client.id, created: false });
    const staffEnquiry = await submit({ email: agent.email });
    expectError(
      await adminPost(agent, `/enquiries/${staffEnquiry.body.id}/convert`, {}),
      409,
      'NOT_A_CLIENT',
    );
    const twoPeople = await submit({ email: client.email, phone });
    expectError(
      await adminPost(agent, `/enquiries/${twoPeople.body.id}/convert`, {}),
      409,
      'CONTACT_MATCHES_TWO_USERS',
    );
    const joinTeam = await prisma.enquiries.create({
      data: {
        enquiry_type: 'join_team',
        name: 'Applicant',
        email: uniqueEmail(),
        consent_privacy: true,
      },
    });
    expectError(
      await adminPost(agent, `/enquiries/${joinTeam.id}/convert`, {}),
      409,
      'ENQUIRY_NOT_CONVERTIBLE',
    );
  });
});

describe('conversations', () => {
  it('staff messages behave like client messages; notes are not unread; files must be your own', async () => {
    const project = await createProjectApi(client);
    expect(project.status).toBe(201);
    const projectId = project.body.id as string;
    const opened = await api.get(`/api/v1/projects/${projectId}/conversation`).set(client.auth);
    expect(opened.status, JSON.stringify(opened.body)).toBe(200);
    const conversationId = opened.body.id as string;
    const clientMessage = await api
      .post(`/api/v1/conversations/${conversationId}/messages`)
      .set(client.auth)
      .send({ body: 'When will it be ready?' });
    expect(clientMessage.status).toBe(201);

    const waiting = await adminGet(agent, `/conversations?needs_reply=true&project=${projectId}`);
    expect(waiting.status, JSON.stringify(waiting.body)).toBe(200);
    expect(waiting.body.results).toEqual([
      expect.objectContaining({
        id: conversationId,
        needs_reply: true,
        is_participant: false,
        unread_count: null,
      }),
    ]);
    expectError(await adminGet(agent, '/conversations?needs_reply=maybe'), 400, 'VALIDATION_ERROR');
    // Scope own: the project is not theirs.
    expect((await adminGet(ownAgent, `/conversations?project=${projectId}`)).body.count).toBe(0);
    expectError(
      await adminPost(ownAgent, `/conversations/${conversationId}/messages`, { body: 'Hi' }),
      404,
      'NOT_FOUND',
    );

    const unread = async () => {
      const res = await api.get('/api/v1/conversations').set(client.auth);
      return (res.body.results as { id: string; unread_count: number }[]).find(
        (c) => c.id === conversationId,
      )!.unread_count;
    };
    expect(await unread()).toBe(0);
    const sent = await adminPost(agent, `/conversations/${conversationId}/messages`, {
      body: 'Tomorrow.',
    });
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);
    expect(sent.body).toMatchObject({ internal: false, message_type: 'user' });
    expect(await unread()).toBe(1);
    const note = await adminPost(agent, `/conversations/${conversationId}/messages`, {
      body: 'Linguist is late',
      internal: true,
    });
    expect(note.status).toBe(201);
    expect(await unread()).toBe(1);
    expect(await auditCount(conversationId, 'conversation.message')).toBe(1);
    expect(await auditCount(conversationId, 'conversation.note')).toBe(1);
    const events = await clientEvents(client.id, conversationId);
    expect(events.rows).toHaveLength(1);

    const replied = await adminGet(agent, `/conversations?needs_reply=false&project=${projectId}`);
    expect(replied.body.results[0]).toMatchObject({
      needs_reply: false,
      is_participant: true,
      unread_count: 0,
    });

    // A client's file cannot be attached by staff.
    const clientsFile = await sourceFile(projectId, client.id, { kind: 'attachment' });
    expectError(
      await adminPost(agent, `/conversations/${conversationId}/messages`, {
        body: 'See file',
        file_ids: [clientsFile.id],
      }),
      400,
      'VALIDATION_ERROR',
    );
    expectError(
      await adminPost(agent, `/conversations/${conversationId}/messages`, { body: 'x', extra: 1 }),
      400,
      'VALIDATION_ERROR',
    );
  });

  it('a message on a support conversation is a ticket reply (first response, audit)', async () => {
    const { id, conversationId } = await openTicket();
    const res = await adminPost(agent, `/conversations/${conversationId}/messages`, {
      body: 'Looking into it.',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(await ticketStatus(id)).toMatchObject({ status: 'in_progress' });
    expect(await auditCount(id, 'ticket.reply')).toBe(1);
    const list = await adminGet(
      agent,
      `/conversations?type=support&q=${(await adminGet(agent, `/support/tickets/${id}`)).body.reference}`,
    );
    expect(list.body.results[0]).toMatchObject({ id: conversationId, ticket: { id } });
  });
});
