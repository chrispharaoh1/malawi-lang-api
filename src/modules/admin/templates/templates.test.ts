import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedNotificationTemplates } from '../../../../prisma/notification-templates.js';
import { adminGet, adminPatch, adminPost, staffWith } from '../../../../tests/helpers/admin.js';
import { expectError, uniqueEmail } from '../../../../tests/helpers/auth.js';
import { newClient, type Client } from '../../../../tests/helpers/projects.js';
import {
  auditCount,
  createUserWithRoles,
  type SignedInUser,
} from '../../../../tests/helpers/staff.js';
import { app } from '../../../app.js';
import { prisma } from '../../../lib/prisma.js';
import {
  NOTIFICATION_EVENTS,
  type EventDefinition,
} from '../../../services/notification-events.js';
import { templatesToSeed } from '../../../services/notification-template-defaults.js';
import { templateIssues } from '../../../services/notification-template-rules.js';
import { notify, notificationsSettled } from '../../../services/notification.service.js';

const api = request(app);
let editor: SignedInUser;
let viewer: SignedInUser;
let client: Client;
/** The English ticket_reply email: edited here, always reset afterwards (shared database). */
let target: { id: string };

const issuesOf = (error: { details: unknown }) => (error.details as { issues: unknown[] }).issues;

/** A clearly-marked stand-in: Chichewa text is only ever typed by staff. */
const NY_PLACEHOLDER = '[Chichewa text typed by staff] {{name}}';

async function findTemplate(event: string, channel: string, language = 'en') {
  const res = await adminGet(
    viewer,
    `/notification-templates?event=${event}&channel=${channel}&language=${language}`,
  );
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.results[0] as
    | { id: string; version: number; body: string; subject: string | null; is_active: boolean }
    | undefined;
}

async function resetTarget() {
  const res = await adminPost(editor, `/notification-templates/${target.id}/reset`);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body as { body: string; is_edited: boolean; is_active: boolean };
}

beforeAll(async () => {
  await seedNotificationTemplates(prisma);
  [editor, viewer, client] = await Promise.all([
    createUserWithRoles(['super_admin']),
    staffWith(['settings:view']),
    newClient(),
  ]);
  target = (await findTemplate('ticket_reply', 'email'))!;
  await resetTarget();
});
afterAll(async () => {
  await resetTarget();
  await notificationsSettled();
  await prisma.$disconnect();
});

describe('GET /admin/notification-templates', () => {
  it('lists the current template per event, channel and language, with filters', async () => {
    const res = await adminGet(viewer, '/notification-templates?channel=email&language=en');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    const items = res.body.results as { event: string; channel: string }[];
    expect(items.length).toBeGreaterThan(10);
    expect(items.every((t) => t.channel === 'email')).toBe(true);
    // One current template per event (older versions are hidden).
    expect(new Set(items.map((t) => t.event)).size).toBe(items.length);

    const invite = await findTemplate('invitation', 'email');
    expect(invite).toMatchObject({
      event: 'invitation',
      language: 'en',
      is_active: true,
      has_default: true,
      variables: expect.arrayContaining([
        expect.objectContaining({ name: 'invitation_link', required: true }),
        expect.objectContaining({ name: 'name', required: false }),
      ]),
    });

    const searched = await adminGet(viewer, '/notification-templates?q=INVITED&channel=sms');
    expect((searched.body.results as { event: string }[]).map((t) => t.event)).toContain(
      'invitation',
    );
    const inactive = await adminGet(viewer, '/notification-templates?is_active=false');
    expect(inactive.status).toBe(200);
    expect((inactive.body.results as { is_active: boolean }[]).every((t) => !t.is_active)).toBe(
      true,
    );
  });

  it('needs settings:view; bad filters are 400', async () => {
    expectError(
      await api.get('/api/v1/admin/notification-templates').set(client.auth),
      403,
      'PERMISSION_DENIED',
    );
    const other = await staffWith(['support:view']);
    expectError(await adminGet(other, '/notification-templates'), 403, 'PERMISSION_DENIED');
    expectError(
      await adminGet(viewer, '/notification-templates?channel=fax'),
      400,
      'VALIDATION_ERROR',
    );
    expectError(await adminGet(viewer, '/notification-templates?page=2'), 400, 'VALIDATION_ERROR');
  });
});

