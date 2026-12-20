import type { Prisma } from '@prisma/client';
import { prisma } from '../../../lib/prisma.js';
import { PRIORITIES } from './requests.schema.js';

type Tx = Prisma.TransactionClient;
type Db = Tx | typeof prisma;

/** Entity types used in status_history, entity_tags and internal_notes for these rows. */
export const ENTITY = { request: 'service_request', project: 'project' } as const;

export const adminRequestSelect = {
  id: true,
  reference: true,
  project_id: true,
  status: true,
  priority: true,
  difficulty: true,
  quantity: true,
  unit: true,
  unit_price: true,
  line_total: true,
  currency: true,
  due_at: true,
  deadline_shorter_than_turnaround: true,
  assigned_officer_id: true,
  estimated_by_system: true,
  created_at: true,
  updated_at: true,
  turnaround_options: { select: { code: true, name: true, hours: true } },
  services: { select: { code: true, name: true } },
  files: { select: { id: true, original_name: true } },
  languages_service_requests_source_language_idTolanguages: { select: { code: true } },
  languages_service_requests_target_language_idTolanguages: { select: { code: true } },
  users: { select: { id: true, full_name: true } },
  projects: {
    select: {
      id: true,
      reference: true,
      title: true,
      status: true,
      client_user_id: true,
      organisation_id: true,
      assigned_officer_id: true,
      users_projects_client_user_idTousers: {
        select: { id: true, full_name: true, email: true },
      },
      organisations: { select: { id: true, name: true } },
    },
  },
} satisfies Prisma.service_requestsSelect;
export type AdminRequestRow = Prisma.service_requestsGetPayload<{
  select: typeof adminRequestSelect;
}>;

export const adminRequestDetailSelect = {
  ...adminRequestSelect,
  options: true,
  client_notes: true,
  files: {
    select: {
      id: true,
      original_name: true,
      kind: true,
      mime_type: true,
      size_bytes: true,
      duration_seconds: true,
      upload_status: true,
      scan_status: true,
    },
  },
  tasks: {
    select: {
      id: true,
      reference: true,
      task_type: true,
      sequence: true,
      status: true,
      due_at: true,
      users: { select: { id: true, full_name: true } },
    },
    orderBy: [{ sequence: 'asc' }, { created_at: 'asc' }],
  },
  projects: {
    select: {
      ...adminRequestSelect.projects.select,
      description: true,
      purpose: true,
      deadline_at: true,
      is_confidential: true,
      contact_preference: true,
      source: true,
      currency: true,
      total_amount: true,
      users_projects_client_user_idTousers: {
        select: { id: true, full_name: true, email: true, phone: true },
      },
      organisations: {
        select: {
          id: true,
          name: true,
          billing_email: true,
          billing_phone: true,
          billing_address: true,
          country: true,
          payment_terms_days: true,
        },
      },
      users_projects_assigned_officer_idTousers: { select: { id: true, full_name: true } },
    },
  },
} satisfies Prisma.service_requestsSelect;
export type AdminRequestDetailRow = Prisma.service_requestsGetPayload<{
  select: typeof adminRequestDetailSelect;
}>;

/** Requests of projects that are not deleted, limited by `scope`. */
const inScope = (
  scope: Prisma.service_requestsWhereInput,
  extra: Prisma.service_requestsWhereInput = {},
): Prisma.service_requestsWhereInput => ({
  AND: [{ projects: { deleted_at: null } }, scope, extra],
});

