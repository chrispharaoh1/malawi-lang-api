/**
 * English notification templates: npm run db:seed:templates
 *
 * Adds the English email, in_app and sms templates for every notification event in
 * src/services/notification-events.ts. Safe to run again: templates staff edited are never
 * overwritten; untouched ones follow a changed default text (rules in
 * prisma/notification-templates.ts).
 *
 * Chichewa (ny) templates are not included: docs/translations-todo.md lists them for a
 * translator.
 *
 * Variables: {{name}} (the recipient) and {{app_url}} are always available, plus the event's
 * own variables (see NOTIFICATION_EVENTS). Values are HTML-escaped in emails. Links to the
 * website are built from APP_URL by the API.
 */
import 'dotenv/config';
import { PrismaClient } from '@prisma/client';
import { seedNotificationTemplates } from './notification-templates.js';

const prisma = new PrismaClient();

seedNotificationTemplates(prisma)
  .then(({ added, updated, kept, total }) => {
    console.log(
      `Notification templates (English only, ${total}): ${added} added, ${updated} updated to a new default, ${kept} edited by staff and kept.`,
    );
  })
  .catch((err: unknown) => {
    console.error((err as Error).message);
    process.exitCode = 1;
  })
  .finally(() => void prisma.$disconnect());
