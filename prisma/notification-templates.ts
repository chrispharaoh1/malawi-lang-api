/**
 * The idempotent seeder for the English notification templates. Used by
 * prisma/seed-templates.ts (npm run db:seed:templates) and by the tests. The template text
 * itself lives in src/services/notification-template-defaults.ts (the API restores it with
 * POST /admin/notification-templates/{id}/reset).
 *
 * Safe to run again at any time ("only insert missing", plus updates of untouched defaults):
 *  - no template yet for (code, channel, en): added;
 *  - the current template already has the default text: left alone;
 *  - staff edited it (its latest history entry is a create or an edit): left alone, never
 *    overwritten, whatever the defaults say;
 *  - otherwise (never edited, or reset to the default, and the default text has changed since):
 *    updated in place to the new default, with a "seed" history entry.
 * is_active is never changed. Chichewa (ny) templates are never seeded: staff type them.
 */
import type { PrismaClient } from '@prisma/client';
import { checkVariables, templatesToSeed } from '../src/services/notification-template-defaults.js';
import { templateVariables } from '../src/services/template.service.js';

export {
  checkVariables,
  templatesToSeed,
  type SeedTemplate,
} from '../src/services/notification-template-defaults.js';

export interface SeedResult {
  added: number;
  updated: number;
  /** Edited by staff, so left as they are. */
  kept: number;
  total: number;
}

const EDITED_ACTIONS = new Set(['create', 'edit']);

export async function seedNotificationTemplates(prisma: PrismaClient): Promise<SeedResult> {
  const templates = templatesToSeed();
  checkVariables(templates);
  const english = await prisma.languages.findUnique({
    where: { code: 'en' },
    select: { id: true },
  });
  if (!english) throw new Error('Language "en" not found; run the schema seed first.');

  const result: SeedResult = { added: 0, updated: 0, kept: 0, total: templates.length };
  for (const t of templates) {
    const variables = templateVariables(`${t.subject ?? ''} ${t.body}`);
    const current = await prisma.notification_templates.findFirst({
      where: { code: t.code, channel: t.channel, language_id: english.id },
      orderBy: { version: 'desc' },
      select: { id: true, version: true, subject: true, body: true, is_active: true },
    });
    if (!current) {
      await prisma.notification_templates.create({
        data: {
          code: t.code,
          channel: t.channel,
          language_id: english.id,
          version: t.version,
          subject: t.subject,
          body: t.body,
          variables,
          is_active: true,
        },
      });
      result.added += 1;
      continue;
    }
    if (current.subject === t.subject && current.body === t.body) continue;

    const history = await prisma.notification_template_history.findMany({
      where: { template_id: current.id },
      orderBy: { changed_at: 'desc' },
      select: { action: true },
      take: 1,
    });
    if (history[0] && EDITED_ACTIONS.has(history[0].action)) {
      result.kept += 1;
      continue;
    }

    const version = Math.max(current.version + 1, t.version);
    await prisma.$transaction(async (tx) => {
      if (!history[0]) {
        // Keep the text from before the first change.
        await tx.notification_template_history.create({
          data: {
            template_id: current.id,
            version: current.version,
            action: 'original',
            subject: current.subject,
            body: current.body,
            is_active: current.is_active,
          },
        });
      }
      await tx.notification_templates.update({
        where: { id: current.id },
        data: { subject: t.subject, body: t.body, variables, version, updated_at: new Date() },
      });
      await tx.notification_template_history.create({
        data: {
          template_id: current.id,
          version,
          action: 'seed',
          subject: t.subject,
          body: t.body,
          is_active: current.is_active,
          changed_fields: ['subject', 'body'],
        },
      });
    });
    result.updated += 1;
  }
  return result;
}
