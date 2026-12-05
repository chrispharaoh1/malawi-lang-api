import { pino } from 'pino';
import { env, isDevelopment, isTest } from '../config/env.js';

/** Replaces secret query values (signed storage links) in a logged URL. */
export function redactUrl(url: string): string {
  return url.replace(
    /([?&](?:token|signature|X-Amz-Signature|X-Amz-Credential)=)[^&]*/gi,
    '$1[REDACTED]',
  );
}

/** Field names never written to logs (passwords, tokens, secrets, phone, email). */
export const SENSITIVE_KEYS = [
  'password',
  'current_password',
  'new_password',
  'password_hash',
  'token',
  'token_hash',
  'access_token',
  'refresh_token',
  'refresh_token_hash',
  'secret',
  'api_key',
  'signature',
  'phone',
  'payer_phone',
  'email',
];

export const logger = pino({
  level: env.LOG_LEVEL ?? (isTest ? 'silent' : isDevelopment ? 'debug' : 'info'),
  // Never log credentials or tokens.
  redact: {
    paths: [
      'req.headers.authorization',
      'req.headers.cookie',
      'req.headers["x-api-key"]',
      'req.headers["x-signature"]',
      'req.headers["x-simulator-signature"]',
      'req.headers["idempotency-key"]',
      'res.headers["set-cookie"]',
      'req.query.token',
      // Credentials and personal details, at the top level and one level down.
      ...SENSITIVE_KEYS.flatMap((key) => [key, `*.${key}`]),
    ],
    censor: '[REDACTED]',
  },
  ...(isDevelopment && {
    transport: {
      target: 'pino-pretty',
      options: { colorize: true, translateTime: 'SYS:HH:MM:ss', ignore: 'pid,hostname' },
    },
  }),
});
