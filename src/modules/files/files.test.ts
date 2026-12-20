import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PASSWORD, bearer, expectError, registerClient } from '../../../tests/helpers/auth.js';
import {
  assignLinguistTask,
  createOrganisation,
  createProject,
  createStoredFile,
  fetchObject,
} from '../../../tests/helpers/files.js';
import { createUserWithRoles, type SignedInUser } from '../../../tests/helpers/staff.js';
import { app } from '../../app.js';
import { prisma } from '../../lib/prisma.js';

const api = request(app);
type Who = { auth: { Authorization: string }; id: string };

let owner: Who;
let orgMate: Who;
let stranger: Who;
let staff: SignedInUser;
let linguist: SignedInUser;
let otherLinguist: SignedInUser;
let draftProject: string;
let submittedProject: string;
let fileId: string;

async function client(): Promise<Who> {
  const c = await registerClient();
  return { auth: bearer(c.access_token), id: c.user.id };
}

beforeAll(async () => {
  owner = await client();
  orgMate = await client();
  stranger = await client();
  const org = await createOrganisation([owner.id, orgMate.id]);
  draftProject = (await createProject(owner.id, { organisationId: org.id })).id;
  submittedProject = (
    await createProject(owner.id, { organisationId: org.id, status: 'submitted' })
  ).id;
  fileId = (
    await createStoredFile({ projectId: draftProject, uploadedBy: owner.id, scanStatus: 'clean' })
  ).id;

  // Sign in again so the organisation membership is part of the session's user.
  const relogin = async (who: Who) => {
    const user = await prisma.users.findUniqueOrThrow({
      where: { id: who.id },
      select: { email: true },
    });
    const res = await api
      .post('/api/v1/auth/login')
      .send({ email: user.email, password: PASSWORD });
    who.auth = bearer(res.body.access_token as string);
  };
  await relogin(owner);
  await relogin(orgMate);

  // Staff who see every project (Prompt B8: officers see only projects assigned to them,
  // tested in admin/project-officers).
  staff = await createUserWithRoles(['admin']);
  linguist = await createUserWithRoles(['linguist'], 'linguist');
  otherLinguist = await createUserWithRoles(['linguist'], 'linguist');
  await assignLinguistTask(draftProject, fileId, linguist.id);
});
afterAll(async () => {
  await prisma.$disconnect();
});

describe('GET /projects/{projectId}/files', () => {
  it('owner and organisation members see the list; others get 404', async () => {
    for (const who of [owner, orgMate]) {
      const res = await api.get(`/api/v1/projects/${draftProject}/files?kind=source`).set(who.auth);
      expect(res.status).toBe(200);
      expect((res.body.results as { id: string }[]).map((f) => f.id)).toEqual([fileId]);
    }
    expectError(
      await api.get(`/api/v1/projects/${draftProject}/files`).set(stranger.auth),
      404,
      'NOT_FOUND',
    );
    expectError(
      await api.get(`/api/v1/projects/${draftProject}/files?kind=bogus`).set(owner.auth),
      400,
      'VALIDATION_ERROR',
    );
    expectError(await api.get(`/api/v1/projects/${draftProject}/files`), 401, 'UNAUTHORIZED');
  });
});

describe('GET /files/{fileId}', () => {
  it('shows details without storage internals', async () => {
    const res = await api.get(`/api/v1/files/${fileId}`).set(owner.auth);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      id: fileId,
      name: 'interview.mp3',
      upload_status: 'complete',
      scan_status: 'clean',
      scanned_at: null,
      scan_error: null,
      scan_skipped: false,
    });
    expect(res.body).toHaveProperty('duration_seconds');
    expect(res.body).toHaveProperty('size_bytes');
    expect(JSON.stringify(res.body)).not.toMatch(/storage_key|projects\/|quality_flags|checksum/);
  });

  it('access: owner, org member, assigned linguist and staff yes; others 404', async () => {
    for (const who of [owner, orgMate, linguist, staff]) {
      expect((await api.get(`/api/v1/files/${fileId}`).set(who.auth)).status).toBe(200);
    }
    for (const who of [stranger, otherLinguist]) {
      expectError(await api.get(`/api/v1/files/${fileId}`).set(who.auth), 404, 'NOT_FOUND');
    }
  });
});