describe('GET /admin/notification-templates/events and /{id}', () => {
  it('documents the placeholder syntax, limits and each event\x27s variables', async () => {
    const res = await adminGet(viewer, '/notification-templates/events');
    expect(res.status).toBe(200);
    expect(res.body.placeholder.syntax).toBe('{{name}}');
    expect(res.body.sms).toMatchObject({ gsm7: { single: 160, perPart: 153 }, maxParts: 3 });
    expect(res.body.limits.email).toEqual({ subject: 200, body: 20000 });
    const invitation = (res.body.results as { event: string; variables: unknown[] }[]).find(
      (e) => e.event === 'invitation',
    );
    expect(invitation).toMatchObject({ account: true, audience: 'any' });
    expect(invitation?.variables).toContainEqual(
      expect.objectContaining({ name: 'invitation_link', required: true }),
    );
    expect(res.body.results).toHaveLength(Object.keys(NOTIFICATION_EVENTS).length);
  });

  it('reads one template; 404 for unknown ids, 400 for bad ones, 403 without permission', async () => {
    const one = await adminGet(viewer, `/notification-templates/${target.id}`);
    expect(one.status).toBe(200);
    expect(one.body).toMatchObject({ id: target.id, event: 'ticket_reply', channel: 'email' });
    expectError(
      await adminGet(viewer, `/notification-templates/${randomUUID()}`),
      404,
      'NOT_FOUND',
    );
    expectError(await adminGet(viewer, '/notification-templates/nope'), 400, 'VALIDATION_ERROR');
    expectError(
      await api.get(`/api/v1/admin/notification-templates/${target.id}`).set(client.auth),
      403,
      'PERMISSION_DENIED',
    );
  });
});

