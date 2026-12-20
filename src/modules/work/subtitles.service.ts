import { randomUUID } from 'node:crypto';
import { AppError, NotFoundError, ValidationError } from '../../common/errors.js';
import type { AuthUser } from '../../common/types.js';
import {
  MAX_CUE_DURATION_MS,
  MIN_CUE_DURATION_MS,
  SUBTITLE_SERVICES,
  SUBTITLE_TASK_TYPES,
} from '../../config/subtitle-rules.js';
import { auditService, type AuditContext } from '../../services/audit.service.js';
import { settingsService } from '../../services/settings.service.js';
import {
  checkTrack,
  derivedFields,
  type CheckLimits,
  type CueForCheck,
  type CueIssue,
} from './subtitle-checks.js';
import { renderSubtitles, SUBTITLE_CONTENT_TYPES } from './subtitle-export.js';
import {
  subtitlesRepository as repo,
  type CueRow,
  type CueWrite,
  type TrackRow,
} from './subtitles.repository.js';
import type {
  BulkCuesBody,
  InsertCueBody,
  PatchCueBody,
  SubtitleExportQuery,
} from './subtitles.schema.js';
import { editorContext } from './editor-context.js';
import { blockedEditError } from './task-blocked.js';
import { transcriptToCues } from './transcript-import.js';
import { workRepository } from './work.repository.js';

/** Task statuses in which the linguist may change the track. */
const EDITABLE_TASK_STATUSES = ['in_progress', 'returned'];
/** Track statuses that can be edited (final and superseded never change). */
const EDITABLE_TRACK_STATUSES = ['draft', 'in_review'];

type Tx = Parameters<Parameters<typeof repo.transaction>[0]>[0];
type VisibleTrack = NonNullable<Awaited<ReturnType<typeof repo.findVisible>>>;

/** Subtitle timing and proofreading of subtitling orders use the subtitle editor. */
export const hasSubtitles = (row: {
  task_type: string;
  service_requests: { services: { code: string } };
}) =>
  SUBTITLE_TASK_TYPES.includes(row.task_type) &&
  SUBTITLE_SERVICES.includes(row.service_requests.services.code);

