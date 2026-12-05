import { z } from 'zod';
import { pageQuerySchema, sortParam } from '../../../common/pagination.js';
import {
  SECTION_TYPES,
  blocksSchema,
  httpsUrl,
  plainText,
  sectionContent,
  seoSchema,
  slugSchema,
  translated,
} from './cms.blocks.js';

const emptyToUndefined = (v: unknown) => (typeof v === 'string' && v.trim() === '' ? undefined : v);
const boolQuery = z.preprocess(
  emptyToUndefined,
  z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .optional(),
);
const sortOrder = z.number().int().min(-1_000_000).max(1_000_000);
const atLeastOne = (body: object) => Object.keys(body).length > 0;
const NOTHING = { message: 'Send at least one field to change' };
const reason = plainText(500, 3);
const code = (max: number) =>
  z
    .string()
    .trim()
    .regex(/^[a-z0-9_]+$/, 'Use a code')
    .max(max);

export const emptyBody = z.object({}).strict();
export const idParams = z.object({ id: z.uuid('Not a valid id') });
export const pageIdParams = z.object({ pageId: z.uuid('Not a valid page id') });
export const sectionIdParams = z.object({ sectionId: z.uuid('Not a valid section id') });
export const itemIdParams = z.object({ itemId: z.uuid('Not a valid item id') });

/* ---- Pages ---------------------------------------------------------------- */

export const PAGE_TYPES = ['landing', 'service', 'about', 'legal', 'custom'] as const;
export const PAGE_STATUSES = ['draft', 'published', 'archived'] as const;
export const MAX_SECTIONS = 50;

export const listPagesQuery = pageQuerySchema
  .extend({
    status: z.preprocess(emptyToUndefined, z.enum(PAGE_STATUSES).optional()),
    page_type: z.preprocess(emptyToUndefined, z.enum(PAGE_TYPES).optional()),
    sort: sortParam(['updated_at', 'created_at', 'slug'] as const, '-updated_at'),
  })
  .strict();
export type ListPagesQuery = z.infer<typeof listPagesQuery>;

const newSection = z
  .object({
    section_type: z.enum(SECTION_TYPES),
    content: sectionContent,
    is_visible: z.boolean().default(true),
  })
  .strict();
const sectionInput = newSection.extend({ id: z.uuid().optional() }).strict();
export type SectionInput = z.infer<typeof sectionInput>;

export const createPageBody = z
  .object({
    slug: slugSchema,
    page_type: z.enum(PAGE_TYPES).default('custom'),
    title: translated(200),
    seo: seoSchema.default({}),
    sections: z.array(newSection).max(MAX_SECTIONS).default([]),
  })
  .strict();
export type CreatePageBody = z.infer<typeof createPageBody>;

export const patchPageBody = z
  .object({
    slug: slugSchema.optional(),
    page_type: z.enum(PAGE_TYPES).optional(),
    title: translated(200).optional(),
    seo: seoSchema.optional(),
    /** Needed to change the address of a page that has been published. */
    reason: reason.optional(),
  })
  .strict()
  .refine((b) => b.slug ?? b.page_type ?? b.title ?? b.seo, NOTHING);
export type PatchPageBody = z.infer<typeof patchPageBody>;

export const replaceSectionsBody = z
  .object({ sections: z.array(sectionInput).max(MAX_SECTIONS) })
  .strict()
  .superRefine((body, ctx) => {
    const seen = new Set<string>();
    body.sections.forEach((s, i) => {
      if (!s.id) return;
      if (seen.has(s.id)) {
        ctx.addIssue({ code: 'custom', path: ['sections', i, 'id'], message: 'Listed twice' });
      }
      seen.add(s.id);
    });
  });
export type ReplaceSectionsBody = z.infer<typeof replaceSectionsBody>;

export const patchSectionBody = z
  .object({
    section_type: z.enum(SECTION_TYPES).optional(),
    content: sectionContent.optional(),
    is_visible: z.boolean().optional(),
  })
  .strict()
  .refine(atLeastOne, NOTHING);
export type PatchSectionBody = z.infer<typeof patchSectionBody>;

export const publishBody = z.object({ note: plainText(500).optional() }).strict();
export type PublishBody = z.infer<typeof publishBody>;
export const unpublishBody = z.object({ reason: reason.optional() }).strict();
export type UnpublishBody = z.infer<typeof unpublishBody>;

