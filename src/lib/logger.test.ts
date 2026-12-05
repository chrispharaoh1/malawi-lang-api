import pino from 'pino';
import { describe, expect, it } from 'vitest';
import { SENSITIVE_KEYS } from './logger.js';

/** The same redaction as the app logger, writing to memory. */
function capture() {
  const lines: string[] = [];
  const log = pino(
    {
      redact: {
        paths: ['req.headers.authorization', ...SENSITIVE_KEYS.flatMap((key) => [key, `*.${key}`])],
        censor: '[REDACTED]',
      },
    },
    { write: (line: string) => lines.push(line) },
  );
  return { log, lines };
}

describe('log redaction', () => {
  it('never writes passwords, tokens, secrets, phone numbers or emails', () => {
    const { log, lines } = capture();
    log.info(
      {
        email: 'person@example.com',
        body: { password: 'hunter2-secret', phone: '+265991234567', refresh_token: 'rt-abc' },
        req: { headers: { authorization: 'Bearer eyJabc' } },
        user: { id: 'u1', email: 'x@example.com', password_hash: '$argon2id$v=19' },
        event: 'test',
      },
      'message',
    );
    const out = lines.join('');
    for (const secret of [
      'person@example.com',
      'hunter2',
      '+265991234567',
      'rt-abc',
      'eyJabc',
      'x@example.com',
      'argon2',
    ]) {
      expect(out).not.toContain(secret);
    }
    expect(out).toContain('"event":"test"');
    expect(out).toContain('"id":"u1"');
  });
});
