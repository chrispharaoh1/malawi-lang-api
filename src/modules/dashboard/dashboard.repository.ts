import type { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma.js';
import { projectWithRequestStatuses } from '../projects/projects.repository.js';

/** Read-only queries for the client dashboard; `projects` is the visibility filter. */
const live = (projects: Prisma.projectsWhereInput): Prisma.projectsWhereInput => ({
  AND: [{ deleted_at: null }, projects],
});

const projectRef = { select: { id: true, reference: true, title: true } } as const;

/** How many items each attention list returns at most. */
const ATTENTION_LIMIT = 20;

export const dashboardRepository = {
  countsByStatus(projects: Prisma.projectsWhereInput) {
    return prisma.projects.groupBy({
      by: ['status'],
      where: live(projects),
      _count: { _all: true },
    });
  },

  activeProjects(projects: Prisma.projectsWhereInput, take: number) {
    return prisma.projects.findMany({
      where: {
        AND: [
          live(projects),
          { status: { notIn: ['draft', 'completed', 'cancelled', 'refunded'] } },
        ],
      },
      select: projectWithRequestStatuses,
      orderBy: [{ updated_at: 'desc' }, { id: 'asc' }],
      take,
    });
  },

  recentProjects(projects: Prisma.projectsWhereInput, take: number) {
    return prisma.projects.findMany({
      where: live(projects),
      select: projectWithRequestStatuses,
      orderBy: [{ created_at: 'desc' }, { id: 'asc' }],
      take,
    });
  },

  /** Quotes sent and waiting for the client's decision. */
  quotesAwaitingDecision(projects: Prisma.projectsWhereInput) {
    return prisma.quotes.findMany({
      where: { status: 'sent', projects: live(projects) },
      select: {
        id: true,
        reference: true,
        version: true,
        currency: true,
        total: true,
        valid_until: true,
        sent_at: true,
        projects: projectRef,
      },
      orderBy: [{ sent_at: 'desc' }, { id: 'asc' }],
      take: ATTENTION_LIMIT,
    });
  },

  /** Issued invoices not fully paid. */
  unpaidInvoices(projects: Prisma.projectsWhereInput) {
    return prisma.invoices.findMany({
      where: { status: { in: ['issued', 'partially_paid', 'overdue'] }, projects: live(projects) },
      select: {
        id: true,
        reference: true,
        status: true,
        currency: true,
        total: true,
        amount_paid: true,
        due_at: true,
        projects: projectRef,
      },
      orderBy: [{ due_at: 'asc' }, { id: 'asc' }],
      take: ATTENTION_LIMIT,
    });
  },

  /** Projects completed since `since` (the start of this month in Malawi). */
  completedSince(projects: Prisma.projectsWhereInput, since: Date) {
    return prisma.projects.count({
      where: { AND: [live(projects), { status: 'completed', completed_at: { gte: since } }] },
    });
  },

  /** Revision requests still open or in progress: waiting for the team's answer. */
  revisionsAwaitingAnswer(projects: Prisma.projectsWhereInput) {
    return prisma.revision_requests.findMany({
      where: {
        status: { in: ['open', 'in_progress'] },
        deliverables: { service_requests: { projects: live(projects) } },
      },
      select: {
        id: true,
        status: true,
        reason_type: true,
        summary: true,
        created_at: true,
        _count: { select: { revision_comments: true } },
        deliverables: {
          select: {
            id: true,
            version: true,
            service_requests: { select: { id: true, reference: true, projects: projectRef } },
          },
        },
      },
      orderBy: [{ created_at: 'desc' }, { id: 'asc' }],
      take: ATTENTION_LIMIT,
    });
  },

  /** Delivered work the client has not approved yet. */
  deliverablesToReview(projects: Prisma.projectsWhereInput) {
    return prisma.deliverables.findMany({
      where: {
        status: 'delivered',
        client_approved_at: null,
        service_requests: { projects: live(projects) },
      },
      select: {
        id: true,
        version: true,
        format: true,
        delivered_at: true,
        auto_complete_at: true,
        service_requests: { select: { id: true, reference: true, projects: projectRef } },
      },
      orderBy: [{ delivered_at: 'desc' }, { id: 'asc' }],
      take: ATTENTION_LIMIT,
    });
  },
};
