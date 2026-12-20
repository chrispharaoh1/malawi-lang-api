import type { Prisma } from '@prisma/client';
import { prisma } from '../../../lib/prisma.js';
import { OPEN_TASK_STATUSES } from '../users/users.repository.js';

type Tx = Prisma.TransactionClient;
type Db = Tx | typeof prisma;

const skillSelect = {
  id: true,
  service_id: true,
  language_id: true,
  level: true,
  rate_override: true,
  services: { select: { code: true, name: true } },
  languages: { select: { code: true, name: true } },
} satisfies Prisma.linguist_skillsSelect;

const profileSelect = {
  id: true,
  tier: true,
  availability: true,
  bio: true,
  quality_score: true,
  on_time_rate: true,
  tasks_completed: true,
  nda_signed_at: true,
  contract_ref: true,
  joined_at: true,
  notes: true,
  updated_at: true,
  linguist_skills: {
    select: skillSelect,
    orderBy: [{ services: { sort_order: 'asc' } }, { languages: { code: 'asc' } }],
  },
} satisfies Prisma.linguist_profilesSelect;

export const linguistSelect = {
  id: true,
  full_name: true,
  email: true,
  phone: true,
  status: true,
  last_login_at: true,
  created_at: true,
  linguist_profiles: { select: profileSelect },
} satisfies Prisma.usersSelect;
export type LinguistRow = Prisma.usersGetPayload<{ select: typeof linguistSelect }>;
export type SkillRow = Prisma.linguist_skillsGetPayload<{ select: typeof skillSelect }>;

const taskSummarySelect = {
  id: true,
  reference: true,
  task_type: true,
  status: true,
  due_at: true,
  approved_at: true,
  updated_at: true,
  service_requests: {
    select: { id: true, reference: true, services: { select: { code: true, name: true } } },
  },
} satisfies Prisma.tasksSelect;

