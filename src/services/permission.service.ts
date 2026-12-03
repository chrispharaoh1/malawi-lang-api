import type { AuthUser } from '../common/types.js';
import { isScope, type Scope } from '../config/permissions.js';
import { authRepository } from '../modules/auth/auth.repository.js';

// Wider scopes rank higher: all > org > team > own. When a user holds the same permission
// through several roles, the widest scope wins.
const SCOPE_RANK: Record<Scope, number> = { own: 1, team: 2, org: 3, all: 4 };

export function widestScope(a: Scope, b: Scope): Scope {
  return SCOPE_RANK[a] >= SCOPE_RANK[b] ? a : b;
}

/** True if `held` reaches at least as far as `wanted` (used by the escalation rules). */
export function scopeCovers(held: Scope, wanted: Scope): boolean {
  return SCOPE_RANK[held] >= SCOPE_RANK[wanted];
}

/** Merges rows from v_user_permissions into permission code -> widest scope. */
export function mergePermissions(
  rows: readonly { permission: string; scope: string }[],
): Record<string, Scope> {
  const merged: Record<string, Scope> = {};
  for (const { permission, scope } of rows) {
    if (!isScope(scope)) continue;
    const current = merged[permission];
    merged[permission] = current ? widestScope(current, scope) : scope;
  }
  return merged;
}

/* ------------------------------------------------------------------------- */
/* Loading and caching                                                       */
/* ------------------------------------------------------------------------- */

const CACHE_TTL_MS = 60_000;

/**
 * Per-user permission cache, in process memory, for 60 seconds.
 *
 * TODO: replace with a Redis cache (with pub/sub invalidation) when the API runs on more
 * than one server; an in-memory cache is only invalidated on the server that made the change.
 */
const cache = new Map<string, { permissions: Record<string, Scope>; expiresAt: number }>();

/**
 * A user's permissions with their widest scope, from the v_user_permissions view (which
 * already ignores expired role assignments). Cached for 60 seconds per user.
 */
export async function getUserPermissions(userId: string): Promise<Record<string, Scope>> {
  const hit = cache.get(userId);
  if (hit && hit.expiresAt > Date.now()) return hit.permissions;

  const permissions = mergePermissions(await authRepository.findPermissions(userId));
  cache.set(userId, { permissions, expiresAt: Date.now() + CACHE_TTL_MS });
  return permissions;
}

/** Forget one user's cached permissions (after their roles change). */
export function invalidateUserPermissions(userId: string): void {
  cache.delete(userId);
}

/** Forget several users' cached permissions (e.g. everyone holding a changed role). */
export function invalidateUsersPermissions(userIds: readonly string[]): void {
  for (const id of userIds) cache.delete(id);
}

/** Forget every cached permission set. */
export function invalidateAllPermissions(): void {
  cache.clear();
}

/* ------------------------------------------------------------------------- */
/* Escalation                                                                */
/* ------------------------------------------------------------------------- */

/**
 * Grants the actor may not make: permissions they do not hold, or hold with a narrower
 * scope. Nobody can grant or assign more than they have themselves. Empty = all allowed.
 */
export function findUngrantable(
  actor: AuthUser,
  grants: readonly { permission: string; scope: Scope }[],
): { permission: string; scope: Scope; actor_scope: Scope | null }[] {
  return grants
    .filter((g) => {
      const held = actor.permissions[g.permission];
      return !held || !scopeCovers(held, g.scope);
    })
    .map((g) => ({ ...g, actor_scope: actor.permissions[g.permission] ?? null }));
}

/* ------------------------------------------------------------------------- */
/* Scope rules                                                               */
/* ------------------------------------------------------------------------- */

/**
 * The scope to apply for `permission`, or null if the user does not hold it.
 *
 * Rule: "org" means "records of my organisation". A client who belongs to no organisation
 * has no organisation records, so "org" is treated as "own" (only their own records).
 *
 * TODO: "team" has no team table yet; modules must decide how to resolve it when teams exist.
 */
export function effectiveScope(user: AuthUser, permission: string): Scope | null {
  const scope = user.permissions[permission];
  if (!scope) return null;
  if (scope === 'org' && user.userType === 'client' && !user.organisationId) return 'own';
  return scope;
}

export function hasPermission(user: AuthUser, permission: string): boolean {
  return effectiveScope(user, permission) !== null;
}

/** Which columns of a table hold the owner and the organisation. */
export interface ScopeFields {
  /** Column holding the owning / assigned user id, e.g. "client_user_id" or "assignee_id". */
  ownerField: string;
  /** Column holding the organisation id, if the table has one. */
  orgField?: string;
}

/**
 * The scope that is actually applied. "team" is not defined yet (no team table), so it is
 * treated as "own". "org" without an organisation (or on a table without an org column)
 * falls back to "own": filtering on a null organisation would match unrelated records.
 */
function appliedScope(user: AuthUser, scope: Scope, fields: ScopeFields): Scope {
  if (scope === 'team') return 'own'; // TODO: resolve team membership once teams exist.
  if (scope === 'org' && (!user.organisationId || !fields.orgField)) return 'own';
  return scope;
}

/**
 * A Prisma `where` fragment that limits a query to the records `scope` allows.
 * Repositories merge it into their own where, e.g. { AND: [filters, scopeWhere(...)] }.
 *   all  -> {} (no limit)
 *   own  -> { [ownerField]: user.id }
 *   org  -> { [orgField]: user.organisationId }
 *   team -> treated as own for now
 */
export function scopeWhere(
  user: AuthUser,
  scope: Scope,
  fields: ScopeFields,
): Record<string, string> {
  switch (appliedScope(user, scope, fields)) {
    case 'all':
      return {};
    case 'org':
      return { [fields.orgField!]: user.organisationId! };
    default:
      return { [fields.ownerField]: user.id };
  }
}

/** Whether the user may act on one already-loaded record under `permission`. */
export function canAccess(
  user: AuthUser,
  permission: string,
  record: Record<string, unknown>,
  fields: ScopeFields,
): boolean {
  const scope = effectiveScope(user, permission);
  if (!scope) return false;
  switch (appliedScope(user, scope, fields)) {
    case 'all':
      return true;
    case 'org':
      return record[fields.orgField!] === user.organisationId;
    default:
      return record[fields.ownerField] === user.id;
  }
}
