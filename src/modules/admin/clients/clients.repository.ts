import type { Prisma } from '@prisma/client';
import { prisma } from '../../../lib/prisma.js';

type Tx = Prisma.TransactionClient;
type Db = Tx | typeof prisma;

/** Projects that are neither drafts nor finished. */
export const INACTIVE_PROJECT_STATUSES = ['draft', 'completed', 'cancelled', 'refunded'];
const OPEN_TICKET_STATUSES = ['open', 'in_progress', 'waiting'];

const membershipSelect = {
  where: { status: { in: ['active', 'invited'] }, organisations: { deleted_at: null } },
  orderBy: { created_at: 'asc' as const },
  select: {
    org_role: true,
    status: true,
    joined_at: true,
    organisations: { select: { id: true, name: true, status: true } },
  },
};

/** Never password_hash, two_factor_secret_enc or google_sub. */
export const clientSelect = {
  id: true,
  full_name: true,
  email: true,
  phone: true,
  status: true,
  language: true,
  marketing_opt_in: true,
  email_verified_at: true,
  last_login_at: true,
  created_at: true,
  updated_at: true,
  organisation_members_organisation_members_user_idTousers: membershipSelect,
  _count: {
    select: { projects_projects_client_user_idTousers: { where: { deleted_at: null } } },
  },
} satisfies Prisma.usersSelect;
export type ClientRow = Prisma.usersGetPayload<{ select: typeof clientSelect }>;

const projectSummarySelect = {
  id: true,
  reference: true,
  title: true,
  status: true,
  currency: true,
  total_amount: true,
  submitted_at: true,
  created_at: true,
  updated_at: true,
} satisfies Prisma.projectsSelect;
export type ProjectSummaryRow = Prisma.projectsGetPayload<{ select: typeof projectSummarySelect }>;

const invoiceSummarySelect = {
  id: true,
  reference: true,
  status: true,
  currency: true,
  total: true,
  amount_paid: true,
  issued_at: true,
  due_at: true,
  created_at: true,
  projects: { select: { id: true, reference: true, title: true } },
} satisfies Prisma.invoicesSelect;
export type InvoiceSummaryRow = Prisma.invoicesGetPayload<{ select: typeof invoiceSummarySelect }>;

type Page = { skip: number; take: number };