export const previewQuery = z
  .object({
    device: z.preprocess(emptyToUndefined, z.enum(['desktop', 'mobile']).default('desktop')),
  })
  .strict();
export type PreviewQuery = z.infer<typeof previewQuery>;

/* ---- Portfolio -------------------------------------------------------------- */

export const CONSENT_STATUSES = ['pending', 'approved', 'anonymised'] as const;

export const listPortfolioQuery = pageQuerySchema
  .extend({
    status: z.preprocess(emptyToUndefined, z.enum(PAGE_STATUSES).optional()),
    consent_status: z.preprocess(emptyToUndefined, z.enum(CONSENT_STATUSES).optional()),
    service: z.preprocess(emptyToUndefined, code(30).optional()),
    featured: boolQuery,
    sort: sortParam(['sort_order', 'updated_at', 'created_at', 'slug'] as const, 'sort_order'),
  })
  .strict();
export type ListPortfolioQuery = z.infer<typeof listPortfolioQuery>;

const portfolioBodyContent = z
  .object({ blocks: blocksSchema.default([]), cover_alt: translated(300).optional() })
  .strict();

const portfolioFields = {
  title: translated(200),
  summary: translated(500),
  body: portfolioBodyContent,
  service: code(30).nullable(),
  sector: plainText(40).nullable(),
  languages: z.array(code(8)).max(10),
  client_name: plainText(150).nullable(),
  year: z.number().int().min(1990).max(2100).nullable(),
  cover_file_id: z.uuid().nullable(),
  project_id: z.uuid().nullable(),
  is_featured: z.boolean(),
  sort_order: sortOrder,
  /** approved or anonymised record the client's consent; consent_note is then required. */
  consent_status: z.enum(CONSENT_STATUSES),
  consent_note: plainText(1000, 3),
};

const consentNeedsNote = (
  b: { consent_status?: string; consent_note?: string },
  ctx: z.RefinementCtx,
) => {
  if (b.consent_status && b.consent_status !== 'pending' && !b.consent_note) {
    ctx.addIssue({
      code: 'custom',
      path: ['consent_note'],
      message: 'Say how the client gave consent (who, when, where it is filed)',
    });
  }
};

export const createPortfolioBody = z
  .object({ slug: slugSchema, ...portfolioFields })
  .partial()
  .required({ slug: true, title: true })
  .strict()
  .superRefine(consentNeedsNote);
export type CreatePortfolioBody = z.infer<typeof createPortfolioBody>;

export const patchPortfolioBody = z
  .object({ slug: slugSchema, ...portfolioFields, reason })
  .partial()
  .strict()
  .refine((b) => Object.keys(b).some((k) => k !== 'reason' && k !== 'consent_note'), NOTHING)
  .superRefine(consentNeedsNote);
export type PatchPortfolioBody = z.infer<typeof patchPortfolioBody>;

/* ---- Partners, testimonials, team (visible flag, no publish step) ------------- */

const itemSort = sortParam(['sort_order', 'created_at', 'updated_at'] as const, 'sort_order');
/** Partners and testimonials: ?visible=true|false. */
export const listVisibleQuery = pageQuerySchema
  .extend({ visible: boolQuery, sort: itemSort })
  .strict();
export type ListVisibleQuery = z.infer<typeof listVisibleQuery>;

const partnerFields = {
  name: plainText(150),
  logo_file_id: z.uuid().nullable(),
  website_url: httpsUrl.nullable(),
  partner_type: z.enum(['partner', 'client', 'sponsor']),
  is_visible: z.boolean(),
  sort_order: sortOrder,
  /** true records the organisation's consent to be listed (now, by you); false withdraws it. */
  consent_recorded: z.boolean(),
  consent_note: plainText(1000, 3),
};
const consentRecordedNeedsNote = (
  b: { consent_recorded?: boolean; consent_note?: string },
  ctx: z.RefinementCtx,
) => {
  if (b.consent_recorded === true && !b.consent_note) {
    ctx.addIssue({ code: 'custom', path: ['consent_note'], message: 'Say how consent was given' });
  }
};
export const createPartnerBody = z
  .object(partnerFields)
  .partial()
  .required({ name: true })
  .strict()
  .superRefine(consentRecordedNeedsNote);
export type CreatePartnerBody = z.infer<typeof createPartnerBody>;
export const patchPartnerBody = z
  .object(partnerFields)
  .partial()
  .strict()
  .refine((b) => Object.keys(b).some((k) => k !== 'consent_note'), NOTHING)
  .superRefine(consentRecordedNeedsNote);
