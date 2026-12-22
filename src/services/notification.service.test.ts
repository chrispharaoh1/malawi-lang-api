import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { seedNotificationTemplates } from '../../prisma/notification-templates.js';
import { uniquePhone } from '../../tests/helpers/auth.js';
import { quotedProject } from '../../tests/helpers/billing.js';
import { linguistWith } from '../../tests/helpers/linguists.js';
import { newClient, pricedService, type Client } from '../../tests/helpers/projects.js';
import { createCustomRole, createUserWithRoles } from '../../tests/helpers/staff.js';
import { workOrder } from '../../tests/helpers/work.js';
import { sendEmail } from '../jobs/processors/send-email.js';
import { sendSms } from '../jobs/processors/send-sms.js';
import { clearTestJobs, QUEUE_OPTIONS, testJobs, type DeliveryJobData } from '../jobs/queues.js';
import { logger } from '../lib/logger.js';
import { createMailer, setMailerForTests, type MailMessage } from '../lib/mailer.js';
import { prisma } from '../lib/prisma.js';
import { setSmsProviderForTests } from '../lib/sms.js';
import { notificationRepository } from './notification.repository.js';
import {
  notificationService,
  notificationsSettled,
  notify,
  notifyStaff,
} from './notification.service.js';

/** A mailer that keeps what it was asked to send. */
function fakeMailer(fail?: string) {
  const sent: MailMessage[] = [];
  setMailerForTests({
    name: 'fake',
    send: (message) => {
      if (fail) return Promise.reject(new Error(fail));
      sent.push(message);
      return Promise.resolve({ messageId: `fake-${sent.length}` });
    },
  });
  return sent;
}

/** Deliveries made during setup (registration sends its own email), left out of checks. */
const setupDeliveries = new Map<string, string[]>();

async function clientWithPhone(language = 'en', name?: string): Promise<Client> {
  const client = await newClient();
  await prisma.users.update({
    where: { id: client.id },
    data: { phone: uniquePhone(), language, ...(name && { full_name: name }) },
  });
  await notificationsSettled();
  clearTestJobs();
  const existing = await prisma.notification_deliveries.findMany({
    where: { user_id: client.id },
    select: { id: true },
  });
  setupDeliveries.set(
    client.id,
    existing.map((d) => d.id),
  );
  return client;
}

const deliveriesOf = (userId: string) =>
  prisma.notification_deliveries.findMany({
    where: { user_id: userId, id: { notIn: setupDeliveries.get(userId) ?? [] } },
    orderBy: { created_at: 'asc' },
    include: {
      notification_templates: { select: { code: true, language_id: true, subject: true } },
    },
  });

/** The job queued for a delivery. */
function jobFor(deliveryId: string): DeliveryJobData {
  const job = testJobs().find((j) => (j.data as DeliveryJobData).deliveryId === deliveryId);
  expect(job).toBeDefined();
  return job!.data as DeliveryJobData;
}

const failedData = {
  payment_reference: 'PAY-1',
  invoice_reference: 'INV-1',
  amount: '1,000.00',
  currency: 'MWK',
  reason: 'Declined',
  invoice_link: 'http://localhost:3000/invoices/x',
};

let nyId: string;
let enId: string;

beforeAll(async () => {
  await seedNotificationTemplates(prisma);
  const languages = await prisma.languages.findMany({ where: { code: { in: ['ny', 'en'] } } });
  nyId = languages.find((l) => l.code === 'ny')!.id;
  enId = languages.find((l) => l.code === 'en')!.id;
  // A Chichewa email template for payment_failed (only this one), for language selection.
  const key = { code: 'payment_failed', channel: 'email', language_id: nyId, version: 1 };
  const existing = await prisma.notification_templates.findUnique({
    where: { code_channel_language_id_version: key },
  });
  if (!existing) {
    await prisma.notification_templates.create({
      data: {
        ...key,
        subject: 'Malipiro sanatheke',
        body: '<p>Moni {{name}}</p>',
        is_active: true,
      },
    });
  }
});
afterEach(() => {
  setMailerForTests(null);
  setSmsProviderForTests(null);
  clearTestJobs();
  vi.restoreAllMocks();
});
afterAll(async () => {
  await notificationsSettled();
  await prisma.$disconnect();
});

