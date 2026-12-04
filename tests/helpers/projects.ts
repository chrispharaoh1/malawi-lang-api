import request from 'supertest';
import { expect } from 'vitest';
import { app } from '../../src/app.js';
import { prisma } from '../../src/lib/prisma.js';
import { PASSWORD, bearer, registerClient } from './auth.js';
import { addLanguagePair, addPriceRule, createService } from './public.js';

const api = request(app);

export interface Client {
  id: string;
  email: string;
  auth: { Authorization: string };
}

export async function newClient(): Promise<Client> {
  const c = await registerClient();
  return { id: c.user.id, email: c.email, auth: bearer(c.access_token) };
}

/** Signs in again so the token carries the current organisation membership. */
export async function relogin(client: Client): Promise<Client> {
  const res = await api
    .post('/api/v1/auth/login')
    .send({ email: client.email, password: PASSWORD });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  client.auth = bearer(res.body.access_token as string);
  return client;
}

export async function verifyEmail(userId: string): Promise<void> {
  await prisma.users.update({ where: { id: userId }, data: { email_verified_at: new Date() } });
}

/** A test field set like the seeded transcription schema. */
export const TEST_OPTIONS_SCHEMA = {
  fields: [
    {
      key: 'difficulty',
      type: 'select',
      label: { en: 'Audio quality', ny: null },
      default: 'normal',
      choices: [
        { value: 'normal', label: { en: 'Clear', ny: null } },
        { value: 'difficult', label: { en: 'Difficult', ny: null } },
      ],
    },
    {
      key: 'speakers',
      type: 'number',
      label: { en: 'Speakers', ny: null },
      integer: true,
      min: 1,
      max: 50,
      default: 1,
    },
    {
      key: 'verbatim',
      type: 'boolean',
      label: { en: 'Verbatim', ny: null },
      default: false,
    },
  ],
};

/**
 * An active test service with en->ny and ny (no target) pairs and prices of 100 MWK and
 * 2 USD per unit, no minimum charge.
 */
export async function pricedService(options: { unit?: string; optionsSchema?: object } = {}) {
  const service = await createService({
    unit: options.unit ?? 'audio_minute',
    optionsSchema: options.optionsSchema ?? TEST_OPTIONS_SCHEMA,
  });
  await addLanguagePair(service.id, 'en', 'ny');
  await addLanguagePair(service.id, 'ny', null);
  await addPriceRule({ serviceId: service.id, currency: 'MWK', unitPrice: '100' });
  await addPriceRule({ serviceId: service.id, currency: 'USD', unitPrice: '2' });
  return service;
}

/** A source file in the project (no object in storage; enough for service requests). */
export async function sourceFile(
  projectId: string,
  uploadedBy: string,
  overrides: {
    uploadStatus?: string;
    scanStatus?: string;
    kind?: string;
    durationSeconds?: string;
  } = {},
) {
  const id = crypto.randomUUID();
  return prisma.files.create({
    data: {
      id,
      project_id: projectId,
      uploaded_by: uploadedBy,
      kind: overrides.kind ?? 'source',
      original_name: 'interview.mp3',
      storage_key: `projects/${projectId}/${id}/interview.mp3`,
      mime_type: 'audio/mpeg',
      size_bytes: 2048,
      duration_seconds: overrides.durationSeconds ?? null,
      checksum_sha256: 'pending',
      upload_status: overrides.uploadStatus ?? 'complete',
      scan_status: overrides.scanStatus ?? 'clean',
    },
    select: { id: true },
  });
}

export const createProjectApi = (client: Client, body: object = {}) =>
  api
    .post('/api/v1/projects')
    .set(client.auth)
    .send({ title: 'Radio interviews', ...body });

export const addRequestApi = (client: Client, projectId: string, body: object) =>
  api.post(`/api/v1/projects/${projectId}/service-requests`).set(client.auth).send(body);
