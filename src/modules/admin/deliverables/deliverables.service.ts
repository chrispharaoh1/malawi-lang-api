import { createHash, randomUUID } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { formatDate } from '../../../common/dates.js';
import { AppError, ConflictError, ForbiddenError, NotFoundError } from '../../../common/errors.js';
import { formatMoney } from '../../../common/money.js';
import type { AuthUser } from '../../../common/types.js';
import { env } from '../../../config/env.js';
import type { Scope } from '../../../config/permissions.js';
import { logger } from '../../../lib/logger.js';
import { storage, storageKeys } from '../../../lib/storage.js';
import { staffRequestWhere } from '../../../services/admin-scope.js';
import { auditService, type AuditContext } from '../../../services/audit.service.js';
import { canAccessFile } from '../../../services/file-access.service.js';
import { notificationService } from '../../../services/notification.service.js';
import { settingsService } from '../../../services/settings.service.js';
import { changeStatus, recordStatusHistory } from '../../../services/status-machine.js';
import { PREVIEW_MAX_BYTES, readText } from '../../deliverables/deliverables.service.js';
import { parseSubtitles } from '../../deliverables/subtitle-parser.js';
import { renderSubtitles, SUBTITLE_CONTENT_TYPES } from '../../work/subtitle-export.js';
import { subtitlesRepository } from '../../work/subtitles.repository.js';
import { CONTENT_TYPES, renderExport, type TranscriptStyle } from '../../work/transcript-export.js';
import { transcriptsRepository } from '../../work/transcripts.repository.js';
import {
  adminDeliverablesRepository as repo,
  CLOSED_DELIVERABLE_STATUSES,
  type AdminDeliverableRow,
  type AdminRequestRow,
} from './deliverables.repository.js';
import type { CreateDeliverableBody, PublishBody } from './deliverables.schema.js';

/*
 * Staff side of deliverables: make a draft from a transcript, a subtitle track or an
 * uploaded file, list them, and publish one to the client. Deliverable files are kind
 * "deliverable", which clients only reach once delivered (services/file-access.service.ts).
 */

/** Request statuses in which drafts can be made. */
const DRAFTABLE_REQUEST_STATUSES = [
  'queued',
  'in_progress',
  'quality_review',
  'revision_requested',
  'delivered',
];

/** The status machine path from each status to delivered (projects and requests). */
const PATH_TO_DELIVERED: Record<string, readonly string[]> = {
  queued: ['in_progress', 'quality_review', 'delivered'],
  in_progress: ['quality_review', 'delivered'],
  revision_requested: ['in_progress', 'quality_review', 'delivered'],
  quality_review: ['delivered'],
  delivered: [],
};

