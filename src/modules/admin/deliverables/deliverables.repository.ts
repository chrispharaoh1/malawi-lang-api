import type { Prisma } from '@prisma/client';
import { prisma } from '../../../lib/prisma.js';

type Tx = Prisma.TransactionClient;
type Db = Tx | typeof prisma;

/** Statuses that close a version: once one row of a version has them, the next draft starts a new one. */
export const CLOSED_DELIVERABLE_STATUSES = ['delivered', 'approved', 'superseded'];

const requestSelect = {
  id: true,
  reference: true,
  status: true,
  project_id: true,
  file_id: true,
  services: { select: { code: true, name: true } },
  projects: {
    select: {
      id: true,
      reference: true,
      title: true,
      status: true,
      client_user_id: true,
      organisation_id: true,
    },
  },
} satisfies Prisma.service_requestsSelect;
export type AdminRequestRow = Prisma.service_requestsGetPayload<{ select: typeof requestSelect }>;

const fileSelect = {
  id: true,
  project_id: true,
  kind: true,
  original_name: true,
  storage_key: true,
  mime_type: true,
  size_bytes: true,
  upload_status: true,
  scan_status: true,
  uploaded_by: true,
  quality_flags: true,
  deleted_at: true,
} satisfies Prisma.filesSelect;
export type DeliverableFileRow = Prisma.filesGetPayload<{ select: typeof fileSelect }>;

export const adminDeliverableSelect = {
  id: true,
  service_request_id: true,
  version: true,
  format: true,
  status: true,
  notes: true,
  delivered_at: true,
  client_approved_at: true,
  auto_complete_at: true,
  created_at: true,
  updated_at: true,
  users: { select: { id: true, full_name: true } },
  files: { select: fileSelect },
  service_requests: { select: requestSelect },
} satisfies Prisma.deliverablesSelect;
export type AdminDeliverableRow = Prisma.deliverablesGetPayload<{
  select: typeof adminDeliverableSelect;
}>;

