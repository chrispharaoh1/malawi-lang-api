/**
 * English notification templates: npm run db:seed:templates
 *
 * Adds email, in_app and sms templates (version 1, English) for every notification event in
 * src/services/notification-events.ts. Safe to run twice: a template that already exists
 * (same code, channel, language and version) is left exactly as it is, so edits made later
 * are never overwritten. To change wording, add a new version (the highest active version is
 * used).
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
  .then(({ added, total }) => {
    console.log(
      `Notification templates: ${added} added, ${total - added} already there (English only).`,
    );
  })
  .catch((err: unknown) => {
    console.error((err as Error).message);
    process.exitCode = 1;
  })
  .finally(() => void prisma.$disconnect());
