import { afterAll, describe, expect, it } from 'vitest';
import { seedDemoAccounts } from '../../prisma/seed-demo-accounts.js';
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

  it('makes the same clip on every run', () => {
    const a = speechLikeSamples([[0, 1000]], 7);
    const b = speechLikeSamples([[0, 1000]], 7);
    expect(Buffer.from(a.buffer).equals(Buffer.from(b.buffer))).toBe(true);
    expect(a.some((v) => v !== 0)).toBe(true);
  });
});