export const adminDeliverablesRepository = {
  transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    return prisma.$transaction(fn, { timeout: 30_000 });
  },

  findRequest(requestId: string, scope: Prisma.service_requestsWhereInput) {
    return prisma.service_requests.findFirst({
      where: { AND: [{ id: requestId }, { projects: { deleted_at: null } }, scope] },
      select: requestSelect,
    });
  },

  /** Locks the request row (versions and status changes of one request one at a time). */
  async lockRequest(tx: Tx, requestId: string): Promise<string> {
    const rows = await tx.$queryRaw<{ status: string }[]>`
      SELECT status FROM service_requests WHERE id = ${requestId}::uuid FOR UPDATE`;
    return rows[0].status;
  },

  findTranscript(transcriptId: string) {
    return prisma.transcripts.findUnique({
      where: { id: transcriptId },
      select: {
        id: true,
        service_request_id: true,
        file_id: true,
        version: true,
        status: true,
        style: true,
        languages: { select: { name: true } },
      },
    });
  },

  findTrack(trackId: string) {
    return prisma.subtitle_tracks.findUnique({
      where: { id: trackId },
      select: {
        id: true,
        service_request_id: true,
        language_id: true,
        track_type: true,
        version: true,
        status: true,
        languages: { select: { code: true } },
      },
    });
  },

  findFile(fileId: string) {
    return prisma.files.findUnique({ where: { id: fileId }, select: fileSelect });
  },

  async fileInUse(fileId: string): Promise<boolean> {
    return (await prisma.deliverables.count({ where: { file_id: fileId } })) > 0;
  },

  /** Every deliverable of the request (version, format, status) for numbering. */
  versions(tx: Tx, requestId: string) {
    return tx.deliverables.findMany({
      where: { service_request_id: requestId },
      select: { id: true, version: true, format: true, status: true },
    });
  },

  createFile(tx: Tx, data: Prisma.filesUncheckedCreateInput) {
    return tx.files.create({ data, select: { id: true } });
  },

  /** An upload used as a deliverable: its source is recorded like a generated file's. */
  async setFileSource(tx: Tx, fileId: string, qualityFlags: Prisma.InputJsonValue) {
    await tx.files.update({
      where: { id: fileId },
      data: { quality_flags: qualityFlags, updated_at: new Date() },
    });
  },

  createDeliverable(tx: Tx, data: Prisma.deliverablesUncheckedCreateInput) {
    return tx.deliverables.create({ data, select: { id: true } });
  },

  /** A draft made again in the same format: the row keeps its version, with the new file. */
  async replaceDraftFile(
    tx: Tx,
    deliverableId: string,
    data: { fileId: string; createdBy: string; notes: string | null },
  ): Promise<boolean> {
    const result = await tx.deliverables.updateMany({
      where: { id: deliverableId, status: 'draft' },
      data: {
        file_id: data.fileId,
        created_by: data.createdBy,
        notes: data.notes,
        updated_at: new Date(),
      },
    });
    return result.count === 1;
  },

  list(requestId: string) {
    return prisma.deliverables.findMany({
      where: { service_request_id: requestId },
      orderBy: [{ version: 'desc' }, { format: 'asc' }],
      select: adminDeliverableSelect,
    });
  },

  find(deliverableId: string, requestScope: Prisma.service_requestsWhereInput, db: Db = prisma) {
    return db.deliverables.findFirst({
      where: {
        id: deliverableId,
        service_requests: { AND: [{ projects: { deleted_at: null } }, requestScope] },
      },
      select: adminDeliverableSelect,
    });
  },

  /** The request's intake_check and qa_review tasks (not cancelled). */
  gateTasks(tx: Tx, requestId: string) {
    return tx.tasks.findMany({
      where: {
        service_request_id: requestId,
        task_type: { in: ['intake_check', 'qa_review'] },
        status: { not: 'cancelled' },
      },
      select: { id: true, reference: true, task_type: true, status: true },
    });
  },

  async markDelivered(
    tx: Tx,
    deliverableId: string,
    from: string,
    data: { deliveredAt: Date; autoCompleteAt: Date },
  ): Promise<boolean> {
    const result = await tx.deliverables.updateMany({
      where: { id: deliverableId, status: from },
      data: {
        status: 'delivered',
        delivered_at: data.deliveredAt,
        auto_complete_at: data.autoCompleteAt,
        updated_at: data.deliveredAt,
      },
    });
    return result.count === 1;
  },

  /** Earlier versions of the same format become superseded. */
  async supersedeEarlier(tx: Tx, requestId: string, format: string, version: number) {
    const result = await tx.deliverables.updateMany({
      where: {
        service_request_id: requestId,
        format,
        version: { lt: version },
        status: { not: 'superseded' },
      },
      data: { status: 'superseded', updated_at: new Date() },
    });
    return result.count;
  },

  requestStatuses(tx: Tx, projectId: string) {
    return tx.service_requests.findMany({
      where: { project_id: projectId },
      select: { status: true },
    });
  },

  async projectStatus(tx: Tx, projectId: string): Promise<string> {
    const row = await tx.projects.findUniqueOrThrow({
      where: { id: projectId },
      select: { status: true },
    });
    return row.status;
  },

  /** The request's open deliver steps (approved by publishing). */
  openDeliverTasks(tx: Tx, requestId: string) {
    return tx.tasks.findMany({
      where: {
        service_request_id: requestId,
        task_type: 'deliver',
        status: { in: ['queued', 'in_progress'] },
      },
      select: { id: true, status: true },
    });
  },

  async approveTask(tx: Tx, taskId: string, from: string, now: Date): Promise<boolean> {
    const result = await tx.tasks.updateMany({
      where: { id: taskId, status: from },
      data: { status: 'approved', approved_at: now, updated_at: now },
    });
    return result.count === 1;
  },

  /** The transcript used becomes final; older versions of the same media are superseded. */
  async finaliseTranscript(tx: Tx, transcriptId: string) {
    const t = await tx.transcripts.update({
      where: { id: transcriptId },
      data: { status: 'final', updated_at: new Date() },
      select: { service_request_id: true, file_id: true, version: true },
    });
    await tx.transcripts.updateMany({
      where: {
        service_request_id: t.service_request_id,
        file_id: t.file_id,
        version: { lt: t.version },
        status: { not: 'superseded' },
      },
      data: { status: 'superseded', updated_at: new Date() },
    });
  },

  async finaliseTrack(tx: Tx, trackId: string) {
    const t = await tx.subtitle_tracks.update({
      where: { id: trackId },
      data: { status: 'final', updated_at: new Date() },
      select: { service_request_id: true, language_id: true, track_type: true, version: true },
    });
    await tx.subtitle_tracks.updateMany({
      where: {
        service_request_id: t.service_request_id,
        language_id: t.language_id,
        track_type: t.track_type,
        version: { lt: t.version },
        status: { not: 'superseded' },
      },
      data: { status: 'superseded', updated_at: new Date() },
    });
  },

  /** Issued invoices of the project with money still owed (the payment gate of publishing). */
  unpaidInvoices(tx: Tx, projectId: string) {
    return tx.invoices.findMany({
      where: { project_id: projectId, status: { in: ['issued', 'partially_paid', 'overdue'] } },
      orderBy: { created_at: 'asc' },
      select: {
        id: true,
        reference: true,
        status: true,
        currency: true,
        total: true,
        amount_paid: true,
        due_at: true,
      },
    });
  },

  /** The client organisation's payment terms in days (0 when none, or no organisation). */
  async paymentTermsDays(tx: Tx, projectId: string): Promise<number> {
    const row = await tx.projects.findUniqueOrThrow({
      where: { id: projectId },
      select: { organisations: { select: { payment_terms_days: true } } },
    });
    return row.organisations?.payment_terms_days ?? 0;
  },

  /** Open or accepted revision requests of the request become resolved (a new version went out). */
  async resolveOpenRevisions(tx: Tx, requestId: string, userId: string, now: Date) {
    const result = await tx.revision_requests.updateMany({
      where: {
        status: { in: ['open', 'in_progress'] },
        deliverables: { service_request_id: requestId },
      },
      data: { status: 'resolved', resolved_at: now, resolved_by: userId, updated_at: now },
    });
    return result.count;
  },

  /** Deletes a deliverable that is still a draft; false when it is not (any more). */
  async deleteDraft(tx: Tx, deliverableId: string): Promise<boolean> {
    const result = await tx.deliverables.deleteMany({
      where: { id: deliverableId, status: 'draft' },
    });
    return result.count === 1;
  },

  /** A generated file no deliverable uses any more: marked deleted (the row stays). */
  async markFileDeleted(tx: Tx, fileId: string, now: Date) {
    await tx.files.updateMany({
      where: { id: fileId, deleted_at: null },
      data: { deleted_at: now, updated_at: now },
    });
  },
};
