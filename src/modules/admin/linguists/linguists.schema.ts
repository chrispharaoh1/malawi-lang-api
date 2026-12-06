import { z } from 'zod';
import { pageQuerySchema, sortParam } from '../../../common/pagination.js';

/* CHECK constraints of linguist_profiles and linguist_skills (docs/schema.sql). */
export const LINGUIST_TIERS = ['trainee', 'standard', 'senior', 'reviewer'] as const;
export const SKILL_LEVELS = LINGUIST_TIERS;
export const AVAILABILITY = ['available', 'busy', 'away'] as const;
export const MAX_SKILLS = 100;

const emptyToUndefined = (value: unknown) =>
  typeof value === 'string' && value.trim() === '' ? undefined : value;
const code = (what: string) =>
  z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z0-9_-]{1,30}$/, `Use a ${what} code`);

export const linguistIdParams = z.object({ userId: z.uuid('User id must be a UUID') });

export const listLinguistsQuery = pageQuerySchema
  .extend({
    service: z.preprocess(emptyToUndefined, code('service').optional()),
    language: z.preprocess(emptyToUndefined, code('language').optional()),
    tier: z.preprocess(emptyToUndefined, z.enum(LINGUIST_TIERS).optional()),
    availability: z.preprocess(emptyToUndefined, z.enum(AVAILABILITY).optional()),
    /**
     * Only linguists who can take this task (as POST /admin/tasks/{id}/assign checks), ranked:
     * available before busy, then fewest open tasks. `sort` is ignored when set.
     */
    suitable_for_task: z.preprocess(emptyToUndefined, z.uuid('Not a valid task id').optional()),
    sort: sortParam(['full_name', 'created_at'] as const, 'full_name'),
  })
  .strict();
export type ListLinguistsQuery = z.infer<typeof listLinguistsQuery>;

export const patchLinguistBody = z
  .object({
    tier: z.enum(LINGUIST_TIERS).optional(),
    availability: z.enum(AVAILABILITY).optional(),
    bio: z.string().trim().max(5000).nullable().optional(),
    notes: z.string().trim().max(5000).nullable().optional(),
    nda_signed_at: z.iso
      .datetime({ offset: true, message: 'Use an ISO date and time' })
      .transform((v) => new Date(v))
      .nullable()
      .optional(),
    contract_ref: z.string().trim().min(1).max(60).nullable().optional(),
  })
  .strict()
  .refine((b) => Object.keys(b).length > 0, 'Send at least one field to change');
export type PatchLinguistBody = z.infer<typeof patchLinguistBody>;

/** linguist_skills.rate_override numeric(14,4). */
const rate = z
  .union([z.number(), z.string().trim()])
  .transform((v) => String(v))
  .pipe(z.string().regex(/^\d{1,10}(\.\d{1,4})?$/, 'Use a rate with at most 4 decimals'));

export const skillInput = z
  .object({
    service_code: code('service'),
    language_code: code('language'),
    level: z.enum(SKILL_LEVELS).default('standard'),
    rate_override: rate.nullable().optional(),
  })
  .strict();

/** The complete list of skills; [] removes them all. */
export const replaceSkillsBody = z
  .object({ skills: z.array(skillInput).max(MAX_SKILLS) })
  .strict()
  .superRefine((body, ctx) => {
    const seen = new Set<string>();
    body.skills.forEach((s, i) => {
      const key = `${s.service_code}/${s.language_code}`;
      if (seen.has(key)) {
        ctx.addIssue({
          code: 'custom',
          path: ['skills', i],
          message: `${key} appears more than once`,
        });
      }
      seen.add(key);
    });
  });
export type ReplaceSkillsBody = z.infer<typeof replaceSkillsBody>;
