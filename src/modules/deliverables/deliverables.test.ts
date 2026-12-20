import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedNotificationTemplates } from '../../../prisma/notification-templates.js';
import { makeDeliverable } from '../../../scripts/lib/make-deliverable.js';
import { expectError } from '../../../tests/helpers/auth.js';
import { setOrgRole } from '../../../tests/helpers/billing.js';
import { deliveredProject } from '../../../tests/helpers/deliverables.js';
import { createOrganisation } from '../../../tests/helpers/files.js';
import { newClient, pricedService, relogin, type Client } from '../../../tests/helpers/projects.js';
import {
  auditCount,
  createCustomRole,
  createUserWithRoles,
  type SignedInUser,
} from '../../../tests/helpers/staff.js';
import { app } from '../../app.js';
import { housekeeping } from '../../jobs/processors/housekeeping.js';
import { prisma } from '../../lib/prisma.js';
import { notificationsSettled } from '../../services/notification.service.js';
import { PREVIEW_MAX_BYTES } from './deliverables.service.js';
import { parseSubtitles } from './subtitle-parser.js';

const api = request(app);

/** A typed view of a JSON array in a response. */
const rows = <T>(value: unknown) => value as T[];

let owner: Client;
let billing: Client;
let member: Client;
let stranger: Client;
let staff: SignedInUser;
let serviceCode: string;

beforeAll(async () => {
  await seedNotificationTemplates(prisma);
  [owner, billing, member, stranger] = await Promise.all([
    newClient(),
    newClient(),
    newClient(),
    newClient(),
  ]);
  await createOrganisation([owner.id, billing.id, member.id]);
  await setOrgRole(billing.id, 'billing');
  await setOrgRole(member.id, 'member');
  await Promise.all([relogin(owner), relogin(billing), relogin(member)]);
  serviceCode = (await pricedService()).code;
  // projects:view_all: staff alerts about a project go to staff who reach it (Prompt B8).
  const role = await createCustomRole([
    { code: 'tasks:assign', scope: 'all' },
    { code: 'projects:view_all', scope: 'all' },
  ]);
  staff = await createUserWithRoles([role.id]);
});
afterAll(async () => {
  await notificationsSettled();
  await prisma.$disconnect();
});

const get = (client: Client, path: string) => api.get(`/api/v1${path}`).set(client.auth);
const post = (client: Client, path: string, body: object = {}) =>
  api.post(`/api/v1${path}`).set(client.auth).send(body);
const status = async (projectId: string, requestId: string) => ({
  project: (await prisma.projects.findUniqueOrThrow({ where: { id: projectId } })).status,
  request: (await prisma.service_requests.findUniqueOrThrow({ where: { id: requestId } })).status,
});
const staffAlerts = (eventType: string, entityId: string) =>
  prisma.notifications.count({
    where: { user_id: staff.id, event_type: eventType, entity_id: entityId },
  });
const revisionBody = (overrides: object = {}) => ({
  reason_type: 'error',
  summary: 'Speaker names are swapped at 00:01',
  comments: [{ anchor_type: 'timestamp', anchor_ms: 61000, comment: 'Wrong speaker here' }],
  ...overrides,
});