describe('PATCH and DELETE /files/{fileId}', () => {
  it('renames for the uploader only and keeps the extension', async () => {
    const file = await createStoredFile({ projectId: draftProject, uploadedBy: owner.id });
    const res = await api
      .patch(`/api/v1/files/${file.id}`)
      .set(owner.auth)
      .send({ original_name: 'Chief interview.mp3' });
    expect(res.status).toBe(200);
    expect(res.body.name).toBe('Chief interview.mp3');
    expect((await prisma.files.findUniqueOrThrow({ where: { id: file.id } })).storage_key).toBe(
      file.storage_key,
    );

    expectError(
      await api
        .patch(`/api/v1/files/${file.id}`)
        .set(owner.auth)
        .send({ original_name: 'Chief interview.exe' }),
      400,
      'VALIDATION_ERROR',
    );
    expectError(
      await api
        .patch(`/api/v1/files/${file.id}`)
        .set(orgMate.auth)
        .send({ original_name: 'x.mp3' }),
      404,
      'NOT_FOUND',
    );
  });

  it('soft-deletes only in a draft project; deleted files stay visible to staff only', async () => {
    const locked = await createStoredFile({ projectId: submittedProject, uploadedBy: owner.id });
    expectError(await api.delete(`/api/v1/files/${locked.id}`).set(owner.auth), 409, 'FILE_LOCKED');

    const file = await createStoredFile({ projectId: draftProject, uploadedBy: owner.id });
    expectError(await api.delete(`/api/v1/files/${file.id}`).set(orgMate.auth), 404, 'NOT_FOUND');
    expect((await api.delete(`/api/v1/files/${file.id}`).set(owner.auth)).status).toBe(204);
    const row = await prisma.files.findUniqueOrThrow({ where: { id: file.id } });
    expect(row.deleted_at).not.toBeNull();

    expectError(await api.get(`/api/v1/files/${file.id}`).set(owner.auth), 404, 'NOT_FOUND');
    expect((await api.get(`/api/v1/files/${file.id}`).set(staff.auth)).status).toBe(200);
    const list = await api.get(`/api/v1/projects/${draftProject}/files`).set(owner.auth);
    expect((list.body.results as { id: string }[]).some((f) => f.id === file.id)).toBe(false);
  });
});

describe('download and stream', () => {
  it('returns a short-lived signed URL, writes one audit row, and the URL serves the file', async () => {
    const before = await prisma.audit_logs.count({
      where: { entity_id: fileId, action: 'file.download' },
    });
    const res = await api.get(`/api/v1/files/${fileId}/download`).set(orgMate.auth);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ expires_in: 300, file_name: 'interview.mp3' });
    const after = await prisma.audit_logs.findMany({
      where: { entity_id: fileId, action: 'file.download' },
      orderBy: { id: 'desc' },
    });
    expect(after.length).toBe(before + 1);
    expect(after[0]).toMatchObject({
      actor_id: orgMate.id,
      entity_type: 'file',
      after_data: expect.objectContaining({ mode: 'download' }),
    });

    const object = await fetchObject(res.body.url as string);
    expect(object.status).toBe(200);
    expect(object.headers['content-disposition']).toContain('attachment');
    expect(object.text).toBe('stored test audio');

    const ranged = await fetchObject(res.body.url as string, 'bytes=0-5');
    expect(ranged.status).toBe(206);
    expect(ranged.headers['content-range']).toBe('bytes 0-5/17');
    expect(ranged.text).toBe('stored');

    const stream = await api.get(`/api/v1/files/${fileId}/stream`).set(linguist.auth);
    expect(stream.status).toBe(200);
    const inline = await fetchObject(stream.body.url as string);
    expect(inline.headers['content-disposition']).toContain('inline');
  });

  it('blocks infected and unfinished files; hidden files are 404', async () => {
    const infected = await createStoredFile({
      projectId: draftProject,
      uploadedBy: owner.id,
      scanStatus: 'infected',
    });
    expectError(
      await api.get(`/api/v1/files/${infected.id}/download`).set(owner.auth),
      409,
      'FILE_INFECTED',
    );
    expectError(
      await api.get(`/api/v1/files/${infected.id}/stream`).set(staff.auth),
      409,
      'FILE_INFECTED',
    );
    const unfinished = await createStoredFile({
      projectId: draftProject,
      uploadedBy: owner.id,
      uploadStatus: 'uploading',
    });
    expectError(
      await api.get(`/api/v1/files/${unfinished.id}/download`).set(owner.auth),
      409,
      'FILE_NOT_READY',
    );
    expectError(
      await api.get(`/api/v1/files/${fileId}/download`).set(stranger.auth),
      404,
      'NOT_FOUND',
    );
    expect(await prisma.audit_logs.count({ where: { entity_id: infected.id } })).toBe(0);
  });
});
