import type { Prisma } from '@prisma/client';
import { prisma } from '../../../lib/prisma.js';
import { adminRequestSelect } from '../requests/requests.repository.js';

type Tx = Prisma.TransactionClient;

export const adminProjectSelect = {
  id: true,
  reference: true,
  title: true,
  description: true,
  purpose: true,
  status: true,
  source: true,
  currency: true,
  total_amount: true,
  deadline_at: true,
  is_confidential: true,
  contact_preference: true,
  client_user_id: true,
  organisation_id: true,
  assigned_officer_id: true,
  submitted_at: true,
  completed_at: true,
  cancelled_at: true,
  cancel_reason: true,
  created_at: true,
  updated_at: true,
  users_projects_client_user_idTousers: {
    select: { id: true, full_name: true, email: true, phone: true },
  },
  organisations: {
    select: { id: true, name: true, billing_email: true, billing_phone: true },
  },
  users_projects_assigned_officer_idTousers: { select: { id: true, full_name: true } },
  _count: { select: { service_requests: true } },
} satisfies Prisma.projectsSelect;
export type AdminProjectRow = Prisma.projectsGetPayload<{ select: typeof adminProjectSelect }>;

const notDeleted = (
  scope: Prisma.projectsWhereInput,
  extra: Prisma.projectsWhereInput = {},
): Prisma.projectsWhereInput => ({ AND: [{ deleted_at: null }, scope, extra] });

export const adminProjectsRepository = {
  transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    return prisma.$transaction(fn);
  },

  async list(args: {
    where: Prisma.projectsWhereInput;
    orderBy: Prisma.projectsOrderByWithRelationInput[];
    skip: number;
    take: number;
  }) {
    const where = notDeleted(args.where);
    const [rows, count] = await Promise.all([
      prisma.projects.findMany({
        where,
        orderBy: args.orderBy,
        skip: args.skip,
        take: args.take,
        select: adminProjectSelect,
      }),
      prisma.projects.count({ where }),
    ]);
    return { rows, count };
  },

  findInScope(
    projectId: string,
    scope: Prisma.projectsWhereInput,
    db: Tx | typeof prisma = prisma,
  ) {
    return db.projects.findFirst({
      where: notDeleted(scope, { id: projectId }),
      select: adminProjectSelect,
    });
  },

  requests(projectId: string) {
    return prisma.service_requests.findMany({
      where: { project_id: projectId },
      orderBy: { created_at: 'asc' },
      select: adminRequestSelect,
    });
  },

  /** Files of the project, without storage keys. */
  files(projectId: string) {
    return prisma.files.findMany({
      where: { project_id: projectId },
      orderBy: { created_at: 'asc' },
      select: {
        id: true,
        kind: true,
        original_name: true,
        mime_type: true,
        size_bytes: true,
        duration_seconds: true,
        upload_status: true,
        scan_status: true,
        uploaded_by: true,
        created_at: true,
        deleted_at: true,
      },
    });
  },

  payments(projectId: string) {
    return prisma.payments.findMany({
      where: { invoices: { project_id: projectId } },
      orderBy: { created_at: 'desc' },
      select: {
        id: true,
        reference: true,
        method: true,
        status: true,
        amount: true,
        currency: true,
        initiated_at: true,
        confirmed_at: true,
        invoices: { select: { id: true, reference: true } },
      },
    });
  },

  conversationId(projectId: string) {
    return prisma.conversations.findFirst({
      where: { project_id: projectId, conversation_type: 'project' },
      orderBy: { created_at: 'asc' },
      select: { id: true },
    });
  },

  update(tx: Tx, projectId: string, data: Prisma.projectsUncheckedUpdateInput) {
    return tx.projects.update({
      where: { id: projectId },
      data: { ...data, updated_at: new Date() },
      select: adminProjectSelect,
    });
  },

  create(tx: Tx, data: Prisma.projectsUncheckedCreateInput) {
    return tx.projects.create({ data, select: adminProjectSelect });
  },

  /** A client account by id or email. */
  findClient(where: { id?: string; email?: string }) {
    return prisma.users.findFirst({
      where: { ...where, user_type: 'client', deleted_at: null },
      select: { id: true, full_name: true, email: true, status: true },
    });
  },

  insertHistory(
    tx: Tx,
    data: { entityId: string; from: string | null; to: string; changedBy: string; reason: string },
  ) {
    return tx.status_history.create({
      data: {
        entity_type: 'project',
        entity_id: data.entityId,
        from_status: data.from,
        to_status: data.to,
        changed_by: data.changedBy,
        reason: data.reason,
      },
    });
  },

  insertNote(
    tx: Tx,
    data: { entityType: string; entityId: string; authorId: string; body: string },
  ) {
    return tx.internal_notes.create({
      data: {
        entity_type: data.entityType,
        entity_id: data.entityId,
        author_id: data.authorId,
        body: data.body,
      },
      select: { id: true },
    });
  },

  /** The status the project had when it was last put on hold, or null. */
  async statusBeforeHold(projectId: string): Promise<string | null> {
    const row = await prisma.status_history.findFirst({
      where: { entity_type: 'project', entity_id: projectId, to_status: 'on_hold' },
      orderBy: [{ changed_at: 'desc' }, { id: 'desc' }],
      select: { from_status: true },
    });
    return row?.from_status ?? null;
  },
};
