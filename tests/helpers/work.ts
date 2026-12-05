import request from 'supertest';
import { app } from '../../src/app.js';
import { prisma } from '../../src/lib/prisma.js';
import { queuedRequest, type SeededService } from './linguists.js';

const api = request(app);
type Caller = { auth: { Authorization: string } };

export const workGet = (user: Caller, path: string) =>
  api.get(`/api/v1/work${path}`).set(user.auth);
export const workPost = (user: Caller, path: string, body: object = {}) =>
  api.post(`/api/v1/work${path}`).set(user.auth).send(body);
export const workPut = (user: Caller, path: string, body: object) =>
  api.put(`/api/v1/work${path}`).set(user.auth).send(body);
export const workPatch = (user: Caller, path: string, body: object) =>
  api.patch(`/api/v1/work${path}`).set(user.auth).send(body);
export const workDelete = (user: Caller, path: string) =>
  api.delete(`/api/v1/work${path}`).set(user.auth);

/**
 * A paid (queued) order with its pipeline's first steps written directly: intake_check
 * (staff, approved unless `intake` says otherwise), the linguist step (transcribe, or
 * translate for translation) assigned to `linguistId`, then proofread (unassigned unless
 * `proofreaderId`). Media: 600 seconds.
 */
export async function workOrder(
  clientId: string,
  linguistId: string,
  options: {
    service?: SeededService;
    intake?: 'approved' | 'queued';
    proofreaderId?: string;
    dueAt?: Date | null;
  } = {},
) {
  const service = options.service ?? 'transcription';
  const order = await queuedRequest(clientId, service);
  const intake = await prisma.tasks.create({
    data: {
      service_request_id: order.requestId,
      task_type: 'intake_check',
      sequence: 1,
      status: options.intake ?? 'approved',
      ...((options.intake ?? 'approved') === 'approved' && { approved_at: new Date() }),
    },
    select: { id: true },
  });
  const work = await prisma.tasks.create({
    data: {
      service_request_id: order.requestId,
      task_type: service === 'translation' ? 'translate' : 'transcribe',
      sequence: 2,
      assignee_id: linguistId,
      assigned_at: new Date(),
      due_at: options.dueAt ?? null,
      instructions: 'Transcribe the interview.',
    },
    select: { id: true },
  });
  const proofread = await prisma.tasks.create({
    data: {
      service_request_id: order.requestId,
      task_type: 'proofread',
      sequence: 3,
      assignee_id: options.proofreaderId ?? null,
    },
    select: { id: true },
  });
  return { ...order, intakeId: intake.id, taskId: work.id, proofreadId: proofread.id };
}

/** Moves a task straight to a status (test set-up only). */
export async function setTaskStatus(taskId: string, status: string): Promise<void> {
  await prisma.tasks.update({
    where: { id: taskId },
    data: { status, ...(status === 'in_progress' && { started_at: new Date() }) },
  });
}

/** Opens the transcript of an in-progress task and returns it (with base_version). */
export async function openTranscript(user: Caller, taskId: string) {
  const res = await workGet(user, `/tasks/${taskId}/transcript`);
  if (res.status !== 200) throw new Error(`transcript: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body as {
    transcript: { id: string; base_version: string; word_count: number; style: string };
    editable: boolean;
    speakers: { id: string; label: string }[];
    segments: { id: string; seq: number; start_ms: number; end_ms: number; text: string }[];
  };
}

export const seg = (start: number, end: number, text: string, extra: object = {}) => ({
  start_ms: start,
  end_ms: end,
  text,
  ...extra,
});

/**
 * A paid subtitling order (ny -> en, 600 s media) with the whole pipeline written directly:
 * intake_check (approved), transcribe and subtitle_timing assigned to `linguistId`, proofread
 * (to `proofreaderId` if given), qa_review and deliver (queued).
 */
export async function subtitleOrder(
  clientId: string,
  linguistId: string,
  options: { proofreaderId?: string; intake?: 'approved' | 'queued' } = {},
) {
  const order = await queuedRequest(clientId, 'subtitling');
  const steps = [
    ['intake_check', null],
    ['transcribe', linguistId],
    ['subtitle_timing', linguistId],
    ['proofread', options.proofreaderId ?? null],
    ['qa_review', null],
    ['deliver', null],
  ] as const;
  const ids: Record<string, string> = {};
  for (const [i, [type, assignee]] of steps.entries()) {
    const approved = type === 'intake_check' && (options.intake ?? 'approved') === 'approved';
    const row = await prisma.tasks.create({
      data: {
        service_request_id: order.requestId,
        task_type: type,
        sequence: i + 1,
        status: approved ? 'approved' : 'queued',
        ...(approved && { approved_at: new Date() }),
        ...(assignee && { assignee_id: assignee, assigned_at: new Date() }),
      },
      select: { id: true },
    });
    ids[type] = row.id;
  }
  return {
    ...order,
    intakeId: ids.intake_check,
    transcribeId: ids.transcribe,
    timingId: ids.subtitle_timing,
    proofreadId: ids.proofread,
    qaId: ids.qa_review,
    deliverId: ids.deliver,
  };
}

/** Opens the subtitles of a task and returns them (with base_version). */
export async function openSubtitles(user: Caller, taskId: string) {
  const res = await workGet(user, `/tasks/${taskId}/subtitles`);
  if (res.status !== 200) throw new Error(`subtitles: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body as {
    track: { id: string; base_version: string; version: number; status: string };
    editable: boolean;
    cues: {
      id: string;
      seq: number;
      start_ms: number;
      end_ms: number;
      text: string;
      char_count: number;
      reading_speed_cps: string;
      warnings: string[];
    }[];
  };
}

export const cue = (start: number, end: number, text: string, extra: object = {}) => ({
  start_ms: start,
  end_ms: end,
  text,
  ...extra,
});
