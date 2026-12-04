import type { Prisma } from '@prisma/client';
import { AppError, NotFoundError, ValidationError } from '../../../common/errors.js';
import { formatMoney, type Decimal } from '../../../common/money.js';
import { buildPage, orderByArgs, pageArgs } from '../../../common/pagination.js';
import type { AuthUser } from '../../../common/types.js';
import type { Scope } from '../../../config/permissions.js';
import { staffClientWhere, staffProjectWhere } from '../../../services/admin-scope.js';
import { auditService, type AuditContext } from '../../../services/audit.service.js';
import { invitationService } from '../../../services/invitation.service.js';
import { isUniqueViolation } from '../../auth/auth.repository.js';
import {
  clientsRepository as repo,
  INACTIVE_PROJECT_STATUSES,
  type ClientRow,
  type InvoiceSummaryRow,
  type ProjectSummaryRow,
} from './clients.repository.js';
import type {
  ClientInvoicesQuery,
  ClientProjectsQuery,
  CreateClientBody,
  ListClientsQuery,
  PatchClientBody,
} from './clients.schema.js';

/*
 * Admin > Clients (API_Endpoints.md "Clients and organisations", Phase 1). Client accounts
 * only (user_type client). Scope "own": clients with a project assigned to the officer
 * (services/admin-scope.ts); their projects are limited the same way.
 * TODO(phase-2): DELETE /admin/clients/{userId} (anonymise), /admin/organisations, and
 * changing a client's email address.
 */

function clientsWhere(user: AuthUser, scope: Scope): Prisma.usersWhereInput {
  return {
    AND: [
      { user_type: 'client', deleted_at: null, status: { not: 'deleted' } },
      staffClientWhere(user, scope),
    ],
  };
}

type Spend = { currency: string; amount: string }[];
const money = (amount: Decimal | null) => formatMoney(amount ?? 0);

function toClient(row: ClientRow, spend: Spend) {
  const membership = row.organisation_members_organisation_members_user_idTousers[0];
  return {
    id: row.id,
    full_name: row.full_name,
    email: row.email,
    phone: row.phone,
    status: row.status,
    language: row.language,
    marketing_opt_in: row.marketing_opt_in,
    email_verified: row.email_verified_at !== null,
    organisation: membership
      ? {
          ...membership.organisations,
          org_role: membership.org_role,
          membership_status: membership.status,
          joined_at: membership.joined_at,
        }
      : null,
    project_count: row._count.projects_projects_client_user_idTousers,
    confirmed_payments: spend,
    last_login_at: row.last_login_at,
    created_at: row.created_at,
  };
}

const toProjectSummary = (p: ProjectSummaryRow) => ({
  id: p.id,
  reference: p.reference,
  title: p.title,
  status: p.status,
  currency: p.currency,
  total_amount: formatMoney(p.total_amount),
  submitted_at: p.submitted_at,
  created_at: p.created_at,
  updated_at: p.updated_at,
});

const toInvoiceSummary = (i: InvoiceSummaryRow) => ({
  id: i.id,
  reference: i.reference,
  status: i.status,
  currency: i.currency,
  total: formatMoney(i.total),
  amount_paid: formatMoney(i.amount_paid),
  issued_at: i.issued_at,
  due_at: i.due_at,
  created_at: i.created_at,
  project: i.projects,
});

const clientAudit = (row: ClientRow) => ({
  full_name: row.full_name,
  phone: row.phone,
  language: row.language,
  marketing_opt_in: row.marketing_opt_in,
  organisation_id:
    row.organisation_members_organisation_members_user_idTousers[0]?.organisations.id ?? null,
  org_role: row.organisation_members_organisation_members_user_idTousers[0]?.org_role ?? null,
});

const accountExists = () =>
  new AppError(
    409,
    'ACCOUNT_EXISTS',
    'An account with this email address or phone number already exists',
  );

async function organisationOrThrow(organisationId: string) {
  const org = await repo.findOrganisation(organisationId);
  if (!org) {
    throw new AppError(422, 'ORGANISATION_NOT_FOUND', 'The organisation does not exist', {
      organisation_id: organisationId,
    });
  }
  return org;
}

async function spendOf(clientIds: string[]): Promise<Map<string, Spend>> {
  const rows = await repo.confirmedPayments(clientIds);
  const map = new Map<string, Spend>();
  for (const r of rows) {
    map.set(r.clientId, [
      ...(map.get(r.clientId) ?? []),
      { currency: r.currency, amount: money(r.amount) },
    ]);
  }
  return map;
}

