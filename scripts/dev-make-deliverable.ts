/**
 * DEVELOPMENT ONLY: npm run dev:make-deliverable -- <serviceRequestId> [--srt]
 *
 * Stores a small deliverable file (txt, or srt with three sample cues using --srt), records a
 * "delivered" deliverable with the next version number (older delivered versions become
 * superseded; auto_complete_at from settings "deliverables.auto_complete_days", default 14),
 * moves the request to delivered through the status machine and the project too when all its
 * requests are delivered or completed (system actor), and tells the client (deliverable_ready).
 * Stands in for the staff and linguist screens that come later. Refuses to run when
 * NODE_ENV=production.
 */
import 'dotenv/config';
import { stopQueues } from '../src/jobs/queues.js';
import { prisma } from '../src/lib/prisma.js';
import { notificationsSettled } from '../src/services/notification.service.js';
import { makeDeliverable } from './lib/make-deliverable.js';

if (process.env.NODE_ENV === 'production') {
  console.error(
    'Refusing to run: dev:make-deliverable is a development helper, not for production.',
  );
  process.exit(1);
}

const args = process.argv.slice(2);
const requestId = args.find((a) => !a.startsWith('--'));
if (!requestId || !/^[0-9a-f-]{36}$/i.test(requestId)) {
  console.error('Usage: npm run dev:make-deliverable -- <serviceRequestId> [--srt]');
  process.exit(1);
}

try {
  const made = await makeDeliverable(prisma, requestId, {
    format: args.includes('--srt') ? 'srt' : 'txt',
  });
  console.log(
    JSON.stringify(
      {
        deliverable_id: made.id,
        version: made.version,
        format: made.format,
        file_name: made.fileName,
        request_status: made.requestStatus,
        project_status: made.projectStatus,
        auto_complete_at: made.autoCompleteAt,
      },
      null,
      2,
    ),
  );
  // Let the "your files are ready" notification be queued before exiting.
  await notificationsSettled();
} catch (err) {
  console.error((err as Error).message);
  process.exitCode = 1;
} finally {
  await stopQueues().catch(() => undefined);
  await prisma.$disconnect();
}
