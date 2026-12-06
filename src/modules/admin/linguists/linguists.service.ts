import type { Prisma } from '@prisma/client';
import { formatDate } from '../../../common/dates.js';
import { NotFoundError, ValidationError } from '../../../common/errors.js';
import { buildPage, orderByArgs, pageArgs } from '../../../common/pagination.js';
import type { Scope } from '../../../config/permissions.js';
import { auditService, type AuditContext } from '../../../services/audit.service.js';
import { isStaffTaskType, TASK_LANGUAGE_SIDE, type TaskType } from '../../../config/pipelines.js';
import { formatUnitPrice } from '../../invoices/invoices.mapper.js';
import {
  linguistsRepository as repo,
  type LinguistRow,
  type SkillRow,
} from './linguists.repository.js';
import type {
  ListLinguistsQuery,
  PatchLinguistBody,
  ReplaceSkillsBody,
} from './linguists.schema.js';

/*
 * Admin > Linguists (API_Endpoints.md, Phase 1; permissions users:view and users:edit).
 * With a users:view scope narrower than "all" only active linguists are visible (the same
 * limit as /admin/users).
 * TODO(phase-2): GET /admin/linguists/{userId}/performance.
 */

/** Most candidates ranked for one task; more is not useful on an assignment screen. */
const MAX_RANKED = 500;

/**
 * Who can take the task: the rules of POST /admin/tasks/{id}/assign (checkAssignee in
 * admin/tasks/tasks.service.ts) as a query: an active linguist with a skill for the
 * request's service in the language the task type needs, not "away", and with a signed NDA
 * when the project is confidential.
 */
async function suitableFor(taskId: string): Promise<Prisma.usersWhereInput> {
  const task = await repo.findTaskForMatching(taskId);
  if (!task) throw new NotFoundError('Task not found');
  if (isStaffTaskType(task.task_type)) {
    throw new ValidationError('The request is not valid', {
      issues: [
        {
          path: 'suitable_for_task',
          code: 'invalid_value',
          message: `A ${task.task_type} task is done by staff, not a linguist`,
        },
      ],
    });
  }
  const request = task.service_requests;
  const side = TASK_LANGUAGE_SIDE[task.task_type as TaskType];
  const languages = [
    ...(side !== 'target' ? [request.source_language_id] : []),
    ...(side !== 'source' ? [request.target_language_id] : []),
  ].filter((id): id is string => Boolean(id));
  return {
    status: 'active',
    linguist_profiles: {
      availability: { not: 'away' },
      ...(request.projects.is_confidential && { nda_signed_at: { not: null } }),
      linguist_skills: { some: { service_id: request.service_id, language_id: { in: languages } } },
    },
  };
}

/** suitable_for_task: available before busy, then the fewest open tasks, then by name. */
async function rankedPage(where: Prisma.usersWhereInput, query: ListLinguistsQuery, url: string) {
  const { rows, count } = await repo.list({
    where,
    orderBy: [{ full_name: 'asc' }],
    skip: 0,
    take: MAX_RANKED,
  });
  const open = await repo.openTaskCounts(rows.map((r) => r.id));
  const busy = (r: LinguistRow) => (r.linguist_profiles?.availability === 'busy' ? 1 : 0);
  const ranked = [...rows].sort(
    (a, b) => busy(a) - busy(b) || (open.get(a.id) ?? 0) - (open.get(b.id) ?? 0),
  );
  const { skip, take } = pageArgs(query);
  return buildPage(
    ranked.slice(skip, skip + take).map((r, i) => ({
      ...toLinguist(r, open.get(r.id) ?? 0),
      suitability: {
        rank: skip + i + 1,
        warnings: busy(r) ? ['LINGUIST_BUSY'] : [],
      },
    })),
    Math.min(count, MAX_RANKED),
    query,
    url,
  );
}

function linguistsWhere(scope: Scope): Prisma.usersWhereInput {
  return {
    user_type: 'linguist',
    deleted_at: null,
    ...(scope === 'all' ? { status: { not: 'deleted' } } : { status: 'active' }),
  };
}

