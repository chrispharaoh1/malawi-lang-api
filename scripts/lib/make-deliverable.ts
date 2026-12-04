import { createHash, randomUUID } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import { storage, storageKeys } from '../../src/lib/storage.js';
import { notificationService } from '../../src/services/notification.service.js';
import { settingsService } from '../../src/services/settings.service.js';
import { changeStatus } from '../../src/services/status-machine.js';

/*
 * DEVELOPMENT ONLY. Stands in for the staff and linguist delivery screens (later steps):
 * stores a small deliverable file, records a "delivered" deliverable (next version) and moves
 * the request (and, when all its requests are delivered or completed, the project) to
 * delivered through the status machine, acting as the system.
 */

export interface MakeDeliverableOptions {
  /** txt (default) or srt with three sample cues. */
  format?: 'txt' | 'srt';
  /** File content instead of the sample (tests). */
  content?: string;
}

export interface MadeDeliverable {
  id: string;
  version: number;
  format: string;
  fileId: string;
  fileName: string;
  requestStatus: string;
  projectStatus: string;
  autoCompleteAt: string;
}

/** The way to "delivered" from each status, one allowed system step at a time. */
const PATH_TO_DELIVERED: Record<string, readonly string[]> = {
  queued: ['in_progress', 'quality_review', 'delivered'],
  in_progress: ['quality_review', 'delivered'],
  revision_requested: ['in_progress', 'quality_review', 'delivered'],
  quality_review: ['delivered'],
  delivered: [],
};

const SAMPLE_SRT = `1
00:00:01,000 --> 00:00:04,000
Moni, takulandirani.

2
00:00:04,500 --> 00:00:07,250
Welcome to the programme.

3
00:00:08,000 --> 00:00:11,000
Zikomo kwambiri.
`;

export async function makeDeliverable(
  prisma: PrismaClient,
  requestId: string,
  options: MakeDeliverableOptions = {},
): Promise<MadeDeliverable> {
  const format = options.format ?? 'txt';
  const request = await prisma.service_requests.findUnique({
    where: { id: requestId },
    select: {
      id: true,
      reference: true,
      status: true,
      project_id: true,
      projects: { select: { status: true } },
    },
  });
  if (!request) throw new Error(`Service request ${requestId} not found`);
  const path = PATH_TO_DELIVERED[request.status];
  if (!path) {
    throw new Error(
      `The request is "${request.status}": it must be paid and queued (or in progress, in review, delivered or revision_requested)`,
    );
  }

  const previous = await prisma.deliverables.aggregate({
    where: { service_request_id: request.id },
    _max: { version: true },
  });
  const version = (previous._max.version ?? 0) + 1;

  // The file: a small sample text or subtitle file, stored and checksummed.
  const fileId = randomUUID();
  const fileName = `${request.reference}-v${version}.${format}`;
  const body = Buffer.from(
    options.content ??
      (format === 'srt'
        ? SAMPLE_SRT
        : `Transcript of ${request.reference}, version ${version}\n\nSpeaker 1: Moni, muli bwanji?\nSpeaker 2: Ndili bwino, zikomo.\n`),
    'utf8',
  );
  const mime = format === 'srt' ? 'application/x-subrip' : 'text/plain';
  const key = storageKeys.project(request.project_id, fileId, fileName);
  await storage().putObject(key, body, mime);

  const days = await settingsService.deliverableAutoCompleteDays();
  const now = new Date();
  const autoCompleteAt = new Date(now.getTime() + days * 24 * 60 * 60 * 1000);

  const result = await prisma.$transaction(async (tx) => {
    await tx.files.create({
      data: {
        id: fileId,
        project_id: request.project_id,
        uploaded_by: null,
        kind: 'deliverable',
        original_name: fileName,
        storage_key: key,
        mime_type: mime,
        size_bytes: BigInt(body.length),
        checksum_sha256: createHash('sha256').update(body).digest('hex'),
        upload_status: 'complete',
      },
    });
    // Older delivered versions are replaced by this one.
    await tx.deliverables.updateMany({
      where: { service_request_id: request.id, status: 'delivered' },
      data: { status: 'superseded', updated_at: now },
    });
    const deliverable = await tx.deliverables.create({
      data: {
        service_request_id: request.id,
        file_id: fileId,
        version,
        format,
        status: 'delivered',
        delivered_at: now,
        auto_complete_at: autoCompleteAt,
      },
      select: { id: true },
    });

    const actor = {
      actorId: null,
      actor: 'system' as const,
      reason: `Deliverable v${version} (dev helper)`,
    };
    for (const to of path) await changeStatus(tx, 'service_request', request.id, to, actor);

    // The project is delivered once every request is delivered or completed.
    const statuses = await tx.service_requests.findMany({
      where: { project_id: request.project_id, status: { not: 'cancelled' } },
      select: { status: true },
    });
    let projectStatus = request.projects.status;
    const projectPath = PATH_TO_DELIVERED[projectStatus];
    if (
      projectPath &&
      projectStatus !== 'revision_requested' &&
      statuses.every((s) => s.status === 'delivered' || s.status === 'completed')
    ) {
      for (const to of projectPath) {
        projectStatus = (await changeStatus(tx, 'project', request.project_id, to, actor)).status;
      }
    }
    return { deliverableId: deliverable.id, projectStatus };
  });

  notificationService.notifyDeliverableReady({ deliverableId: result.deliverableId });
  return {
    id: result.deliverableId,
    version,
    format,
    fileId,
    fileName,
    requestStatus: 'delivered',
    projectStatus: result.projectStatus,
    autoCompleteAt: autoCompleteAt.toISOString(),
  };
}
