import type { Prisma } from '@prisma/client';
import { prisma } from '../../../lib/prisma.js';

/** Assignments that count as "holding" a role: not expired. */
const activeAssignment = (): Prisma.user_rolesWhereInput => ({
  OR: [{ expires_at: null }, { expires_at: { gt: new Date() } }],
});

const roleSelect = (now = activeAssignment()) =>
  ({
    id: true,
    name: true,
    slug: true,
    description: true,
    is_system: true,
    applies_to: true,
    sort_order: true,
    created_at: true,
    updated_at: true,
    _count: { select: { role_permissions: true, user_roles: { where: now } } },
  }) satisfies Prisma.rolesSelect;

export type RoleRow = Prisma.rolesGetPayload<{ select: ReturnType<typeof roleSelect> }>;

const roleWithPermissionsSelect = () =>
  ({
    ...roleSelect(),
    role_permissions: {
      select: {
        scope: true,
        permissions: {
          select: { id: true, code: true, module: true, action: true, is_sensitive: true },
        },
      },
    },
  }) satisfies Prisma.rolesSelect;

export type RoleWithPermissionsRow = Prisma.rolesGetPayload<{
  select: ReturnType<typeof roleWithPermissionsSelect>;
}>;

export const rolesRepository = {
  /** Runs `fn` in one transaction (the change and its audit entry commit together). */
  transaction<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    return prisma.$transaction(fn);
  },

  listPermissions() {
    return prisma.permissions.findMany({
      select: {
        id: true,
        code: true,
        module: true,
        action: true,
        description: true,
        is_sensitive: true,
      },
    });
  },

  findPermissionsByCodes(codes: readonly string[]) {
    return prisma.permissions.findMany({
      where: { code: { in: [...codes] } },
      select: { id: true, code: true, is_sensitive: true },
    });
  },

  async listRoles(input: {
    q?: string;
    appliesTo?: string;
    orderBy: Prisma.rolesOrderByWithRelationInput[];
    skip: number;
    take: number;
  }): Promise<{ rows: RoleRow[]; count: number }> {
    const where: Prisma.rolesWhereInput = {
      ...(input.appliesTo && { applies_to: input.appliesTo }),
      ...(input.q && {
        OR: [
          { name: { contains: input.q, mode: 'insensitive' } },
          { slug: { contains: input.q, mode: 'insensitive' } },
          { description: { contains: input.q, mode: 'insensitive' } },
        ],
      }),
    };
    const [rows, count] = await Promise.all([
      prisma.roles.findMany({
        where,
        select: roleSelect(),
        orderBy: input.orderBy,
        skip: input.skip,
        take: input.take,
      }),
      prisma.roles.count({ where }),
    ]);
    return { rows, count };
  },

  findRole(
    roleId: string,
    db: Prisma.TransactionClient = prisma,
  ): Promise<RoleWithPermissionsRow | null> {
    return db.roles.findUnique({ where: { id: roleId }, select: roleWithPermissionsSelect() });
  },

  /** Another role already using this name or slug (case-insensitive), if any. */
  findClash(name: string | undefined, slug: string | undefined, excludeId?: string) {
    const or: Prisma.rolesWhereInput[] = [];
    if (name) or.push({ name: { equals: name, mode: 'insensitive' } });
    if (slug) or.push({ slug: { equals: slug, mode: 'insensitive' } });
    if (!or.length) return Promise.resolve(null);
    return prisma.roles.findFirst({
      where: { OR: or, ...(excludeId && { id: { not: excludeId } }) },
      select: { id: true, name: true, slug: true },
    });
  },

  async nextSortOrder(tx: Prisma.TransactionClient): Promise<number> {
    const max = await tx.roles.aggregate({ _max: { sort_order: true } });
    return (max._max.sort_order ?? 0) + 1;
  },

  async createRole(
    tx: Prisma.TransactionClient,
    data: {
      name: string;
      slug: string;
      description: string | null;
      appliesTo: string;
      sortOrder: number;
    },
  ): Promise<string> {
    const role = await tx.roles.create({
      data: {
        name: data.name,
        slug: data.slug,
        description: data.description,
        applies_to: data.appliesTo,
        sort_order: data.sortOrder,
        is_system: false,
      },
      select: { id: true },
    });
    return role.id;
  },

  async updateRole(tx: Prisma.TransactionClient, roleId: string, data: Prisma.rolesUpdateInput) {
    await tx.roles.update({ where: { id: roleId }, data });
  },

  async deleteRole(tx: Prisma.TransactionClient, roleId: string) {
    // role_permissions rows go with it (ON DELETE CASCADE).
    await tx.roles.delete({ where: { id: roleId } });
  },

  /** Every user_roles row for the role, expired or not (any row blocks deletion). */
  countAssignments(roleId: string): Promise<number> {
    return prisma.user_roles.count({ where: { role_id: roleId } });
  },

  /** Users holding the role, for permission cache invalidation. */
  async holderIds(roleId: string): Promise<string[]> {
    const rows = await prisma.user_roles.findMany({
      where: { role_id: roleId },
      select: { user_id: true },
    });
    return rows.map((r) => r.user_id);
  },

  async replaceRolePermissions(
    tx: Prisma.TransactionClient,
    roleId: string,
    grants: readonly { permissionId: string; scope: string }[],
  ) {
    await tx.role_permissions.deleteMany({ where: { role_id: roleId } });
    if (grants.length) {
      await tx.role_permissions.createMany({
        data: grants.map((g) => ({
          role_id: roleId,
          permission_id: g.permissionId,
          scope: g.scope,
        })),
      });
    }
  },

  async listRoleUsers(input: {
    roleId: string;
    q?: string;
    orderBy: Prisma.user_rolesOrderByWithRelationInput[];
    skip: number;
    take: number;
  }) {
    const where: Prisma.user_rolesWhereInput = {
      role_id: input.roleId,
      ...(input.q && {
        users_user_roles_user_idTousers: {
          OR: [
            { full_name: { contains: input.q, mode: 'insensitive' } },
            { email: { contains: input.q, mode: 'insensitive' } },
          ],
        },
      }),
    };
    const [rows, count] = await Promise.all([
      prisma.user_roles.findMany({
        where,
        select: {
          assigned_at: true,
          assigned_by: true,
          expires_at: true,
          users_user_roles_user_idTousers: {
            select: {
              id: true,
              full_name: true,
              email: true,
              phone: true,
              user_type: true,
              status: true,
            },
          },
        },
        orderBy: input.orderBy,
        skip: input.skip,
        take: input.take,
      }),
      prisma.user_roles.count({ where }),
    ]);
    return { rows, count };
  },
};
