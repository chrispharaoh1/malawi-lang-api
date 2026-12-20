import { afterAll, describe, expect, it } from 'vitest';
import { seedDemoAccounts } from '../../prisma/seed-demo-accounts.js';
import { DELIVERY_TITLES } from '../../prisma/seed-demo-delivery.js';
import { speechLikeSamples } from '../../prisma/seed-demo-review.js';
import { prisma } from '../../src/lib/prisma.js';
import { notificationsSettled } from '../../src/services/notification.service.js';

/*
 * The demo seed (npm run db:seed:demo) is idempotent and deterministic: a second run creates
 * nothing and leaves ids and statuses as they were. It writes the demo accounts and projects
 * into the test database once (they are found by email and title afterwards).
 */

afterAll(async () => {
  await notificationsSettled();
  await prisma.$disconnect();
});

const ids = async (table: 'services' | 'languages') =>
  new Map(
    (table === 'services'
      ? await prisma.services.findMany({ select: { id: true, code: true } })
      : await prisma.languages.findMany({ select: { id: true, code: true } })
    ).map((r) => [r.code, r.id]),
  );

/** The demo client's projects: title -> id and status. */
async function clientProjects() {
  const client = await prisma.users.findUniqueOrThrow({
    where: { email: 'client.demo@example.com' },
    select: { id: true },
  });
  const rows = await prisma.projects.findMany({
    where: { client_user_id: client.id, title: { startsWith: '[DEMO]' } },
    select: { id: true, title: true, status: true },
    orderBy: { title: 'asc' },
  });
  return rows;
}

