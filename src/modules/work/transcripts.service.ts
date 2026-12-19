import { randomUUID } from 'node:crypto';
import { AppError, NotFoundError, ValidationError } from '../../common/errors.js';
import type { AuthUser } from '../../common/types.js';
import { usesTranscriptEditor } from '../../config/transcripts.js';
import { logger } from '../../lib/logger.js';
import { storage } from '../../lib/storage.js';
import { auditService, type AuditContext } from '../../services/audit.service.js';
import { overlaps, type CheckIssue, type SegmentForCheck } from './transcript-checks.js';
import { CONTENT_TYPES, renderExport, type TranscriptStyle } from './transcript-export.js';
import {
  transcriptsRepository as repo,
  type SegmentRow,
  type SegmentWrite,
  type SpeakerRow,
  type TranscriptRow,
} from './transcripts.repository.js';
import type {
  BulkSaveBody,
  CreateSpeakerBody,
  ExportQuery,
  InsertSegmentBody,
  PatchSegmentBody,
  PatchSpeakerBody,
} from './transcripts.schema.js';
import { waveformTool, type WaveformPeaks } from './waveform.js';
import { editorContext } from './editor-context.js';
import { blockedEditError } from './task-blocked.js';
import { workRepository } from './work.repository.js';

/** Task statuses in which the linguist may change the transcript. */
const EDITABLE_TASK_STATUSES = ['in_progress', 'returned'];

type Tx = Parameters<Parameters<typeof repo.transaction>[0]>[0];
type VisibleTranscript = NonNullable<Awaited<ReturnType<typeof repo.findVisible>>>;

const durationMs = (file: TranscriptRow['files']) =>
  file.duration_seconds === null ? null : Math.round(Number(file.duration_seconds) * 1000);

