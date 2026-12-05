import { Prisma } from '@prisma/client';
import { prisma } from '../../../lib/prisma.js';

type Tx = Prisma.TransactionClient;
type Db = Tx | typeof prisma;

/* content_versions.entity_type values written by the CMS. */
export type VersionedEntity = 'page' | 'portfolio_item';

const userBrief = { select: { id: true, full_name: true } } as const;

export const sectionSelect = {
  id: true,
  page_id: true,
  section_type: true,
  content: true,
  sort_order: true,
  is_visible: true,
  created_at: true,
  updated_at: true,
} satisfies Prisma.page_sectionsSelect;
export type SectionRow = Prisma.page_sectionsGetPayload<{ select: typeof sectionSelect }>;

export const pageSelect = {
  id: true,
  slug: true,
  page_type: true,
  title: true,
  seo: true,
  status: true,
  published_at: true,
  created_at: true,
  updated_at: true,
  users: userBrief,
  page_sections: {
    select: sectionSelect,
    orderBy: [{ sort_order: 'asc' }, { created_at: 'asc' }],
  },
} satisfies Prisma.site_pagesSelect;
export type PageRow = Prisma.site_pagesGetPayload<{ select: typeof pageSelect }>;

export const fileSelect = {
  id: true,
  kind: true,
  original_name: true,
  mime_type: true,
  size_bytes: true,
  storage_key: true,
  scan_status: true,
  upload_status: true,
  deleted_at: true,
  duration_seconds: true,
  created_at: true,
} satisfies Prisma.filesSelect;
export type FileRow = Prisma.filesGetPayload<{ select: typeof fileSelect }>;

export const portfolioSelect = {
  id: true,
  slug: true,
  title: true,
  summary: true,
  body: true,
  sector: true,
  languages: true,
  client_name: true,
  year: true,
  cover_file_id: true,
  project_id: true,
  consent_status: true,
  consent_record_id: true,
  is_featured: true,
  status: true,
  sort_order: true,
  created_at: true,
  updated_at: true,
  services: { select: { id: true, code: true, name: true } },
} satisfies Prisma.portfolio_itemsSelect;
export type PortfolioRow = Prisma.portfolio_itemsGetPayload<{ select: typeof portfolioSelect }>;

export const partnerSelect = {
  id: true,
  name: true,
  logo_file_id: true,
  website_url: true,
  partner_type: true,
  consent_at: true,
  is_visible: true,
  sort_order: true,
  created_at: true,
  updated_at: true,
} satisfies Prisma.partnersSelect;
export type PartnerRow = Prisma.partnersGetPayload<{ select: typeof partnerSelect }>;

export const testimonialSelect = {
  id: true,
  author_name: true,
  author_role: true,
  organisation_name: true,
  quote: true,
  rating: true,
  avatar_file_id: true,
  portfolio_item_id: true,
  consent_record_id: true,
  is_visible: true,
  sort_order: true,
  created_at: true,
  updated_at: true,
  portfolio_items: { select: { id: true, slug: true, consent_status: true } },
  consent_records: {
    select: { id: true, consent_type: true, granted: true, withdrawn_at: true, user_id: true },
  },
} satisfies Prisma.testimonialsSelect;
export type TestimonialRow = Prisma.testimonialsGetPayload<{ select: typeof testimonialSelect }>;

export const teamSelect = {
  id: true,
  user_id: true,
  name: true,
  role_title: true,
  bio: true,
  photo_file_id: true,
  is_public: true,
  sort_order: true,
  created_at: true,
  updated_at: true,
} satisfies Prisma.team_membersSelect;
export type TeamRow = Prisma.team_membersGetPayload<{ select: typeof teamSelect }>;

export const faqSelect = {
  id: true,
  category: true,
  question: true,
  answer: true,
  is_published: true,
  sort_order: true,
  created_at: true,
  updated_at: true,
} satisfies Prisma.faqsSelect;
export type FaqRow = Prisma.faqsGetPayload<{ select: typeof faqSelect }>;

export const statSelect = {
  id: true,
  stat_key: true,
  label: true,
  value_number: true,
  is_automatic: true,
  updated_at: true,
} satisfies Prisma.site_statsSelect;
export type StatRow = Prisma.site_statsGetPayload<{ select: typeof statSelect }>;

interface ListArgs<W, O> {
  where: W;
  orderBy: O;
  skip: number;
  take: number;
}

