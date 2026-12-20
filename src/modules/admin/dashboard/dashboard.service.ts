import { businessToday, formatDate, todayIso } from '../../../common/dates.js';
import { formatMoney, ZERO } from '../../../common/money.js';
import type { AuthUser } from '../../../common/types.js';
import type { Scope } from '../../../config/permissions.js';
import {
  staffProjectWhere,
  staffRequestWhere,
  staffTaskWhere,
} from '../../../services/admin-scope.js';
import { effectiveScope, scopeWhere } from '../../../services/permission.service.js';
import { malawiDayStart } from '../requests/requests.service.js';
import { dashboardRepository as repo, FINISHED } from './dashboard.repository.js';

/*
 * Admin > Dashboard (API_Endpoints.md, Phase 1). Every number respects the caller's scope
 * (services/admin-scope.ts): staff without projects:view_all count only their assigned projects.
 * Days, weeks (Monday to Sunday) and months are Malawi time.
 */

const DAY_MS = 86_400_000;
const SERIES_DAYS = 14;

function periodStarts(now: Date) {
  const today = todayIso(now);
  const startOfToday = malawiDayStart(today);
  const weekday = new Date(`${today}T00:00:00.000Z`).getUTCDay(); // 0 = Sunday
  return {
    today: startOfToday,
    week: new Date(startOfToday.getTime() - ((weekday + 6) % 7) * DAY_MS),
    month: malawiDayStart(`${today.slice(0, 8)}01`),
    seriesFrom: new Date(startOfToday.getTime() - (SERIES_DAYS - 1) * DAY_MS),
  };
}

const notFinished = { status: { notIn: FINISHED } };

const toMap = (rows: { status: string; count: number }[]) =>
  Object.fromEntries(rows.map((r) => [r.status, r.count]));

