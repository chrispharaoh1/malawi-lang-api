import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { expectError } from '../../../tests/helpers/auth.js';
import {
  addRequestApi,
  createProjectApi,
  newClient,
  pricedService,
  sourceFile,
  type Client,
} from '../../../tests/helpers/projects.js';
import { createService } from '../../../tests/helpers/public.js';
import { app } from '../../app.js';
import { prisma } from '../../lib/prisma.js';
import { buildOptionsValidator, validateOptions } from './options-schema.js';

const api = request(app);

let owner: Client;
let stranger: Client;
let minuteService: string;
let wordService: string;
let projectId: string;
let fileId: string;

beforeAll(async () => {
  owner = await newClient();
  stranger = await newClient();
  minuteService = (await pricedService()).code;
  wordService = (await pricedService({ unit: 'word', optionsSchema: {} })).code;
  projectId = (await createProjectApi(owner)).body.id as string;
  fileId = (await sourceFile(projectId, owner.id)).id;
});
afterAll(async () => {
  await prisma.$disconnect();
});

const body = (overrides: object = {}) => ({
  file_id: fileId,
  service: minuteService,
  source_language: 'ny',
  quantity: 10,
  ...overrides,
});

describe('options schema', () => {
  it('builds a strict validator with defaults', () => {
    const v = buildOptionsValidator({
      fields: [
        {
          key: 'tone',
          type: 'select',
          label: { en: 'Tone' },
          required: true,
          choices: [{ value: 'warm', label: { en: 'Warm' } }],
        },
        {
          key: 'speakers',
          type: 'number',
          label: { en: 'Speakers' },
          required: false,
          min: 1,
          default: 1,
        },
      ],
    });
    expect(v.parse({ tone: 'warm' })).toEqual({ tone: 'warm', speakers: 1 });
    expect(v.safeParse({}).success).toBe(false);
    expect(v.safeParse({ tone: 'cold' }).success).toBe(false);
    expect(v.safeParse({ tone: 'warm', extra: 1 }).success).toBe(false);
  });

  it('accepts any simple options with a warning when the service has no schema', () => {
    const result = validateOptions({}, { anything: 'goes', n: 2 });
    expect(result).toMatchObject({ ok: true, warnings: [{ code: 'OPTIONS_NOT_VALIDATED' }] });
    expect(validateOptions({}, { nested: { no: true } }).ok).toBe(false);
  });

  it('GET /services/{code}/options-schema returns fields, pairs, turnarounds and unit', async () => {
    const res = await api.get(`/api/v1/services/${minuteService}/options-schema`).set(owner.auth);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ unit: 'audio_minute', file_required: true, warnings: [] });
    expect((res.body.options_schema.fields as { key: string }[]).map((f) => f.key)).toEqual([
      'difficulty',
      'speakers',
      'verbatim',
    ]);
    expect(res.body.options_schema.fields[0].label).toBe('Audio quality');
    expect(res.body.language_pairs).toEqual(
      expect.arrayContaining([{ source_language: 'en', target_language: 'ny' }]),
    );
    expect(res.body.turnaround_options.length).toBeGreaterThan(0);

    const empty = await api.get(`/api/v1/services/${wordService}/options-schema`).set(owner.auth);
    expect(empty.body.warnings[0].code).toBe('OPTIONS_NOT_VALIDATED');
    expectError(
      await api.get('/api/v1/services/nope_none/options-schema').set(owner.auth),
      404,
      'NOT_FOUND',
    );
    expectError(
      await api.get(`/api/v1/services/${minuteService}/options-schema`),
      401,
      'UNAUTHORIZED',
    );
  });
});