export const adminRequestsRepository = {
  transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    return prisma.$transaction(fn);
  },

  async list(args: {
    where: Prisma.service_requestsWhereInput;
    orderBy: Prisma.service_requestsOrderByWithRelationInput[];
    skip: number;
    take: number;
  }) {
    const where = inScope(args.where);
    const [rows, count] = await Promise.all([
      prisma.service_requests.findMany({
        where,
        orderBy: args.orderBy,
        skip: args.skip,
        take: args.take,
        select: adminRequestSelect,
      }),
      prisma.service_requests.count({ where }),
    ]);
    return { rows, count };
  },

  /**
   * Sorted by priority (urgency order, not alphabetical): one query per priority, walking the
   * page across them; `orderBy` orders rows within a priority.
   */
  async listByPriority(args: {
    where: Prisma.service_requestsWhereInput;
    direction: 'asc' | 'desc';
    orderBy: Prisma.service_requestsOrderByWithRelationInput[];
    skip: number;
    take: number;
  }) {
    const where = inScope(args.where);
    const order = args.direction === 'asc' ? [...PRIORITIES] : [...PRIORITIES].reverse();
    const counts = await Promise.all(
      order.map((priority) =>
        prisma.service_requests.count({ where: { AND: [where, { priority }] } }),
      ),
    );
    const rows: AdminRequestRow[] = [];
    let skip = args.skip;
    let take = args.take;
    for (const [i, priority] of order.entries()) {
      const inBucket = counts[i];
      if (take <= 0) break;
      if (skip >= inBucket) {
        skip -= inBucket;
        continue;
      }
      const page = await prisma.service_requests.findMany({
        where: { AND: [where, { priority }] },
        orderBy: args.orderBy,
        skip,
        take,
        select: adminRequestSelect,
      });
      rows.push(...page);
      take -= page.length;
      skip = 0;
    }
    return { rows, count: counts.reduce((a, b) => a + b, 0) };
  },

  findInScope(requestId: string, scope: Prisma.service_requestsWhereInput, db: Db = prisma) {
    return db.service_requests.findFirst({
      where: inScope(scope, { id: requestId }),
      select: adminRequestSelect,
    });
  },

  findDetail(requestId: string, scope: Prisma.service_requestsWhereInput) {
    return prisma.service_requests.findFirst({
      where: inScope(scope, { id: requestId }),
      select: adminRequestDetailSelect,
    });
  },

  projectQuotes(projectId: string) {
    return prisma.quotes.findMany({
      where: { project_id: projectId },
      orderBy: { version: 'desc' },
      select: {
        id: true,
        reference: true,
        version: true,
        status: true,
        currency: true,
        total: true,
        valid_until: true,
        sent_at: true,
      },
    });
  },

  projectInvoices(projectId: string) {
    return prisma.invoices.findMany({
      where: { project_id: projectId },
      orderBy: { created_at: 'desc' },
      select: {
        id: true,
        reference: true,
        status: true,
        currency: true,
        total: true,
        amount_paid: true,
        issued_at: true,
        due_at: true,
      },
    });
  },

  /** Every transcript version of the request (newest first): ids for making deliverables. */
  transcripts(requestId: string) {
    return prisma.transcripts.findMany({
      where: { service_request_id: requestId },
      orderBy: [{ version: 'desc' }, { created_at: 'desc' }],
      select: {
        id: true,
        file_id: true,
        version: true,
        status: true,
        style: true,
        word_count: true,
        updated_at: true,
        languages: { select: { code: true, name: true } },
      },
    });
  },

  /** Every subtitle track version of the request (newest first). */
  subtitleTracks(requestId: string) {
    return prisma.subtitle_tracks.findMany({
      where: { service_request_id: requestId },
      orderBy: [{ version: 'desc' }, { created_at: 'desc' }],
      select: {
        id: true,
        version: true,
        status: true,
        track_type: true,
        format: true,
        updated_at: true,
        languages: { select: { code: true, name: true } },
        _count: { select: { subtitle_cues: true } },
      },
    });
  },

  /** Status history, oldest first, with the name of who made each change. */
  statusHistory(entityType: string, entityId: string) {
    return prisma.status_history.findMany({
      where: { entity_type: entityType, entity_id: entityId },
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

  /** The status a request had when it was last put on hold, or null. */
  async statusBeforeHold(requestId: string, db: Db = prisma): Promise<string | null> {
    const row = await db.status_history.findFirst({
      where: { entity_type: ENTITY.request, entity_id: requestId, to_status: 'on_hold' },
      orderBy: [{ changed_at: 'desc' }, { id: 'desc' }],
      select: { from_status: true },
    });
    return row?.from_status ?? null;
  },

  /** Tags of several entities of one type. */
  async tagsFor(entityType: string, entityIds: readonly string[]) {
    if (!entityIds.length) return new Map<string, { id: string; name: string; colour: string }[]>();
    const rows = await prisma.entity_tags.findMany({
      where: { entity_type: entityType, entity_id: { in: [...entityIds] } },
      select: { entity_id: true, tags: { select: { id: true, name: true, colour: true } } },
      orderBy: { tags: { name: 'asc' } },
    });
    const map = new Map<string, { id: string; name: string; colour: string }[]>();
    for (const row of rows) {
      map.set(row.entity_id, [...(map.get(row.entity_id) ?? []), row.tags]);
    }
    return map;
  },

  /** Ids of the entities of a type that carry the tag. */
  async entityIdsWithTag(tagId: string, entityType: string): Promise<string[]> {
    const rows = await prisma.entity_tags.findMany({
      where: { tag_id: tagId, entity_type: entityType },
      select: { entity_id: true },
    });
    return rows.map((r) => r.entity_id);
  },

  notesCount(entityType: string, entityId: string) {
    return prisma.internal_notes.count({ where: { entity_type: entityType, entity_id: entityId } });
  },

  update(tx: Tx, requestId: string, data: Prisma.service_requestsUncheckedUpdateInput) {
    return tx.service_requests.update({
      where: { id: requestId },
      data: { ...data, updated_at: new Date() },
      select: adminRequestSelect,
    });
  },

  /** Statuses of the project's other requests (cancelled included). */
  async requestStatusesExcept(tx: Tx, projectId: string, requestId: string): Promise<string[]> {
    const rows = await tx.service_requests.findMany({
      where: { project_id: projectId, id: { not: requestId } },
      select: { status: true },
    });
    return rows.map((r) => r.status);
  },

  projectStatus(tx: Tx, projectId: string) {
    return tx.projects.findUniqueOrThrow({
      where: { id: projectId },
      select: {
        id: true,
        status: true,
        client_user_id: true,
        organisation_id: true,
        assigned_officer_id: true,
      },
    });
  },

  /** Whether the project matches `where` (e.g. assigned to a given officer). */
  async projectReachedBy(projectId: string, where: Prisma.projectsWhereInput) {
    const row = await prisma.projects.findFirst({
      where: { AND: [{ id: projectId }, where] },
      select: { id: true },
    });
    return row !== null;
  },

  /** Sets the project's officer when it has none. */
  setProjectOfficerIfEmpty(tx: Tx, projectId: string, officerId: string) {
    return tx.projects.updateMany({
      where: { id: projectId, assigned_officer_id: null },
      data: { assigned_officer_id: officerId, updated_at: new Date() },
    });
  },

  findUser(userId: string) {
    return prisma.users.findUnique({
      where: { id: userId },
      select: { id: true, full_name: true, user_type: true, status: true, deleted_at: true },
    });
  },
};