describe('notify: templates and channels', () => {
  it('uses the template in the user language', async () => {
    const client = await clientWithPhone('ny');
    await notify({ userId: client.id, eventKey: 'payment_failed', data: failedData });
    const email = (await deliveriesOf(client.id)).find((d) => d.channel === 'email');
    expect(email?.notification_templates?.language_id).toBe(nyId);
    expect(email?.notification_templates?.subject).toBe('Malipiro sanatheke');
  });

  it('falls back to English when the language has no template', async () => {
    const client = await clientWithPhone('ny');
    // No Chichewa sms template for payment_failed.
    await notify({ userId: client.id, eventKey: 'payment_failed', data: failedData });
    const sms = (await deliveriesOf(client.id)).find((d) => d.channel === 'sms');
    expect(sms?.notification_templates?.language_id).toBe(enId);
  });

  it('creates an in-app row and queued email and sms deliveries with jobs', async () => {
    const client = await clientWithPhone();
    const result = await notify({
      userId: client.id,
      eventKey: 'payment_failed',
      data: failedData,
      entity: { type: 'payment', id: randomUUID() },
    });
    const row = await prisma.notifications.findUniqueOrThrow({
      where: { id: result.notificationId! },
    });
    expect(row).toMatchObject({
      event_type: 'payment_failed',
      is_read: false,
      entity_type: 'payment',
    });
    expect(row.title).toBe('Payment not completed');
    expect(row.body).toBe('Payment PAY-1 was not completed: Declined');

    const deliveries = await deliveriesOf(client.id);
    expect(deliveries.map((d) => d.channel).sort()).toEqual(['email', 'sms']);
    expect(deliveries.every((d) => d.status === 'queued')).toBe(true);
    expect(testJobs('send-email')).toHaveLength(1);
    expect(testJobs('send-sms')).toHaveLength(1);
  });

  it('skips a channel with no template (WhatsApp has none)', async () => {
    const client = await clientWithPhone();
    await notify({ userId: client.id, eventKey: 'payment_failed', data: failedData });
    expect((await deliveriesOf(client.id)).some((d) => d.channel === 'whatsapp')).toBe(false);
    expect(testJobs('send-whatsapp')).toHaveLength(0);
  });

  it('skips email and sms the user switched off, but keeps the in-app row', async () => {
    const client = await clientWithPhone();
    await prisma.notification_preferences.createMany({
      data: [
        { user_id: client.id, event_type: 'payment_failed', channel: 'email', enabled: false },
        { user_id: client.id, event_type: 'payment_failed', channel: 'sms', enabled: false },
      ],
    });
    const result = await notify({
      userId: client.id,
      eventKey: 'payment_failed',
      data: failedData,
    });
    expect(result.notificationId).not.toBeNull();
    expect(await deliveriesOf(client.id)).toHaveLength(0);
  });

  it('always emails account messages, ignoring preferences, with no in-app row', async () => {
    const client = await clientWithPhone();
    await prisma.notification_preferences.create({
      data: { user_id: client.id, event_type: 'verify_email', channel: 'email', enabled: false },
    });
    const result = await notify({
      userId: client.id,
      eventKey: 'verify_email',
      data: { verify_link: 'http://localhost:3000/verify-email?token=abc' },
    });
    expect(result.notificationId).toBeNull();
    expect(await prisma.notifications.count({ where: { user_id: client.id } })).toBe(0);
    const deliveries = await deliveriesOf(client.id);
    // Email only: account messages never go by SMS here.
    expect(deliveries.map((d) => d.channel)).toEqual(['email']);
  });

  it('sends nothing but account messages to a suspended user', async () => {
    const client = await clientWithPhone();
    await prisma.users.update({ where: { id: client.id }, data: { status: 'suspended' } });
    await notify({ userId: client.id, eventKey: 'payment_failed', data: failedData });
    expect(await prisma.notifications.count({ where: { user_id: client.id } })).toBe(0);
    expect(await deliveriesOf(client.id)).toHaveLength(0);
  });
});

