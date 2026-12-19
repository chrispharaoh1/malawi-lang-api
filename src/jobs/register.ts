import type { Job, PgBoss } from 'pg-boss';
import { logger } from '../lib/logger.js';
import { analyseMedia } from './processors/analyse-media.js';
import { fileRetention } from './processors/file-retention.js';
import { housekeeping } from './processors/housekeeping.js';
import { storeInvoicePdf } from '../modules/invoices/invoices.service.js';
import { paymentPoll } from './processors/payment-poll.js';
import { scanFileJob } from './processors/scan-file.js';
import { sendEmail } from './processors/send-email.js';
import { sendSms } from './processors/send-sms.js';
import { sendWhatsapp } from './processors/send-whatsapp.js';
import {
  QUEUE_OPTIONS,
  QUEUES,
  SCHEDULES,
  WORK_OPTIONS,
  type DeliveryJobData,
  type JobDataMap,
  type QueueName,
} from './queues.js';

type Processor<N extends QueueName> = (
  data: JobDataMap[N],
  attempt: { final: boolean },
) => Promise<unknown>;

const PROCESSORS: { [N in QueueName]: Processor<N> } = {
  'send-email': (data: DeliveryJobData, attempt) => sendEmail(data, attempt),
  'send-sms': (data: DeliveryJobData, attempt) => sendSms(data, attempt),
  'send-whatsapp': (data: DeliveryJobData, attempt) => sendWhatsapp(data, attempt),
  'analyse-media': (data) => analyseMedia(data),
  // Throws on a transient scanner error (retried); records "failed" on the last attempt.
  'scan-file': (data, attempt) => scanFileJob(data, attempt),
  // Throws on failure, so pg-boss retries with backoff.
  'invoice-pdf': (data) => storeInvoicePdf(data.invoiceId),
  'payment-poll': () => paymentPoll(),
  housekeeping: () => housekeeping(),
  'file-retention': () => fileRetention(),
};

/** Runs one job; logs the queue, job id and duration only (never the data). */
async function runJob<N extends QueueName>(name: N, job: Job<JobDataMap[N]>): Promise<void> {
  const started = Date.now();
  const retryLimit = QUEUE_OPTIONS[name].retryLimit ?? 0;
  try {
    await PROCESSORS[name](job.data, { final: job.retryCount >= retryLimit });
    logger.debug({ event: 'job.done', queue: name, job_id: job.id, ms: Date.now() - started });
  } catch (err) {
    logger.warn(
      {
        event: 'job.failed',
        queue: name,
        job_id: job.id,
        retry: job.retryCount,
        error: (err as Error).message.slice(0, 300),
      },
      'Job failed',
    );
    throw err;
  }
}

/** Registers a worker for every queue and the timed schedules. */
export async function registerProcessors(boss: PgBoss): Promise<void> {
  for (const name of Object.values(QUEUES)) {
    await boss.work<JobDataMap[typeof name]>(name, WORK_OPTIONS[name] ?? {}, async ([job]) => {
      if (job) await runJob(name, job);
    });
  }
  for (const schedule of SCHEDULES) {
    await boss.schedule(schedule.name, schedule.cron, null, {
      tz: 'Africa/Blantyre',
      ...(schedule.second && { precision: 'second' as const }),
    });
  }
  logger.info(
    { event: 'jobs.workers_started', queues: Object.values(QUEUES) },
    'Job workers started',
  );
}
