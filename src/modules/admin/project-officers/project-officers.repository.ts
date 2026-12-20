import type { Prisma } from '@prisma/client';
import { prisma } from '../../../lib/prisma.js';
import { VIEW_ALL_PROJECTS } from '../../../services/admin-scope.js';

type Tx = Prisma.TransactionClient;
type Db = Tx | typeof prisma;

const person = { select: { id: true, full_name: true, email: true } } as const;

export const projectOfficerSelect = {
  project_id: true,
  user_id: true,
  assigned_at: true,
  users_project_officers_user_idTousers: { select: { ...person.select, status: true } },
  users_project_officers_assigned_byTousers: person,
} satisfies Prisma.project_officersSelect;
export type ProjectOfficerRow = Prisma.project_officersGetPayload<{
  select: typeof projectOfficerSelect;
}>;

/** A role assignment that has not expired (as v_user_permissions). */
const activeRole = (now: Date, code: string): Prisma.user_rolesWhereInput => ({
  OR: [{ expires_at: null }, { expires_at: { gt: now } }],
  roles: { role_permissions: { some: { permissions: { code } } } },
});

/**
 * Staff who can be made responsible for a project: active staff accounts holding requests:view
 * and not projects:view_all (those already see every project).
 */
export function assignableOfficerWhere(now = new Date()): Prisma.usersWhereInput {
  return {
    user_type: 'staff',
    status: 'active',
    deleted_at: null,
    AND: [
      { user_roles_user_roles_user_idTousers: { some: activeRole(now, 'requests:view') } },
      {
        NOT: { user_roles_user_roles_user_idTousers: { some: activeRole(now, VIEW_ALL_PROJECTS) } },
      },
    ],
  };
}

export const projectOfficersRepository = {
  transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    return prisma.$transaction(fn);
  },

  list(projectId: string, db: Db = prisma) {
    return db.project_officers.findMany({
      where: { project_id: projectId },
      orderBy: [{ assigned_at: 'asc' }, { user_id: 'asc' }],
      select: projectOfficerSelect,
    });
  },

  find(projectId: string, userId: string, db: Db = prisma) {
    return db.project_officers.findUnique({
      where: { project_id_user_id: { project_id: projectId, user_id: userId } },
      select: projectOfficerSelect,
    });
  },

  /** Adds the officer; false when they already were on the project. */
  async add(tx: Tx, projectId: string, userId: string, assignedBy: string | null) {
    const { count } = await tx.project_officers.createMany({
      data: [{ project_id: projectId, user_id: userId, assigned_by: assignedBy }],
      skipDuplicates: true,
    });
    return count === 1;
  },

  async remove(tx: Tx, projectId: string, userId: string) {
    const { count } = await tx.project_officers.deleteMany({
      where: { project_id: projectId, user_id: userId },
    });
    return count === 1;
  },

  /** The project's single responsible officer (projects.assigned_officer_id), when empty. */
  setLeadIfEmpty(tx: Tx, projectId: string, userId: string) {
    return tx.projects.updateMany({
      where: { id: projectId, assigned_officer_id: null },
      data: { assigned_officer_id: userId, updated_at: new Date() },
    });
  },

  /**
   * After an officer is removed: projects.assigned_officer_id passes to the longest-serving
   * remaining officer (or null), and the project's requests no longer name them.
   */
  async clearLead(tx: Tx, projectId: string, userId: string) {
    const next = await tx.project_officers.findFirst({
      where: { project_id: projectId },
      orderBy: [{ assigned_at: 'asc' }, { user_id: 'asc' }],
      select: { user_id: true },
    });
    await tx.projects.updateMany({
      where: { id: projectId, assigned_officer_id: userId },
      data: { assigned_officer_id: next?.user_id ?? null, updated_at: new Date() },
    });
    await tx.service_requests.updateMany({
      where: { project_id: projectId, assigned_officer_id: userId },
      data: { assigned_officer_id: null, updated_at: new Date() },
    });
  },

  /** Whether the user still has a task in the project (then they keep access). */
  async hasTaskInProject(projectId: string, userId: string, db: Db = prisma) {
    const row = await db.tasks.findFirst({
      where: { assignee_id: userId, service_requests: { project_id: projectId } },
      select: { id: true },
    });
    return row !== null;
  },

  /** Removes the user from the project's conversation. */
  leaveProjectConversation(tx: Tx, projectId: string, userId: string) {
    return tx.conversation_participants.deleteMany({
      where: {
        user_id: userId,
        conversations: { project_id: projectId, conversation_type: 'project' },
      },
    });
  },

  findProject(projectId: string, scope: Prisma.projectsWhereInput) {
    return prisma.projects.findFirst({
      where: { AND: [{ id: projectId, deleted_at: null }, scope] },
      select: {
        id: true,
        reference: true,
        title: true,
        status: true,
        client_user_id: true,
        organisation_id: true,
        assigned_officer_id: true,
      },
    });
  },

  findUser(userId: string) {
    return prisma.users.findUnique({
      where: { id: userId },
      select: {
        id: true,
        full_name: true,
        email: true,
        user_type: true,
        status: true,
        deleted_at: true,
      },
    });
  },

  async listAvailable(args: {
    where: Prisma.usersWhereInput;
    orderBy: Prisma.usersOrderByWithRelationInput[];
    skip: number;
    take: number;
    projectId: string | null;
  }) {
    const [rows, count] = await Promise.all([
      prisma.users.findMany({
        where: args.where,
        orderBy: args.orderBy,
        skip: args.skip,
        take: args.take,
        select: {
          id: true,
          full_name: true,
          email: true,
          user_roles_user_roles_user_idTousers: {
            where: { OR: [{ expires_at: null }, { expires_at: { gt: new Date() } }] },
            select: { roles: { select: { slug: true, name: true } } },
          },
          project_officers_project_officers_user_idTousers: {
            where: { project_id: args.projectId ?? undefined },
            select: { project_id: true },
            take: args.projectId ? 1 : 0,
          },
          _count: { select: { project_officers_project_officers_user_idTousers: true } },
        },
      }),
      prisma.users.count({ where: args.where }),
    ]);
    return { rows, count };
  },
};