describe('seeing deliverables', () => {
  it('lists delivered versions, newest first, without storage keys', async () => {
    const { requestId, deliverable } = await deliveredProject(owner, serviceCode);
    const res = await get(member, `/service-requests/${requestId}/deliverables`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.count).toBe(1);
    expect(res.body.results[0]).toMatchObject({
      id: deliverable.id,
      version: 1,
      format: 'txt',
      status: 'delivered',
      is_latest: true,
      file: { name: deliverable.fileName },
    });
    expect(JSON.stringify(res.body)).not.toContain('storage_key');
    expect(JSON.stringify(res.body)).not.toContain('projects/');

    const one = await get(owner, `/deliverables/${deliverable.id}`);
    expect(one.status).toBe(200);
    expect(one.body.delivered_at).not.toBeNull();
    expect(one.body.approved_at).toBeNull();
    expect(one.body.file.size_bytes).toBeGreaterThan(0);
    // No change requests yet: embedded as an empty list.
    expect(one.body).toMatchObject({ revisions: [], revision_count: 0 });
  });

  it('hides draft and pending_review deliverables and their files from clients', async () => {
    const { projectId, requestId, deliverable } = await deliveredProject(owner, serviceCode);
    const made = await prisma.deliverables.findUniqueOrThrow({ where: { id: deliverable.id } });
    const hidden = [];
    for (const [i, hiddenStatus] of (['draft', 'pending_review'] as const).entries()) {
      const file = await prisma.files.create({
        data: {
          project_id: projectId,
          kind: 'deliverable',
          original_name: `draft-${i}.txt`,
          storage_key: `projects/${projectId}/draft-${i}.txt`,
          mime_type: 'text/plain',
          size_bytes: 10n,
          checksum_sha256: 'pending',
          upload_status: 'complete',
        },
      });
      hidden.push({
        file,
        deliverable: await prisma.deliverables.create({
          data: {
            service_request_id: requestId,
            file_id: file.id,
            version: made.version + 1 + i,
            format: 'txt',
            status: hiddenStatus,
          },
        }),
      });
    }
    const list = await get(owner, `/service-requests/${requestId}/deliverables`);
    expect(rows<{ id: string }>(list.body.results).map((d) => d.id)).toEqual([deliverable.id]);
    const files = await get(owner, `/projects/${projectId}/files?kind=deliverable`);
    expect(files.status).toBe(200);
    expect(rows<{ id: string }>(files.body.results).map((f) => f.id)).toEqual([deliverable.fileId]);
    for (const h of hidden) {
      expectError(await get(owner, `/deliverables/${h.deliverable.id}`), 404, 'NOT_FOUND');
      expectError(await get(owner, `/files/${h.file.id}`), 404, 'NOT_FOUND');
    }
    // The released file is still reachable through the files endpoint.
    expect((await get(owner, `/files/${deliverable.fileId}`)).status).toBe(200);
  });

  it('returns 404 to other users and 401 without a token', async () => {
    const { requestId, deliverable } = await deliveredProject(owner, serviceCode);
    expectError(await get(stranger, `/deliverables/${deliverable.id}`), 404, 'NOT_FOUND');
    expectError(
      await get(stranger, `/service-requests/${requestId}/deliverables`),
      404,
      'NOT_FOUND',
    );
    expectError(await post(stranger, `/deliverables/${deliverable.id}/approve`), 404, 'NOT_FOUND');
    expectError(await api.get(`/api/v1/deliverables/${deliverable.id}`), 401, 'UNAUTHORIZED');
    expectError(await get(owner, '/deliverables/not-a-uuid'), 400, 'VALIDATION_ERROR');
  });

  it('refuses staff accounts on client endpoints', async () => {
    const { deliverable } = await deliveredProject(owner, serviceCode);
    expectError(
      await api.get(`/api/v1/deliverables/${deliverable.id}`).set(staff.auth),
      403,
      'CLIENT_ONLY',
    );
  });
});

describe('preview and download', () => {
  it('shows a txt deliverable as text', async () => {
    const { deliverable } = await deliveredProject(owner, serviceCode, {
      content: 'Moni\nHello there',
    });
    const res = await get(owner, `/deliverables/${deliverable.id}/content`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ type: 'text', format: 'txt', text: 'Moni\nHello there' });
  });

  it('shows an srt deliverable as cues', async () => {
    const { deliverable } = await deliveredProject(owner, serviceCode, { format: 'srt' });
    const res = await get(member, `/deliverables/${deliverable.id}/content`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.type).toBe('subtitles');
    expect(res.body.cues).toHaveLength(3);
    expect(res.body.cues[1]).toEqual({
      index: 2,
      start_ms: 4500,
      end_ms: 7250,
      text: 'Welcome to the programme.',
    });
  });

  it('refuses to preview files over 1 MB', async () => {
    const { deliverable } = await deliveredProject(owner, serviceCode, {
      content: 'x'.repeat(PREVIEW_MAX_BYTES + 1),
    });
    expectError(
      await get(owner, `/deliverables/${deliverable.id}/content`),
      413,
      'CONTENT_TOO_LARGE_FOR_PREVIEW',
    );
  });

  it('points to the download for other formats', async () => {
    const { deliverable } = await deliveredProject(owner, serviceCode);
    await prisma.deliverables.update({ where: { id: deliverable.id }, data: { format: 'docx' } });
    const res = await get(owner, `/deliverables/${deliverable.id}/content`);
    expect(res.body).toMatchObject({
      type: 'file',
      format: 'docx',
      file_name: deliverable.fileName,
    });
    expect(res.body.hint).toContain('Download');
  });

  it('gives a signed URL and writes deliverable.download to the audit log', async () => {
    const { deliverable } = await deliveredProject(owner, serviceCode);
    const res = await get(member, `/deliverables/${deliverable.id}/download`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.url).toMatch(/^https?:\/\//);
    expect(res.body.file_name).toBe(deliverable.fileName);
    expect(await auditCount(deliverable.id, 'deliverable.download')).toBe(1);
  });
});