function toTranscript(row: TranscriptRow) {
  return {
    id: row.id,
    request: { id: row.service_requests.id, reference: row.service_requests.reference },
    project: row.service_requests.projects,
    file: { id: row.files.id, name: row.files.original_name, duration_ms: durationMs(row.files) },
    language: row.languages,
    style: row.style,
    version: row.version,
    status: row.status,
    origin: row.origin,
    word_count: row.word_count,
    average_confidence: row.average_confidence === null ? null : row.average_confidence.toFixed(4),
    /** Send this back as base_version on the next bulk save. */
    base_version: row.updated_at.toISOString(),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function toSegment(row: SegmentRow) {
  return {
    id: row.id,
    seq: row.seq,
    start_ms: Number(row.start_ms),
    end_ms: Number(row.end_ms),
    text: row.text,
    speaker_id: row.speaker_id,
    confidence: row.confidence === null ? null : row.confidence.toFixed(4),
    is_unclear: row.is_unclear,
    edited_by: row.edited_by,
    updated_at: row.updated_at,
  };
}

const toSpeaker = (row: SpeakerRow) => row;

const forCheck = (row: SegmentRow): SegmentForCheck => ({
  id: row.id,
  seq: row.seq,
  start_ms: Number(row.start_ms),
  end_ms: Number(row.end_ms),
  text: row.text,
  speaker_id: row.speaker_id,
  is_unclear: row.is_unclear,
});

async function state(transcriptId: string, editable: boolean, db?: Tx) {
  const [transcript, speakers, segments] = await Promise.all([
    repo.find(transcriptId, db),
    repo.speakers(transcriptId, db),
    repo.segments(transcriptId, db),
  ]);
  return {
    transcript: toTranscript(transcript),
    editable,
    speakers: speakers.map(toSpeaker),
    segments: segments.map(toSegment),
  };
}

const isEditable = (row: VisibleTranscript) =>
  row.service_requests.tasks.some((t) => EDITABLE_TASK_STATUSES.includes(t.status));

async function loadVisible(user: AuthUser, transcriptId: string): Promise<VisibleTranscript> {
  const row = await repo.findVisible(transcriptId, user.id);
  if (!row) throw new NotFoundError('Transcript not found');
  return row;
}

/** Visible, and one of the linguist's tasks on it is in progress or returned. */
async function loadEditable(user: AuthUser, transcriptId: string): Promise<VisibleTranscript> {
  const row = await loadVisible(user, transcriptId);
  if (!isEditable(row)) {
    const blocked = await blockedEditError(row.service_request_id, row.service_requests.tasks);
    if (blocked) throw blocked;
    throw new AppError(
      409,
      'TASK_NOT_EDITABLE',
      'Start the task before editing (only tasks in progress or returned can be edited)',
      { task_statuses: row.service_requests.tasks.map((t) => t.status) },
    );
  }
  if (row.status === 'final' || row.status === 'superseded') {
    throw new AppError(
      409,
      'TRANSCRIPT_NOT_EDITABLE',
      'This version was delivered and cannot change; open the task again to work on a new version',
      { status: row.status, version: row.version },
    );
  }
  return row;
}

function invalidSegments(issues: CheckIssue[]): AppError {
  return new AppError(422, 'INVALID_SEGMENTS', 'Some segments are not valid', { issues });
}

async function checkSpeaker(tx: Tx, transcriptId: string, speakerId: string | null | undefined) {
  if (!speakerId) return;
  const speakers = await repo.speakerIds(tx, transcriptId);
  if (!speakers.some((s) => s.id === speakerId)) {
    throw invalidSegments([
      { code: 'UNKNOWN_SPEAKER', message: 'The speaker is not part of this transcript' },
    ]);
  }
}

/** Overlap check of one segment against its neighbours (before and after). */
function checkNeighbours(
  segment: { start_ms: number; end_ms: number; seq: number },
  before: SegmentRow | undefined,
  after: SegmentRow | undefined,
) {
  const list = [
    ...(before ? [forCheck(before)] : []),
    { ...segment, text: '', speaker_id: null, is_unclear: false },
    ...(after ? [forCheck(after)] : []),
  ];
  const issues = overlaps(list);
  if (issues.length) throw invalidSegments(issues);
}

async function lockAt(tx: Tx, transcriptId: string): Promise<void> {
  if (!(await repo.lock(tx, transcriptId))) throw new NotFoundError('Transcript not found');
}

/** The transcript after a single change: what the editor needs to keep base_version current. */
async function summary(tx: Tx, transcriptId: string) {
  return toTranscript(await repo.find(transcriptId, tx));
}

export const transcriptsService = {
  /**
   * GET /work/tasks/{id}/transcript: the current transcript of the task's request and file,
   * created as a draft (version 1, origin human) the first time.
   */
  async openForTask(user: AuthUser, taskId: string, context: AuditContext) {
    const task = await workRepository.findOwn(user.id, taskId);
    if (!task) throw new NotFoundError('Task not found');
    const request = task.service_requests;
    if (!usesTranscriptEditor(task.task_type, request.services.code)) {
      throw new AppError(409, 'TRANSCRIPT_NOT_AVAILABLE', 'This task does not use a transcript', {
        task_type: task.task_type,
        service: request.services.code,
      });
    }
    if (!request.file_id) {
      throw new AppError(409, 'NO_SOURCE_FILE', 'This order has no media file yet');
    }
    if (!request.source_language_id) {
      throw new AppError(409, 'NO_SOURCE_LANGUAGE', 'This order has no source language');
    }
    let transcript = await repo.findCurrent(request.id, request.file_id);
    if (!transcript) {
      const options = (request.options ?? {}) as Record<string, unknown>;
      await repo.createDraftIfMissing({
        requestId: request.id,
        fileId: request.file_id,
        languageId: request.source_language_id,
        style: options.verbatim === true ? 'verbatim' : 'clean',
        createdBy: user.id,
      });
      transcript = await repo.findCurrent(request.id, request.file_id);
    } else if (transcript.status === 'final' && EDITABLE_TASK_STATUSES.includes(task.status)) {
      // Delivered versions never change: rework (after a revision) goes into a new version.
      await repo.copyToNextVersion(transcript, user.id);
      transcript = await repo.findCurrent(request.id, request.file_id);
    }
    const [current, extras] = await Promise.all([
      state(transcript!.id, EDITABLE_TASK_STATUSES.includes(task.status)),
      editorContext(user, task, request.file_id, context),
    ]);
    return { ...current, ...extras };
  },

  /** What the submit checks need, or null when there is no transcript yet. */
  async checkInput(requestId: string, fileId: string | null) {
    if (!fileId) return null;
    const transcript = await repo.findCurrent(requestId, fileId);
    if (!transcript) return null;
    const [segments, speakers] = await Promise.all([
      repo.segments(transcript.id),
      repo.speakers(transcript.id),
    ]);
    return {
      segments: segments.map(forCheck),
      speakerCount: speakers.length,
      durationMs: durationMs(transcript.files),
    };
  },

  /**
   * PUT .../segments (auto-save): replaces the segment list in one transaction. The
   * transcript row is locked and base_version must equal its updated_at (to the millisecond);
   * otherwise 409 VERSION_CONFLICT with the current server state.
   */
  async bulkSave(user: AuthUser, transcriptId: string, body: BulkSaveBody) {
    await loadEditable(user, transcriptId);
    return repo.transaction(async (tx) => {
      const current = await repo.lock(tx, transcriptId);
      if (!current) throw new NotFoundError('Transcript not found');
      if (current.getTime() !== new Date(body.base_version).getTime()) {
        throw new AppError(
          409,
          'VERSION_CONFLICT',
          'The transcript was saved from somewhere else; reload it and apply your changes again',
          { base_version: body.base_version, current: await state(transcriptId, true, tx) },
        );
      }
      const [existing, speakers] = await Promise.all([
        repo.segments(transcriptId, tx),
        repo.speakerIds(tx, transcriptId),
      ]);
      const byId = new Map(existing.map((s) => [s.id, s]));
      const speakerIds = new Set(speakers.map((s) => s.id));
      const ordered =
        body.segments[0]?.seq !== undefined
          ? [...body.segments].sort((a, b) => a.seq! - b.seq!)
          : body.segments;

      const issues: CheckIssue[] = [];
      const writes = ordered.map((s, index) => {
        const seq = index + 1;
        const old = s.id ? byId.get(s.id) : undefined;
        if (s.id && !old) {
          issues.push({
            code: 'UNKNOWN_SEGMENT',
            message: `Segment ${seq} is not part of this transcript`,
            seq,
            segment_id: s.id,
          });
        }
        const speakerId = s.speaker_id !== undefined ? s.speaker_id : (old?.speaker_id ?? null);
        if (speakerId && !speakerIds.has(speakerId)) {
          issues.push({
            code: 'UNKNOWN_SPEAKER',
            message: `Segment ${seq} has a speaker that is not part of this transcript`,
            seq,
            segment_id: s.id ?? null,
          });
        }
        const write: SegmentWrite = {
          id: old ? old.id : randomUUID(),
          seq,
          start_ms: s.start_ms,
          end_ms: s.end_ms,
          text: s.text,
          speaker_id: speakerId,
          is_unclear: s.is_unclear ?? old?.is_unclear ?? false,
          changed: true,
        };
        if (old) {
          write.changed =
            Number(old.start_ms) !== write.start_ms ||
            Number(old.end_ms) !== write.end_ms ||
            old.text !== write.text ||
            old.speaker_id !== write.speaker_id ||
            old.is_unclear !== write.is_unclear;
        }
        return { write, isNew: !old };
      });
      issues.push(
        ...overlaps(writes.map((w) => ({ ...w.write, id: w.isNew ? null : w.write.id }))),
      );
      if (issues.length) throw invalidSegments(issues);

      const now = new Date();
      const kept = writes.filter((w) => !w.isNew).map((w) => w.write);
      const added = writes.filter((w) => w.isNew).map((w) => w.write);
      await repo.releaseSeqs(tx, transcriptId);
      const deleted = await repo.deleteSegmentsExcept(
        tx,
        transcriptId,
        kept.map((w) => w.id),
      );
      await repo.updateSegments(tx, transcriptId, kept, user.id, now);
      await repo.insertSegments(tx, transcriptId, added, user.id, now);
      await repo.recomputeStats(tx, transcriptId, now);
      return {
        ...(await state(transcriptId, true, tx)),
        saved: {
          updated: kept.filter((w) => w.changed).length,
          inserted: added.length,
          deleted: deleted.length,
          // Segments sent back with their id keep it (review line comments point at them);
          // new segments get new ids, listed with the ids of the segments removed.
          inserted_ids: added.map((w) => w.id),
          removed_ids: deleted,
        },
      };
    });
  },

  /** POST .../segments: inserts at `seq` (default: last); later segments move down one. */
  async insertSegment(user: AuthUser, transcriptId: string, body: InsertSegmentBody) {
    await loadEditable(user, transcriptId);
    return repo.transaction(async (tx) => {
      await lockAt(tx, transcriptId);
      const count = await repo.segmentCount(tx, transcriptId);
      const position = Math.min(body.seq ?? count + 1, count + 1);
      await checkSpeaker(tx, transcriptId, body.speaker_id);
      const around = await repo.atSeqs(tx, transcriptId, [position - 1, position]);
      checkNeighbours(
        { seq: position, start_ms: body.start_ms, end_ms: body.end_ms },
        around.find((s) => s.seq === position - 1),
        around.find((s) => s.seq === position),
      );
      const now = new Date();
      await repo.openGap(tx, transcriptId, position);
      const id = randomUUID();
      await repo.insertSegments(
        tx,
        transcriptId,
        [
          {
            id,
            seq: position,
            start_ms: body.start_ms,
            end_ms: body.end_ms,
            text: body.text,
            speaker_id: body.speaker_id ?? null,
            is_unclear: body.is_unclear ?? false,
          },
        ],
        user.id,
        now,
      );
      await repo.recomputeStats(tx, transcriptId, now);
      const segment = await repo.findSegment(tx, transcriptId, id);
      return { segment: toSegment(segment!), transcript: await summary(tx, transcriptId) };
    });
  },

  async updateSegment(
    user: AuthUser,
    transcriptId: string,
    segmentId: string,
    body: PatchSegmentBody,
  ) {
    await loadEditable(user, transcriptId);
    return repo.transaction(async (tx) => {
      await lockAt(tx, transcriptId);
      const old = await repo.findSegment(tx, transcriptId, segmentId);
      if (!old) throw new NotFoundError('Segment not found');
      const start = body.start_ms ?? Number(old.start_ms);
      const end = body.end_ms ?? Number(old.end_ms);
      if (start >= end) {
        throw new ValidationError('The request is not valid', {
          issues: [{ path: 'end_ms', message: 'start_ms must be before end_ms' }],
        });
      }
      await checkSpeaker(tx, transcriptId, body.speaker_id);
      const around = await repo.atSeqs(tx, transcriptId, [old.seq - 1, old.seq + 1]);
      checkNeighbours(
        { seq: old.seq, start_ms: start, end_ms: end },
        around.find((s) => s.seq === old.seq - 1),
        around.find((s) => s.seq === old.seq + 1),
      );
      const now = new Date();
      const segment = await repo.updateSegment(tx, segmentId, {
        ...(body.start_ms !== undefined && { start_ms: body.start_ms }),
        ...(body.end_ms !== undefined && { end_ms: body.end_ms }),
        ...(body.text !== undefined && { text: body.text }),
        ...(body.speaker_id !== undefined && { speaker_id: body.speaker_id }),
        ...(body.is_unclear !== undefined && { is_unclear: body.is_unclear }),
        edited_by: user.id,
        updated_at: now,
      });
      await repo.recomputeStats(tx, transcriptId, now);
      return { segment: toSegment(segment), transcript: await summary(tx, transcriptId) };
    });
  },

  /** DELETE: later segments move up one, so seq stays 1..n. */
  async deleteSegment(user: AuthUser, transcriptId: string, segmentId: string) {
    await loadEditable(user, transcriptId);
    return repo.transaction(async (tx) => {
      await lockAt(tx, transcriptId);
      const old = await repo.findSegment(tx, transcriptId, segmentId);
      if (!old) throw new NotFoundError('Segment not found');
      await repo.deleteSegment(tx, segmentId);
      await repo.closeGap(tx, transcriptId, old.seq);
      await repo.recomputeStats(tx, transcriptId, new Date());
      return { deleted: segmentId, transcript: await summary(tx, transcriptId) };
    });
  },

  async listSpeakers(user: AuthUser, transcriptId: string) {
    await loadVisible(user, transcriptId);
    return { results: (await repo.speakers(transcriptId)).map(toSpeaker) };
  },

  async createSpeaker(user: AuthUser, transcriptId: string, body: CreateSpeakerBody) {
    await loadEditable(user, transcriptId);
    return repo.transaction(async (tx) => {
      await lockAt(tx, transcriptId);
      await assertLabelFree(tx, transcriptId, body.label);
      return toSpeaker(
        await repo.createSpeaker(tx, {
          transcript_id: transcriptId,
          label: body.label,
          name: body.name ?? null,
          gender: body.gender ?? null,
          age_range: body.age_range ?? null,
        }),
      );
    });
  },

  /** Rename or describe a speaker. Speakers cannot be deleted in Phase 1. */
  async updateSpeaker(
    user: AuthUser,
    transcriptId: string,
    speakerId: string,
    body: PatchSpeakerBody,
  ) {
    await loadEditable(user, transcriptId);
    return repo.transaction(async (tx) => {
      await lockAt(tx, transcriptId);
      const speaker = await repo.findSpeaker(transcriptId, speakerId, tx);
      if (!speaker) throw new NotFoundError('Speaker not found');
      if (body.label !== undefined) await assertLabelFree(tx, transcriptId, body.label, speakerId);
      return toSpeaker(await repo.updateSpeaker(tx, speakerId, body));
    });
  },

  /**
   * Waveform peaks for the transcript's media: from the storage cache, else made with ffmpeg
   * and cached at waveforms/{file_id}.json. 503 WAVEFORM_UNAVAILABLE without ffmpeg.
   */
  async waveform(
    user: AuthUser,
    transcriptId: string,
  ): Promise<WaveformPeaks & { file_id: string; cached: boolean }> {
    const row = await loadVisible(user, transcriptId);
    const file = row.files;
    const cacheKey = `waveforms/${file.id}.json`;
    const store = storage();
    const cached = await readJson(cacheKey);
    if (cached) return { ...cached, file_id: file.id, cached: true };

    const tool = waveformTool();
    if (!(await tool.available())) {
      throw new AppError(
        503,
        'WAVEFORM_UNAVAILABLE',
        'Waveforms are not available on this server (ffmpeg is not installed or FFMPEG_PATH is wrong). Editing still works without it.',
      );
    }
    if (!(await store.headObject(file.storage_key))) {
      throw new AppError(409, 'FILE_NOT_READY', 'The media file is not in storage yet');
    }
    const source =
      (await store.localPath(file.storage_key)) ??
      (await store.signDownloadUrl(file.storage_key, { expiresIn: 900 }));
    let peaks: WaveformPeaks;
    try {
      peaks = await tool.peaks(source);
    } catch (err) {
      // The message can hold the source; log only the file id.
      logger.warn(
        { event: 'waveform.failed', file_id: file.id, err: (err as Error).name },
        'Waveform failed',
      );
      throw new AppError(
        422,
        'MEDIA_NOT_DECODABLE',
        'The media file could not be read to draw its waveform',
      );
    }
    await store.putObject(cacheKey, Buffer.from(JSON.stringify(peaks)), 'application/json');
    return { ...peaks, file_id: file.id, cached: false };
  },

  /** TXT, SRT, CSV or DOCX in the transcript's style (or the one asked for). Audited. */
  async export(user: AuthUser, transcriptId: string, query: ExportQuery, context: AuditContext) {
    const row = await loadVisible(user, transcriptId);
    const [segments, speakers] = await Promise.all([
      repo.segments(transcriptId),
      repo.speakers(transcriptId),
    ]);
    const names = new Map(speakers.map((s) => [s.id, s.name ?? s.label]));
    const style = (query.style ?? row.style) as TranscriptStyle;
    const request = row.service_requests;
    const body = await renderExport(query.format, {
      title: `${request.reference}: ${request.projects.title}`,
      language: row.languages.name,
      style,
      segments: segments.map((s) => ({
        seq: s.seq,
        start_ms: Number(s.start_ms),
        end_ms: Number(s.end_ms),
        text: s.text,
        speaker: s.speaker_id ? (names.get(s.speaker_id) ?? null) : null,
      })),
    });
    await auditService.log({
      action: 'transcript.export',
      entityType: 'transcript',
      entityId: transcriptId,
      before: null,
      after: { format: query.format, style, version: row.version },
      context,
    });
    return {
      body,
      contentType: CONTENT_TYPES[query.format],
      fileName: `${request.reference}-transcript-v${row.version}-${style}.${query.format}`,
    };
  },
};

async function assertLabelFree(tx: Tx, transcriptId: string, label: string, exceptId?: string) {
  const speakers = await repo.speakerIds(tx, transcriptId);
  const clash = speakers.find(
    (s) => s.id !== exceptId && s.label.toLowerCase() === label.toLowerCase(),
  );
  if (clash) {
    throw new AppError(409, 'SPEAKER_LABEL_EXISTS', 'Another speaker already has this label', {
      label,
    });
  }
}

async function readJson(key: string): Promise<WaveformPeaks | null> {
  const stream = await storage().getObjectStream(key);
  if (!stream) return null;
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as WaveformPeaks;
  } catch {
    return null;
  }
}
