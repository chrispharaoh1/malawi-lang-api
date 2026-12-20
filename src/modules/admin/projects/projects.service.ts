import type { Prisma } from '@prisma/client';
import { AppError, NotFoundError } from '../../../common/errors.js';
import { formatMoney, type Currency } from '../../../common/money.js';
import { buildPage, orderByArgs, pageArgs } from '../../../common/pagination.js';
import type { AuthUser } from '../../../common/types.js';
import type { Scope } from '../../../config/permissions.js';
import { projectAccessUserId, staffProjectWhere } from '../../../services/admin-scope.js';
import { projectOfficersRepository } from '../project-officers/project-officers.repository.js';
import { auditService, type AuditContext } from '../../../services/audit.service.js';
import { applyProjectDeadline, requestDue } from '../../../services/request-due.js';
import { canTransition, changeProjectAndRequests } from '../../../services/status-machine.js';
import { authRepository } from '../../auth/auth.repository.js';
import { serviceRequestsRepository } from '../../service-requests/service-requests.repository.js';
import type { CreateRequestBody } from '../../service-requests/service-requests.schema.js';
import { prepareRequest } from '../../service-requests/service-requests.service.js';
import { uploadsService } from '../../uploads/uploads.service.js';
import {
  toAdminRequest,
  toHistoryEntry,
  toInvoiceSummary,
  toQuoteSummary,
} from '../requests/requests.mapper.js';
import { adminRequestsRepository, ENTITY } from '../requests/requests.repository.js';
import { dayRange, requestFilterConditions } from '../requests/requests.service.js';
import { adminProjectsRepository as repo, type AdminProjectRow } from './projects.repository.js';
import type {
  CreateAdminProjectBody,
  ListAdminProjectsQuery,
  PatchAdminProjectBody,
  ProjectStatusBody,
  StartStaffUploadBody,
} from './projects.schema.js';

/*
 * Admin > Projects (API_Endpoints.md, Phase 1). Staff only; the permission scope is applied
 * in every query (services/admin-scope.ts).
 */

/** Statuses in which staff may still add service requests. */
const OPEN_FOR_REQUESTS = new Set(['draft', 'submitted', 'under_review']);
export const STAFF_CREATED_NOTE =
  'Created by staff on behalf of the client; terms not accepted online';