describe('approving', () => {
  it('approves, completes the request and (all done) the project', async () => {
    const { projectId, requestId, deliverable } = await deliveredProject(owner, serviceCode);
    expect(await status(projectId, requestId)).toEqual({
      project: 'delivered',
      request: 'delivered',
    });

    const res = await post(billing, `/deliverables/${deliverable.id}/approve`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.status).toBe('approved');
    expect(res.body.approved_at).not.toBeNull();
    expect(await status(projectId, requestId)).toEqual({
      project: 'completed',
      request: 'completed',
    });
    const project = await prisma.projects.findUniqueOrThrow({ where: { id: projectId } });
    expect(project.completed_at).not.toBeNull();
    const history = await prisma.status_history.findMany({
      where: { entity_id: { in: [projectId, requestId] }, to_status: 'completed' },
    });
    expect(history).toHaveLength(2);
    expect(await auditCount(deliverable.id, 'deliverable.approve')).toBe(1);
    await notificationsSettled();
    // Staff alerts point at the request (Prompt B6: links to /admin/requests/{id}).
    expect(await staffAlerts('deliverable_approved', requestId)).toBe(1);

    expectError(
      await post(owner, `/deliverables/${deliverable.id}/approve`),
      409,
      'DELIVERABLE_ALREADY_APPROVED',
    );
  });

  it('keeps the project open while another request is not finished', async () => {
    const { projectId, requestId, deliverable } = await deliveredProject(owner, serviceCode, {
      requests: 2,
    });
    // Only one of two requests is delivered: the project is not delivered yet.
    expect((await status(projectId, requestId)).project).toBe('queued');
    expect((await post(owner, `/deliverables/${deliverable.id}/approve`)).status).toBe(200);
    expect(await status(projectId, requestId)).toEqual({ project: 'queued', request: 'completed' });
  });

  it('lets org members see but not approve (403 PROJECT_OWNER_ONLY)', async () => {
    const { deliverable } = await deliveredProject(owner, serviceCode);
    expect((await get(member, `/deliverables/${deliverable.id}`)).status).toBe(200);
    expectError(
      await post(member, `/deliverables/${deliverable.id}/approve`),
      403,
      'PROJECT_OWNER_ONLY',
    );
    expectError(
      await post(member, `/deliverables/${deliverable.id}/revisions`, revisionBody()),
      403,
      'PROJECT_OWNER_ONLY',
    );
  });

  it('rejects a body on approve', async () => {
    const { deliverable } = await deliveredProject(owner, serviceCode);
    expectError(
      await post(owner, `/deliverables/${deliverable.id}/approve`, { force: true }),
      400,
      'VALIDATION_ERROR',
    );
  });

  it('auto-approves overdue deliverables in housekeeping', async () => {
    const { projectId, requestId, deliverable } = await deliveredProject(owner, serviceCode);
    await prisma.deliverables.update({
      where: { id: deliverable.id },
      data: { auto_complete_at: new Date(Date.now() - 60_000) },
    });
    const counts = await housekeeping();
    expect(counts.deliverables_auto_approved).toBeGreaterThanOrEqual(1);
    const row = await prisma.deliverables.findUniqueOrThrow({ where: { id: deliverable.id } });
    expect(row.status).toBe('approved');
    expect(row.notes).toContain('Approved automatically');
    expect(await status(projectId, requestId)).toEqual({
      project: 'completed',
      request: 'completed',
    });
    const history = await prisma.status_history.findFirstOrThrow({
      where: { entity_id: requestId, to_status: 'completed' },
    });
    expect(history.changed_by).toBeNull();
    expect(await auditCount(deliverable.id, 'deliverable.auto_approve')).toBe(1);
    await notificationsSettled();
    // Staff alerts point at the request (Prompt B6: links to /admin/requests/{id}).
    expect(await staffAlerts('deliverable_approved', requestId)).toBe(1);
  });
});

