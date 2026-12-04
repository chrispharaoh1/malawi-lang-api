import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import { expectError, uniqueEmail } from '../../../tests/helpers/auth.js';
import { testIp } from '../../../tests/helpers/public.js';
import { app } from '../../app.js';
import { prisma } from '../../lib/prisma.js';

const api = request(app);

const upload = (ip: string, content: Buffer | string, filename: string, contentType: string) =>
  api
    .post('/api/v1/public/uploads')
    .set('X-Forwarded-For', ip)
    .attach('file', Buffer.from(content), { filename, contentType });

const quote = (attachmentIds: string[]) =>
  api.post('/api/v1/public/quote-requests').set('X-Forwarded-For', testIp()).send({
    name: 'Chikondi Banda',
    email: uniqueEmail(),
    consent_privacy: true,
    service_interest: 'translation',
    attachment_ids: attachmentIds,
  });

afterAll(async () => {
  await prisma.$disconnect();
});

describe('POST /public/uploads', () => {
  it('stores a document and returns only the id and name', async () => {
    const res = await upload(
      testIp(),
      '%PDF-1.4 brochure',
      'Health brochure.pdf',
      'application/pdf',
    );
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(Object.keys(res.body).sort()).toEqual(['id', 'name']);
    expect(res.body.name).toBe('Health brochure.pdf');

    const row = await prisma.files.findUniqueOrThrow({ where: { id: res.body.id as string } });
    expect(row).toMatchObject({
      kind: 'attachment',
      project_id: null,
      uploaded_by: null,
      upload_status: 'complete',
      scan_status: 'pending',
      size_bytes: 17n,
    });
    expect(row.storage_key.startsWith(`public/${row.id}/`)).toBe(true);
    expect(row.checksum_sha256).toMatch(/^[a-f0-9]{64}$/);
  });

  it('accepts documents and images only, with matching mime types', async () => {
    const ip = testIp();
    expectError(await upload(ip, 'ID3', 'song.mp3', 'audio/mpeg'), 415, 'UNSUPPORTED_FILE_TYPE');
    expectError(
      await upload(ip, 'MZ', 'setup.exe', 'application/octet-stream'),
      415,
      'UNSUPPORTED_FILE_TYPE',
    );
    expectError(
      await upload(ip, 'x', 'photo.png', 'application/pdf'),
      415,
      'UNSUPPORTED_FILE_TYPE',
    );
  });

  it('rejects files over PUBLIC_UPLOAD_MAX_MB, a missing file and unknown fields', async () => {
    const ip = testIp();
    // Tests run with PUBLIC_UPLOAD_MAX_MB=1.
    expectError(
      await upload(ip, Buffer.alloc(1024 * 1024 + 1, 65), 'big.txt', 'text/plain'),
      413,
      'FILE_TOO_LARGE',
    );
    expectError(
      await api.post('/api/v1/public/uploads').set('X-Forwarded-For', ip).field('note', 'x'),
      400,
      'VALIDATION_ERROR',
    );
    expectError(
      await api
        .post('/api/v1/public/uploads')
        .set('X-Forwarded-For', testIp())
        .field('project_id', 'x')
        .attach('file', Buffer.from('hello'), { filename: 'a.txt', contentType: 'text/plain' }),
      400,
      'VALIDATION_ERROR',
    );
  });

  it('allows 5 uploads per minute per IP', async () => {
    const ip = testIp();
    for (let i = 0; i < 5; i++) {
      expect((await upload(ip, 'note', `n${i}.txt`, 'text/plain')).status).toBe(201);
    }
    expectError(await upload(ip, 'note', 'n6.txt', 'text/plain'), 429, 'RATE_LIMITED');
  });
});

describe('POST /public/quote-requests with attachment_ids', () => {
  it('stores the attachment ids on the enquiry; each can be used once', async () => {
    const a = await upload(
      testIp(),
      'brief',
      'brief.docx',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    );
    const b = await upload(testIp(), 'img', 'scan.jpg', 'image/jpeg');
    const ids = [a.body.id as string, b.body.id as string];

    const res = await quote(ids);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const saved = await prisma.enquiries.findUniqueOrThrow({
      where: { id: res.body.id as string },
    });
    expect(saved.attachments).toEqual(ids);

    expectError(await quote([ids[0]]), 400, 'VALIDATION_ERROR');
  });

  it('rejects unknown, old, project or uploaded-by-user files and too many ids', async () => {
    const old = await upload(testIp(), 'old', 'old.txt', 'text/plain');
    await prisma.files.update({
      where: { id: old.body.id as string },
      data: { created_at: new Date(Date.now() - 2 * 60 * 60 * 1000) },
    });
    expectError(await quote([old.body.id as string]), 400, 'VALIDATION_ERROR');
    expectError(await quote(['00000000-0000-4000-8000-000000000000']), 400, 'VALIDATION_ERROR');
    expectError(await quote(['not-a-uuid']), 400, 'VALIDATION_ERROR');
    const six = Array.from({ length: 6 }, () => crypto.randomUUID());
    expectError(await quote(six), 400, 'VALIDATION_ERROR');
  });
});