export type PatchPartnerBody = z.infer<typeof patchPartnerBody>;

const testimonialFields = {
  author_name: plainText(150),
  author_role: plainText(150).nullable(),
  organisation_name: plainText(150).nullable(),
  quote: translated(1000),
  rating: z.number().int().min(1).max(5).nullable(),
  avatar_file_id: z.uuid().nullable(),
  portfolio_item_id: z.uuid().nullable(),
  /** An existing consent record (portfolio_use or marketing) of the client. */
  consent_record_id: z.uuid().nullable(),
  /** Or record the client's consent now: appends a portfolio_use consent record. */
  consent: z.object({ user_id: z.uuid(), note: plainText(1000, 3) }).strict(),
  is_visible: z.boolean(),
  sort_order: sortOrder,
};
export const createTestimonialBody = z
  .object(testimonialFields)
  .partial()
  .required({ author_name: true, quote: true })
  .strict();
export type CreateTestimonialBody = z.infer<typeof createTestimonialBody>;
export const patchTestimonialBody = z
  .object(testimonialFields)
  .partial()
  .strict()
  .refine(atLeastOne, NOTHING);
export type PatchTestimonialBody = z.infer<typeof patchTestimonialBody>;

export const listTeamQuery = pageQuerySchema.extend({ public: boolQuery, sort: itemSort }).strict();
export type ListTeamQuery = z.infer<typeof listTeamQuery>;
const teamFields = {
  user_id: z.uuid().nullable(),
  name: plainText(150),
  role_title: translated(150),
  bio: translated(2000).nullable(),
  photo_file_id: z.uuid().nullable(),
  is_public: z.boolean(),
  sort_order: sortOrder,
};
export const createTeamBody = z
  .object(teamFields)
  .partial()
  .required({ name: true, role_title: true })
  .strict();
export type CreateTeamBody = z.infer<typeof createTeamBody>;
export const patchTeamBody = z.object(teamFields).partial().strict().refine(atLeastOne, NOTHING);
export type PatchTeamBody = z.infer<typeof patchTeamBody>;

/* ---- FAQs --------------------------------------------------------------------- */

const faqCategory = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9_]{2,30}$/, 'Use a short code such as payments');
export const listFaqsQuery = pageQuerySchema
  .extend({
    category: z.preprocess(emptyToUndefined, faqCategory.optional()),
    published: boolQuery,
    sort: sortParam(['sort_order', 'created_at', 'updated_at'] as const, 'sort_order'),
  })
  .strict();
export type ListFaqsQuery = z.infer<typeof listFaqsQuery>;
const faqFields = {
  category: faqCategory,
  question: translated(300),
  answer: translated(5000),
  is_published: z.boolean(),
  sort_order: sortOrder,
};
export const createFaqBody = z
  .object(faqFields)
  .partial()
  .required({ category: true, question: true, answer: true })
  .strict();
export type CreateFaqBody = z.infer<typeof createFaqBody>;
export const patchFaqBody = z.object(faqFields).partial().strict().refine(atLeastOne, NOTHING);
export type PatchFaqBody = z.infer<typeof patchFaqBody>;

export const reorderFaqsBody = z
  .object({
    /** Reorder one category; without it, ids must be every FAQ. */
    category: faqCategory.optional(),
    ids: z
      .array(z.uuid())
      .min(1)
      .max(1000)
      .refine((ids) => new Set(ids).size === ids.length, { message: 'An id is listed twice' }),
  })
  .strict();
export type ReorderFaqsBody = z.infer<typeof reorderFaqsBody>;

/* ---- Stats ---------------------------------------------------------------------- */

const statValue = z
  .union([z.number().finite(), z.string().trim()])
  .transform((v) => String(v))
  .pipe(
    z.string().regex(/^\d{1,12}(\.\d{1,2})?$/, 'Use a number of 0 or more with at most 2 decimals'),
  );
export const putStatsBody = z
  .object({
    stats: z
      .array(
        z
          .object({
            key: z
              .string()
              .trim()
              .regex(/^[a-z0-9_]{2,40}$/, 'Use a short code'),
            label: translated(80).optional(),
            value: statValue,
          })
          .strict(),
      )
      .min(1)
      .max(30)
      .refine((s) => new Set(s.map((x) => x.key)).size === s.length, {
        message: 'A key is listed twice',
      }),
  })
  .strict();
export type PutStatsBody = z.infer<typeof putStatsBody>;