function toAdminProject(
  row: AdminProjectRow,
  tags: { id: string; name: string; colour: string }[] = [],
) {
  return {
    id: row.id,
    reference: row.reference,
    title: row.title,
    description: row.description,
    purpose: row.purpose,
    status: row.status,
    source: row.source,
    currency: row.currency,
    total_amount: formatMoney(row.total_amount),
    deadline_at: row.deadline_at,
    is_confidential: row.is_confidential,
    contact_preference: row.contact_preference,
    client: row.users_projects_client_user_idTousers,
    organisation: row.organisations,
    assigned_officer: row.users_projects_assigned_officer_idTousers,
    request_count: row._count.service_requests,
    submitted_at: row.submitted_at,
    completed_at: row.completed_at,
    cancelled_at: row.cancelled_at,
    cancel_reason: row.cancel_reason,
    tags,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

async function loadProject(user: AuthUser, scope: Scope, projectId: string) {
  const row = await repo.findInScope(projectId, staffProjectWhere(user, scope));
  if (!row) throw new NotFoundError('Project not found');
  return row;
}

const auditFields = (row: AdminProjectRow) => ({
  title: row.title,
  description: row.description,
  purpose: row.purpose,
  deadline_at: row.deadline_at,
  is_confidential: row.is_confidential,
  contact_preference: row.contact_preference,
  status: row.status,
});

export const adminProjectsService = {
  async list(user: AuthUser, scope: Scope, query: ListAdminProjectsQuery, url: string) {
    const tagged = query.tag
      ? await adminRequestsRepository.entityIdsWithTag(query.tag, ENTITY.project)
      : null;
    // Request filters apply through the project's requests; the officer, client, deadline
    // and dates are the project's own.
    const requestConditions = requestFilterConditions({
      service: query.service,
      priority: query.priority,
    });
    const deadline = dayRange(query.due_from, query.due_to);
    const created = dayRange(query.created_from, query.created_to);
    const contains = query.q ? { contains: query.q, mode: 'insensitive' as const } : undefined;
    const where: Prisma.projectsWhereInput = {
      AND: [
        staffProjectWhere(user, scope),
        ...(query.status ? [{ status: { in: query.status } }] : []),
        ...(tagged ? [{ id: { in: tagged } }] : []),
        ...(requestConditions.length
          ? [{ service_requests: { some: { AND: requestConditions } } }]
          : []),
        // assignee: one of the project's officers (project_officers), or none.
        ...(query.assignee
          ? [
              query.assignee === 'none'
                ? { project_officers: { none: {} } }
                : { project_officers: { some: { user_id: query.assignee } } },
            ]
          : []),
        ...(query.client ? [{ client_user_id: query.client }] : []),
        ...(deadline ? [{ deadline_at: deadline }] : []),
        ...(created ? [{ created_at: created }] : []),
        ...(contains
          ? [
              {
                OR: [
                  { reference: contains },
                  { title: contains },
                  {
                    users_projects_client_user_idTousers: {
                      OR: [{ full_name: contains }, { email: contains }],
                    },
                  },
                  { service_requests: { some: { reference: contains } } },
                  { files: { some: { original_name: contains } } },
                ],
              },
            ]
          : []),
      ],
    };
    const { rows, count } = await repo.list({
      where,
      orderBy: orderByArgs(query.sort),
      ...pageArgs(query),
    });
    const tags = await adminRequestsRepository.tagsFor(
      ENTITY.project,
      rows.map((r) => r.id),
    );
    return buildPage(
      rows.map((r) => toAdminProject(r, tags.get(r.id))),
      count,
      query,
      url,
    );
  },

  /** The project with requests, files, quotes, invoices, payments, conversation and history. */
  async get(user: AuthUser, scope: Scope, projectId: string) {
    const row = await loadProject(user, scope, projectId);
    const [
      requests,
      files,
      quotes,
      invoices,
      payments,
      conversation,
      history,
      tags,
      notes,
      officers,
    ] = await Promise.all([
      repo.requests(row.id),
      repo.files(row.id),
      adminRequestsRepository.projectQuotes(row.id),
      adminRequestsRepository.projectInvoices(row.id),
      repo.payments(row.id),
      repo.conversationId(row.id),
      adminRequestsRepository.statusHistory(ENTITY.project, row.id),
      adminRequestsRepository.tagsFor(ENTITY.project, [row.id]),
      adminRequestsRepository.notesCount(ENTITY.project, row.id),
      projectOfficersRepository.list(row.id),
    ]);
    return {
      ...toAdminProject(row, tags.get(row.id)),
      /** The project's responsible officers (Prompt B8; managed by admins). */
      officers: officers.map((o) => ({
        user_id: o.user_id,
        full_name: o.users_project_officers_user_idTousers.full_name,
        assigned_at: o.assigned_at,
      })),
      requests: requests.map((r) => toAdminRequest(r)),
      files: files.map((f) => ({
        id: f.id,
        name: f.original_name,
        kind: f.kind,
        mime_type: f.mime_type,
        size_bytes: Number(f.size_bytes),
        duration_seconds: f.duration_seconds ? Number(f.duration_seconds) : null,
        upload_status: f.upload_status,
        scan_status: f.scan_status,
        uploaded_by: f.uploaded_by,
        created_at: f.created_at,
        deleted_at: f.deleted_at,
      })),
      quotes: quotes.map(toQuoteSummary),
      invoices: invoices.map(toInvoiceSummary),
      payments: payments.map((p) => ({
        id: p.id,
        reference: p.reference,
        invoice: p.invoices,
        method: p.method,
        status: p.status,
        amount: formatMoney(p.amount),
        currency: p.currency,
        initiated_at: p.initiated_at,
        confirmed_at: p.confirmed_at,
      })),
      conversation_id: conversation?.id ?? null,
      history: history.map(toHistoryEntry),
      notes_count: notes,
    };
  },

  async update(
    user: AuthUser,
    scope: Scope,
    projectId: string,
    body: PatchAdminProjectBody,
    context: AuditContext,
  ) {
    const row = await loadProject(user, scope, projectId);
    const updated = await repo.transaction(async (tx) => {
      const after = await repo.update(tx, row.id, body);
      if (body.deadline_at !== undefined) {
        // Open requests take the new deadline as their due date (services/request-due.ts).
        await applyProjectDeadline(tx, row.id, body.deadline_at);
      }
      await auditService.log({
        action: 'project.update',
        entityType: ENTITY.project,
        entityId: row.id,
        before: auditFields(row),
        after: auditFields(after),
        context,
        tx,
      });
      return after;
    });
    return toAdminProject(updated);
  },

  /**
   * Staff override through the status machine (actor staff, reason in the history). Requests
   * in the same status move with the project. A project on hold only resumes to the status
   * it had before (or is cancelled).
   */
  async changeStatus(
    user: AuthUser,
    scope: Scope,
    projectId: string,
    body: ProjectStatusBody,
    context: AuditContext,
  ) {
    const row = await loadProject(user, scope, projectId);
    if (row.status === 'on_hold' && body.to !== 'cancelled') {
      const previous = await repo.statusBeforeHold(row.id);
      if (previous && previous !== body.to) {
        throw new AppError(
          409,
          'INVALID_STATUS_TRANSITION',
          `This project was "${previous}" before it was put on hold; it can only resume to "${previous}"`,
          { entity: 'project', from: 'on_hold', to: body.to, resume_to: previous },
        );
      }
    }
    if (!canTransition('project', row.status, body.to, 'staff')) {
      throw new AppError(
        409,
        'INVALID_STATUS_TRANSITION',
        `Cannot change status from "${row.status}" to "${body.to}"`,
        { entity: 'project', from: row.status, to: body.to },
      );
    }
    await repo.transaction(async (tx) => {
      await changeProjectAndRequests(tx, row.id, row.status, body.to, {
        actorId: user.id,
        actor: 'staff',
        reason: body.reason,
        data:
          body.to === 'cancelled'
            ? { cancelled_at: new Date(), cancel_reason: body.reason }
            : undefined,
      });
      if (body.to === 'cancelled') {
        await serviceRequestsRepository.refreshProjectTotal(row.id, tx);
      }
      await auditService.log({
        action: 'project.status_change',
        entityType: ENTITY.project,
        entityId: row.id,
        before: { status: row.status },
        after: { status: body.to, reason: body.reason },
        context,
        tx,
      });
    });
    return toAdminProject(await loadProject(user, scope, projectId));
  },

  /**
   * A project for an existing client (phone and WhatsApp orders), source "manual". Draft by
   * default; with submit it starts as submitted and gets an internal note that the terms
   * were not accepted online. Staff without projects:view_all become its officer
   * (project_officers), so the project stays in their reach.
   */
  async create(user: AuthUser, scope: Scope, body: CreateAdminProjectBody, context: AuditContext) {
    const client = await repo.findClient(
      body.client_user_id ? { id: body.client_user_id } : { email: body.client_email! },
    );
    if (!client || client.status !== 'active') {
      throw new AppError(422, 'CLIENT_NOT_FOUND', 'No active client account matches', {
        ...(body.client_user_id && { client_user_id: body.client_user_id }),
        ...(body.client_email && { client_email: body.client_email }),
      });
    }
    const membership = await authRepository.findActiveOrganisationId(client.id);
    const status = body.submit ? 'submitted' : 'draft';
    // Staff without projects:view_all become the project's officer, so they keep seeing it.
    const officerId = projectAccessUserId(user);
    const project = await repo.transaction(async (tx) => {
      const created = await repo.create(tx, {
        client_user_id: client.id,
        organisation_id: membership?.organisation_id ?? null,
        title: body.title,
        description: body.description ?? null,
        purpose: body.purpose ?? null,
        deadline_at: body.deadline_at ?? null,
        is_confidential: body.is_confidential ?? false,
        contact_preference: body.contact_preference ?? 'email',
        currency: body.currency ?? 'MWK',
        source: 'manual',
        status,
        assigned_officer_id: officerId,
        submitted_at: body.submit ? new Date() : null,
      });
      if (officerId) await projectOfficersRepository.add(tx, created.id, officerId, user.id);
      if (body.submit) {
        // The client did not submit it: the status machine's draft -> submitted is a client
        // move, so the history row is written directly.
        await repo.insertHistory(tx, {
          entityId: created.id,
          from: null,
          to: 'submitted',
          changedBy: user.id,
          reason: 'Created by staff on behalf of the client',
        });
        await repo.insertNote(tx, {
          entityType: ENTITY.project,
          entityId: created.id,
          authorId: user.id,
          body: STAFF_CREATED_NOTE,
        });
      }
      await auditService.log({
        action: 'project.create',
        entityType: ENTITY.project,
        entityId: created.id,
        after: {
          ...auditFields(created),
          client_user_id: client.id,
          source: 'manual',
          officers: officerId ? [officerId] : [],
        },
        context,
        tx,
      });
      return created;
    });
    return toAdminProject(project);
  },

  /**
   * Adds a service request with the same validation and pricing as the client wizard, while
   * the project is draft, submitted or under_review. The request takes the project's status
   * (submitted for a draft project, as on the client side).
   */
  async addRequest(
    user: AuthUser,
    scope: Scope,
    projectId: string,
    body: CreateRequestBody,
    context: AuditContext,
  ) {
    const project = await loadProject(user, scope, projectId);
    if (!OPEN_FOR_REQUESTS.has(project.status)) {
      throw new AppError(
        409,
        'PROJECT_NOT_OPEN',
        `Requests cannot be added while the project is "${project.status}"`,
        { project_status: project.status, allowed: [...OPEN_FOR_REQUESTS] },
      );
    }
    const prepared = await prepareRequest({
      projectId: project.id,
      currency: project.currency as Currency,
      serviceCode: body.service,
      sourceLanguage: body.source_language,
      targetLanguage: body.target_language ?? null,
      fileId: body.file_id ?? null,
      options: body.options,
      turnaround: body.turnaround ?? null,
      quantity: body.quantity,
      difficulty: body.difficulty,
      fallbackDifficulty: 'normal',
    });
    const createdAt = new Date();
    const due = requestDue({
      createdAt,
      turnaroundHours: prepared.turnaroundHours,
      deadline: project.deadline_at,
    });
    const created = await repo.transaction(async (tx) => {
      const request = await serviceRequestsRepository.create(
        {
          project_id: project.id,
          service_id: prepared.service.id,
          file_id: body.file_id ?? null,
          source_language_id: prepared.sourceLanguageId,
          target_language_id: prepared.targetLanguageId,
          options: prepared.options,
          turnaround_id: prepared.turnaroundId,
          status: project.status === 'draft' ? 'submitted' : project.status,
          difficulty: prepared.difficulty,
          quantity: prepared.quantity,
          unit: prepared.service.unit,
          unit_price: prepared.price.unitPrice,
          line_total: prepared.price.lineTotal,
          currency: project.currency,
          client_notes: body.client_notes ?? null,
          estimated_by_system: true,
          due_at: due.dueAt,
          deadline_shorter_than_turnaround: due.deadlineShorterThanTurnaround,
          created_at: createdAt,
          updated_at: createdAt,
        },
        tx,
      );
      await serviceRequestsRepository.refreshProjectTotal(project.id, tx);
      await auditService.log({
        action: 'service_request.create',
        entityType: ENTITY.request,
        entityId: request.id,
        after: {
          project_id: project.id,
          service: body.service,
          status: request.status,
          quantity: prepared.quantity.toString(),
          unit_price: prepared.price.unitPrice.toString(),
          line_total: prepared.price.lineTotal.toString(),
        },
        context,
        tx,
      });
      return request;
    });
    const row = await adminRequestsRepository.findInScope(created.id, {});
    return { ...toAdminRequest(row!), warnings: prepared.warnings };
  },

  /**
   * Starts a resumable upload for a client's project (source or reference files) with the
   * normal upload flow; the staff member continues it with /uploads/{id}/parts and
   * /uploads/{id}/complete like any uploader.
   */
  async startUpload(
    user: AuthUser,
    scope: Scope,
    projectId: string,
    body: StartStaffUploadBody,
    context: AuditContext,
  ) {
    const project = await loadProject(user, scope, projectId);
    const started = await uploadsService.start(
      user,
      scope,
      { ...body, project_id: project.id },
      { id: project.id },
    );
    await auditService.log({
      action: 'file.upload_start',
      entityType: 'file',
      entityId: started.file_id,
      after: {
        project_id: project.id,
        name: started.file_name,
        kind: body.kind,
        size_bytes: body.size_bytes,
      },
      context,
    });
    return started;
  },
};
