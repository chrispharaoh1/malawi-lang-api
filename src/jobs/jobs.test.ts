import { createHash } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { seedNotificationTemplates } from '../../prisma/notification-templates.js';
import { invoicedProject, newKey, payApi, quotedProject } from '../../tests/helpers/billing.js';
import { createProject, createStoredFile } from '../../tests/helpers/files.js';
import { newClient, pricedService, type Client } from '../../tests/helpers/projects.js';
import { createCustomRole, createUserWithRoles } from '../../tests/helpers/staff.js';
import { setMediaProbeForTests } from '../lib/media-probe.js';
import { prisma } from '../lib/prisma.js';
import { storage } from '../lib/storage.js';
import { queueFileProcessing } from '../services/file-processing.service.js';
import { notificationsSettled } from '../services/notification.service.js';
import { analyseMedia } from './processors/analyse-media.js';
import { housekeeping } from './processors/housekeeping.js';
import { paymentPoll } from './processors/payment-poll.js';
import { clearTestJobs, testJobs } from './queues.js';

let client: Client;
let serviceCode: string;

const HOUR = 60 * 60 * 1000;
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const history = (entityType: string, entityId: string) =>
  prisma.status_history.findMany({
    where: { entity_type: entityType, entity_id: entityId },
    orderBy: { changed_at: 'asc' },
  });

beforeAll(async () => {
  await seedNotificationTemplates(prisma);
  client = await newClient();
  serviceCode = (await pricedService()).code;
});
afterEach(() => {
  setMediaProbeForTests(null);
  clearTestJobs();
});
afterAll(async () => {
  await notificationsSettled();
  await prisma.$disconnect();
});

describe('analyse-media', () => {
  async function storedFile(content: string, checksum: string | null) {
    const project = await createProject(client.id);
    const file = await createStoredFile({ projectId: project.id, uploadedBy: client.id, content });
    if (checksum !== null) {
      await prisma.files.update({ where: { id: file.id }, data: { checksum_sha256: checksum } });
    }
    return file;
  }

  it('is queued by queueFileProcessing', async () => {
    queueFileProcessing('11111111-1111-4111-8111-111111111111');
    await new Promise((resolve) => setImmediate(resolve));
    expect(testJobs('analyse-media').map((j) => j.data)).toEqual([
      { fileId: '11111111-1111-4111-8111-111111111111' },
    ]);
  });

  it('replaces the pending checksum and tolerates a missing ffprobe', async () => {
    setMediaProbeForTests({ probe: () => Promise.resolve(null) });
    const file = await storedFile('some audio bytes', 'pending');
    expect(await analyseMedia({ fileId: file.id })).toBe('analysed');
    const row = await prisma.files.findUniqueOrThrow({ where: { id: file.id } });
    expect(row.checksum_sha256).toBe(sha256('some audio bytes'));
    expect(row.duration_seconds).toBeNull();
    expect(row.scan_status).toBe('pending');
  });

  it('records duration, sample rate, channels and quality flags from ffprobe', async () => {
    setMediaProbeForTests({
      probe: () =>
        Promise.resolve({
          durationSeconds: 125.456,
          sampleRateHz: 8000,
          channels: 1,
          hasAudio: true,
          hasVideo: false,
        }),
    });
    const file = await storedFile('more audio', 'pending');
    await analyseMedia({ fileId: file.id });
    const row = await prisma.files.findUniqueOrThrow({ where: { id: file.id } });
    expect(row.duration_seconds?.toString()).toBe('125.46');
    expect(row.sample_rate_hz).toBe(8000);
    expect(row.channels).toBe(1);
    expect(row.quality_flags).toMatchObject({
      media: { has_audio: true, mono: true, low_sample_rate: true, very_short: false },
    });
  });

  it('records a checksum mismatch without failing the file', async () => {
    setMediaProbeForTests({ probe: () => Promise.resolve(null) });
    const wrong = 'f'.repeat(64);
    const file = await storedFile('real bytes', wrong);
    await analyseMedia({ fileId: file.id });
    const row = await prisma.files.findUniqueOrThrow({ where: { id: file.id } });
    expect(row.checksum_sha256).toBe(wrong);
    expect(row.upload_status).toBe('complete');
    expect(row.quality_flags).toMatchObject({
      checksum_mismatch: { sent: wrong, computed: sha256('real bytes') },
    });
  });

  it('skips a file that is not complete', async () => {
    const project = await createProject(client.id);
    const file = await createStoredFile({
      projectId: project.id,
      uploadedBy: client.id,
      uploadStatus: 'uploading',
    });
    expect(await analyseMedia({ fileId: file.id })).toBe('skipped');
  });
});

