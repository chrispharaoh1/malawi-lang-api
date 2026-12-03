import type { AuthUser } from '../common/types.js';
import { isScope, type Scope } from '../config/permissions.js';

// Wider scopes rank higher. When a user holds the same permission through several roles,
// the widest scope wins.
const SCOPE_RANK: Record<Scope, number> = { own: 1, org: 2, team: 3, all: 4 };

export function widestScope(a: Scope, b: Scope): Scope {
  return SCOPE_RANK[a] >= SCOPE_RANK[b] ? a : b;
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
