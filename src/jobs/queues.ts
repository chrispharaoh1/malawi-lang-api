import { randomUUID } from 'node:crypto';
import { PgBoss, type Queue, type SendOptions } from 'pg-boss';
import { env, isTest } from '../config/env.js';
import { logger } from '../lib/logger.js';

/*
 * Background jobs with pg-boss (a job queue stored in PostgreSQL; no Redis needed).
 * pg-boss creates and owns its own schema "pgboss" in the same database; it never touches
 * "public". To remove it completely: DROP SCHEMA pgboss CASCADE;
 *
 * Job data is NEVER logged: email jobs carry one-time links (verify email, password reset).
 * Only the queue name, job id and delivery/file id are logged.
 *
 * Under NODE_ENV=test no connection is made: enqueue() records jobs in memory, and tests run
 * the processors directly (see testJobs()).
 */

export const QUEUES = {
  sendEmail: 'send-email',
  sendSms: 'send-sms',
  sendWhatsapp: 'send-whatsapp',
  analyseMedia: 'analyse-media',
  scanFile: 'scan-file',
  invoicePdf: 'invoice-pdf',
  paymentPoll: 'payment-poll',
  housekeeping: 'housekeeping',
  fileRetention: 'file-retention',
  // TODO: deadline-reminders (work module), payout-statements (finance), report-exports
  // (reports): added with the modules that need them.
} as const;
export type QueueName = (typeof QUEUES)[keyof typeof QUEUES];

export interface JobDataMap {
  'send-email': DeliveryJobData;
  'send-sms': DeliveryJobData;
  'send-whatsapp': DeliveryJobData;
  'analyse-media': { fileId: string };
  'scan-file': { fileId: string };
  'invoice-pdf': { invoiceId: string };
  'payment-poll': Record<string, never>;
  housekeeping: Record<string, never>;
  'file-retention': Record<string, never>;
}

/**
 * A notification delivery to send. `variables` are the template values, including one-time
 * links; they live only in this transient job (deleted about an hour after completion).
 */
export interface DeliveryJobData {
  deliveryId: string;
  variables: Record<string, string>;
}

/** Retries: 5 attempts after the first, exponential backoff from 30 s up to 1 hour. */
const RETRIES = { retryLimit: 5, retryDelay: 30, retryBackoff: true, retryDelayMax: 3600 } as const;
/** Message jobs may carry one-time links: delete them soon after they finish. */
const MESSAGE_JOB = { ...RETRIES, deleteAfterSeconds: 3600, retentionSeconds: 86_400 } as const;
/** Timed jobs: one at a time, no retries (the next run tries again). */
const TIMED_JOB = { policy: 'stately', retryLimit: 0, deleteAfterSeconds: 3600 } as const;

export const QUEUE_OPTIONS: Record<QueueName, Omit<Queue, 'name'>> = {
  'send-email': MESSAGE_JOB,
  'send-sms': MESSAGE_JOB,
  'send-whatsapp': MESSAGE_JOB,
  'analyse-media': { ...RETRIES, expireInSeconds: 3600, deleteAfterSeconds: 86_400 },
  // Virus scans: their own queue, so they never wait behind analyse-media (ffmpeg on long
  // media) or timed jobs. 3 retries after 15 s, 30 s, 60 s; then the job records "failed".
  // A scan times out after SCAN_TIMEOUT_SECONDS (default 120); pg-boss expires a stuck job
  // after 15 minutes (then it is retried like an error).
  'scan-file': {
    retryLimit: 3,
    retryDelay: 15,
    retryBackoff: true,
    retryDelayMax: 300,
    expireInSeconds: 900,
    deleteAfterSeconds: 86_400,
  },
  'invoice-pdf': { ...RETRIES, expireInSeconds: 300, deleteAfterSeconds: 86_400 },
  'payment-poll': { ...TIMED_JOB, expireInSeconds: 60 },
  housekeeping: { ...TIMED_JOB, expireInSeconds: 1800 },
  'file-retention': { ...TIMED_JOB, expireInSeconds: 3600 },
};

/**
 * Worker options per queue (pg-boss work()). Scans are polled every second, two at a time, so
 * a file is scanned seconds after its upload; other queues use the pg-boss defaults (one at a
 * time, polled every 2 seconds).
 */
export const WORK_OPTIONS: Partial<
  Record<QueueName, { pollingIntervalSeconds?: number; localConcurrency?: number }>
