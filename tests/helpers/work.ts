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
