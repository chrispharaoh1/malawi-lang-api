import { AppError, NotFoundError } from '../../../common/errors.js';
import { buildPage, orderByArgs, pageArgs } from '../../../common/pagination.js';
import type { AuthUser } from '../../../common/types.js';
import { staffProjectWhere, VIEW_ALL_PROJECTS } from '../../../services/admin-scope.js';
import { auditService, type AuditContext } from '../../../services/audit.service.js';
import { notificationService } from '../../../services/notification.service.js';
import { getUserPermissions } from '../../../services/permission.service.js';
import {
  addConversationParticipant,
  ensureProjectConversation,
} from '../../messaging/messaging.service.js';
import {
  assignableOfficerWhere,
  projectOfficersRepository as repo,
  type ProjectOfficerRow,
} from './project-officers.repository.js';
import type { AssignOfficerBody, AvailableOfficersQuery } from './project-officers.schema.js';

/*
 * Responsible officers of a project (Prompt B8). Admins and super admins (requests:assign and
 * projects:view_all) assign and remove them; an officer without projects:view_all sees a
 * project only while assigned to it or to one of its tasks (services/admin-scope.ts).
 * Every change is audited (who, whom, when) and the new officer is notified
 * (project_officer_assigned). Removing an officer takes effect on their next request.
 */

const ENTITY_PROJECT = 'project';

function toOfficer(row: ProjectOfficerRow) {
  const user = row.users_project_officers_user_idTousers;
  const by = row.users_project_officers_assigned_byTousers;
  return {
    user_id: row.user_id,
    full_name: user.full_name,
    email: user.email,
    status: user.status,
    assigned_at: row.assigned_at,
    assigned_by: by ? { id: by.id, full_name: by.full_name } : null,
  };
}

async function loadProject(user: AuthUser, projectId: string) {
  const project = await repo.findProject(projectId, staffProjectWhere(user));
  if (!project) throw new NotFoundError('Project not found');
  return project;
}

/** Why a user cannot be made a project's officer, or null when they can. */
async function ineligibleReason(userId: string): Promise<string | null> {
  const target = await repo.findUser(userId);
  if (!target || target.deleted_at || target.user_type !== 'staff') return 'not_staff';
  if (target.status !== 'active') return 'not_active';
  const permissions = await getUserPermissions(target.id);
  if (!('requests:view' in permissions)) return 'cannot_view_requests';
  if (VIEW_ALL_PROJECTS in permissions) return 'sees_all_projects';
  return null;
}

const REASON_TEXT: Record<string, string> = {
  not_staff: 'Choose a staff member',
  not_active: 'This staff account is not active',
  cannot_view_requests: 'This staff member cannot view requests',
  sees_all_projects: 'This staff member already sees every project',
};

export const projectOfficersService = {
  /** GET /admin/projects/{id}/officers: every officer of the project, first assigned first. */
  async list(user: AuthUser, projectId: string) {
    const project = await loadProject(user, projectId);
    return { results: (await repo.list(project.id)).map(toOfficer) };
  },

  /**
   * POST /admin/projects/{id}/officers: makes an active staff member who holds requests:view
   * (and not projects:view_all) responsible for the project. They join the project
   * conversation, become projects.assigned_officer_id when the project has none, and are
   * notified. Assigning someone already on the project changes nothing (created false).
   */
  async assign(user: AuthUser, projectId: string, body: AssignOfficerBody, context: AuditContext) {
    const project = await loadProject(user, projectId);
    const reason = await ineligibleReason(body.user_id);
    if (reason) {
      throw new AppError(422, 'OFFICER_NOT_ELIGIBLE', REASON_TEXT[reason], {
        user_id: body.user_id,
        reason,
      });
    }
    const created = await repo.transaction(async (tx) => {
      const before = (await repo.list(project.id, tx)).map((o) => o.user_id);
      const added = await repo.add(tx, project.id, body.user_id, user.id);
      if (!added) return false;
      await repo.setLeadIfEmpty(tx, project.id, body.user_id);
      const conversation = await ensureProjectConversation(tx, project);
      await addConversationParticipant(tx, conversation.id, body.user_id);
      const row = (await repo.find(project.id, body.user_id, tx))!;
      await auditService.log({
        action: 'project.officer_assign',
        entityType: ENTITY_PROJECT,
        entityId: project.id,
        before: { officers: before },
        after: {
          officers: [...before, body.user_id],
          user_id: body.user_id,
          assigned_by: user.id,
          assigned_at: row.assigned_at,
        },
        context,
        tx,
      });
      return true;
    });
    if (created) {
      notificationService.notifyProjectOfficerAssigned({
        projectId: project.id,
        officerId: body.user_id,
        assignedById: user.id,
      });
    }
    const row = await repo.find(project.id, body.user_id);
    return { created, officer: toOfficer(row!) };
  },

  /**
   * DELETE /admin/projects/{id}/officers/{userId}: the officer loses the project at once
   * (unless a task in it is still assigned to them). They leave the project conversation (when
   * they have no task there), and stop being projects.assigned_officer_id and the officer of
   * its requests. 404 when they are not one of the project's officers.
   */
  async unassign(user: AuthUser, projectId: string, userId: string, context: AuditContext) {
    const project = await loadProject(user, projectId);
    const existing = await repo.find(project.id, userId);
    if (!existing) throw new NotFoundError('This staff member is not an officer of the project');
    await repo.transaction(async (tx) => {
      const before = (await repo.list(project.id, tx)).map((o) => o.user_id);
      await repo.remove(tx, project.id, userId);
      await repo.clearLead(tx, project.id, userId);
      if (!(await repo.hasTaskInProject(project.id, userId, tx))) {
        await repo.leaveProjectConversation(tx, project.id, userId);
      }
      await auditService.log({
        action: 'project.officer_unassign',
        entityType: ENTITY_PROJECT,
        entityId: project.id,
        before: {
          officers: before,
          user_id: userId,
          assigned_by: existing.users_project_officers_assigned_byTousers?.id ?? null,
          assigned_at: existing.assigned_at,
        },
        after: { officers: before.filter((id) => id !== userId), removed_by: user.id },
        context,
        tx,
      });
    });
  },

  /**
   * GET /admin/officers/available: staff who can be assigned (active, requests:view, not
   * projects:view_all), searchable by name or email. With project_id, each says whether they
   * are already on that project.
   */
  async available(user: AuthUser, query: AvailableOfficersQuery, url: string) {
    if (query.project_id) await loadProject(user, query.project_id);
    const contains = query.q ? { contains: query.q, mode: 'insensitive' as const } : undefined;
    const where = {
      AND: [
        assignableOfficerWhere(),
        ...(contains ? [{ OR: [{ full_name: contains }, { email: contains }] }] : []),
      ],
    };
    const { rows, count } = await repo.listAvailable({
      where,
      orderBy: orderByArgs(query.sort),
      ...pageArgs(query),
      projectId: query.project_id ?? null,
    });
    return buildPage(
      rows.map((r) => ({
        id: r.id,
        full_name: r.full_name,
        email: r.email,
        roles: r.user_roles_user_roles_user_idTousers.map((ur) => ur.roles),
        project_count: r._count.project_officers_project_officers_user_idTousers,
        assigned_to_project: query.project_id
          ? r.project_officers_project_officers_user_idTousers.length > 0
          : null,
      })),
      count,
      query,
      url,
    );
  },
};
