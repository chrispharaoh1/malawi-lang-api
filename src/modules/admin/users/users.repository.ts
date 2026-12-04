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

/* ---- Staff and linguist accounts ---- */

type Tx = Prisma.TransactionClient;

/** Open work of an assignee (for counts and the suspend answer). */
export const OPEN_TASK_STATUSES = ['queued', 'in_progress', 'submitted', 'returned'];

const activeRoles = (now: Date) => ({
  where: { OR: [{ expires_at: null }, { expires_at: { gt: now } }] },
  select: { expires_at: true, roles: { select: { id: true, slug: true, name: true } } },
  orderBy: { roles: { sort_order: 'asc' as const } },
});

const skillsSelect = {
  select: {
    level: true,
    rate_override: true,
    services: { select: { code: true, name: true } },
    languages: { select: { code: true, name: true } },
  },
  orderBy: [{ services: { sort_order: 'asc' as const } }, { languages: { code: 'asc' as const } }],
};

/** Never password_hash, two_factor_secret_enc or google_sub. */
export const accountSelect = (now = new Date()) =>
  ({
    id: true,
    full_name: true,
    email: true,
    phone: true,
    user_type: true,
    status: true,
    language: true,
    email_verified_at: true,
    phone_verified_at: true,
    two_factor_enabled: true,
    last_login_at: true,
    created_at: true,
    updated_at: true,
    user_roles_user_roles_user_idTousers: activeRoles(now),
    linguist_profiles: {
      select: {
        tier: true,
        availability: true,
        bio: true,
        quality_score: true,
        on_time_rate: true,
        tasks_completed: true,
        nda_signed_at: true,
        contract_ref: true,
        joined_at: true,
        linguist_skills: skillsSelect,
      },
    },
  }) satisfies Prisma.usersSelect;
export type AccountRow = Prisma.usersGetPayload<{ select: ReturnType<typeof accountSelect> }>;

/** What officers (narrow users:view scope) see: linguists to pick as assignees. */
export const pickerSelect = {
  id: true,
  full_name: true,
  linguist_profiles: {
    select: { tier: true, availability: true, linguist_skills: skillsSelect },
  },
} satisfies Prisma.usersSelect;
export type PickerRow = Prisma.usersGetPayload<{ select: typeof pickerSelect }>;

export const userAccountsRepository = {
  transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    return prisma.$transaction(fn);
  },

  async listAccounts(args: {
    where: Prisma.usersWhereInput;
    orderBy: Prisma.usersOrderByWithRelationInput[];
    skip: number;
    take: number;
  }) {
    const [rows, count] = await Promise.all([
      prisma.users.findMany({ ...args, select: accountSelect() }),
      prisma.users.count({ where: args.where }),
    ]);
    return { rows, count };
  },

  async listPickers(args: {
    where: Prisma.usersWhereInput;
    orderBy: Prisma.usersOrderByWithRelationInput[];
    skip: number;
    take: number;
  }) {
    const [rows, count] = await Promise.all([
      prisma.users.findMany({ ...args, select: pickerSelect }),
      prisma.users.count({ where: args.where }),
    ]);
    return { rows, count };
  },

  findAccount(userId: string, where: Prisma.usersWhereInput, db: Tx | typeof prisma = prisma) {
    return db.users.findFirst({ where: { AND: [{ id: userId }, where] }, select: accountSelect() });
  },

  findPicker(userId: string, where: Prisma.usersWhereInput) {
    return prisma.users.findFirst({
      where: { AND: [{ id: userId }, where] },
      select: pickerSelect,
    });
  },

  /** Password set or not (an invited user who never accepted has none). */
  async hasPassword(userId: string): Promise<boolean> {
    const row = await prisma.users.findUnique({
      where: { id: userId },
      select: { password_hash: true },
    });
    return Boolean(row?.password_hash);
  },

  activeSessionCount(userId: string) {
    return prisma.user_sessions.count({
      where: { user_id: userId, revoked_at: null, expires_at: { gt: new Date() } },
    });
  },

  openTasks(userId: string) {
    return prisma.tasks.findMany({
      where: { assignee_id: userId, status: { in: OPEN_TASK_STATUSES } },
      orderBy: [{ due_at: 'asc' }, { created_at: 'asc' }],
      select: {
        id: true,
        reference: true,
        task_type: true,
        status: true,
        due_at: true,
        service_requests: { select: { id: true, reference: true } },
      },
    });
  },

  openTaskCount(userId: string) {
    return prisma.tasks.count({
      where: { assignee_id: userId, status: { in: OPEN_TASK_STATUSES } },
    });
  },

  /** Any account (even deleted) already using the email or phone. */
  findByEmailOrPhone(email: string | undefined, phone: string | undefined) {
    const or: Prisma.usersWhereInput[] = [
      ...(email ? [{ email: { equals: email, mode: 'insensitive' as const } }] : []),
      ...(phone ? [{ phone }] : []),
    ];
    if (!or.length) return Promise.resolve(null);
    return prisma.users.findFirst({ where: { OR: or }, select: { id: true } });
  },

  createUser(tx: Tx, data: Prisma.usersUncheckedCreateInput) {
    return tx.users.create({ data, select: { id: true } });
  },

  addRoles(tx: Tx, userId: string, roleIds: readonly string[], assignedBy: string) {
    return tx.user_roles.createMany({
      data: roleIds.map((roleId) => ({
        user_id: userId,
        role_id: roleId,
        assigned_by: assignedBy,
      })),
    });
  },

  createLinguistProfile(tx: Tx, userId: string) {
    // A new linguist stays "away" (not assignable) until staff set them "available".
    return tx.linguist_profiles.create({
      data: { user_id: userId, tier: 'standard', availability: 'away' },
      select: { id: true },
    });
  },

  updateUser(tx: Tx, userId: string, data: Prisma.usersUncheckedUpdateInput) {
    return tx.users.update({
      where: { id: userId },
      data: { ...data, updated_at: new Date() },
      select: { id: true },
    });
  },

  /** Ends every open session of the user; returns how many. */
  async revokeSessions(tx: Tx, userId: string): Promise<number> {
    const result = await tx.user_sessions.updateMany({
      where: { user_id: userId, revoked_at: null },
      data: { revoked_at: new Date(), updated_at: new Date() },
    });
    return result.count;
  },
};
