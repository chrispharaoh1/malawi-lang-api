import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adminGet, adminPost, staffWith } from '../../../../tests/helpers/admin.js';
import { expectError } from '../../../../tests/helpers/auth.js';
import { linguistWith } from '../../../../tests/helpers/linguists.js';
import { newClient, verifyEmail, type Client } from '../../../../tests/helpers/projects.js';
import { auditCount, type SignedInUser } from '../../../../tests/helpers/staff.js';
import {
  cue,
  openSubtitles,
  setTaskStatus,
  subtitleOrder,
  workPost,
  workPut,
} from '../../../../tests/helpers/work.js';
import { app } from '../../../app.js';
import { prisma } from '../../../lib/prisma.js';
import { notificationsSettled } from '../../../services/notification.service.js';

const api = request(app);
const clientPost = (c: Client, path: string, body: object = {}) =>
  api.post(`/api/v1${path}`).set(c.auth).send(body);

let client: Client;
let linguist: SignedInUser;
let staff: SignedInUser;
let viewer: SignedInUser;
let assigner: SignedInUser;
let outsider: SignedInUser;

beforeAll(async () => {
  [client, linguist, staff, viewer, assigner, outsider] = await Promise.all([
    newClient(),
    linguistWith([{ service: 'subtitling', language: 'ny' }]),
    staffWith(['requests:view', 'requests:edit', 'requests:change_status', 'tasks:edit']),
    staffWith(['requests:view']),
    staffWith(['tasks:assign']),
    staffWith(['tasks:view']),
  ]);
  await verifyEmail(client.id);
});
afterAll(async () => {
  await notificationsSettled();
  await prisma.$disconnect();
});

/**
 * A subtitling order delivered to the client (v1, srt) and a revision request from the client
 * with one comment: the timing task is returned, qa_review and deliver are queued again.
 */
async function revisedOrder() {
  const order = await subtitleOrder(client.id, linguist.id);
  await setTaskStatus(order.transcribeId, 'approved');
  expect((await workPost(linguist, `/tasks/${order.timingId}/start`)).status).toBe(200);
  const s = await openSubtitles(linguist, order.timingId);
  const saved = await workPut(linguist, `/subtitle-tracks/${s.track.id}/cues`, {
    base_version: s.track.base_version,
    cues: [cue(1000, 3000, 'Moni, muli bwanji?'), cue(3500, 6000, 'Ndili bwino.')],
  });
  expect(saved.status, JSON.stringify(saved.body)).toBe(200);
  expect((await workPost(linguist, `/tasks/${order.timingId}/submit`)).status).toBe(200);
  expect(
    (await adminPost(staff, `/tasks/${order.timingId}/status`, { to: 'approved' })).status,
  ).toBe(200);
  expect((await adminPost(staff, `/tasks/${order.qaId}/status`, { to: 'approved' })).status).toBe(
    200,
  );
  const draft = await adminPost(staff, `/requests/${order.requestId}/deliverables`, {
    source: 'subtitles',
    track_id: s.track.id,
    format: 'srt',
  });
  expect(draft.status, JSON.stringify(draft.body)).toBe(201);
  const published = await adminPost(staff, `/deliverables/${draft.body.id}/publish`);
  expect(published.status, JSON.stringify(published.body)).toBe(200);
  const revision = await clientPost(client, `/deliverables/${draft.body.id}/revisions`, {
    reason_type: 'error',
    summary: 'The second line starts too early',
    comments: [{ anchor_type: 'timestamp', anchor_ms: 3500, comment: 'Move this to 4 s' }],
  });
  expect(revision.status, JSON.stringify(revision.body)).toBe(201);
  return {
    ...order,
    trackId: s.track.id,
    deliverableId: draft.body.id as string,
    revisionId: revision.body.id as string,
  };
}

async function statuses(requestId: string) {
  const r = await prisma.service_requests.findUniqueOrThrow({
    where: { id: requestId },
    select: { status: true, projects: { select: { status: true } } },
  });
  return { request: r.status, project: r.projects.status };
}

