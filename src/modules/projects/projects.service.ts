import type { Prisma } from '@prisma/client';
import { AppError, NotFoundError } from '../../common/errors.js';
import { formatMoney, sum, type Currency } from '../../common/money.js';
import { buildPage, orderByArgs, pageArgs } from '../../common/pagination.js';
import type { AuthUser } from '../../common/types.js';
import type { Scope } from '../../config/permissions.js';
import { env } from '../../config/env.js';
import type { Language } from '../../middleware/language.js';
import { billingManagerCheck } from '../../services/billing-access.service.js';
import { hasPermission } from '../../services/permission.service.js';
import { applyProjectDeadline } from '../../services/request-due.js';
import { settingsService } from '../../services/settings.service.js';
import { localizeService } from '../public/service-text.js';
import { projectAllowedActions, type ProjectAction } from './allowed-actions.js';
import { auditService, type AuditContext } from '../../services/audit.service.js';
import { notificationService } from '../../services/notification.service.js';
import { scopeWhere } from '../../services/permission.service.js';
import { canTransition, changeStatus } from '../../services/status-machine.js';
import { priceRequest } from '../service-requests/request-pricing.js';
import { toRequestResponse } from '../service-requests/service-requests.mapper.js';
import {
  serviceRequestsRepository,
  type RequestRow,
} from '../service-requests/service-requests.repository.js';
import { projectsRepository, type ProjectListRow, type ProjectRow } from './projects.repository.js';
import {
  FIELDS_EDITABLE_AFTER_SUBMIT,
  type CancelProjectBody,
  type CreateProjectBody,
  type ListProjectsQuery,
  type PatchProjectBody,
  type SubmitProjectBody,
} from './projects.schema.js';
import { entityLabel, projectProgress, statusLabel, statusProgress } from './status-display.js';

/** Statuses where a project can no longer be changed by the client. */
const CLOSED_STATUSES = new Set(['completed', 'cancelled', 'refunded']);

/* ------------------------------------------------------------------------- */
/* Access (also used by service requests and the dashboard)                  */
/* ------------------------------------------------------------------------- */

/**
 * Projects the client may see: their own, plus their organisation's when the permission
 * scope is org. Applied inside every query.
 */
export function projectVisibility(user: AuthUser, scope: Scope): Prisma.projectsWhereInput {
  return {
    OR: [
      { client_user_id: user.id },
      scopeWhere(user, scope, { ownerField: 'client_user_id', orgField: 'organisation_id' }),
    ],
  };
}

/** A project the user can see (not deleted); 404 otherwise. */
export async function loadVisibleProject(
  user: AuthUser,
  scope: Scope,
  projectId: string,
): Promise<ProjectRow> {
  const project = await projectsRepository.findVisible(projectId, projectVisibility(user, scope));
  if (!project) throw new NotFoundError('Project not found');
  return project;
}

/** Org members can see a project but only the client who created it may change it. */
export function assertProjectOwner(user: AuthUser, project: { client_user_id: string }): void {
  if (project.client_user_id !== user.id) {
    throw new AppError(
      403,
      'PROJECT_OWNER_ONLY',
      'Only the person who created this project can change it',
    );
  }
}

export function assertDraft(project: { status: string }): void {
  if (project.status !== 'draft') {
    throw new AppError(
      409,
      'PROJECT_NOT_DRAFT',
      'This can only be done while the project is a draft',
      {
        project_status: project.status,
      },
    );
  }
}

/** Adds the request to pricing errors, so the client knows which line could not be priced. */
async function priceOrExplain<T>(row: RequestRow, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof AppError && err.statusCode === 422) {
      throw new AppError(422, err.code, err.message, {
        ...(err.details && typeof err.details === 'object' ? err.details : {}),
        service_request_id: row.id,
        service_request_reference: row.reference,
      });
    }
    throw err;
  }
}

