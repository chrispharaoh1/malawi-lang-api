import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { adminGet, adminPatch, adminPost, staffWith } from '../../../../tests/helpers/admin.js';
import { expectError } from '../../../../tests/helpers/auth.js';
import {
  addRequestApi,
  createProjectApi,
  newClient,
  pricedService,
  sourceFile,
  verifyEmail,
  type Client,
} from '../../../../tests/helpers/projects.js';
import {
  auditCount,
  createUserWithRoles,
  type SignedInUser,
} from '../../../../tests/helpers/staff.js';
import { app } from '../../../app.js';
import { setMediaProbeForTests } from '../../../lib/media-probe.js';
import { prisma } from '../../../lib/prisma.js';

const api = request(app);
let editor: SignedInUser;
let writer: SignedInUser; // no content:publish
let client: Client;

/** The audio "length" the fake ffprobe reports. */
let seconds: number | null = 12;

beforeAll(async () => {
  [editor, writer, client] = await Promise.all([
    staffWith(['content:view', 'content:edit', 'content:publish']),
    staffWith(['content:view', 'content:edit']),
    newClient(),
  ]);
  setMediaProbeForTests({
    probe: () =>
      Promise.resolve({
        durationSeconds: seconds,
        sampleRateHz: 44_100,
        channels: 1,
        hasAudio: true,
        hasVideo: false,
      }),
  });
});
afterEach(() => {
  seconds = 12;
});
afterAll(async () => {
  setMediaProbeForTests(null);
  await prisma.$disconnect();
});

/** A WAV header plus silence: enough for the content check. */
const WAV = Buffer.concat([
  Buffer.from('RIFF'),
  Buffer.alloc(4),
  Buffer.from('WAVEfmt '),
  Buffer.alloc(64),
]);
const stageName = () => `Voice ${randomUUID().slice(0, 8)}`;