describe('GET /admin/requests/{id}/revisions and GET /admin/revisions/{id}', () => {
  it('shows the client message, comments, round, reopened tasks and limits', async () => {
    const o = await revisedOrder();
    const list = await adminGet(viewer, `/requests/${o.requestId}/revisions`);
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    expect(list.body.results).toHaveLength(1);
    expect(list.body.results[0]).toMatchObject({
      id: o.revisionId,
      round: 1,
      status: 'open',
      reason_type: 'error',
      summary: 'The second line starts too early',
      is_billable: false,
      requested_by: { id: client.id },
      comment_count: 1,
      decision: null,
      deliverable: { id: o.deliverableId, version: 1, format: 'srt', status: 'delivered' },
      service_request: { id: o.requestId, status: 'revision_requested' },
      limits: {
        open_revision_limit: 3,
        open_revisions: 1,
        open_revisions_left: 2,
        free_window_days: 7,
        within_free_window: true,
        decline_window_hours: 72,
        can_decline: true,
      },
    });
    expect(list.body.results[0].comments).toBeUndefined();
    const reopened = list.body.results[0].tasks_reopened as { id: string; status: string }[];
    expect(reopened.map((t) => `${t.id}:${t.status}`).sort()).toEqual(
      [`${o.timingId}:returned`, `${o.qaId}:queued`, `${o.deliverId}:queued`].sort(),
    );

    const one = await adminGet(viewer, `/revisions/${o.revisionId}`);
    expect(one.status, JSON.stringify(one.body)).toBe(200);
    expect(one.body.comments).toEqual([
      expect.objectContaining({
        anchor_type: 'timestamp',
        anchor_ms: 3500,
        comment: 'Move this to 4 s',
        author: expect.objectContaining({ id: client.id }),
      }),
    ]);
  });

  it('403 without requests:view or for clients, 404 when unknown, 400 for a bad id', async () => {
    const o = await revisedOrder();
    expectError(await adminGet(outsider, `/revisions/${o.revisionId}`), 403, 'PERMISSION_DENIED');
    expectError(
      await adminGet(outsider, `/requests/${o.requestId}/revisions`),
      403,
      'PERMISSION_DENIED',
    );
    expectError(
      await api.get(`/api/v1/admin/revisions/${o.revisionId}`).set(client.auth),
      403,
      'PERMISSION_DENIED',
    );
    expectError(await adminGet(viewer, `/revisions/${randomUUID()}`), 404, 'NOT_FOUND');
    expectError(await adminGet(viewer, `/requests/${randomUUID()}/revisions`), 404, 'NOT_FOUND');
    expectError(await adminGet(viewer, '/revisions/not-a-uuid'), 400, 'VALIDATION_ERROR');
  });

  it('tells staff with a link to the request (entity service_request)', async () => {
    const o = await revisedOrder();
    await notificationsSettled();
    const row = await prisma.notifications.findFirstOrThrow({
      where: { user_id: assigner.id, event_type: 'revision_requested', entity_id: o.requestId },
      select: { entity_type: true, data: true },
    });
    expect(row.entity_type).toBe('service_request');
    expect(row.data).toMatchObject({
      request_id: o.requestId,
      revision_id: o.revisionId,
      request_link: expect.stringContaining(`/admin/requests/${o.requestId}`),
    });
  });
});