describe('revisions', () => {
  it('opens a revision, reopens the work and returns the linguist task', async () => {
    const { projectId, requestId, deliverable } = await deliveredProject(owner, serviceCode);
    const linguist = await createUserWithRoles([], 'linguist');
    const task = await prisma.tasks.create({
      data: {
        service_request_id: requestId,
        task_type: 'transcribe',
        status: 'approved',
        assignee_id: linguist.id,
        instructions: 'Clean verbatim.',
      },
    });

    const res = await post(
      owner,
      `/deliverables/${deliverable.id}/revisions`,
      revisionBody({
        reason_type: 'change',
        comments: [
          { anchor_type: 'timestamp', anchor_ms: 61000, comment: 'Wrong speaker here' },
          { anchor_type: 'general', comment: 'Please use Malawian spelling' },
        ],
      }),
    );
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toMatchObject({
      status: 'open',
      reason_type: 'change',
      is_billable: true,
      comment_count: 2,
      deliverable: { id: deliverable.id },
    });
    expect(rows<{ anchor_type: string }>(res.body.comments).map((c) => c.anchor_type)).toEqual([
      'timestamp',
      'general',
    ]);
    expect(await status(projectId, requestId)).toEqual({
      project: 'in_progress',
      request: 'revision_requested',
    });
    const returned = await prisma.tasks.findUniqueOrThrow({ where: { id: task.id } });
    expect(returned.status).toBe('returned');
    expect(returned.assignee_id).toBe(linguist.id);
    expect(returned.instructions).toMatch(
      /^Clean verbatim\.\n\nRevision requested .*Speaker names/s,
    );
    await notificationsSettled();
    expect(await staffAlerts('revision_requested', requestId)).toBe(1);

    // Not again while the request is in revision.
    expectError(
      await post(owner, `/deliverables/${deliverable.id}/revisions`, revisionBody()),
      409,
      'REQUEST_NOT_DELIVERED',
    );
    expectError(
      await post(owner, `/deliverables/${deliverable.id}/approve`),
      409,
      'REQUEST_NOT_DELIVERED',
    );

    // A new version: v1 superseded, request and project delivered again.
    const v2 = await makeDeliverable(prisma, requestId);
    expect(v2.version).toBe(2);
    expect(await status(projectId, requestId)).toEqual({
      project: 'delivered',
      request: 'delivered',
    });
    const list = await get(owner, `/service-requests/${requestId}/deliverables`);
    expect(
      rows<{ version: number; status: string; is_latest: boolean }>(list.body.results).map((d) => [
        d.version,
        d.status,
        d.is_latest,
      ]),
    ).toEqual([
      [2, 'delivered', true],
      [1, 'superseded', false],
    ]);
    expectError(
      await post(owner, `/deliverables/${deliverable.id}/approve`),
      409,
      'DELIVERABLE_NOT_CURRENT',
    );
    const revisions = await get(owner, `/deliverables/${deliverable.id}/revisions`);
    expect(revisions.body.count).toBe(1);
    // The same change request is embedded in the deliverable itself.
    const detail = await get(owner, `/deliverables/${deliverable.id}`);
    expect(detail.body.revision_count).toBe(1);
    expect(detail.body.revisions[0].id).toBe(revisions.body.results[0].id);
    expect((await post(owner, `/deliverables/${v2.id}/approve`)).status).toBe(200);
  });

  it('marks error revisions not billable and works without tasks', async () => {
    const { deliverable } = await deliveredProject(owner, serviceCode);
    const res = await post(billing, `/deliverables/${deliverable.id}/revisions`, revisionBody());
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.is_billable).toBe(false);
  });

  it('allows at most 3 open revision requests per deliverable', async () => {
    const { deliverable } = await deliveredProject(owner, serviceCode);
    await prisma.revision_requests.createMany({
      data: (['open', 'in_progress', 'open'] as const).map((s) => ({
        deliverable_id: deliverable.id,
        requested_by: owner.id,
        status: s,
        summary: 'Earlier',
      })),
    });
    expectError(
      await post(owner, `/deliverables/${deliverable.id}/revisions`, revisionBody()),
      409,
      'REVISION_LIMIT_REACHED',
    );
  });

  it('validates comment anchors', async () => {
    const { deliverable } = await deliveredProject(owner, serviceCode);
    const bad = [
      { anchor_type: 'timestamp', comment: 'x' },
      { anchor_type: 'cue', comment: 'x' },
      { anchor_type: 'segment', anchor_ref: 'not-a-uuid', comment: 'x' },
      { anchor_type: 'page', anchor_ms: 0, comment: 'x' },
      { anchor_type: 'general', anchor_ms: 5, comment: 'x' },
      { anchor_type: 'timestamp', anchor_ms: 5, comment: '   ' },
      { anchor_type: 'bookmark', anchor_ms: 5, comment: 'x' },
    ];
    for (const comment of bad) {
      expectError(
        await post(
          owner,
          `/deliverables/${deliverable.id}/revisions`,
          revisionBody({ comments: [comment] }),
        ),
        400,
        'VALIDATION_ERROR',
      );
    }
    expectError(
      await post(owner, `/deliverables/${deliverable.id}/revisions`, { reason_type: 'error' }),
      400,
      'VALIDATION_ERROR',
    );
    const ok = await post(
      owner,
      `/deliverables/${deliverable.id}/revisions`,
      revisionBody({
        comments: [
          { anchor_type: 'cue', anchor_ms: 4500, comment: 'Cue 2 is late' },
          { anchor_type: 'line', anchor_ref: crypto.randomUUID(), comment: 'Typo' },
          { anchor_type: 'page', anchor_ms: 2, comment: 'Page 2' },
        ],
      }),
    );
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body.comments[0]).toMatchObject({
      anchor_type: 'cue',
      anchor_ms: 4500,
      anchor_ref: null,
    });
  });

  it('adds, edits and resolves comments while the revision is open', async () => {
    const { deliverable } = await deliveredProject(owner, serviceCode);
    const revision = await post(owner, `/deliverables/${deliverable.id}/revisions`, revisionBody());
    const revisionId = revision.body.id as string;

    const added = await post(billing, `/revisions/${revisionId}/comments`, {
      anchor_type: 'timestamp',
      anchor_ms: 2000,
      comment: 'Also here',
    });
    expect(added.status, JSON.stringify(added.body)).toBe(201);
    expect(added.body.author.id).toBe(billing.id);
    expectError(
      await post(member, `/revisions/${revisionId}/comments`, { comment: 'Me too' }),
      403,
      'PROJECT_OWNER_ONLY',
    );
    expectError(
      await post(stranger, `/revisions/${revisionId}/comments`, { comment: 'Hi' }),
      404,
      'NOT_FOUND',
    );

    const commentId = added.body.id as string;
    const patch = (client: Client, body: object) =>
      api.patch(`/api/v1/revisions/comments/${commentId}`).set(client.auth).send(body);
    expect((await patch(billing, { comment: 'Also here, at 0:02' })).body.comment).toBe(
      'Also here, at 0:02',
    );
    expectError(await patch(owner, { comment: 'Changed by owner' }), 403, 'COMMENT_AUTHOR_ONLY');
    const resolved = await patch(owner, { is_resolved: true });
    expect(resolved.status).toBe(200);
    expect(resolved.body.is_resolved).toBe(true);
    expectError(await patch(owner, {}), 400, 'VALIDATION_ERROR');
    expectError(await patch(stranger, { is_resolved: false }), 404, 'NOT_FOUND');

    const detail = await get(member, `/revisions/${revisionId}`);
    expect(detail.status).toBe(200);
    expect(detail.body.comments).toHaveLength(2);

    await prisma.revision_requests.update({
      where: { id: revisionId },
      data: { status: 'resolved' },
    });
    expectError(
      await post(owner, `/revisions/${revisionId}/comments`, { comment: 'Late' }),
      409,
      'REVISION_CLOSED',
    );
    expectError(await patch(owner, { is_resolved: false }), 409, 'REVISION_CLOSED');
  });
});

describe('subtitle parser', () => {
  it('reads WebVTT with header, notes, settings and short times', () => {
    const cues = parseSubtitles(
      'WEBVTT\n\nNOTE a note\n\n00:01.000 --> 00:02.500 align:start\nOne\nline two\n\nid-2\n01:00:00.000 --> 01:00:01.000\nTwo\n',
    );
    expect(cues).toEqual([
      { index: 1, start_ms: 1000, end_ms: 2500, text: 'One\nline two' },
      { index: 2, start_ms: 3_600_000, end_ms: 3_601_000, text: 'Two' },
    ]);
  });

  it('ignores blocks without timing', () => {
    expect(parseSubtitles('just text\n\nmore')).toEqual([]);
  });
});