export const clientsRepository = {
  transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    return prisma.$transaction(fn);
  },

  async list(
    args: { where: Prisma.usersWhereInput; orderBy: Prisma.usersOrderByWithRelationInput[] } & Page,
  ) {
    const [rows, count] = await Promise.all([
      prisma.users.findMany({ ...args, select: clientSelect }),
      prisma.users.count({ where: args.where }),
    ]);
    return { rows, count };
  },

  /** Confirmed payments of several clients, per client and currency, in one grouped query. */
  async confirmedPayments(clientIds: readonly string[]) {
    if (!clientIds.length) return [];
    const groups = await prisma.payments.groupBy({
      by: ['client_user_id', 'currency'],
      where: { client_user_id: { in: [...clientIds] }, status: 'confirmed' },
      _sum: { amount: true },
      orderBy: [{ client_user_id: 'asc' }, { currency: 'asc' }],
    });
    return groups.map((g) => ({
      clientId: g.client_user_id,
      currency: g.currency,
      amount: g._sum.amount,
    }));
  },

  find(userId: string, where: Prisma.usersWhereInput, db: Db = prisma) {
    return db.users.findFirst({ where: { AND: [{ id: userId }, where] }, select: clientSelect });
  },

  /** The client's projects (scope applied by the caller), by status. */
  async projectStatusCounts(where: Prisma.projectsWhereInput) {
    const groups = await prisma.projects.groupBy({
      by: ['status'],
      where,
      _count: { _all: true },
      orderBy: { status: 'asc' },
    });
    return Object.fromEntries(groups.map((g) => [g.status, g._count._all]));
  },

  async projects(
    args: {
      where: Prisma.projectsWhereInput;
      orderBy: Prisma.projectsOrderByWithRelationInput[];
    } & Page,
  ) {
    const [rows, count] = await Promise.all([
      prisma.projects.findMany({ ...args, select: projectSummarySelect }),
      prisma.projects.count({ where: args.where }),
    ]);
    return { rows, count };
  },

  async invoices(
    args: {
      where: Prisma.invoicesWhereInput;
      orderBy: Prisma.invoicesOrderByWithRelationInput[];
    } & Page,
  ) {
    const [rows, count] = await Promise.all([
      prisma.invoices.findMany({ ...args, select: invoiceSummarySelect }),
      prisma.invoices.count({ where: args.where }),
    ]);
    return { rows, count };
  },

  openTicketCount(userId: string) {
    return prisma.support_tickets.count({
      where: { user_id: userId, status: { in: OPEN_TICKET_STATUSES } },
    });
  },

  notesCount(userId: string) {
    return prisma.internal_notes.count({ where: { entity_type: 'user', entity_id: userId } });
  },

  findOrganisation(organisationId: string) {
    return prisma.organisations.findFirst({
      where: { id: organisationId, deleted_at: null },
      select: { id: true, name: true },
    });
  },

  /** Any account (even deleted) already using the email or phone. */
  findByEmailOrPhone(
    email: string | undefined,
    phone: string | null | undefined,
    exceptId?: string,
  ) {
    const or: Prisma.usersWhereInput[] = [
      ...(email ? [{ email: { equals: email, mode: 'insensitive' as const } }] : []),
      ...(phone ? [{ phone }] : []),
    ];
    if (!or.length) return Promise.resolve(null);
    return prisma.users.findFirst({
      where: { OR: or, ...(exceptId && { id: { not: exceptId } }) },
      select: { id: true },
    });
  },

  async clientRoleId(tx: Tx): Promise<string> {
    const role = await tx.roles.findUniqueOrThrow({
      where: { slug: 'client' },
      select: { id: true },
    });
    return role.id;
  },

  createUser(tx: Tx, data: Prisma.usersUncheckedCreateInput) {
    return tx.users.create({ data, select: { id: true } });
  },

  addRole(tx: Tx, userId: string, roleId: string, assignedBy: string) {
    return tx.user_roles.create({
      data: { user_id: userId, role_id: roleId, assigned_by: assignedBy },
      select: { role_id: true },
    });
  },

  updateUser(tx: Tx, userId: string, data: Prisma.usersUncheckedUpdateInput) {
    return tx.users.update({
      where: { id: userId },
      data: { ...data, updated_at: new Date() },
      select: { id: true },
    });
  },

  /** Joins (or re-joins) an organisation. */
  joinOrganisation(
    tx: Tx,
    input: {
      userId: string;
      organisationId: string;
      orgRole: string;
      status: 'active' | 'invited';
      invitedBy: string;
    },
  ) {
    const now = new Date();
    const data = {
      org_role: input.orgRole,
      status: input.status,
      invited_by: input.invitedBy,
      invited_at: now,
      joined_at: input.status === 'active' ? now : null,
      updated_at: now,
    };
    return tx.organisation_members.upsert({
      where: {
        organisation_id_user_id: { organisation_id: input.organisationId, user_id: input.userId },
      },
      create: { organisation_id: input.organisationId, user_id: input.userId, ...data },
      update: data,
      select: { id: true },
    });
  },

  setOrgRole(tx: Tx, userId: string, organisationId: string, orgRole: string) {
    return tx.organisation_members.updateMany({
      where: {
        user_id: userId,
        organisation_id: organisationId,
        status: { in: ['active', 'invited'] },
      },
      data: { org_role: orgRole, updated_at: new Date() },
    });
  },

  /** Removes the client from every organisation except `keepOrganisationId`. */
  leaveOrganisations(tx: Tx, userId: string, keepOrganisationId?: string) {
    return tx.organisation_members.updateMany({
      where: {
        user_id: userId,
        status: { in: ['active', 'invited'] },
        ...(keepOrganisationId && { organisation_id: { not: keepOrganisationId } }),
      },
      data: { status: 'removed', updated_at: new Date() },
    });
  },
};
