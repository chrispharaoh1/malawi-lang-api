import type { Prisma } from '@prisma/client';
import type { AuthUser } from '../common/types.js';
import type { Scope } from '../config/permissions.js';
import { scopeWhere } from './permission.service.js';

/*
 * How a staff permission scope limits orders (admin portal):
 *   all             -> every record;
 *   own (team, org) -> work assigned to the officer: a request is in scope when it, or its
 *                      project, is assigned to them; a project when it, or any of its
 *                      requests, is. Quotes, invoices and payments follow their project, and a
 *                      client is in scope when one of their projects is.
 * "team" has no team table yet and is treated as own (see permission.service.ts); "org" has
 * no meaning for staff and falls back to own as well.
 */

/** The officer id that limits the query, or null for scope all. */
export function scopedOfficerId(user: AuthUser, scope: Scope): string | null {
  const where = scopeWhere(user, scope, { ownerField: 'assigned_officer_id' });
  return where.assigned_officer_id ?? null;
}

export function staffProjectWhere(user: AuthUser, scope: Scope): Prisma.projectsWhereInput {
  const officerId = scopedOfficerId(user, scope);
  if (!officerId) return {};
  return {
    OR: [
      { assigned_officer_id: officerId },
      { service_requests: { some: { assigned_officer_id: officerId } } },
    ],
  };
}

export function staffRequestWhere(user: AuthUser, scope: Scope): Prisma.service_requestsWhereInput {
  const officerId = scopedOfficerId(user, scope);
  if (!officerId) return {};
  return {
    OR: [{ assigned_officer_id: officerId }, { projects: { assigned_officer_id: officerId } }],
  };
}

export function staffClientWhere(user: AuthUser, scope: Scope): Prisma.usersWhereInput {
  if (!scopedOfficerId(user, scope)) return {};
  return { projects_projects_client_user_idTousers: { some: staffProjectWhere(user, scope) } };
}

/** A task is in scope when it is assigned to the staff member, or its request is in scope. */
export function staffTaskWhere(user: AuthUser, scope: Scope): Prisma.tasksWhereInput {
  const officerId = scopedOfficerId(user, scope);
  if (!officerId) return {};
  return {
    OR: [{ assignee_id: officerId }, { service_requests: staffRequestWhere(user, scope) }],
  };
}
