import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import nodemailer from 'nodemailer';
import { env, isProduction } from '../config/env.js';
import { logger } from './logger.js';

/*
 * Email sending (Nodemailer).
 *  - SMTP_HOST set: real SMTP (SMTP_PORT, SMTP_USER, SMTP_PASSWORD, SMTP_SECURE, MAIL_FROM).
 *  - Not set, outside production: each email is written as a readable .eml file into
 *    ./outbox-dev (open it with any mail program). Only the recipient and subject are logged.
 *  - Not set in production: sending fails with a clear error.
 * Bodies are never logged or stored.
 */

export interface MailMessage {
  to: string;
  subject: string;
  html: string;
  text: string;
}

export interface Mailer {
  readonly name: string;
  send(message: MailMessage): Promise<{ messageId: string | null }>;
}

export const OUTBOX_DIR = resolve('outbox-dev');

const from = () => env.MAIL_FROM ?? 'Malawi Language Services <no-reply@localhost>';

function smtpMailer(): Mailer {
  const transport = nodemailer.createTransport({
    host: env.SMTP_HOST,
    port: env.SMTP_PORT ?? (env.SMTP_SECURE ? 465 : 587),
    secure: env.SMTP_SECURE ?? false,
    ...(env.SMTP_USER && { auth: { user: env.SMTP_USER, pass: env.SMTP_PASSWORD ?? '' } }),
  });
  return {
    name: 'smtp',
    async send(message) {
      const info = await transport.sendMail({ from: from(), ...message });
      return { messageId: info.messageId ?? null };
    },
  };
}

/** Development: renders the message and writes it to ./outbox-dev/<time>-<id>.eml. */
export function outboxMailer(dir = OUTBOX_DIR): Mailer {
  const transport = nodemailer.createTransport({
    streamTransport: true,
    buffer: true,
    newline: 'windows',
  });
  return {
    name: 'outbox-dev',
    async send(message) {
      const info = await transport.sendMail({ from: from(), ...message });
      await mkdir(dir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const file = join(dir, `${stamp}-${randomUUID().slice(0, 8)}.eml`);
      await writeFile(file, info.message as Buffer);
      logger.info(
        { event: 'mail.outbox', to: message.to, subject: message.subject, file },
        'Email written to outbox-dev (not sent)',
      );
      return { messageId: info.messageId ?? null };
    },
  };
}

const notConfigured: Mailer = {
  name: 'none',
  send() {
    return Promise.reject(
      new Error('Email is not configured: set SMTP_HOST (and SMTP_* settings)'),
    );
  },
};

let override: Mailer | null = null;
let cached: Mailer | null = null;

/** Tests only: replace the mailer (pass null to restore). */
export function setMailerForTests(mailer: Mailer | null): void {
  override = mailer;
}

export function mailer(): Mailer {
  if (override) return override;
  cached ??= env.SMTP_HOST ? smtpMailer() : isProduction ? notConfigured : outboxMailer();
  return cached;
}