export const linguistsRepository = {
  transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    return prisma.$transaction(fn);
  },

  async list(args: {
    where: Prisma.usersWhereInput;
    orderBy: Prisma.usersOrderByWithRelationInput[];
    skip: number;
    take: number;
  }) {
    const [rows, count] = await Promise.all([
      prisma.users.findMany({ ...args, select: linguistSelect }),
      prisma.users.count({ where: args.where }),
    ]);
    return { rows, count };
  },

  /** The facts of a task that decide who can take it (suitable_for_task). */
  findTaskForMatching(taskId: string, scope: Prisma.tasksWhereInput = {}) {
    return prisma.tasks.findFirst({
      where: { AND: [{ id: taskId }, scope] },
      select: {
        id: true,
        task_type: true,
        service_requests: {
          select: {
            service_id: true,
            source_language_id: true,
            target_language_id: true,
            projects: { select: { is_confidential: true } },
          },
        },
      },
    });
  },

  /**
   * Active staff holding any of the permissions (any scope, roles not expired), through
   * v_user_permissions: the people a staff step can be given to.
   */
  async staffIdsWithAny(permissions: readonly string[]): Promise<string[]> {
    const rows = await prisma.$queryRaw<{ id: string }[]>`
      SELECT DISTINCT u.id
        FROM users u
        JOIN v_user_permissions p ON p.user_id = u.id
       WHERE p.permission = ANY(${[...permissions]}::text[])
         AND u.user_type = 'staff'
         AND u.status = 'active'
         AND u.deleted_at IS NULL`;
    return rows.map((r) => r.id);
  },

  /** Staff candidates for a staff step (suitable_for_task), by name. */
  staffCandidates(where: Prisma.usersWhereInput, take: number) {
    return prisma.users.findMany({
      where,
      orderBy: [{ full_name: 'asc' }],
      take,
      select: {
        id: true,
        full_name: true,
        email: true,
        phone: true,
        status: true,
        last_login_at: true,
        created_at: true,
        user_roles_user_roles_user_idTousers: {
          where: { OR: [{ expires_at: null }, { expires_at: { gt: new Date() } }] },
          select: { roles: { select: { slug: true, name: true } } },
        },
      },
    });
  },

  /** Open task counts for several assignees in one grouped query. */
  async openTaskCounts(userIds: readonly string[]): Promise<Map<string, number>> {
    if (!userIds.length) return new Map();
    const groups = await prisma.tasks.groupBy({
      by: ['assignee_id'],
      where: { assignee_id: { in: [...userIds] }, status: { in: OPEN_TASK_STATUSES } },
      _count: { _all: true },
    });
    return new Map(groups.map((g) => [g.assignee_id!, g._count._all]));
  },

  find(userId: string, where: Prisma.usersWhereInput, db: Db = prisma) {
    return db.users.findFirst({ where: { AND: [{ id: userId }, where] }, select: linguistSelect });
  },

  openTasks(userId: string) {
    return prisma.tasks.findMany({
      where: { assignee_id: userId, status: { in: OPEN_TASK_STATUSES } },
      orderBy: [{ due_at: 'asc' }, { created_at: 'asc' }],
      take: 100,
      select: taskSummarySelect,
    });
  },

  recentTasks(userId: string, take = 10) {
    return prisma.tasks.findMany({
      where: { assignee_id: userId, status: { in: ['approved', 'cancelled'] } },
      orderBy: { updated_at: 'desc' },
      take,
      select: taskSummarySelect,
    });
  },

  /** Internal notes about the person (entity_type "user"), newest first. */
  notes(userId: string, take = 20) {
    return prisma.internal_notes.findMany({
      where: { entity_type: 'user', entity_id: userId },
      orderBy: { created_at: 'desc' },
      take,
      select: {
        id: true,
        body: true,
        created_at: true,
        users: { select: { id: true, full_name: true } },
      },
    });
  },

  /** The profile id, creating an "away" profile for a linguist who has none yet. */
  async ensureProfile(tx: Tx, userId: string): Promise<string> {
    const row = await tx.linguist_profiles.upsert({
      where: { user_id: userId },
      create: { user_id: userId, availability: 'away' },
      update: {},
      select: { id: true },
    });
    return row.id;
  },

  updateProfile(tx: Tx, profileId: string, data: Prisma.linguist_profilesUncheckedUpdateInput) {
    return tx.linguist_profiles.update({
      where: { id: profileId },
      data: { ...data, updated_at: new Date() },
      select: { id: true },
    });
  },

  servicesByCode(codes: readonly string[]) {
    return prisma.services.findMany({
      where: { code: { in: [...codes] } },
      select: { id: true, code: true },
    });
  },

  languagesByCode(codes: readonly string[]) {
    return prisma.languages.findMany({
      where: { code: { in: [...codes] } },
      select: { id: true, code: true },
    });
  },

  skills(profileId: string, db: Db = prisma) {
    return db.linguist_skills.findMany({
      where: { linguist_id: profileId },
      select: skillSelect,
      orderBy: [{ services: { sort_order: 'asc' } }, { languages: { code: 'asc' } }],
    });
  },

  async replaceSkills(
    tx: Tx,
    profileId: string,
    skills: readonly {
      service_id: string;
      language_id: string;
      level: string;
      rate_override: string | null;
    }[],
  ): Promise<void> {
    await tx.linguist_skills.deleteMany({ where: { linguist_id: profileId } });
    if (skills.length) {
      await tx.linguist_skills.createMany({
        data: skills.map((s) => ({ linguist_id: profileId, ...s })),
      });
    }
  },

  /** Open tasks of the linguist for a service in a language (source or target). */
  openTasksFor(userId: string, serviceId: string, languageId: string) {
    return prisma.tasks.count({
      where: {
        assignee_id: userId,
        status: { in: OPEN_TASK_STATUSES },
        service_requests: {
          service_id: serviceId,
          OR: [{ source_language_id: languageId }, { target_language_id: languageId }],
        },
      },
    });
  },
};