describe('payment-poll', () => {
  it('confirms a pending mobile money payment once, even when run twice', async () => {
    const { invoiceId } = await invoicedProject(client, serviceCode);
    const paid = await payApi(
      client,
      invoiceId,
      { method: 'airtel_money', payer_phone: '0991234567' },
      newKey(),
    );
    expect(paid.status, JSON.stringify(paid.body)).toBe(201);
    const paymentId = paid.body.id as string;
    expect(paid.body.status).toBe('pending');

    await Promise.all([paymentPoll(), paymentPoll()]);
    await paymentPoll();
    await notificationsSettled();

    const payment = await prisma.payments.findUniqueOrThrow({ where: { id: paymentId } });
    expect(payment.status).toBe('confirmed');
    const invoice = await prisma.invoices.findUniqueOrThrow({ where: { id: invoiceId } });
    expect(invoice.amount_paid.toString()).toBe(payment.amount.toString());
    expect(invoice.status).toBe('paid');
    expect(
      (await history('payment', paymentId)).filter((h) => h.to_status === 'confirmed'),
    ).toHaveLength(1);
    expect(
      await prisma.notifications.count({
        where: { user_id: client.id, event_type: 'payment_confirmed', entity_id: paymentId },
      }),
    ).toBe(1);
    // The first run also checks pending payments left by other test files.
  }, 60_000);

  it('marks an abandoned initiated payment failed', async () => {
    const { invoiceId } = await invoicedProject(client, serviceCode);
    const paid = await payApi(
      client,
      invoiceId,
      { method: 'airtel_money', payer_phone: '0991234567' },
      newKey(),
    );
    const paymentId = paid.body.id as string;
    await prisma.payments.update({
      where: { id: paymentId },
      data: {
        status: 'initiated',
        provider_reference: null,
        initiated_at: new Date(Date.now() - HOUR),
      },
    });
    await paymentPoll();
    const payment = await prisma.payments.findUniqueOrThrow({ where: { id: paymentId } });
    expect(payment).toMatchObject({ status: 'failed', failure_reason: 'abandoned' });
  });
});

describe('housekeeping', () => {
  it('expires a sent quote, moves the project back to review and alerts staff', async () => {
    // projects:view_all: staff alerts about a project go to staff who reach it (Prompt B8).
    const role = await createCustomRole([
      { code: 'quotes:create', scope: 'all' },
      { code: 'projects:view_all', scope: 'all' },
    ]);
    const staff = await createUserWithRoles([role.id]);
    const { projectId, requestId, quote } = await quotedProject(client, serviceCode);
    expect((await prisma.projects.findUniqueOrThrow({ where: { id: projectId } })).status).toBe(
      'quote_sent',
    );
    await prisma.quotes.update({
      where: { id: quote.id },
      data: { valid_until: new Date('2020-01-01') },
    });

    const counts = await housekeeping();
    expect(counts.quotes_expired).toBeGreaterThanOrEqual(1);
    await notificationsSettled();

    expect((await prisma.quotes.findUniqueOrThrow({ where: { id: quote.id } })).status).toBe(
      'expired',
    );
    expect((await prisma.projects.findUniqueOrThrow({ where: { id: projectId } })).status).toBe(
      'under_review',
    );
    expect(
      (await prisma.service_requests.findUniqueOrThrow({ where: { id: requestId } })).status,
    ).toBe('under_review');
    expect(await history('quote', quote.id)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ from_status: 'sent', to_status: 'expired' }),
      ]),
    );
    expect(await history('project', projectId)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ from_status: 'quote_sent', to_status: 'under_review' }),
      ]),
    );
    const alerts = () =>
      prisma.notifications.count({
        where: { user_id: staff.id, event_type: 'quote_expired', entity_id: quote.id },
      });
    expect(await alerts()).toBe(1);

    // Running again changes nothing for this quote.
    await housekeeping();
    await notificationsSettled();
    expect(await alerts()).toBe(1);
    expect(
      (await history('quote', quote.id)).filter((h) => h.to_status === 'expired'),
    ).toHaveLength(1);
  });

  it('marks unpaid invoices past their due date overdue, with history', async () => {
    const { invoiceId } = await invoicedProject(client, serviceCode);
    await prisma.invoices.update({
      where: { id: invoiceId },
      data: { due_at: new Date('2020-01-01') },
    });
    await housekeeping();
    expect((await prisma.invoices.findUniqueOrThrow({ where: { id: invoiceId } })).status).toBe(
      'overdue',
    );
    const overdue = (await history('invoice', invoiceId)).filter((h) => h.to_status === 'overdue');
    expect(overdue).toEqual([
      expect.objectContaining({ from_status: 'issued', to_status: 'overdue', changed_by: null }),
    ]);
  });

  it('fails uploads left uploading for over 24 hours, but not recent ones', async () => {
    const project = await createProject(client.id);
    const stale = await createStoredFile({
      projectId: project.id,
      uploadedBy: client.id,
      uploadStatus: 'uploading',
    });
    const fresh = await createStoredFile({
      projectId: project.id,
      uploadedBy: client.id,
      uploadStatus: 'uploading',
    });
    await prisma.files.update({
      where: { id: stale.id },
      data: { created_at: new Date(Date.now() - 25 * HOUR) },
    });
    await housekeeping();
    expect((await prisma.files.findUniqueOrThrow({ where: { id: stale.id } })).upload_status).toBe(
      'failed',
    );
    expect((await prisma.files.findUniqueOrThrow({ where: { id: fresh.id } })).upload_status).toBe(
      'uploading',
    );
  });

  it('removes unused public attachments older than 24 hours, keeping claimed ones', async () => {
    const unused = await createStoredFile({ projectId: null, uploadedBy: null });
    const claimed = await createStoredFile({ projectId: null, uploadedBy: null });
    const old = new Date(Date.now() - 25 * HOUR);
    await prisma.files.updateMany({
      where: { id: { in: [unused.id, claimed.id] } },
      data: { kind: 'attachment', created_at: old },
    });
    await prisma.enquiries.create({
      data: {
        enquiry_type: 'contact',
        name: 'Test',
        email: 'enquiry@example.test',
        consent_privacy: true,
        attachments: [claimed.id],
      },
    });
    await housekeeping();
    expect(
      (await prisma.files.findUniqueOrThrow({ where: { id: unused.id } })).deleted_at,
    ).not.toBeNull();
    expect(await storage().getObjectStream(unused.storage_key)).toBeNull();
    expect(
      (await prisma.files.findUniqueOrThrow({ where: { id: claimed.id } })).deleted_at,
    ).toBeNull();
  });
});