describe('PATCH /admin/notification-templates/{id}', () => {
  it('edits with optimistic concurrency, keeps history and audits; reset restores the default', async () => {
    const before = (await adminGet(viewer, `/notification-templates/${target.id}`)).body;
    const body = '<p>Hi {{name}},</p><p>New reply on {{ticket_reference}}.</p>';
    const res = await adminPatch(editor, `/notification-templates/${target.id}`, {
      body,
      version: before.version,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({
      body,
      version: before.version + 1,
      is_edited: true,
      updated_by: { id: editor.id },
    });

    // The old version is refused.
    const stale = expectError(
      await adminPatch(editor, `/notification-templates/${target.id}`, {
        body: '<p>Too late {{name}}</p>',
        version: before.version,
      }),
      409,
      'VERSION_CONFLICT',
    );
    expect(stale.details).toEqual({ current_version: before.version + 1 });

    const versions = await adminGet(viewer, `/notification-templates/${target.id}/versions`);
    expect(versions.status).toBe(200);
    expect(versions.body.results[0]).toMatchObject({
      action: 'edit',
      version: before.version + 1,
      changed_fields: ['body'],
      changed_by: { id: editor.id },
    });
    expect((versions.body.results as { action: string }[]).at(-1)?.action).toBe('original');
    expect(await auditCount(target.id, 'notification_template.update')).toBeGreaterThanOrEqual(1);

    // Running the seed again never overwrites a staff edit.
    const seeded = await seedNotificationTemplates(prisma);
    expect(seeded.kept).toBeGreaterThanOrEqual(1);
    expect((await adminGet(viewer, `/notification-templates/${target.id}`)).body.body).toBe(body);

    const reset = await resetTarget();
    expect(reset).toMatchObject({ is_edited: false, is_active: true });
    expect(reset.body).toBe(before.body);
    expect(await auditCount(target.id, 'notification_template.reset')).toBeGreaterThanOrEqual(1);
  });

  it('refuses unknown or missing variables, unsafe HTML, bad lengths and stray fields', async () => {
    const current = (await adminGet(viewer, `/notification-templates/${target.id}`)).body;
    const patch = (b: object) =>
      adminPatch(editor, `/notification-templates/${target.id}`, {
        version: current.version,
        ...b,
      });

    const unknown = expectError(
      await patch({ body: '<p>{{password}}</p>' }),
      422,
      'TEMPLATE_INVALID',
    );
    expect(issuesOf(unknown)).toContainEqual(
      expect.objectContaining({ path: 'body', code: 'unknown_variable' }),
    );
    for (const html of [
      '<p>Hi</p><script>alert(1)</script>',
      '<p onclick="x()">Hi</p>',
      '<a href="javascript:alert(1)">Open</a>',
      '<img src="https://x.test/a.png">',
    ]) {
      const issue = expectError(await patch({ body: html }), 422, 'TEMPLATE_INVALID');
      expect(issuesOf(issue)).toContainEqual(expect.objectContaining({ code: 'unsafe_html' }));
    }
    expectError(await patch({ body: '<p>{{ name | upper }}</p>' }), 422, 'TEMPLATE_INVALID');
    expectError(await patch({ subject: 'x'.repeat(201) }), 422, 'TEMPLATE_INVALID');
    expectError(await patch({ subject: '' }), 422, 'TEMPLATE_INVALID');
    expectError(await patch({ notes: 'x' }), 400, 'VALIDATION_ERROR');
    expectError(
      await adminPatch(editor, `/notification-templates/${target.id}`, {
        version: current.version,
      }),
      400,
      'VALIDATION_ERROR',
    );
    expectError(
      await adminPatch(viewer, `/notification-templates/${target.id}`, { body: 'x', version: 1 }),
      403,
      'PERMISSION_DENIED',
    );

    // Account messages: the link is required and the English version cannot be switched off.
    const invite = (await findTemplate('invitation', 'email'))!;
    const missing = expectError(
      await adminPatch(editor, `/notification-templates/${invite.id}`, {
        body: '<p>Hi {{name}}</p>',
        version: invite.version,
      }),
      422,
      'TEMPLATE_INVALID',
    );
    expect(issuesOf(missing)).toContainEqual(expect.objectContaining({ code: 'missing_variable' }));
    expectError(
      await adminPatch(editor, `/notification-templates/${invite.id}`, {
        is_active: false,
        version: invite.version,
      }),
      422,
      'TEMPLATE_INVALID',
    );
    // SMS has no subject.
    const sms = (await findTemplate('invitation', 'sms'))!;
    expectError(
      await adminPatch(editor, `/notification-templates/${sms.id}`, {
        subject: 'Hello',
        version: sms.version,
      }),
      422,
      'TEMPLATE_INVALID',
    );
  });
});

describe('POST /admin/notification-templates/preview', () => {
  it('renders with sample values only, escaping them in email; counts SMS parts', async () => {
    const email = await adminPost(viewer, '/notification-templates/preview', {
      event: 'ticket_reply',
      channel: 'email',
      subject: 'Reply on {{ticket_reference}}',
      body: '<p>Hi {{name}}, see <a href="{{ticket_link}}">the ticket</a>.</p>',
    });
    expect(email.status, JSON.stringify(email.body)).toBe(200);
    expect(email.body.subject).toBe('Reply on TCK-2026-0042');
    expect(email.body.body).toContain('Chikondi Banda');
    expect(email.body.text).toContain('the ticket: http');
    expect(email.body.sms).toBeNull();

    const sms = await adminPost(viewer, '/notification-templates/preview', {
      event: 'ticket_reply',
      channel: 'sms',
      body: 'Reply on {{ticket_reference}}',
    });
    expect(sms.body.sms).toEqual({ encoding: 'GSM-7', characters: 22, parts: 1 });
    // A character outside GSM-7 switches the whole SMS to UCS-2 (70 per message).
    const ucs2 = await adminPost(viewer, '/notification-templates/preview', {
      event: 'ticket_reply',
      channel: 'sms',
      body: 'ŵ {{ticket_reference}}',
    });
    expect(ucs2.body.sms.encoding).toBe('UCS-2');

    const long = expectError(
      await adminPost(viewer, '/notification-templates/preview', {
        event: 'ticket_reply',
        channel: 'sms',
        body: `${'ŵ'.repeat(150)} {{ticket_link}}`,
      }),
      422,
      'TEMPLATE_INVALID',
    );
    expect(issuesOf(long)).toContainEqual(expect.objectContaining({ code: 'sms_too_long' }));
    expectError(
      await adminPost(viewer, '/notification-templates/preview', {
        event: 'nope',
        channel: 'sms',
        body: 'x',
      }),
      400,
      'VALIDATION_ERROR',
    );
    expectError(
      await api
        .post('/api/v1/admin/notification-templates/preview')
        .set(client.auth)
        .send({ event: 'ticket_reply', channel: 'sms', body: 'x' }),
      403,
      'PERMISSION_DENIED',
    );
  });
});

describe('test send, create and reset rules', () => {
  it('sends a test only to your own verified address', async () => {
    const res = await adminPost(editor, `/notification-templates/${target.id}/test`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ sent: true, channel: 'email' });
    expect(res.body.to).not.toBe(editor.email);
    expect(await auditCount(target.id, 'notification_template.test')).toBeGreaterThanOrEqual(1);

    const sms = (await findTemplate('invitation', 'sms'))!;
    expectError(await adminPost(editor, `/notification-templates/${sms.id}/test`), 409, 'NO_PHONE');
    expectError(
      await adminPost(viewer, `/notification-templates/${target.id}/test`),
      403,
      'PERMISSION_DENIED',
    );
    expectError(
      await adminPost(editor, `/notification-templates/${target.id}/test`, { to: uniqueEmail() }),
      400,
      'VALIDATION_ERROR',
    );
  });

  it('adds a Chichewa version (inactive: English is used); no default to reset to', async () => {
    const existing = await adminGet(viewer, '/notification-templates?language=ny&channel=email');
    const taken = new Set((existing.body.results as { event: string }[]).map((t) => t.event));
    const event = (Object.keys(NOTIFICATION_EVENTS) as (keyof typeof NOTIFICATION_EVENTS)[]).find(
      (e) => !taken.has(e) && (NOTIFICATION_EVENTS[e] as EventDefinition).account !== true,
    );
    if (!event) return; // Every event already has one from earlier runs of this test.

    const created = await adminPost(editor, '/notification-templates', {
      event,
      channel: 'email',
      language: 'ny',
      subject: '[Chichewa subject typed by staff]',
      body: `<p>${NY_PLACEHOLDER}</p>`,
      is_active: false,
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body).toMatchObject({
      language: 'ny',
      version: 1,
      is_active: false,
      has_default: false,
    });
    expectError(
      await adminPost(editor, '/notification-templates', {
        event,
        channel: 'email',
        language: 'ny',
        subject: 'x',
        body: '<p>x</p>',
      }),
      409,
      'TEMPLATE_EXISTS',
    );
    expectError(
      await adminPost(editor, `/notification-templates/${created.body.id}/reset`),
      409,
      'NO_DEFAULT',
    );

    // A Chichewa-speaking user still gets the English email while the ny one is inactive.
    const english = (await findTemplate(event, 'email'))!;
    const user = await prisma.users.create({
      data: { email: uniqueEmail(), full_name: 'Ny Reader', user_type: 'client', language: 'ny' },
    });
    const result = await notify({ userId: user.id, eventKey: event, externalChannels: ['email'] });
    const delivery = await prisma.notification_deliveries.findUniqueOrThrow({
      where: { id: result.deliveries[0].id },
      select: { template_id: true },
    });
    expect(delivery.template_id).toBe(english.id);
  });
});

describe('the shipped English defaults', () => {
  it('all pass the template rules (so switching one on or off never fails)', () => {
    const problems = templatesToSeed().flatMap((t) =>
      templateIssues({ event: t.code, channel: t.channel, subject: t.subject, body: t.body }).map(
        (i) => `${t.code} ${t.channel}: ${i.code} ${i.message}`,
      ),
    );
    expect(problems).toEqual([]);
  });
});