function toTrack(row: TrackRow) {
  const file = row.service_requests.files;
  return {
    id: row.id,
    request: { id: row.service_requests.id, reference: row.service_requests.reference },
    project: row.service_requests.projects,
    language: row.languages,
    track_type: row.track_type,
    format: row.format,
    version: row.version,
    status: row.status,
    frame_rate: row.frame_rate === null ? null : row.frame_rate.toString(),
    media_duration_ms:
      file?.duration_seconds == null ? null : Math.round(Number(file.duration_seconds) * 1000),
    /** Send this back as base_version on the next bulk save. */
    base_version: row.updated_at.toISOString(),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function toCue(row: CueRow) {
  return {
    id: row.id,
    seq: row.seq,
    start_ms: Number(row.start_ms),
    end_ms: Number(row.end_ms),
    text: row.text,
    char_count: row.char_count,
    reading_speed_cps: row.reading_speed_cps === null ? null : row.reading_speed_cps.toFixed(2),
    warnings: row.warnings,
    updated_at: row.updated_at,
  };
}

const forCheck = (row: CueRow): CueForCheck => ({
  id: row.id,
  seq: row.seq,
  start_ms: Number(row.start_ms),
  end_ms: Number(row.end_ms),
  text: row.text,
});

async function state(trackId: string, editable: boolean, db?: Tx) {
  const [track, cues] = await Promise.all([repo.find(trackId, db), repo.cues(trackId, db)]);
  return {
    track: toTrack(track),
    editable: editable && EDITABLE_TRACK_STATUSES.includes(track.status),
    cues: cues.map(toCue),
  };
}

async function loadVisible(user: AuthUser, trackId: string): Promise<VisibleTrack> {
  const row = await repo.findVisible(trackId, user.id);
  if (!row) throw new NotFoundError('Subtitle track not found');
  return row;
}

async function loadEditable(user: AuthUser, trackId: string): Promise<VisibleTrack> {
  const row = await loadVisible(user, trackId);
  if (!row.service_requests.tasks.some((t) => EDITABLE_TASK_STATUSES.includes(t.status))) {
    const blocked = await blockedEditError(row.service_request_id, row.service_requests.tasks);
    if (blocked) throw blocked;
    throw new AppError(
      409,
      'TASK_NOT_EDITABLE',
      'Start the task before editing (only tasks in progress or returned can be edited)',
      { task_statuses: row.service_requests.tasks.map((t) => t.status) },
    );
  }
  if (!EDITABLE_TRACK_STATUSES.includes(row.status)) {
    throw new AppError(
      409,
      'TRACK_NOT_EDITABLE',
      'This version was delivered and cannot change; open the task again to work on a new version',
      { status: row.status, version: row.version },
    );
  }
  return row;
}

/**
 * Derived fields of every cue, in order (gap rules depend on the cue before). The warnings use
 * the review limits (settings quality.checks.*), so the editor and the reviewer agree.
 */
function withDerived(
  cues: readonly Omit<CueWrite, 'char_count' | 'reading_speed_cps' | 'warnings'>[],
  limits: CheckLimits,
): CueWrite[] {
  return cues.map((cue, i) => ({ ...cue, ...derivedFields(cue, cues[i - 1], limits) }));
}

/** After a single change: recompute and store every cue's derived fields, touch the track. */
async function refresh(tx: Tx, trackId: string, now: Date, limits: CheckLimits): Promise<void> {
  const cues = await repo.cues(trackId, tx);
  await repo.updateCues(
    tx,
    trackId,
    withDerived(
      cues.map((c) => ({
        id: c.id,
        seq: c.seq,
        start_ms: Number(c.start_ms),
        end_ms: Number(c.end_ms),
        text: c.text,
      })),
      limits,
    ),
    now,
  );
  await repo.touch(tx, trackId, now);
}

async function lockAt(tx: Tx, trackId: string): Promise<void> {
  if (!(await repo.lock(tx, trackId))) throw new NotFoundError('Subtitle track not found');
}

export const subtitlesService = {
  /**
   * GET /work/tasks/{id}/subtitles: the current track of the request. Version 1 (draft, srt,
   * target language or else source) is created the first time; when the current version is
   * final and the task is being worked on, version + 1 is created with the same cues. No
   * cues are made from the transcript here (POST .../auto-segment is Phase 2).
   */
  async openForTask(user: AuthUser, taskId: string, context: AuditContext) {
    const task = await workRepository.findOwn(user.id, taskId);
    if (!task) throw new NotFoundError('Task not found');
    if (!hasSubtitles(task)) {
      throw new AppError(409, 'SUBTITLES_NOT_AVAILABLE', 'This task does not use subtitles', {
        task_type: task.task_type,
        service: task.service_requests.services.code,
      });
    }
    const request = task.service_requests;
    const languageId = request.target_language_id ?? request.source_language_id;
    if (!languageId) {
      throw new AppError(409, 'NO_LANGUAGE', 'This order has no language set');
    }
    const editable = EDITABLE_TASK_STATUSES.includes(task.status);
    let track = await repo.findCurrent(request.id);
    if (!track) {
      await repo.createIfMissing({ requestId: request.id, languageId, version: 1 });
      track = await repo.findCurrent(request.id);
    } else if (track.status === 'final' && editable) {
      await repo.copyToNextVersion({ id: track.id, version: track.version, requestId: request.id });
      track = await repo.findCurrent(request.id);
    }
    const [current, extras] = await Promise.all([
      state(track!.id, editable),
      editorContext(user, task, request.file_id, context),
    ]);
    return { ...current, ...extras };
  },

  /** What submit needs: the current track's cues, or null when there is no track. */
  async checkInput(requestId: string): Promise<CueForCheck[] | null> {
    const track = await repo.findCurrent(requestId);
    if (!track) return null;
    return (await repo.cues(track.id)).map(forCheck);
  },

  /**
   * PUT .../cues (auto-save): replaces the cue list in one transaction; base_version must
   * equal the track's updated_at (to the millisecond), else 409 VERSION_CONFLICT with the
   * current state. Derived fields are recomputed for every cue.
   */
  async bulkSave(user: AuthUser, trackId: string, body: BulkCuesBody) {
    await loadEditable(user, trackId);
    const limits = await settingsService.qualityCheckLimits();
    return repo.transaction(async (tx) => {
      const current = await repo.lock(tx, trackId);
      if (!current) throw new NotFoundError('Subtitle track not found');
      if (current.getTime() !== new Date(body.base_version).getTime()) {
        throw new AppError(
          409,
          'VERSION_CONFLICT',
          'The subtitles were saved from somewhere else; reload them and apply your changes again',
          { base_version: body.base_version, current: await state(trackId, true, tx) },
        );
      }
      const existing = new Set((await repo.cues(trackId, tx)).map((c) => c.id));
      const ordered =
        body.cues[0]?.seq !== undefined
          ? [...body.cues].sort((a, b) => a.seq! - b.seq!)
          : body.cues;
      const issues: CueIssue[] = [];
      const plain = ordered.map((c, index) => {
        if (c.id && !existing.has(c.id)) {
          issues.push({
            code: 'UNKNOWN_CUE',
            message: `Cue ${index + 1} is not part of this track`,
            seq: index + 1,
            cue_id: c.id,
            limit: null,
            value: null,
          });
        }
        return {
          id: c.id ?? randomUUID(),
          isNew: !c.id,
          seq: index + 1,
          start_ms: c.start_ms,
          end_ms: c.end_ms,
          text: c.text,
        };
      });
      if (issues.length) {
        throw new AppError(422, 'INVALID_CUES', 'Some cues are not valid', { issues });
      }
      const writes = withDerived(plain, limits);
      const kept = writes.filter((_, i) => !plain[i].isNew);
      const added = writes.filter((_, i) => plain[i].isNew);
      const now = new Date();
      await repo.releaseSeqs(tx, trackId);
      const deleted = await repo.deleteCuesExcept(
        tx,
        trackId,
        kept.map((c) => c.id),
      );
      await repo.updateCues(tx, trackId, kept, now);
      await repo.insertCues(tx, trackId, added, now);
      await repo.touch(tx, trackId, now);
      return {
        ...(await state(trackId, true, tx)),
        // Cues sent back with their id keep it (review line comments point at them); new
        // cues get new ids, listed with the ids of the cues removed.
        saved: {
          kept: kept.length,
          inserted: added.length,
          deleted: deleted.length,
          inserted_ids: added.map((c) => c.id),
          removed_ids: deleted,
        },
      };
    });
  },

  /** POST .../cues: inserts at `seq` (default last); later cues move down one. */
  async insertCue(user: AuthUser, trackId: string, body: InsertCueBody) {
    await loadEditable(user, trackId);
    const limits = await settingsService.qualityCheckLimits();
    return repo.transaction(async (tx) => {
      await lockAt(tx, trackId);
      const count = await repo.cueCount(tx, trackId);
      const position = Math.min(body.seq ?? count + 1, count + 1);
      const now = new Date();
      await repo.openGap(tx, trackId, position);
      const id = randomUUID();
      await repo.insertCues(
        tx,
        trackId,
        withDerived(
          [{ id, seq: position, start_ms: body.start_ms, end_ms: body.end_ms, text: body.text }],
          limits,
        ),
        now,
      );
      await refresh(tx, trackId, now, limits);
      const cue = await repo.findCue(tx, trackId, id);
      return { cue: toCue(cue!), track: toTrack(await repo.find(trackId, tx)) };
    });
  },

  async updateCue(user: AuthUser, trackId: string, cueId: string, body: PatchCueBody) {
    await loadEditable(user, trackId);
    const limits = await settingsService.qualityCheckLimits();
    return repo.transaction(async (tx) => {
      await lockAt(tx, trackId);
      const old = await repo.findCue(tx, trackId, cueId);
      if (!old) throw new NotFoundError('Cue not found');
      const cue = {
        id: old.id,
        seq: old.seq,
        start_ms: body.start_ms ?? Number(old.start_ms),
        end_ms: body.end_ms ?? Number(old.end_ms),
        text: body.text ?? old.text,
      };
      if (cue.start_ms >= cue.end_ms) {
        throw new ValidationError('The request is not valid', {
          issues: [{ path: 'end_ms', message: 'start_ms must be before end_ms' }],
        });
      }
      const now = new Date();
      await repo.updateCues(tx, trackId, withDerived([cue], limits), now);
      await refresh(tx, trackId, now, limits);
      const updated = await repo.findCue(tx, trackId, cueId);
      return { cue: toCue(updated!), track: toTrack(await repo.find(trackId, tx)) };
    });
  },

  /** DELETE: later cues move up one, so seq stays 1..n. */
  async deleteCue(user: AuthUser, trackId: string, cueId: string) {
    await loadEditable(user, trackId);
    const limits = await settingsService.qualityCheckLimits();
    return repo.transaction(async (tx) => {
      await lockAt(tx, trackId);
      const old = await repo.findCue(tx, trackId, cueId);
      if (!old) throw new NotFoundError('Cue not found');
      await repo.deleteCue(tx, cueId);
      await repo.closeGap(tx, trackId, old.seq);
      await refresh(tx, trackId, new Date(), limits);
      return { deleted: cueId, track: toTrack(await repo.find(trackId, tx)) };
    });
  },

  /**
   * POST .../check: the quality checks, nothing is changed. warnings never stop a submit;
   * errors are the problems whose rule the setting quality.checks.block_submit lists (none by
   * default), the same split submit uses. passed: no errors.
   */
  async check(user: AuthUser, trackId: string) {
    await loadVisible(user, trackId);
    const [rows, limits, blocking] = await Promise.all([
      repo.cues(trackId),
      settingsService.qualityCheckLimits(),
      settingsService.blockingCheckCodes(),
    ]);
    const cues = rows.map(forCheck);
    const result = checkTrack(cues, limits, blocking);
    return {
      cue_count: cues.length,
      passed: result.errors.length === 0,
      limits,
      block_submit: [...blocking].sort(),
      ...result,
    };
  },

  /**
   * GET .../transcript-import (Prompt B8): proposed cues made from the transcript of the
   * track's own request (the transcribe task's work), nothing is saved. The transcript must be
   * in the track's language and submitted or approved (the transcribe task is submitted or
   * approved, or the version is final, i.e. delivered); otherwise 404 NO_TRANSCRIPT_AVAILABLE
   * with details.reason no_transcript, not_submitted or other_language. Limits: the same as
   * POST .../check (settings quality.checks.*, and the cue duration limits).
   */
  async transcriptImport(user: AuthUser, trackId: string) {
    const track = await loadVisible(user, trackId);
    const { tasks, transcripts } = await repo.importSources(track.service_request_id);
    const unavailable = (reason: string, message: string, details: object = {}) =>
      new AppError(404, 'NO_TRANSCRIPT_AVAILABLE', message, { reason, ...details });

    if (!transcripts.length) {
      throw unavailable(
        'no_transcript',
        tasks.length
          ? 'The transcription of this order has not been started, so there is no transcript yet'
          : 'This order has no transcription step, so there is no transcript to import',
        { transcribe_task_status: tasks[0]?.status ?? null },
      );
    }
    const inLanguage = transcripts.filter((t) => t.language_id === track.language_id);
    if (!inLanguage.length) {
      const other = transcripts[0].languages;
      throw unavailable(
        'other_language',
        `The transcript is in ${other.name}, but these subtitles are in ${track.languages.name}`,
        { transcript_language: other.code, track_language: track.languages.code },
      );
    }
    const done = tasks.find((t) => t.status === 'submitted' || t.status === 'approved');
    // The newest version once the transcription is submitted or approved, else the last
    // delivered (final) one, e.g. while a revision reworks it.
    const chosen = done ? inLanguage[0] : inLanguage.find((t) => t.status === 'final');
    if (!chosen) {
      throw unavailable(
        'not_submitted',
        'The transcript has not been submitted yet; import it once the transcription is submitted',
        { transcribe_task_status: tasks[0]?.status ?? null },
      );
    }

    const [{ segments, speakers }, limits, existing] = await Promise.all([
      repo.transcriptForImport(chosen.id),
      settingsService.qualityCheckLimits(),
      repo.cues(track.id),
    ]);
    const { cues, warnings } = transcriptToCues(
      segments.map((s) => ({
        id: s.id,
        start_ms: Number(s.start_ms),
        end_ms: Number(s.end_ms),
        text: s.text,
        speaker: s.transcript_speakers?.name?.trim() || s.transcript_speakers?.label || null,
      })),
      speakers.flatMap((s) => [s.label, ...(s.name ? [s.name] : [])]),
      {
        maxCharsPerLine: limits.max_chars_per_line,
        maxLinesPerCue: limits.max_lines_per_cue,
        minDurationMs: MIN_CUE_DURATION_MS,
        maxDurationMs: MAX_CUE_DURATION_MS,
        minGapMs: limits.min_gap_ms,
      },
    );
    if (existing.length) {
      warnings.unshift({
        code: 'TRACK_HAS_CUES',
        message: `The track already has ${existing.length} cue(s); saving these cues replaces them`,
        seq: null,
        segment_id: null,
      });
    }
    return {
      track_id: track.id,
      source_task_id: (done ?? tasks[0])?.id ?? null,
      source_transcript_id: chosen.id,
      source_version: chosen.version,
      language: chosen.languages,
      cue_count: cues.length,
      cues,
      warnings,
      limits: {
        ...limits,
        min_duration_ms: MIN_CUE_DURATION_MS,
        max_duration_ms: MAX_CUE_DURATION_MS,
      },
    };
  },

  /** SRT or WebVTT download. Audited. */
  async export(user: AuthUser, trackId: string, query: SubtitleExportQuery, context: AuditContext) {
    const row = await loadVisible(user, trackId);
    const cues = await repo.cues(trackId);
    const body = renderSubtitles(
      query.format,
      cues.map((c) => ({ start_ms: Number(c.start_ms), end_ms: Number(c.end_ms), text: c.text })),
    );
    await auditService.log({
      action: 'subtitles.export',
      entityType: 'subtitle_track',
      entityId: trackId,
      before: null,
      after: { format: query.format, version: row.version },
      context,
    });
    return {
      body: Buffer.from(body, 'utf8'),
      contentType: SUBTITLE_CONTENT_TYPES[query.format],
      fileName: `${row.service_requests.reference}-subtitles-v${row.version}-${row.languages.code}.${query.format}`,
    };
  },
};