export const adminClientsService = {
  /** Three queries whatever the page size: clients (with counts), total, grouped payments. */
  async list(user: AuthUser, scope: Scope, query: ListClientsQuery, url: string) {
    const contains = query.q ? { contains: query.q, mode: 'insensitive' as const } : undefined;
    const activeProject = {
      projects_projects_client_user_idTousers: {
        some: { deleted_at: null, status: { notIn: INACTIVE_PROJECT_STATUSES } },
      },
    };
    const where: Prisma.usersWhereInput = {
      AND: [
        clientsWhere(user, scope),
        ...(query.status ? [{ status: query.status }] : []),
        ...(query.organisation_id
          ? [
              {
                organisation_members_organisation_members_user_idTousers: {
                  some: {
                    organisation_id: query.organisation_id,
                    status: { in: ['active', 'invited'] },
                  },
                },
              },
            ]
          : []),
        ...(query.has_active_projects === 'true' ? [activeProject] : []),
        ...(query.has_active_projects === 'false' ? [{ NOT: activeProject }] : []),
        ...(contains
          ? [
              {
                OR: [
                  { full_name: contains },
                  { email: contains },
                  { phone: contains },
                  {
                    organisation_members_organisation_members_user_idTousers: {
                      some: {
                        status: { in: ['active', 'invited'] },
                        organisations: { name: contains },
                      },
                    },
                  },
                ],
              },
            ]
          : []),
      ],
    };
    const orderBy = orderByArgs(query.sort) as Prisma.usersOrderByWithRelationInput[];
    const { rows, count } = await repo.list({ where, orderBy, ...pageArgs(query) });
    const spend = await spendOf(rows.map((r) => r.id));
    return buildPage(
      rows.map((r) => toClient(r, spend.get(r.id) ?? [])),
      count,
      query,
      url,
    );
  },

  async load(user: AuthUser, scope: Scope, userId: string): Promise<ClientRow> {
    const row = await repo.find(userId, clientsWhere(user, scope));
    if (!row) throw new NotFoundError('Client not found');
    return row;
  },

  async get(user: AuthUser, scope: Scope, userId: string) {
    const row = await this.load(user, scope, userId);
    const projectsWhere: Prisma.projectsWhereInput = {
      AND: [{ client_user_id: row.id, deleted_at: null }, staffProjectWhere(user, scope)],
    };
    const [spend, byStatus, recent, openTickets, notesCount] = await Promise.all([
      spendOf([row.id]),
      repo.projectStatusCounts(projectsWhere),
      repo.projects({ where: projectsWhere, orderBy: [{ created_at: 'desc' }], skip: 0, take: 10 }),
      repo.openTicketCount(row.id),
      repo.notesCount(row.id),
    ]);
    return {
      ...toClient(row, spend.get(row.id) ?? []),
      projects_by_status: byStatus,
      recent_projects: recent.rows.map(toProjectSummary),
      open_support_tickets: openTickets,
      notes_count: notesCount,
    };
  },

  /**
   * Creates a client for someone who ordered by phone or in person: status "invited", the
   * client role, optionally an organisation membership (member), and an invitation (7 days).
   * They set a password with POST /auth/invitations/accept.
   */
  async create(actor: AuthUser, body: CreateClientBody, context: AuditContext) {
    if (body.organisation_id) await organisationOrThrow(body.organisation_id);
    if (await repo.findByEmailOrPhone(body.email, body.phone)) throw accountExists();
    let created: { id: string; token: string; expiresAt: Date };
    try {
      created = await repo.transaction(async (tx) => {
        const client = await repo.createUser(tx, {
          full_name: body.full_name,
          email: body.email ?? null,
          phone: body.phone ?? null,
          user_type: 'client',
          status: 'invited',
          language: body.language,
        });
        await repo.addRole(tx, client.id, await repo.clientRoleId(tx), actor.id);
        if (body.organisation_id) {
          await repo.joinOrganisation(tx, {
            userId: client.id,
            organisationId: body.organisation_id,
            orgRole: 'member',
            status: 'invited',
            invitedBy: actor.id,
          });
        }
        const invite = await invitationService.createToken(tx, client.id);
        await auditService.log({
          action: 'client.create',
          entityType: 'user',
          entityId: client.id,
          before: null,
          after: {
            user_type: 'client',
            status: 'invited',
            organisation_id: body.organisation_id ?? null,
          },
          context,
          tx,
        });
        return { id: client.id, ...invite };
      });
    } catch (err) {
      if (isUniqueViolation(err)) throw accountExists();
      throw err;
    }
    // The new client has no projects yet, so a scope "own" officer could not load it.
    const row = (await repo.find(created.id, {}))!;
    await invitationService.send(row, created.token, actor.id);
    return {
      ...toClient(row, []),
      invitation: invitationService.summary(row, created.expiresAt),
    };
  },

  /** Name, phone, language, marketing consent and organisation membership. */
  async update(
    user: AuthUser,
    scope: Scope,
    userId: string,
    body: PatchClientBody,
    context: AuditContext,
  ) {
    const row = await this.load(user, scope, userId);
    if (body.phone === null && !row.email) {
      throw new ValidationError('The account needs an email address or a phone number', {
        issues: [{ path: 'phone', code: 'invalid_value', message: 'Phone is required here' }],
      });
    }
    if (body.phone && (await repo.findByEmailOrPhone(undefined, body.phone, row.id))) {
      throw accountExists();
    }
    const current = row.organisation_members_organisation_members_user_idTousers[0];
    if (body.organisation_id) await organisationOrThrow(body.organisation_id);
    if (body.org_role && body.organisation_id === undefined && !current) {
      throw new ValidationError('The client is not in an organisation', {
        issues: [{ path: 'org_role', code: 'invalid_value', message: 'Give organisation_id too' }],
      });
    }

    try {
      await repo.transaction(async (tx) => {
        await repo.updateUser(tx, row.id, {
          ...(body.full_name !== undefined && { full_name: body.full_name }),
          ...(body.phone !== undefined && {
            phone: body.phone,
            ...(body.phone !== row.phone && { phone_verified_at: null }),
          }),
          ...(body.language !== undefined && { language: body.language }),
          ...(body.marketing_opt_in !== undefined && { marketing_opt_in: body.marketing_opt_in }),
        });
        if (body.organisation_id === null) {
          await repo.leaveOrganisations(tx, row.id);
        } else if (body.organisation_id && body.organisation_id !== current?.organisations.id) {
          await repo.leaveOrganisations(tx, row.id, body.organisation_id);
          await repo.joinOrganisation(tx, {
            userId: row.id,
            organisationId: body.organisation_id,
            orgRole: body.org_role ?? 'member',
            status: row.status === 'invited' ? 'invited' : 'active',
            invitedBy: user.id,
          });
        } else if (body.org_role && current) {
          await repo.setOrgRole(tx, row.id, current.organisations.id, body.org_role);
        }
        const after = await repo.find(row.id, {}, tx);
        await auditService.log({
          action: 'client.update',
          entityType: 'user',
          entityId: row.id,
          before: clientAudit(row),
          after: clientAudit(after!),
          context,
          tx,
        });
      });
    } catch (err) {
      if (isUniqueViolation(err)) throw accountExists();
      throw err;
    }
    return this.get(user, scope, row.id);
  },

  async projects(
    user: AuthUser,
    scope: Scope,
    userId: string,
    query: ClientProjectsQuery,
    url: string,
  ) {
    const row = await this.load(user, scope, userId);
    const where: Prisma.projectsWhereInput = {
      AND: [
        { client_user_id: row.id, deleted_at: null },
        staffProjectWhere(user, scope),
        ...(query.status ? [{ status: { in: query.status } }] : []),
        ...(query.q
          ? [
              {
                OR: [
                  { reference: { contains: query.q, mode: 'insensitive' as const } },
                  { title: { contains: query.q, mode: 'insensitive' as const } },
                ],
              },
            ]
          : []),
      ],
    };
    const orderBy = orderByArgs(query.sort) as Prisma.projectsOrderByWithRelationInput[];
    const { rows, count } = await repo.projects({ where, orderBy, ...pageArgs(query) });
    return buildPage(rows.map(toProjectSummary), count, query, url);
  },

  /** finance:view; invoices follow their project's scope. */
  async invoices(
    user: AuthUser,
    scope: Scope,
    userId: string,
    query: ClientInvoicesQuery,
    url: string,
  ) {
    const row = await this.load(user, scope, userId);
    const where: Prisma.invoicesWhereInput = {
      AND: [
        { client_user_id: row.id },
        { projects: staffProjectWhere(user, scope) },
        ...(query.status ? [{ status: { in: query.status } }] : []),
        ...(query.currency ? [{ currency: query.currency }] : []),
        ...(query.q ? [{ reference: { contains: query.q, mode: 'insensitive' as const } }] : []),
      ],
    };
    const orderBy = orderByArgs(query.sort) as Prisma.invoicesOrderByWithRelationInput[];
    const { rows, count } = await repo.invoices({ where, orderBy, ...pageArgs(query) });
    return buildPage(rows.map(toInvoiceSummary), count, query, url);
  },
};
