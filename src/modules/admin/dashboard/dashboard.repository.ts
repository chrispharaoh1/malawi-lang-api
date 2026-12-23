import type { Prisma } from '@prisma/client';
import { prisma } from '../../../lib/prisma.js';

/** Requests that are finished or with the client (never overdue, not "open"). */
export const FINISHED = ['delivered', 'completed', 'cancelled'];
/** Invoices with money still to pay. */
export const UNPAID_INVOICE = ['issued', 'partially_paid', 'overdue'];
/** Tasks still being worked on. */
export const OPEN_TASK = ['queued', 'in_progress', 'submitted', 'returned'];
/** Tickets still waiting for the team. */
export const OPEN_TICKET = ['open', 'in_progress'];

const ALERT_LIMIT = 20;

type ProjectScope = Prisma.projectsWhereInput;
type RequestScope = Prisma.service_requestsWhereInput;

const liveProjects = (scope: ProjectScope): ProjectScope => ({
  AND: [{ deleted_at: null }, scope],
});
/**
 * Projects whose requests, quotes, invoices and payments are counted: not deleted and not draft
 * (Prompt B11b). Only projects_by_status still shows the drafts, as their own status.
 * The admin reports use the same rule (reports.repository.ts).
 */
const countedProjects = (scope: ProjectScope): ProjectScope => ({
  AND: [{ deleted_at: null }, { status: { not: 'draft' } }, scope],
});
const liveRequests = (scope: RequestScope, extra: RequestScope = {}): RequestScope => ({
  AND: [{ projects: { deleted_at: null, status: { not: 'draft' } } }, scope, extra],
});

const requestAlertSelect = {
  id: true,
  reference: true,
  status: true,
  priority: true,
  due_at: true,
  projects: { select: { id: true, reference: true, title: true } },
} satisfies Prisma.service_requestsSelect;

