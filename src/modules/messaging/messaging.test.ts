import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { seedNotificationTemplates } from '../../../prisma/notification-templates.js';
import { expectError } from '../../../tests/helpers/auth.js';
import { setOrgRole } from '../../../tests/helpers/billing.js';
import { queuedProject } from '../../../tests/helpers/deliverables.js';
import { createOrganisation, createStoredFile } from '../../../tests/helpers/files.js';
import { newClient, pricedService, relogin, type Client } from '../../../tests/helpers/projects.js';
import { createUserWithRoles } from '../../../tests/helpers/staff.js';
import { app } from '../../app.js';
import { prisma } from '../../lib/prisma.js';
import { notificationsSettled } from '../../services/notification.service.js';

const api = request(app);

/** A typed view of a JSON array in a response. */
const rows = <T>(value: unknown) => value as T[];

let owner: Client;
let billing: Client;
let member: Client;
let member2: Client;
let stranger: Client;
let serviceCode: string;
let projectId: string;

beforeAll(async () => {
  await seedNotificationTemplates(prisma);
  [owner, billing, member, member2, stranger] = await Promise.all([
    newClient(),
    newClient(),
    newClient(),
    newClient(),
    newClient(),
  ]);
  await createOrganisation([owner.id, billing.id, member.id, member2.id]);
  await setOrgRole(billing.id, 'billing');
  await setOrgRole(member.id, 'member');
  await setOrgRole(member2.id, 'member');
  await Promise.all([relogin(owner), relogin(billing), relogin(member), relogin(member2)]);
  serviceCode = (await pricedService()).code;
});
afterAll(async () => {
  await notificationsSettled();
  await prisma.$disconnect();
});

const get = (client: Client, path: string) => api.get(`/api/v1${path}`).set(client.auth);
const post = (client: Client, path: string, body: object = {}) =>
  api.post(`/api/v1${path}`).set(client.auth).send(body);

/** A new project and its conversation id (created by the owner). */
async function newConversation(): Promise<string> {
  ({ projectId } = await queuedProject(owner, serviceCode));
  const res = await get(owner, `/projects/${projectId}/conversation`);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.id as string;
}

const send = (client: Client, conversationId: string, body: object) =>
  post(client, `/conversations/${conversationId}/messages`, body);
const newMessages = (userId: string, conversationId: string) =>
  prisma.notifications.count({
    where: { user_id: userId, event_type: 'new_message', entity_id: conversationId },
  });
const newMessageEmails = (userId: string, conversationId: string) =>
  prisma.notification_deliveries.count({
    where: {
      user_id: userId,
      channel: 'email',
      notifications: { event_type: 'new_message', entity_id: conversationId },
    },
  });
const isParticipant = async (userId: string, conversationId: string) =>
  (await prisma.conversation_participants.count({
    where: { user_id: userId, conversation_id: conversationId },
  })) === 1;

