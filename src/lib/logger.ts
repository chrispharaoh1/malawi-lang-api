import { pino } from 'pino';
import { env, isDevelopment, isTest } from '../config/env.js';

/** Replaces secret query values (signed storage links) in a logged URL. */
export function redactUrl(url: string): string {
  return url.replace(
    /([?&](?:token|signature|X-Amz-Signature|X-Amz-Credential)=)[^&]*/gi,
    '$1[REDACTED]',
  );
}

export const logger = pino({
  level: env.LOG_LEVEL ?? (isTest ? 'silent' : isDevelopment ? 'debug' : 'info'),
  // Never log credentials or tokens.
  redact: {
    paths: [
      'req.headers.authorization',
      'req.headers.cookie',
      'req.headers["x-api-key"]',
      'req.headers["x-signature"]',
      'res.headers["set-cookie"]',
      '*.password',
      '*.token',
      '*.access_token',
      '*.refresh_token',
      'req.query.token',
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