export const dashboardService = {
  async summary(user: AuthUser, scope: Scope, now = new Date()) {
    const projects = staffProjectWhere(user, scope);
    const requests = staffRequestWhere(user, scope);
    const starts = periodStarts(now);
    const [
      projectsByStatus,
      requestsByStatus,
      submittedToday,
      submittedThisWeek,
      overdue,
      awaitingReview,
      inQualityReview,
      quotesAwaiting,
      unpaid,
      confirmed,
      pendingProofs,
      submittedAt,
    ] = await Promise.all([
      repo.projectsByStatus(projects),
      repo.requestsByStatus(requests),
      repo.countSubmittedSince(projects, starts.today),
      repo.countSubmittedSince(projects, starts.week),
      repo.countRequests(requests, { ...notFinished, due_at: { lt: now } }),
      repo.countRequests(requests, { status: { in: ['submitted', 'under_review'] } }),
      repo.countRequests(requests, { status: 'quality_review' }),
      repo.countQuotes(projects, { status: 'sent' }),
      repo.unpaidByCurrency(projects),
      repo.paymentsConfirmedByCurrency(projects, starts.month),
      repo.countProofs(repo.pendingProofWhere(projects)),
      repo.submittedAtSince(projects, starts.seriesFrom),
    ]);

    const perDay = new Map<string, number>();
    for (const at of submittedAt) {
      const day = todayIso(at);
      perDay.set(day, (perDay.get(day) ?? 0) + 1);
    }
    const series = Array.from({ length: SERIES_DAYS }, (_, i) => {
      const date = todayIso(new Date(starts.seriesFrom.getTime() + i * DAY_MS));
      return { date, submissions: perDay.get(date) ?? 0 };
    });

    return {
      scope,
      projects_by_status: toMap(projectsByStatus),
      requests_by_status: toMap(requestsByStatus),
      submissions: { today: submittedToday, this_week: submittedThisWeek },
      overdue_requests: overdue,
      requests_awaiting_review: awaitingReview,
      requests_in_quality_review: inQualityReview,
      quotes_awaiting_client: quotesAwaiting,
      unpaid_invoices: unpaid.map((u) => ({
        currency: u.currency,
        count: u.count,
        balance_due: formatMoney((u.total ?? ZERO).minus(u.paid ?? ZERO)),
      })),
      payments_confirmed_this_month: confirmed.map((p) => ({
        currency: p.currency,
        count: p.count,
        amount: formatMoney(p.amount ?? ZERO),
      })),
      pending_payment_proofs: pendingProofs,
      submissions_last_14_days: series,
      generated_at: now,
    };
  },

  async alerts(user: AuthUser, scope: Scope, now = new Date()) {
    const projects = staffProjectWhere(user, scope);
    const requests = staffRequestWhere(user, scope);
    const today = businessToday(now);
    const in24h = new Date(now.getTime() + DAY_MS);
    const in3Days = new Date(today.getTime() + 3 * DAY_MS);
    const overdueWhere = { ...notFinished, due_at: { lt: now } };
    const dueSoonWhere = { ...notFinished, due_at: { gte: now, lte: in24h } };
    const unassignedWhere = { status: { notIn: FINISHED }, assigned_officer_id: null };
    const expiringWhere = { status: 'sent', valid_until: { gte: today, lte: in3Days } };
    const invoicesWhere = repo.overdueInvoiceWhere(today);
    const proofsWhere = repo.pendingProofWhere(projects);
    const supportScope = effectiveScope(user, 'support:view');

    const [
      overdue,
      overdueCount,
      dueSoon,
      dueSoonCount,
      unassigned,
      unassignedCount,
      expiring,
      expiringCount,
      invoices,
      invoicesCount,
      proofs,
      proofsCount,
      lateTickets,
    ] = await Promise.all([
      repo.listRequests(requests, overdueWhere, { due_at: 'asc' }),
      repo.countRequests(requests, overdueWhere),
      repo.listRequests(requests, dueSoonWhere, { due_at: 'asc' }),
      repo.countRequests(requests, dueSoonWhere),
      repo.listRequests(requests, unassignedWhere, { created_at: 'asc' }),
      repo.countRequests(requests, unassignedWhere),
      repo.listQuotes(projects, expiringWhere),
      repo.countQuotes(projects, expiringWhere),
      repo.listInvoices(projects, invoicesWhere),
      repo.countInvoices(projects, invoicesWhere),
      repo.listProofs(proofsWhere),
      repo.countProofs(proofsWhere),
      supportScope
        ? repo.countLateTickets(scopeWhere(user, supportScope, { ownerField: 'assigned_to' }), now)
        : Promise.resolve(null),
    ]);

    const requestItem = (r: (typeof overdue)[number]) => ({
      id: r.id,
      reference: r.reference,
      status: r.status,
      priority: r.priority,
      due_at: r.due_at,
      project: r.projects,
    });
    return {
      overdue_requests: { count: overdueCount, items: overdue.map(requestItem) },
      due_within_24_hours: { count: dueSoonCount, items: dueSoon.map(requestItem) },
      unassigned_requests: { count: unassignedCount, items: unassigned.map(requestItem) },
      quotes_expiring_within_3_days: {
        count: expiringCount,
        items: expiring.map((q) => ({
          id: q.id,
          reference: q.reference,
          valid_until: q.valid_until ? formatDate(q.valid_until) : null,
          total: formatMoney(q.total),
          currency: q.currency,
          project: q.projects,
        })),
      },
      payment_proofs_waiting: {
        count: proofsCount,
        items: proofs.map((p) => ({
          id: p.id,
          submitted_at: p.created_at,
          payment: {
            id: p.payments.id,
            reference: p.payments.reference,
            amount: formatMoney(p.payments.amount),
            currency: p.payments.currency,
          },
          invoice: p.payments.invoices,
        })),
      },
      invoices_overdue: {
        count: invoicesCount,
        items: invoices.map((i) => ({
          id: i.id,
          reference: i.reference,
          status: i.status,
          due_at: i.due_at ? formatDate(i.due_at) : null,
          balance_due: formatMoney(i.total.minus(i.amount_paid)),
          currency: i.currency,
          project: i.projects,
        })),
      },
      /** Count only, and only for holders of support:view (null otherwise). */
      tickets_past_first_response: lateTickets,
      generated_at: now,
    };
  },

  /**
   * Open requests per officer and open tasks per assignee, counted over the projects the staff
   * member can see (projects:view_all, or the projects assigned to them).
   */
  async workload(user: AuthUser, scope: Scope) {
    const [requests, tasks] = await Promise.all([
      repo.openRequestsPerOfficer(staffRequestWhere(user, scope)),
      repo.openTasksPerAssignee(staffTaskWhere(user, scope)),
    ]);
    const ids = [...requests, ...tasks].flatMap((r) => (r.userId ? [r.userId] : []));
    const names = new Map(
      (await repo.userNames([...new Set(ids)])).map((u) => [u.id, u.full_name]),
    );
    const person = (id: string | null) => (id ? { id, full_name: names.get(id) ?? null } : null);
    const byCount = (a: { count: number }, b: { count: number }) => b.count - a.count;
    return {
      officers: requests
        .map((r) => ({ officer: person(r.userId), open_requests: r.count }))
        .sort((a, b) => byCount({ count: a.open_requests }, { count: b.open_requests })),
      assignees: tasks
        .map((t) => ({ assignee: person(t.userId), open_tasks: t.count }))
        .sort((a, b) => byCount({ count: a.open_tasks }, { count: b.open_tasks })),
    };
  },
};
