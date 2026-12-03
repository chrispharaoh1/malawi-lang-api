import { describe, expect, it } from 'vitest';
import { sanitizeAuditData } from './audit.service.js';

describe('sanitizeAuditData', () => {
  it('redacts passwords, tokens, hashes and secrets at any depth', () => {
    expect(
      sanitizeAuditData({
        name: 'Officer',
        password_hash: 'x',
        current_password: 'y',
        nested: { refresh_token: 'z', api_key: 'k', client_secret: 's', ok: 1 },
        list: [{ token_hash: 't', slug: 'a' }],
      }),
    ).toEqual({
      name: 'Officer',
      password_hash: '[REDACTED]',
      current_password: '[REDACTED]',
      nested: {
        refresh_token: '[REDACTED]',
        api_key: '[REDACTED]',
        client_secret: '[REDACTED]',
        ok: 1,
      },
      list: [{ token_hash: '[REDACTED]', slug: 'a' }],
    });
  });

  it('turns dates and bigints into strings and undefined into null', () => {
    const at = new Date('2026-01-02T03:04:05.000Z');
    expect(sanitizeAuditData({ at, n: 5n })).toEqual({ at: at.toISOString(), n: '5' });
    expect(sanitizeAuditData(undefined)).toBeNull();
  });
});
