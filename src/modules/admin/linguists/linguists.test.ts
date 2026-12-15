import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adminGet, adminPatch, idsOf, staffWith } from '../../../../tests/helpers/admin.js';
import { expectError } from '../../../../tests/helpers/auth.js';
import { linguistWith, queuedRequest } from '../../../../tests/helpers/linguists.js';
import { newClient } from '../../../../tests/helpers/projects.js';
import {
  auditCount,
  createUserWithRoles,
  type SignedInUser,
} from '../../../../tests/helpers/staff.js';
import { app } from '../../../app.js';
import { prisma } from '../../../lib/prisma.js';

const api = request(app);

let editor: SignedInUser;
let viewer: SignedInUser;

beforeAll(async () => {
  [editor, viewer] = await Promise.all([
    staffWith(['users:view', 'users:edit']),
    staffWith(['users:view']),
  ]);
});
afterAll(async () => {
  await prisma.$disconnect();
});

const putSkills = (user: SignedInUser, id: string, body: object) =>
  api.put(`/api/v1/admin/linguists/${id}/skills`).set(user.auth).send(body);

describe('skills', () => {
  it('replaces the full list', async () => {
    const linguist = await linguistWith([{ service: 'transcription', language: 'ny' }]);
    const res = await putSkills(editor, linguist.id, {
      skills: [
        {
          service_code: 'translation',
          language_code: 'en',
          level: 'senior',
          rate_override: '15.5',
        },
        { service_code: 'translation', language_code: 'ny' },
      ],
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.skills).toEqual([
      expect.objectContaining({
        service: expect.objectContaining({ code: 'translation' }),
        language: expect.objectContaining({ code: 'en' }),
        level: 'senior',
        rate_override: '15.50',
      }),
      expect.objectContaining({
        language: expect.objectContaining({ code: 'ny' }),
        level: 'standard',
      }),
    ]);
    expect(res.body.warnings).toEqual([]);
    const profile = await prisma.linguist_profiles.findUniqueOrThrow({
      where: { user_id: linguist.id },
      include: { linguist_skills: true },
    });
    expect(profile.linguist_skills).toHaveLength(2);
    expect(await auditCount(linguist.id, 'linguist.skills_replace')).toBe(1);

    expect((await putSkills(editor, linguist.id, { skills: [] })).body.skills).toEqual([]);
  });

  it('validates codes, duplicates and levels', async () => {
    const linguist = await linguistWith([]);
    const unknown = expectError(
      await putSkills(editor, linguist.id, {
        skills: [{ service_code: 'juggling', language_code: 'xx' }],
      }),
      400,
      'VALIDATION_ERROR',
    );
    expect(JSON.stringify(unknown.details)).toContain('juggling');
    for (const body of [
      {
        skills: [
          { service_code: 'transcription', language_code: 'ny' },
          { service_code: 'transcription', language_code: 'ny', level: 'senior' },
        ],
      },
      { skills: [{ service_code: 'transcription', language_code: 'ny', level: 'expert' }] },
      { skills: [{ service_code: 'transcription', language_code: 'ny', rate_override: 'lots' }] },
      { skills: [{ service_code: 'transcription' }] },
      { list: [] },
    ]) {
      expectError(await putSkills(editor, linguist.id, body), 400, 'VALIDATION_ERROR');
    }
    expectError(await putSkills(viewer, linguist.id, { skills: [] }), 403, 'PERMISSION_DENIED');
  });

  it('warns (does not refuse) when a removed skill still has open tasks', async () => {
    const linguist = await linguistWith([
      { service: 'transcription', language: 'ny' },
      { service: 'translation', language: 'en' },
    ]);
    const client = await newClient();
    const { requestId } = await queuedRequest(client.id, 'transcription');
    await prisma.tasks.create({
      data: { service_request_id: requestId, task_type: 'transcribe', assignee_id: linguist.id },
    });
    const res = await putSkills(editor, linguist.id, {
      skills: [{ service_code: 'translation', language_code: 'en' }],
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.warnings).toEqual([
      expect.objectContaining({
        code: 'SKILL_REMOVED_WITH_OPEN_TASKS',
        service: 'transcription',
        language: 'ny',
        open_tasks: 1,
      }),
    ]);
  });
});

describe('suitable_for_task', () => {
  it('keeps only linguists who could be assigned, ranked by availability then workload', async () => {
    // A confidential transcription in Tumbuka (no other test gives tum skills).
    const tum = (extra: Parameters<typeof linguistWith>[1] = {}) =>
      linguistWith([{ service: 'transcription', language: 'tum' }], { ndaSigned: true, ...extra });
    const [free, loaded, busy, away, noNda, wrongLanguage] = await Promise.all([
      tum(),
      tum(),
      tum({ availability: 'busy' }),
      tum({ availability: 'away' }),
      tum({ ndaSigned: false }),
      linguistWith([{ service: 'transcription', language: 'en' }], { ndaSigned: true }),
    ]);
    const client = await newClient();
    const { requestId } = await queuedRequest(client.id, 'transcription', {
      confidential: true,
      source: 'tum',
    });
    const task = await prisma.tasks.create({
      data: { service_request_id: requestId, task_type: 'transcribe' },
      select: { id: true },
    });
    await prisma.tasks.create({
      data: { service_request_id: requestId, task_type: 'proofread', assignee_id: loaded.id },
    });

    const res = await adminGet(viewer, `/linguists?page_size=100&suitable_for_task=${task.id}`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const ids = idsOf(res.body.results);
    // Available with no work, then available with one open task, then busy.
    expect(ids.filter((id) => [free.id, loaded.id, busy.id].includes(id))).toEqual([
      free.id,
      loaded.id,
      busy.id,
    ]);
    for (const excluded of [away, noNda, wrongLanguage]) expect(ids).not.toContain(excluded.id);
    const busyRow = (res.body.results as { id: string; suitability: object }[]).find(
      (r) => r.id === busy.id,
    );
    expect(busyRow?.suitability).toMatchObject({ warnings: ['LINGUIST_BUSY'] });
    expect(res.body.results[0].suitability.rank).toBe(1);

    // Whoever ranks first can really be assigned.
    const assigner = await staffWith(['tasks:assign', 'tasks:view']);
    const assigned = await api
      .post(`/api/v1/admin/tasks/${task.id}/assign`)
      .set(assigner.auth)
      .send({ assignee_id: free.id });
    expect(assigned.status, JSON.stringify(assigned.body)).toBe(200);
  });

  it('gives staff for staff-only tasks; rejects unknown tasks and a bad id', async () => {
    const client = await newClient();
    const { requestId } = await queuedRequest(client.id, 'transcription');
    const intake = await prisma.tasks.create({
      data: { service_request_id: requestId, task_type: 'intake_check' },
      select: { id: true },
    });
    // A staff step is suggested to staff (Prompt B4), not refused as VALIDATION_ERROR.
    const staff = await adminGet(viewer, `/linguists?suitable_for_task=${intake.id}`);
    expect(staff.status).toBe(200);
    expect(
      (staff.body.results as { candidate_type: string }[]).every(
        (c) => c.candidate_type === 'staff',
      ),
    ).toBe(true);
    expectError(
      await adminGet(viewer, '/linguists?suitable_for_task=00000000-0000-4000-8000-000000000000'),
      404,
      'NOT_FOUND',
    );
    expectError(
      await adminGet(viewer, '/linguists?suitable_for_task=nope'),
      400,
      'VALIDATION_ERROR',
    );
    const outsider = await staffWith(['tasks:view']);
    expectError(
      await adminGet(outsider, `/linguists?suitable_for_task=${intake.id}`),
      403,
      'PERMISSION_DENIED',
    );
  });
});

describe('listing, detail and editing', () => {
  it('filters by service, language, tier, availability and search, with open task counts', async () => {
    const senior = await linguistWith([{ service: 'voice_over', language: 'ny' }], {
      tier: 'senior',
      availability: 'busy',
    });
    const other = await linguistWith([{ service: 'voice_over', language: 'en' }]);
    const client = await newClient();
    const { requestId } = await queuedRequest(client.id, 'voice_over');
    await prisma.tasks.createMany({
      data: [
        { service_request_id: requestId, task_type: 'record', assignee_id: senior.id },
        { service_request_id: requestId, task_type: 'edit_audio', assignee_id: senior.id },
        {
          service_request_id: requestId,
          task_type: 'script_check',
          assignee_id: senior.id,
          status: 'approved',
        },
      ],
    });
    const query = (q: string) => adminGet(viewer, `/linguists?page_size=100&${q}`);
    const both = idsOf((await query('service=voice_over')).body.results);
    expect(both).toEqual(expect.arrayContaining([senior.id, other.id]));
    const bySenior = idsOf(
      (await query('service=voice_over&language=ny&tier=senior')).body.results,
    );
    expect(bySenior).toContain(senior.id);
    expect(bySenior).not.toContain(other.id);
    const busy = await query(`availability=busy&q=${encodeURIComponent(senior.email)}`);
    expect(busy.body.results).toEqual([
      expect.objectContaining({
        id: senior.id,
        tier: 'senior',
        availability: 'busy',
        open_tasks: 2,
        quality_score: '0.00',
        tasks_completed: 0,
        skills: [expect.objectContaining({ level: 'standard' })],
      }),
    ]);
    for (const q of ['tier=master', 'availability=asleep', 'sort=quality']) {
      expectError(await adminGet(viewer, `/linguists?${q}`), 400, 'VALIDATION_ERROR');
    }

    const detail = await adminGet(viewer, `/linguists/${senior.id}`);
    expect(detail.status, JSON.stringify(detail.body)).toBe(200);
    expect(detail.body.open_task_list).toHaveLength(2);
    expect(detail.body.recent_tasks).toHaveLength(1);
    expect(detail.body.internal_notes).toEqual([]);
    // Staff accounts are not linguists.
    expectError(await adminGet(viewer, `/linguists/${editor.id}`), 404, 'NOT_FOUND');
  });

  it('edits tier, availability, NDA and notes', async () => {
    const linguist = await linguistWith([]);
    const res = await adminPatch(editor, `/linguists/${linguist.id}`, {
      tier: 'reviewer',
      availability: 'away',
      nda_signed_at: '2026-11-01T09:00:00+02:00',
      contract_ref: 'C-2026-14',
      bio: 'Chichewa voice and transcription',
      notes: 'Prefers morning work',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({
      tier: 'reviewer',
      availability: 'away',
      nda_signed: true,
      profile: { contract_ref: 'C-2026-14', notes: 'Prefers morning work' },
    });
    expect(await auditCount(linguist.id, 'linguist.update')).toBe(1);
    for (const body of [{}, { tier: 'master' }, { availability: 'asleep' }, { quality_score: 5 }]) {
      expectError(
        await adminPatch(editor, `/linguists/${linguist.id}`, body),
        400,
        'VALIDATION_ERROR',
      );
    }
    expectError(
      await adminPatch(viewer, `/linguists/${linguist.id}`, { tier: 'senior' }),
      403,
      'PERMISSION_DENIED',
    );
  });

  it('creates a profile for a linguist who has none yet ("away")', async () => {
    const bare = await createUserWithRoles(['linguist'], 'linguist');
    const res = await putSkills(editor, bare.id, {
      skills: [{ service_code: 'subtitling', language_code: 'en' }],
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const profile = await prisma.linguist_profiles.findUniqueOrThrow({
      where: { user_id: bare.id },
    });
    expect(profile.availability).toBe('away');
  });

  it('shows a narrower scope only active linguists', async () => {
    const team = await staffWith(['users:view'], 'team');
    const active = await linguistWith([]);
    const suspended = await linguistWith([]);
    await prisma.users.update({ where: { id: suspended.id }, data: { status: 'suspended' } });
    expect((await adminGet(team, `/linguists/${active.id}`)).status).toBe(200);
    expectError(await adminGet(team, `/linguists/${suspended.id}`), 404, 'NOT_FOUND');
    expect((await adminGet(editor, `/linguists/${suspended.id}`)).status).toBe(200);
  });
});
