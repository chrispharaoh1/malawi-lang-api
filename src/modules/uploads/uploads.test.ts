import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bearer, expectError, registerClient } from '../../../tests/helpers/auth.js';
import { createProject, localPath, putPart } from '../../../tests/helpers/files.js';
import { createUserWithRoles } from '../../../tests/helpers/staff.js';
import { app } from '../../app.js';
import { prisma } from '../../lib/prisma.js';
import { choosePartSize } from './uploads.service.js';

const api = request(app);
const MIB = 1024 * 1024;

let owner: { auth: { Authorization: string }; id: string };
let other: { auth: { Authorization: string }; id: string };
let projectId: string;

const start = (auth: Record<string, string>, body: object) =>
  api.post('/api/v1/uploads').set(auth).send(body);
const startBody = (overrides: object = {}) => ({
  file_name: 'Lecture 01.mp3',
  size_bytes: 1000,
  mime_type: 'audio/mpeg',
  project_id: projectId,
  kind: 'source',
  ...overrides,
});

beforeAll(async () => {
  const a = await registerClient();
  owner = { auth: bearer(a.access_token), id: a.user.id };
  const b = await registerClient();
  other = { auth: bearer(b.access_token), id: b.user.id };
  projectId = (await createProject(owner.id)).id;
});
afterAll(async () => {
  await prisma.$disconnect();
});

describe('part size', () => {
  it('uses UPLOAD_PART_SIZE_MB and grows so a file needs at most 9000 parts', () => {
    expect(choosePartSize(1000)).toEqual({ partSize: 5 * MIB, partCount: 1 });
    expect(choosePartSize(12 * MIB)).toEqual({ partSize: 5 * MIB, partCount: 3 });
    const huge = choosePartSize(100 * 1024 * MIB);
    expect(huge.partCount).toBeLessThanOrEqual(9000);
    expect(huge.partSize % MIB).toBe(0);
  });
});

describe('POST /uploads validation', () => {
  it('401 without sign-in, 403 for users who cannot create requests', async () => {
    expectError(await api.post('/api/v1/uploads').send(startBody()), 401, 'UNAUTHORIZED');
    const linguist = await createUserWithRoles(['linguist'], 'linguist');
    const denied = expectError(await start(linguist.auth, startBody()), 403, 'PERMISSION_DENIED');
    expect(denied.details).toEqual({ permission: 'requests:create' });
  });

  it('415 for an unknown extension or a mime type that does not match', async () => {
    const exe = expectError(
      await start(
        owner.auth,
        startBody({ file_name: 'setup.exe', mime_type: 'application/octet-stream' }),
      ),
      415,
      'UNSUPPORTED_FILE_TYPE',
    );
    expect((exe.details as { allowed_extensions: string[] }).allowed_extensions).toContain('mp3');
    expectError(
      await start(owner.auth, startBody({ file_name: 'song.mp3', mime_type: 'video/mp4' })),
      415,
      'UNSUPPORTED_FILE_TYPE',
    );
    expectError(
      await start(owner.auth, startBody({ file_name: 'no-extension', mime_type: 'audio/mpeg' })),
      415,
      'UNSUPPORTED_FILE_TYPE',
    );
  });

  it('413 over files.max_size_gb (default 5 GB)', async () => {
    const error = expectError(
      await start(owner.auth, startBody({ size_bytes: 6 * 1024 ** 3 })),
      413,
      'FILE_TOO_LARGE',
    );
    expect(error.details).toMatchObject({ max_bytes: 5 * 1024 ** 3 });
  });

  it('400 for invalid fields and kinds clients may not use', async () => {
    for (const body of [
      startBody({ kind: 'deliverable' }),
      startBody({ size_bytes: 0 }),
      startBody({ checksum_sha256: 'abc' }),
      startBody({ storage_key: 'projects/x' }),
    ]) {
      expectError(await start(owner.auth, body), 400, 'VALIDATION_ERROR');
    }
  });

  it("404 for a project that is not the user's or not open", async () => {
    expectError(await start(other.auth, startBody()), 404, 'NOT_FOUND');
    const closed = await createProject(owner.id, { status: 'completed' });
    expectError(await start(owner.auth, startBody({ project_id: closed.id })), 404, 'NOT_FOUND');
  });
});

