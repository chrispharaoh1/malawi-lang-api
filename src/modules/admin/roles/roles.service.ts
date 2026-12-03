import { AppError, ConflictError, NotFoundError, ValidationError } from '../../../common/errors.js';
import { buildPage, orderByArgs, pageArgs, type Page } from '../../../common/pagination.js';
import type { AuthUser } from '../../../common/types.js';
import { PERMISSIONS, isScope, type Scope } from '../../../config/permissions.js';
import { auditService, type AuditContext } from '../../../services/audit.service.js';
import {
  findUngrantable,
  invalidateUsersPermissions,
  scopeCovers,
} from '../../../services/permission.service.js';
import { isUniqueViolation } from '../../auth/auth.repository.js';
import { rolesRepository, type RoleRow, type RoleWithPermissionsRow } from './roles.repository.js';
import {
  slugFromName,
  type CreateRoleBody,
  type DuplicateRoleBody,
  type ListRolesQuery,
  type PatchRoleBody,
  type PermissionCatalogue,
  type ReplacePermissionsBody,
  type RoleDetail,
  type RolePermission,
  type RoleSummary,
  type RoleUsersQuery,
} from './roles.schema.js';

export const SUPER_ADMIN = 'super_admin';

// Order permissions as in docs/schema.sql (grouped by module).
const permissionOrder = (code: string) => {
  const i = (PERMISSIONS as readonly string[]).indexOf(code);
  return i === -1 ? Number.MAX_SAFE_INTEGER : i;
};

function toSummary(role: RoleRow): RoleSummary {
  return {
    id: role.id,
    name: role.name,
    slug: role.slug,
    description: role.description,
    is_system: role.is_system,
    applies_to: role.applies_to,
    sort_order: role.sort_order,
    user_count: role._count.user_roles,
    permission_count: role._count.role_permissions,
    created_at: role.created_at.toISOString(),
    updated_at: role.updated_at.toISOString(),
  };
}

function toDetail(role: RoleWithPermissionsRow): RoleDetail {
  const permissions: RolePermission[] = role.role_permissions
    .filter((rp) => isScope(rp.scope))
    .map((rp) => ({
      code: rp.permissions.code,
      module: rp.permissions.module,
      action: rp.permissions.action,
      scope: rp.scope as Scope,
      is_sensitive: rp.permissions.is_sensitive,
    }))
    .sort((a, b) => permissionOrder(a.code) - permissionOrder(b.code));
  return { ...toSummary(role), permissions };
}

/** What the audit log keeps for a role's permissions. */
const grantList = (role: RoleDetail) =>
  role.permissions.map((p) => ({ permission: p.code, scope: p.scope }));

async function loadRole(roleId: string): Promise<RoleWithPermissionsRow> {
  const role = await rolesRepository.findRole(roleId);
  if (!role) throw new NotFoundError('Role not found');
  return role;
}

function escalationDenied(denied: ReturnType<typeof findUngrantable>): AppError {
  return new AppError(
    403,
    'ESCALATION_DENIED',
    'You cannot grant permissions you do not hold yourself (or with a wider scope than yours)',
    { permissions: denied },
  );
}

async function assertNameAvailable(name?: string, slug?: string, excludeId?: string) {
  const clash = await rolesRepository.findClash(name, slug, excludeId);
  if (clash) {
    throw new ConflictError('A role with this name or slug already exists', {
      name: clash.name,
      slug: clash.slug,
    });
  }
}

function conflictOnDuplicate(err: unknown): never {
  if (isUniqueViolation(err))
    throw new ConflictError('A role with this name or slug already exists');
  throw err;
}

