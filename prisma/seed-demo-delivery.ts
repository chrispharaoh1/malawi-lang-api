/**
 * Delivery demo data for db:seed:demo (Prompt B6). Idempotent: each project is found by its
 * "[DEMO] Delivery: ..." title and the individual client; an existing one is left alone, so ids
 * and statuses stay the same on every run.
 *
 * Four transcription orders (English interview) for client.demo, each with the whole task chain
 * intake_check -> transcribe (transcriber.demo) -> qa_review -> deliver and a paid invoice:
 *
 *   ready to deliver     every task approved but deliver (queued); the transcript (v1, draft) and
 *                        a draft txt deliverable made from it: publish it from the request page
 *   waiting for client   v1 delivered (transcript final), the client has not answered yet
 *   revision requested   v1 delivered, then a revision request from the client (summary, a
 *                        timestamp comment and a comment on a segment); the transcribe task is
 *                        returned, quality review and delivery are queued again
 *   approved             v1 approved by the client (the request and project are completed)
 *
 * Also: every request of a demo client in status delivered gets a delivered deliverable file
 * when it has none (backfillDeliveredFiles), so staff and client pages always show a file.
 */
import { randomUUID } from 'node:crypto';
import type { Prisma, PrismaClient } from '@prisma/client';
import { renderSubtitles } from '../src/modules/work/subtitle-export.js';
import { renderExport } from '../src/modules/work/transcript-export.js';
import { saveSubmissionSnapshot } from '../src/services/task-review.service.js';
import { silentWav, storedFile } from './seed-demo-accounts.js';

type Db = PrismaClient;
type Result = { table: string; inserted: number | string };

const DEMO = '[DEMO]';
const DAY = 86_400_000;
const HOUR = 3_600_000;

export interface DeliveryDemoInput {
  clientId: string;
  officerId: string;
  transcriberId: string;
  services: Map<string, string>;
  languages: Map<string, string>;
}

type Kind = 'ready' | 'delivered' | 'revision' | 'approved';

export const DELIVERY_TITLES: Record<Kind, string> = {
  ready: `${DEMO} Delivery: interview transcript (ready to deliver)`,
  delivered: `${DEMO} Delivery: interview transcript (waiting for the client)`,
  revision: `${DEMO} Delivery: interview transcript (revision requested)`,
  approved: `${DEMO} Delivery: interview transcript (approved)`,
};

/** English interview, two speakers (placeholder text). */
const SEGMENTS: [number, number, number, string][] = [
  [0, 4000, 0, 'Welcome, and thank you for joining us.'],
  [4000, 9000, 1, 'Thank you. I am glad to talk about our cooperative.'],
  [9000, 14000, 0, 'How many farmers are members now?'],
  [14000, 20000, 1, 'About two hundred, most of them women.'],
];

const STATUS: Record<Kind, { project: string; request: string }> = {
  ready: { project: 'in_progress', request: 'in_progress' },
  delivered: { project: 'delivered', request: 'delivered' },
  revision: { project: 'in_progress', request: 'revision_requested' },
  approved: { project: 'completed', request: 'completed' },
};

async function history(
  db: Db,
  entityType: 'task' | 'service_request' | 'project',
  entityId: string,
  steps: readonly [string | null, string, string | null, Date, string?][],
) {
  for (const [from, to, by, at, reason] of steps) {
    await db.status_history.create({
      data: {
        entity_type: entityType,
        entity_id: entityId,
        from_status: from,
        to_status: to,
        changed_by: by,
        reason: reason ?? null,
        changed_at: at,
      },
    });
  }
}