describe('delivery processors', () => {
  it('renders, sends (values escaped) and marks the delivery sent', async () => {
    const client = await clientWithPhone('en', '<b>Tiyamike</b>');
    await notify({ userId: client.id, eventKey: 'payment_failed', data: failedData });
    const email = (await deliveriesOf(client.id)).find((d) => d.channel === 'email')!;
    const sent = fakeMailer();

    expect(await sendEmail(jobFor(email.id))).toBe('sent');
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toBe(email.to_address);
    expect(sent[0].subject).toBe('Your payment was not completed');
    expect(sent[0].html).toContain('Hi &lt;b&gt;Tiyamike&lt;/b&gt;,');
    expect(sent[0].text).toContain('Go to the invoice: http://localhost:3000/invoices/x');

    const row = await prisma.notification_deliveries.findUniqueOrThrow({ where: { id: email.id } });
    expect(row.status).toBe('sent');
    expect(row.sent_at).toBeInstanceOf(Date);
    expect(row.provider_message_id).toBe('fake-1');

    // Running the job again sends nothing.
    expect(await sendEmail(jobFor(email.id))).toBe('skipped');
    expect(sent).toHaveLength(1);
  });

  it('sends SMS through the SMS provider', async () => {
    const client = await clientWithPhone();
    await notify({ userId: client.id, eventKey: 'payment_failed', data: failedData });
    const sms = (await deliveriesOf(client.id)).find((d) => d.channel === 'sms')!;
    const texts: string[] = [];
    setSmsProviderForTests({
      name: 'fake',
      send: (m) => {
        texts.push(m.text);
        return Promise.resolve({ messageId: null });
      },
    });
    expect(await sendSms(jobFor(sms.id))).toBe('sent');
    expect(texts[0]).toBe('Payment PAY-1 (1,000.00 MWK) was not completed. Please try again.');
  });

  it('keeps the delivery queued and rethrows on a retryable failure, then fails it', async () => {
    const client = await clientWithPhone();
    await notify({
      userId: client.id,
      eventKey: 'verify_email',
      data: { verify_link: 'http://localhost:3000/verify-email?token=secret-123' },
    });
    const email = (await deliveriesOf(client.id))[0];
    fakeMailer('SMTP refused for http://x/verify-email?token=secret-123');

    await expect(sendEmail(jobFor(email.id), { final: false })).rejects.toThrow('SMTP refused');
    let row = await prisma.notification_deliveries.findUniqueOrThrow({ where: { id: email.id } });
    expect(row.status).toBe('queued');
    expect(row.error).toContain('token=[redacted]');
    expect(row.error).not.toContain('secret-123');

    expect(await sendEmail(jobFor(email.id), { final: true })).toBe('failed');
    row = await prisma.notification_deliveries.findUniqueOrThrow({ where: { id: email.id } });
    expect(row.status).toBe('failed');
    expect(row.sent_at).toBeNull();
  });

  it('retries an SMTP failure through the job rules and never logs or stores the SMTP secrets', async () => {
    const password = 'smtp-app-password-Kx7Qp2';
    const user = 'smtp.login@example-mail.test';
    const sendMail = vi.fn(() =>
      Promise.reject(
        Object.assign(new Error(`Invalid login ${user}/${password}`), { code: 'EAUTH' }),
      ),
    );
    setMailerForTests(
      createMailer(
        { provider: 'smtp', host: 'smtp.example-mail.test', user, password, from: 'a@b.mw' },
        { createTransport: () => ({ sendMail }) },
      ),
    );
    const warn = vi.spyOn(logger, 'warn');
    const client = await clientWithPhone();
    await notify({
      userId: client.id,
      eventKey: 'password_reset',
      data: { reset_link: 'http://localhost:3000/reset-password?token=reset-secret-9' },
    });
    const email = (await deliveriesOf(client.id))[0];
    const job = jobFor(email.id);
    const retryLimit = QUEUE_OPTIONS['send-email'].retryLimit!;
    expect(retryLimit).toBeGreaterThan(0);

    // Attempts before the last: rethrown (pg-boss retries), the row stays queued.
    await expect(sendEmail(job, { final: false })).rejects.toThrow('EAUTH');
    let row = await prisma.notification_deliveries.findUniqueOrThrow({ where: { id: email.id } });
    expect(row.status).toBe('queued');
    expect(row.error).toBe('EAUTH: Invalid login [redacted]/[redacted]');

    // The last attempt: recorded as failed, not rethrown.
    expect(await sendEmail(job, { final: true })).toBe('failed');
    row = await prisma.notification_deliveries.findUniqueOrThrow({ where: { id: email.id } });
    expect(row.status).toBe('failed');
    expect(sendMail).toHaveBeenCalledTimes(2);

    const logged = JSON.stringify(warn.mock.calls);
    expect(logged).toContain('EAUTH');
    for (const secret of [password, user, 'reset-secret-9']) {
      expect(logged).not.toContain(secret);
      expect(row.error).not.toContain(secret);
    }
    warn.mockRestore();
  });

  it('fails at once when the template uses an unknown variable', async () => {
    const client = await clientWithPhone();
    await notify({ userId: client.id, eventKey: 'payment_failed', data: failedData });
    const email = (await deliveriesOf(client.id)).find((d) => d.channel === 'email')!;
    const sent = fakeMailer();
    const data = jobFor(email.id);
    const { reason: _dropped, ...withoutReason } = data.variables;
    expect(await sendEmail({ ...data, variables: withoutReason }, { final: false })).toBe('failed');
    expect(sent).toHaveLength(0);
    const row = await prisma.notification_deliveries.findUniqueOrThrow({ where: { id: email.id } });
    expect(row).toMatchObject({ status: 'failed', error: 'Unknown template variable "reason"' });
  });
});