describe('resumable upload flow (local driver)', () => {
  it('start, resume, upload parts, complete', async () => {
    const part1 = Buffer.alloc(5 * MIB, 1);
    const part2 = Buffer.from('the last part');
    const size = part1.length + part2.length;

    const started = await start(owner.auth, startBody({ size_bytes: size }));
    expect(started.status, JSON.stringify(started.body)).toBe(201);
    expect(started.body).toMatchObject({
      part_size: 5 * MIB,
      part_count: 2,
      file_name: 'Lecture 01.mp3',
    });
    expect(started.body.parts).toHaveLength(2);
    expect(JSON.stringify(started.body)).not.toContain('storage_key');
    const uploadId = started.body.upload_id as string;

    const row = await prisma.files.findUniqueOrThrow({ where: { id: uploadId } });
    expect(row).toMatchObject({
      upload_status: 'uploading',
      scan_status: 'pending',
      checksum_sha256: 'pending',
      uploaded_by: owner.id,
    });
    expect(row.storage_key).toBe(`projects/${projectId}/${uploadId}/Lecture_01.mp3`);
    expect((row.quality_flags as { upload: { part_count: number } }).upload.part_count).toBe(2);

    // Part 1, then "resume": the status shows part 2 is missing.
    const etag1 = await putPart(started.body.parts[0].url as string, part1);
    const status = await api.get(`/api/v1/uploads/${uploadId}`).set(owner.auth);
    expect(status.status).toBe(200);
    expect(status.body).toMatchObject({ status: 'uploading', missing_parts: [2] });
    expect(status.body.received_parts).toEqual([
      expect.objectContaining({ part_number: 1, etag: etag1, size: part1.length }),
    ]);

    // Fresh URL for part 2.
    const more = await api
      .post(`/api/v1/uploads/${uploadId}/parts`)
      .set(owner.auth)
      .send({ part_numbers: [2] });
    expect(more.status).toBe(200);
    const etag2 = await putPart(more.body.parts[0].url as string, part2);

    const done = await api
      .post(`/api/v1/uploads/${uploadId}/complete`)
      .set(owner.auth)
      .send({
        parts: [
          { part_number: 1, etag: etag1 },
          { part_number: 2, etag: etag2 },
        ],
      });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body).toMatchObject({
      id: uploadId,
      upload_status: 'complete',
      scan_status: 'pending',
      size_bytes: size,
    });
    expect(done.body).not.toHaveProperty('storage_key');
    expect(done.body).not.toHaveProperty('quality_flags');

    const after = await prisma.files.findUniqueOrThrow({ where: { id: uploadId } });
    expect(after.quality_flags).toEqual({});

    expectError(
      await api
        .post(`/api/v1/uploads/${uploadId}/parts`)
        .set(owner.auth)
        .send({ part_numbers: [1] }),
      409,
      'UPLOAD_NOT_IN_PROGRESS',
    );
  });

  it('size mismatch on complete: 422, upload marked failed', async () => {
    const started = await start(owner.auth, startBody({ size_bytes: 100 }));
    const etag = await putPart(
      started.body.parts[0].url as string,
      Buffer.from('only 20 bytes here!!'),
    );
    const error = expectError(
      await api
        .post(`/api/v1/uploads/${started.body.upload_id}/complete`)
        .set(owner.auth)
        .send({ parts: [{ part_number: 1, etag }] }),
      422,
      'UPLOAD_SIZE_MISMATCH',
    );
    expect(error.details).toEqual({ expected_bytes: 100, received_bytes: 20 });
    const row = await prisma.files.findUniqueOrThrow({
      where: { id: started.body.upload_id as string },
    });
    expect(row.upload_status).toBe('failed');
  });

  it('complete needs every part with the right ETag', async () => {
    const started = await start(owner.auth, startBody({ size_bytes: 10 }));
    const id = started.body.upload_id as string;
    expectError(
      await api
        .post(`/api/v1/uploads/${id}/complete`)
        .set(owner.auth)
        .send({ parts: [{ part_number: 2, etag: 'x' }] }),
      400,
      'VALIDATION_ERROR',
    );
    expectError(
      await api
        .post(`/api/v1/uploads/${id}/complete`)
        .set(owner.auth)
        .send({ parts: [{ part_number: 1, etag: '"nope"' }] }),
      400,
      'UPLOAD_PARTS_INVALID',
    );
  });

  it('another user cannot read, continue, complete or abort the upload', async () => {
    const started = await start(owner.auth, startBody());
    const id = started.body.upload_id as string;
    expectError(await api.get(`/api/v1/uploads/${id}`).set(other.auth), 404, 'NOT_FOUND');
    expectError(
      await api
        .post(`/api/v1/uploads/${id}/parts`)
        .set(other.auth)
        .send({ part_numbers: [1] }),
      404,
      'NOT_FOUND',
    );
    expectError(
      await api
        .post(`/api/v1/uploads/${id}/complete`)
        .set(other.auth)
        .send({ parts: [{ part_number: 1, etag: 'x' }] }),
      404,
      'NOT_FOUND',
    );
    expectError(await api.delete(`/api/v1/uploads/${id}`).set(other.auth), 404, 'NOT_FOUND');
  });

  it('DELETE aborts the upload and marks it failed', async () => {
    const started = await start(owner.auth, startBody());
    const id = started.body.upload_id as string;
    expect((await api.delete(`/api/v1/uploads/${id}`).set(owner.auth)).status).toBe(204);
    const row = await prisma.files.findUniqueOrThrow({ where: { id } });
    expect(row.upload_status).toBe('failed');
    expect(row.quality_flags).toEqual({});
    // The old part URL no longer works.
    const put = await api
      .put(localPath(started.body.parts[0].url as string))
      .send(Buffer.from('x'));
    expect(put.status).toBe(404);
    expect((await api.get(`/api/v1/uploads/${id}`).set(owner.auth)).body.status).toBe('failed');
  });

  it('dev-storage rejects forged or tampered links', async () => {
    const started = await start(owner.auth, startBody());
    const url = new URL(started.body.parts[0].url as string);
    const token = url.searchParams.get('token')!;
    const tampered = `/dev-storage/part?token=${token.slice(0, -2)}xx`;
    expectError(await api.put(tampered).send(Buffer.from('x')), 403, 'INVALID_SIGNATURE');
    expectError(await api.get(`/dev-storage/object?token=${token}`), 403, 'INVALID_SIGNATURE');
  });
});
