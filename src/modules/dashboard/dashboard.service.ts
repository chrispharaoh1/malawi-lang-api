import { todayIso } from '../../common/dates.js';
import { formatMoney } from '../../common/money.js';
import type { AuthUser } from '../../common/types.js';
import type { Scope } from '../../config/permissions.js';
import type { Language } from '../../middleware/language.js';
import { PROJECT_STATUSES } from '../../services/status-machine.js';
import type { ProjectListRow } from '../projects/projects.repository.js';
import { progressForProjects, projectVisibility } from '../projects/projects.service.js';
import { statusLabel } from '../projects/status-display.js';
import { dashboardRepository } from './dashboard.repository.js';

const LIST_SIZE = 5;

/** 00:00 on the first day of this month in Malawi (UTC+2), as an instant. */
function startOfBusinessMonth(now = new Date()): Date {
  return new Date(`${todayIso(now).slice(0, 8)}01T00:00:00+02:00`);
}

function toProjectCard(
  project: ProjectListRow,
  progress: Map<string, number | null>,
  language: Language,
) {
  return {
    id: project.id,
    reference: project.reference,
    title: project.title,
    status: project.status,
    status_label: statusLabel(project.status, language),
    progress: progress.get(project.id) ?? null,
    currency: project.currency,
    total_amount: formatMoney(project.total_amount),
    deadline_at: project.deadline_at?.toISOString() ?? null,
    created_at: project.created_at.toISOString(),
    updated_at: project.updated_at.toISOString(),
  };
}

const ref = (p: { id: string; reference: string; title: string }) => ({
  id: p.id,
  reference: p.reference,
  title: p.title,
});

export const dashboardService = {
  /** Counts by status, active and recent projects, and items needing the client's attention. */
  async client(user: AuthUser, scope: Scope, language: Language) {
    const visible = projectVisibility(user, scope);
    const [counts, active, recent, quotes, invoices, deliverables, completedThisMonth, revisions] =
      await Promise.all([
        dashboardRepository.countsByStatus(visible),
        dashboardRepository.activeProjects(visible, LIST_SIZE),
        dashboardRepository.recentProjects(visible, LIST_SIZE),
        dashboardRepository.quotesAwaitingDecision(visible),
        dashboardRepository.unpaidInvoices(visible),
        dashboardRepository.deliverablesToReview(visible),
        dashboardRepository.completedSince(visible, startOfBusinessMonth()),
        dashboardRepository.revisionsAwaitingAnswer(visible),
      ]);
    const progress = await progressForProjects([...active, ...recent]);

    const byStatus = Object.fromEntries(PROJECT_STATUSES.map((s) => [s, 0])) as Record<
      string,
      number
    >;
    for (const row of counts) byStatus[row.status] = row._count._all;

    return {
      counts: {
        total: Object.values(byStatus).reduce((a, b) => a + b, 0),
        by_status: byStatus,
        // Projects completed since the 1st of this month (Malawi time).
        completed_this_month: completedThisMonth,
      },
      active_projects: active.map((p) => toProjectCard(p, progress, language)),
      recent_projects: recent.map((p) => toProjectCard(p, progress, language)),
      attention: {
        quotes_awaiting_decision: quotes.map((q) => ({
          id: q.id,
          reference: q.reference,
          version: q.version,
          currency: q.currency,
          total: formatMoney(q.total),
          valid_until: q.valid_until ? q.valid_until.toISOString().slice(0, 10) : null,
          sent_at: q.sent_at?.toISOString() ?? null,
          project: ref(q.projects),
        })),
        unpaid_invoices: invoices.map((i) => ({
          id: i.id,
          reference: i.reference,
          status: i.status,
          currency: i.currency,
          total: formatMoney(i.total),
          amount_paid: formatMoney(i.amount_paid),
          balance: formatMoney(i.total.minus(i.amount_paid)),
          due_at: i.due_at ? i.due_at.toISOString().slice(0, 10) : null,
          project: ref(i.projects),
        })),
        // Revision requests the client raised that the team has not resolved yet.
        revisions_awaiting_answer: revisions.map((r) => ({
          id: r.id,
          status: r.status,
          reason_type: r.reason_type,
          summary: r.summary,
          comment_count: r._count.revision_comments,
          created_at: r.created_at.toISOString(),
          deliverable: { id: r.deliverables.id, version: r.deliverables.version },
          service_request: {
            id: r.deliverables.service_requests.id,
            reference: r.deliverables.service_requests.reference,
          },
          project: ref(r.deliverables.service_requests.projects),
        })),
        deliverables_to_review: deliverables.map((d) => ({
          id: d.id,
          version: d.version,
          format: d.format,
          delivered_at: d.delivered_at?.toISOString() ?? null,
          auto_complete_at: d.auto_complete_at?.toISOString() ?? null,
          service_request: { id: d.service_requests.id, reference: d.service_requests.reference },
          project: ref(d.service_requests.projects),
        })),
      },
    };
  },
};
