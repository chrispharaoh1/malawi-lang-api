import type { Prisma } from '@prisma/client';
import { AppError, NotFoundError } from '../../../common/errors.js';
import { Decimal, roundMoney } from '../../../common/money.js';
import { buildPage, orderByArgs, pageArgs } from '../../../common/pagination.js';
import type { AuthUser } from '../../../common/types.js';
import type { Scope } from '../../../config/permissions.js';
import { logger } from '../../../lib/logger.js';
import {
  assignedProjectWhere,
  projectAccessUserId,
  staffRequestWhere,
  VIEW_ALL_PROJECTS,
} from '../../../services/admin-scope.js';
import { projectOfficersRepository } from '../project-officers/project-officers.repository.js';
import { settingsService } from '../../../services/settings.service.js';
import { auditService, type AuditContext } from '../../../services/audit.service.js';
import { notificationService } from '../../../services/notification.service.js';
import { effectiveScope, getUserPermissions } from '../../../services/permission.service.js';
import {
  canTransition,
  changeProjectAndRequests,
  changeStatus,
} from '../../../services/status-machine.js';
import {
  addConversationParticipant,
  ensureProjectConversation,
} from '../../messaging/messaging.service.js';
import { serviceRequestsRepository } from '../../service-requests/service-requests.repository.js';
import { toAdminRequest, toAdminRequestDetail, toHistoryEntry } from './requests.mapper.js';
import {
  adminRequestsRepository as repo,
  ENTITY,
  type AdminRequestRow,
} from './requests.repository.js';
import type {
  AssignBody,
  BulkBody,
  ChangeStatusBody,
  ListAdminRequestsQuery,
  PatchAdminRequestBody,
} from './requests.schema.js';

/*
 * Admin > Requests (API_Endpoints.md, Phase 1). Staff only (requireStaff on /admin); the
 * permission scope is applied inside every query (services/admin-scope.ts).
 * TODO(phase-2): GET /admin/requests/export (CSV of the filtered list).
 * POST /admin/requests/{id}/generate-tasks and the task endpoints: modules/admin/tasks.
 */

/** The price can be overridden only before the client has accepted a quote. */
const PRICE_EDITABLE = new Set(['submitted', 'under_review', 'quote_sent']);
/** Requests that count as finished (never overdue). */
export const FINISHED_REQUEST_STATUSES = ['delivered', 'completed', 'cancelled'] as const;

/* ------------------------------------------------------------------------- */
/* Filters (shared with the admin project list)                               */
/* ------------------------------------------------------------------------- */

const DAY_MS = 86_400_000;
/** 00:00 in Malawi (UTC+2, no daylight saving) on an ISO date. */
export const malawiDayStart = (isoDate: string) => new Date(`${isoDate}T00:00:00+02:00`);

/** A [from, to] range of whole Malawi days, both inclusive. */
export function dayRange(from?: string, to?: string): Prisma.DateTimeFilter | undefined {
  if (!from && !to) return undefined;
  return {
    ...(from && { gte: malawiDayStart(from) }),
    ...(to && { lt: new Date(malawiDayStart(to).getTime() + DAY_MS) }),
  };
}

type OrderFilters = Pick<
  ListAdminRequestsQuery,
  | 'service'
  | 'assignee'
  | 'priority'
  | 'client'
  | 'due_from'
  | 'due_to'
  | 'created_from'
  | 'created_to'
  | 'q'
>;

/** Request conditions for the filters both lists share. */
export function requestFilterConditions(query: OrderFilters): Prisma.service_requestsWhereInput[] {
  const due = dayRange(query.due_from, query.due_to);
  const created = dayRange(query.created_from, query.created_to);
  const q = query.q;
  const contains = q ? { contains: q, mode: 'insensitive' as const } : undefined;
  return [
    ...(query.service ? [{ services: { code: query.service } }] : []),
    ...(query.assignee
      ? [{ assigned_officer_id: query.assignee === 'none' ? null : query.assignee }]
      : []),
    ...(query.priority ? [{ priority: query.priority }] : []),
    ...(query.client ? [{ projects: { client_user_id: query.client } }] : []),
    ...(due ? [{ due_at: due }] : []),
    ...(created ? [{ created_at: created }] : []),
    ...(contains
      ? [
          {
            OR: [
              { reference: contains },
              { projects: { reference: contains } },
              { projects: { title: contains } },
              {
                projects: {
                  users_projects_client_user_idTousers: {
                    OR: [{ full_name: contains }, { email: contains }],
                  },
                },
              },
              { files: { original_name: contains } },
            ],
          },
        ]
      : []),
  ];
}

