import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adminGet, adminPost, staffWith } from '../../../../tests/helpers/admin.js';
import { expectError } from '../../../../tests/helpers/auth.js';
import { clearSetting, linguistWith, setSetting } from '../../../../tests/helpers/linguists.js';
import {
  newClient,
  sourceFile,
  verifyEmail,
  type Client,
} from '../../../../tests/helpers/projects.js';
import {
  auditCount,
  createUserWithRoles,
  type SignedInUser,
} from '../../../../tests/helpers/staff.js';
import {
  cue,
  openSubtitles,
  openTranscript,
  seg,
  setTaskStatus,
  subtitleOrder,
  workOrder,
  workPost,
  workPut,
} from '../../../../tests/helpers/work.js';
import { app } from '../../../app.js';
import { prisma } from '../../../lib/prisma.js';
import { storage } from '../../../lib/storage.js';
import { notificationsSettled } from '../../../services/notification.service.js';

const api = request(app);
const clientGet = (c: Client, path: string) => api.get(`/api/v1${path}`).set(c.auth);
const clientPost = (c: Client, path: string, body: object = {}) =>
  api.post(`/api/v1${path}`).set(c.auth).send(body);

let client: Client;
let linguist: SignedInUser;
let staff: SignedInUser;
let viewer: SignedInUser;
let superAdmin: SignedInUser;

beforeAll(async () => {
  [client, linguist, staff, viewer, superAdmin] = await Promise.all([
    newClient(),
    linguistWith([{ service: 'subtitling', language: 'ny' }]),
    staffWith([
      'requests:view',
      'requests:edit',
      'requests:change_status',
      'tasks:edit',
      'files:download',
    ]),
    staffWith(['requests:view']),
    createUserWithRoles(['super_admin']),
  ]);
  await verifyEmail(client.id);
});
afterAll(async () => {
  await prisma.$disconnect();
});

/** A subtitling order (transcribe approved) whose timing task was started and submitted with valid cues. */
async function timedOrder() {
  const order = await subtitleOrder(client.id, linguist.id);
  await setTaskStatus(order.transcribeId, 'approved');
  const started = await workPost(linguist, `/tasks/${order.timingId}/start`);
  expect(started.status, JSON.stringify(started.body)).toBe(200);
  const s = await openSubtitles(linguist, order.timingId);
  const saved = await workPut(linguist, `/subtitle-tracks/${s.track.id}/cues`, {
    base_version: s.track.base_version,
    cues: [cue(1000, 3000, 'Moni, muli bwanji?'), cue(3500, 6000, 'Ndili bwino.')],
  });
  expect(saved.status, JSON.stringify(saved.body)).toBe(200);
  expect((await workPost(linguist, `/tasks/${order.timingId}/submit`)).status).toBe(200);
  return { ...order, trackId: s.track.id };
}

const fromTrack = (requestId: string, trackId: string, format = 'srt', user = staff) =>
  adminPost(user, `/requests/${requestId}/deliverables`, {
    source: 'subtitles',
    track_id: trackId,
    format,
  });

const approve = (taskId: string) => adminPost(staff, `/tasks/${taskId}/status`, { to: 'approved' });
const publish = (id: string, body: object = {}, user = staff) =>
  adminPost(user, `/deliverables/${id}/publish`, body);

async function statuses(requestId: string) {
  const r = await prisma.service_requests.findUniqueOrThrow({
    where: { id: requestId },
    select: { status: true, projects: { select: { status: true } } },
  });
  return { request: r.status, project: r.projects.status };
}

/** A deliverable-kind file staff uploaded to the project (upload finished and scanned). */
async function uploadedDeliverable(projectId: string, overrides: object = {}) {
  return prisma.files.create({
    data: {
      project_id: projectId,
      uploaded_by: staff.id,
      kind: 'deliverable',
      original_name: 'Final cut.pdf',
      storage_key: `projects/${projectId}/${randomUUID()}/final.pdf`,
      mime_type: 'application/pdf',
      size_bytes: 1234,
      checksum_sha256: 'a'.repeat(64),
      upload_status: 'complete',
      scan_status: 'clean',
      ...overrides,
    },
    select: { id: true },
  });
}