/** Re-prices every request that is not cancelled in `currency`; returns the new total. */
async function repriceRequests(
  tx: Prisma.TransactionClient,
  rows: readonly RequestRow[],
  currency: Currency,
) {
  const totals = [];
  for (const row of rows) {
    if (row.status === 'cancelled') continue;
    const price = await priceOrExplain(row, () =>
      priceRequest({
        serviceCode: row.services.code,
        sourceLanguage: row.languages_service_requests_source_language_idTolanguages?.code ?? '',
        targetLanguage: row.languages_service_requests_target_language_idTolanguages?.code ?? null,
        quantity: row.quantity,
        turnaround: row.turnaround_options?.code ?? null,
        difficulty: row.difficulty,
        options: (row.options ?? {}) as Record<string, unknown>,
        currency,
      }),
    );
    await serviceRequestsRepository.update(
      row.id,
      {
        unit_price: price.unitPrice,
        line_total: price.lineTotal,
        currency,
        estimated_by_system: true,
        updated_at: new Date(),
      },
      tx,
    );
    totals.push(price.lineTotal);
  }
  return sum(totals);
}

/* ------------------------------------------------------------------------- */
/* Responses                                                                 */
/* ------------------------------------------------------------------------- */

/** Distinct services of the project's requests that are not cancelled, in order. */
function servicesOf(
  requests: readonly { status: string; services: { code: string; name: string } }[],
  language: Language,
) {
  const seen = new Map<string, { code: string; name: string }>();
  for (const r of requests) {
    if (r.status === 'cancelled' || seen.has(r.services.code)) continue;
    const text = localizeService({ ...r.services, description: null }, language);
    seen.set(r.services.code, { code: text.code, name: text.name });
  }
  return [...seen.values()];
}

/**
 * allowed_actions for a set of projects (list page or one detail): one query each for open
 * quotes and invoices, one role lookup per organisation.
 */
async function allowedActionsFor(
  user: AuthUser,
  projects: readonly {
    id: string;
    status: string;
    client_user_id: string;
    organisation_id: string | null;
    requestStatuses: readonly string[];
  }[],
): Promise<Map<string, ProjectAction[]>> {
  const [facts, canManageBilling, verified] = await Promise.all([
    projectsRepository.actionFacts(projects.map((p) => p.id)),
    billingManagerCheck(
      user,
      projects.map((p) => p.organisation_id),
    ),
    projectsRepository.findEmailVerifiedAt(user.id),
  ]);
  const canChange = hasPermission(user, 'requests:create');
  return new Map(
    projects.map((p) => [
      p.id,
      projectAllowedActions(p.status, {
        isOwner: p.client_user_id === user.id,
        canChange,
        canManageBilling: canManageBilling(p),
        emailVerified: Boolean(verified?.email_verified_at),
        hasSentQuote: facts.sentQuotes.has(p.id),
        hasPayableInvoice: facts.payableInvoices.has(p.id),
        requestStatuses: p.requestStatuses,
      }),
    ]),
  );
}

function toProjectResponse(
  user: AuthUser,
  project: ProjectRow,
  language: Language,
  progress: number | null,
) {
  return {
    id: project.id,
    reference: project.reference,
    title: project.title,
    description: project.description,
    purpose: project.purpose,
    status: project.status,
    status_label: statusLabel(project.status, language),
    progress,
    deadline_at: project.deadline_at?.toISOString() ?? null,
    is_confidential: project.is_confidential,
    contact_preference: project.contact_preference,
    source: project.source,
    currency: project.currency,
    total_amount: formatMoney(project.total_amount),
    organisation_id: project.organisation_id,
    is_owner: project.client_user_id === user.id,
    submitted_at: project.submitted_at?.toISOString() ?? null,
    completed_at: project.completed_at?.toISOString() ?? null,
    cancelled_at: project.cancelled_at?.toISOString() ?? null,
    cancel_reason: project.cancel_reason,
    created_at: project.created_at.toISOString(),
    updated_at: project.updated_at.toISOString(),
  };
}

