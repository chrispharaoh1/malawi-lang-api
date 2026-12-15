import type { Prisma } from '@prisma/client';
import { STAFF_TASK_TYPES } from '../../config/pipelines.js';
import { prisma } from '../../lib/prisma.js';

type Tx = Prisma.TransactionClient;
type Db = Tx | typeof prisma;

const language = { select: { code: true, name: true } } as const;

/**
 * The tasks a linguist may see in /work: assigned to them, not a staff-only step and not
 * cancelled. Every query here starts from this (scope inside the query).
 */
export function ownTasksWhere(userId: string): Prisma.tasksWhereInput {
  return {
    assignee_id: userId,
    task_type: { notIn: [...STAFF_TASK_TYPES] },
    status: { not: 'cancelled' },
    service_requests: { projects: { deleted_at: null } },
  };
}

export const workTaskSelect = {
  id: true,
  reference: true,
  task_type: true,
  sequence: true,
  status: true,
  due_at: true,
  instructions: true,
  pay_unit: true,
  pay_rate: true,
  pay_amount: true,
  currency: true,
  assigned_at: true,
  started_at: true,
  submitted_at: true,
  approved_at: true,
  created_at: true,
  updated_at: true,
  service_requests: {
    select: {
      id: true,
      reference: true,
      status: true,
      priority: true,
      due_at: true,
      quantity: true,
      unit: true,
      options: true,
      client_notes: true,
      file_id: true,
      service_id: true,
      source_language_id: true,
      target_language_id: true,
      services: { select: { code: true, name: true } },
      languages_service_requests_source_language_idTolanguages: language,
      languages_service_requests_target_language_idTolanguages: language,
      files: {
        select: {
          id: true,
          original_name: true,
          mime_type: true,
          size_bytes: true,
          duration_seconds: true,
          upload_status: true,
          scan_status: true,
        },
      },
      projects: {
        select: {
          id: true,
          reference: true,
          title: true,
          status: true,
          is_confidential: true,
          organisation_id: true,
        },
      },
    },
  },
} satisfies Prisma.tasksSelect;
export type WorkTaskRow = Prisma.tasksGetPayload<{ select: typeof workTaskSelect }>;

const profileSelect = {
  id: true,
  bio: true,
  availability: true,
  tier: true,
  quality_score: true,
  on_time_rate: true,
  tasks_completed: true,
  nda_signed_at: true,
  joined_at: true,
  updated_at: true,
  users: { select: { id: true, full_name: true, email: true, phone: true, language: true } },
  linguist_skills: {
    orderBy: [{ created_at: 'asc' as const }],
    select: {
      level: true,
      services: { select: { code: true, name: true } },
      languages: language,
    },
  },
} satisfies Prisma.linguist_profilesSelect;
export type ProfileRow = Prisma.linguist_profilesGetPayload<{ select: typeof profileSelect }>;

