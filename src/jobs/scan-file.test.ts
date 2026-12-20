import { createServer, type Server } from 'node:net';
import { Readable } from 'node:stream';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { expectError } from '../../tests/helpers/auth.js';
import { assignLinguistTask, createProject, createStoredFile } from '../../tests/helpers/files.js';
import { clearSetting, setSetting } from '../../tests/helpers/linguists.js';
import { newClient, type Client } from '../../tests/helpers/projects.js';
import {
  auditCount,
  createCustomRole,
  createUserWithRoles,
  type SignedInUser,
} from '../../tests/helpers/staff.js';
import { app } from '../app.js';
import { env } from '../config/env.js';
import { prisma } from '../lib/prisma.js';
import { clamdScanner, setVirusScannerForTests, type VirusScanner } from '../lib/virus-scanner.js';
import { queueFileProcessing } from '../services/file-processing.service.js';
import { settingsService } from '../services/settings.service.js';
import { analyseMedia } from './processors/analyse-media.js';
import { scanFileJob } from './processors/scan-file.js';
import { clearTestJobs, testJobs } from './queues.js';

const api = request(app);
let client: Client;
let staff: SignedInUser;
let noFiles: SignedInUser;
let superAdmin: SignedInUser;
let linguist: SignedInUser;

const FINAL = { final: true };
const fake = (verdict: 'clean' | 'infected' | 'error' | 'slow'): VirusScanner => ({
  engine: 'fake',
  async scan(source, { timeoutMs }) {
    for await (const _ of source) void _;
    if (verdict === 'error') throw new Error('scanner down');
    if (verdict === 'slow') {
      await new Promise((r) => setTimeout(r, timeoutMs + 50));
      throw new Error('should have timed out');
    }
    return verdict === 'infected'
      ? { infected: true, signature: 'Eicar-Test-Signature' }
      : { infected: false };
  },
});

async function newFile(scanStatus = 'pending') {
  const project = await createProject(client.id);
  return createStoredFile({ projectId: project.id, uploadedBy: client.id, scanStatus });
}
const fileRow = (id: string) =>
  prisma.files.findUniqueOrThrow({
    where: { id },
    select: { scan_status: true, quality_flags: true },
  });
const scanFlag = async (id: string) =>
  ((await fileRow(id)).quality_flags as { scan?: Record<string, unknown> }).scan;

beforeAll(async () => {
  client = await newClient();
  // projects:view_all: staff reach project files only on projects they see (Prompt B8).
  const role = await createCustomRole([
    { code: 'files:download', scope: 'all' },
    { code: 'projects:view_all', scope: 'all' },
  ]);
  staff = await createUserWithRoles([role.id]);
  noFiles = await createUserWithRoles([
    (await createCustomRole([{ code: 'tasks:view', scope: 'all' }])).id,
  ]);
  superAdmin = await createUserWithRoles(['super_admin']);
  linguist = await createUserWithRoles(['linguist'], 'linguist');
});
afterEach(async () => {
  clearTestJobs();
  setVirusScannerForTests(undefined);
  await clearSetting('files.scan_mode');
  await clearSetting('files.staff_access_while_scanning');
});
afterAll(async () => {
  await prisma.$disconnect();
});