const toSkill = (s: SkillRow) => ({
  service: s.services,
  language: s.languages,
  level: s.level,
  rate_override: s.rate_override === null ? null : formatUnitPrice(s.rate_override),
});

function toLinguist(row: LinguistRow, openTasks: number) {
  const profile = row.linguist_profiles;
  return {
    id: row.id,
    full_name: row.full_name,
    email: row.email,
    phone: row.phone,
    status: row.status,
    tier: profile?.tier ?? null,
    availability: profile?.availability ?? null,
    quality_score: profile ? profile.quality_score.toFixed(2) : null,
    on_time_rate: profile ? profile.on_time_rate.toFixed(2) : null,
    tasks_completed: profile?.tasks_completed ?? 0,
    open_tasks: openTasks,
    nda_signed: Boolean(profile?.nda_signed_at),
    skills: (profile?.linguist_skills ?? []).map(toSkill),
    last_login_at: row.last_login_at,
    created_at: row.created_at,
  };
}

type TaskSummary = Awaited<ReturnType<typeof repo.openTasks>>[number];
const toTaskSummary = (t: TaskSummary) => ({
  id: t.id,
  reference: t.reference,
  task_type: t.task_type,
  status: t.status,
  due_at: t.due_at,
  approved_at: t.approved_at,
  request: {
    id: t.service_requests.id,
    reference: t.service_requests.reference,
    service: t.service_requests.services,
  },
});

const profileAudit = (row: LinguistRow) => {
  const p = row.linguist_profiles;
  return p
    ? {
        tier: p.tier,
        availability: p.availability,
        bio: p.bio,
        notes: p.notes,
        nda_signed_at: p.nda_signed_at,
        contract_ref: p.contract_ref,
      }
    : null;
};

const skillKey = (s: { service_id: string; language_id: string }) =>
  `${s.service_id}/${s.language_id}`;