export const rolesService = {
  /* ---- Reads ---- */

  async permissionCatalogue(): Promise<PermissionCatalogue> {
    const rows = await rolesRepository.listPermissions();
    rows.sort((a, b) => permissionOrder(a.code) - permissionOrder(b.code));
    const modules = new Map<string, PermissionCatalogue['results'][number]['permissions']>();
    for (const p of rows) {
      const list = modules.get(p.module) ?? [];
      list.push({
        id: p.id,
        code: p.code,
        action: p.action,
        description: p.description,
        is_sensitive: p.is_sensitive,
      });
      modules.set(p.module, list);
    }
    return {
      results: [...modules.entries()].map(([module, permissions]) => ({ module, permissions })),
    };
  },

  async listRoles(query: ListRolesQuery, url: string): Promise<Page<RoleSummary>> {
    const { rows, count } = await rolesRepository.listRoles({
      q: query.q,
      appliesTo: query.applies_to,
      orderBy: orderByArgs(query.sort),
      ...pageArgs(query),
    });
    return buildPage(rows.map(toSummary), count, query, url);
  },

  async getRole(roleId: string): Promise<RoleDetail> {
    return toDetail(await loadRole(roleId));
  },

  async listRoleUsers(roleId: string, query: RoleUsersQuery, url: string) {
    await loadRole(roleId);
    const orderBy = query.sort.map(({ field, direction }) =>
      field === 'full_name'
        ? { users_user_roles_user_idTousers: { full_name: direction } }
        : { [field]: direction },
    );
    const { rows, count } = await rolesRepository.listRoleUsers({
      roleId,
      q: query.q,
      orderBy,
      ...pageArgs(query),
    });
    const results = rows.map((r) => ({
      id: r.users_user_roles_user_idTousers.id,
      full_name: r.users_user_roles_user_idTousers.full_name,
      email: r.users_user_roles_user_idTousers.email,
      phone: r.users_user_roles_user_idTousers.phone,
      user_type: r.users_user_roles_user_idTousers.user_type,
      status: r.users_user_roles_user_idTousers.status,
      assigned_at: r.assigned_at.toISOString(),
      assigned_by: r.assigned_by,
      expires_at: r.expires_at?.toISOString() ?? null,
    }));
    return buildPage(results, count, query, url);
  },

  /** Used by the duplicate route to decide whether re-authentication is needed. */
  async roleHasSensitivePermissions(roleId: string): Promise<boolean> {
    const role = await rolesRepository.findRole(roleId).catch(() => null);
    return Boolean(role?.role_permissions.some((rp) => rp.permissions.is_sensitive));
  },

  /* ---- Changes (each writes one audit_logs row in the same transaction) ---- */

  async createRole(body: CreateRoleBody, context: AuditContext): Promise<RoleDetail> {
    const slug = slugFromName(body.name);
    if (!slug) throw new ValidationError('The name must contain letters or digits');
    await assertNameAvailable(body.name, slug);

    try {
      return await rolesRepository.transaction(async (tx) => {
        const id = await rolesRepository.createRole(tx, {
          name: body.name,
          slug,
          description: body.description ?? null,
          appliesTo: body.applies_to,
          sortOrder: await rolesRepository.nextSortOrder(tx),
        });
        const created = toDetail((await rolesRepository.findRole(id, tx))!);
        await auditService.log({
          action: 'role.create',
          entityType: 'role',
          entityId: id,
          before: null,
          after: created,
          context,
          tx,
        });
        return created;
      });
    } catch (err) {
      conflictOnDuplicate(err);
    }
  },

  async updateRole(roleId: string, body: PatchRoleBody, context: AuditContext) {
    const role = await loadRole(roleId);

    if (role.is_system) {
      const renamed = body.name !== undefined && body.name !== role.name;
      const reslugged = body.slug !== undefined && body.slug !== role.slug;
      const retargeted = body.applies_to !== undefined && body.applies_to !== role.applies_to;
      if (renamed || reslugged || retargeted) {
        throw new ConflictError(
          'System roles can only have their description changed (not name, slug or applies_to)',
          { role: role.slug },
        );
      }
    }
    await assertNameAvailable(
      body.name !== role.name ? body.name : undefined,
      body.slug !== role.slug ? body.slug : undefined,
      roleId,
    );

    const before = toDetail(role);
    try {
      const after = await rolesRepository.transaction(async (tx) => {
        await rolesRepository.updateRole(tx, roleId, {
          ...(body.name !== undefined && { name: body.name }),
          ...(body.slug !== undefined && { slug: body.slug }),
          ...(body.description !== undefined && { description: body.description }),
          ...(body.applies_to !== undefined && { applies_to: body.applies_to }),
        });
        const updated = toDetail((await rolesRepository.findRole(roleId, tx))!);
        const pick = (r: RoleDetail) => ({
          name: r.name,
          slug: r.slug,
          description: r.description,
          applies_to: r.applies_to,
        });
        await auditService.log({
          action: 'role.update',
          entityType: 'role',
          entityId: roleId,
          before: pick(before),
          after: pick(updated),
          context,
          tx,
        });
        return updated;
      });
      return after;
    } catch (err) {
      conflictOnDuplicate(err);
    }
  },

  async deleteRole(roleId: string, context: AuditContext): Promise<void> {
    const role = await loadRole(roleId);
    if (role.is_system) {
      throw new ConflictError('System roles cannot be deleted', { role: role.slug });
    }
    const assignments = await rolesRepository.countAssignments(roleId);
    if (assignments > 0) {
      throw new AppError(
        409,
        'ROLE_IN_USE',
        'This role is assigned to users; remove it from them first',
        {
          user_count: assignments,
        },
      );
    }

    await rolesRepository.transaction(async (tx) => {
      await rolesRepository.deleteRole(tx, roleId);
      await auditService.log({
        action: 'role.delete',
        entityType: 'role',
        entityId: roleId,
        before: toDetail(role),
        after: null,
        context,
        tx,
      });
    });
  },

  /**
   * Replaces the role's whole permission list. Re-authentication for sensitive permissions
   * is enforced by the route (require-reauth) before this runs.
   */
  async replacePermissions(
    actor: AuthUser,
    roleId: string,
    body: ReplacePermissionsBody,
    context: AuditContext,
  ): Promise<RoleDetail> {
    const role = await loadRole(roleId);
    if (role.slug === SUPER_ADMIN) {
      throw new AppError(
        403,
        'ROLE_LOCKED',
        "The Super Admin role's permissions cannot be changed",
      );
    }

    // Every code must exist in the permissions table.
    const codes = body.permissions.map((p) => p.permission);
    const known = await rolesRepository.findPermissionsByCodes(codes);
    const idByCode = new Map(known.map((p) => [p.code, p.id]));
    const unknown = codes.filter((code) => !idByCode.has(code));
    if (unknown.length) {
      throw new ValidationError('Unknown permission codes', {
        issues: unknown.map((code) => ({
          path: 'permissions',
          code: 'invalid_value',
          message: `Unknown permission "${code}"`,
        })),
      });
    }

    // Escalation rule 1: what is new to the role, or wider than before, must be within the
    // actor's own permissions. Permissions the role keeps unchanged are not being granted.
    const before = toDetail(role);
    const current = new Map(before.permissions.map((p) => [p.code, p.scope]));
    const granted = body.permissions.filter((p) => {
      const existing = current.get(p.permission);
      return !existing || !scopeCovers(existing, p.scope);
    });
    const denied = findUngrantable(actor, granted);
    if (denied.length) throw escalationDenied(denied);

    const after = await rolesRepository.transaction(async (tx) => {
      await rolesRepository.replaceRolePermissions(
        tx,
        roleId,
        body.permissions.map((p) => ({
          permissionId: idByCode.get(p.permission)!,
          scope: p.scope,
        })),
      );
      const updated = toDetail((await rolesRepository.findRole(roleId, tx))!);
      await auditService.log({
        action: 'role.permissions.replace',
        entityType: 'role',
        entityId: roleId,
        before: grantList(before),
        after: grantList(updated),
        context,
        tx,
      });
      return updated;
    });

    // Everyone holding the role sees the change on their next request.
    invalidateUsersPermissions(await rolesRepository.holderIds(roleId));
    return after;
  },

  async duplicateRole(
    actor: AuthUser,
    roleId: string,
    body: DuplicateRoleBody,
    context: AuditContext,
  ): Promise<RoleDetail> {
    const source = toDetail(await loadRole(roleId));
    const slug = slugFromName(body.name);
    if (!slug) throw new ValidationError('The name must contain letters or digits');
    await assertNameAvailable(body.name, slug);

    // Copying permissions into a new role grants all of them.
    const denied = findUngrantable(actor, grantList(source));
    if (denied.length) throw escalationDenied(denied);

    try {
      return await rolesRepository.transaction(async (tx) => {
        const id = await rolesRepository.createRole(tx, {
          name: body.name,
          slug,
          description: body.description ?? source.description,
          appliesTo: source.applies_to,
          sortOrder: await rolesRepository.nextSortOrder(tx),
        });
        const known = await rolesRepository.findPermissionsByCodes(
          source.permissions.map((p) => p.code),
        );
        const idByCode = new Map(known.map((p) => [p.code, p.id]));
        await rolesRepository.replaceRolePermissions(
          tx,
          id,
          source.permissions.map((p) => ({ permissionId: idByCode.get(p.code)!, scope: p.scope })),
        );
        const created = toDetail((await rolesRepository.findRole(id, tx))!);
        await auditService.log({
          action: 'role.duplicate',
          entityType: 'role',
          entityId: id,
          before: null,
          after: { ...created, duplicated_from: { id: source.id, slug: source.slug } },
          context,
          tx,
        });
        return created;
      });
    } catch (err) {
      conflictOnDuplicate(err);
    }
  },
};