describe('scan-file job', () => {
  it('is queued right after an upload, before analyse-media, on its own queue', async () => {
    const file = await newFile();
    clearTestJobs();
    queueFileProcessing(file.id);
    await new Promise((resolve) => setImmediate(resolve));
    expect(
      testJobs()
        .map((j) => j.name)
        .filter((n) => !n.startsWith('send-')),
    ).toEqual(['scan-file', 'analyse-media']);
  });

  it('scan_mode off (development and test default): clean with scan_skipped', async () => {
    const file = await newFile();
    expect(await scanFileJob({ fileId: file.id }, FINAL)).toBe('clean');
    expect((await fileRow(file.id)).scan_status).toBe('clean');
    expect(await scanFlag(file.id)).toMatchObject({ status: 'clean', skipped: true });
    const res = await api.get(`/api/v1/files/${file.id}`).set(client.auth);
    expect(res.body).toMatchObject({ scan_status: 'clean', scan_skipped: true, scan_error: null });
    expect(res.body.scanned_at).toEqual(expect.any(String));
  });

  it('clamav with a scanner: clean or infected, promptly, and analyse-media keeps the result', async () => {
    await setSetting('files.scan_mode', 'clamav');
    setVirusScannerForTests(fake('clean'));
    const clean = await newFile();
    const started = Date.now();
    expect(await scanFileJob({ fileId: clean.id }, { final: false })).toBe('clean');
    expect(Date.now() - started).toBeLessThan(5000);
    // analyse-media runs afterwards from an older read of the flags: the scan stays.
    await analyseMedia({ fileId: clean.id });
    expect(await scanFlag(clean.id)).toMatchObject({
      status: 'clean',
      engine: 'fake',
      skipped: false,
    });
    expect((await fileRow(clean.id)).scan_status).toBe('clean');

    setVirusScannerForTests(fake('infected'));
    const bad = await newFile();
    expect(await scanFileJob({ fileId: bad.id }, FINAL)).toBe('infected');
    expect(await scanFlag(bad.id)).toMatchObject({ signature: 'Eicar-Test-Signature' });
    expectError(
      await api.get(`/api/v1/files/${bad.id}/download`).set(superAdmin.auth),
      409,
      'FILE_INFECTED',
    );
  }, 60_000);

  it('never stays pending: no scanner, errors and timeouts end in failed with a reason', async () => {
    await setSetting('files.scan_mode', 'clamav');
    setVirusScannerForTests(null);
    const none = await newFile();
    expect(await scanFileJob({ fileId: none.id }, { final: false })).toBe('failed');
    expect(await scanFlag(none.id)).toMatchObject({ error: 'scanner_not_configured' });
    const res = await api.get(`/api/v1/files/${none.id}`).set(client.auth);
    expect(res.body).toMatchObject({ scan_status: 'failed', scan_error: 'scanner_not_configured' });

    setVirusScannerForTests(fake('error'));
    const flaky = await newFile();
    // Not the last attempt: throws, so pg-boss retries.
    await expect(scanFileJob({ fileId: flaky.id }, { final: false })).rejects.toThrow();
    expect((await fileRow(flaky.id)).scan_status).toBe('pending');
    expect(await scanFileJob({ fileId: flaky.id }, FINAL)).toBe('failed');
    expect(await scanFlag(flaky.id)).toMatchObject({ error: 'scanner_error' });
  });

  it('the clamd adapter speaks INSTREAM and times out', async () => {
    const answers: Record<string, string> = { clean: 'stream: OK\0', bad: 'stream: Eicar FOUND\0' };
    let mode = 'clean';
    const server: Server = createServer((socket) => {
      let size = 0;
      socket.on('data', (chunk) => {
        size += chunk.length;
        // Command (10 bytes) + one 4-byte header + 5 bytes + the 4-byte terminator.
        if (mode !== 'hang' && size >= 10 + 4 + 5 + 4) socket.end(answers[mode]);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const scanner = clamdScanner('127.0.0.1', port);
    try {
      expect(
        await scanner.scan(Readable.from([Buffer.from('hello')]), { timeoutMs: 2000 }),
      ).toEqual({ infected: false });
      mode = 'bad';
      expect(
        await scanner.scan(Readable.from([Buffer.from('hello')]), { timeoutMs: 2000 }),
      ).toEqual({ infected: true, signature: 'Eicar' });
      mode = 'hang';
      await expect(
        scanner.scan(Readable.from([Buffer.from('hello')]), { timeoutMs: 200 }),
      ).rejects.toMatchObject({ reason: 'timeout' });
    } finally {
      server.close();
    }
    await expect(
      clamdScanner('127.0.0.1', 1).scan(Readable.from([Buffer.from('x')]), { timeoutMs: 2000 }),
    ).rejects.toMatchObject({ reason: 'scanner_unreachable' });
  });

  it('a timeout from the job ends in failed (timeout)', async () => {
    await setSetting('files.scan_mode', 'clamav');
    const original = env.SCAN_TIMEOUT_SECONDS;
    const port = await new Promise<{ server: Server; port: number }>((resolve) => {
      const server = createServer(() => undefined);
      server.listen(0, '127.0.0.1', () =>
        resolve({ server, port: (server.address() as { port: number }).port }),
      );
    });
    (env as { SCAN_TIMEOUT_SECONDS: number }).SCAN_TIMEOUT_SECONDS = 1;
    setVirusScannerForTests(clamdScanner('127.0.0.1', port.port));
    try {
      const file = await newFile();
      expect(await scanFileJob({ fileId: file.id }, FINAL)).toBe('failed');
      expect(await scanFlag(file.id)).toMatchObject({ error: 'timeout' });
    } finally {
      (env as { SCAN_TIMEOUT_SECONDS: number }).SCAN_TIMEOUT_SECONDS = original;
      port.server.close();
    }
  });
});

describe('files.scan_mode off in production', () => {
  it('is refused when set, and a stored "off" counts as a failed scan', async () => {
    const original = env.NODE_ENV;
    (env as { NODE_ENV: string }).NODE_ENV = 'production';
    try {
      const res = await api
        .put('/api/v1/admin/settings/files.scan_mode')
        .set(superAdmin.auth)
        .send({ value: 'off', current_password: 'correct-horse-battery' });
      expectError(res, 422, 'SETTING_NOT_ALLOWED');
      expect(await settingsService.scanMode('production')).toBe('clamav');
      await setSetting('files.scan_mode', 'off');
      expect(await settingsService.scanMode('production')).toBe('off_refused');
      const file = await newFile();
      expect(await scanFileJob({ fileId: file.id }, FINAL)).toBe('failed');
      expect(await scanFlag(file.id)).toMatchObject({ error: 'scan_mode_off_not_allowed' });
    } finally {
      (env as { NODE_ENV: string }).NODE_ENV = original;
    }
    expect(await settingsService.scanMode('development')).toBe('off');
  });

  it('accepts valid values outside production and rejects unknown ones', async () => {
    const ok = await api
      .put('/api/v1/admin/settings/files.scan_mode')
      .set(superAdmin.auth)
      .send({ value: 'clamav', current_password: 'correct-horse-battery' });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expectError(
      await api
        .put('/api/v1/admin/settings/files.scan_mode')
        .set(superAdmin.auth)
        .send({ value: 'maybe', current_password: 'correct-horse-battery' }),
      400,
      'VALIDATION_ERROR',
    );
  });
});

describe('access while a file is not clean', () => {
  it('staff may download and stream pending or failed files (audited); clients and linguists may not', async () => {
    for (const status of ['pending', 'failed']) {
      const file = await newFile(status);
      const project = (await prisma.files.findUniqueOrThrow({ where: { id: file.id } }))
        .project_id!;
      await assignLinguistTask(project, file.id, linguist.id);
      const before = await auditCount(file.id, 'file.download');
      const res = await api.get(`/api/v1/files/${file.id}/download`).set(staff.auth);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body.scan_status).toBe(status);
      expect((await api.get(`/api/v1/files/${file.id}/stream`).set(staff.auth)).status).toBe(200);
      expect(await auditCount(file.id, 'file.download')).toBe(before + 2);
      const entry = await prisma.audit_logs.findFirstOrThrow({
        where: { entity_id: file.id, action: 'file.download' },
        orderBy: { occurred_at: 'desc' },
      });
      expect(entry.after_data).toMatchObject({ scan_status: status });

      const refused = expectError(
        await api.get(`/api/v1/files/${file.id}/download`).set(client.auth),
        409,
        'FILE_NOT_SCANNED',
      );
      expect(refused.details).toMatchObject({ scan_status: status });
      expectError(
        await api.get(`/api/v1/files/${file.id}/stream`).set(linguist.auth),
        409,
        'FILE_NOT_SCANNED',
      );
    }
  });

  it('files.staff_access_while_scanning false refuses staff too', async () => {
    await setSetting('files.staff_access_while_scanning', false);
    const file = await newFile();
    const res = expectError(
      await api.get(`/api/v1/files/${file.id}/download`).set(staff.auth),
      409,
      'FILE_NOT_SCANNED',
    );
    expect(res.details).toMatchObject({ setting: 'files.staff_access_while_scanning' });
  });
});

describe('POST /admin/files/{fileId}/rescan', () => {
  it('sets the file back to pending, queues a scan and audits it', async () => {
    await setSetting('files.scan_mode', 'clamav');
    setVirusScannerForTests(null);
    const file = await newFile();
    await scanFileJob({ fileId: file.id }, FINAL);
    expect((await fileRow(file.id)).scan_status).toBe('failed');
    clearTestJobs();

    const res = await api.post(`/api/v1/admin/files/${file.id}/rescan`).set(staff.auth);
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    expect(res.body).toMatchObject({ id: file.id, scan_status: 'pending', scan_error: null });
    expect(testJobs('scan-file').map((j) => j.data)).toEqual([{ fileId: file.id }]);
    expect(await auditCount(file.id, 'file.rescan')).toBe(1);

    setVirusScannerForTests(fake('clean'));
    expect(await scanFileJob({ fileId: file.id }, FINAL)).toBe('clean');
  });

  it('needs files:download (403), a visible file (404), a valid id (400) and a complete upload (409)', async () => {
    const file = await newFile();
    expectError(
      await api.post(`/api/v1/admin/files/${file.id}/rescan`).set(noFiles.auth),
      403,
      'PERMISSION_DENIED',
    );
    expectError(
      await api.post(`/api/v1/admin/files/${file.id}/rescan`).set(client.auth),
      403,
      'PERMISSION_DENIED',
    );
    expectError(
      await api
        .post('/api/v1/admin/files/00000000-0000-4000-8000-000000000000/rescan')
        .set(staff.auth),
      404,
      'NOT_FOUND',
    );
    expectError(
      await api.post('/api/v1/admin/files/nope/rescan').set(staff.auth),
      400,
      'VALIDATION_ERROR',
    );
    const project = await createProject(client.id);
    const unfinished = await createStoredFile({
      projectId: project.id,
      uploadedBy: client.id,
      uploadStatus: 'uploading',
    });
    expectError(
      await api.post(`/api/v1/admin/files/${unfinished.id}/rescan`).set(staff.auth),
      409,
      'FILE_NOT_READY',
    );
  });
});