describe('account messages', () => {
  it('passes the verification link only in the job, never in the database', async () => {
    const client = await clientWithPhone();
    const token = `tok-${randomUUID()}`;
    notificationService.sendEmailVerification({
      userId: client.id,
      email: 'someone@example.test',
      name: 'Someone',
      token,
    });
    await notificationsSettled();

    const [delivery] = await deliveriesOf(client.id);
    expect(delivery).toMatchObject({ channel: 'email', to_address: 'someone@example.test' });
    expect(jobFor(delivery.id).variables.verify_link).toBe(
      `http://localhost:3000/verify-email?token=${token}`,
    );
    const sent = fakeMailer();
    await sendEmail(jobFor(delivery.id));
    expect(sent[0].html).toContain(token);

    // Nothing stored contains the token or the rendered body.
    const stored = JSON.stringify(
      await prisma.notification_deliveries.findMany({
        where: { user_id: client.id, id: { notIn: setupDeliveries.get(client.id) ?? [] } },
      }),
    );
    expect(stored).not.toContain(token);
    expect(stored).not.toContain('Thanks for signing up');
    expect(await prisma.notifications.count({ where: { user_id: client.id } })).toBe(0);
  });
});

describe('notifyStaff', () => {
  it('notifies active staff holding the permission, not clients or suspended staff', async () => {
    const staffRole = await createCustomRole([{ code: 'quotes:create', scope: 'all' }]);
    const clientRole = await createCustomRole([{ code: 'quotes:create', scope: 'own' }], 'client');
    const otherRole = await createCustomRole([{ code: 'quotes:view', scope: 'all' }]);
    const staff = await createUserWithRoles([staffRole.id]);
    const suspended = await createUserWithRoles([staffRole.id]);
    await prisma.users.update({ where: { id: suspended.id }, data: { status: 'suspended' } });
    const clientUser = await createUserWithRoles([clientRole.id], 'client');
    const other = await createUserWithRoles([otherRole.id]);

    const ids = await notificationRepository.staffWithPermission('quotes:create');
    expect(ids).toContain(staff.id);
    expect(ids).not.toContain(suspended.id);
    expect(ids).not.toContain(clientUser.id);
    expect(ids).not.toContain(other.id);

    await notifyStaff({
      permission: 'quotes:create',
      eventKey: 'quote_expired',
      data: { quote_reference: 'Q-1', project_reference: 'P-1', project_link: 'x' },
    });
    const count = (userId: string) =>
      prisma.notifications.count({ where: { user_id: userId, event_type: 'quote_expired' } });
    expect(await count(staff.id)).toBe(1);
    expect(await count(suspended.id)).toBe(0);
    expect(await count(clientUser.id)).toBe(0);
    expect(await count(other.id)).toBe(0);
    // notifyStaff reaches every super_admin the test database has gathered, one at a time.
  }, 30_000);
});