describe('POST /admin/requests/{id}/deliverables', () => {
  it('makes a draft from a subtitle track: a stored, clean deliverable file, audited', async () => {
    const order = await timedOrder();
    const res = await fromTrack(order.requestId, order.trackId, 'vtt');
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toMatchObject({
      version: 1,
      format: 'vtt',
      status: 'draft',
      source: { type: 'subtitles', id: order.trackId, version: 1 },
      file: { name: expect.stringMatching(/-subtitles-v1-en\.vtt$/), mime_type: 'text/vtt' },
      created_by: { id: staff.id },
    });
    const file = await prisma.files.findUniqueOrThrow({
      where: { id: res.body.file.id as string },
    });
    expect(file).toMatchObject({
      kind: 'deliverable',
      upload_status: 'complete',
      scan_status: 'clean',
      project_id: order.projectId,
    });
    expect(file.checksum_sha256).toMatch(/^[0-9a-f]{64}$/);
    const stored = await storage().headObject(file.storage_key);
    expect(Number(stored?.size)).toBe(Number(file.size_bytes));
    expect(await auditCount(res.body.id as string, 'deliverable.create')).toBe(1);

    // Another format joins the open version; making the same format again replaces the draft.
    expect((await fromTrack(order.requestId, order.trackId, 'srt')).body.version).toBe(1);
    const again = await fromTrack(order.requestId, order.trackId, 'vtt');
    expect(again.status).toBe(201);
    expect(again.body).toMatchObject({ id: res.body.id, version: 1 });
    expect(again.body.file.id).not.toBe(res.body.file.id);
  });

  it('makes a draft from a transcript (txt and docx)', async () => {
    const order = await workOrder(client.id, linguist.id);
    await setTaskStatus(order.taskId, 'in_progress');
    const t = await openTranscript(linguist, order.taskId);
    await workPut(linguist, `/transcripts/${t.transcript.id}/segments`, {
      base_version: t.transcript.base_version,
      segments: [seg(0, 4000, 'Moni nonse.')],
    });
    for (const format of ['txt', 'docx']) {
      const res = await adminPost(staff, `/requests/${order.requestId}/deliverables`, {
        source: 'transcript',
        transcript_id: t.transcript.id,
        format,
        notes: 'First delivery',
      });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      expect(res.body).toMatchObject({
        version: 1,
        format,
        notes: 'First delivery',
        source: { type: 'transcript', id: t.transcript.id },
      });
    }
  });

  it('uses an uploaded deliverable file only if it is finished, clean, unused and in the project', async () => {
    const order = await timedOrder();
    const file = await uploadedDeliverable(order.projectId);
    const res = await adminPost(staff, `/requests/${order.requestId}/deliverables`, {
      source: 'upload',
      file_id: file.id,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toMatchObject({ format: 'pdf', source: { type: 'upload', id: file.id } });
    // Already used.
    expectError(
      await adminPost(staff, `/requests/${order.requestId}/deliverables`, {
        source: 'upload',
        file_id: file.id,
      }),
      422,
      'FILE_NOT_USABLE',
    );
    const source = await sourceFile(order.projectId, client.id);
    const dirty = await uploadedDeliverable(order.projectId, { scan_status: 'pending' });
    const partial = await uploadedDeliverable(order.projectId, { upload_status: 'uploading' });
    for (const id of [source.id, dirty.id, partial.id]) {
      expectError(
        await adminPost(staff, `/requests/${order.requestId}/deliverables`, {
          source: 'upload',
          file_id: id,
        }),
        422,
        'FILE_NOT_USABLE',
      );
    }
  });

  it('refuses a transcript, track or file of another request', async () => {
    const mine = await timedOrder();
    const theirs = await timedOrder();
    const t = await workOrder(client.id, linguist.id);
    const transcript = await openTranscript(linguist, t.taskId);
    const foreignFile = await uploadedDeliverable(theirs.projectId);
    for (const body of [
      { source: 'subtitles', track_id: theirs.trackId, format: 'srt' },
      { source: 'transcript', transcript_id: transcript.transcript.id, format: 'txt' },
      { source: 'upload', file_id: foreignFile.id },
    ]) {
      expectError(
        await adminPost(staff, `/requests/${mine.requestId}/deliverables`, body),
        422,
        'SOURCE_NOT_IN_REQUEST',
      );
    }
    expectError(
      await adminPost(staff, `/requests/${mine.requestId}/deliverables`, {
        source: 'subtitles',
        track_id: randomUUID(),
        format: 'srt',
      }),
      404,
      'NOT_FOUND',
    );
  });

  it('400 for invalid input, 403 without requests:edit, 404 for an unknown request', async () => {
    const order = await timedOrder();
    for (const body of [
      { source: 'subtitles', track_id: order.trackId, format: 'docx' },
      { source: 'transcript', transcript_id: order.trackId, format: 'mp4' },
      { source: 'subtitles', track_id: order.trackId, format: 'srt', file_id: order.trackId },
      { source: 'zip' },
      {},
    ]) {
      expectError(
        await adminPost(staff, `/requests/${order.requestId}/deliverables`, body),
        400,
        'VALIDATION_ERROR',
      );
    }
    expectError(
      await fromTrack(order.requestId, order.trackId, 'srt', viewer),
      403,
      'PERMISSION_DENIED',
    );
    expectError(await fromTrack(randomUUID(), order.trackId), 404, 'NOT_FOUND');
    expectError(
      await adminPost(linguist, `/requests/${order.requestId}/deliverables`, {}),
      403,
      'PERMISSION_DENIED',
    );
  });
});

describe('GET /admin/requests/{id}/deliverables', () => {
  it('lists versions with signed download links (audited), 403 for non-staff', async () => {
    const order = await timedOrder();
    const made = await fromTrack(order.requestId, order.trackId);
    const res = await adminGet(staff, `/requests/${order.requestId}/deliverables`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({
      count: 1,
      results: [
        {
          id: made.body.id,
          version: 1,
          status: 'draft',
          download: { url: expect.any(String), expires_in: expect.any(Number) },
        },
      ],
    });
    expect(await auditCount(made.body.file.id as string, 'file.download')).toBe(1);
    expectError(
      await clientGet(client, `/admin/requests/${order.requestId}/deliverables`),
      403,
      'PERMISSION_DENIED',
    );
    expectError(
      await adminGet(staff, `/requests/not-a-uuid/deliverables`),
      400,
      'VALIDATION_ERROR',
    );
  });
});

describe('POST /admin/deliverables/{id}/publish', () => {
  it('delivers: statuses, supersede, final track, deliver step, notification, audit', async () => {
    const order = await timedOrder();
    const made = await fromTrack(order.requestId, order.trackId);
    const id = made.body.id as string;

    // The client sees nothing before delivery: no deliverable, no file.
    expect(
      (await clientGet(client, `/service-requests/${order.requestId}/deliverables`)).body.count,
    ).toBe(0);
    expectError(await clientGet(client, `/files/${made.body.file.id}`), 404, 'NOT_FOUND');
    expectError(await clientGet(client, `/files/${made.body.file.id}/download`), 404, 'NOT_FOUND');
    expectError(await clientGet(client, `/deliverables/${id}`), 404, 'NOT_FOUND');

    // qa_review not approved yet.
    const notReady = expectError(await publish(id), 409, 'NOT_READY_TO_DELIVER');
    expect(notReady.details).toMatchObject({
      missing: [{ task_type: 'qa_review', status: 'queued' }],
    });
    expect((await approve(order.qaId)).status).toBe(200);

    const before = Date.now();
    const res = await publish(id);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({
      status: 'delivered',
      service_request: { status: 'delivered' },
    });
    const autoMs = new Date(res.body.auto_complete_at as string).getTime();
    expect(autoMs - before).toBeGreaterThanOrEqual(14 * 86_400_000 - 1000);
    expect(autoMs - before).toBeLessThan(14 * 86_400_000 + 60_000);
    expect(await statuses(order.requestId)).toEqual({ request: 'delivered', project: 'delivered' });
    const history = await prisma.status_history.findMany({
      where: { entity_id: order.requestId },
      orderBy: { id: 'asc' },
      select: { to_status: true, changed_by: true },
    });
    expect(history.slice(-2)).toEqual([
      { to_status: 'quality_review', changed_by: staff.id },
      { to_status: 'delivered', changed_by: staff.id },
    ]);
    expect((await prisma.tasks.findUniqueOrThrow({ where: { id: order.deliverId } })).status).toBe(
      'approved',
    );
    expect(
      (await prisma.subtitle_tracks.findUniqueOrThrow({ where: { id: order.trackId } })).status,
    ).toBe('final');
    expect(await auditCount(id, 'deliverable.publish')).toBe(1);
    await notificationsSettled();
    expect(
      await prisma.notifications.count({
        where: { user_id: client.id, event_type: 'deliverable_ready', entity_id: id },
      }),
    ).toBe(1);

    // Now the client sees it and can download the file.
    const list = await clientGet(client, `/service-requests/${order.requestId}/deliverables`);
    expect((list.body.results as { id: string }[]).map((d) => d.id)).toEqual([id]);
    expect((await clientGet(client, `/files/${made.body.file.id}`)).status).toBe(200);

    // Only once; no unpublish.
    expectError(await publish(id), 409, 'INVALID_STATUS_TRANSITION');
    expectError(await publish(id, {}, viewer), 403, 'PERMISSION_DENIED');
    expectError(await publish(id, { force: true }), 400, 'VALIDATION_ERROR');
    expectError(await publish(randomUUID()), 404, 'NOT_FOUND');
  });

  it('lets a super admin override missing review steps with a reason (audited)', async () => {
    const order = await subtitleOrder(client.id, linguist.id, { intake: 'queued' });
    await setTaskStatus(order.timingId, 'in_progress');
    const s = await openSubtitles(linguist, order.timingId);
    const made = await fromTrack(order.requestId, s.track.id);
    const id = made.body.id as string;
    const err = expectError(await publish(id), 409, 'NOT_READY_TO_DELIVER');
    expect(
      (err.details as { missing: { task_type: string }[] }).missing.map((m) => m.task_type),
    ).toEqual(['intake_check', 'qa_review']);
    expectError(await publish(id, { override: true }, superAdmin), 400, 'VALIDATION_ERROR');
    expectError(await publish(id, { override: true, reason: 'Urgent' }), 403, 'FORBIDDEN');
    const res = await publish(id, { override: true, reason: 'Client deadline today' }, superAdmin);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await auditCount(id, 'deliverable.publish_override')).toBe(1);
    expect(await statuses(order.requestId)).toEqual({ request: 'delivered', project: 'delivered' });
  });

  it('delivers the project only when every request is delivered or completed', async () => {
    const order = await timedOrder();
    const second = await prisma.service_requests.create({
      data: {
        project_id: order.projectId,
        service_id: (await prisma.services.findUniqueOrThrow({ where: { code: 'subtitling' } })).id,
        source_language_id: (await prisma.languages.findFirstOrThrow({ where: { code: 'ny' } })).id,
        status: 'queued',
        unit: 'minute',
        quantity: 1,
        unit_price: 100,
        line_total: 100,
      },
      select: { id: true },
    });
    await approve(order.qaId);
    const made = await fromTrack(order.requestId, order.trackId);
    expect((await publish(made.body.id as string)).status).toBe(200);
    expect(await statuses(order.requestId)).toEqual({
      request: 'delivered',
      project: 'in_progress',
    });
    await prisma.service_requests.update({
      where: { id: second.id },
      data: { status: 'cancelled' },
    });
  });

  it('finalises a transcript; reopening the task works on a copied new version', async () => {
    const order = await workOrder(client.id, linguist.id);
    await setTaskStatus(order.taskId, 'in_progress');
    const t = await openTranscript(linguist, order.taskId);
    await workPut(linguist, `/transcripts/${t.transcript.id}/segments`, {
      base_version: t.transcript.base_version,
      segments: [seg(0, 4000, 'Moni nonse.')],
    });
    await prisma.tasks.create({
      data: { service_request_id: order.requestId, task_type: 'qa_review', status: 'approved' },
    });
    const made = await adminPost(staff, `/requests/${order.requestId}/deliverables`, {
      source: 'transcript',
      transcript_id: t.transcript.id,
      format: 'txt',
    });
    expect((await publish(made.body.id as string)).status).toBe(200);
    const v1 = await prisma.transcripts.findUniqueOrThrow({ where: { id: t.transcript.id } });
    expect(v1.status).toBe('final');
    expectError(
      await workPut(linguist, `/transcripts/${t.transcript.id}/segments`, {
        base_version: v1.updated_at.toISOString(),
        segments: [],
      }),
      409,
      'TRANSCRIPT_NOT_EDITABLE',
    );
    const reopened = await openTranscript(linguist, order.taskId);
    expect(reopened.transcript).toMatchObject({ version: 2 });
    expect(reopened.segments.map((s) => s.text)).toEqual(['Moni nonse.']);
    expect(reopened.editable).toBe(true);
  });
});

describe('revision round trip', () => {
  it('publish, revision, rework on a new version, review again, publish v2', async () => {
    const order = await timedOrder();
    await approve(order.qaId);
    await setTaskStatus(order.timingId, 'approved');
    const v1 = await fromTrack(order.requestId, order.trackId);
    expect((await publish(v1.body.id as string)).status).toBe(200);

    // The client asks for a revision.
    const revision = await clientPost(client, `/deliverables/${v1.body.id}/revisions`, {
      reason_type: 'error',
      summary: 'The second line is too early',
      comments: [],
    });
    expect(revision.status, JSON.stringify(revision.body)).toBe(201);
    expect(await statuses(order.requestId)).toEqual({
      request: 'revision_requested',
      project: 'in_progress',
    });
    const tasks = await prisma.tasks.findMany({
      where: { id: { in: [order.timingId, order.qaId, order.deliverId] } },
      select: { id: true, status: true, approved_at: true },
    });
    const statusOf = (id: string) => tasks.find((t) => t.id === id)!;
    expect(statusOf(order.timingId).status).toBe('returned');
    expect(statusOf(order.qaId)).toMatchObject({ status: 'queued', approved_at: null });
    expect(statusOf(order.deliverId).status).toBe('queued');

    // The linguist reworks: a new draft version with the delivered cues.
    const reopened = await openSubtitles(linguist, order.timingId);
    expect(reopened.track).toMatchObject({ version: 2, status: 'draft' });
    expect(reopened.editable).toBe(true);
    expect(reopened.cues.map((c) => c.text)).toEqual(['Moni, muli bwanji?', 'Ndili bwino.']);
    expectError(
      await workPut(linguist, `/subtitle-tracks/${order.trackId}/cues`, {
        base_version: new Date().toISOString(),
        cues: [],
      }),
      409,
      'TRACK_NOT_EDITABLE',
    );
    const fixed = await workPut(linguist, `/subtitle-tracks/${reopened.track.id}/cues`, {
      base_version: reopened.track.base_version,
      cues: [cue(1000, 3000, 'Moni, muli bwanji?'), cue(4000, 6000, 'Ndili bwino.')],
    });
    expect(fixed.status, JSON.stringify(fixed.body)).toBe(200);
    // A returned task is started again, then submitted.
    const restarted = await workPost(linguist, `/tasks/${order.timingId}/start`);
    expect(restarted.status, JSON.stringify(restarted.body)).toBe(200);
    expect((await workPost(linguist, `/tasks/${order.timingId}/submit`)).status).toBe(200);

    // Staff make v2; publish waits for the review steps again.
    const v2 = await fromTrack(order.requestId, reopened.track.id);
    expect(v2.body).toMatchObject({ version: 2, status: 'draft' });
    const refused = expectError(await publish(v2.body.id as string), 409, 'NOT_READY_TO_DELIVER');
    expect(refused.details).toMatchObject({
      missing: [{ task_type: 'qa_review', status: 'queued' }],
    });
    expect((await approve(order.qaId)).status).toBe(200);
    const done = await publish(v2.body.id as string);
    expect(done.status, JSON.stringify(done.body)).toBe(200);

    expect(
      (await prisma.deliverables.findUniqueOrThrow({ where: { id: v1.body.id as string } })).status,
    ).toBe('superseded');
    expect(await statuses(order.requestId)).toEqual({ request: 'delivered', project: 'delivered' });
    const tracks = await prisma.subtitle_tracks.findMany({
      where: { service_request_id: order.requestId },
      orderBy: { version: 'asc' },
      select: { version: true, status: true },
    });
    expect(tracks).toEqual([
      { version: 1, status: 'superseded' },
      { version: 2, status: 'final' },
    ]);
    const list = await clientGet(client, `/service-requests/${order.requestId}/deliverables`);
    // The client sees v2 delivered and v1 kept as superseded history.
    expect(
      (list.body.results as { version: number; status: string }[]).map(
        (d) => `${d.version}:${d.status}`,
      ),
    ).toEqual(['2:delivered', '1:superseded']);
  });
});

describe('staff deliverable uploads', () => {
  it('lets staff (not clients) start an upload of kind deliverable', async () => {
    const order = await timedOrder();
    const uploader = await staffWith(['requests:create']);
    const body = {
      file_name: 'Final.srt',
      size_bytes: 1000,
      mime_type: 'application/x-subrip',
      project_id: order.projectId,
      kind: 'deliverable',
    };
    const res = await api.post('/api/v1/uploads').set(uploader.auth).send(body);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expectError(await clientPost(client, '/uploads', body), 400, 'VALIDATION_ERROR');
  });
});

/** The text of a stored file. */
async function storedText(fileId: string): Promise<string> {
  const file = await prisma.files.findUniqueOrThrow({ where: { id: fileId } });
  const stream = await storage().getObjectStream(file.storage_key);
  const chunks: Buffer[] = [];
  for await (const chunk of stream!) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

/** A reviewed subtitling order with a draft srt deliverable, ready to publish. */
async function readyDraft() {
  const order = await timedOrder();
  expect((await approve(order.qaId)).status).toBe(200);
  const draft = await fromTrack(order.requestId, order.trackId);
  expect(draft.status, JSON.stringify(draft.body)).toBe(201);
  return { ...order, draftId: draft.body.id as string, fileId: draft.body.file.id as string };
}

describe('publish: Idempotency-Key and message (Prompt B6)', () => {
  it('a retry with the same key answers the first result; the message reaches the client', async () => {
    const o = await readyDraft();
    const key = randomUUID();
    const body = { message: 'Here are your subtitles. Thank you!' };
    const first = await adminPost(staff, `/deliverables/${o.draftId}/publish`, body).set(
      'Idempotency-Key',
      key,
    );
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body).toMatchObject({
      status: 'delivered',
      delivery_message: 'Here are your subtitles. Thank you!',
    });
    const retry = await adminPost(staff, `/deliverables/${o.draftId}/publish`, body).set(
      'Idempotency-Key',
      key,
    );
    expect(retry.status).toBe(200);
    expect(retry.headers['idempotent-replayed']).toBe('true');
    expect(retry.body).toEqual(first.body);
    expect(await auditCount(o.draftId, 'deliverable.publish')).toBe(1);
    // Without the key a second publish is still refused.
    expectError(await publish(o.draftId), 409, 'INVALID_STATUS_TRANSITION');
    await notificationsSettled();
    const told = await prisma.notifications.findMany({
      where: { user_id: client.id, event_type: 'deliverable_ready', entity_id: o.draftId },
      select: { data: true },
    });
    expect(told).toHaveLength(1);
    expect(told[0].data).toMatchObject({ delivery_message: 'Here are your subtitles. Thank you!' });
    // The client's deliverable read (detail and list) carries the message (B7).
    const mine = await clientGet(client, `/deliverables/${o.draftId}`);
    expect(mine.status, JSON.stringify(mine.body)).toBe(200);
    expect(mine.body).toMatchObject({
      delivery_message: 'Here are your subtitles. Thank you!',
      delivered_at: expect.any(String),
    });
    const listed = await clientGet(client, `/service-requests/${o.requestId}/deliverables`);
    expect(
      (listed.body.results as { id: string; delivery_message: string | null }[]).find(
        (d) => d.id === o.draftId,
      )?.delivery_message,
    ).toBe('Here are your subtitles. Thank you!');
    expectError(await publish(o.draftId, { message: '' }), 400, 'VALIDATION_ERROR');
  });
});

describe('POST /admin/requests/{id}/deliverables/publish-all', () => {
  it('publishes every draft of the request in one go, with one notification', async () => {
    const o = await readyDraft();
    const vtt = await fromTrack(o.requestId, o.trackId, 'vtt');
    expectError(
      await adminPost(viewer, `/requests/${o.requestId}/deliverables/publish-all`),
      403,
      'PERMISSION_DENIED',
    );
    expectError(
      await adminPost(staff, `/requests/${o.requestId}/deliverables/publish-all`, { x: 1 }),
      400,
      'VALIDATION_ERROR',
    );
    const res = await adminPost(staff, `/requests/${o.requestId}/deliverables/publish-all`, {
      message: 'Both formats attached.',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.count).toBe(2);
    expect((res.body.results as { id: string; status: string }[]).map((r) => r.status)).toEqual([
      'delivered',
      'delivered',
    ]);
    expect(await statuses(o.requestId)).toEqual({ request: 'delivered', project: 'delivered' });
    await notificationsSettled();
    expect(
      await prisma.notifications.count({
        where: {
          user_id: client.id,
          event_type: 'deliverable_ready',
          entity_id: { in: [o.draftId, vtt.body.id as string] },
        },
      }),
    ).toBe(1);
    expectError(
      await adminPost(staff, `/requests/${o.requestId}/deliverables/publish-all`),
      409,
      'NO_DRAFTS',
    );
  });
});

describe('DELETE /admin/deliverables/{id}', () => {
  it('deletes a draft (its generated file marked deleted), never a delivered one', async () => {
    const o = await readyDraft();
    expectError(
      await api.delete(`/api/v1/admin/deliverables/${o.draftId}`).set(viewer.auth),
      403,
      'PERMISSION_DENIED',
    );
    const res = await api.delete(`/api/v1/admin/deliverables/${o.draftId}`).set(staff.auth);
    expect(res.status, JSON.stringify(res.body)).toBe(204);
    expect(await prisma.deliverables.findUnique({ where: { id: o.draftId } })).toBeNull();
    expect(
      (await prisma.files.findUniqueOrThrow({ where: { id: o.fileId } })).deleted_at,
    ).not.toBeNull();
    expect(await auditCount(o.draftId, 'deliverable.delete_draft')).toBe(1);
    expectError(
      await api.delete(`/api/v1/admin/deliverables/${o.draftId}`).set(staff.auth),
      404,
      'NOT_FOUND',
    );

    const again = await fromTrack(o.requestId, o.trackId);
    expect((await publish(again.body.id as string)).status).toBe(200);
    const refused = expectError(
      await api.delete(`/api/v1/admin/deliverables/${again.body.id}`).set(staff.auth),
      409,
      'DELIVERABLE_NOT_DRAFT',
    );
    expect(refused.details).toMatchObject({ status: 'delivered' });
    expectError(
      await api.delete('/api/v1/admin/deliverables/not-a-uuid').set(staff.auth),
      400,
      'VALIDATION_ERROR',
    );
  });
});

describe('GET /admin/deliverables/{id}/content', () => {
  it('previews subtitles and text for requests:view; other files get a signed link with files:download', async () => {
    const o = await readyDraft();
    const res = await adminGet(viewer, `/deliverables/${o.draftId}/content`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({
      type: 'subtitles',
      format: 'srt',
      status: 'draft',
      source: { type: 'subtitles', id: o.trackId },
    });
    expect((res.body.cues as { text: string }[]).map((c) => c.text)).toEqual([
      'Moni, muli bwanji?',
      'Ndili bwino.',
    ]);
    expectError(
      await api.get(`/api/v1/admin/deliverables/${o.draftId}/content`).set(client.auth),
      403,
      'PERMISSION_DENIED',
    );
    expectError(await adminGet(viewer, `/deliverables/${randomUUID()}/content`), 404, 'NOT_FOUND');

    const pdf = await uploadedDeliverable(o.projectId);
    const made = await adminPost(staff, `/requests/${o.requestId}/deliverables`, {
      source: 'upload',
      file_id: pdf.id,
    });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const withLink = await adminGet(staff, `/deliverables/${made.body.id}/content`);
    expect(withLink.status, JSON.stringify(withLink.body)).toBe(200);
    expect(withLink.body).toMatchObject({
      type: 'file',
      format: 'pdf',
      link: { url: expect.any(String), disposition: 'attachment' },
    });
    expect(await auditCount(pdf.id, 'file.download')).toBeGreaterThanOrEqual(1);
    const noLink = await adminGet(viewer, `/deliverables/${made.body.id}/content`);
    expect(noLink.body).toMatchObject({ type: 'file', link: null });
  });
});

describe('payment gate (setting delivery.require_payment)', () => {
  async function unpaidInvoice(projectId: string) {
    return prisma.invoices.create({
      data: {
        project_id: projectId,
        client_user_id: client.id,
        status: 'issued',
        currency: 'MWK',
        subtotal: '5000.00',
        total: '5000.00',
        issued_at: new Date(),
      },
      select: { id: true, reference: true },
    });
  }

  it('refuses while an issued invoice is unpaid, and publishes once it is paid', async () => {
    const o = await readyDraft();
    const invoice = await unpaidInvoice(o.projectId);
    // The request detail says the same before publishing (B7).
    const detail = await adminGet(staff, `/requests/${o.requestId}`);
    expect(detail.body.delivery_checks).toMatchObject({
      require_payment: true,
      payment_terms_days: 0,
      payment_checked: true,
      payment_required: true,
      unpaid_invoices: [{ id: invoice.id, balance_due: '5000.00' }],
    });
    const err = expectError(await publish(o.draftId), 409, 'PAYMENT_REQUIRED');
    expect(err.details).toMatchObject({
      invoices: [{ id: invoice.id, reference: invoice.reference, balance_due: '5000.00' }],
      setting: 'delivery.require_payment',
    });
    await prisma.invoices.update({
      where: { id: invoice.id },
      data: { status: 'paid', amount_paid: '5000.00', paid_at: new Date() },
    });
    expect((await publish(o.draftId)).status).toBe(200);
  });

  it('lets a super admin override with a reason (audited), not other staff', async () => {
    const o = await readyDraft();
    await unpaidInvoice(o.projectId);
    expectError(
      await publish(o.draftId, { payment_override: true }, superAdmin),
      400,
      'VALIDATION_ERROR',
    );
    expectError(
      await publish(o.draftId, { payment_override: true, reason: 'Paid in cash' }),
      403,
      'FORBIDDEN',
    );
    const res = await publish(
      o.draftId,
      { payment_override: true, reason: 'Paid in cash at the office' },
      superAdmin,
    );
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await auditCount(o.draftId, 'deliverable.publish_payment_override')).toBe(1);
  });

  it('does not apply to organisations with payment terms, or when the setting is off', async () => {
    const terms = await readyDraft();
    await unpaidInvoice(terms.projectId);
    const org = await prisma.organisations.create({
      data: { name: `Terms ${randomUUID().slice(0, 8)}`, payment_terms_days: 30 },
      select: { id: true },
    });
    await prisma.projects.update({
      where: { id: terms.projectId },
      data: { organisation_id: org.id },
    });
    const termsDetail = await adminGet(staff, `/requests/${terms.requestId}`);
    expect(termsDetail.body.organisation).toMatchObject({ payment_terms_days: 30 });
    expect(termsDetail.body.delivery_checks).toMatchObject({
      payment_terms_days: 30,
      payment_checked: false,
      payment_required: false,
    });
    expect((await publish(terms.draftId)).status).toBe(200);

    const off = await readyDraft();
    await unpaidInvoice(off.projectId);
    try {
      await setSetting('delivery.require_payment', false);
      const offDetail = await adminGet(staff, `/requests/${off.requestId}`);
      expect(offDetail.body.delivery_checks).toMatchObject({
        require_payment: false,
        payment_required: false,
      });
      expect((await publish(off.draftId)).status).toBe(200);
    } finally {
      await clearSetting('delivery.require_payment');
    }
  });
});

describe('export options of new drafts', () => {
  it('re-wraps subtitle lines (max_line_length) and leaves out transcript timestamps', async () => {
    const order = await timedOrder();
    // A cue longer than one 20-character line.
    await prisma.subtitle_cues.updateMany({
      where: { track_id: order.trackId, seq: 1 },
      data: { text: 'Moni, muli bwanji lero bambo?' },
    });
    const srt = await adminPost(staff, `/requests/${order.requestId}/deliverables`, {
      source: 'subtitles',
      track_id: order.trackId,
      format: 'srt',
      max_line_length: 20,
    });
    expect(srt.status, JSON.stringify(srt.body)).toBe(201);
    expect(await storedText(srt.body.file.id as string)).toContain(
      'Moni, muli bwanji\nlero bambo?',
    );
    expectError(
      await adminPost(staff, `/requests/${order.requestId}/deliverables`, {
        source: 'subtitles',
        track_id: order.trackId,
        format: 'srt',
        max_line_length: 5,
      }),
      400,
      'VALIDATION_ERROR',
    );

    const work = await workOrder(client.id, linguist.id);
    await setTaskStatus(work.taskId, 'in_progress');
    const t = await openTranscript(linguist, work.taskId);
    await workPut(linguist, `/transcripts/${t.transcript.id}/segments`, {
      base_version: t.transcript.base_version,
      segments: [seg(0, 4000, 'Moni nonse.')],
    });
    const txt = await adminPost(staff, `/requests/${work.requestId}/deliverables`, {
      source: 'transcript',
      transcript_id: t.transcript.id,
      format: 'txt',
      timestamps: false,
    });
    expect(txt.status, JSON.stringify(txt.body)).toBe(201);
    const text = await storedText(txt.body.file.id as string);
    expect(text).toContain('Moni nonse.');
    expect(text).not.toContain('[00:00:00]');
  });
});
