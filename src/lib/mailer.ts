import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import nodemailer from 'nodemailer';
import { maskEmail } from '../common/mask.js';
import { emailProvider, env, parseMailFrom } from '../config/env.js';
import { logger } from './logger.js';

/*
 * Email sending (Nodemailer), chosen by EMAIL_PROVIDER (docs/Email_Setup.md):
 *  - log (default outside production): sends nothing; logs the masked recipient and the
 *    subject only.
 *  - outbox (development): sends nothing; writes each email as a readable .eml file into
 *    ./outbox-dev (open it with any mail program to click its links).
 *  - smtp: real sending with SMTP_HOST, SMTP_PORT, SMTP_SECURE, SMTP_USER, SMTP_PASSWORD,
 *    MAIL_FROM and MAIL_FROM_NAME. Production refuses to start without it (src/config/env.ts).
 * Bodies are never logged or stored. Send errors never carry the SMTP user or password.
 * Retries are the job queue's (send-email: src/jobs/queues.ts), not the mailer's.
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

export type EmailProvider = 'log' | 'outbox' | 'smtp';

export interface MailConfig {
  provider: EmailProvider;
  host?: string;
  port?: number;
  secure?: boolean;
  user?: string;
  password?: string;
  /** MAIL_FROM: an address, or "Name <address>". */
  from?: string;
  fromName?: string;
}

export function mailConfigFromEnv(): MailConfig {
  return {
    provider: emailProvider,
    host: env.SMTP_HOST,
    port: env.SMTP_PORT,
    secure: env.SMTP_SECURE,
    user: env.SMTP_USER,
    password: env.SMTP_PASSWORD,
    from: env.MAIL_FROM,
    fromName: env.MAIL_FROM_NAME,
  };
}

const DEFAULT_FROM = { name: 'Malawi Language Services', address: 'no-reply@localhost' };

/** The From header: MAIL_FROM_NAME + MAIL_FROM, or MAIL_FROM as written, or a local default. */
export function fromAddress(config: Pick<MailConfig, 'from' | 'fromName'>): {
  name: string;
  address: string;
} {
  const parsed = config.from ? parseMailFrom(config.from) : null;
  if (!parsed) return DEFAULT_FROM;
  return { name: config.fromName ?? parsed.name ?? DEFAULT_FROM.name, address: parsed.address };
}

/** Removes the given secret values (SMTP user and password) from an error message. */
export function scrubSecrets(message: string, secrets: readonly (string | undefined)[]): string {
  let out = message;
  for (const secret of secrets) {
    if (secret && secret.length >= 3) out = out.split(secret).join('[redacted]');
  }
  return out;
}

type CreateTransport = (options: Record<string, unknown>) => {
  sendMail(mail: Record<string, unknown>): Promise<{ messageId?: string; message?: unknown }>;
};

const defaultCreateTransport = nodemailer.createTransport as unknown as CreateTransport;

function smtpMailer(config: MailConfig, createTransport: CreateTransport): Mailer {
  const transport = createTransport({
    host: config.host,
    port: config.port ?? (config.secure ? 465 : 587),
    secure: config.secure ?? false,
    ...(config.user && { auth: { user: config.user, pass: config.password ?? '' } }),
    // Fail (and let the queue retry) instead of hanging on an unreachable server.
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 30_000,
  });
  const from = fromAddress(config);
  return {
    name: 'smtp',
    async send(message) {
      try {
        const info = await transport.sendMail({
          from,
          to: message.to,
          subject: message.subject,
          text: message.text,
          html: message.html,
        });
        return { messageId: info.messageId ?? null };
      } catch (err) {
        const code = (err as { code?: unknown }).code;
        const text = err instanceof Error ? err.message : String(err);
        // No `cause` on purpose: the original error may carry the SMTP user or password.
        // eslint-disable-next-line preserve-caught-error
        throw new Error(
          scrubSecrets(`${typeof code === 'string' ? `${code}: ` : ''}${text}`, [
            config.password,
            config.user,
          ]),
        );
      }
    },
  };
}

/** Development default: sends nothing; logs the masked recipient, the subject and sizes. */
function logMailer(): Mailer {
  return {
    name: 'log',
    send(message) {
      logger.info(
        {
          event: 'mail.log',
          to: maskEmail(message.to),
          subject: message.subject,
          text_chars: message.text.length,
        },
        'Email not sent (EMAIL_PROVIDER=log)',
      );
      return Promise.resolve({ messageId: null });
    },
  };
}

/** Development: renders the message and writes it to ./outbox-dev/<time>-<id>.eml. */
export function outboxMailer(dir = OUTBOX_DIR, config: Partial<MailConfig> = {}): Mailer {
  const transport = nodemailer.createTransport({
    streamTransport: true,
    buffer: true,
    newline: 'windows',
  });
  const from = fromAddress(config);
  return {
    name: 'outbox-dev',
    async send(message) {
      const info = await transport.sendMail({ from, ...message });
      await mkdir(dir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const file = join(dir, `${stamp}-${randomUUID().slice(0, 8)}.eml`);
      await writeFile(file, info.message as Buffer);
      logger.info(
        { event: 'mail.outbox', to: maskEmail(message.to), subject: message.subject, file },
        'Email written to outbox-dev (not sent)',
      );
      return { messageId: info.messageId ?? null };
    },
  };
}

/** Builds the mailer for a configuration (tests pass their own transport factory). */
export function createMailer(
  config: MailConfig,
  deps: { createTransport?: CreateTransport; outboxDir?: string } = {},
): Mailer {
  switch (config.provider) {
    case 'smtp':
      return smtpMailer(config, deps.createTransport ?? defaultCreateTransport);
    case 'outbox':
      return outboxMailer(deps.outboxDir, config);
    case 'log':
      return logMailer();
  }
}

let override: Mailer | null = null;
let cached: Mailer | null = null;

/** Tests only: replace the mailer (pass null to restore). */
export function setMailerForTests(mailer: Mailer | null): void {
  override = mailer;
}

export function mailer(): Mailer {
  if (override) return override;
  if (!cached) {
    const config = mailConfigFromEnv();
    if (config.provider !== 'smtp' && config.host) {
      logger.warn(
        { event: 'mail.not_sending', provider: config.provider },
        'SMTP_HOST is set but EMAIL_PROVIDER is not smtp: emails are not sent',
      );
    }
    cached = createMailer(config);
  }
  return cached;
}