export const adminLinguistsService = {
  async list(scope: Scope, query: ListLinguistsQuery, url: string) {
    const suitable = query.suitable_for_task ? await suitableFor(query.suitable_for_task) : null;
    const contains = query.q ? { contains: query.q, mode: 'insensitive' as const } : undefined;
    const skill =
      query.service || query.language
        ? {
            linguist_skills: {
              some: {
                ...(query.service && { services: { code: query.service } }),
                ...(query.language && { languages: { code: query.language } }),
              },
            },
          }
        : {};
    const profile = {
      ...(query.tier && { tier: query.tier }),
      ...(query.availability && { availability: query.availability }),
      ...skill,
    };
    const where: Prisma.usersWhereInput = {
      AND: [
        linguistsWhere(scope),
        ...(Object.keys(profile).length ? [{ linguist_profiles: profile }] : []),
        ...(suitable ? [suitable] : []),
        ...(contains
          ? [{ OR: [{ full_name: contains }, { email: contains }, { phone: contains }] }]
          : []),
      ],
    };
    const orderBy = orderByArgs<Prisma.usersOrderByWithRelationInput>(query.sort);
    if (suitable) return rankedPage(where, query, url);
    const { rows, count } = await repo.list({ where, orderBy, ...pageArgs(query) });
    const open = await repo.openTaskCounts(rows.map((r) => r.id));
    return buildPage(
      rows.map((r) => toLinguist(r, open.get(r.id) ?? 0)),
      count,
      query,
      url,
    );
  },

  async load(scope: Scope, userId: string): Promise<LinguistRow> {
    const row = await repo.find(userId, linguistsWhere(scope));
    if (!row) throw new NotFoundError('Linguist not found');
    return row;
  },

  async get(scope: Scope, userId: string) {
    const row = await this.load(scope, userId);
    const [openTasks, recentTasks, notes] = await Promise.all([
      repo.openTasks(row.id),
      repo.recentTasks(row.id),
      repo.notes(row.id),
    ]);
    const profile = row.linguist_profiles;
    return {
      ...toLinguist(row, openTasks.length),
      profile: profile
        ? {
            bio: profile.bio,
            notes: profile.notes,
            nda_signed_at: profile.nda_signed_at,
            contract_ref: profile.contract_ref,
            joined_at: formatDate(profile.joined_at),
          }
        : null,
      open_task_list: openTasks.map(toTaskSummary),
      recent_tasks: recentTasks.map(toTaskSummary),
      internal_notes: notes.map((n) => ({
        id: n.id,
        body: n.body,
        author: n.users,
        created_at: n.created_at,
      })),
    };
  },

  /** Tier, availability, bio, notes, NDA date and contract reference. */
  async update(scope: Scope, userId: string, body: PatchLinguistBody, context: AuditContext) {
    const row = await this.load(scope, userId);
    await repo.transaction(async (tx) => {
      const profileId = await repo.ensureProfile(tx, row.id);
      await repo.updateProfile(tx, profileId, body);
      const after = await repo.find(row.id, {}, tx);
      await auditService.log({
        action: 'linguist.update',
        entityType: 'user',
        entityId: row.id,
        before: profileAudit(row),
        after: profileAudit(after!),
        context,
        tx,
      });
    });
    return this.get(scope, row.id);
  },

  /**
   * Replaces the full list of skills in one transaction. Codes must exist. Removing a skill
   * the linguist still has open tasks for is allowed, with a warning per skill.
   */
  async replaceSkills(
    scope: Scope,
    userId: string,
    body: ReplaceSkillsBody,
    context: AuditContext,
  ) {
    const row = await this.load(scope, userId);
    const [services, languages] = await Promise.all([
      repo.servicesByCode([...new Set(body.skills.map((s) => s.service_code))]),
      repo.languagesByCode([...new Set(body.skills.map((s) => s.language_code))]),
    ]);
    const serviceId = new Map(services.map((s) => [s.code, s.id]));
    const languageId = new Map(languages.map((l) => [l.code, l.id]));
    const issues = body.skills.flatMap((s, i) => [
      ...(serviceId.has(s.service_code)
        ? []
        : [
            {
              path: `skills.${i}.service_code`,
              code: 'invalid_value',
              message: `Unknown service "${s.service_code}"`,
            },
          ]),
      ...(languageId.has(s.language_code)
        ? []
        : [
            {
              path: `skills.${i}.language_code`,
              code: 'invalid_value',
              message: `Unknown language "${s.language_code}"`,
            },
          ]),
    ]);
    if (issues.length) throw new ValidationError('Unknown service or language codes', { issues });

    const wanted = body.skills.map((s) => ({
      service_id: serviceId.get(s.service_code)!,
      language_id: languageId.get(s.language_code)!,
      level: s.level,
      rate_override: s.rate_override ?? null,
    }));
    const before = row.linguist_profiles?.linguist_skills ?? [];
    const keep = new Set(wanted.map(skillKey));
    const removed = before.filter((s) => !keep.has(skillKey(s)));

    const skills = await repo.transaction(async (tx) => {
      const profileId = await repo.ensureProfile(tx, row.id);
      await repo.replaceSkills(tx, profileId, wanted);
      const after = await repo.skills(profileId, tx);
      const short = (list: SkillRow[]) =>
        list.map((s) => ({
          service: s.services.code,
          language: s.languages.code,
          level: s.level,
          rate_override: s.rate_override?.toString() ?? null,
        }));
      await auditService.log({
        action: 'linguist.skills_replace',
        entityType: 'user',
        entityId: row.id,
        before: { skills: short(before) },
        after: { skills: short(after) },
        context,
        tx,
      });
      return after;
    });

    const warnings = [];
    for (const skill of removed) {
      const open = await repo.openTasksFor(row.id, skill.service_id, skill.language_id);
      if (open > 0) {
        warnings.push({
          code: 'SKILL_REMOVED_WITH_OPEN_TASKS',
          message: `${row.full_name} still has ${open} open ${skill.services.name} task(s) in ${skill.languages.name}; reassign them if needed`,
          service: skill.services.code,
          language: skill.languages.code,
          open_tasks: open,
        });
      }
    }
    return { user_id: row.id, skills: skills.map(toSkill), warnings };
  },
};
