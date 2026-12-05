import type { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma.js';

/* Every query here returns only public data: active, published, visible or consented. */

const page = (p: { skip: number; take: number }) => ({ skip: p.skip, take: p.take });

const insensitive = (value: string) => ({ equals: value, mode: 'insensitive' as const });

/** Portfolio items that may be shown: published, with the client's consent recorded. */
const publicPortfolio: Prisma.portfolio_itemsWhereInput = {
  status: 'published',
  consent_status: { in: ['approved', 'anonymised'] },
};

/** A sample may be played: public, and its file not deleted or refused by the virus check. */
const publicSample: Prisma.voice_samplesWhereInput = {
  is_public: true,
  files: { deleted_at: null, scan_status: { notIn: ['infected', 'failed'] } },
};

/** Voice artists that may be shown: public, consented, not deleted, with a public sample. */
const publicVoice: Prisma.voice_artistsWhereInput = {
  is_public: true,
  public_consent_at: { not: null },
  deleted_at: null,
  voice_samples: { some: publicSample },
};

/** Testimonials need the client's consent: a consent record, or a consented case study. */
const consentedTestimonial: Prisma.testimonialsWhereInput = {
  OR: [
    {
      consent_records: {
        granted: true,
        withdrawn_at: null,
        consent_type: { in: ['portfolio_use', 'marketing'] },
      },
    },
    { portfolio_items: { consent_status: { in: ['approved', 'anonymised'] } } },
  ],
};

/** Fields public-media.ts needs to decide whether, and how, a file may be linked. */
const mediaFileSelect = {
  id: true,
  storage_key: true,
  scan_status: true,
  upload_status: true,
  deleted_at: true,
} satisfies Prisma.filesSelect;

const portfolioSelect = {
  id: true,
  slug: true,
  title: true,
  summary: true,
  sector: true,
  languages: true,
  client_name: true,
  consent_status: true,
  year: true,
  is_featured: true,
  cover_file_id: true,
  services: { select: { code: true, name: true } },
} satisfies Prisma.portfolio_itemsSelect;

const voiceSelect = {
  id: true,
  display_name: true,
  gender: true,
  age_range: true,
  accent: true,
  languages: true,
  tone_tags: true,
  photo_file_id: true,
  _count: { select: { voice_samples: { where: publicSample } } },
} satisfies Prisma.voice_artistsSelect;

export const publicRepository = {
  /* ---- Catalogue ---- */

  async listServices(input: { q?: string; skip: number; take: number }) {
    const where: Prisma.servicesWhereInput = {
      is_active: true,
      ...(input.q && {
        OR: [
          { code: { contains: input.q, mode: 'insensitive' } },
          { name: { contains: input.q, mode: 'insensitive' } },
        ],
      }),
    };
    const [rows, count] = await Promise.all([
      prisma.services.findMany({
        where,
        select: { code: true, name: true, description: true, unit: true },
        orderBy: [{ sort_order: 'asc' }, { code: 'asc' }],
        ...page(input),
      }),
      prisma.services.count({ where }),
    ]);
    return { rows, count };
  },

  findService(code: string) {
    return prisma.services.findFirst({
      where: { code, is_active: true },
      select: {
        id: true,
        code: true,
        name: true,
        description: true,
        unit: true,
        options_schema: true,
        service_languages: {
          where: {
            is_active: true,
            languages_service_languages_source_language_idTolanguages: { is_active: true },
            OR: [
              { target_language_id: null },
              { languages_service_languages_target_language_idTolanguages: { is_active: true } },
            ],
          },
          select: {
            languages_service_languages_source_language_idTolanguages: { select: { code: true } },
            languages_service_languages_target_language_idTolanguages: { select: { code: true } },
          },
        },
      },
    });
  },

  async listLanguages(input: { q?: string; skip: number; take: number }) {
    const where: Prisma.languagesWhereInput = {
      is_active: true,
      ...(input.q && {
        OR: [
          { code: { contains: input.q, mode: 'insensitive' } },
          { name: { contains: input.q, mode: 'insensitive' } },
          { native_name: { contains: input.q, mode: 'insensitive' } },
        ],
      }),
    };
    const [rows, count] = await Promise.all([
      prisma.languages.findMany({
        where,
        select: { code: true, name: true, native_name: true, text_direction: true },
        orderBy: [{ sort_order: 'asc' }, { code: 'asc' }],
        ...page(input),
      }),
      prisma.languages.count({ where }),
    ]);
    return { rows, count };
  },

  /** Active options: general ones, plus the service's own when serviceId is given. */
  listTurnarounds(serviceId: string | null) {
    return prisma.turnaround_options.findMany({
      where: {
        is_active: true,
        OR: [{ service_id: null }, ...(serviceId ? [{ service_id: serviceId }] : [])],
      },
      select: {
        code: true,
        name: true,
        hours: true,
        price_multiplier: true,
        is_default: true,
        service_id: true,
        services: { select: { code: true } },
      },
      orderBy: [{ hours: 'desc' }, { code: 'asc' }],
    });
  },

  findActiveServiceId(code: string) {
    return prisma.services.findFirst({ where: { code, is_active: true }, select: { id: true } });
  },

  activeServicesWithLanguages() {
    return Promise.all([
      prisma.services.findMany({
        where: { is_active: true },
        select: { id: true, code: true, name: true, unit: true },
        orderBy: [{ sort_order: 'asc' }, { code: 'asc' }],
      }),
      prisma.languages.findMany({ select: { id: true, code: true, is_active: true } }),
    ]);
  },

  async settings(keys: readonly string[]): Promise<Map<string, unknown>> {
    const rows = await prisma.settings.findMany({
      where: { setting_key: { in: [...keys] } },
      select: { setting_key: true, value: true },
    });
    return new Map(rows.map((r) => [r.setting_key, r.value]));
  },

  /* ---- Content ---- */

  /** Files for public links (see services/public-media.ts). */
  filesByIds(ids: readonly (string | null | undefined)[]) {
    const wanted = [...new Set(ids.filter((id): id is string => Boolean(id)))];
    if (wanted.length === 0) return Promise.resolve([]);
    return prisma.files.findMany({ where: { id: { in: wanted } }, select: mediaFileSelect });
  },

  /** The newest published snapshot of each entity (CMS publish): entity id -> snapshot. */
  async latestSnapshots(entityType: 'page' | 'portfolio_item', ids: readonly string[]) {
    if (ids.length === 0) return new Map<string, { snapshot: unknown; created_at: Date }>();
    const rows = await prisma.content_versions.findMany({
      where: { entity_type: entityType, entity_id: { in: [...ids] } },
      orderBy: [{ entity_id: 'asc' }, { version_no: 'desc' }],
      distinct: ['entity_id'],
      select: { entity_id: true, snapshot: true, created_at: true },
    });
    return new Map(
      rows.map((r) => [r.entity_id, { snapshot: r.snapshot, created_at: r.created_at }]),
    );
  },

  findPublishedPage(slug: string) {
    return prisma.site_pages.findFirst({
      where: { slug, status: 'published' },
      select: {
        id: true,
        slug: true,
        page_type: true,
        title: true,
        seo: true,
        published_at: true,
        updated_at: true,
        page_sections: {
          where: { is_visible: true },
          select: {
            id: true,
            section_type: true,
            content: true,
            sort_order: true,
            is_visible: true,
          },
          orderBy: [{ sort_order: 'asc' }, { created_at: 'asc' }],
        },
      },
    });
  },

  async listPortfolio(input: {
    service?: string;
    sector?: string;
    language?: string;
    q?: string;
    skip: number;
    take: number;
  }) {
    const where: Prisma.portfolio_itemsWhereInput = {
      ...publicPortfolio,
      ...(input.service && { services: { code: input.service } }),
      ...(input.sector && { sector: insensitive(input.sector) }),
      ...(input.language && { languages: { array_contains: [input.language] } }),
      ...(input.q && { slug: { contains: input.q, mode: 'insensitive' } }),
    };
    const [rows, count] = await Promise.all([
      prisma.portfolio_items.findMany({
        where,
        select: portfolioSelect,
        orderBy: [{ is_featured: 'desc' }, { sort_order: 'asc' }, { created_at: 'desc' }],
        ...page(input),
      }),
      prisma.portfolio_items.count({ where }),
    ]);
    return { rows, count };
  },

  findPortfolioItem(slug: string) {
    return prisma.portfolio_items.findFirst({
      where: { ...publicPortfolio, slug },
      select: {
        ...portfolioSelect,
        body: true,
        service_id: true,
        portfolio_item_media: {
          where: { files: { deleted_at: null, upload_status: 'complete' } },
          select: {
            id: true,
            caption: true,
            sort_order: true,
            files: { select: { ...mediaFileSelect, mime_type: true } },
          },
          orderBy: { sort_order: 'asc' },
        },
      },
    });
  },

  /**
   * Up to `take` other public items: same sector first (closest match), then filled up with
   * items for the same service.
   */
  async relatedPortfolio(
    item: { id: string; service_id: string | null; sector: string | null },
    take = 3,
  ) {
    const order: Prisma.portfolio_itemsOrderByWithRelationInput[] = [
      { is_featured: 'desc' },
      { sort_order: 'asc' },
      { created_at: 'desc' },
    ];
    const sameSector = item.sector
      ? await prisma.portfolio_items.findMany({
          where: { ...publicPortfolio, id: { not: item.id }, sector: item.sector },
          select: portfolioSelect,
          orderBy: order,
          take,
        })
      : [];
    if (sameSector.length >= take || !item.service_id) return sameSector;
    const sameService = await prisma.portfolio_items.findMany({
      where: {
        ...publicPortfolio,
        id: { notIn: [item.id, ...sameSector.map((r) => r.id)] },
        service_id: item.service_id,
      },
      select: portfolioSelect,
      orderBy: order,
      take: take - sameSector.length,
    });
    return [...sameSector, ...sameService];
  },

  async listVoices(input: {
    language?: string;
    gender?: string;
    age?: string;
    tone?: string;
    use?: string;
    q?: string;
    skip: number;
    take: number;
  }) {
    const and: Prisma.voice_artistsWhereInput[] = [publicVoice];
    if (input.language) {
      and.push({
        OR: [
          { languages: { array_contains: [input.language] } },
          { voice_samples: { some: { ...publicSample, languages: { code: input.language } } } },
        ],
      });
    }
    if (input.gender) and.push({ gender: insensitive(input.gender) });
    if (input.age) and.push({ age_range: insensitive(input.age) });
    if (input.tone) {
      and.push({
        OR: [
          { tone_tags: { has: input.tone.toLowerCase() } },
          { voice_samples: { some: { ...publicSample, tone: insensitive(input.tone) } } },
        ],
      });
    }
    if (input.use) {
      and.push({ voice_samples: { some: { ...publicSample, use_case: insensitive(input.use) } } });
    }
    if (input.q) and.push({ display_name: { contains: input.q, mode: 'insensitive' } });

    const where: Prisma.voice_artistsWhereInput = { AND: and };
    const [rows, count] = await Promise.all([
      prisma.voice_artists.findMany({
        where,
        select: voiceSelect,
        orderBy: [{ sort_order: 'asc' }, { display_name: 'asc' }, { id: 'asc' }],
        ...page(input),
      }),
      prisma.voice_artists.count({ where }),
    ]);
    return { rows, count };
  },

  findVoice(id: string) {
    return prisma.voice_artists.findFirst({
      where: { ...publicVoice, id },
      select: {
        ...voiceSelect,
        bio: true,
        voice_samples: {
          where: publicSample,
          select: {
            id: true,
            title: true,
            tone: true,
            use_case: true,
            duration_seconds: true,
            languages: { select: { code: true } },
            files: { select: mediaFileSelect },
          },
          orderBy: [{ sort_order: 'asc' }, { created_at: 'asc' }],
        },
      },
    });
  },

  /** For the audition form: the artist must be in the public library. */
  findPublicVoiceName(id: string) {
    return prisma.voice_artists.findFirst({
      where: { ...publicVoice, id },
      select: { display_name: true },
    });
  },

  async listPartners(input: { skip: number; take: number }) {
    const where: Prisma.partnersWhereInput = { is_visible: true, consent_at: { not: null } };
    const [rows, count] = await Promise.all([
      prisma.partners.findMany({
        where,
        select: { id: true, name: true, partner_type: true, website_url: true, logo_file_id: true },
        orderBy: [{ sort_order: 'asc' }, { name: 'asc' }, { id: 'asc' }],
        ...page(input),
      }),
      prisma.partners.count({ where }),
    ]);
    return { rows, count };
  },

  async listTestimonials(input: { skip: number; take: number }) {
    const where: Prisma.testimonialsWhereInput = { is_visible: true, ...consentedTestimonial };
    const [rows, count] = await Promise.all([
      prisma.testimonials.findMany({
        where,
        select: {
          id: true,
          author_name: true,
          author_role: true,
          organisation_name: true,
          quote: true,
          rating: true,
          avatar_file_id: true,
        },
        orderBy: [{ sort_order: 'asc' }, { created_at: 'desc' }, { id: 'asc' }],
        ...page(input),
      }),
      prisma.testimonials.count({ where }),
    ]);
    return { rows, count };
  },

  async listTeam(input: { skip: number; take: number }) {
    const where: Prisma.team_membersWhereInput = { is_public: true };
    const [rows, count] = await Promise.all([
      prisma.team_members.findMany({
        where,
        select: { id: true, name: true, role_title: true, bio: true, photo_file_id: true },
        orderBy: [{ sort_order: 'asc' }, { name: 'asc' }, { id: 'asc' }],
        ...page(input),
      }),
      prisma.team_members.count({ where }),
    ]);
    return { rows, count };
  },

  listStats() {
    return prisma.site_stats.findMany({
      select: { stat_key: true, label: true, value_number: true, updated_at: true },
      orderBy: { stat_key: 'asc' },
    });
  },

  async listFaqs(input: { category?: string; skip: number; take: number }) {
    const where: Prisma.faqsWhereInput = {
      is_published: true,
      ...(input.category && { category: insensitive(input.category) }),
    };
    const [rows, count] = await Promise.all([
      prisma.faqs.findMany({
        where,
        select: { id: true, category: true, question: true, answer: true },
        orderBy: [{ category: 'asc' }, { sort_order: 'asc' }, { id: 'asc' }],
        ...page(input),
      }),
      prisma.faqs.count({ where }),
    ]);
    return { rows, count };
  },

  /** The current version: is_current, already in effect, newest first. */
  findCurrentLegal(docType: string, today: Date) {
    return prisma.legal_documents.findFirst({
      where: { doc_type: docType, is_current: true, effective_from: { lte: today } },
      select: { doc_type: true, version: true, body: true, effective_from: true },
      orderBy: [{ effective_from: 'desc' }, { created_at: 'desc' }],
    });
  },

  /* ---- Forms ---- */

  async createEnquiry(data: {
    enquiryType: string;
    name: string;
    email: string | null;
    phone: string | null;
    subject: string | null;
    message: string | null;
    serviceInterest: string | null;
    source: string | null;
    utm: Prisma.InputJsonObject;
    attachments?: string[];
  }) {
    return prisma.enquiries.create({
      data: {
        enquiry_type: data.enquiryType,
        name: data.name,
        email: data.email,
        phone: data.phone,
        subject: data.subject,
        message: data.message,
        service_interest: data.serviceInterest,
        source: data.source,
        utm: data.utm,
        attachments: data.attachments ?? [],
        consent_privacy: true,
      },
      select: { id: true, enquiry_type: true, created_at: true },
    });
  },

  /** Public form attachments (POST /public/uploads) created since `since`. */
  findPublicAttachments(ids: readonly string[], since: Date) {
    return prisma.files.findMany({
      where: {
        id: { in: [...ids] },
        kind: 'attachment',
        project_id: null,
        uploaded_by: null,
        deleted_at: null,
        upload_status: 'complete',
        storage_key: { startsWith: 'public/' },
        created_at: { gte: since },
      },
      select: { id: true },
    });
  },

  /** Public form attachments (no project) created before `before`, not deleted. */
  findPublicAttachmentsBefore(before: Date) {
    return prisma.files.findMany({
      where: {
        kind: 'attachment',
        project_id: null,
        deleted_at: null,
        created_at: { lt: before },
      },
      select: { id: true, storage_key: true },
      take: 500,
    });
  },

  softDeleteFile(fileId: string) {
    return prisma.files.updateMany({
      where: { id: fileId, deleted_at: null },
      data: { deleted_at: new Date(), updated_at: new Date() },
    });
  },

  /** Which of the ids an enquiry already lists in its attachments. */
  async findClaimedAttachmentIds(ids: readonly string[]): Promise<Set<string>> {
    const claimed = new Set<string>();
    const rows = await Promise.all(
      ids.map((id) =>
        prisma.enquiries.findFirst({
          where: { attachments: { array_contains: [id] } },
          select: { id: true },
        }),
      ),
    );
    rows.forEach((row, i) => {
      if (row) claimed.add(ids[i]);
    });
    return claimed;
  },
};