describe('failures never break the request', () => {
  it('submits the project even when notifying fails', async () => {
    vi.spyOn(notificationRepository, 'findProject').mockRejectedValue(new Error('db down'));
    const client = await newClient();
    const { code } = await pricedService();
    // quotedProject submits the project through the API and expects 200.
    const { projectId } = await quotedProject(client, code);
    await notificationsSettled();
    expect(await prisma.notifications.count({ where: { user_id: client.id } })).toBe(0);
    const project = await prisma.projects.findUniqueOrThrow({ where: { id: projectId } });
    expect(project.status).toBe('quote_sent');
  });

  it('confirms the submission to the client and alerts staff', async () => {
    const role = await createCustomRole([
      { code: 'requests:assign', scope: 'all' },
      { code: 'projects:view_all', scope: 'all' },
    ]);
    const staff = await createUserWithRoles([role.id]);
    // Prompt B8: staff who cannot open the project are not alerted about it.
    const limited = await createUserWithRoles([
      (await createCustomRole([{ code: 'requests:assign', scope: 'all' }])).id,
    ]);
    const client = await newClient();
    const { code } = await pricedService();
    const { projectId } = await quotedProject(client, code);
    await notificationsSettled();
    expect(
      await prisma.notifications.findFirst({
        where: { user_id: client.id, event_type: 'project_submitted', entity_id: projectId },
      }),
    ).not.toBeNull();
    expect(
      await prisma.notifications.findFirst({
        where: { user_id: staff.id, event_type: 'project_submitted_staff', entity_id: projectId },
      }),
    ).not.toBeNull();
    expect(
      await prisma.notifications.count({
        where: { user_id: limited.id, event_type: 'project_submitted_staff', entity_id: projectId },
      }),
    ).toBe(0);
  });
});

describe('links match the website routes (Prompt B6)', () => {
  it('task_assigned and task_overdue send linguists to /work/tasks/{id}', async () => {
    const linguist = await linguistWith([{ service: 'transcription', language: 'ny' }]);
    const client = await newClient();
    const order = await workOrder(client.id, linguist.id, {
      dueAt: new Date(Date.now() - 3_600_000),
    });
    notificationService.notifyTaskAssigned({
      taskId: order.taskId,
      assigneeId: linguist.id,
      assignedById: linguist.id,
    });
    await notificationService.notifyTaskOverdue({
      taskId: order.taskId,
      assigneeId: linguist.id,
      assignedById: null,
    });
    await notificationsSettled();
    const rows = await prisma.notifications.findMany({
      where: { user_id: linguist.id, entity_id: order.taskId },
      select: { event_type: true, data: true },
    });
    expect(rows.map((r) => r.event_type).sort()).toEqual(['task_assigned', 'task_overdue']);
    for (const row of rows) {
      const link = (row.data as { task_link: string }).task_link;
      expect(link).toMatch(new RegExp(`/work/tasks/${order.taskId}$`));
      expect(link).not.toContain('/workspace/');
    }
  });
});