async function seedOrder(db: Db, kind: Kind, input: DeliveryDemoInput): Promise<boolean> {
  const title = DELIVERY_TITLES[kind];
  if (
    await db.projects.findFirst({
      where: { title, client_user_id: input.clientId },
      select: { id: true },
    })
  ) {
    return false;
  }
  const now = Date.now();
  const at = (days: number, hours = 0) => new Date(now - days * DAY - hours * HOUR);
  const status = STATUS[kind];
  const english = input.languages.get('en')!;
  const total = '8000.00';

  const project = await db.projects.create({
    data: {
      client_user_id: input.clientId,
      title,
      status: status.project,
      currency: 'MWK',
      total_amount: total,
      submitted_at: at(10),
      assigned_officer_id: input.officerId,
      ...(kind === 'approved' && { completed_at: at(0, 6) }),
    } satisfies Prisma.projectsUncheckedCreateInput,
    select: { id: true },
  });
  const source = await storedFile(db, {
    projectId: project.id,
    uploadedBy: input.clientId,
    kind: 'source',
    name: 'cooperative-interview.wav',
    mime: 'audio/wav',
    body: silentWav(20),
    durationSeconds: 20,
  });
  const request = await db.service_requests.create({
    data: {
      project_id: project.id,
      service_id: input.services.get('transcription')!,
      file_id: source.id,
      source_language_id: english,
      status: status.request,
      quantity: '8.000',
      unit: 'audio_minute',
      unit_price: '1000.0000',
      line_total: total,
      currency: 'MWK',
      assigned_officer_id: input.officerId,
    } satisfies Prisma.service_requestsUncheckedCreateInput,
    select: { id: true },
  });

  // Paid invoice (so publishing passes the payment check).
  const invoice = await db.invoices.create({
    data: {
      project_id: project.id,
      client_user_id: input.clientId,
      status: 'paid',
      currency: 'MWK',
      subtotal: total,
      total,
      amount_paid: total,
      billing_snapshot: { type: 'individual', name: 'Demo client', tax_rate_percent: '0.00' },
      issued_at: at(9),
      due_at: new Date(now + 7 * DAY),
      paid_at: at(8),
      invoice_items: {
        create: [
          {
            service_request_id: request.id,
            description: 'Transcription, English (8 minutes)',
            quantity: '8.000',
            unit_price: '1000.0000',
            line_total: total,
          },
        ],
      },
    } satisfies Prisma.invoicesUncheckedCreateInput,
    select: { id: true },
  });
  await db.payments.create({
    data: {
      invoice_id: invoice.id,
      client_user_id: input.clientId,
      method: 'bank_transfer',
      idempotency_key: `demo-${invoice.id}`,
      amount: total,
      currency: 'MWK',
      status: 'confirmed',
      confirmed_at: at(8),
      confirmed_by: input.officerId,
    } satisfies Prisma.paymentsUncheckedCreateInput,
  });

  // The task chain.
  const delivered = kind !== 'ready';
  const reworked = kind === 'revision';
  const taskOf = async (
    type: string,
    sequence: number,
    taskStatus: string,
    extra: Partial<Prisma.tasksUncheckedCreateInput> = {},
  ) =>
    (
      await db.tasks.create({
        data: {
          service_request_id: request.id,
          task_type: type,
          sequence,
          status: taskStatus,
          due_at: new Date(now + 3 * DAY),
          currency: 'MWK',
          ...extra,
        } satisfies Prisma.tasksUncheckedCreateInput,
        select: { id: true },
      })
    ).id;
  const intakeId = await taskOf('intake_check', 1, 'approved', {
    assignee_id: input.officerId,
    approved_at: at(7),
  });
  const transcribeId = await taskOf('transcribe', 2, reworked ? 'returned' : 'approved', {
    assignee_id: input.transcriberId,
    assigned_at: at(7),
    started_at: at(6),
    submitted_at: at(4),
    approved_at: reworked ? null : at(3),
    pay_unit: 'audio_minute',
    pay_rate: '600.0000',
    pay_amount: '4800.00',
    ...(reworked && {
      instructions: `Revision requested (${at(0, 5).toISOString().slice(0, 10)}, error): The farmer's second answer says two hundred; she said three hundred.`,
    }),
  });
  const qaId = await taskOf('qa_review', 3, reworked ? 'queued' : 'approved', {
    assignee_id: input.officerId,
    approved_at: reworked ? null : at(2),
  });
  const deliverId = await taskOf('deliver', 4, delivered && !reworked ? 'approved' : 'queued', {
    approved_at: delivered && !reworked ? at(1) : null,
  });
  await history(db, 'task', intakeId, [
    [null, 'queued', input.officerId, at(8)],
    ['queued', 'approved', input.officerId, at(7)],
  ]);
  await history(db, 'task', transcribeId, [
    [null, 'queued', input.officerId, at(8)],
    ['queued', 'in_progress', input.transcriberId, at(6)],
    ['in_progress', 'submitted', input.transcriberId, at(4)],
    ['submitted', 'approved', input.officerId, at(3)],
    ...(reworked
      ? [
          ['approved', 'returned', input.clientId, at(0, 5), 'Revision requested on v1'] as [
            string,
            string,
            string,
            Date,
            string,
          ],
        ]
      : []),
  ]);
  await history(db, 'task', qaId, [
    [null, 'queued', input.officerId, at(8)],
    ['queued', 'approved', input.officerId, at(2)],
    ...(reworked
      ? [
          ['approved', 'queued', input.clientId, at(0, 5), 'Revision requested on v1'] as [
            string,
            string,
            string,
            Date,
            string,
          ],
        ]
      : []),
  ]);
  if (delivered) {
    await history(db, 'task', deliverId, [
      [null, 'queued', input.officerId, at(8)],
      ['queued', 'approved', input.officerId, at(1), 'Deliverable v1 (txt) delivered'],
      ...(reworked
        ? [
            ['approved', 'queued', input.clientId, at(0, 5), 'Revision requested on v1'] as [
              string,
              string,
              string,
              Date,
              string,
            ],
          ]
        : []),
    ]);
  }

  // The transcript.
  const transcript = await db.transcripts.create({
    data: {
      service_request_id: request.id,
      file_id: source.id,
      language_id: english,
      style: 'clean',
      version: 1,
      status: delivered ? 'final' : 'draft',
      origin: 'human',
      created_by: input.transcriberId,
      word_count: SEGMENTS.map((s) => s[3])
        .join(' ')
        .split(/\s+/).length,
    } satisfies Prisma.transcriptsUncheckedCreateInput,
    select: { id: true },
  });
  const speakers: string[] = [];
  for (const label of ['Interviewer', 'Farmer']) {
    speakers.push(
      (
        await db.transcript_speakers.create({
          data: { transcript_id: transcript.id, label },
          select: { id: true },
        })
      ).id,
    );
  }
  const segmentIds: string[] = [];
  for (const [i, [start, end, speaker, text]] of SEGMENTS.entries()) {
    const row = await db.transcript_segments.create({
      data: {
        transcript_id: transcript.id,
        speaker_id: speakers[speaker],
        seq: i + 1,
        start_ms: start,
        end_ms: end,
        text,
        edited_by: input.transcriberId,
      },
      select: { id: true },
    });
    segmentIds.push(row.id);
  }
  // What the reviewer saw at the submit (GET /admin/tasks/{id}/work).
  await saveSubmissionSnapshot({
    taskId: transcribeId,
    kind: 'transcript',
    requestId: request.id,
    fileId: source.id,
  });

  // The deliverable made from the transcript (version 1, txt).
  const reference = (
    await db.service_requests.findUniqueOrThrow({
      where: { id: request.id },
      select: { reference: true },
    })
  ).reference;
  const content = await renderExport('txt', {
    title: `${reference}: ${title}`,
    language: 'English',
    style: 'clean',
    segments: SEGMENTS.map(([start_ms, end_ms, speaker, text], i) => ({
      seq: i + 1,
      start_ms,
      end_ms,
      text,
      speaker: speaker === 0 ? 'Interviewer' : 'Farmer',
    })),
  });
  const file = await storedFile(db, {
    projectId: project.id,
    uploadedBy: input.officerId,
    kind: 'deliverable',
    name: `${reference}-transcript-v1-clean.txt`,
    mime: 'text/plain',
    body: content,
  });
  await db.files.update({
    where: { id: file.id },
    data: {
      quality_flags: {
        deliverable_source: { type: 'transcript', id: transcript.id, version: 1 },
        ...(delivered && {
          delivery_message: {
            text: `${DEMO} Here is your transcript. Let us know if anything should change.`,
            by: input.officerId,
            at: at(1).toISOString(),
          },
        }),
      },
    },
  });
  const deliverable = await db.deliverables.create({
    data: {
      service_request_id: request.id,
      file_id: file.id,
      version: 1,
      format: 'txt',
      status: !delivered ? 'draft' : kind === 'approved' ? 'approved' : 'delivered',
      delivered_at: delivered ? at(1) : null,
      auto_complete_at: delivered ? new Date(now + 13 * DAY) : null,
      client_approved_at: kind === 'approved' ? at(0, 6) : null,
      created_by: input.officerId,
    } satisfies Prisma.deliverablesUncheckedCreateInput,
    select: { id: true },
  });

  // Request and project history.
  const requestSteps: [string | null, string, string | null, Date, string?][] = [
    ['queued', 'in_progress', null, at(6), 'Work started'],
  ];
  if (delivered) {
    requestSteps.push(
      ['in_progress', 'quality_review', input.officerId, at(1), 'Deliverable v1 (txt) delivered'],
      ['quality_review', 'delivered', input.officerId, at(1), 'Deliverable v1 (txt) delivered'],
    );
  }
  if (kind === 'revision') {
    requestSteps.push([
      'delivered',
      'revision_requested',
      input.clientId,
      at(0, 5),
      'Revision requested on v1',
    ]);
  }
  if (kind === 'approved') {
    requestSteps.push([
      'delivered',
      'completed',
      input.clientId,
      at(0, 6),
      'Deliverable v1 approved by the client',
    ]);
  }
  await history(db, 'service_request', request.id, requestSteps);

  if (kind === 'revision') {
    const revision = await db.revision_requests.create({
      data: {
        deliverable_id: deliverable.id,
        requested_by: input.clientId,
        reason_type: 'error',
        is_billable: false,
        status: 'open',
        summary: "The farmer's second answer says two hundred; she said three hundred.",
        created_at: at(0, 5),
        updated_at: at(0, 5),
      } satisfies Prisma.revision_requestsUncheckedCreateInput,
      select: { id: true },
    });
    await db.revision_comments.createMany({
      data: [
        {
          revision_request_id: revision.id,
          author_id: input.clientId,
          anchor_type: 'timestamp',
          anchor_ms: 15000,
          comment: 'Here: "about three hundred".',
          created_at: at(0, 5),
          updated_at: at(0, 5),
        },
        {
          revision_request_id: revision.id,
          author_id: input.clientId,
          anchor_type: 'segment',
          anchor_ref: segmentIds[3],
          comment: 'Please also check the spelling of the cooperative name.',
          created_at: at(0, 5),
          updated_at: at(0, 5),
        },
      ],
    });
    // As POST /deliverables/{id}/revisions records it (staff read the reopened tasks here).
    await db.audit_logs.create({
      data: {
        actor_id: input.clientId,
        action: 'revision.create',
        entity_type: 'revision_request',
        entity_id: revision.id,
        before_data: { request_status: 'delivered' },
        after_data: {
          deliverable_id: deliverable.id,
          reason_type: 'error',
          comments: 2,
          request_status: 'revision_requested',
          task_returned: transcribeId,
          staff_steps_reopened: ['qa_review', 'deliver'],
          tasks_reopened: [
            { id: transcribeId, task_type: 'transcribe', from: 'approved' },
            { id: qaId, task_type: 'qa_review', from: 'approved' },
            { id: deliverId, task_type: 'deliver', from: 'approved' },
          ],
          demo: true,
        },
        occurred_at: at(0, 5),
      },
    });
  }
  return true;
}