/** Where a deliverable's file came from (files.quality_flags.deliverable_source). */
interface DeliverableSource {
  type: 'transcript' | 'subtitles' | 'upload';
  id: string;
  version?: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;
/** Previewed as text or cues (as the client's GET /deliverables/{id}/content). */
const PREVIEW_TEXT_FORMATS = new Set(['txt']);
const PREVIEW_SUBTITLE_FORMATS = new Set(['srt', 'vtt']);

function sourceOf(row: AdminDeliverableRow): DeliverableSource | null {
  const flags = row.files.quality_flags as { deliverable_source?: DeliverableSource } | null;
  return flags?.deliverable_source ?? null;
}

/** The message sent to the client with the deliverable (POST .../publish message), or null. */
export function deliveryMessage(row: { files: { quality_flags: unknown } }): string | null {
  const flags = row.files.quality_flags as { delivery_message?: { text?: unknown } } | null;
  const text = flags?.delivery_message?.text;
  return typeof text === 'string' ? text : null;
}

function toDeliverable(row: AdminDeliverableRow, download?: unknown) {
  const request = row.service_requests;
  return {
    id: row.id,
    service_request: { id: request.id, reference: request.reference, status: request.status },
    project: { id: request.projects.id, reference: request.projects.reference },
    version: row.version,
    format: row.format,
    status: row.status,
    source: sourceOf(row),
    notes: row.notes,
    file: {
      id: row.files.id,
      name: row.files.original_name,
      size_bytes: Number(row.files.size_bytes),
      mime_type: row.files.mime_type,
    },
    created_by: row.users,
    delivery_message: deliveryMessage(row),
    delivered_at: row.delivered_at,
    client_approved_at: row.client_approved_at,
    auto_complete_at: row.auto_complete_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
    ...(download !== undefined && { download }),
  };
}

async function loadRequest(user: AuthUser, scope: Scope, requestId: string) {
  const request = await repo.findRequest(requestId, staffRequestWhere(user, scope));
  if (!request) throw new NotFoundError('Service request not found');
  return request;
}

async function loadDeliverable(user: AuthUser, scope: Scope, deliverableId: string) {
  const row = await repo.find(deliverableId, staffRequestWhere(user, scope));
  if (!row) throw new NotFoundError('Deliverable not found');
  return row;
}

function wrongRequest(what: string): AppError {
  return new AppError(422, 'SOURCE_NOT_IN_REQUEST', `The ${what} does not belong to this request`);
}

/**
 * The version a new draft gets: the open version (no row of it delivered, approved or
 * superseded yet), else the next number. Drafts in other formats join the open version.
 */
function draftVersion(rows: readonly { version: number; status: string }[]): number {
  const max = Math.max(0, ...rows.map((r) => r.version));
  if (max === 0) return 1;
  const closed = rows.some(
    (r) => r.version === max && CLOSED_DELIVERABLE_STATUSES.includes(r.status),
  );
  return closed ? max + 1 : max;
}

/** The file contents for a transcript or subtitle source, or the uploaded file to link. */
async function prepareSource(request: AdminRequestRow, body: CreateDeliverableBody) {
  if (body.source === 'transcript') {
    const t = await repo.findTranscript(body.transcript_id);
    if (!t) throw new NotFoundError('Transcript not found');
    if (t.service_request_id !== request.id) throw wrongRequest('transcript');
    if (t.status === 'superseded') {
      throw new AppError(409, 'SOURCE_SUPERSEDED', 'This transcript version was replaced');
    }
    const [segments, speakers] = await Promise.all([
      transcriptsRepository.segments(t.id),
      transcriptsRepository.speakers(t.id),
    ]);
    const names = new Map(speakers.map((s) => [s.id, s.name ?? s.label]));
    const style = (body.style ?? t.style) as TranscriptStyle;
    const content = await renderExport(body.format, {
      title: `${request.reference}: ${request.projects.title}`,
      language: t.languages.name,
      style,
      timestamps: body.timestamps,
      segments: segments.map((s) => ({
        seq: s.seq,
        start_ms: Number(s.start_ms),
        end_ms: Number(s.end_ms),
        text: s.text,
        speaker: s.speaker_id ? (names.get(s.speaker_id) ?? null) : null,
      })),
    });
    return {
      generated: {
        content,
        name: `${request.reference}-transcript-v${t.version}-${style}.${body.format}`,
        mimeType: CONTENT_TYPES[body.format].split(';')[0],
      },
      format: body.format as string,
      source: { type: 'transcript', id: t.id, version: t.version } as DeliverableSource,
    };
  }
  if (body.source === 'subtitles') {
    const track = await repo.findTrack(body.track_id);
    if (!track) throw new NotFoundError('Subtitle track not found');
    if (track.service_request_id !== request.id) throw wrongRequest('subtitle track');
    if (track.status === 'superseded') {
      throw new AppError(409, 'SOURCE_SUPERSEDED', 'This subtitle version was replaced');
    }
    const cues = await subtitlesRepository.cues(track.id);
    const content = Buffer.from(
      renderSubtitles(
        body.format,
        cues.map((c) => ({ start_ms: Number(c.start_ms), end_ms: Number(c.end_ms), text: c.text })),
        { maxLineLength: body.max_line_length },
      ),
      'utf8',
    );
    return {
      generated: {
        content,
        name: `${request.reference}-subtitles-v${track.version}-${track.languages.code}.${body.format}`,
        mimeType: SUBTITLE_CONTENT_TYPES[body.format].split(';')[0],
      },
      format: body.format as string,
      source: { type: 'subtitles', id: track.id, version: track.version } as DeliverableSource,
    };
  }
  const file = await repo.findFile(body.file_id);
  if (!file || file.deleted_at) throw new NotFoundError('File not found');
  if (file.project_id !== request.project_id) throw wrongRequest('file');
  const problem =
    file.kind !== 'deliverable'
      ? 'Upload it with kind "deliverable"'
      : file.upload_status !== 'complete'
        ? 'The upload has not finished'
        : file.scan_status !== 'clean'
          ? 'The file has not passed the virus check'
          : (await repo.fileInUse(file.id))
            ? 'The file is already used by another deliverable'
            : null;
  if (problem) {
    throw new AppError(422, 'FILE_NOT_USABLE', problem, {
      kind: file.kind,
      upload_status: file.upload_status,
      scan_status: file.scan_status,
    });
  }
  const ext = file.original_name.toLowerCase().match(/\.([a-z0-9]{1,10})$/)?.[1];
  if (!ext) throw new AppError(422, 'FILE_NOT_USABLE', 'The file name needs an extension');
  return {
    generated: null,
    format: ext,
    source: { type: 'upload', id: file.id } as DeliverableSource,
    file,
  };
}

/** Moves an entity along its path to delivered (each step through the status machine). */
export async function deliverEntity(
  tx: Prisma.TransactionClient,
  entity: 'project' | 'service_request',
  id: string,
  from: string,
  actorId: string,
  reason: string,
): Promise<void> {
  let current = from;
  for (const to of PATH_TO_DELIVERED[current] ?? []) {
    if (entity === 'project') {
      await changeStatus(tx, 'project', id, to, {
        actor: 'staff',
        actorId,
        reason,
        expectedFrom: current,
      });
    } else {
      await changeStatus(tx, 'service_request', id, to, {
        actor: 'staff',
        actorId,
        reason,
        expectedFrom: current,
      });
    }
    current = to;
  }
}

export const adminDeliverablesService = {
  async create(
    user: AuthUser,
    scope: Scope,
    requestId: string,
    body: CreateDeliverableBody,
    context: AuditContext,
  ) {
    const request = await loadRequest(user, scope, requestId);
    if (!DRAFTABLE_REQUEST_STATUSES.includes(request.status)) {
      throw new AppError(
        409,
        'REQUEST_NOT_ACTIVE',
        'Deliverables cannot be made for this request now',
        {
          request_status: request.status,
        },
      );
    }
    const prepared = await prepareSource(request, body);

    // Generated files go to storage first (an unused object is harmless; a row without an object is not).
    let generated: { id: string; key: string; size: number; checksum: string } | null = null;
    if (prepared.generated) {
      const id = randomUUID();
      const key = storageKeys.project(request.project_id, id, prepared.generated.name);
      await storage().putObject(key, prepared.generated.content, prepared.generated.mimeType);
      generated = {
        id,
        key,
        size: prepared.generated.content.length,
        checksum: createHash('sha256').update(prepared.generated.content).digest('hex'),
      };
    }

    const deliverableId = await repo.transaction(async (tx) => {
      await repo.lockRequest(tx, request.id);
      const rows = await repo.versions(tx, request.id);
      const version = draftVersion(rows);
      const flags = { deliverable_source: prepared.source } as unknown as Prisma.InputJsonValue;
      let fileId: string;
      if (generated && prepared.generated) {
        await repo.createFile(tx, {
          id: generated.id,
          project_id: request.project_id,
          uploaded_by: user.id,
          kind: 'deliverable',
          original_name: prepared.generated.name,
          storage_key: generated.key,
          mime_type: prepared.generated.mimeType,
          size_bytes: generated.size,
          checksum_sha256: generated.checksum,
          upload_status: 'complete',
          // Made by the API from our own data: nothing to scan.
          scan_status: 'clean',
          quality_flags: flags,
        });
        fileId = generated.id;
      } else {
        fileId = prepared.source.id;
        await repo.setFileSource(tx, fileId, flags);
      }
      const sameDraft = rows.find(
        (r) => r.version === version && r.format === prepared.format && r.status === 'draft',
      );
      let id: string;
      if (sameDraft) {
        if (
          !(await repo.replaceDraftFile(tx, sameDraft.id, {
            fileId,
            createdBy: user.id,
            notes: body.notes ?? null,
          }))
        ) {
          throw new ConflictError('The draft was changed by someone else; reload and try again');
        }
        id = sameDraft.id;
      } else if (rows.some((r) => r.version === version && r.format === prepared.format)) {
        throw new AppError(
          409,
          'VERSION_NOT_OPEN',
          `Version ${version} in ${prepared.format} is already past draft`,
        );
      } else {
        id = (
          await repo.createDeliverable(tx, {
            service_request_id: request.id,
            file_id: fileId,
            version,
            format: prepared.format,
            status: 'draft',
            notes: body.notes ?? null,
            created_by: user.id,
          })
        ).id;
      }
      await auditService.log({
        action: sameDraft ? 'deliverable.replace_draft' : 'deliverable.create',
        entityType: 'deliverable',
        entityId: id,
        before: sameDraft ? { file_id: null } : null,
        after: { version, format: prepared.format, source: prepared.source, file_id: fileId },
        context,
        tx,
      });
      return id;
    });
    return toDeliverable((await repo.find(deliverableId, {}))!);
  },

  /** Every version with a signed download link when the staff member may download files. */
  async list(user: AuthUser, scope: Scope, requestId: string, context: AuditContext) {
    const request = await loadRequest(user, scope, requestId);
    const rows = await repo.list(request.id);
    const results = [];
    for (const row of rows) {
      const file = row.files;
      const allowed = await canAccessFile(
        user,
        {
          id: file.id,
          kind: file.kind,
          uploaded_by: file.uploaded_by,
          deleted_at: file.deleted_at,
          project_id: file.project_id,
          project: {
            client_user_id: request.projects.client_user_id,
            organisation_id: request.projects.organisation_id,
          },
        },
        'download',
      );
      let download: unknown = null;
      if (allowed && file.upload_status === 'complete') {
        const expiresIn = env.SIGNED_URL_TTL_SECONDS;
        download = {
          url: await storage().signDownloadUrl(file.storage_key, {
            expiresIn,
            filename: file.original_name,
            disposition: 'attachment',
            contentType: file.mime_type,
          }),
          expires_in: expiresIn,
          expires_at: new Date(Date.now() + expiresIn * 1000).toISOString(),
        };
        await auditService.log({
          action: 'file.download',
          entityType: 'file',
          entityId: file.id,
          before: null,
          after: { mode: 'deliverable_list', deliverable_id: row.id, project_id: file.project_id },
          context,
        });
      }
      results.push(toDeliverable(row, download));
    }
    return { count: results.length, results };
  },

  /**
   * Sends a draft (or approved) deliverable to the client. Needs the request's intake_check
   * and qa_review approved (409 NOT_READY_TO_DELIVER otherwise; super admins may override
   * with a reason) and, while delivery.require_payment is on, no unpaid issued invoice of the
   * project (409 PAYMENT_REQUIRED; not for organisations with payment terms; super admins may
   * override with payment_override and a reason). Moves the request (and the project when all
   * its requests are delivered or done) to delivered, supersedes earlier versions of the
   * format, finalises the transcript or track used, approves the deliver step, resolves open
   * revision requests and tells the client (with the optional message).
   */
  async publish(
    user: AuthUser,
    scope: Scope,
    deliverableId: string,
    body: PublishBody,
    context: AuditContext,
  ) {
    const row = await loadDeliverable(user, scope, deliverableId);
    await publishRows(user, [row], body, context);
    return toDeliverable((await repo.find(row.id, {}))!);
  },

  /**
   * POST /admin/requests/{id}/deliverables/publish-all: every draft of the request in one
   * transaction (all or nothing), with one notification to the client.
   */
  async publishAll(
    user: AuthUser,
    scope: Scope,
    requestId: string,
    body: PublishBody,
    context: AuditContext,
  ) {
    const request = await loadRequest(user, scope, requestId);
    const drafts = (await repo.list(request.id)).filter((r) => r.status === 'draft');
    if (!drafts.length) {
      throw new AppError(409, 'NO_DRAFTS', 'This request has no draft deliverables to publish');
    }
    await publishRows(user, drafts, body, context);
    const rows = await Promise.all(drafts.map((d) => repo.find(d.id, {})));
    return { count: rows.length, results: rows.map((r) => toDeliverable(r!)) };
  },

  /** DELETE /admin/deliverables/{id}: drafts only; a generated file is marked deleted. */
  async removeDraft(user: AuthUser, scope: Scope, deliverableId: string, context: AuditContext) {
    const row = await loadDeliverable(user, scope, deliverableId);
    const notDraft = (status: string) =>
      new AppError(
        409,
        'DELIVERABLE_NOT_DRAFT',
        'Only a draft can be deleted; a delivered version stays (a newer version replaces it)',
        { status },
      );
    if (row.status !== 'draft') throw notDraft(row.status);
    const source = sourceOf(row);
    await repo.transaction(async (tx) => {
      if (!(await repo.deleteDraft(tx, row.id))) {
        const current = await repo.find(row.id, {}, tx);
        throw notDraft(current?.status ?? 'deleted');
      }
      // Files made from a transcript or track belong to the draft; an upload stays usable.
      if (source && source.type !== 'upload') {
        await repo.markFileDeleted(tx, row.files.id, new Date());
      }
      await auditService.log({
        action: 'deliverable.delete_draft',
        entityType: 'deliverable',
        entityId: row.id,
        before: {
          version: row.version,
          format: row.format,
          status: row.status,
          file_id: row.files.id,
          source,
        },
        after: null,
        context,
        tx,
      });
    });
  },

  /**
   * GET /admin/deliverables/{id}/content: read-only preview for staff, as the client's
   * (text for txt, cues for srt and vtt, at most 1 MB), any status. Other formats: the file
   * with a short-lived signed link (inline for audio and video, a download otherwise) when the
   * staff member may download files, as in the deliverable list (audited).
   */
  async content(user: AuthUser, scope: Scope, deliverableId: string, context: AuditContext) {
    const row = await loadDeliverable(user, scope, deliverableId);
    const format = row.format.toLowerCase();
    const file = row.files;
    const base = {
      deliverable_id: row.id,
      status: row.status,
      version: row.version,
      format,
      file_id: file.id,
      file_name: file.original_name,
      size_bytes: Number(file.size_bytes),
      mime_type: file.mime_type,
      source: sourceOf(row),
    };
    if (file.deleted_at || file.upload_status !== 'complete') {
      throw new AppError(409, 'FILE_NOT_READY', 'The deliverable file is not available');
    }
    if (PREVIEW_TEXT_FORMATS.has(format) || PREVIEW_SUBTITLE_FORMATS.has(format)) {
      if (base.size_bytes > PREVIEW_MAX_BYTES) {
        throw new AppError(
          413,
          'CONTENT_TOO_LARGE_FOR_PREVIEW',
          'This file is too large to preview; download it instead',
          { size_bytes: base.size_bytes, max_bytes: PREVIEW_MAX_BYTES },
        );
      }
      const text = await readText(file.storage_key);
      if (PREVIEW_SUBTITLE_FORMATS.has(format)) {
        return { type: 'subtitles' as const, ...base, cues: parseSubtitles(text) };
      }
      return { type: 'text' as const, ...base, text };
    }
    const request = row.service_requests;
    const allowed = await canAccessFile(
      user,
      {
        id: file.id,
        kind: file.kind,
        uploaded_by: file.uploaded_by,
        deleted_at: file.deleted_at,
        project_id: file.project_id,
        project: {
          client_user_id: request.projects.client_user_id,
          organisation_id: request.projects.organisation_id,
        },
      },
      'download',
    );
    const media = /^(audio|video)\//.test(file.mime_type);
    let link: unknown = null;
    if (allowed) {
      const expiresIn = env.SIGNED_URL_TTL_SECONDS;
      const disposition = media ? 'inline' : 'attachment';
      link = {
        url: await storage().signDownloadUrl(file.storage_key, {
          expiresIn,
          filename: file.original_name,
          disposition,
          contentType: file.mime_type,
        }),
        disposition,
        expires_in: expiresIn,
        expires_at: new Date(Date.now() + expiresIn * 1000).toISOString(),
      };
      await auditService.log({
        action: 'file.download',
        entityType: 'file',
        entityId: file.id,
        before: null,
        after: { mode: 'deliverable_preview', deliverable_id: row.id, project_id: file.project_id },
        context,
      });
    }
    return {
      type: media ? ('media' as const) : ('file' as const),
      ...base,
      link,
      hint: allowed
        ? media
          ? 'Play it from the link.'
          : 'This format cannot be shown in the browser. Download the file to open it.'
        : 'You need files:download to open this file.',
    };
  },
};

/** Who an override needs: a super admin (403 SUPER_ADMIN_REQUIRED otherwise). */
function assertOverride(user: AuthUser, body: PublishBody): void {
  if ((body.override || body.payment_override) && !user.roles.includes('super_admin')) {
    throw new ForbiddenError('Only a super admin can override the delivery checks', {
      code: 'SUPER_ADMIN_REQUIRED',
    });
  }
}

/**
 * Publishes deliverables of one request in one transaction (see publish). One notification
 * to the client, for the first row, with the message and the number of files.
 */
async function publishRows(
  user: AuthUser,
  rows: readonly AdminDeliverableRow[],
  body: PublishBody,
  context: AuditContext,
): Promise<void> {
  for (const row of rows) {
    if (row.status !== 'draft' && row.status !== 'approved') {
      throw new AppError(
        409,
        'INVALID_STATUS_TRANSITION',
        `Only a draft or approved deliverable can be published (this one is ${row.status})`,
        { entity: 'deliverable', from: row.status, to: 'delivered', deliverable_id: row.id },
      );
    }
    if (row.files.upload_status !== 'complete' || row.files.scan_status !== 'clean') {
      throw new AppError(409, 'FILE_NOT_READY', 'The deliverable file is not ready to send', {
        deliverable_id: row.id,
      });
    }
  }
  assertOverride(user, body);
  const request = rows[0].service_requests;
  const [days, requirePayment] = await Promise.all([
    settingsService.deliverableAutoCompleteDays(),
    settingsService.deliveryRequiresPayment(),
  ]);

  const outcome = await repo.transaction(async (tx) => {
    const requestStatus = await repo.lockRequest(tx, request.id);
    if (!(requestStatus in PATH_TO_DELIVERED)) {
      throw new AppError(409, 'REQUEST_NOT_ACTIVE', 'This request cannot be delivered now', {
        request_status: requestStatus,
      });
    }
    const gates = await repo.gateTasks(tx, request.id);
    const missing = (['intake_check', 'qa_review'] as const).flatMap(
      (type): { task_type: string; status: string; reference: string | null }[] => {
        const tasks = gates.filter((t) => t.task_type === type);
        if (!tasks.length) return [{ task_type: type, status: 'missing', reference: null }];
        return tasks
          .filter((t) => t.status !== 'approved')
          .map((t) => ({ task_type: type, status: t.status, reference: t.reference }));
      },
    );
    if (missing.length && !body.override) {
      throw new AppError(
        409,
        'NOT_READY_TO_DELIVER',
        'The intake check and quality review must be approved before delivery',
        { missing },
      );
    }

    // Payment gate (setting delivery.require_payment).
    let unpaid: ReturnType<typeof toUnpaidInvoice>[] = [];
    if (requirePayment && (await repo.paymentTermsDays(tx, request.project_id)) <= 0) {
      unpaid = (await repo.unpaidInvoices(tx, request.project_id)).map(toUnpaidInvoice);
      if (unpaid.length && !body.payment_override) {
        throw new AppError(
          409,
          'PAYMENT_REQUIRED',
          'The invoice must be paid before the work is delivered',
          {
            invoices: unpaid,
            setting: 'delivery.require_payment',
            override: 'A super admin may publish with payment_override and a reason',
          },
        );
      }
    }

    const now = new Date();
    const autoCompleteAt = new Date(now.getTime() + days * DAY_MS);
    let superseded = 0;
    for (const row of rows) {
      if (
        !(await repo.markDelivered(tx, row.id, row.status, { deliveredAt: now, autoCompleteAt }))
      ) {
        throw new ConflictError(
          'The deliverable was changed by someone else; reload and try again',
        );
      }
      superseded += await repo.supersedeEarlier(tx, request.id, row.format, row.version);
      const source = sourceOf(row);
      if (source?.type === 'transcript') await repo.finaliseTranscript(tx, source.id);
      if (source?.type === 'subtitles') await repo.finaliseTrack(tx, source.id);
      if (body.message) {
        const flags = (row.files.quality_flags ?? {}) as Record<string, unknown>;
        await repo.setFileSource(tx, row.files.id, {
          ...flags,
          delivery_message: { text: body.message, by: user.id, at: now.toISOString() },
        });
      }
    }
    const versions = [...new Set(rows.map((r) => `v${r.version}`))].join(', ');
    const formats = rows.map((r) => r.format).join(', ');
    const reason = `Deliverable ${versions} (${formats}) delivered`;
    await deliverEntity(tx, 'service_request', request.id, requestStatus, user.id, reason);

    const statuses = (await repo.requestStatuses(tx, request.project_id)).map((r) => r.status);
    const allOut = statuses.every((s) => ['delivered', 'completed', 'cancelled'].includes(s));
    const projectStatus = await repo.projectStatus(tx, request.project_id);
    if (allOut && projectStatus in PATH_TO_DELIVERED) {
      await deliverEntity(
        tx,
        'project',
        request.project_id,
        projectStatus,
        user.id,
        'All requests delivered',
      );
    }
    for (const task of await repo.openDeliverTasks(tx, request.id)) {
      if (await repo.approveTask(tx, task.id, task.status, now)) {
        await recordStatusHistory(tx, 'task', task.id, task.status, 'approved', user.id, reason);
      }
    }
    const revisionsResolved = await repo.resolveOpenRevisions(tx, request.id, user.id, now);

    for (const row of rows) {
      if (missing.length) {
        await auditService.log({
          action: 'deliverable.publish_override',
          entityType: 'deliverable',
          entityId: row.id,
          before: { missing },
          after: { reason: body.reason },
          context,
          tx,
        });
      }
      if (unpaid.length) {
        await auditService.log({
          action: 'deliverable.publish_payment_override',
          entityType: 'deliverable',
          entityId: row.id,
          before: { invoices: unpaid },
          after: { reason: body.reason },
          context,
          tx,
        });
      }
      await auditService.log({
        action: 'deliverable.publish',
        entityType: 'deliverable',
        entityId: row.id,
        before: { status: row.status, request_status: requestStatus },
        after: {
          status: 'delivered',
          request_status: 'delivered',
          superseded,
          source: sourceOf(row),
          auto_complete_days: days,
          message: body.message ?? null,
          published_with: rows.length > 1 ? rows.map((r) => r.id) : undefined,
          revisions_resolved: revisionsResolved,
        },
        context,
        tx,
      });
    }
    return { superseded };
  });
  notificationService.notifyDeliverableReady({
    deliverableId: rows[0].id,
    message: body.message ?? null,
    count: rows.length,
  });
  logger.info(
    {
      event: 'deliverable.published',
      deliverable_ids: rows.map((r) => r.id),
      superseded: outcome.superseded,
    },
    'Deliverable published',
  );
}

function toUnpaidInvoice(row: {
  id: string;
  reference: string;
  status: string;
  currency: string;
  total: Prisma.Decimal;
  amount_paid: Prisma.Decimal;
  due_at: Date | null;
}) {
  return {
    id: row.id,
    reference: row.reference,
    status: row.status,
    currency: row.currency,
    total: formatMoney(row.total),
    amount_paid: formatMoney(row.amount_paid),
    balance_due: formatMoney(row.total.minus(row.amount_paid)),
    due_at: row.due_at ? formatDate(row.due_at) : null,
  };
}