describe('project conversation', () => {
  it('is created once with the client and the org owners, managers and billing', async () => {
    ({ projectId } = await queuedProject(owner, serviceCode));
    const results = await Promise.all([
      get(owner, `/projects/${projectId}/conversation`),
      get(billing, `/projects/${projectId}/conversation`),
      get(member, `/projects/${projectId}/conversation`),
    ]);
    const ids = new Set(results.map((r) => r.body.id as string));
    expect(ids.size).toBe(1);
    expect(
      await prisma.conversations.count({
        where: { project_id: projectId, conversation_type: 'project' },
      }),
    ).toBe(1);
    const owners = results[0].body;
    expect(owners).toMatchObject({
      conversation_type: 'project',
      project: { id: projectId },
      is_participant: true,
      unread_count: 0,
    });
    expect(
      rows<{ user_id: string }>(owners.participants)
        .map((p) => p.user_id)
        .sort(),
    ).toEqual([owner.id, billing.id].sort());
  });

  it('does not add a plain member who only opens it', async () => {
    const conversationId = await newConversation();
    const res = await get(member, `/projects/${projectId}/conversation`);
    expect(res.body).toMatchObject({
      id: conversationId,
      is_participant: false,
      unread_count: null,
    });
    expect(await isParticipant(member.id, conversationId)).toBe(false);
  });

  it('is 404 for users who cannot see the project', async () => {
    const conversationId = await newConversation();
    expectError(await get(stranger, `/projects/${projectId}/conversation`), 404, 'NOT_FOUND');
    expectError(await get(stranger, `/conversations/${conversationId}/messages`), 404, 'NOT_FOUND');
    expectError(await send(stranger, conversationId, { body: 'Hi' }), 404, 'NOT_FOUND');
    expectError(await post(stranger, `/conversations/${conversationId}/read`), 404, 'NOT_FOUND');
    const linguist = await createUserWithRoles([], 'linguist');
    expectError(
      await api.get(`/api/v1/conversations/${conversationId}/messages`).set(linguist.auth),
      404,
      'NOT_FOUND',
    );
    expectError(await api.get(`/api/v1/conversations`), 401, 'UNAUTHORIZED');
  });
});

describe('plain organisation members', () => {
  it('read through the project and join when they send or mark read', async () => {
    const conversationId = await newConversation();
    expect((await send(owner, conversationId, { body: 'Files are uploaded' })).status).toBe(201);
    await notificationsSettled();

    // Readable, but not a participant: no list entry and no notification.
    const read = await get(member, `/conversations/${conversationId}/messages`);
    expect(read.status).toBe(200);
    expect(read.body.results).toHaveLength(1);
    const list = await get(member, '/conversations');
    expect(rows<{ id: string }>(list.body.results).map((c) => c.id)).not.toContain(conversationId);
    expect(await newMessages(member.id, conversationId)).toBe(0);
    expect(await newMessages(billing.id, conversationId)).toBe(1);

    // Marking read makes them a participant.
    const marked = await post(member, `/conversations/${conversationId}/read`);
    expect(marked.status, JSON.stringify(marked.body)).toBe(200);
    expect(marked.body.unread_count).toBe(0);
    expect(await isParticipant(member.id, conversationId)).toBe(true);
    expect(
      rows<{ id: string }>((await get(member, '/conversations')).body.results).map((c) => c.id),
    ).toContain(conversationId);
    await send(owner, conversationId, { body: 'Second note' });
    await notificationsSettled();
    expect(await newMessages(member.id, conversationId)).toBe(1);

    // Sending also makes a member a participant.
    expect(await isParticipant(member2.id, conversationId)).toBe(false);
    expect((await send(member2, conversationId, { body: 'Thanks' })).status).toBe(201);
    expect(await isParticipant(member2.id, conversationId)).toBe(true);
    await notificationsSettled();
    expect(await newMessages(member.id, conversationId)).toBe(2);
    expect(await newMessages(member2.id, conversationId)).toBe(0);
  });
});