async function newArtist(body: object = {}) {
  const res = await adminPost(editor, '/voice-artists', {
    display_name: stageName(),
    gender: 'female',
    accent: 'Lilongwe Chichewa',
    languages: ['ny', 'en'],
    tone_tags: ['Warm', 'calm'],
    ...body,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body as { id: string; display_name: string };
}
const addSample = (
  artistId: string,
  fields: Record<string, string> = {},
  file: { content?: Buffer; name?: string; type?: string } = {},
) => {
  let req = api.post(`/api/v1/admin/voice-artists/${artistId}/samples`).set(editor.auth);
  for (const [k, v] of Object.entries({ title: 'Radio advert', language: 'ny', ...fields })) {
    req = req.field(k, v);
  }
  return req.attach('file', file.content ?? WAV, {
    filename: file.name ?? 'advert.wav',
    contentType: file.type ?? 'audio/wav',
  });
};
const consent = (artistId: string, granted = true) =>
  adminPatch(editor, `/voice-artists/${artistId}`, {
    public_consent: { granted, note: 'Signed voice release, 1 March 2026' },
  });
const catalogue = (q: string) => api.get(`/api/v1/public/voices?q=${encodeURIComponent(q)}`);

describe('voice artists', () => {
  it('needs staff with the content permissions; bad input is refused', async () => {
    expectError(
      await api.get('/api/v1/admin/voice-artists').set(client.auth),
      403,
      'PERMISSION_DENIED',
    );
    const other = await staffWith(['finance:view']);
    expectError(await adminGet(other, '/voice-artists'), 403, 'PERMISSION_DENIED');
    const viewer = await staffWith(['content:view']);
    expect((await adminGet(viewer, '/voice-artists')).status).toBe(200);
    expectError(
      await adminPost(viewer, '/voice-artists', { display_name: 'X' }),
      403,
      'PERMISSION_DENIED',
    );
    const artist = await newArtist();
    expectError(
      await adminPost(writer, `/voice-artists/${artist.id}/publish`),
      403,
      'PERMISSION_DENIED',
    );
    expectError(await adminPost(editor, '/voice-artists', {}), 400, 'VALIDATION_ERROR');
    expectError(
      await adminPost(editor, '/voice-artists', { display_name: '<b>x</b>' }),
      400,
      'VALIDATION_ERROR',
    );
    expectError(
      await adminPost(editor, '/voice-artists', { display_name: 'X', languages: ['zz'] }),
      422,
      'UNKNOWN_LANGUAGE',
    );
    expectError(
      await adminPost(editor, '/voice-artists', { display_name: 'X', user_id: client.id }),
      422,
      'INVALID_USER',
    );
  });

  it('public listing needs consent, a published sample and publish; only the stage name shows', async () => {
    const linguist = await createUserWithRoles(['linguist'], 'linguist');
    const artist = await newArtist({ user_id: linguist.id });
    expectError(
      await adminPost(editor, `/voice-artists/${artist.id}/publish`),
      422,
      'CONSENT_REQUIRED',
    );
    expectError(await addSample(artist.id, { is_public: 'true' }), 422, 'CONSENT_REQUIRED');

    const recorded = await consent(artist.id);
    expect(recorded.status, JSON.stringify(recorded.body)).toBe(200);
    expect(recorded.body.public_consent_at).not.toBeNull();
    const record = await prisma.consent_records.findFirstOrThrow({
      where: { user_id: linguist.id, consent_type: 'voice_licence' },
    });
    expect(record).toMatchObject({ granted: true });
    expect(await auditCount(artist.id, 'voice_artist.consent')).toBe(1);

    expectError(
      await adminPost(editor, `/voice-artists/${artist.id}/publish`),
      422,
      'NO_PUBLIC_SAMPLE',
    );
    const sample = await addSample(artist.id, {
      is_public: 'true',
      tone: 'warm',
      use_case: 'advert',
    });
    expect(sample.status, JSON.stringify(sample.body)).toBe(201);
    expect(sample.body.sample).toMatchObject({
      is_public: true,
      duration_seconds: 12,
      language: { code: 'ny' },
    });
    expect(sample.body.sample.url).toMatch(/^http/);
    const file = await prisma.files.findUniqueOrThrow({
      where: { id: sample.body.sample.file.id },
    });
    expect(file).toMatchObject({ kind: 'recording' });
    expect(file.storage_key.startsWith('site/')).toBe(true);

    // Not listed until published.
    expect((await catalogue(artist.display_name)).body.count).toBe(0);
    const published = await adminPost(editor, `/voice-artists/${artist.id}/publish`, {});
    expect(published.status, JSON.stringify(published.body)).toBe(200);
    expect(published.body).toMatchObject({
      changed: true,
      artist: { is_public: true, listed_publicly: true },
    });
    // The staff list shows the samples and the linked account (also records their shape).
    const staffList = await adminGet(editor, '/voice-artists?page_size=100');
    const mine = (
      staffList.body.results as { id: string; samples: unknown[]; user: unknown }[]
    ).find((a) => a.id === artist.id);
    expect(mine?.samples).toHaveLength(1);
    expect(mine?.user).toMatchObject({ id: linguist.id });
    const listed = await catalogue(artist.display_name);
    expect(listed.body.results).toEqual([
      expect.objectContaining({ id: artist.id, sample_count: 1 }),
    ]);
    const one = await api.get(`/api/v1/public/voices/${artist.id}`);
    expect(one.status).toBe(200);
    expect(one.body.samples[0].url).toMatch(/^http/);
    // The linked account's real name never reaches the public API.
    for (const res of [listed, one]) {
      expect(JSON.stringify(res.body)).not.toContain('Test linguist');
      expect(JSON.stringify(res.body)).not.toContain(linguist.email);
    }

    // Removing the only public sample unpublishes it first; the artist leaves the catalogue.
    const removed = await api
      .delete(`/api/v1/admin/voice-artists/${artist.id}/samples/${sample.body.sample.id}`)
      .set(editor.auth);
    expect(removed.status, JSON.stringify(removed.body)).toBe(200);
    expect(removed.body).toMatchObject({
      deleted: true,
      unpublished: true,
      artist: { listed_publicly: false },
    });
    expect(await auditCount(sample.body.sample.id, 'voice_sample.unpublish')).toBe(1);
    expect(await auditCount(sample.body.sample.id, 'voice_sample.delete')).toBe(1);
    expect((await catalogue(artist.display_name)).body.count).toBe(0);
    expectError(await api.get(`/api/v1/public/voices/${artist.id}`), 404, 'NOT_FOUND');

    // Withdrawing consent unpublishes; a new consent record (granted false) is appended.
    await addSample(artist.id, { is_public: 'true' });
    await adminPost(editor, `/voice-artists/${artist.id}/publish`, {});
    expect((await catalogue(artist.display_name)).body.count).toBe(1);
    const withdrawn = await consent(artist.id, false);
    expect(withdrawn.body).toMatchObject({ is_public: false, public_consent_at: null });
    expect((await catalogue(artist.display_name)).body.count).toBe(0);
    expect(
      await prisma.consent_records.count({
        where: { user_id: linguist.id, consent_type: 'voice_licence' },
      }),
    ).toBe(2);
  });

  it('samples: mp3, wav or m4a only, real audio, at most 3 minutes', async () => {
    const artist = await newArtist();
    await consent(artist.id);
    expectError(
      await addSample(artist.id, {}, { name: 'a.ogg', type: 'audio/ogg' }),
      415,
      'UNSUPPORTED_FILE_TYPE',
    );
    expectError(
      await addSample(artist.id, {}, { content: Buffer.from('<html>not audio</html>'.padEnd(64)) }),
      415,
      'FILE_CONTENT_MISMATCH',
    );
    const liveRecordings = () =>
      prisma.files.count({
        where: { uploaded_by: editor.id, kind: 'recording', deleted_at: null },
      });
    const before = await liveRecordings();
    seconds = 200;
    expectError(await addSample(artist.id), 422, 'SAMPLE_TOO_LONG');
    seconds = null;
    expectError(await addSample(artist.id, { is_public: 'true' }), 409, 'DURATION_UNKNOWN');
    expect(await liveRecordings()).toBe(before); // refused uploads leave no file behind
    const unmeasured = await addSample(artist.id, { title: 'Unmeasured draft' });
    expect(unmeasured.status, JSON.stringify(unmeasured.body)).toBe(201);
    expect(unmeasured.body.sample).toMatchObject({ is_public: false, duration_seconds: null });
    expectError(await addSample(artist.id, { extra: 'x' }), 400, 'VALIDATION_ERROR');
    expectError(await addSample(artist.id, { language: 'zz' }), 422, 'UNKNOWN_LANGUAGE');
    seconds = 30;
    const mp3 = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(64)]);
    const ok = await addSample(
      artist.id,
      { title: 'Promo' },
      { content: mp3, name: 'promo.mp3', type: 'audio/mpeg' },
    );
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body.sample).toMatchObject({ is_public: false, duration_seconds: 30 });
    expectError(
      await api
        .delete(`/api/v1/admin/voice-artists/${randomUUID()}/samples/${ok.body.sample.id}`)
        .set(editor.auth),
      404,
      'NOT_FOUND',
    );
  });

  it('an artist used by voice work is deactivated, never deleted', async () => {
    const artist = await newArtist();
    await verifyEmail(client.id);
    const service = await pricedService();
    const project = await createProjectApi(client);
    const file = await sourceFile(project.body.id, client.id);
    const req = await addRequestApi(client, project.body.id, {
      file_id: file.id,
      service: service.code,
      source_language: 'ny',
      quantity: 1,
    });
    expect(req.status, JSON.stringify(req.body)).toBe(201);
    await prisma.voice_lines.create({
      data: {
        service_request_id: req.body.id,
        line_no: 1,
        script_text: 'Moni',
        voice_artist_id: artist.id,
      },
    });
    const res = await adminPatch(editor, `/voice-artists/${artist.id}`, { active: false });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ active: false, is_public: false, voice_line_count: 1 });
    expect(await prisma.voice_artists.count({ where: { id: artist.id } })).toBe(1);
    expect(await prisma.voice_lines.count({ where: { voice_artist_id: artist.id } })).toBe(1);
    expect(await auditCount(artist.id, 'voice_artist.deactivate')).toBe(1);
    expectError(
      await adminPost(editor, `/voice-artists/${artist.id}/publish`),
      409,
      'ARTIST_INACTIVE',
    );
    expectError(await addSample(artist.id), 409, 'ARTIST_INACTIVE');
    const inactive = await adminGet(
      editor,
      `/voice-artists?status=inactive&q=${encodeURIComponent(artist.display_name)}`,
    );
    expect(inactive.body.results).toEqual([expect.objectContaining({ id: artist.id })]);
    expect(
      (await adminGet(editor, `/voice-artists?q=${encodeURIComponent(artist.display_name)}`)).body
        .count,
    ).toBe(0);
    expect(
      (await adminPatch(editor, `/voice-artists/${artist.id}`, { active: true })).body.active,
    ).toBe(true);
    // There is no delete route for artists.
    expect(
      (await api.delete(`/api/v1/admin/voice-artists/${artist.id}`).set(editor.auth)).status,
    ).toBe(404);
  });
});