export const dashboardRepository = {
  async projectsByStatus(scope: ProjectScope) {
    const rows = await prisma.projects.groupBy({
      by: ['status'],
      where: liveProjects(scope),
      _count: { _all: true },
    });
    return rows.map((r) => ({ status: r.status, count: r._count._all }));
  },

  async requestsByStatus(scope: RequestScope) {
    const rows = await prisma.service_requests.groupBy({
      by: ['status'],
      where: liveRequests(scope),
      _count: { _all: true },
    });
    return rows.map((r) => ({ status: r.status, count: r._count._all }));
  },

  countSubmittedSince(scope: ProjectScope, since: Date) {
    return prisma.projects.count({
      where: { AND: [countedProjects(scope), { submitted_at: { gte: since } }] },
    });
  },

  /** submitted_at of projects submitted since `since` (at most 14 days of them). */
  async submittedAtSince(scope: ProjectScope, since: Date): Promise<Date[]> {
    const rows = await prisma.projects.findMany({
      where: { AND: [countedProjects(scope), { submitted_at: { gte: since } }] },
      select: { submitted_at: true },
    });
    return rows.flatMap((r) => (r.submitted_at ? [r.submitted_at] : []));
  },

  countRequests(scope: RequestScope, where: RequestScope) {
    return prisma.service_requests.count({ where: liveRequests(scope, where) });
  },

  listRequests(
    scope: RequestScope,
    where: RequestScope,
    orderBy: Prisma.service_requestsOrderByWithRelationInput,
  ) {
    return prisma.service_requests.findMany({
      where: liveRequests(scope, where),
      orderBy: [orderBy, { id: 'asc' }],
      take: ALERT_LIMIT,
      select: requestAlertSelect,
    });
  },

  countQuotes(scope: ProjectScope, where: Prisma.quotesWhereInput) {
    return prisma.quotes.count({ where: { AND: [{ projects: countedProjects(scope) }, where] } });
  },

  listQuotes(scope: ProjectScope, where: Prisma.quotesWhereInput) {
    return prisma.quotes.findMany({
      where: { AND: [{ projects: countedProjects(scope) }, where] },
      orderBy: [{ valid_until: 'asc' }, { id: 'asc' }],
      take: ALERT_LIMIT,
      select: {
        id: true,
        reference: true,
        valid_until: true,
        total: true,
        currency: true,
        projects: { select: { id: true, reference: true } },
      },
    });
  },

  /** Balance still due per currency on unpaid invoices. */
  async unpaidByCurrency(scope: ProjectScope) {
    const rows = await prisma.invoices.groupBy({
      by: ['currency'],
      where: { AND: [{ projects: countedProjects(scope) }, { status: { in: UNPAID_INVOICE } }] },
      _sum: { total: true, amount_paid: true },
      _count: { _all: true },
    });
    return rows.map((r) => ({
      currency: r.currency,
      count: r._count._all,
      total: r._sum.total,
      paid: r._sum.amount_paid,
    }));
  },

  overdueInvoiceWhere(today: Date): Prisma.invoicesWhereInput {
    return {
      OR: [
        { status: 'overdue' },
        { status: { in: ['issued', 'partially_paid'] }, due_at: { lt: today } },
      ],
    };
  },

  listInvoices(scope: ProjectScope, where: Prisma.invoicesWhereInput) {
    return prisma.invoices.findMany({
      where: { AND: [{ projects: countedProjects(scope) }, where] },
      orderBy: [{ due_at: 'asc' }, { id: 'asc' }],
      take: ALERT_LIMIT,
      select: {
        id: true,
        reference: true,
        status: true,
        due_at: true,
        total: true,
        amount_paid: true,
        currency: true,
        projects: { select: { id: true, reference: true } },
      },
    });
  },

  countInvoices(scope: ProjectScope, where: Prisma.invoicesWhereInput) {
    return prisma.invoices.count({ where: { AND: [{ projects: countedProjects(scope) }, where] } });
  },

  async paymentsConfirmedByCurrency(scope: ProjectScope, since: Date) {
    const rows = await prisma.payments.groupBy({
      by: ['currency'],
      where: {
        AND: [
          { invoices: { projects: countedProjects(scope) } },
          { status: 'confirmed', confirmed_at: { gte: since } },
        ],
      },
      _sum: { amount: true },
      _count: { _all: true },
    });
    return rows.map((r) => ({ currency: r.currency, count: r._count._all, amount: r._sum.amount }));
  },

  pendingProofWhere(scope: ProjectScope): Prisma.payment_proofsWhereInput {
    return {
      status: 'pending',
      payments: { invoices: { projects: countedProjects(scope) } },
    };
  },

  countProofs(where: Prisma.payment_proofsWhereInput) {
    return prisma.payment_proofs.count({ where });
  },

  listProofs(where: Prisma.payment_proofsWhereInput) {
    return prisma.payment_proofs.findMany({
      where,
      orderBy: [{ created_at: 'asc' }, { id: 'asc' }],
      take: ALERT_LIMIT,
      select: {
        id: true,
        created_at: true,
        payments: {
          select: {
            id: true,
            reference: true,
            amount: true,
            currency: true,
            invoices: { select: { id: true, reference: true } },
          },
        },
      },
    });
  },

  countLateTickets(scope: Prisma.support_ticketsWhereInput, now: Date) {
    return prisma.support_tickets.count({
      where: {
        AND: [
          scope,
          {
            status: { in: OPEN_TICKET },
            first_responded_at: null,
            first_response_due_at: { lt: now },
          },
        ],
      },
    });
  },

  /** Open requests per officer (null = unassigned). */
  async openRequestsPerOfficer(where: RequestScope) {
    const rows = await prisma.service_requests.groupBy({
      by: ['assigned_officer_id'],
      where: liveRequests(where, { status: { notIn: [...FINISHED, 'on_hold'] } }),
      _count: { _all: true },
    });
    return rows.map((r) => ({ userId: r.assigned_officer_id, count: r._count._all }));
  },

  async openTasksPerAssignee(where: Prisma.tasksWhereInput) {
    const rows = await prisma.tasks.groupBy({
      by: ['assignee_id'],
      where: {
        AND: [
          where,
          { status: { in: OPEN_TASK } },
          { service_requests: { projects: { status: { not: 'draft' } } } },
        ],
      },
      _count: { _all: true },
    });
    return rows.map((r) => ({ userId: r.assignee_id, count: r._count._all }));
  },

  userNames(ids: readonly string[]) {
    return prisma.users.findMany({
      where: { id: { in: [...ids] } },
      select: { id: true, full_name: true },
    });
  },
};