/** Progress for list rows (projects with their request statuses), with on-hold lookups. */
export async function progressForProjects(
  rows: readonly ProjectListRow[],
): Promise<Map<string, number | null>> {
  const onHoldIds = [
    ...rows.filter((p) => p.status === 'on_hold').map((p) => p.id),
    ...rows.flatMap((p) =>
      p.service_requests.filter((r) => r.status === 'on_hold').map((r) => r.id),
    ),
  ];
  const before = await projectsRepository.statusBeforeHold(onHoldIds);
  return new Map(
    rows.map((p) => [
      p.id,
      projectProgress(
        p.status,
        p.service_requests
          .filter((r) => r.status !== 'cancelled')
          .map((r) => statusProgress(r.status, before.get(r.id))),
        before.get(p.id),
      ),
    ]),
  );
}

const startOfDay = (date: string) => new Date(`${date}T00:00:00+02:00`);
const startOfNextDay = (date: string) => new Date(startOfDay(date).getTime() + 24 * 60 * 60 * 1000);

/* ------------------------------------------------------------------------- */
/* Service                                                                   */
/* ------------------------------------------------------------------------- */

export const projectsService = {
  async list(
    user: AuthUser,
    scope: Scope,
    query: ListProjectsQuery,
    language: Language,
    url: string,
  ) {
    const filters: Prisma.projectsWhereInput[] = [projectVisibility(user, scope)];
    if (query.status) filters.push({ status: query.status });
    if (query.service) {
      filters.push({
        service_requests: {
          some: { status: { not: 'cancelled' }, services: { code: query.service } },
        },
      });
    }
    if (query.q) {
      filters.push({
        OR: [
          { title: { contains: query.q, mode: 'insensitive' } },
          { reference: { contains: query.q, mode: 'insensitive' } },
        ],
      });
    }
    // from / to are business-calendar dates (Malawi, UTC+2) on created_at.
    if (query.from) filters.push({ created_at: { gte: startOfDay(query.from) } });
    if (query.to) filters.push({ created_at: { lt: startOfNextDay(query.to) } });

    const { rows, count } = await projectsRepository.list({
      where: { AND: filters },
      orderBy: orderByArgs(query.sort),
      ...pageArgs(query),
    });
    const ids = rows.map((p) => p.id);
    const [progress, unread, actions] = await Promise.all([
      progressForProjects(rows),
      projectsRepository.unreadMessageCounts(ids, user.id),
      allowedActionsFor(
        user,
        rows.map((p) => ({ ...p, requestStatuses: p.service_requests.map((r) => r.status) })),
      ),
    ]);
    return buildPage(
      rows.map((p) => ({
        ...toProjectResponse(user, p, language, progress.get(p.id) ?? null),
        services: servicesOf(p.service_requests, language),
        unread_message_count: unread.get(p.id) ?? 0,
        allowed_actions: actions.get(p.id) ?? [],
      })),
      count,
      query,
      url,
    );
  },

  /** Creates a draft for the user (and their organisation, if they belong to one). */
  async create(user: AuthUser, body: CreateProjectBody, language: Language) {
    const project = await projectsRepository.create({
      client_user_id: user.id,
      organisation_id: user.organisationId,
      title: body.title,
      description: body.description ?? null,
      purpose: body.purpose ?? null,
      deadline_at: body.deadline_at ?? null,
      is_confidential: body.is_confidential ?? false,
      contact_preference: body.contact_preference ?? 'email',
      currency: body.currency ?? 'MWK',
      source: 'web',
      status: 'draft',
    });
    return toProjectResponse(user, project, language, statusProgress(project.status));
  },

  /** Project with its service requests, progress and status timeline. */
  async get(user: AuthUser, scope: Scope, projectId: string, language: Language) {
    const project = await loadVisibleProject(user, scope, projectId);
    const detail = await projectsRepository.findDetail(project.id);
    const holdIds = [
      ...(detail.status === 'on_hold' ? [detail.id] : []),
      ...detail.service_requests.filter((r) => r.status === 'on_hold').map((r) => r.id),
    ];
    const before = await projectsRepository.statusBeforeHold(holdIds);
    const requests = detail.service_requests.map((r) =>
      toRequestResponse(r, detail.status, language, before.get(r.id)),
    );
    const progress = projectProgress(
      detail.status,
      requests.filter((r) => r.status !== 'cancelled').map((r) => r.progress),
      before.get(detail.id),
    );
    const [actions, unread, timeline] = await Promise.all([
      allowedActionsFor(user, [
        { ...detail, requestStatuses: detail.service_requests.map((r) => r.status) },
      ]),
      projectsRepository.unreadMessageCounts([detail.id], user.id),
      this.timelineEntries(user, detail, language),
    ]);
    return {
      ...toProjectResponse(user, detail, language, progress),
      services: servicesOf(detail.service_requests, language),
      unread_message_count: unread.get(detail.id) ?? 0,
      allowed_actions: actions.get(detail.id) ?? [],
      service_requests: requests,
      timeline,
    };
  },

  /**
   * Draft: every field may change (a new currency re-prices the requests).
   * After submission: only description and contact_preference (409 FIELD_LOCKED otherwise).
   * Completed, cancelled or refunded projects cannot be changed (409 PROJECT_LOCKED).
   */
  async update(
    user: AuthUser,
    scope: Scope,
    projectId: string,
    body: PatchProjectBody,
    language: Language,
  ) {
    const project = await loadVisibleProject(user, scope, projectId);
    assertProjectOwner(user, project);
    if (CLOSED_STATUSES.has(project.status)) {
      throw new AppError(409, 'PROJECT_LOCKED', 'This project can no longer be changed', {
        project_status: project.status,
      });
    }
    if (project.status !== 'draft') {
      const allowed = new Set<string>(FIELDS_EDITABLE_AFTER_SUBMIT);
      const locked = Object.keys(body).filter((key) => !allowed.has(key));
      if (locked.length) {
        throw new AppError(
          409,
          'FIELD_LOCKED',
          'Only the description and contact preference can change after submission',
          { fields: locked, editable_fields: [...FIELDS_EDITABLE_AFTER_SUBMIT] },
        );
      }
    }

    const data: Prisma.projectsUncheckedUpdateInput = { updated_at: new Date() };
    if (body.title !== undefined) data.title = body.title;
    if (body.description !== undefined) data.description = body.description;
    if (body.purpose !== undefined) data.purpose = body.purpose;
    if (body.deadline_at !== undefined) data.deadline_at = body.deadline_at;
    if (body.is_confidential !== undefined) data.is_confidential = body.is_confidential;
    if (body.contact_preference !== undefined) data.contact_preference = body.contact_preference;

    const newCurrency = body.currency && body.currency !== project.currency ? body.currency : null;
    const updated = await projectsRepository.transaction(async (tx) => {
      if (newCurrency) {
        const rows = await serviceRequestsRepository.listForProject(project.id, tx);
        data.currency = newCurrency;
        data.total_amount = await repriceRequests(tx, rows, newCurrency);
      }
      if (body.deadline_at !== undefined) {
        // The requested deadline is every request's due date (services/request-due.ts).
        await applyProjectDeadline(tx, project.id, body.deadline_at);
      }
      return projectsRepository.update(project.id, data, tx);
    });
    return toProjectResponse(user, updated, language, statusProgress(updated.status));
  },

  /** Soft delete; draft projects only. */
  async remove(user: AuthUser, scope: Scope, projectId: string): Promise<void> {
    const project = await loadVisibleProject(user, scope, projectId);
    assertProjectOwner(user, project);
    assertDraft(project);
    if (!(await projectsRepository.softDeleteDraft(project.id))) {
      throw new AppError(409, 'PROJECT_NOT_DRAFT', 'This project is no longer a draft');
    }
  },

  /**
   * Submits a draft for review, in one transaction: checks the email is verified, that there
   * are requests and their files are ready, re-prices every request, records the terms
   * consent, moves the project to "submitted" and writes the audit entry.
   */
  async submit(
    user: AuthUser,
    scope: Scope,
    projectId: string,
    body: SubmitProjectBody,
    context: AuditContext,
    language: Language,
  ) {
    const project = await loadVisibleProject(user, scope, projectId);
    assertProjectOwner(user, project);

    const verified = await projectsRepository.findEmailVerifiedAt(user.id);
    if (!verified?.email_verified_at) {
      throw new AppError(
        403,
        'EMAIL_NOT_VERIFIED',
        'Verify your email address before submitting a project',
      );
    }
    if (!canTransition('project', project.status, 'submitted', 'client')) {
      throw new AppError(
        409,
        'INVALID_STATUS_TRANSITION',
        `Cannot change status from "${project.status}" to "submitted"`,
        { entity: 'project', from: project.status, to: 'submitted' },
      );
    }

    await projectsRepository.transaction(async (tx) => {
      const rows = (await serviceRequestsRepository.listForProject(project.id, tx)).filter(
        (r) => r.status !== 'cancelled',
      );
      if (!rows.length) {
        throw new AppError(
          422,
          'PROJECT_HAS_NO_REQUESTS',
          'Add at least one service before submitting',
        );
      }

      const notReady = rows
        .filter(
          (r) =>
            r.file_id &&
            (!r.files ||
              r.files.deleted_at !== null ||
              r.files.upload_status !== 'complete' ||
              r.files.scan_status === 'infected'),
        )
        .map((r) => ({
          service_request_id: r.id,
          reference: r.reference,
          file_id: r.file_id,
          upload_status: r.files?.upload_status ?? null,
          scan_status: r.files?.scan_status ?? null,
        }));
      if (notReady.length) {
        throw new AppError(
          422,
          'FILES_NOT_READY',
          'Some files have not finished uploading or failed the virus check',
          { service_requests: notReady },
        );
      }
      // Files not yet scanned (pending) or whose scan failed: refused unless the setting
      // files.allow_unscanned_submit allows them (default: allowed outside production).
      const unscanned = rows
        .filter((r) => r.file_id && r.files && r.files.scan_status !== 'clean')
        .map((r) => ({
          service_request_id: r.id,
          reference: r.reference,
          file_id: r.file_id,
          scan_status: r.files?.scan_status ?? null,
        }));
      if (unscanned.length && !(await settingsService.allowUnscannedSubmit(env.NODE_ENV))) {
        throw new AppError(
          422,
          'FILES_PENDING_SCAN',
          'Some files are still being checked for viruses. Please try again in a few minutes.',
          { service_requests: unscanned },
        );
      }

      const total = await repriceRequests(tx, rows, project.currency as Currency);
      await projectsRepository.insertTermsConsent(tx, {
        userId: user.id,
        projectId: project.id,
        version: body.terms_version,
        ipAddress: context.ipAddress,
        userAgent: context.userAgent,
      });
      const submitted = await changeStatus(tx, 'project', project.id, 'submitted', {
        actorId: user.id,
        actor: 'client',
        expectedFrom: project.status,
        data: { submitted_at: new Date(), total_amount: total },
      });
      await auditService.log({
        action: 'project.submit',
        entityType: 'project',
        entityId: project.id,
        before: { status: project.status, total_amount: formatMoney(project.total_amount) },
        after: {
          status: submitted.status,
          total_amount: formatMoney(submitted.total_amount),
          terms_version: body.terms_version,
          service_requests: rows.length,
        },
        context,
        tx,
      });
    });

    notificationService.notifyProjectSubmitted({
      projectId: project.id,
      reference: project.reference,
    });
    return this.get(user, scope, project.id, language);
  },

  /** Cancels a project that has not started (and its open requests). */
  async cancel(
    user: AuthUser,
    scope: Scope,
    projectId: string,
    body: CancelProjectBody,
    context: AuditContext,
    language: Language,
  ) {
    const project = await loadVisibleProject(user, scope, projectId);
    assertProjectOwner(user, project);

    await projectsRepository.transaction(async (tx) => {
      const cancelled = await changeStatus(tx, 'project', project.id, 'cancelled', {
        actorId: user.id,
        actor: 'client',
        expectedFrom: project.status,
        reason: body.reason,
        data: { cancelled_at: new Date(), cancel_reason: body.reason },
      });
      const rows = await serviceRequestsRepository.listForProject(project.id, tx);
      for (const row of rows) {
        if (row.status === 'cancelled' || row.status === 'completed') continue;
        await changeStatus(tx, 'service_request', row.id, 'cancelled', {
          actorId: user.id,
          actor: 'client',
          expectedFrom: row.status,
          reason: body.reason,
        });
      }
      await auditService.log({
        action: 'project.cancel',
        entityType: 'project',
        entityId: project.id,
        before: { status: project.status },
        after: { status: cancelled.status, cancel_reason: body.reason },
        context,
        tx,
      });
    });
    return this.get(user, scope, project.id, language);
  },

  async timeline(user: AuthUser, scope: Scope, projectId: string, language: Language) {
    const project = await loadVisibleProject(user, scope, projectId);
    return { results: await this.timelineEntries(user, project, language) };
  },

  /** Status history of the project and its requests, newest first, with labels. */
  async timelineEntries(
    user: AuthUser,
    project: { id: string; reference: string },
    language: Language,
  ) {
    const requests = await projectsRepository.requestReferences(project.id);
    const references = new Map(requests.map((r) => [r.id, r.reference]));
    const rows = await projectsRepository.timeline(
      project.id,
      requests.map((r) => r.id),
    );
    return rows.map((row) => {
      const toLabel = statusLabel(row.to_status, language);
      return {
        id: row.id.toString(),
        entity_type: row.entity_type,
        entity_id: row.entity_id,
        reference:
          row.entity_type === 'project'
            ? project.reference
            : (references.get(row.entity_id) ?? null),
        label: `${entityLabel(row.entity_type, language)}: ${toLabel}`,
        from_status: row.from_status,
        from_label: statusLabel(row.from_status, language),
        to_status: row.to_status,
        to_label: toLabel,
        reason: row.reason,
        // Who made the change, without naming staff.
        changed_by:
          row.changed_by === null ? 'system' : row.changed_by === user.id ? 'you' : 'team',
        changed_at: row.changed_at.toISOString(),
      };
    });
  },

  /** Price, payment state, deadline and assigned officer. */
  async summary(user: AuthUser, scope: Scope, projectId: string, language: Language) {
    const project = await loadVisibleProject(user, scope, projectId);
    const [invoice, officer, dueAt] = await Promise.all([
      projectsRepository.latestInvoice(project.id),
      project.assigned_officer_id
        ? projectsRepository.findUserName(project.assigned_officer_id)
        : Promise.resolve(null),
      projectsRepository.latestRequestDue(project.id),
    ]);
    return {
      project_id: project.id,
      reference: project.reference,
      status: project.status,
      status_label: statusLabel(project.status, language),
      price: { total_amount: formatMoney(project.total_amount), currency: project.currency },
      payment: invoice
        ? {
            state: invoice.status,
            invoice_id: invoice.id,
            invoice_reference: invoice.reference,
            currency: invoice.currency,
            total: formatMoney(invoice.total),
            amount_paid: formatMoney(invoice.amount_paid),
            balance: formatMoney(invoice.total.minus(invoice.amount_paid)),
            due_at: invoice.due_at ? invoice.due_at.toISOString().slice(0, 10) : null,
            paid_at: invoice.paid_at?.toISOString() ?? null,
          }
        : { state: 'not_invoiced' },
      deadline_at: project.deadline_at?.toISOString() ?? null,
      due_at: dueAt?.toISOString() ?? null,
      assigned_officer: officer ? { name: officer.full_name } : null,
    };
  },
};