describe('POST /admin/revisions/{id}/decision', () => {
  it('accept: confirms the reopened work, sets billable, audited; only once', async () => {
    const o = await revisedOrder();
    const res = await adminPost(staff, `/revisions/${o.revisionId}/decision`, {
      decision: 'accept',
      billable: true,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({
      status: 'in_progress',
      is_billable: true,
      decision: { decision: 'accept', reason: null, decided_by: { id: staff.id } },
    });
    expect(await auditCount(o.revisionId, 'revision.accept')).toBe(1);
    // The reopened work is unchanged.
    expect((await prisma.tasks.findUniqueOrThrow({ where: { id: o.timingId } })).status).toBe(
      'returned',
    );
    expect(await statuses(o.requestId)).toEqual({
      request: 'revision_requested',
      project: 'in_progress',
    });
    expectError(
      await adminPost(staff, `/revisions/${o.revisionId}/decision`, { decision: 'accept' }),
      409,
      'REVISION_ALREADY_DECIDED',
    );
  });

  it('decline: reason required; tasks approved again, request delivered, client told', async () => {
    const o = await revisedOrder();
    expectError(
      await adminPost(staff, `/revisions/${o.revisionId}/decision`, { decision: 'decline' }),
      400,
      'VALIDATION_ERROR',
    );
    const before = Date.now();
    const res = await adminPost(staff, `/revisions/${o.revisionId}/decision`, {
      decision: 'decline',
      reason: 'The timing follows the speech; the line is correct.',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({
      status: 'rejected',
      resolved_by: { id: staff.id },
      decision: {
        decision: 'decline',
        reason: 'The timing follows the speech; the line is correct.',
      },
      service_request: { status: 'delivered' },
      limits: {
        open_revisions: 0,
        can_decline: false,
        decline_blocked_reason: 'REVISION_ALREADY_DECIDED',
      },
    });
    expect(await statuses(o.requestId)).toEqual({ request: 'delivered', project: 'delivered' });
    const tasks = await prisma.tasks.findMany({
      where: { id: { in: [o.timingId, o.qaId, o.deliverId] } },
      select: { status: true },
    });
    expect(tasks.map((t) => t.status)).toEqual(['approved', 'approved', 'approved']);
    const deliverable = await prisma.deliverables.findUniqueOrThrow({
      where: { id: o.deliverableId },
    });
    expect(deliverable.status).toBe('delivered');
    expect(deliverable.auto_complete_at!.getTime()).toBeGreaterThanOrEqual(
      before + 14 * 86_400_000 - 1000,
    );
    expect(await auditCount(o.revisionId, 'revision.decline')).toBe(1);
    await notificationsSettled();
    const told = await prisma.notifications.findFirst({
      where: { user_id: client.id, event_type: 'revision_declined', entity_id: o.deliverableId },
      select: { data: true },
    });
    expect(told?.data).toMatchObject({
      reason: 'The timing follows the speech; the line is correct.',
    });
    // The client can answer the delivered version again.
    const approved = await clientPost(client, `/deliverables/${o.deliverableId}/approve`);
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
  });

  it('decline is refused once the linguist started the rework, or after the window', async () => {
    const o = await revisedOrder();
    expect((await workPost(linguist, `/tasks/${o.timingId}/start`)).status).toBe(200);
    const err = expectError(
      await adminPost(staff, `/revisions/${o.revisionId}/decision`, {
        decision: 'decline',
        reason: 'Not needed',
      }),
      409,
      'REVISION_WORK_STARTED',
    );
    expect(err.details).toMatchObject({
      reason: 'REVISION_WORK_STARTED',
      tasks: [expect.objectContaining({ id: o.timingId, status: 'in_progress' })],
    });
    const started = await adminGet(staff, `/revisions/${o.revisionId}`);
    expect(started.body.limits).toMatchObject({
      can_decline: false,
      decline_blocked_reason: 'REVISION_WORK_STARTED',
    });

    const late = await revisedOrder();
    await prisma.revision_requests.update({
      where: { id: late.revisionId },
      data: { created_at: new Date(Date.now() - 73 * 3_600_000) },
    });
    const lateErr = expectError(
      await adminPost(staff, `/revisions/${late.revisionId}/decision`, {
        decision: 'decline',
        reason: 'Too late',
      }),
      409,
      'DECLINE_WINDOW_PASSED',
    );
    expect(lateErr.details).toMatchObject({ reason: 'DECLINE_WINDOW_PASSED' });
    const lateRead = await adminGet(staff, `/revisions/${late.revisionId}`);
    expect(lateRead.body.limits).toMatchObject({
      can_decline: false,
      decline_blocked_reason: 'DECLINE_WINDOW_PASSED',
    });
  });

  it('honours an Idempotency-Key: a retry gets the first answer, not REVISION_ALREADY_DECIDED', async () => {
    const o = await revisedOrder();
    const key = `decide-${randomUUID()}`;
    const send = (body: object) =>
      adminPost(staff, `/revisions/${o.revisionId}/decision`, body).set('Idempotency-Key', key);
    const first = await send({ decision: 'accept' });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    const retry = await send({ decision: 'accept' });
    expect(retry.status).toBe(200);
    expect(retry.headers['idempotent-replayed']).toBe('true');
    expect(retry.body).toEqual(first.body);
    expect(await auditCount(o.revisionId, 'revision.accept')).toBe(1);
    expectError(await send({ decision: 'decline', reason: 'x' }), 422, 'IDEMPOTENCY_KEY_REUSED');
    expectError(
      await adminPost(staff, `/revisions/${o.revisionId}/decision`, { decision: 'accept' }).set(
        'Idempotency-Key',
        'short',
      ),
      400,
      'IDEMPOTENCY_KEY_INVALID',
    );
  });

  it('403 without requests:edit, 400 for an unknown decision, 404 for an unknown revision', async () => {
    const o = await revisedOrder();
    expectError(
      await adminPost(viewer, `/revisions/${o.revisionId}/decision`, { decision: 'accept' }),
      403,
      'PERMISSION_DENIED',
    );
    expectError(
      await adminPost(staff, `/revisions/${o.revisionId}/decision`, { decision: 'maybe' }),
      400,
      'VALIDATION_ERROR',
    );
    expectError(
      await adminPost(staff, `/revisions/${o.revisionId}/decision`, {
        decision: 'accept',
        extra: 1,
      }),
      400,
      'VALIDATION_ERROR',
    );
    expectError(
      await adminPost(staff, `/revisions/${randomUUID()}/decision`, { decision: 'accept' }),
      404,
      'NOT_FOUND',
    );
  });

  it('publishing a new version resolves the open revision', async () => {
    const o = await revisedOrder();
    await adminPost(staff, `/revisions/${o.revisionId}/decision`, { decision: 'accept' });
    const reopened = await openSubtitles(linguist, o.timingId);
    expect((await workPost(linguist, `/tasks/${o.timingId}/start`)).status).toBe(200);
    expect((await workPost(linguist, `/tasks/${o.timingId}/submit`)).status).toBe(200);
    await adminPost(staff, `/tasks/${o.timingId}/status`, { to: 'approved' });
    await adminPost(staff, `/tasks/${o.qaId}/status`, { to: 'approved' });
    const v2 = await adminPost(staff, `/requests/${o.requestId}/deliverables`, {
      source: 'subtitles',
      track_id: reopened.track.id,
      format: 'srt',
    });
    expect(v2.body.version).toBe(2);
    expect((await adminPost(staff, `/deliverables/${v2.body.id}/publish`)).status).toBe(200);
    const revision = await prisma.revision_requests.findUniqueOrThrow({
      where: { id: o.revisionId },
    });
    expect(revision).toMatchObject({ status: 'resolved', resolved_by: staff.id });
  });
});

describe('request detail (GET /admin/requests/{id})', () => {
  it('lists the transcript and subtitle tracks and who approved the delivery', async () => {
    const o = await revisedOrder();
    await adminPost(staff, `/revisions/${o.revisionId}/decision`, {
      decision: 'decline',
      reason: 'Correct as delivered',
    });
    const before = await adminGet(viewer, `/requests/${o.requestId}`);
    expect(before.status, JSON.stringify(before.body)).toBe(200);
    expect(before.body.approval).toBeNull();
    expect(before.body.subtitle_tracks).toEqual([
      expect.objectContaining({ id: o.trackId, version: 1, status: 'final', cue_count: 2 }),
    ]);
    expect(Array.isArray(before.body.transcripts)).toBe(true);

    expect((await clientPost(client, `/deliverables/${o.deliverableId}/approve`)).status).toBe(200);
    const after = await adminGet(viewer, `/requests/${o.requestId}`);
    expect(after.body.approval).toMatchObject({
      automatic: false,
      approved_by: { id: client.id },
    });
    await notificationsSettled();
    const staffNote = await prisma.notifications.findFirstOrThrow({
      where: { user_id: assigner.id, event_type: 'deliverable_approved', entity_id: o.requestId },
      select: { entity_type: true, data: true },
    });
    expect(staffNote.entity_type).toBe('service_request');
    expect(staffNote.data).toMatchObject({
      request_link: expect.stringContaining(`/admin/requests/${o.requestId}`),
    });
  });
});