export const workRepository = {
  transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    return prisma.$transaction(fn);
  },

  async hasLinguistProfile(userId: string): Promise<boolean> {
    const row = await prisma.linguist_profiles.findUnique({
      where: { user_id: userId },
      select: { id: true },
    });
    return row !== null;
  },

  async list(args: {
    where: Prisma.tasksWhereInput;
    orderBy: Prisma.tasksOrderByWithRelationInput[];
    skip: number;
    take: number;
  }) {
    const [rows, count] = await Promise.all([
      prisma.tasks.findMany({ ...args, select: workTaskSelect }),
      prisma.tasks.count({ where: args.where }),
    ]);
    return { rows, count };
  },

  findOwn(userId: string, taskId: string, db: Db = prisma) {
    return db.tasks.findFirst({
      where: { AND: [{ id: taskId }, ownTasksWhere(userId)] },
      select: workTaskSelect,
    });
  },

  count(where: Prisma.tasksWhereInput) {
    return prisma.tasks.count({ where });
  },

  nextTasks(where: Prisma.tasksWhereInput, take: number) {
    return prisma.tasks.findMany({
      where,
      orderBy: [{ due_at: { sort: 'asc', nulls: 'last' } }, { created_at: 'asc' }],
      take,
      select: workTaskSelect,
    });
  },

  /** Every task of the request (for readiness): only what the linguist may know. */
  siblings(requestId: string, db: Db = prisma) {
    return db.tasks.findMany({
      where: { service_request_id: requestId },
      orderBy: [{ sequence: 'asc' }, { created_at: 'asc' }],
      select: { id: true, reference: true, task_type: true, sequence: true, status: true },
    });
  },

  /** siblings for several requests at once (task lists). */
  siblingsOf(requestIds: readonly string[], db: Db = prisma) {
    if (!requestIds.length) return Promise.resolve([]);
    return db.tasks.findMany({
      where: { service_request_id: { in: [...new Set(requestIds)] } },
      orderBy: [{ sequence: 'asc' }, { created_at: 'asc' }],
      select: {
        id: true,
        reference: true,
        service_request_id: true,
        task_type: true,
        sequence: true,
        status: true,
      },
    });
  },

  /** Locks the request row so two first starts cannot both move it. */
  async lockRequest(tx: Tx, requestId: string): Promise<{ status: string; project_id: string }> {
    const rows = await tx.$queryRaw<{ status: string; project_id: string }[]>`
      SELECT status, project_id FROM service_requests WHERE id = ${requestId}::uuid FOR UPDATE`;
    return rows[0];
  },

  async projectStatus(tx: Tx, projectId: string): Promise<string> {
    const row = await tx.projects.findUniqueOrThrow({
      where: { id: projectId },
      select: { status: true },
    });
    return row.status;
  },

  /** UPDATE ... WHERE status = expected; the number of rows changed. */
  async updateIfStatus(
    tx: Tx,
    taskId: string,
    expected: string,
    data: Prisma.tasksUncheckedUpdateManyInput,
  ): Promise<number> {
    const result = await tx.tasks.updateMany({
      where: { id: taskId, status: expected },
      data: { ...data, updated_at: new Date() },
    });
    return result.count;
  },

  /** Active glossaries (with terms) for the organisation or everyone, in the language. */
  glossaries(input: { organisationId: string | null; languageId: string | null }) {
    if (!input.languageId) return Promise.resolve([]);
    return prisma.glossaries.findMany({
      where: {
        is_active: true,
        source_language_id: input.languageId,
        OR: [
          { organisation_id: null },
          ...(input.organisationId ? [{ organisation_id: input.organisationId }] : []),
        ],
      },
      orderBy: [{ name: 'asc' }],
      select: {
        id: true,
        name: true,
        organisation_id: true,
        languages_glossaries_source_language_idTolanguages: { select: { code: true } },
        languages_glossaries_target_language_idTolanguages: { select: { code: true } },
        glossary_terms: {
          orderBy: { source_term: 'asc' },
          take: 1000,
          select: { source_term: true, target_term: true, note: true, do_not_translate: true },
        },
      },
    });
  },

  /** Active style guides: global, for the service, or for the organisation. */
  styleGuides(input: { serviceId: string; organisationId: string | null }) {
    return prisma.style_guides.findMany({
      where: {
        is_active: true,
        OR: [
          { scope: 'global' },
          { scope: 'service', service_id: input.serviceId },
          ...(input.organisationId
            ? [{ scope: 'organisation', organisation_id: input.organisationId }]
            : []),
        ],
      },
      orderBy: [{ scope: 'asc' }, { title: 'asc' }],
      select: {
        id: true,
        scope: true,
        title: true,
        content: true,
        version: true,
        updated_at: true,
      },
    });
  },

  findProfile(userId: string, db: Db = prisma) {
    return db.linguist_profiles.findUnique({ where: { user_id: userId }, select: profileSelect });
  },

  updateProfile(tx: Tx, userId: string, data: Prisma.linguist_profilesUncheckedUpdateInput) {
    return tx.linguist_profiles.update({
      where: { user_id: userId },
      data: { ...data, updated_at: new Date() },
      select: profileSelect,
    });
  },
};
