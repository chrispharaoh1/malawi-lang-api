import { createHash, randomUUID } from 'node:crypto';
import request from 'supertest';
import { expect } from 'vitest';
import { app } from '../../src/app.js';
import { prisma } from '../../src/lib/prisma.js';
import { storage, storageKeys } from '../../src/lib/storage.js';

const api = request(app);

export async function createProject(
  clientUserId: string,
  options: { organisationId?: string | null; status?: string } = {},
) {
  return prisma.projects.create({
    data: {
      client_user_id: clientUserId,
      organisation_id: options.organisationId ?? null,
      title: `Test project ${randomUUID().slice(0, 8)}`,
      status: options.status ?? 'draft',
    },
    select: { id: true },
  });
}

/** An organisation with the given users as active members. */
export async function createOrganisation(memberIds: readonly string[]) {
  return prisma.organisations.create({
    data: {
      name: `Test org ${randomUUID().slice(0, 8)}`,
      organisation_members: {
        create: memberIds.map((user_id) => ({ user_id, status: 'active', joined_at: new Date() })),
      },
    },
    select: { id: true },
  });
}

/** A stored, complete file in a project (object written with the configured driver). */
export async function createStoredFile(input: {
  projectId: string | null;
  uploadedBy: string | null;
  name?: string;
  content?: string;
  scanStatus?: string;
  uploadStatus?: string;
}) {
  const id = randomUUID();
  const name = input.name ?? 'interview.mp3';
  const body = Buffer.from(input.content ?? 'stored test audio');
  const key = input.projectId
    ? storageKeys.project(input.projectId, id, name)
    : storageKeys.public(id, name);
  await storage().putObject(key, body, 'audio/mpeg');
  return prisma.files.create({
    data: {
      id,
      project_id: input.projectId,
      uploaded_by: input.uploadedBy,
      kind: 'source',
      original_name: name,
      storage_key: key,
      mime_type: 'audio/mpeg',
      size_bytes: BigInt(body.length),
      checksum_sha256: createHash('sha256').update(body).digest('hex'),
      upload_status: input.uploadStatus ?? 'complete',
      scan_status: input.scanStatus ?? 'pending',
    },
    select: { id: true, storage_key: true },
  });
}

/** A task assigned to `linguistId` on a service request that uses `fileId`. */
export async function assignLinguistTask(projectId: string, fileId: string, linguistId: string) {
  const service = await prisma.services.findUniqueOrThrow({ where: { code: 'transcription' } });
  const request_ = await prisma.service_requests.create({
    data: { project_id: projectId, service_id: service.id, file_id: fileId, unit: 'audio_minute' },
    select: { id: true },
  });
  await prisma.tasks.create({
    data: { service_request_id: request_.id, task_type: 'transcribe', assignee_id: linguistId },
  });
}

/** Turns an absolute signed dev-storage URL into a path supertest can call on the app. */
export function localPath(url: string): string {
  const parsed = new URL(url);
  expect(parsed.pathname.startsWith('/dev-storage/')).toBe(true);
  return `${parsed.pathname}${parsed.search}`;
}

/** PUTs a part to its signed URL through the app; returns the ETag. */
export async function putPart(url: string, data: Buffer): Promise<string> {
  const res = await api
    .put(localPath(url))
    .set('Content-Type', 'application/octet-stream')
    .send(data);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.headers.etag;
}

/** GETs a signed dev-storage URL and returns the status, headers and raw bytes as text. */
export async function fetchObject(url: string, range?: string) {
  let req = api
    .get(localPath(url))
    .buffer(true)
    .parse((res, done) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        done(null, Buffer.concat(chunks));
      });
    });
  if (range) req = req.set('Range', range);
  const res = await req;
  return { status: res.status, headers: res.headers, text: (res.body as Buffer).toString() };
}
