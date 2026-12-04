import { randomUUID } from 'node:crypto';
import { prisma } from '../../src/lib/prisma.js';
import { settingsService } from '../../src/services/settings.service.js';
import { sourceFile } from './projects.js';
import { createUserWithRoles, type SignedInUser } from './staff.js';

/** The four seeded services (docs/schema.sql) and their default pipelines' task types. */
export const PIPELINES = {
  transcription: ['intake_check', 'transcribe', 'proofread', 'qa_review', 'deliver'],
  translation: ['intake_check', 'translate', 'proofread', 'qa_review', 'deliver'],
  subtitling: [
    'intake_check',
    'transcribe',
    'subtitle_timing',
    'proofread',
    'qa_review',
    'deliver',
  ],
  voice_over: ['intake_check', 'script_check', 'record', 'edit_audio', 'qa_review', 'deliver'],
} as const;
export type SeededService = keyof typeof PIPELINES;

const ids = new Map<string, string>();
async function idOf(table: 'services' | 'languages', code: string): Promise<string> {
  const key = `${table}:${code}`;
  if (!ids.has(key)) {
    const row =
      table === 'services'
        ? await prisma.services.findUniqueOrThrow({ where: { code }, select: { id: true } })
        : await prisma.languages.findUniqueOrThrow({ where: { code }, select: { id: true } });
    ids.set(key, row.id);
  }
  return ids.get(key)!;
}

/**
 * A paid (queued) request of a seeded service, written directly to the database: 10 units
 * at 100 MWK, on a file "interview.mp3" of 600 seconds. Source ny; target en for translation
 * and subtitling.
 */
export async function queuedRequest(
  clientId: string,
  service: SeededService,
  options: {
    dueAt?: Date | null;
    confidential?: boolean;
    status?: string;
    source?: string;
    target?: string | null;
  } = {},
) {
  const serviceRow = await prisma.services.findUniqueOrThrow({
    where: { code: service },
    select: { id: true, unit: true },
  });
  const project = await prisma.projects.create({
    data: {
      client_user_id: clientId,
      title: `Tasks ${randomUUID().slice(0, 8)}`,
      status: options.status ?? 'queued',
      is_confidential: options.confidential ?? false,
      currency: 'MWK',
      total_amount: 1000,
    },
    select: { id: true },
  });
  const file = await sourceFile(project.id, clientId, { durationSeconds: '600' });
  const target =
    options.target !== undefined
      ? options.target
      : service === 'translation' || service === 'subtitling'
        ? 'en'
        : null;
  const request = await prisma.service_requests.create({
    data: {
      project_id: project.id,
      service_id: serviceRow.id,
      file_id: file.id,
      source_language_id: await idOf('languages', options.source ?? 'ny'),
      target_language_id: target ? await idOf('languages', target) : null,
      status: options.status ?? 'queued',
      quantity: 10,
      unit: serviceRow.unit,
      unit_price: 100,
      line_total: 1000,
      currency: 'MWK',
      due_at: options.dueAt === undefined ? null : options.dueAt,
    },
    select: { id: true },
  });
  return { projectId: project.id, requestId: request.id, fileId: file.id };
}

export interface Skill {
  service: SeededService;
  language: string;
  level?: string;
  rate?: string | null;
}

/** An active, signed-in linguist with a profile and skills. */
export async function linguistWith(
  skills: readonly Skill[],
  profile: { availability?: string; ndaSigned?: boolean; tier?: string } = {},
): Promise<SignedInUser> {
  const user = await createUserWithRoles(['linguist'], 'linguist');
  const created = await prisma.linguist_profiles.create({
    data: {
      user_id: user.id,
      availability: profile.availability ?? 'available',
      tier: profile.tier ?? 'standard',
      nda_signed_at: profile.ndaSigned ? new Date() : null,
    },
    select: { id: true },
  });
  for (const s of skills) {
    await prisma.linguist_skills.create({
      data: {
        linguist_id: created.id,
        service_id: await idOf('services', s.service),
        language_id: await idOf('languages', s.language),
        level: s.level ?? 'standard',
        rate_override: s.rate ?? null,
      },
    });
  }
  return user;
}

/** Sets a setting for the test (JSON value), clearing the settings cache. */
export async function setSetting(key: string, value: unknown): Promise<void> {
  await prisma.settings.upsert({
    where: { setting_key: key },
    create: { setting_key: key, value: value as object, category: key.split('.')[0] },
    update: { value: value as object },
  });
  settingsService.clearCache();
}

export async function clearSetting(key: string): Promise<void> {
  await prisma.settings.deleteMany({ where: { setting_key: key } });
  settingsService.clearCache();
}
