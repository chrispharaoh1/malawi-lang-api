import { Prisma } from '@prisma/client';
import { prisma } from '../../../lib/prisma.js';

const assignmentSelect = {
  role_id: true,
  assigned_at: true,
  assigned_by: true,
  expires_at: true,
  roles: { select: { id: true, slug: true, name: true } },
} satisfies Prisma.user_rolesSelect;

export type AssignmentRow = Prisma.user_rolesGetPayload<{ select: typeof assignmentSelect }>;

export const usersRepository = {
  transaction<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    return prisma.$transaction(fn);
  },

  findUser(userId: string) {
    return prisma.users.findUnique({
      where: { id: userId },
      select: { id: true, user_type: true, status: true, deleted_at: true },
    });
  },

  findAssignments(userId: string, db: Prisma.TransactionClient = prisma): Promise<AssignmentRow[]> {
    return db.user_roles.findMany({
      where: { user_id: userId },
      select: assignmentSelect,
      orderBy: { roles: { sort_order: 'asc' } },
    });
  },

  findRolesWithPermissions(roleIds: readonly string[]) {
    return prisma.roles.findMany({
      where: { id: { in: [...roleIds] } },
      select: {
        id: true,
        slug: true,
        applies_to: true,
        role_permissions: { select: { scope: true, permissions: { select: { code: true } } } },
      },
    });
  },

  /**
   * Locks the super_admin role row until the transaction ends, so two concurrent requests
   * cannot both remove "the other" last Super Admin.
   */
  async lockSuperAdminRole(tx: Prisma.TransactionClient): Promise<void> {
    await tx.$queryRaw(Prisma.sql`SELECT id FROM roles WHERE slug = 'super_admin' FOR UPDATE`);
  },

  /** Active, non-deleted users holding an unexpired super_admin role, other than `excludeUserId`. */
  countOtherActiveSuperAdmins(tx: Prisma.TransactionClient, excludeUserId: string) {
    return tx.user_roles.count({
      where: {
        user_id: { not: excludeUserId },
        roles: { slug: 'super_admin' },
        OR: [{ expires_at: null }, { expires_at: { gt: new Date() } }],
        users_user_roles_user_idTousers: { status: 'active', deleted_at: null },
      },
    });
  },

  async replaceAssignments(
    tx: Prisma.TransactionClient,
    input: { userId: string; removeRoleIds: string[]; addRoleIds: string[]; assignedBy: string },
  ): Promise<void> {
    if (input.removeRoleIds.length) {
      await tx.user_roles.deleteMany({
        where: { user_id: input.userId, role_id: { in: input.removeRoleIds } },
      });
    }
    if (input.addRoleIds.length) {
      await tx.user_roles.createMany({
        data: input.addRoleIds.map((roleId) => ({
          user_id: input.userId,
          role_id: roleId,
          assigned_by: input.assignedBy,
        })),
      });
    }
  },
};
