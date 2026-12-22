/**
 * DEVELOPMENT ONLY: npm run dev:send-test-email -- someone@example.com
 *
 * Sends one short test email through the configured provider (EMAIL_PROVIDER: log, outbox or
 * smtp; docs/Email_Setup.md) and prints only the result: sent, not sent (log/outbox), or
 * failed with the reason. Never prints the SMTP user, password or any other setting value.
 * Uses no database and no job queue. Refuses to run when NODE_ENV=production.
 */
import 'dotenv/config';
import { z } from 'zod';

if (process.env.NODE_ENV === 'production') {
  console.error(
    'Refusing to run: dev:send-test-email is a development helper, not for production.',
  );
  process.exit(1);
}

const to = process.argv[2]?.trim();
if (!to || !z.email().safeParse(to).success) {
  console.error('Usage: npm run dev:send-test-email -- someone@example.com');
  process.exit(1);
}

// Loaded after the checks above: importing the config validates the whole environment.
const { emailProvider } = await import('../src/config/env.js');
const { mailer } = await import('../src/lib/mailer.js');
const { logger } = await import('../src/lib/logger.js');

const sentAt = new Date().toISOString();
const text = `This is a test email from the Malawi Language Services API (sent ${sentAt}, provider ${emailProvider}). If you received it, email sending works.`;

try {
  const result = await mailer().send({
    to,
    subject: 'Test email from Malawi Language Services',
    text,
    html: `<p>${text}</p>`,
  });
  if (emailProvider === 'smtp') {
    console.log(`sent: provider smtp${result.messageId ? `, message id ${result.messageId}` : ''}`);
  } else {
    const where = emailProvider === 'outbox' ? 'written to ./outbox-dev' : 'written to the log';
    console.log(
      `not sent: EMAIL_PROVIDER=${emailProvider} (${where}). Set EMAIL_PROVIDER=smtp to send.`,
    );
  }
} catch (err) {
  // The smtp mailer already removes the SMTP user and password from its errors.
  const reason = (err instanceof Error ? err.message : String(err)).replace(/\s+/g, ' ');
  console.log(`failed: ${reason.slice(0, 500)}`);
  process.exitCode = 1;
} finally {
  logger.flush();
}
