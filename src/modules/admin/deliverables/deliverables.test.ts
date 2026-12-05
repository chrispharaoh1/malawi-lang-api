import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adminGet, adminPost, staffWith } from '../../../../tests/helpers/admin.js';
import { expectError } from '../../../../tests/helpers/auth.js';
import { linguistWith } from '../../../../tests/helpers/linguists.js';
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