> = {
  'scan-file': { pollingIntervalSeconds: 1, localConcurrency: 2 },
};

/** Cron schedules (pg-boss "second" precision for the 30-second poll). */
export const SCHEDULES: { name: QueueName; cron: string; second?: boolean }[] = [
  { name: QUEUES.paymentPoll, cron: '*/30 * * * * *', second: true },
  { name: QUEUES.housekeeping, cron: '7 * * * *' },
  // 00:30 UTC = 02:30 in Malawi: quiet hours.
  { name: QUEUES.fileRetention, cron: '30 0 * * *' },
];

/**
 * pg (node-postgres) does not understand Prisma's extra URL parameters such as ?schema=;
 * remove them.
 */
export function pgConnectionString(databaseUrl: string): string {
  const url = new URL(databaseUrl);
  for (const key of [
    'schema',
    'connection_limit',
    'pool_timeout',
    'socket_timeout',
    'pgbouncer',
    'statement_cache_size',
  ]) {
    url.searchParams.delete(key);
  }
  return url.toString();
}

let boss: PgBoss | null = null;
let starting: Promise<PgBoss> | null = null;

/**
 * Readiness of the job queue (GET /health/ready): "up" when pg-boss is started in this
 * process and answers; "not_configured" in tests (no queue); otherwise "down".
 */
export async function pingQueue(): Promise<'up' | 'down' | 'not_configured'> {
  if (isTest) return 'not_configured';
  if (!boss) return 'down';
  return (await boss.getQueue(QUEUES.housekeeping)) ? 'up' : 'down';
}

/** Starts pg-boss (creates the pgboss schema on first run) and the queues. */
export function startQueues(): Promise<PgBoss> {
  if (isTest) return Promise.reject(new Error('The job queue is not started in tests'));
  starting ??= (async () => {
    const instance = new PgBoss({
      connectionString: pgConnectionString(env.DATABASE_URL),
      schema: 'pgboss',
      application_name: 'malawi-lang-api-jobs',
      max: 5,
    });
    // Errors from pg-boss itself (connection problems); message only, never job data.
    instance.on('error', (err: Error) => {
      logger.error({ event: 'jobs.error', error: err.message }, 'Job queue error');
    });
    await instance.start();
    for (const [name, options] of Object.entries(QUEUE_OPTIONS)) {
      if (await instance.getQueue(name)) {
        // pg-boss refuses `policy` in updateQueue (it is fixed when the queue is created).
        const { policy: _policy, ...changeable } = options;
        await instance.updateQueue(name, changeable);
      } else await instance.createQueue(name, options);
    }
    boss = instance;
    logger.info({ event: 'jobs.started' }, 'Job queue started');
    return instance;
  })().catch((err: unknown) => {
    starting = null;
    throw err;
  });
  return starting;
}

/** Stops pg-boss, letting running jobs finish (up to `timeoutMs`). */
export async function stopQueues(timeoutMs = 20_000): Promise<void> {
  const instance = boss;
  boss = null;
  starting = null;
  if (instance) await instance.stop({ graceful: true, timeout: timeoutMs });
}

/* Test mode ---------------------------------------------------------------- */

export interface RecordedJob {
  id: string;
  name: QueueName;
  data: unknown;
}
const recorded: RecordedJob[] = [];

/** Tests: jobs enqueued so far (optionally of one queue). */
export function testJobs<N extends QueueName>(name?: N): (RecordedJob & { data: JobDataMap[N] })[] {
  return recorded.filter((job) => !name || job.name === name) as (RecordedJob & {
    data: JobDataMap[N];
  })[];
}

export function clearTestJobs(): void {
  recorded.length = 0;
}

/* Enqueue ------------------------------------------------------------------ */

/**
 * Adds a job. Returns the job id. In tests the job is only recorded. Outside tests the queue
 * is started on first use (the API always starts it, even without running processors).
 */
export async function enqueue<N extends QueueName>(
  name: N,
  data: JobDataMap[N],
  options: SendOptions = {},
): Promise<string> {
  if (isTest) {
    const id = randomUUID();
    recorded.push({ id, name, data });
    return id;
  }
  const instance = boss ?? (await startQueues());
  const id = await instance.send(name, data, options);
  if (!id) throw new Error(`Job not queued (${name})`);
  return id;
}
