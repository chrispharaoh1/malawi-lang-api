import { Redis } from 'ioredis';
import { env } from '../config/env.js';
import { logger } from './logger.js';

let client: Redis | null = null;

/** Shared Redis connection, or null when REDIS_URL is not set. Connects on first use. */
export function getRedis(): Redis | null {
  if (!env.REDIS_URL) return null;
  if (client) return client;

  client = new Redis(env.REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 1 });

  // Log a lost connection once, not on every retry.
  let reportedDown = false;
  client.on('error', (err: Error) => {
    if (!reportedDown) logger.warn({ err: err.message }, 'Redis connection error');
    reportedDown = true;
  });
  client.on('ready', () => {
    if (reportedDown) logger.info('Redis connection restored');
    reportedDown = false;
  });

  return client;
}

export async function closeRedis(): Promise<void> {
  if (!client) return;
  const current = client;
  client = null;
  await current.quit().catch(() => current.disconnect());
}
