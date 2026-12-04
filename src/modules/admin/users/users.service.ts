import type { Prisma } from '@prisma/client';
import { formatDate } from '../../../common/dates.js';
import { AppError, NotFoundError, ValidationError } from '../../../common/errors.js';
import { buildPage, orderByArgs, pageArgs } from '../../../common/pagination.js';
import type { AuthUser } from '../../../common/types.js';
import { isScope, type Scope } from '../../../config/permissions.js';
import { auditService, type AuditContext } from '../../../services/audit.service.js';
import { invitationService } from '../../../services/invitation.service.js';
import {
  findUngrantable,
  invalidateUserPermissions,
} from '../../../services/permission.service.js';
import { isUniqueViolation } from '../../auth/auth.repository.js';
import { authService } from '../../auth/auth.service.js';
import { formatUnitPrice } from '../../invoices/invoices.mapper.js';
import {
  userAccountsRepository,
  usersRepository,
  type AccountRow,
  type AssignmentRow,
  type PickerRow,
} from './users.repository.js';
import type {
  InviteUserBody,
  ListUsersQuery,
  PatchUserBody,
  ReplaceUserRolesBody,
  UserRolesResponse,
} from './users.schema.js';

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

type RoleWithPermissions = Awaited<
  ReturnType<typeof usersRepository.findRolesWithPermissions>
>[number];

/** The roles with these ids; 400 for unknown ids, 409 when a role is not for `userType`. */
export async function loadRolesFor(
  roleIds: readonly string[],
  userType: string,
): Promise<RoleWithPermissions[]> {
  const roles = await usersRepository.findRolesWithPermissions(roleIds);
  const found = new Set(roles.map((r) => r.id));
  const unknown = roleIds.filter((id) => !found.has(id));
  if (unknown.length) {
    throw new ValidationError('Unknown role ids', {
      issues: unknown.map((id) => ({
        path: 'role_ids',
        code: 'invalid_value',
        message: `Role ${id} does not exist`,
      })),
    });
  }

  const notApplicable = roles.filter((r) => r.applies_to !== userType);
  if (notApplicable.length) {
    throw new AppError(409, 'ROLE_NOT_APPLICABLE', `These roles are not for ${userType} accounts`, {
      roles: notApplicable.map((r) => ({ slug: r.slug, applies_to: r.applies_to })),
    });
  }
  return roles;
}

/**
 * Role assignment rules for newly assigned roles (also used by POST /admin/users/invite):
 *  2. only a Super Admin can assign super_admin or admin;
 *  1. nobody can assign a role with permissions they do not hold (same or wider scope).
 */
