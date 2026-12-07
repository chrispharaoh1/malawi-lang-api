import 'dotenv/config';
import { env, runWorkerInApi } from './config/env.js';
import { signInLimits } from './config/rate-limits.js';
import { app } from './app.js';
import { startQueues, stopQueues } from './jobs/queues.js';
import { registerProcessors } from './jobs/register.js';
import { logger } from './lib/logger.js';
import { prisma } from './lib/prisma.js';
import { closeRedis } from './lib/redis.js';
import { notificationsSettled } from './services/notification.service.js';

const SHUTDOWN_TIMEOUT_MS = 10_000;

const server = app.listen(env.PORT, (error?: Error) => {
  if (error) {
    logger.fatal({ err: error }, 'Failed to start HTTP server');
    process.exit(1);
  }
  logger.info(`API running on http://localhost:${env.PORT} (${env.NODE_ENV})`);
});

const ignoredLimits = signInLimits(env).ignored;
if (ignoredLimits.length) {
  logger.warn(
    { variables: ignoredLimits },
    'Sign-in rate limit variables are ignored in production; the default limits apply',
  );
}

// The API always starts the job queue so it can add jobs; it runs the processors itself only
// when RUN_WORKER_IN_API is on (default in development). Otherwise run: npm run worker
startQueues()
  .then(async (boss) => {
    if (runWorkerInApi) await registerProcessors(boss);
    else logger.info('Job processors not started here (RUN_WORKER_IN_API=false): npm run worker');
  })
  .catch((err: unknown) => {
    // Requests keep working; jobs are added once the queue is reachable.
    logger.error(
      { event: 'jobs.start_failed', error: (err as Error).message },
      'Job queue did not start',
    );
  });

let shuttingDown = false;

async function shutdown(signal: NodeJS.Signals): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, 'Shutting down');

  // Force exit if connections do not drain in time.
  const forceExit = setTimeout(() => {
    logger.error('Shutdown timed out, forcing exit');
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS);
  forceExit.unref();

  try {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
      server.closeIdleConnections();
    });
    // Let running jobs and background notifications finish first.
    await stopQueues(8_000).catch((err: unknown) =>
      logger.error({ error: (err as Error).message }, 'Job queue did not stop cleanly'),
    );
    await notificationsSettled();
    await Promise.allSettled([prisma.$disconnect(), closeRedis()]);
    logger.info('Shutdown complete');
    logger.flush();
    process.exit(0);
  } catch (err) {
    logger.error({ err }, 'Error during shutdown');
    process.exit(1);
  }
}

process.on('SIGINT', (signal) => void shutdown(signal));
process.on('SIGTERM', (signal) => void shutdown(signal));
