import type { Prisma } from '@prisma/client';
import { prisma } from '../../../lib/prisma.js';

type Tx = Prisma.TransactionClient;
type Db = Tx | typeof prisma;

const person = { select: { id: true, full_name: true, user_type: true } } as const;
const language = { select: { code: true, name: true } } as const;

export const taskSelect = {
  id: true,
  reference: true,
  service_request_id: true,
  task_type: true,
  sequence: true,
  status: true,
  due_at: true,
  pay_unit: true,
  pay_rate: true,
  pay_amount: true,
  currency: true,
  assignee_id: true,
  assigned_at: true,
  started_at: true,
  submitted_at: true,
  approved_at: true,
  created_at: true,
  updated_at: true,
  users: person,
  service_requests: {
    select: {
      id: true,
      reference: true,
      status: true,
      priority: true,
      quantity: true,
      unit: true,
      services: { select: { code: true, name: true } },
      languages_service_requests_source_language_idTolanguages: language,
      languages_service_requests_target_language_idTolanguages: language,
      projects: { select: { id: true, reference: true, title: true, is_confidential: true } },
    },
  },
} satisfies Prisma.tasksSelect;
export type TaskRow = Prisma.tasksGetPayload<{ select: typeof taskSelect }>;

export const taskDetailSelect = {
  ...taskSelect,
  instructions: true,
  time_spent_seconds: true,
  service_requests: {
    select: {
      ...taskSelect.service_requests.select,
      due_at: true,
      file_id: true,
      files: {
        select: { id: true, original_name: true, duration_seconds: true, mime_type: true },
      },
      projects: {
        select: {
          ...taskSelect.service_requests.select.projects.select,
          status: true,
          deadline_at: true,
          users_projects_client_user_idTousers: { select: { id: true, full_name: true } },
        },
      },
    },
  },
} satisfies Prisma.tasksSelect;
export type TaskDetailRow = Prisma.tasksGetPayload<{ select: typeof taskDetailSelect }>;

/** What generating or adding tasks, and checking an assignee, need from the request. */
const requestForTasksSelect = {
  id: true,
  reference: true,
  status: true,
  due_at: true,
  currency: true,
  quantity: true,
  unit: true,
  service_id: true,
  source_language_id: true,
  target_language_id: true,
  services: { select: { code: true, name: true } },
  projects: { select: { id: true, is_confidential: true } },
} satisfies Prisma.service_requestsSelect;
export type RequestForTasks = Prisma.service_requestsGetPayload<{
  select: typeof requestForTasksSelect;
}>;

export const tasksRepository = {
  transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    return prisma.$transaction(fn);
  },

  async list(args: {
    where: Prisma.tasksWhereInput;
    orderBy: Prisma.tasksOrderByWithRelationInput[];
    skip: number;
    take: number;
  }) {
    const [rows, count] = await Promise.all([
      prisma.tasks.findMany({ ...args, select: taskSelect }),
      prisma.tasks.count({ where: args.where }),
    ]);
    return { rows, count };
  },

  findInScope(taskId: string, scope: Prisma.tasksWhereInput, db: Db = prisma) {
    return db.tasks.findFirst({ where: { AND: [{ id: taskId }, scope] }, select: taskSelect });
  },

  findDetail(taskId: string, scope: Prisma.tasksWhereInput) {
    return prisma.tasks.findFirst({
      where: { AND: [{ id: taskId }, scope] },
      select: taskDetailSelect,
    });
  },

  /** All tasks of a request in sequence order (cancelled included). */
  siblings(requestId: string, db: Db = prisma) {
    return db.tasks.findMany({
      where: { service_request_id: requestId },
      orderBy: [{ sequence: 'asc' }, { created_at: 'asc' }],
      select: {
        id: true,
        reference: true,
        task_type: true,
        sequence: true,
        status: true,
        users: person,
      },
    });
  },

  /** All tasks of several requests (for blocked_by in lists). */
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
        users: person,
      },
    });
  },

  findRequest(requestId: string, scope: Prisma.service_requestsWhereInput, db: Db = prisma) {
    return db.service_requests.findFirst({
      where: { AND: [{ id: requestId }, { projects: { deleted_at: null } }, scope] },
      select: requestForTasksSelect,
    });
  },

  findRequestById(requestId: string, db: Db = prisma) {
    return db.service_requests.findUniqueOrThrow({
      where: { id: requestId },
      select: requestForTasksSelect,
    });
  },

  /** Locks the request row so two generate calls cannot both create tasks. */
  async lockRequest(tx: Tx, requestId: string): Promise<void> {
    await tx.$queryRaw`SELECT id FROM service_requests WHERE id = ${requestId}::uuid FOR UPDATE`;
  },

  openTaskCount(tx: Tx, requestId: string) {
    return tx.tasks.count({
      where: { service_request_id: requestId, status: { not: 'cancelled' } },
    });
  },

  async lastSequence(tx: Tx, requestId: string): Promise<number> {
    const row = await tx.tasks.aggregate({
      where: { service_request_id: requestId },
      _max: { sequence: true },
    });
    return row._max.sequence ?? 0;
  },

  create(tx: Tx, data: Prisma.tasksUncheckedCreateInput) {
    return tx.tasks.create({ data, select: taskSelect });
  },

  update(tx: Tx, taskId: string, data: Prisma.tasksUncheckedUpdateInput) {
    return tx.tasks.update({
      where: { id: taskId },
      data: { ...data, updated_at: new Date() },
      select: taskSelect,
    });
  },

  /** UPDATE ... WHERE status = expected; the number of rows changed (0: someone else did). */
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

  statusHistory(taskId: string) {
    return prisma.status_history.findMany({
      where: { entity_type: 'task', entity_id: taskId },
      orderBy: [{ changed_at: 'asc' }, { id: 'asc' }],
      select: {
        id: true,
        from_status: true,
        to_status: true,
        reason: true,
        changed_at: true,
        users: { select: { id: true, full_name: true } },
      },
    });
  },

  /** A possible assignee with their linguist profile and skills for one service. */
  findAssignee(userId: string, serviceId: string) {
    return prisma.users.findUnique({
      where: { id: userId },
      select: {
        id: true,
        full_name: true,
        user_type: true,
        status: true,
        deleted_at: true,
        linguist_profiles: {
          select: {
            availability: true,
            nda_signed_at: true,
            linguist_skills: {
              where: { service_id: serviceId },
              select: { language_id: true, level: true, rate_override: true },
            },
          },
        },
      },
    });
  },
};