export function assertCanAssign(actor: AuthUser, added: readonly RoleWithPermissions[]): void {
  const privileged = added.filter((r) => PRIVILEGED_ROLES.has(r.slug));
  if (privileged.length && !actor.roles.includes(SUPER_ADMIN)) {
    throw new AppError(
      403,
      'SUPER_ADMIN_REQUIRED',
      'Only a Super Admin can assign the Super Admin or Admin role',
      { roles: privileged.map((r) => r.slug) },
    );
  }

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

    const roles = await loadRolesFor(body.role_ids, user.user_type);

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

    // Rules 1 and 2 for the roles being added.
    assertCanAssign(actor, added);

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

/* ------------------------------------------------------------------------- */
/* Staff and linguist accounts                                               */
/* ------------------------------------------------------------------------- */

/*
 * API_Endpoints.md "Users, linguists and voice artists" (Phase 1). Clients are never listed
 * here (see /admin/clients). With users:view scope "all" staff see every staff and linguist
 * account; with a narrower scope (team, own) only active linguists, with the few fields an
 * officer needs to choose an assignee. The same limit applies to every /admin/users/{id} call.
 * TODO(phase-2): GET /admin/users/{id}/sessions, GET /admin/users/{id}/login-history and
 * DELETE /admin/users/{id}.
 */

const ACCOUNT_TYPES = ['staff', 'linguist'];

/** The accounts a staff member may see and act on with this scope. */
function accountsWhere(scope: Scope): Prisma.usersWhereInput {
  return scope === 'all'
    ? { user_type: { in: ACCOUNT_TYPES }, deleted_at: null, status: { not: 'deleted' } }
    : { user_type: 'linguist', status: 'active', deleted_at: null };
}

const skillsOut = (skills: NonNullable<AccountRow['linguist_profiles']>['linguist_skills']) =>
  skills.map((s) => ({
    service: s.services,
    language: s.languages,
    level: s.level,
    rate_override: s.rate_override === null ? null : formatUnitPrice(s.rate_override),
  }));

function toAccount(row: AccountRow) {
  const profile = row.linguist_profiles;
  return {
    id: row.id,
    full_name: row.full_name,
    email: row.email,
    phone: row.phone,
    user_type: row.user_type,
    status: row.status,
    language: row.language,
    email_verified: row.email_verified_at !== null,
    two_factor_enabled: row.two_factor_enabled,
    roles: row.user_roles_user_roles_user_idTousers.map((a) => ({
      ...a.roles,
      expires_at: a.expires_at,
    })),
    linguist: profile
      ? {
          tier: profile.tier,
          availability: profile.availability,
          bio: profile.bio,
          quality_score: profile.quality_score.toFixed(2),
          on_time_rate: profile.on_time_rate.toFixed(2),
          tasks_completed: profile.tasks_completed,
          nda_signed_at: profile.nda_signed_at,
          contract_ref: profile.contract_ref,
          joined_at: formatDate(profile.joined_at),
          skills: skillsOut(profile.linguist_skills),
        }
      : null,
    last_login_at: row.last_login_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function toPicker(row: PickerRow) {
  const profile = row.linguist_profiles;
  return {
    id: row.id,
    full_name: row.full_name,
    tier: profile?.tier ?? null,
    availability: profile?.availability ?? null,
    skills: (profile?.linguist_skills ?? []).map((s) => ({
      service: s.services.code,
      language: s.languages.code,
      level: s.level,
    })),
  };
}

const accountAudit = (row: AccountRow) => ({
  full_name: row.full_name,
  phone: row.phone,
  language: row.language,
  status: row.status,
});

function accountExists(): AppError {
  return new AppError(
    409,
    'ACCOUNT_EXISTS',
    'An account with this email address or phone number already exists',
  );
}

const SESSIONS_NOTE =
  'Every session has ended. Access tokens are checked against their session on each request, so they stop working at once; any not yet used would expire within 15 minutes anyway.';
const NEW_LINGUIST_NOTE =
  'New linguists start as "away" and cannot be assigned tasks until staff set them to "available" (PATCH /admin/linguists/{id}).';

export const userAccountsService = {
  async list(scope: Scope, query: ListUsersQuery, url: string) {
    const contains = query.q ? { contains: query.q, mode: 'insensitive' as const } : undefined;
    const where: Prisma.usersWhereInput = {
      AND: [
        accountsWhere(scope),
        ...(query.user_type ? [{ user_type: query.user_type }] : []),
        ...(query.status ? [{ status: query.status }] : []),
        ...(query.role
          ? [
              {
                user_roles_user_roles_user_idTousers: {
                  some: {
                    roles: { slug: query.role },
                    OR: [{ expires_at: null }, { expires_at: { gt: new Date() } }],
                  },
                },
              },
            ]
          : []),
        ...(contains
          ? [{ OR: [{ full_name: contains }, { email: contains }, { phone: contains }] }]
          : []),
      ],
    };
    const orderBy = orderByArgs(query.sort) as Prisma.usersOrderByWithRelationInput[];
    if (scope !== 'all') {
      const { rows, count } = await userAccountsRepository.listPickers({
        where,
        orderBy,
        ...pageArgs(query),
      });
      return buildPage(rows.map(toPicker), count, query, url);
    }
    const { rows, count } = await userAccountsRepository.listAccounts({
      where,
      orderBy,
      ...pageArgs(query),
    });
    return buildPage(rows.map(toAccount), count, query, url);
  },

  async get(scope: Scope, userId: string) {
    if (scope !== 'all') {
      const row = await userAccountsRepository.findPicker(userId, accountsWhere(scope));
      if (!row) throw new NotFoundError('User not found');
      return toPicker(row);
    }
    const row = await this.load(scope, userId);
    const [sessions, openTasks] = await Promise.all([
      userAccountsRepository.activeSessionCount(row.id),
      userAccountsRepository.openTaskCount(row.id),
    ]);
    return { ...toAccount(row), active_sessions: sessions, open_tasks: openTasks };
  },

  async load(scope: Scope, userId: string): Promise<AccountRow> {
    const row = await userAccountsRepository.findAccount(userId, accountsWhere(scope));
    if (!row) throw new NotFoundError('User not found');
    return row;
  },

  /**
   * Creates an invited staff or linguist account with roles (same rules as PUT .../roles),
   * a linguist profile for linguists ("away" until staff make them available), and sends
   * the invitation (7 days). The person sets a password with POST /auth/invitations/accept.
   */
  async invite(actor: AuthUser, body: InviteUserBody, context: AuditContext) {
    const roles = await loadRolesFor(body.role_ids, body.user_type);
    assertCanAssign(actor, roles);
    if (await userAccountsRepository.findByEmailOrPhone(body.email, body.phone)) {
      throw accountExists();
    }
    let created: { id: string; token: string; expiresAt: Date };
    try {
      created = await userAccountsRepository.transaction(async (tx) => {
        const user = await userAccountsRepository.createUser(tx, {
          full_name: body.full_name,
          email: body.email ?? null,
          phone: body.phone ?? null,
          user_type: body.user_type,
          status: 'invited',
          language: body.language,
        });
        await userAccountsRepository.addRoles(tx, user.id, body.role_ids, actor.id);
        if (body.user_type === 'linguist') {
          await userAccountsRepository.createLinguistProfile(tx, user.id);
        }
        const invite = await invitationService.createToken(tx, user.id);
        await auditService.log({
          action: 'user.invite',
          entityType: 'user',
          entityId: user.id,
          before: null,
          after: {
            user_type: body.user_type,
            status: 'invited',
            roles: roles.map((r) => r.slug),
          },
          context,
          tx,
        });
        return { id: user.id, ...invite };
      });
    } catch (err) {
      if (isUniqueViolation(err)) throw accountExists();
      throw err;
    }
    const row = await this.load('all', created.id);
    await invitationService.send(row, created.token, actor.id);
    return {
      ...toAccount(row),
      invitation: invitationService.summary(row, created.expiresAt),
      ...(body.user_type === 'linguist' && { note: NEW_LINGUIST_NOTE }),
    };
  },

  /** Name, phone and language only. */
  async update(scope: Scope, userId: string, body: PatchUserBody, context: AuditContext) {
    const row = await this.load(scope, userId);
    if (body.phone === null && !row.email) {
      throw new ValidationError('The account needs an email address or a phone number', {
        issues: [{ path: 'phone', code: 'invalid_value', message: 'Phone is required here' }],
      });
    }
    try {
      await userAccountsRepository.transaction(async (tx) => {
        await userAccountsRepository.updateUser(tx, row.id, {
          ...(body.full_name !== undefined && { full_name: body.full_name }),
          ...(body.phone !== undefined && {
            phone: body.phone,
            ...(body.phone !== row.phone && { phone_verified_at: null }),
          }),
          ...(body.language !== undefined && { language: body.language }),
        });
        const after = await userAccountsRepository.findAccount(row.id, {}, tx);
        await auditService.log({
          action: 'user.update',
          entityType: 'user',
          entityId: row.id,
          before: accountAudit(row),
          after: accountAudit(after!),
          context,
          tx,
        });
      });
    } catch (err) {
      if (isUniqueViolation(err)) throw accountExists();
      throw err;
    }
    return this.get(scope, row.id);
  },

  /**
   * Suspends the account and ends all its sessions. Nobody suspends themselves; only a Super
   * Admin suspends an Admin or Super Admin; the last active Super Admin is never suspended.
   * A linguist's open tasks are listed (not changed) so staff can reassign them.
   */
  async suspend(
    actor: AuthUser,
    scope: Scope,
    userId: string,
    reason: string | undefined,
    context: AuditContext,
  ) {
    const row = await this.load(scope, userId);
    if (row.id === actor.id) {
      throw new AppError(403, 'CANNOT_SUSPEND_SELF', 'You cannot suspend your own account');
    }
    const slugs = row.user_roles_user_roles_user_idTousers.map((a) => a.roles.slug);
    const privileged = slugs.filter((s) => PRIVILEGED_ROLES.has(s));
    if (privileged.length && !actor.roles.includes(SUPER_ADMIN)) {
      throw new AppError(
        403,
        'SUPER_ADMIN_REQUIRED',
        'Only a Super Admin can suspend an Admin or Super Admin',
        { roles: privileged },
      );
    }
    if (row.status === 'suspended') {
      throw new AppError(409, 'USER_ALREADY_SUSPENDED', 'This account is already suspended');
    }
    const revoked = await userAccountsRepository.transaction(async (tx) => {
      if (slugs.includes(SUPER_ADMIN) && row.status === 'active') {
        await usersRepository.lockSuperAdminRole(tx);
        if ((await usersRepository.countOtherActiveSuperAdmins(tx, row.id)) === 0) {
          throw new AppError(
            409,
            'LAST_SUPER_ADMIN',
            'The last active Super Admin cannot be suspended',
          );
        }
      }
      await userAccountsRepository.updateUser(tx, row.id, { status: 'suspended' });
      const count = await userAccountsRepository.revokeSessions(tx, row.id);
      await auditService.log({
        action: 'user.suspend',
        entityType: 'user',
        entityId: row.id,
        before: { status: row.status },
        after: { status: 'suspended', sessions_ended: count, ...(reason && { reason }) },
        context,
        tx,
      });
      return count;
    });
    const openTasks = await userAccountsRepository.openTasks(row.id);
    return {
      ...(await this.get(scope, row.id)),
      sessions_ended: revoked,
      open_tasks_to_reassign: openTasks.map((t) => ({
        id: t.id,
        reference: t.reference,
        task_type: t.task_type,
        status: t.status,
        due_at: t.due_at,
        request: t.service_requests,
      })),
    };
  },

  /** Back to "active", or "invited" when the person never accepted the invitation. */
  async activate(scope: Scope, userId: string, context: AuditContext) {
    const row = await this.load(scope, userId);
    if (row.status !== 'suspended') {
      throw new AppError(409, 'USER_NOT_SUSPENDED', 'This account is not suspended', {
        status: row.status,
      });
    }
    const status = (await userAccountsRepository.hasPassword(row.id)) ? 'active' : 'invited';
    await userAccountsRepository.transaction(async (tx) => {
      await userAccountsRepository.updateUser(tx, row.id, {
        status,
        failed_login_count: 0,
        locked_until: null,
      });
      await auditService.log({
        action: 'user.activate',
        entityType: 'user',
        entityId: row.id,
        before: { status: row.status },
        after: { status },
        context,
        tx,
      });
    });
    return this.get(scope, row.id);
  },

  /**
   * Sends a password reset link (the existing reset flow), or a new invitation when the
   * person has not accepted theirs yet. Reset by SMS comes in phase 2.
   */
  async resetPassword(actor: AuthUser, scope: Scope, userId: string, context: AuditContext) {
    const row = await this.load(scope, userId);
    if (row.status === 'suspended') {
      throw new AppError(409, 'USER_SUSPENDED', 'Activate the account first');
    }
    if (row.status === 'invited') {
      const invite = await userAccountsRepository.transaction(async (tx) => {
        const created = await invitationService.createToken(tx, row.id);
        await auditService.log({
          action: 'user.invitation_resent',
          entityType: 'user',
          entityId: row.id,
          before: null,
          after: { status: row.status },
          context,
          tx,
        });
        return created;
      });
      await invitationService.send(row, invite.token, actor.id);
      return { sent: 'invitation', ...invitationService.summary(row, invite.expiresAt) };
    }
    if (!row.email) {
      throw new AppError(
        422,
        'NO_EMAIL_ADDRESS',
        'This account has no email address; password reset by SMS comes in phase 2',
      );
    }
    await authService.forgotPassword({ email: row.email });
    await auditService.log({
      action: 'user.password_reset_sent',
      entityType: 'user',
      entityId: row.id,
      before: null,
      after: { sent_by: 'email' },
      context,
    });
    return { sent: 'password_reset', sent_by: 'email' };
  },

  /** Ends all the user's sessions. */
  async forceLogout(scope: Scope, userId: string, context: AuditContext) {
    const row = await this.load(scope, userId);
    const count = await userAccountsRepository.transaction(async (tx) => {
      const ended = await userAccountsRepository.revokeSessions(tx, row.id);
      await auditService.log({
        action: 'user.force_logout',
        entityType: 'user',
        entityId: row.id,
        before: null,
        after: { sessions_ended: ended },
        context,
        tx,
      });
      return ended;
    });
    return { user_id: row.id, sessions_ended: count, note: SESSIONS_NOTE };
  },
};