describe('messages', () => {
  it('sends with sender details and updates last_message_at', async () => {
    const conversationId = await newConversation();
    const res = await send(owner, conversationId, { body: 'Hello team' });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toMatchObject({
      body: 'Hello team',
      message_type: 'user',
      channel: 'portal',
      status: 'sent',
      sender: { id: owner.id, user_type: 'client' },
      attachments: [],
      reply_to_id: null,
      edited_at: null,
    });
    const conversation = await prisma.conversations.findUniqueOrThrow({
      where: { id: conversationId },
    });
    expect(conversation.last_message_at).not.toBeNull();

    const reply = await send(billing, conversationId, { body: 'Got it', reply_to_id: res.body.id });
    expect(reply.body.reply_to_id).toBe(res.body.id);
  });

  it('validates the body', async () => {
    const conversationId = await newConversation();
    for (const body of [
      { body: '' },
      { body: 'x'.repeat(5001) },
      { body: 'Hi', extra: true },
      { body: 'Hi', reply_to_id: 'nope' },
    ]) {
      expectError(await send(owner, conversationId, body), 400, 'VALIDATION_ERROR');
    }
    // A reply to a message of another conversation.
    const other = await newConversation();
    const elsewhere = await send(owner, other, { body: 'Elsewhere' });
    expectError(
      await send(owner, conversationId, { body: 'Hi', reply_to_id: elsewhere.body.id }),
      400,
      'VALIDATION_ERROR',
    );
  });

  it('never shows internal notes to clients, and shows deleted messages as deleted', async () => {
    const conversationId = await newConversation();
    await send(owner, conversationId, { body: 'Visible' });
    const staff = await createUserWithRoles(['admin']);
    await prisma.messages.create({
      data: {
        conversation_id: conversationId,
        sender_id: staff.id,
        message_type: 'internal',
        body: 'Internal: client is slow to pay',
      },
    });
    const gone = await send(owner, conversationId, { body: 'Oops, wrong file' });
    await prisma.messages.update({
      where: { id: gone.body.id as string },
      data: { deleted_at: new Date() },
    });

    const res = await get(billing, `/conversations/${conversationId}/messages`);
    expect(
      rows<{ body: string; status: string }>(res.body.results).map((m) => [m.body, m.status]),
    ).toEqual([
      ['Visible', 'sent'],
      ['', 'deleted'],
    ]);
    expect(JSON.stringify(res.body)).not.toContain('Internal');
    const list = await get(billing, '/conversations');
    const entry = rows<{ id: string; unread_count: number; last_message: { status: string } }>(
      list.body.results,
    ).find((c) => c.id === conversationId)!;
    expect(entry.last_message.status).toBe('deleted');
    expect(JSON.stringify(list.body)).not.toContain('Internal');
    // Unread: the visible message only (not internal, not deleted).
    expect(entry.unread_count).toBe(1);
  });

  it('pages with a cursor: newest page first, ascending within a page', async () => {
    const conversationId = await newConversation();
    const base = Date.now() - 60_000;
    const ids: string[] = [];
    for (let i = 1; i <= 5; i += 1) {
      const m = await prisma.messages.create({
        data: {
          conversation_id: conversationId,
          sender_id: owner.id,
          body: `m${i}`,
          created_at: new Date(base + i * 1000),
        },
      });
      ids.push(m.id);
    }
    const page = async (query: string) => {
      const res = await get(owner, `/conversations/${conversationId}/messages${query}`);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      return res.body as { next_cursor: string | null; results: { body: string }[] };
    };
    const first = await page('?limit=2');
    expect(first.results.map((m) => m.body)).toEqual(['m4', 'm5']);
    const second = await page(`?limit=2&before=${first.next_cursor}`);
    expect(second.results.map((m) => m.body)).toEqual(['m2', 'm3']);
    const third = await page(`?limit=2&before=${second.next_cursor}`);
    expect(third.results.map((m) => m.body)).toEqual(['m1']);
    expect(third.next_cursor).toBeNull();
    // Exactly a full last page: no further cursor.
    const all = await page('?limit=5');
    expect(all.results).toHaveLength(5);
    expect(all.next_cursor).toBeNull();
    expect((await page('')).results).toHaveLength(5);

    expectError(
      await get(owner, `/conversations/${conversationId}/messages?before=garbage`),
      400,
      'VALIDATION_ERROR',
    );
    expectError(
      await get(owner, `/conversations/${conversationId}/messages?limit=101`),
      400,
      'VALIDATION_ERROR',
    );
    expectError(
      await get(owner, `/conversations/${conversationId}/messages?limit=0`),
      400,
      'VALIDATION_ERROR',
    );
  });

  it('attaches only own, finished attachment or reference files of the project', async () => {
    const conversationId = await newConversation();
    const file = async (overrides: {
      kind?: string;
      uploadedBy?: string;
      projectId?: string;
      status?: string;
    }) => {
      const stored = await createStoredFile({
        projectId: overrides.projectId ?? projectId,
        uploadedBy: overrides.uploadedBy ?? owner.id,
        uploadStatus: overrides.status,
      });
      await prisma.files.update({
        where: { id: stored.id },
        data: { kind: overrides.kind ?? 'attachment' },
      });
      return stored.id;
    };
    const good = await file({});
    const reference = await file({ kind: 'reference' });
    const res = await send(owner, conversationId, {
      body: 'See files',
      file_ids: [good, reference],
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(
      rows<{ file_id: string }>(res.body.attachments)
        .map((a) => a.file_id)
        .sort(),
    ).toEqual([good, reference].sort());
    expect(res.body.attachments[0]).toHaveProperty('name');
    expect(res.body.attachments[0]).toHaveProperty('size_bytes');

    const otherProject = (await queuedProject(owner, serviceCode)).projectId;
    for (const bad of [
      await file({ kind: 'source' }),
      await file({ uploadedBy: billing.id }),
      await file({ projectId: otherProject }),
      await file({ status: 'uploading' }),
      crypto.randomUUID(),
    ]) {
      expectError(
        await send(owner, conversationId, { body: 'Bad', file_ids: [bad] }),
        400,
        'VALIDATION_ERROR',
      );
    }
    const six = Array.from({ length: 6 }, () => crypto.randomUUID());
    expectError(
      await send(owner, conversationId, { body: 'Too many', file_ids: six }),
      400,
      'VALIDATION_ERROR',
    );
    expectError(
      await send(owner, conversationId, { body: 'Twice', file_ids: [good, good] }),
      400,
      'VALIDATION_ERROR',
    );
  });
});

describe('unread counts, read marking and notifications', () => {
  beforeEach(async () => {
    await notificationsSettled();
  });

  it('counts unread messages from others and resets on read', async () => {
    const conversationId = await newConversation();
    await send(owner, conversationId, { body: 'One' });
    await send(owner, conversationId, { body: 'Two' });
    const entry = async (client: Client) =>
      rows<{ id: string; unread_count: number; last_message: { body: string } }>(
        (await get(client, '/conversations')).body.results,
      ).find((c) => c.id === conversationId)!;
    expect((await entry(billing)).unread_count).toBe(2);
    expect((await entry(owner)).unread_count).toBe(0);
    expect((await entry(billing)).last_message.body).toBe('Two');
    await post(billing, `/conversations/${conversationId}/read`);
    expect((await entry(billing)).unread_count).toBe(0);
    expectError(
      await post(billing, `/conversations/${conversationId}/read`, { at: 1 }),
      400,
      'VALIDATION_ERROR',
    );
  });

  it('emails at most once per conversation every 15 minutes; in-app always', async () => {
    const conversationId = await newConversation();
    await send(owner, conversationId, { body: 'First' });
    await notificationsSettled();
    await send(owner, conversationId, { body: 'Second' });
    await notificationsSettled();
    expect(await newMessages(billing.id, conversationId)).toBe(2);
    expect(await newMessageEmails(billing.id, conversationId)).toBe(1);
    // The sender is not notified about their own messages.
    expect(await newMessages(owner.id, conversationId)).toBe(0);
    // The message text is not stored in the notification.
    const stored = await prisma.notifications.findMany({
      where: { user_id: billing.id, entity_id: conversationId },
    });
    expect(JSON.stringify(stored)).not.toContain('First');
  });

  it('limits sending to 30 messages per minute per user', async () => {
    const sender = await newClient();
    const { projectId: own } = await queuedProject(sender, serviceCode);
    const conversationId = (await get(sender, `/projects/${own}/conversation`)).body.id as string;
    for (let i = 0; i < 30; i += 1) {
      expect((await send(sender, conversationId, { body: `m${i}` })).status).toBe(201);
    }
    expectError(await send(sender, conversationId, { body: 'one too many' }), 429, 'RATE_LIMITED');
    await notificationsSettled();
  });
});