describe('POST /projects/{id}/service-requests', () => {
  it('adds a priced request and updates the project total', async () => {
    const project = (await createProjectApi(owner)).body.id as string;
    const file = await sourceFile(project, owner.id);
    const res = await addRequestApi(
      owner,
      project,
      body({ file_id: file.id, options: { speakers: 3 }, client_notes: 'Two hosts' }),
    );
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toMatchObject({
      status: 'draft',
      quantity: '10',
      unit: 'audio_minute',
      unit_price: '100',
      line_total: '1000.00',
      currency: 'MWK',
      difficulty: 'normal',
      options: { difficulty: 'normal', speakers: 3, verbatim: false },
      client_notes: 'Two hosts',
      warnings: [],
    });
    const row = await prisma.service_requests.findUniqueOrThrow({
      where: { id: res.body.id as string },
    });
    expect(row).toMatchObject({ status: 'submitted', estimated_by_system: true });
    const p = await prisma.projects.findUniqueOrThrow({ where: { id: project } });
    expect(p.total_amount.toString()).toBe('1000');
  });

  it('uses the file duration for minute-based services (rounded up)', async () => {
    const project = (await createProjectApi(owner)).body.id as string;
    const file = await sourceFile(project, owner.id, { durationSeconds: '125.5' });
    const res = await addRequestApi(
      owner,
      project,
      body({ file_id: file.id, quantity: undefined }),
    );
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.quantity).toBe('3');
  });

  it('validates the language pair, file, quantity and options', async () => {
    expectError(
      await addRequestApi(owner, projectId, body({ source_language: 'en', target_language: 'fr' })),
      422,
      'LANGUAGE_PAIR_NOT_SUPPORTED',
    );
    expectError(
      await addRequestApi(owner, projectId, body({ turnaround: 'yesterday' })),
      422,
      'TURNAROUND_NOT_AVAILABLE',
    );
    const inactive = await createService({ isActive: false });
    expectError(
      await addRequestApi(owner, projectId, body({ service: inactive.code })),
      422,
      'SERVICE_NOT_AVAILABLE',
    );

    expectError(
      await addRequestApi(owner, projectId, body({ file_id: undefined })),
      400,
      'VALIDATION_ERROR',
    );
    const otherProject = (await createProjectApi(owner)).body.id as string;
    const otherFile = await sourceFile(otherProject, owner.id);
    expectError(
      await addRequestApi(owner, projectId, body({ file_id: otherFile.id })),
      400,
      'VALIDATION_ERROR',
    );
    const reference = await sourceFile(projectId, owner.id, { kind: 'reference' });
    expectError(
      await addRequestApi(owner, projectId, body({ file_id: reference.id })),
      400,
      'VALIDATION_ERROR',
    );
    expectError(
      await addRequestApi(owner, projectId, body({ quantity: undefined })),
      400,
      'VALIDATION_ERROR',
    );

    const bad = expectError(
      await addRequestApi(owner, projectId, body({ options: { speakers: 0 } })),
      400,
      'VALIDATION_ERROR',
    );
    expect(JSON.stringify(bad.details)).toContain('options.speakers');
    expectError(
      await addRequestApi(owner, projectId, body({ options: { colour: 'blue' } })),
      400,
      'VALIDATION_ERROR',
    );
    expectError(
      await addRequestApi(
        owner,
        projectId,
        body({ difficulty: 'normal', options: { difficulty: 'difficult' } }),
      ),
      400,
      'VALIDATION_ERROR',
    );
  });

  it('word-based services need no file but need a quantity; no schema gives a warning', async () => {
    const res = await addRequestApi(owner, projectId, {
      service: wordService,
      source_language: 'en',
      target_language: 'ny',
      quantity: 500,
      options: { document_type: 'legal' },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toMatchObject({ file: null, quantity: '500', line_total: '50000.00' });
    expect(res.body.warnings[0].code).toBe('OPTIONS_NOT_VALIDATED');
  });

  it('only on draft projects, only for the owner', async () => {
    expectError(await addRequestApi(stranger, projectId, body()), 404, 'NOT_FOUND');
    const project = (await createProjectApi(owner)).body.id as string;
    const file = await sourceFile(project, owner.id);
    await prisma.projects.update({ where: { id: project }, data: { status: 'submitted' } });
    expectError(
      await addRequestApi(owner, project, body({ file_id: file.id })),
      409,
      'PROJECT_NOT_DRAFT',
    );
  });
});

describe('GET, PATCH and DELETE /service-requests/{id}', () => {
  it('reads, re-prices on change and deletes, updating the project total', async () => {
    const project = (await createProjectApi(owner)).body.id as string;
    const file = await sourceFile(project, owner.id);
    const created = await addRequestApi(owner, project, body({ file_id: file.id }));
    const id = created.body.id as string;

    const got = await api.get(`/api/v1/service-requests/${id}`).set(owner.auth);
    expect(got.status).toBe(200);
    expect(got.body).toMatchObject({ id, line_total: '1000.00' });
    expectError(
      await api.get(`/api/v1/service-requests/${id}`).set(stranger.auth),
      404,
      'NOT_FOUND',
    );

    const list = await api.get(`/api/v1/projects/${project}/service-requests`).set(owner.auth);
    expect(list.body).toMatchObject({ count: 1 });

    const changed = await api
      .patch(`/api/v1/service-requests/${id}`)
      .set(owner.auth)
      .send({ difficulty: 'difficult', quantity: 20 });
    expect(changed.status, JSON.stringify(changed.body)).toBe(200);
    expect(changed.body).toMatchObject({
      difficulty: 'difficult',
      quantity: '20',
      line_total: '2400.00',
    });
    expect(
      (await prisma.projects.findUniqueOrThrow({ where: { id: project } })).total_amount.toString(),
    ).toBe('2400');

    expectError(
      await api.patch(`/api/v1/service-requests/${id}`).set(owner.auth).send({ service: 'x' }),
      400,
      'VALIDATION_ERROR',
    );
    expectError(
      await api.patch(`/api/v1/service-requests/${id}`).set(stranger.auth).send({ quantity: 1 }),
      404,
      'NOT_FOUND',
    );

    expect((await api.delete(`/api/v1/service-requests/${id}`).set(owner.auth)).status).toBe(204);
    expect(await prisma.service_requests.count({ where: { id } })).toBe(0);
    expect(
      (await prisma.projects.findUniqueOrThrow({ where: { id: project } })).total_amount.toString(),
    ).toBe('0');
  });

  it('PATCH and DELETE need a draft project', async () => {
    const project = (await createProjectApi(owner)).body.id as string;
    const file = await sourceFile(project, owner.id);
    const id = (await addRequestApi(owner, project, body({ file_id: file.id }))).body.id as string;
    await prisma.projects.update({ where: { id: project }, data: { status: 'submitted' } });
    expectError(
      await api.patch(`/api/v1/service-requests/${id}`).set(owner.auth).send({ quantity: 5 }),
      409,
      'PROJECT_NOT_DRAFT',
    );
    expectError(
      await api.delete(`/api/v1/service-requests/${id}`).set(owner.auth),
      409,
      'PROJECT_NOT_DRAFT',
    );
  });
});

describe('POST /service-requests/estimate', () => {
  it('prices without saving, using the file duration when known', async () => {
    const before = await prisma.service_requests.count();
    const res = await api.post('/api/v1/service-requests/estimate').set(owner.auth).send({
      service: minuteService,
      source_language: 'ny',
      quantity: 10,
      difficulty: 'difficult',
      currency: 'USD',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({
      currency: 'USD',
      quantity: '10',
      subtotal: '24.00',
      quantity_source: 'request',
    });

    const project = (await createProjectApi(owner)).body.id as string;
    const file = await sourceFile(project, owner.id, { durationSeconds: '61' });
    const fromFile = await api
      .post('/api/v1/service-requests/estimate')
      .set(owner.auth)
      .send({ service: minuteService, source_language: 'ny', file_id: file.id });
    expect(fromFile.body).toMatchObject({
      quantity: '2',
      quantity_source: 'file',
      subtotal: '200.00',
    });
    expect(await prisma.service_requests.count()).toBe(before);

    expectError(
      await api
        .post('/api/v1/service-requests/estimate')
        .set(stranger.auth)
        .send({ service: minuteService, source_language: 'ny', file_id: file.id }),
      404,
      'NOT_FOUND',
    );
  });

  it('returns pricing errors and validates input', async () => {
    const post = (b: object) =>
      api.post('/api/v1/service-requests/estimate').set(owner.auth).send(b);
    expectError(
      await post({
        service: minuteService,
        source_language: 'en',
        target_language: 'fr',
        quantity: 1,
      }),
      422,
      'LANGUAGE_PAIR_NOT_SUPPORTED',
    );
    expectError(
      await post({ service: 'no_such_service', source_language: 'ny', quantity: 1 }),
      422,
      'SERVICE_NOT_AVAILABLE',
    );
    const noPrice = await createService();
    await prisma.service_languages.create({
      data: {
        service_id: noPrice.id,
        source_language_id: (await prisma.languages.findUniqueOrThrow({ where: { code: 'ny' } }))
          .id,
      },
    });
    expectError(
      await post({ service: noPrice.code, source_language: 'ny', quantity: 1 }),
      422,
      'PRICE_NOT_AVAILABLE',
    );
    expectError(
      await post({ service: minuteService, source_language: 'ny' }),
      400,
      'VALIDATION_ERROR',
    );
    expectError(
      await post({ service: minuteService, source_language: 'ny', quantity: -1 }),
      400,
      'VALIDATION_ERROR',
    );
    expectError(
      await post({ service: minuteService, source_language: 'ny', quantity: 1, extra: 1 }),
      400,
      'VALIDATION_ERROR',
    );
  });
});

describe('due dates (Prompt B8)', () => {
  const HOUR = 3_600_000;
  const turnaroundHours = async (requestId: string) =>
    await prisma.service_requests.findUniqueOrThrow({
      where: { id: requestId },
      select: { created_at: true, turnaround_options: { select: { hours: true } } },
    });

  it('without a deadline: due_at is created_at + the turnaround hours', async () => {
    const project = (await createProjectApi(owner)).body.id as string;
    const file = await sourceFile(project, owner.id);
    const res = await addRequestApi(owner, project, body({ file_id: file.id }));
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const row = await turnaroundHours(res.body.id as string);
    const standard = new Date(row.created_at.getTime() + row.turnaround_options!.hours * HOUR);
    expect(res.body).toMatchObject({
      due_at: standard.toISOString(),
      standard_due_at: standard.toISOString(),
      deadline_shorter_than_turnaround: false,
    });
  });

  it('a deadline shorter than the turnaround sets the flag, keeps the price and follows a new deadline', async () => {
    const soon = new Date(Date.now() + 2 * HOUR);
    soon.setMilliseconds(0);
    const project = (await createProjectApi(owner, { deadline_at: soon.toISOString() })).body
      .id as string;
    const file = await sourceFile(project, owner.id);
    const res = await addRequestApi(owner, project, body({ file_id: file.id }));
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toMatchObject({
      due_at: soon.toISOString(),
      deadline_shorter_than_turnaround: true,
      line_total: '1000.00',
    });
    expect(new Date(res.body.standard_due_at as string).getTime()).toBeGreaterThan(soon.getTime());
    const id = res.body.id as string;
    const got = await api.get(`/api/v1/service-requests/${id}`).set(owner.auth);
    expect(got.body).toMatchObject({
      due_at: soon.toISOString(),
      deadline_shorter_than_turnaround: true,
    });

    // A later deadline: the request follows it and the flag clears.
    const later = new Date(Date.now() + 60 * 24 * HOUR);
    later.setMilliseconds(0);
    const patched = await api
      .patch(`/api/v1/projects/${project}`)
      .set(owner.auth)
      .send({ deadline_at: later.toISOString() });
    expect(patched.status, JSON.stringify(patched.body)).toBe(200);
    expect((await api.get(`/api/v1/service-requests/${id}`).set(owner.auth)).body).toMatchObject({
      due_at: later.toISOString(),
      deadline_shorter_than_turnaround: false,
    });

    // Removing the deadline: back to the standard due date.
    await api.patch(`/api/v1/projects/${project}`).set(owner.auth).send({ deadline_at: null });
    const after = (await api.get(`/api/v1/service-requests/${id}`).set(owner.auth)).body;
    expect(after.due_at).toBe(after.standard_due_at);
  });
});
