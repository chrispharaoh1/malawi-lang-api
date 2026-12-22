import { mkdtemp, readdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { logger } from './logger.js';
import {
  createMailer,
  fromAddress,
  mailer,
  scrubSecrets,
  type MailConfig,
  type MailMessage,
} from './mailer.js';

const PASSWORD = 'app-password-Zq81xWv93';
const USER = 'sender.account@example-mail.test';

const smtpConfig: MailConfig = {
  provider: 'smtp',
  host: 'smtp.example-mail.test',
  port: 587,
  secure: false,
  user: USER,
  password: PASSWORD,
  from: 'no-reply@example-langs.mw',
  fromName: 'Malawi Language Services',
};

const message: MailMessage = {
  to: 'jane.banda@example.mw',
  subject: 'Verify your email address',
  text: 'Open http://localhost:3000/verify-email?token=one-time-abc',
  html: '<p>Open <a href="http://localhost:3000/verify-email?token=one-time-abc">link</a></p>',
};

/** A fake Nodemailer transport factory that records what it was given. */
function fakeTransport(result: () => Promise<{ messageId?: string }>) {
  const sendMail = vi.fn((_mail: Record<string, unknown>) => result());
  const createTransport = vi.fn((_options: Record<string, unknown>) => ({ sendMail }));
  return { createTransport, sendMail };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('mailer providers', () => {
  it('"log" sends nothing and logs only the masked recipient and subject', async () => {
    const transport = fakeTransport(() => Promise.resolve({ messageId: 'x' }));
    const info = vi.spyOn(logger, 'info').mockImplementation(() => undefined);
    const log = createMailer(
      { ...smtpConfig, provider: 'log' },
      { createTransport: transport.createTransport },
    );

    expect(log.name).toBe('log');
    expect(await log.send(message)).toEqual({ messageId: null });
    expect(transport.createTransport).not.toHaveBeenCalled();
    expect(transport.sendMail).not.toHaveBeenCalled();

    const logged = JSON.stringify(info.mock.calls);
    expect(logged).toContain('ja***@example.mw');
    expect(logged).toContain('Verify your email address');
    for (const hidden of ['jane.banda@', 'one-time-abc', PASSWORD, USER]) {
      expect(logged).not.toContain(hidden);
    }
  });

  it('tests run with the "log" provider (never real sending)', () => {
    expect(mailer().name).toBe('log');
  });

  it('"smtp" calls the transport with the server settings and the message fields', async () => {
    const transport = fakeTransport(() => Promise.resolve({ messageId: '<m1@example>' }));
    const smtp = createMailer(smtpConfig, { createTransport: transport.createTransport });

    expect(smtp.name).toBe('smtp');
    expect(await smtp.send(message)).toEqual({ messageId: '<m1@example>' });
    expect(transport.createTransport).toHaveBeenCalledTimes(1);
    expect(transport.createTransport.mock.calls[0][0]).toMatchObject({
      host: 'smtp.example-mail.test',
      port: 587,
      secure: false,
      auth: { user: USER, pass: PASSWORD },
    });
    expect(transport.sendMail).toHaveBeenCalledWith({
      from: { name: 'Malawi Language Services', address: 'no-reply@example-langs.mw' },
      to: message.to,
      subject: message.subject,
      text: message.text,
      html: message.html,
    });
  });

  it('"smtp" defaults the port from SMTP_SECURE and leaves auth out without a user', () => {
    const transport = fakeTransport(() => Promise.resolve({}));
    const base = { ...smtpConfig, port: undefined, user: undefined, password: undefined };
    createMailer({ ...base, secure: true }, { createTransport: transport.createTransport });
    createMailer({ ...base, secure: undefined }, { createTransport: transport.createTransport });
    const [secure, plain] = transport.createTransport.mock.calls.map((c) => c[0]);
    expect(secure).toMatchObject({ port: 465, secure: true });
    expect(plain).toMatchObject({ port: 587, secure: false });
    expect(secure).not.toHaveProperty('auth');
  });

  it('a send failure is rethrown without the SMTP user or password', async () => {
    const transport = fakeTransport(() =>
      Promise.reject(
        Object.assign(new Error(`Invalid login for ${USER} with ${PASSWORD}: 535 rejected`), {
          code: 'EAUTH',
        }),
      ),
    );
    const smtp = createMailer(smtpConfig, { createTransport: transport.createTransport });
    const error = await smtp.send(message).then(
      () => null,
      (err: unknown) => err as Error,
    );
    expect(error?.message).toBe(
      'EAUTH: Invalid login for [redacted] with [redacted]: 535 rejected',
    );
  });

  it('"outbox" writes an .eml file and sends nothing', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'outbox-test-'));
    vi.spyOn(logger, 'info').mockImplementation(() => undefined);
    const transport = fakeTransport(() => Promise.resolve({}));
    const outbox = createMailer(
      { ...smtpConfig, provider: 'outbox' },
      { createTransport: transport.createTransport, outboxDir: dir },
    );
    await outbox.send(message);
    expect(transport.sendMail).not.toHaveBeenCalled();
    const [file] = await readdir(dir);
    const eml = await readFile(join(dir, file), 'utf8');
    expect(eml).toContain('Subject: Verify your email address');
    expect(eml).toContain('From: Malawi Language Services <no-reply@example-langs.mw>');
  });
});

describe('sender address and scrubbing', () => {
  it('builds From from MAIL_FROM_NAME and MAIL_FROM, or MAIL_FROM alone', () => {
    expect(fromAddress({ from: 'a@b.mw', fromName: 'Team' })).toEqual({
      name: 'Team',
      address: 'a@b.mw',
    });
    expect(fromAddress({ from: 'Office <o@b.mw>' })).toEqual({ name: 'Office', address: 'o@b.mw' });
    expect(fromAddress({}).address).toBe('no-reply@localhost');
  });

  it('removes every given secret from a message', () => {
    expect(scrubSecrets(`a ${PASSWORD} b ${PASSWORD}`, [PASSWORD, undefined])).toBe(
      'a [redacted] b [redacted]',
    );
  });
});
