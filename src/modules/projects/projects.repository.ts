import type { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma.js';
import { requestSelect } from '../service-requests/service-requests.repository.js';

type Db = Prisma.TransactionClient | typeof prisma;

export const projectSelect = {
  id: true,
  reference: true,
  organisation_id: true,
  client_user_id: true,
  title: true,
  description: true,
  purpose: true,
  status: true,
  deadline_at: true,
  is_confidential: true,
  contact_preference: true,
  source: true,
  currency: true,
  total_amount: true,
  assigned_officer_id: true,
  submitted_at: true,
  completed_at: true,
  cancelled_at: true,
  cancel_reason: true,
  created_at: true,
  updated_at: true,
} satisfies Prisma.projectsSelect;

export type ProjectRow = Prisma.projectsGetPayload<{ select: typeof projectSelect }>;

/** A project with what the list and dashboard need for progress. */
export const projectWithRequestStatuses = {
  ...projectSelect,
  service_requests: { select: { id: true, status: true } },
} satisfies Prisma.projectsSelect;
export type ProjectListRow = Prisma.projectsGetPayload<{
  select: typeof projectWithRequestStatuses;
}>;

const visible = (where: Prisma.projectsWhereInput): Prisma.projectsWhereInput => ({
  AND: [{ deleted_at: null }, where],
});

export const projectsRepository = {
  transaction<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    return prisma.$transaction(fn, { timeout: 15_000 });
  },

  async list(input: {
    where: Prisma.projectsWhereInput;
    orderBy: Prisma.projectsOrderByWithRelationInput[];
    skip: number;
    take: number;
  }) {
    const where = visible(input.where);
    const [rows, count] = await Promise.all([
      prisma.projects.findMany({
        where,
        select: projectWithRequestStatuses,
        orderBy: input.orderBy,
        skip: input.skip,
        take: input.take,
      }),
      prisma.projects.count({ where }),
    ]);
    return { rows, count };
  },

  findVisible(projectId: string, where: Prisma.projectsWhereInput, db: Db = prisma) {
    return db.projects.findFirst({
      where: { AND: [{ id: projectId }, visible(where)] },
      select: projectSelect,
    });
  },

  findDetail(projectId: string) {
    return prisma.projects.findUniqueOrThrow({
      where: { id: projectId },
      select: {
        ...projectSelect,
        service_requests: {
          select: requestSelect,
          orderBy: [{ created_at: 'asc' }, { id: 'asc' }],
        },
      },
    });
  },

  create(data: Prisma.projectsUncheckedCreateInput): Promise<ProjectRow> {
    return prisma.projects.create({ data, select: projectSelect });
  },

  update(projectId: string, data: Prisma.projectsUncheckedUpdateInput, db: Db = prisma) {
    return db.projects.update({ where: { id: projectId }, data, select: projectSelect });
  },

  /** Soft delete, only while still a draft; false if it changed meanwhile. */
  async softDeleteDraft(projectId: string): Promise<boolean> {
    const result = await prisma.projects.updateMany({
      where: { id: projectId, status: 'draft', deleted_at: null },
      data: { deleted_at: new Date() },
    });
    return result.count === 1;
  },

  /**
   * For each entity, the newest status_history entry that is not "on hold": the status it
   * had before being put on hold.
   */
  async statusBeforeHold(entityIds: readonly string[]): Promise<Map<string, string>> {
    if (!entityIds.length) return new Map();
    const rows = await prisma.status_history.findMany({
      where: { entity_id: { in: [...entityIds] }, to_status: { not: 'on_hold' } },
      orderBy: [{ entity_id: 'asc' }, { changed_at: 'desc' }, { id: 'desc' }],
      distinct: ['entity_id'],
      select: { entity_id: true, to_status: true },
    });
    return new Map(rows.map((r) => [r.entity_id, r.to_status]));
  },

  /** Status history of the project and its requests, newest first. */
  timeline(projectId: string, requestIds: readonly string[]) {
    return prisma.status_history.findMany({
      where: {
        OR: [
          { entity_type: 'project', entity_id: projectId },
          ...(requestIds.length
            ? [{ entity_type: 'service_request', entity_id: { in: [...requestIds] } }]
            : []),
        ],
      },
      orderBy: [{ changed_at: 'desc' }, { id: 'desc' }],
      select: {
        id: true,
        entity_type: true,
        entity_id: true,
        from_status: true,
        to_status: true,
        changed_by: true,
        reason: true,
        changed_at: true,
      },
    });
  },

  requestReferences(projectId: string) {
    return prisma.service_requests.findMany({
      where: { project_id: projectId },
      select: { id: true, reference: true },
    });
  },

  /** The newest invoice of the project that is not void, if any. */
  latestInvoice(projectId: string) {
    return prisma.invoices.findFirst({
      where: { project_id: projectId, status: { not: 'void' } },
      orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
      select: {
        id: true,
        reference: true,
        status: true,
        currency: true,
        total: true,
        amount_paid: true,
        due_at: true,
        paid_at: true,
      },
    });
  },

  findUserName(userId: string) {
    return prisma.users.findUnique({ where: { id: userId }, select: { full_name: true } });
  },

  /** Latest request due date (the delivery date once staff set it). */
  async latestRequestDue(projectId: string): Promise<Date | null> {
    const result = await prisma.service_requests.aggregate({
      where: { project_id: projectId, status: { not: 'cancelled' } },
      _max: { due_at: true },
    });
    return result._max.due_at;
  },

  findEmailVerifiedAt(userId: string, db: Db = prisma) {
    return db.users.findUnique({ where: { id: userId }, select: { email_verified_at: true } });
  },

  /** Appends a consent_records row (the table is append-only). */
  async insertTermsConsent(
    tx: Prisma.TransactionClient,
    input: {
      userId: string;
      projectId: string;
      version: string;
      ipAddress: string | null;
      userAgent: string | null;
      /** evidence.source; default "project_submit". */
      source?: string;
    },
  ) {
    const doc = await tx.legal_documents.findUnique({
      where: { doc_type_version: { doc_type: 'terms', version: input.version } },
      select: { id: true },
    });
    return tx.consent_records.create({
      data: {
        user_id: input.userId,
        project_id: input.projectId,
        consent_type: 'terms',
        granted: true,
        document_id: doc?.id ?? null,
        ip_address: input.ipAddress,
        evidence: {
          version: input.version,
          source: input.source ?? 'project_submit',
          user_agent: input.userAgent,
        },
      },
      select: { id: true },
    });
  },
};