/* ------------------------------------------------------------------------- */
/* Helpers                                                                   */
/* ------------------------------------------------------------------------- */

async function loadRequest(user: AuthUser, scope: Scope, requestId: string) {
  const row = await repo.findInScope(requestId, staffRequestWhere(user, scope));
  if (!row) throw new NotFoundError('Service request not found');
  return row;
}

/** Scope of another permission the caller must also hold (bulk actions); 403 otherwise. */
function scopeOf(user: AuthUser, permission: 'requests:assign' | 'requests:edit'): Scope {
  const scope = effectiveScope(user, permission);
  if (!scope) {
    throw new AppError(
      403,
      'PERMISSION_DENIED',
      `You need the "${permission}" permission to do this`,
      { permission },
    );
  }
  return scope;
}

/**
 * Moves one request inside `tx` (actor staff). The project follows when this request is the
 * last one to reach `to`: the project is in the request's old status and every other request
 * that is not cancelled is already in `to`; then changeProjectAndRequests moves both.
 * Cancelling the last open request cancels the project (cancelled_at and cancel_reason).
 */
async function moveRequest(
  tx: Prisma.TransactionClient,
  request: { id: string; project_id: string; status: string },
  to: string,
  reason: string,
  actorId: string,
): Promise<void> {
  const from = request.status;
  const project = await repo.projectStatus(tx, request.project_id);
  const others = (await repo.requestStatusesExcept(tx, project.id, request.id)).filter(
    (s) => s !== 'cancelled',
  );
  const cancelData =
    to === 'cancelled' ? { cancelled_at: new Date(), cancel_reason: reason } : undefined;
  const options = { actorId, actor: 'staff' as const, reason };

  if (
    project.status === from &&
    others.every((s) => s === to) &&
    canTransition('project', from, to, 'staff')
  ) {
    await changeProjectAndRequests(tx, project.id, from, to, { ...options, data: cancelData });
  } else {
    await changeStatus(tx, 'service_request', request.id, to, { ...options, expectedFrom: from });
    if (
      to === 'cancelled' &&
      others.length === 0 &&
      canTransition('project', project.status, 'cancelled', 'staff')
    ) {
      await changeStatus(tx, 'project', project.id, 'cancelled', {
        ...options,
        expectedFrom: project.status,
        data: cancelData,
      });
    }
  }
  if (to === 'cancelled') await serviceRequestsRepository.refreshProjectTotal(project.id, tx);
}

/** A request on hold may only resume to the status it had before (or be cancelled). */
async function assertResumeTarget(row: AdminRequestRow, to: string): Promise<void> {
  if (row.status !== 'on_hold' || to === 'cancelled' || to === 'on_hold') return;
  const previous = await repo.statusBeforeHold(row.id);
  if (previous && previous !== to) {
    throw new AppError(
      409,
      'INVALID_STATUS_TRANSITION',
      `This request was "${previous}" before it was put on hold; it can only resume to "${previous}"`,
      { entity: 'service_request', from: 'on_hold', to, resume_to: previous },
    );
  }
}

const auditFields = (row: AdminRequestRow) => ({
  status: row.status,
  priority: row.priority,
  difficulty: row.difficulty,
  due_at: row.due_at,
  quantity: row.quantity.toString(),
  unit_price: row.unit_price.toString(),
  line_total: row.line_total.toString(),
  estimated_by_system: row.estimated_by_system,
  assigned_officer_id: row.assigned_officer_id,
});

/* ------------------------------------------------------------------------- */
/* Service                                                                   */
/* ------------------------------------------------------------------------- */

