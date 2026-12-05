import type { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma.js';

/** Tasks still to be finished by their assignee. */
const OPEN_TASK = ['queued', 'in_progress', 'returned'];

/**
 * A project whose files must never be removed by retention ("disputed" in the broad sense):
 * an open billing or delivery ticket, an open revision request, an unpaid invoice, a payment
 * still in progress, or a refund not yet processed.
 */
export const protectedProject = {
  OR: [
    {
      support_tickets: {
        some: {
          category: { in: ['billing', 'delivery'] },
          status: { notIn: ['resolved', 'closed'] },
        },
      },
    },
    {
      service_requests: {
        some: {
          deliverables: {
            some: { revision_requests: { some: { status: { in: ['open', 'in_progress'] } } } },
          },
        },
      },
    },
    { invoices: { some: { status: { in: ['issued', 'partially_paid', 'overdue'] } } } },
    { invoices: { some: { payments: { some: { status: { in: ['initiated', 'pending'] } } } } } },
    {
      invoices: {
        some: {
          payments: { some: { refunds: { some: { status: { in: ['requested', 'approved'] } } } } },
        },
      },
    },
  ],
} satisfies Prisma.projectsWhereInput;

const fileBrief = { id: true, storage_key: true, project_id: true } satisfies Prisma.filesSelect;
export type RetentionFile = Prisma.filesGetPayload<{ select: typeof fileBrief }>;

/** All Prisma queries of the timed maintenance jobs (housekeeping and file retention). */
export const maintenanceRepository = {
  /** Open, assigned tasks past their deadline, oldest deadline first; paged by id cursor. */
  overdueTasks(now: Date, take: number, after: string | null) {
    return prisma.tasks.findMany({
      where: {
        status: { in: OPEN_TASK },
        assignee_id: { not: null },
        due_at: { lt: now },
        ...(after ? { id: { gt: after } } : {}),
      } satisfies Prisma.tasksWhereInput,
      select: { id: true, assignee_id: true, due_at: true },
      orderBy: { id: 'asc' },
      take,
    });
  },

  /** The newest task_overdue notification per task (any recipient). */
  async lastOverdueAlerts(taskIds: string[]): Promise<Map<string, Date>> {
    if (taskIds.length === 0) return new Map();
    const rows = await prisma.notifications.groupBy({
      by: ['entity_id'],
      where: { event_type: 'task_overdue', entity_type: 'task', entity_id: { in: taskIds } },
      _max: { created_at: true },
    });
    return new Map(
      rows.flatMap((r) =>
        r.entity_id && r._max.created_at ? [[r.entity_id, r._max.created_at]] : [],
      ),
    );
  },

  /** Who last assigned the task (audit log), or null (claimed, or assigned by the system). */
  async lastAssigner(taskId: string): Promise<string | null> {
    const row = await prisma.audit_logs.findFirst({
      where: {
        entity_type: 'task',
        entity_id: taskId,
        action: { in: ['task.assign', 'task.reassign'] },
      },
      orderBy: [
        { occurred_at: 'desc' },
        { id: 'desc' },
      ] satisfies Prisma.audit_logsOrderByWithRelationInput[],
      select: { actor_id: true },
    });
    return row?.actor_id ?? null;
  },

  /** Sessions that expired or were revoked before `before`. */
  async deleteOldSessions(before: Date): Promise<number> {
    const { count } = await prisma.user_sessions.deleteMany({
      where: { OR: [{ expires_at: { lt: before } }, { revoked_at: { lt: before } }] },
    });
    return count;
  },

  /** One-time tokens (verify email, reset password, invitations) expired or used before `before`. */
  async deleteOldAuthTokens(before: Date): Promise<number> {
    const { count } = await prisma.auth_tokens.deleteMany({
      where: { OR: [{ expires_at: { lt: before } }, { used_at: { lt: before } }] },
    });
    return count;
  },

  /** Source media of projects completed before `before` (still stored). */
  sourceFilesDue(before: Date, take: number, includeProtected = false) {
    return prisma.files.findMany({
      where: {
        kind: 'source',
        deleted_at: null,
        projects: {
          is: {
            status: 'completed',
            completed_at: { lt: before },
            ...(includeProtected ? {} : { NOT: protectedProject }),
          },
        },
      },
      select: fileBrief,
      orderBy: { created_at: 'asc' },
      take,
    });
  },

  /** Deliverable files approved by the client (or automatically) before `before`. */
  deliverableFilesDue(before: Date, take: number, includeProtected = false) {
    return prisma.files.findMany({
      where: {
        kind: 'deliverable',
        deleted_at: null,
        deliverables: {
          some: {
            client_approved_at: { lt: before },
            ...(includeProtected
              ? {}
              : { service_requests: { is: { projects: { is: { NOT: protectedProject } } } } }),
          },
        },
        // A file that is also part of a deliverable not yet approved stays.
        NOT: { deliverables: { some: { client_approved_at: null } } },
      },
      select: fileBrief,
      orderBy: { created_at: 'asc' },
      take,
    });
  },

  /** Marks files removed (rows kept for the audit trail). Only files not removed yet. */
  async markRemoved(ids: string[], now: Date): Promise<number> {
    if (ids.length === 0) return 0;
    const { count } = await prisma.files.updateMany({
      where: { id: { in: ids }, deleted_at: null },
      data: { deleted_at: now },
    });
    return count;
  },
};
