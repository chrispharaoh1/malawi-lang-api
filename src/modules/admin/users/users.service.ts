import { AppError, NotFoundError, ValidationError } from '../../../common/errors.js';
import type { AuthUser } from '../../../common/types.js';
import { isScope } from '../../../config/permissions.js';
import { auditService, type AuditContext } from '../../../services/audit.service.js';
import {
  findUngrantable,
  invalidateUserPermissions,
} from '../../../services/permission.service.js';
import { usersRepository, type AssignmentRow } from './users.repository.js';
import type { ReplaceUserRolesBody, UserRolesResponse } from './users.schema.js';

const SUPER_ADMIN = 'super_admin';
/** Roles only a Super Admin may assign. */
const PRIVILEGED_ROLES = new Set([SUPER_ADMIN, 'admin']);

const isActive = (a: AssignmentRow, now: Date) => a.expires_at === null || a.expires_at > now;

function toResponse(userId: string, assignments: AssignmentRow[]): UserRolesResponse {
  return {
    user_id: userId,
    roles: assignments.map((a) => ({
      id: a.roles.id,
      slug: a.roles.slug,
      name: a.roles.name,
      assigned_at: a.assigned_at.toISOString(),
      assigned_by: a.assigned_by,
      expires_at: a.expires_at?.toISOString() ?? null,
    })),
  };
}

export const usersService = {
  /**
   * Replaces a user's roles with exactly `role_ids`. Re-authentication is enforced by the
   * route. Safety rules:
   *  1. every permission of a newly assigned role must be held by the actor (same or wider scope);
   *  2. only a Super Admin can assign the super_admin or admin role;
   *  3. nobody can remove their own super_admin role, and the last active Super Admin keeps it.
   */
  async replaceUserRoles(
    actor: AuthUser,
    userId: string,
    body: ReplaceUserRolesBody,
    context: AuditContext,
  ): Promise<UserRolesResponse> {
    const user = await usersRepository.findUser(userId);
    if (!user || user.deleted_at || user.status === 'deleted') {
      throw new NotFoundError('User not found');
    }

    const roles = await usersRepository.findRolesWithPermissions(body.role_ids);
    const found = new Set(roles.map((r) => r.id));
    const unknown = body.role_ids.filter((id) => !found.has(id));
    if (unknown.length) {
      throw new ValidationError('Unknown role ids', {
        issues: unknown.map((id) => ({
          path: 'role_ids',
          code: 'invalid_value',
          message: `Role ${id} does not exist`,
        })),
      });
    }

    const notApplicable = roles.filter((r) => r.applies_to !== user.user_type);
    if (notApplicable.length) {
      throw new AppError(
        409,
        'ROLE_NOT_APPLICABLE',
        `These roles are not for ${user.user_type} accounts`,
        { roles: notApplicable.map((r) => ({ slug: r.slug, applies_to: r.applies_to })) },
      );
    }

    const now = new Date();
    const before = await usersRepository.findAssignments(userId);
    const heldIds = new Set(before.filter((a) => isActive(a, now)).map((a) => a.role_id));
    const wanted = new Set(body.role_ids);

    // Added: wanted but not actively held (an expired assignment is renewed).
    const added = roles.filter((r) => !heldIds.has(r.id));
    // Removed: rows for roles no longer wanted, plus expired rows of roles being renewed.
    const removeRoleIds = before
      .filter((a) => !wanted.has(a.role_id) || !heldIds.has(a.role_id))
      .map((a) => a.role_id);
    const removedSlugs = before
      .filter((a) => !wanted.has(a.role_id) && isActive(a, now))
      .map((a) => a.roles.slug);

    // Rule 2: only a Super Admin can assign super_admin or admin.
    const privileged = added.filter((r) => PRIVILEGED_ROLES.has(r.slug));
    if (privileged.length && !actor.roles.includes(SUPER_ADMIN)) {
      throw new AppError(
        403,
        'SUPER_ADMIN_REQUIRED',
        'Only a Super Admin can assign the Super Admin or Admin role',
        { roles: privileged.map((r) => r.slug) },
      );
    }

    // Rule 1: nobody can assign more than they hold.
    const grants = added.flatMap((r) =>
      r.role_permissions.flatMap((rp) =>
        isScope(rp.scope) ? [{ permission: rp.permissions.code, scope: rp.scope }] : [],
      ),
    );
    const denied = findUngrantable(actor, grants);
    if (denied.length) {
      throw new AppError(
        403,
        'ESCALATION_DENIED',
        'You cannot assign a role with permissions you do not hold yourself',
        { permissions: denied },
      );
    }

    // Rule 3a: a user cannot remove their own super_admin role.
    const removesSuperAdmin = removedSlugs.includes(SUPER_ADMIN);
    if (removesSuperAdmin && userId === actor.id) {
      throw new AppError(
        403,
        'CANNOT_REMOVE_OWN_SUPER_ADMIN',
        'You cannot remove your own Super Admin role',
      );
    }

    const after = await usersRepository.transaction(async (tx) => {
      if (removesSuperAdmin) {
        // Rule 3b: the last active Super Admin never loses the role. Checked under a lock.
        await usersRepository.lockSuperAdminRole(tx);
        const others = await usersRepository.countOtherActiveSuperAdmins(tx, userId);
        const targetCounts = user.status === 'active';
        if (targetCounts && others === 0) {
          throw new AppError(
            409,
            'LAST_SUPER_ADMIN',
            'The last remaining Super Admin cannot lose the role',
          );
        }
      }

      await usersRepository.replaceAssignments(tx, {
        userId,
        removeRoleIds,
        addRoleIds: added.map((r) => r.id),
        assignedBy: actor.id,
      });
      const assignments = await usersRepository.findAssignments(userId, tx);
      const slugs = (rows: AssignmentRow[]) =>
        rows.filter((a) => isActive(a, now)).map((a) => a.roles.slug);
      await auditService.log({
        action: 'user.roles.replace',
        entityType: 'user',
        entityId: userId,
        before: { roles: slugs(before) },
        after: { roles: slugs(assignments) },
        context,
        tx,
      });
      return assignments;
    });

    // The user's new permissions apply from their next request.
    invalidateUserPermissions(userId);
    return toResponse(userId, after);
  },
};