describe('demo seed', () => {
  it('runs twice without creating anything the second time', { timeout: 120_000 }, async () => {
    const [services, languages] = await Promise.all([ids('services'), ids('languages')]);
    await seedDemoAccounts(prisma, services, languages);
    const before = await clientProjects();

    const second = await seedDemoAccounts(prisma, services, languages);
    expect(second.filter((r) => Number(r.inserted) !== 0)).toEqual([]);
    expect(await clientProjects()).toEqual(before);

    // The individual client has a project in every state the portal shows.
    const statuses = new Set(before.map((p) => p.status));
    for (const state of [
      'draft',
      'submitted',
      'quote_sent',
      'awaiting_payment',
      'in_progress',
      'delivered',
      'completed',
    ]) {
      expect(statuses, state).toContain(state);
    }
  });

  it('has subtitles and a transcript in review, and returned work with two line comments', async () => {
    const reviewed = await prisma.tasks.findMany({
      where: {
        service_requests: { projects: { title: { startsWith: '[DEMO] Review:' } } },
        task_type: { in: ['subtitle_timing', 'transcribe'] },
        status: { in: ['submitted', 'returned'] },
      },
      select: {
        id: true,
        task_type: true,
        status: true,
        users: { select: { email: true } },
        service_requests: {
          select: {
            files: { select: { size_bytes: true, quality_flags: true } },
            subtitle_tracks: { select: { _count: { select: { subtitle_cues: true } } } },
          },
        },
      },
    });
    const byKey = new Map(reviewed.map((t) => [`${t.task_type}:${t.status}`, t]));
    expect([...byKey.keys()].sort()).toEqual(
      ['subtitle_timing:returned', 'subtitle_timing:submitted', 'transcribe:submitted'].sort(),
    );

    const subtitles = byKey.get('subtitle_timing:submitted')!;
    expect(subtitles.users?.email).toBe('translator.demo@example.com');
    const cues = subtitles.service_requests.subtitle_tracks[0]._count.subtitle_cues;
    expect(cues).toBeGreaterThanOrEqual(8);
    expect(cues).toBeLessThanOrEqual(12);
    const file = subtitles.service_requests.files!;
    expect(Number(file.size_bytes)).toBeLessThan(1024 * 1024);
    expect(file.quality_flags).toMatchObject({ waveform: { status: 'ready' } });

    const returned = byKey.get('subtitle_timing:returned')!;
    expect(returned.users?.email).toBe('translator.demo@example.com');
    const review = await prisma.quality_reviews.findFirstOrThrow({
      where: { task_id: returned.id },
    });
    const parsed = JSON.parse(review.comments!) as { reason: string; comments: unknown[] };
    expect(parsed.reason).toBeTruthy();
    expect(parsed.comments).toHaveLength(2);
  });

  it('has the four delivery orders, each with its deliverable, and a file for every delivered request', async () => {
    const rows = await prisma.service_requests.findMany({
      where: { projects: { title: { startsWith: '[DEMO] Delivery:' } } },
      select: {
        status: true,
        projects: { select: { title: true } },
        tasks: { select: { task_type: true, status: true }, orderBy: { sequence: 'asc' } },
        deliverables: { select: { status: true, version: true } },
      },
    });
    const byTitle = new Map(rows.map((r) => [r.projects.title, r]));
    const ready = byTitle.get(DELIVERY_TITLES.ready)!;
    expect(ready.status).toBe('in_progress');
    expect(ready.tasks.map((t) => `${t.task_type}:${t.status}`)).toEqual([
      'intake_check:approved',
      'transcribe:approved',
      'qa_review:approved',
      'deliver:queued',
    ]);
    expect(ready.deliverables).toEqual([{ status: 'draft', version: 1 }]);
    expect(byTitle.get(DELIVERY_TITLES.delivered)).toMatchObject({
      status: 'delivered',
      deliverables: [{ status: 'delivered', version: 1 }],
    });
    const revision = byTitle.get(DELIVERY_TITLES.revision)!;
    expect(revision.status).toBe('revision_requested');
    expect(revision.tasks.map((t) => t.status)).toEqual([
      'approved',
      'returned',
      'queued',
      'queued',
    ]);
    expect(byTitle.get(DELIVERY_TITLES.approved)).toMatchObject({
      status: 'completed',
      deliverables: [{ status: 'approved', version: 1 }],
    });
    expect(
      await prisma.revision_requests.count({
        where: {
          status: 'open',
          deliverables: {
            service_requests: { projects: { title: DELIVERY_TITLES.revision } },
          },
        },
      }),
    ).toBe(1);

    // Every delivered request of a demo client has a delivered deliverable with a file.
    const missing = await prisma.service_requests.count({
      where: {
        status: 'delivered',
        projects: {
          users_projects_client_user_idTousers: { email: { endsWith: '.demo@example.com' } },
        },
        deliverables: { none: { status: 'delivered' } },
      },
    });
    expect(missing).toBe(0);

    // B7: the client has the "deliverable ready" notification of the waiting delivery, with
    // the staff message the client page shows.
    const waiting = await prisma.deliverables.findFirstOrThrow({
      where: { service_requests: { projects: { title: DELIVERY_TITLES.delivered } } },
      select: {
        id: true,
        service_requests: { select: { projects: { select: { client_user_id: true } } } },
      },
    });
    const readyNotes = await prisma.notifications.findMany({
      where: {
        user_id: waiting.service_requests.projects.client_user_id,
        event_type: 'deliverable_ready',
        entity_id: waiting.id,
      },
      select: { entity_type: true, data: true },
    });
    expect(readyNotes).toHaveLength(1);
    expect(readyNotes[0].entity_type).toBe('deliverable');
    expect(readyNotes[0].data).toMatchObject({
      delivery_message: expect.stringContaining('transcript'),
    });
  });

  it("assigns officer.demo to the individual client's demo projects only (Prompt B8)", async () => {
    const [officer, client, orgClient] = await Promise.all(
      ['officer', 'client', 'orgclient'].map((k) =>
        prisma.users.findUniqueOrThrow({ where: { email: `${k}.demo@example.com` } }),
      ),
    );
    const officerOf = (clientId: string) =>
      prisma.projects.count({
        where: {
          client_user_id: clientId,
          title: { startsWith: '[DEMO]' },
          project_officers: { some: { user_id: officer.id } },
        },
      });
    expect(await officerOf(client.id)).toBeGreaterThan(0);
    expect(await officerOf(orgClient.id)).toBe(0);
    // Every demo request has a due date.
    expect(
      await prisma.service_requests.count({
        where: { due_at: null, projects: { title: { startsWith: '[DEMO]' } } },
      }),
    ).toBe(0);
  });

  it('has a Chichewa subtitle task whose approved transcript can be imported (Prompt B8)', async () => {
    const task = await prisma.tasks.findFirstOrThrow({
      where: {
        task_type: 'subtitle_timing',
        service_requests: { projects: { title: { startsWith: '[DEMO] Subtitles: import' } } },
      },
      select: {
        status: true,
        users: { select: { email: true } },
        service_requests: {
          select: {
            target_language_id: true,
            subtitle_tracks: { select: { id: true } },
            transcripts: { select: { _count: { select: { transcript_segments: true } } } },
            tasks: { where: { task_type: 'transcribe' }, select: { status: true } },
          },
        },
      },
    });
    expect(task.status).toBe('in_progress');
    expect(task.users?.email).toBe('translator.demo@example.com');
    const request = task.service_requests;
    expect(request.target_language_id).toBeNull();
    expect(request.subtitle_tracks).toEqual([]);
    expect(request.tasks).toEqual([{ status: 'approved' }]);
    expect(request.transcripts[0]._count.transcript_segments).toBe(7);
  });

  it('makes the same clip on every run', () => {
    const a = speechLikeSamples([[0, 1000]], 7);
    const b = speechLikeSamples([[0, 1000]], 7);
    expect(Buffer.from(a.buffer).equals(Buffer.from(b.buffer))).toBe(true);
    expect(a.some((v) => v !== 0)).toBe(true);
  });
});