/** Demo clients: requests in delivered without a delivered file get one. */
export async function backfillDeliveredFiles(
  db: Db,
  clientIds: readonly string[],
): Promise<Result> {
  const requests = await db.service_requests.findMany({
    where: {
      status: 'delivered',
      projects: { client_user_id: { in: [...clientIds] }, deleted_at: null },
      deliverables: { none: { status: 'delivered' } },
    },
    orderBy: { created_at: 'asc' },
    select: {
      id: true,
      reference: true,
      project_id: true,
      services: { select: { code: true } },
      projects: { select: { assigned_officer_id: true } },
      deliverables: { select: { version: true } },
      subtitle_tracks: {
        where: { status: { not: 'superseded' } },
        orderBy: { version: 'desc' },
        take: 1,
        select: { id: true, version: true },
      },
      transcripts: {
        where: { status: { not: 'superseded' } },
        orderBy: { version: 'desc' },
        take: 1,
        select: { id: true, version: true, style: true },
      },
    },
  });
  const now = Date.now();
  for (const request of requests) {
    const version = Math.max(0, ...request.deliverables.map((d) => d.version)) + 1;
    const track = request.subtitle_tracks[0];
    const transcript = request.transcripts[0];
    let body: Buffer;
    let format: string;
    let source: Prisma.InputJsonValue | null = null;
    if (track) {
      const cues = await db.subtitle_cues.findMany({
        where: { track_id: track.id },
        orderBy: { seq: 'asc' },
        select: { start_ms: true, end_ms: true, text: true },
      });
      body = Buffer.from(
        renderSubtitles(
          'srt',
          cues.map((c) => ({
            start_ms: Number(c.start_ms),
            end_ms: Number(c.end_ms),
            text: c.text,
          })),
        ),
      );
      format = 'srt';
      source = { type: 'subtitles', id: track.id, version: track.version };
    } else if (transcript) {
      const segments = await db.transcript_segments.findMany({
        where: { transcript_id: transcript.id },
        orderBy: { seq: 'asc' },
        select: { seq: true, start_ms: true, end_ms: true, text: true },
      });
      body = await renderExport('txt', {
        title: `${request.reference} transcript`,
        language: '',
        style: transcript.style === 'verbatim' ? 'verbatim' : 'clean',
        segments: segments.map((s) => ({
          seq: s.seq,
          start_ms: Number(s.start_ms),
          end_ms: Number(s.end_ms),
          text: s.text,
          speaker: null,
        })),
      });
      format = 'txt';
      source = { type: 'transcript', id: transcript.id, version: transcript.version };
    } else if (request.services.code === 'subtitling') {
      body = Buffer.from(`1\n00:00:01,000 --> 00:00:03,000\n${DEMO} Placeholder subtitles.\n`);
      format = 'srt';
    } else {
      body = Buffer.from(`${DEMO} Placeholder deliverable for ${request.reference}.\n`);
      format = 'txt';
    }
    const last = await db.status_history.findFirst({
      where: { entity_type: 'service_request', entity_id: request.id, to_status: 'delivered' },
      orderBy: { changed_at: 'desc' },
      select: { changed_at: true },
    });
    const deliveredAt = last?.changed_at ?? new Date(now - DAY);
    // At least a week to answer, so housekeeping does not approve it at once.
    const autoComplete = new Date(Math.max(deliveredAt.getTime() + 14 * DAY, now + 7 * DAY));
    const file = await storedFile(db, {
      projectId: request.project_id,
      uploadedBy: request.projects.assigned_officer_id,
      kind: 'deliverable',
      name: `${request.reference}-delivered-v${version}.${format}`,
      mime: format === 'srt' ? 'application/x-subrip' : 'text/plain',
      body,
    });
    if (source) {
      await db.files.update({
        where: { id: file.id },
        data: { quality_flags: { deliverable_source: source } },
      });
    }
    await db.deliverables.create({
      data: {
        id: randomUUID(),
        service_request_id: request.id,
        file_id: file.id,
        version,
        format,
        status: 'delivered',
        delivered_at: deliveredAt,
        auto_complete_at: autoComplete,
        notes: `${DEMO} Added by the demo seed: this request was delivered without a stored file.`,
        created_by: request.projects.assigned_officer_id,
      } satisfies Prisma.deliverablesUncheckedCreateInput,
    });
  }
  return { table: 'deliverables (delivered requests without a file)', inserted: requests.length };
}