export const adminRequestsService = {
  async list(user: AuthUser, scope: Scope, query: ListAdminRequestsQuery, url: string) {
    const tagged = query.tag ? await repo.entityIdsWithTag(query.tag, ENTITY.request) : null;
    const where: Prisma.service_requestsWhereInput = {
      AND: [
        staffRequestWhere(user, scope),
        ...(query.status ? [{ status: { in: query.status } }] : []),
        ...(query.project ? [{ project_id: query.project }] : []),
        ...(tagged ? [{ id: { in: tagged } }] : []),
        ...requestFilterConditions(query),
      ],
    };
    const priority = query.sort.find((s) => s.field === 'priority');
    const rest = query.sort.filter((s) => s.field !== 'priority');
    const orderBy = orderByArgs<Prisma.service_requestsOrderByWithRelationInput>(rest);
    const { rows, count } = priority
      ? await repo.listByPriority({
          where,
          direction: priority.direction,
          orderBy,
          ...pageArgs(query),
        })
      : await repo.list({ where, orderBy, ...pageArgs(query) });
    const tags = await repo.tagsFor(
      ENTITY.request,
      rows.map((r) => r.id),
    );
    return buildPage(
      rows.map((r) => toAdminRequest(r, tags.get(r.id))),
      count,
      query,
      url,
    );
  },

  async get(user: AuthUser, scope: Scope, requestId: string) {
    const row = await repo.findDetail(requestId, staffRequestWhere(user, scope));
    if (!row) throw new NotFoundError('Service request not found');
    const [quotes, invoices, history, tags, notesCount, transcripts, tracks, requirePayment] =
      await Promise.all([
        repo.projectQuotes(row.project_id),
        repo.projectInvoices(row.project_id),
        repo.statusHistory(ENTITY.request, row.id),
        repo.tagsFor(ENTITY.request, [row.id]),
        repo.notesCount(ENTITY.request, row.id),
        repo.transcripts(row.id),
        repo.subtitleTracks(row.id),
        settingsService.deliveryRequiresPayment(),
      ]);
    return toAdminRequestDetail(row, {
      requirePayment,
      quotes,
      invoices,
      history,
      tags: tags.get(row.id) ?? [],
      notesCount,
      transcripts,
      tracks,
    });
  },

  /**
   * Priority, difficulty, due date and a price override. A price change (unit_price and/or
   * quantity) recalculates line_total, marks the price as set by staff and updates the
   * project total; only while the request is submitted, under_review or quote_sent.
   */
  async update(
    user: AuthUser,
    scope: Scope,
    requestId: string,
    body: PatchAdminRequestBody,
    context: AuditContext,
  ) {
    const row = await loadRequest(user, scope, requestId);
    const priceChange = body.unit_price !== undefined || body.quantity !== undefined;
    if (priceChange && !PRICE_EDITABLE.has(row.status)) {
      throw new AppError(
        409,
        'PRICE_NOT_EDITABLE',
        `The price cannot change while the request is "${row.status}"`,
        { status: row.status, editable_in: [...PRICE_EDITABLE] },
      );
    }
    const data: Prisma.service_requestsUncheckedUpdateInput = {
      ...(body.priority && { priority: body.priority }),
      ...(body.difficulty && { difficulty: body.difficulty }),
      ...(body.due_at !== undefined && { due_at: body.due_at }),
    };
    if (priceChange) {
      const unitPrice = new Decimal(body.unit_price ?? row.unit_price);
      const quantity = new Decimal(body.quantity ?? row.quantity);
      Object.assign(data, {
        unit_price: unitPrice,
        quantity,
        line_total: roundMoney(unitPrice.times(quantity)),
        estimated_by_system: false,
      });
    }
    const updated = await repo.transaction(async (tx) => {
      const after = await repo.update(tx, row.id, data);
      if (priceChange) await serviceRequestsRepository.refreshProjectTotal(row.project_id, tx);
      await auditService.log({
        action: 'service_request.update',
        entityType: ENTITY.request,
        entityId: row.id,
        before: auditFields(row),
        after: auditFields(after),
        context,
        tx,
      });
      return after;
    });
    return toAdminRequest(updated);
  },

  /** Any allowed staff transition, with a reason (status history and audit log). */
  async changeStatus(
    user: AuthUser,
    scope: Scope,
    requestId: string,
    body: ChangeStatusBody,
    context: AuditContext,
  ) {
    const row = await loadRequest(user, scope, requestId);
    await assertResumeTarget(row, body.to);
    if (!canTransition('service_request', row.status, body.to, 'staff')) {
      throw new AppError(
        409,
        'INVALID_STATUS_TRANSITION',
        `Cannot change status from "${row.status}" to "${body.to}"`,
        { entity: 'service_request', from: row.status, to: body.to },
      );
    }
    await repo.transaction(async (tx) => {
      await moveRequest(tx, row, body.to, body.reason, user.id);
      await auditService.log({
        action: 'service_request.status_change',
        entityType: ENTITY.request,
        entityId: row.id,
        before: { status: row.status },
        after: { status: body.to, reason: body.reason },
        context,
        tx,
      });
    });
    return toAdminRequest(await loadRequest(user, scope, requestId));
  },

  hold(user: AuthUser, scope: Scope, requestId: string, reason: string, context: AuditContext) {
    return this.changeStatus(user, scope, requestId, { to: 'on_hold', reason }, context);
  },

  cancel(user: AuthUser, scope: Scope, requestId: string, reason: string, context: AuditContext) {
    return this.changeStatus(user, scope, requestId, { to: 'cancelled', reason }, context);
  },

  /**
   * Makes an active staff member who holds requests:view the responsible officer. The
   * project gets the officer too when it has none, and the officer joins the project
   * conversation (created if missing). The officer is notified (request_assigned).
   * Prompt B8: when the caller sees every project (projects:view_all), the officer also
   * becomes one of the project's officers (project_officers), so they can open it. A caller
   * without projects:view_all may only name someone who already reaches the project
   * (422 OFFICER_NOT_ELIGIBLE, details.reason no_project_access): only admins grant access.
   */
  async assign(
    user: AuthUser,
    scope: Scope,
    requestId: string,
    body: AssignBody,
    context: AuditContext,
  ) {
    const row = await loadRequest(user, scope, requestId);
    const officer = await repo.findUser(body.officer_id);
    const officerPermissions =
      officer && officer.user_type === 'staff' && officer.status === 'active' && !officer.deleted_at
        ? await getUserPermissions(officer.id)
        : null;
    if (!officerPermissions || !('requests:view' in officerPermissions)) {
      throw new AppError(
        422,
        'OFFICER_NOT_ELIGIBLE',
        'Choose an active staff member who can view requests',
        { officer_id: body.officer_id },
      );
    }
    const target = officer!;
    const officerSeesAll = VIEW_ALL_PROJECTS in officerPermissions;
    const callerSeesAll = projectAccessUserId(user) === null;
    if (
      !callerSeesAll &&
      !officerSeesAll &&
      !(await repo.projectReachedBy(row.project_id, assignedProjectWhere(target.id)))
    ) {
      throw new AppError(
        422,
        'OFFICER_NOT_ELIGIBLE',
        'This staff member is not assigned to the project; ask an administrator to add them',
        { officer_id: body.officer_id, reason: 'no_project_access' },
      );
    }
    const updated = await repo.transaction(async (tx) => {
      const after = await repo.update(tx, row.id, { assigned_officer_id: target.id });
      if (callerSeesAll && !officerSeesAll) {
        await projectOfficersRepository.add(tx, row.project_id, target.id, user.id);
      }
      await repo.setProjectOfficerIfEmpty(tx, row.project_id, target.id);
      const conversation = await ensureProjectConversation(
        tx,
        await repo.projectStatus(tx, row.project_id),
      );
      await addConversationParticipant(tx, conversation.id, target.id);
      await auditService.log({
        action: 'service_request.assign',
        entityType: ENTITY.request,
        entityId: row.id,
        before: { assigned_officer_id: row.assigned_officer_id },
        after: { assigned_officer_id: target.id },
        context,
        tx,
      });
      return after;
    });
    if (row.assigned_officer_id !== target.id) {
      notificationService.notifyRequestAssigned({
        requestId: row.id,
        officerId: target.id,
        assignedById: user.id,
      });
    }
    return toAdminRequest(updated);
  },

  async history(user: AuthUser, scope: Scope, requestId: string) {
    const row = await loadRequest(user, scope, requestId);
    const history = await repo.statusHistory(ENTITY.request, row.id);
    return { results: history.map(toHistoryEntry) };
  },

  /**
   * One action on up to 100 requests. Each request is changed in its own transaction, so a
   * failure never undoes the others; the answer lists the result of each.
   * assign also needs requests:assign, priority also requests:edit.
   */
  async bulk(user: AuthUser, scope: Scope, body: BulkBody, context: AuditContext) {
    const actionScope =
      body.action === 'assign'
        ? scopeOf(user, 'requests:assign')
        : body.action === 'priority'
          ? scopeOf(user, 'requests:edit')
          : scope;
    const results: { id: string; ok: boolean; error_code: string | null }[] = [];
    for (const id of body.ids) {
      try {
        if (body.action === 'assign') {
          await this.assign(user, actionScope, id, { officer_id: body.value }, context);
        } else if (body.action === 'status') {
          await this.changeStatus(
            user,
            actionScope,
            id,
            { to: body.value as ChangeStatusBody['to'], reason: body.reason! },
            context,
          );
        } else {
          await this.update(
            user,
            actionScope,
            id,
            { priority: body.value as PatchAdminRequestBody['priority'] },
            context,
          );
        }
        results.push({ id, ok: true, error_code: null });
      } catch (err) {
        if (!(err instanceof AppError)) {
          logger.error(
            { event: 'admin.requests.bulk_failed', request_id: id, error: (err as Error).message },
            'Bulk action failed for one request',
          );
        }
        results.push({
          id,
          ok: false,
          error_code: err instanceof AppError ? err.code : 'INTERNAL_ERROR',
        });
      }
    }
    return {
      action: body.action,
      succeeded: results.filter((r) => r.ok).length,
      failed: results.filter((r) => !r.ok).length,
      results,
    };
  },
};
