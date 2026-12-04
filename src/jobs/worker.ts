/**
 * Background worker process: npm run worker
 *
 * Runs every job processor (emails, SMS, WhatsApp, media analysis, payment polling,
 * housekeeping). In development the API can run them itself (RUN_WORKER_IN_API, default on
 * in development), so this separate process is mainly for production.
 */
import 'dotenv/config';
import { logger } from '../lib/logger.js';
import { prisma } from '../lib/prisma.js';
import { notificationsSettled } from '../services/notification.service.js';
import { startQueues, stopQueues } from './queues.js';
import { registerProcessors } from './register.js';

const SHUTDOWN_TIMEOUT_MS = 30_000;
let stopping = false;

async function shutdown(signal: NodeJS.Signals): Promise<void> {
  if (stopping) return;
  stopping = true;
  logger.info({ signal }, 'Worker shutting down');
  const forceExit = setTimeout(() => {
    logger.error('Worker shutdown timed out, forcing exit');
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS + 5_000);
  forceExit.unref();
  try {
    // Let running jobs finish, then close connections.
    await stopQueues(SHUTDOWN_TIMEOUT_MS);
    await notificationsSettled();
    await prisma.$disconnect();
    logger.info('Worker stopped');
    logger.flush();
    process.exit(0);
  } catch (err) {
    logger.error({ err }, 'Error during worker shutdown');
    process.exit(1);
  }
}

process.on('SIGINT', (signal) => void shutdown(signal));
process.on('SIGTERM', (signal) => void shutdown(signal));

try {
  await registerProcessors(await startQueues());
  logger.info('Worker running');
} catch (err) {
  logger.fatal({ error: (err as Error).message }, 'Worker could not start');
  process.exit(1);
}