/** The four delivery orders for the individual client. */
export async function seedDeliveryDemo(db: Db, input: DeliveryDemoInput): Promise<Result> {
  let created = 0;
  for (const kind of ['ready', 'delivered', 'revision', 'approved'] as const) {
    if (await seedOrder(db, kind, input)) created += 1;
  }
  return { table: 'projects (delivery demo)', inserted: created };
}

/**
 * Prompt B7: the client's "deliverable ready" notification (in-app) for every delivered demo
 * deliverable that has none, as POST /admin/deliverables/{id}/publish sends it (event
 * deliverable_ready, entity deliverable, data with delivery_message), so the client page can
 * show the staff message. Idempotent: one per deliverable and client.
 */
export async function backfillDeliverableReadyNotifications(
  db: Db,
  clientIds: readonly string[],
): Promise<Result> {
  const rows = await db.deliverables.findMany({
    where: {
      delivered_at: { not: null },
      status: { in: ['delivered', 'approved', 'superseded'] },
      service_requests: {
        projects: { client_user_id: { in: [...clientIds] }, deleted_at: null },
      },
    },
    orderBy: { delivered_at: 'asc' },
    select: {
      id: true,
      version: true,
      status: true,
      delivered_at: true,
      files: { select: { quality_flags: true } },
      service_requests: {
        select: {
          reference: true,
          projects: { select: { reference: true, title: true, client_user_id: true } },
        },
      },
    },
  });
  const appUrl = (process.env.APP_URL ?? 'http://localhost:3000').replace(/\/$/, '');
  let inserted = 0;
  for (const row of rows) {
    const project = row.service_requests.projects;
    const exists = await db.notifications.findFirst({
      where: {
        user_id: project.client_user_id,
        event_type: 'deliverable_ready',
        entity_id: row.id,
      },
      select: { id: true },
    });
    if (exists) continue;
    const flags = row.files.quality_flags as { delivery_message?: { text?: unknown } } | null;
    const message =
      typeof flags?.delivery_message?.text === 'string' ? flags.delivery_message.text : '';
    const read = row.status !== 'delivered';
    await db.notifications.create({
      data: {
        user_id: project.client_user_id,
        event_type: 'deliverable_ready',
        title: `Your files are ready: ${project.reference}`,
        body: `Version ${row.version} of ${row.service_requests.reference} (${project.reference}) is ready to review. ${message}`.trim(),
        entity_type: 'deliverable',
        entity_id: row.id,
        data: {
          project_reference: project.reference,
          project_title: project.title,
          request_reference: row.service_requests.reference,
          version: row.version,
          deliverable_link: `${appUrl}/deliverables/${row.id}`,
          delivery_message: message,
          file_count: 1,
          demo: true,
        },
        is_read: read,
        read_at: read ? row.delivered_at : null,
        created_at: row.delivered_at!,
      } satisfies Prisma.notificationsUncheckedCreateInput,
    });
    inserted += 1;
  }
  return { table: 'notifications (deliverable ready, demo clients)', inserted };
}