export const cmsRepository = {
  transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    return prisma.$transaction(fn, { timeout: 20_000 });
  },

  /* ---- Versions (published snapshots) ---- */

  /** The newest snapshot of each entity: entity id -> version. */
  async latestVersions(entityType: VersionedEntity, ids: readonly string[], db: Db = prisma) {
    if (ids.length === 0) return new Map<string, VersionRow>();
    const rows = await db.content_versions.findMany({
      where: { entity_type: entityType, entity_id: { in: [...ids] } },
      orderBy: [{ entity_id: 'asc' }, { version_no: 'desc' }],
      distinct: ['entity_id'],
      select: versionSelect,
    });
    return new Map(rows.map((r) => [r.entity_id, r]));
  },

  async insertVersion(
    tx: Tx,
    data: {
      entityType: VersionedEntity;
      entityId: string;
      snapshot: Prisma.InputJsonValue;
      createdBy: string;
      note: string | null;
    },
  ) {
    const last = await tx.content_versions.aggregate({
      where: { entity_type: data.entityType, entity_id: data.entityId },
      _max: { version_no: true },
    });
    return tx.content_versions.create({
      data: {
        entity_type: data.entityType,
        entity_id: data.entityId,
        version_no: (last._max.version_no ?? 0) + 1,
        snapshot: data.snapshot,
        created_by: data.createdBy,
        note: data.note,
      },
      select: versionSelect,
    });
  },

  /** True if the audit log shows the entity was ever saved with `flag` true. */
  async wasEverShown(entityType: string, entityId: string, flag: string): Promise<boolean> {
    const row = await prisma.audit_logs.findFirst({
      where: {
        entity_type: entityType,
        entity_id: entityId,
        after_data: { path: [flag], equals: true },
      },
      select: { id: true },
    });
    return row !== null;
  },

  /* ---- Files ---- */

  filesByIds(ids: readonly string[], db: Db = prisma) {
    if (ids.length === 0) return Promise.resolve([] as FileRow[]);
    return db.files.findMany({ where: { id: { in: [...new Set(ids)] } }, select: fileSelect });
  },

  /* ---- Pages ---- */

  async listPages(
    args: ListArgs<Prisma.site_pagesWhereInput, Prisma.site_pagesOrderByWithRelationInput[]>,
  ) {
    const [rows, total] = await Promise.all([
      prisma.site_pages.findMany({ ...args, select: pageSelect }),
      prisma.site_pages.count({ where: args.where }),
    ]);
    return { rows, total };
  },

  findPage(id: string, db: Db = prisma) {
    return db.site_pages.findUnique({ where: { id }, select: pageSelect });
  },

  async lockPage(tx: Tx, id: string): Promise<boolean> {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM site_pages WHERE id = ${id}::uuid FOR UPDATE`;
    return rows.length === 1;
  },

  pageSlugTaken(slug: string, exceptId: string | null, db: Db = prisma) {
    return db.site_pages
      .count({ where: { slug, ...(exceptId && { id: { not: exceptId } }) } })
      .then((n) => n > 0);
  },

  createPage(
    tx: Tx,
    data: {
      slug: string;
      pageType: string;
      title: Prisma.InputJsonValue;
      seo: Prisma.InputJsonValue;
      updatedBy: string;
    },
  ) {
    return tx.site_pages.create({
      data: {
        slug: data.slug,
        page_type: data.pageType,
        title: data.title,
        seo: data.seo,
        updated_by: data.updatedBy,
      },
      select: { id: true },
    });
  },

  updatePage(tx: Tx, id: string, data: Prisma.site_pagesUncheckedUpdateInput) {
    return tx.site_pages.update({ where: { id }, data: { ...data, updated_at: new Date() } });
  },

  createSection(
    tx: Tx,
    data: {
      pageId: string;
      sectionType: string;
      content: Prisma.InputJsonValue;
      sortOrder: number;
      isVisible: boolean;
    },
  ) {
    return tx.page_sections.create({
      data: {
        page_id: data.pageId,
        section_type: data.sectionType,
        content: data.content,
        sort_order: data.sortOrder,
        is_visible: data.isVisible,
      },
      select: { id: true },
    });
  },

  updateSection(tx: Tx, id: string, data: Prisma.page_sectionsUncheckedUpdateInput) {
    return tx.page_sections.update({
      where: { id },
      data: { ...data, updated_at: new Date() },
      select: sectionSelect,
    });
  },

  deleteSectionsExcept(tx: Tx, pageId: string, keep: readonly string[]) {
    return tx.page_sections.deleteMany({ where: { page_id: pageId, id: { notIn: [...keep] } } });
  },

  findSection(id: string, db: Db = prisma) {
    return db.page_sections.findUnique({ where: { id }, select: sectionSelect });
  },

  /* ---- Portfolio ---- */

  async listPortfolio(
    args: ListArgs<
      Prisma.portfolio_itemsWhereInput,
      Prisma.portfolio_itemsOrderByWithRelationInput[]
    >,
  ) {
    const [rows, total] = await Promise.all([
      prisma.portfolio_items.findMany({ ...args, select: portfolioSelect }),
      prisma.portfolio_items.count({ where: args.where }),
    ]);
    return { rows, total };
  },

  findPortfolio(id: string, db: Db = prisma) {
    return db.portfolio_items.findUnique({ where: { id }, select: portfolioSelect });
  },

  async lockPortfolio(tx: Tx, id: string): Promise<boolean> {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM portfolio_items WHERE id = ${id}::uuid FOR UPDATE`;
    return rows.length === 1;
  },

  portfolioSlugTaken(slug: string, exceptId: string | null, db: Db = prisma) {
    return db.portfolio_items
      .count({ where: { slug, ...(exceptId && { id: { not: exceptId } }) } })
      .then((n) => n > 0);
  },

  createPortfolio(tx: Tx, data: Prisma.portfolio_itemsUncheckedCreateInput) {
    return tx.portfolio_items.create({ data, select: portfolioSelect });
  },

  updatePortfolio(tx: Tx, id: string, data: Prisma.portfolio_itemsUncheckedUpdateInput) {
    return tx.portfolio_items.update({
      where: { id },
      data: { ...data, updated_at: new Date() },
      select: portfolioSelect,
    });
  },

  /** Hard delete of a never-published item; testimonials pointing at it are unlinked. */
  async deletePortfolio(tx: Tx, id: string) {
    await tx.testimonials.updateMany({
      where: { portfolio_item_id: id },
      data: { portfolio_item_id: null },
    });
    await tx.portfolio_items.delete({ where: { id } });
  },

  serviceByCode(code: string) {
    return prisma.services.findUnique({ where: { code }, select: { id: true, code: true } });
  },

  async knownLanguageCodes(codes: readonly string[]): Promise<Set<string>> {
    const rows = await prisma.languages.findMany({
      where: { code: { in: [...codes] } },
      select: { code: true },
    });
    return new Set(rows.map((r) => r.code));
  },

  projectClient(projectId: string) {
    return prisma.projects.findUnique({
      where: { id: projectId },
      select: { id: true, client_user_id: true },
    });
  },

  /** consent_records is append-only: insert only. */
  insertConsent(
    tx: Tx,
    data: {
      userId: string;
      projectId: string | null;
      consentType: 'portfolio_use' | 'voice_licence';
      granted: boolean;
      evidence: Prisma.InputJsonValue;
    },
  ) {
    return tx.consent_records.create({
      data: {
        user_id: data.userId,
        project_id: data.projectId,
        consent_type: data.consentType,
        granted: data.granted,
        evidence: data.evidence,
      },
      select: { id: true },
    });
  },

  findConsent(id: string) {
    return prisma.consent_records.findUnique({
      where: { id },
      select: { id: true, user_id: true, consent_type: true, granted: true, withdrawn_at: true },
    });
  },

  findUser(id: string) {
    return prisma.users.findFirst({
      where: { id, deleted_at: null },
      select: { id: true, user_type: true, status: true, full_name: true },
    });
  },

  /* ---- Partners ---- */

  async listPartners(
    args: ListArgs<Prisma.partnersWhereInput, Prisma.partnersOrderByWithRelationInput[]>,
  ) {
    const [rows, total] = await Promise.all([
      prisma.partners.findMany({ ...args, select: partnerSelect }),
      prisma.partners.count({ where: args.where }),
    ]);
    return { rows, total };
  },
  findPartner: (id: string) => prisma.partners.findUnique({ where: { id }, select: partnerSelect }),
  createPartner: (tx: Tx, data: Prisma.partnersUncheckedCreateInput) =>
    tx.partners.create({ data, select: partnerSelect }),
  updatePartner: (tx: Tx, id: string, data: Prisma.partnersUncheckedUpdateInput) =>
    tx.partners.update({
      where: { id },
      data: { ...data, updated_at: new Date() },
      select: partnerSelect,
    }),
  deletePartner: (tx: Tx, id: string) => tx.partners.delete({ where: { id } }),

  /* ---- Testimonials ---- */

  async listTestimonials(
    args: ListArgs<Prisma.testimonialsWhereInput, Prisma.testimonialsOrderByWithRelationInput[]>,
  ) {
    const [rows, total] = await Promise.all([
      prisma.testimonials.findMany({ ...args, select: testimonialSelect }),
      prisma.testimonials.count({ where: args.where }),
    ]);
    return { rows, total };
  },
  findTestimonial: (id: string) =>
    prisma.testimonials.findUnique({ where: { id }, select: testimonialSelect }),
  createTestimonial: (tx: Tx, data: Prisma.testimonialsUncheckedCreateInput) =>
    tx.testimonials.create({ data, select: testimonialSelect }),
  updateTestimonial: (tx: Tx, id: string, data: Prisma.testimonialsUncheckedUpdateInput) =>
    tx.testimonials.update({
      where: { id },
      data: { ...data, updated_at: new Date() },
      select: testimonialSelect,
    }),
  deleteTestimonial: (tx: Tx, id: string) => tx.testimonials.delete({ where: { id } }),
  portfolioConsent: (id: string) =>
    prisma.portfolio_items.findUnique({
      where: { id },
      select: { id: true, consent_status: true },
    }),

  /* ---- Team ---- */

  async listTeam(
    args: ListArgs<Prisma.team_membersWhereInput, Prisma.team_membersOrderByWithRelationInput[]>,
  ) {
    const [rows, total] = await Promise.all([
      prisma.team_members.findMany({ ...args, select: teamSelect }),
      prisma.team_members.count({ where: args.where }),
    ]);
    return { rows, total };
  },
  findTeamMember: (id: string) =>
    prisma.team_members.findUnique({ where: { id }, select: teamSelect }),
  createTeamMember: (tx: Tx, data: Prisma.team_membersUncheckedCreateInput) =>
    tx.team_members.create({ data, select: teamSelect }),
  updateTeamMember: (tx: Tx, id: string, data: Prisma.team_membersUncheckedUpdateInput) =>
    tx.team_members.update({
      where: { id },
      data: { ...data, updated_at: new Date() },
      select: teamSelect,
    }),
  deleteTeamMember: (tx: Tx, id: string) => tx.team_members.delete({ where: { id } }),

  /* ---- FAQs ---- */

  async listFaqs(args: ListArgs<Prisma.faqsWhereInput, Prisma.faqsOrderByWithRelationInput[]>) {
    const [rows, total] = await Promise.all([
      prisma.faqs.findMany({ ...args, select: faqSelect }),
      prisma.faqs.count({ where: args.where }),
    ]);
    return { rows, total };
  },
  findFaq: (id: string) => prisma.faqs.findUnique({ where: { id }, select: faqSelect }),
  createFaq: (tx: Tx, data: Prisma.faqsUncheckedCreateInput) =>
    tx.faqs.create({ data, select: faqSelect }),
  updateFaq: (tx: Tx, id: string, data: Prisma.faqsUncheckedUpdateInput) =>
    tx.faqs.update({ where: { id }, data: { ...data, updated_at: new Date() }, select: faqSelect }),
  deleteFaq: (tx: Tx, id: string) => tx.faqs.delete({ where: { id } }),

  /** The FAQs to reorder (one category, or all), locked until the transaction ends. */
  async lockFaqs(tx: Tx, category: string | null) {
    const rows = category
      ? await tx.$queryRaw<{ id: string; sort_order: number }[]>`
          SELECT id, sort_order FROM faqs WHERE category = ${category} ORDER BY id FOR UPDATE`
      : await tx.$queryRaw<{ id: string; sort_order: number }[]>`
          SELECT id, sort_order FROM faqs ORDER BY id FOR UPDATE`;
    return rows;
  },

  async setFaqOrder(tx: Tx, ids: readonly string[]) {
    for (const [i, id] of ids.entries()) {
      await tx.faqs.update({ where: { id }, data: { sort_order: i + 1, updated_at: new Date() } });
    }
  },

  faqsByIds: (ids: readonly string[], db: Db = prisma) =>
    db.faqs.findMany({
      where: { id: { in: [...ids] } },
      select: faqSelect,
      orderBy: { sort_order: 'asc' },
    }),

  /* ---- Stats ---- */

  listStats: (db: Db = prisma) =>
    db.site_stats.findMany({ select: statSelect, orderBy: { stat_key: 'asc' } }),

  async lockStats(tx: Tx, keys: readonly string[]) {
    await tx.$queryRaw`SELECT id FROM site_stats WHERE stat_key = ANY(${[...keys]}::text[]) FOR UPDATE`;
    return tx.site_stats.findMany({ where: { stat_key: { in: [...keys] } }, select: statSelect });
  },

  upsertStat(
    tx: Tx,
    data: { key: string; label: Prisma.InputJsonValue | undefined; value: string },
  ) {
    return tx.site_stats.upsert({
      where: { stat_key: data.key },
      create: {
        stat_key: data.key,
        label: data.label ?? { en: data.key },
        value_number: data.value,
      },
      update: {
        ...(data.label && { label: data.label }),
        value_number: data.value,
        updated_at: new Date(),
      },
      select: statSelect,
    });
  },
};

const versionSelect = {
  id: true,
  entity_id: true,
  version_no: true,
  snapshot: true,
  note: true,
  created_at: true,
  users: userBrief,
} satisfies Prisma.content_versionsSelect;
export type VersionRow = Prisma.content_versionsGetPayload<{ select: typeof versionSelect }>;

export const isUniqueViolation = (err: unknown) =>
  err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';
