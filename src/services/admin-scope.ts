import type { Prisma } from '@prisma/client';
import type { AuthUser } from '../common/types.js';
import type { Scope } from '../config/permissions.js';
import { hasPermission, scopeWhere } from './permission.service.js';

/*
 * Which projects (and everything in them) a staff member reaches in the admin portal
 * (Prompt B8):
 *   projects:view_all -> every project, request, task, file, message, quote, invoice and
 *                        payment (granted to super admin, admin and moderator);
 *   without it        -> only projects they are assigned to as a responsible officer
 *                        (project_officers, set by POST /admin/projects/{id}/officers), and
 *                        projects with a task or staff step assigned to them. Nothing else.
 * Quotes, invoices and payments follow their project; a client is in scope when one of their
 * projects is. The scope of the permission itself (all, team, own) no longer widens or narrows
 * project access: projects:view_all decides. Every query applies this inside the database
 * query; a record out of reach answers 404, never 403.
 *
 * scopedOfficerId keeps the permission-scope meaning ("own" = assigned to me) for records that
 * are not projects (support tickets and enquiries).
 */

export const VIEW_ALL_PROJECTS = 'projects:view_all';

/** The officer id that limits a permission-scoped query (tickets, enquiries), or null for "all". */
export function scopedOfficerId(user: AuthUser, scope: Scope): string | null {
  const where = scopeWhere(user, scope, { ownerField: 'assigned_officer_id' });
  return where.assigned_officer_id ?? null;
}

/** True when the staff member sees every project (projects:view_all). */
export function seesAllProjects(user: AuthUser): boolean {
  return hasPermission(user, VIEW_ALL_PROJECTS);
}

/** The user whose assignments limit project access, or null when they see every project. */
export function projectAccessUserId(user: AuthUser): string | null {
  return seesAllProjects(user) ? null : user.id;
}

/** Projects a given user is assigned to (responsible officer, or a task in it). */
export function assignedProjectWhere(userId: string): Prisma.projectsWhereInput {
  return {
    OR: [
      { project_officers: { some: { user_id: userId } } },
      { service_requests: { some: { tasks: { some: { assignee_id: userId } } } } },
    ],
  };
}

/**
 * The projects the staff member may see. `scope` is kept in the signature for the callers
 * (it is the scope of the route's permission) but no longer changes the answer.
 */
export function staffProjectWhere(user: AuthUser, _scope?: Scope): Prisma.projectsWhereInput {
  const userId = projectAccessUserId(user);
  return userId ? assignedProjectWhere(userId) : {};
}

export function staffRequestWhere(
  user: AuthUser,
  scope?: Scope,
): Prisma.service_requestsWhereInput {
  const userId = projectAccessUserId(user);
  return userId ? { projects: staffProjectWhere(user, scope) } : {};
}

export function staffClientWhere(user: AuthUser, scope?: Scope): Prisma.usersWhereInput {
  if (!projectAccessUserId(user)) return {};
  return { projects_projects_client_user_idTousers: { some: staffProjectWhere(user, scope) } };
}

/** A task is in scope when it is assigned to the staff member, or its project is in scope. */
export function staffTaskWhere(user: AuthUser, scope?: Scope): Prisma.tasksWhereInput {
  const userId = projectAccessUserId(user);
  if (!userId) return {};
  return {
    OR: [{ assignee_id: userId }, { service_requests: staffRequestWhere(user, scope) }],
  };
}
