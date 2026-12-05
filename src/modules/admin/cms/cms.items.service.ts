import type { Prisma } from '@prisma/client';
import { AppError, NotFoundError, ValidationError } from '../../../common/errors.js';
import { buildPage, orderByArgs, pageArgs } from '../../../common/pagination.js';
import type { AuthUser } from '../../../common/types.js';
import { auditService, type AuditContext } from '../../../services/audit.service.js';
import { imageFileIds } from '../../../services/cms-render.js';
import { contentHash, missingChichewa } from './cms.blocks.js';
import {
  cmsRepository as repo,
  isUniqueViolation,
  type FaqRow,
  type PartnerRow,
  type PortfolioRow,
  type StatRow,
  type TeamRow,
  type TestimonialRow,
  type VersionRow,
} from './cms.repository.js';
import type {
  CreateFaqBody,
  CreatePartnerBody,
  CreatePortfolioBody,
  CreateTeamBody,
  CreateTestimonialBody,
  ListFaqsQuery,
  ListPortfolioQuery,
  ListTeamQuery,
  ListVisibleQuery,
  PatchFaqBody,
  PatchPartnerBody,
  PatchPortfolioBody,
  PatchTeamBody,
  PatchTestimonialBody,
  PublishBody,
  PutStatsBody,
  ReorderFaqsBody,
} from './cms.schema.js';
import { assertWebsiteMedia, mediaUrls } from './cms.service.js';

/*
 * Portfolio, partners, testimonials, team, FAQs and headline statistics.
 *
 * Portfolio items have a draft and a published snapshot like pages (content_versions,
 * entity_type "portfolio_item"): title, summary, body, client name, year and cover change
 * publicly only on publish. Their filters (service, sector, languages), consent, featured flag
 * and order are live. Partners, testimonials, team members and FAQs are short items with a
 * visibility flag and no publish step: a change to a visible item is public at once.
 *
 * Delete: anything that was ever public (published snapshot, or the audit log shows it was
 * saved visible) is hidden or archived instead; only items that were never public are deleted.
 */

const consentRequired = (message: string) => new AppError(422, 'CONSENT_REQUIRED', message);
const notFound = (what: string) => new NotFoundError(`${what} not found`);
const CONSENTED = ['approved', 'anonymised'];
const TESTIMONIAL_CONSENT_TYPES = ['portfolio_use', 'marketing'];

/* ---- Portfolio ------------------------------------------------------------- */

interface PortfolioSnapshot {
  title: unknown;
  summary: unknown;
  body: unknown;
  client_name: string | null;
  year: number | null;
  cover_file_id: string | null;
  draft_hash: string;
}

const portfolioDraft = (row: PortfolioRow) => ({
  title: row.title,
  summary: row.summary,
  body: row.body,
  client_name: row.client_name,
  year: row.year,
  cover_file_id: row.cover_file_id,
});

const snapshotHash = (version: VersionRow | undefined) =>
  (version?.snapshot as unknown as PortfolioSnapshot | undefined)?.draft_hash;

async function toPortfolio(row: PortfolioRow, version: VersionRow | undefined) {
  const urls = await mediaUrls([row.cover_file_id]);
  return {
    id: row.id,
    slug: row.slug,
    title: row.title,
    summary: row.summary,
    body: row.body,
    service: row.services ? { code: row.services.code, name: row.services.name } : null,
    sector: row.sector,
    languages: row.languages,
    client_name: row.client_name,
    year: row.year,
    cover_file_id: row.cover_file_id,
    cover_url: row.cover_file_id ? (urls.get(row.cover_file_id) ?? null) : null,
    project_id: row.project_id,
    consent_status: row.consent_status,
    consent_record_id: row.consent_record_id,
    is_featured: row.is_featured,
    status: row.status,
    sort_order: row.sort_order,
    has_unpublished_changes: snapshotHash(version) !== contentHash(portfolioDraft(row)),
    published_version: version
      ? {
          version_no: version.version_no,
          published_at: version.created_at,
          published_by: version.users,
        }
      : null,
    missing_translations: missingChichewa({
      title: row.title,
      summary: row.summary,
      body: row.body,
    }),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

async function portfolioDetail(id: string) {
  const row = await repo.findPortfolio(id);
  if (!row) throw notFound('Portfolio item');
  return toPortfolio(row, (await repo.latestVersions('portfolio_item', [id])).get(id));
}

/** Checks references and builds the column values for a create or edit. */
/** Plain column values: valid for both create and update, and checked by name by tsc. */
type PortfolioFields = Partial<Prisma.portfolio_itemsUncheckedCreateInput>;

async function portfolioData(
  body: CreatePortfolioBody | PatchPortfolioBody,
  current: PortfolioRow | null,
): Promise<PortfolioFields> {
  const data: PortfolioFields = {};
  if (body.service !== undefined) {
    if (body.service === null) data.service_id = null;
    else {
      const service = await repo.serviceByCode(body.service);
      if (!service) {
        throw new AppError(422, 'UNKNOWN_SERVICE', `There is no service "${body.service}"`);
      }
      data.service_id = service.id;
    }
  }
  if (body.languages !== undefined) {
    const known = await repo.knownLanguageCodes(body.languages);
    const unknown = body.languages.filter((c) => !known.has(c));
    if (unknown.length > 0) {
      throw new AppError(422, 'UNKNOWN_LANGUAGE', 'Unknown language codes', { languages: unknown });
    }
    data.languages = [...new Set(body.languages)];
  }
  if (body.project_id) {
    if (!(await repo.projectClient(body.project_id))) {
      throw new AppError(422, 'UNKNOWN_PROJECT', 'There is no such project');
    }
  }
  const cover =
    body.cover_file_id !== undefined ? body.cover_file_id : (current?.cover_file_id ?? null);
  const content = body.body ?? (current?.body as { cover_alt?: { en?: string } } | undefined);
  await assertWebsiteMedia([body.cover_file_id ?? null], 'image');
  if (body.body) await assertWebsiteMedia(imageFileIds(body.body));
  if (cover && !content?.cover_alt?.en) {
    throw new ValidationError('The cover image needs alt text', {
      issues: [
        {
          path: 'body.cover_alt',
          code: 'required',
          message: 'Describe the cover image in English (and Chichewa if you can)',
        },
      ],
    });
  }
  for (const key of [
    'slug',
    'title',
    'summary',
    'sector',
    'client_name',
    'year',
    'cover_file_id',
    'project_id',
    'is_featured',
    'sort_order',
    'consent_status',
  ] as const satisfies readonly (keyof PortfolioFields)[]) {
    if (body[key] !== undefined) Object.assign(data, { [key]: body[key] });
  }
  if (body.body !== undefined) data.body = body.body;
  return data;
}

/** Records consent given (who, when, how) and, for a project's client, a consent record. */
async function recordPortfolioConsent(
  tx: Prisma.TransactionClient,
  user: AuthUser,
  row: PortfolioRow,
  note: string,
  context: AuditContext,
) {
  let consentRecordId: string | null = null;
  if (row.project_id) {
    const project = await repo.projectClient(row.project_id);
    if (project?.client_user_id) {
      const record = await repo.insertConsent(tx, {
        userId: project.client_user_id,
        projectId: project.id,
        consentType: 'portfolio_use',
        granted: true,
        evidence: { recorded_by: user.id, note, portfolio_item_id: row.id, source: 'cms' },
      });
      consentRecordId = record.id;
      await repo.updatePortfolio(tx, row.id, { consent_record_id: record.id });
    }
  }
  await auditService.log({
    action: 'portfolio.consent',
    entityType: 'portfolio_item',
    entityId: row.id,
    after: {
      consent_status: row.consent_status,
      note,
      recorded_by: user.id,
      recorded_at: new Date().toISOString(),
      consent_record_id: consentRecordId,
    },
    context,
    tx,
  });
}

const slugTaken = (slug: string) =>
  new AppError(409, 'SLUG_TAKEN', 'This address is already used by another case study', { slug });

/* ---- Visible-flag items: shared delete rule ----------------------------------- */

async function removeOrHide<T>(options: {
  entityType: string;
  id: string;
  flag: string;
  visibleNow: boolean;
  before: T;
  hide: (tx: Prisma.TransactionClient) => Promise<unknown>;
  remove: (tx: Prisma.TransactionClient) => Promise<unknown>;
  context: AuditContext;
}) {
  const shown =
    options.visibleNow || (await repo.wasEverShown(options.entityType, options.id, options.flag));
  await repo.transaction(async (tx) => {
    if (shown) await options.hide(tx);
    else await options.remove(tx);
    await auditService.log({
      action: `${options.entityType}.${shown ? 'hide' : 'delete'}`,
      entityType: options.entityType,
      entityId: options.id,
      before: options.before,
      after: shown ? { [options.flag]: false } : null,
      context: options.context,
      tx,
    });
  });
  return shown
    ? {
        deleted: false,
        hidden: true,
        message: 'It was public before, so it is hidden and kept instead of deleted.',
      }
    : { deleted: true, hidden: false };
}

/* ---- Partners, testimonials, team, FAQs mapping --------------------------------- */

async function toPartners(rows: PartnerRow[]) {
  const urls = await mediaUrls(rows.map((r) => r.logo_file_id));
  return rows.map((r) => ({
    ...r,
    logo_url: r.logo_file_id ? (urls.get(r.logo_file_id) ?? null) : null,
  }));
}

const testimonialConsented = (row: Pick<TestimonialRow, 'consent_records' | 'portfolio_items'>) =>
  Boolean(
    (row.consent_records &&
      row.consent_records.granted &&
      !row.consent_records.withdrawn_at &&
      TESTIMONIAL_CONSENT_TYPES.includes(row.consent_records.consent_type)) ||
    (row.portfolio_items && CONSENTED.includes(row.portfolio_items.consent_status)),
  );

async function toTestimonials(rows: TestimonialRow[]) {
  const urls = await mediaUrls(rows.map((r) => r.avatar_file_id));
  return rows.map((r) => ({
    id: r.id,
    author_name: r.author_name,
    author_role: r.author_role,
    organisation_name: r.organisation_name,
    quote: r.quote,
    rating: r.rating,
    avatar_file_id: r.avatar_file_id,
    avatar_url: r.avatar_file_id ? (urls.get(r.avatar_file_id) ?? null) : null,
    portfolio_item: r.portfolio_items,
    consent_record_id: r.consent_record_id,
    has_consent: testimonialConsented(r),
    is_visible: r.is_visible,
    sort_order: r.sort_order,
    missing_translations: missingChichewa({ quote: r.quote }),
    created_at: r.created_at,
    updated_at: r.updated_at,
  }));
}

async function toTeam(rows: TeamRow[]) {
  const urls = await mediaUrls(rows.map((r) => r.photo_file_id));
  return rows.map((r) => ({
    ...r,
    photo_url: r.photo_file_id ? (urls.get(r.photo_file_id) ?? null) : null,
    missing_translations: missingChichewa({ role_title: r.role_title, bio: r.bio }),
  }));
}

const toFaq = (r: FaqRow) => ({
  ...r,
  missing_translations: missingChichewa({ question: r.question, answer: r.answer }),
});

const toStat = (r: StatRow) => ({
  key: r.stat_key,
  label: r.label,
  value: r.value_number.toFixed(2),
  is_automatic: r.is_automatic,
  updated_at: r.updated_at,
});

/* ---- Service ----------------------------------------------------------------------- */

export const adminCmsItemsService = {
  /* Portfolio */

  async listPortfolio(query: ListPortfolioQuery, url: string) {
    const where: Prisma.portfolio_itemsWhereInput = {
      ...(query.status && { status: query.status }),
      ...(query.consent_status && { consent_status: query.consent_status }),
      ...(query.service && { services: { code: query.service } }),
      ...(query.featured !== undefined && { is_featured: query.featured }),
      ...(query.q && {
        OR: [
          { slug: { contains: query.q, mode: 'insensitive' } },
          { title: { path: ['en'], string_contains: query.q } },
          { client_name: { contains: query.q, mode: 'insensitive' } },
        ],
      }),
    };
    const { rows, total } = await repo.listPortfolio({
      where,
      orderBy: orderByArgs(query.sort),
      ...pageArgs(query),
    });
    const versions = await repo.latestVersions(
      'portfolio_item',
      rows.map((r) => r.id),
    );
    const items = await Promise.all(rows.map((r) => toPortfolio(r, versions.get(r.id))));
    return buildPage(items, total, query, url);
  },

  getPortfolio: portfolioDetail,

  async createPortfolio(user: AuthUser, body: CreatePortfolioBody, context: AuditContext) {
    if (await repo.portfolioSlugTaken(body.slug, null)) throw slugTaken(body.slug);
    const data = await portfolioData(body, null);
    let id: string;
    try {
      id = await repo.transaction(async (tx) => {
        const row = await repo.createPortfolio(tx, {
          ...data,
          slug: body.slug,
          title: body.title,
          status: 'draft',
        });
        await auditService.log({
          action: 'portfolio.create',
          entityType: 'portfolio_item',
          entityId: row.id,
          after: { slug: row.slug, ...portfolioDraft(row), consent_status: row.consent_status },
          context,
          tx,
        });
        if (CONSENTED.includes(row.consent_status)) {
          await recordPortfolioConsent(tx, user, row, body.consent_note!, context);
        }
        return row.id;
      });
    } catch (err) {
      if (isUniqueViolation(err)) throw slugTaken(body.slug);
      throw err;
    }
    return portfolioDetail(id);
  },

  async updatePortfolio(
    user: AuthUser,
    id: string,
    body: PatchPortfolioBody,
    context: AuditContext,
  ) {
    const current = await repo.findPortfolio(id);
    if (!current) throw notFound('Portfolio item');
    const version = (await repo.latestVersions('portfolio_item', [id])).get(id);
    const slugChanges = body.slug !== undefined && body.slug !== current.slug;
    if (slugChanges && (current.status !== 'draft' || version) && !body.reason) {
      throw new ValidationError('Give a reason to change the address of a published case study', {
        issues: [
          { path: 'reason', code: 'required', message: 'The old address is kept in the audit log' },
        ],
      });
    }
    if (slugChanges && (await repo.portfolioSlugTaken(body.slug!, id))) throw slugTaken(body.slug!);
    const data = await portfolioData(body, current);
    try {
      await repo.transaction(async (tx) => {
        await repo.lockPortfolio(tx, id);
        const before = (await repo.findPortfolio(id, tx))!;
        const after = await repo.updatePortfolio(tx, id, data);
        await auditService.log({
          action: 'portfolio.update',
          entityType: 'portfolio_item',
          entityId: id,
          before: {
            slug: before.slug,
            ...portfolioDraft(before),
            consent_status: before.consent_status,
          },
          after: {
            slug: after.slug,
            ...portfolioDraft(after),
            consent_status: after.consent_status,
          },
          context,
          tx,
        });
        if (slugChanges) {
          await auditService.log({
            action: 'portfolio.slug_change',
            entityType: 'portfolio_item',
            entityId: id,
            before: { slug: before.slug },
            after: { slug: after.slug, old_slug: before.slug, reason: body.reason ?? null },
            context,
            tx,
          });
        }
        if (
          body.consent_status &&
          body.consent_status !== before.consent_status &&
          CONSENTED.includes(body.consent_status)
        ) {
          await recordPortfolioConsent(tx, user, after, body.consent_note!, context);
        }
      });
    } catch (err) {
      if (isUniqueViolation(err)) throw slugTaken(body.slug!);
      throw err;
    }
    return portfolioDetail(id);
  },

  /** Needs the client's consent (approved, or anonymised: the client name is never shown). */
  async publishPortfolio(user: AuthUser, id: string, body: PublishBody, context: AuditContext) {
    const row = await repo.findPortfolio(id);
    if (!row) throw notFound('Portfolio item');
    if (!CONSENTED.includes(row.consent_status)) {
      throw consentRequired(
        "Record the client's consent first (consent_status approved or anonymised)",
      );
    }
    await assertWebsiteMedia([row.cover_file_id]);
    await assertWebsiteMedia(imageFileIds(row.body));
    const versionNo = await repo.transaction(async (tx) => {
      await repo.lockPortfolio(tx, id);
      const current = (await repo.findPortfolio(id, tx))!;
      const draft = portfolioDraft(current);
      const version = await repo.insertVersion(tx, {
        entityType: 'portfolio_item',
        entityId: id,
        snapshot: { ...draft, draft_hash: contentHash(draft) },
        createdBy: user.id,
        note: body.note ?? null,
      });
      await repo.updatePortfolio(tx, id, { status: 'published' });
      await auditService.log({
        action: 'portfolio.publish',
        entityType: 'portfolio_item',
        entityId: id,
        before: { status: current.status },
        after: {
          status: 'published',
          version_no: version.version_no,
          consent_status: current.consent_status,
        },
        context,
        tx,
      });
      return version.version_no;
    });
    const item = await portfolioDetail(id);
    return { item, version_no: versionNo, missing_translations: item.missing_translations };
  },

  /** Archive (never deleted once published); a never-published draft is deleted. */
  async deletePortfolio(id: string, context: AuditContext) {
    const row = await repo.findPortfolio(id);
    if (!row) throw notFound('Portfolio item');
    const version = (await repo.latestVersions('portfolio_item', [id])).get(id);
    const published = row.status !== 'draft' || version !== undefined;
    await repo.transaction(async (tx) => {
      if (published) await repo.updatePortfolio(tx, id, { status: 'archived' });
      else await repo.deletePortfolio(tx, id);
      await auditService.log({
        action: published ? 'portfolio.archive' : 'portfolio.delete',
        entityType: 'portfolio_item',
        entityId: id,
        before: { slug: row.slug, status: row.status, ...portfolioDraft(row) },
        after: published ? { status: 'archived' } : null,
        context,
        tx,
      });
    });
    return published
      ? { deleted: false, archived: true, message: 'It was published, so it is archived instead.' }
      : { deleted: true, archived: false };
  },

  /* Partners */

  async listPartners(query: ListVisibleQuery, url: string) {
    const where: Prisma.partnersWhereInput = {
      ...(query.visible !== undefined && { is_visible: query.visible }),
      ...(query.q && { name: { contains: query.q, mode: 'insensitive' } }),
    };
    const { rows, total } = await repo.listPartners({
      where,
      orderBy: orderByArgs(query.sort),
      ...pageArgs(query),
    });
    return buildPage(await toPartners(rows), total, query, url);
  },

  async savePartner(
    user: AuthUser,
    id: string | null,
    body: CreatePartnerBody | PatchPartnerBody,
    context: AuditContext,
  ) {
    const current = id ? await repo.findPartner(id) : null;
    if (id && !current) throw notFound('Partner');
    await assertWebsiteMedia([body.logo_file_id]);
    const consentAt =
      body.consent_recorded === true
        ? new Date()
        : body.consent_recorded === false
          ? null
          : (current?.consent_at ?? null);
    const visible =
      body.consent_recorded === false ? false : (body.is_visible ?? current?.is_visible ?? false);
    if (visible && !consentAt) {
      throw consentRequired(
        "Record the organisation's consent (consent_recorded) before showing it",
      );
    }
    const data = {
      ...(body.name !== undefined && { name: body.name }),
      ...(body.logo_file_id !== undefined && { logo_file_id: body.logo_file_id }),
      ...(body.website_url !== undefined && { website_url: body.website_url }),
      ...(body.partner_type !== undefined && { partner_type: body.partner_type }),
      ...(body.sort_order !== undefined && { sort_order: body.sort_order }),
      consent_at: consentAt,
      is_visible: visible,
    };
    const saved = await repo.transaction(async (tx) => {
      const row = current
        ? await repo.updatePartner(tx, current.id, data)
        : await repo.createPartner(tx, { ...data, name: body.name! });
      await auditService.log({
        action: current ? 'partner.update' : 'partner.create',
        entityType: 'partner',
        entityId: row.id,
        before: current,
        after: {
          ...row,
          ...(body.consent_recorded !== undefined && {
            consent_change: {
              recorded: body.consent_recorded,
              note: body.consent_note ?? null,
              by: user.id,
            },
          }),
        },
        context,
        tx,
      });
      return row;
    });
    return (await toPartners([saved]))[0];
  },

  async deletePartner(id: string, context: AuditContext) {
    const row = await repo.findPartner(id);
    if (!row) throw notFound('Partner');
    return removeOrHide({
      entityType: 'partner',
      id,
      flag: 'is_visible',
      visibleNow: row.is_visible,
      before: row,
      hide: (tx) => repo.updatePartner(tx, id, { is_visible: false }),
      remove: (tx) => repo.deletePartner(tx, id),
      context,
    });
  },

  /* Testimonials */

  async listTestimonials(query: ListVisibleQuery, url: string) {
    const where: Prisma.testimonialsWhereInput = {
      ...(query.visible !== undefined && { is_visible: query.visible }),
      ...(query.q && {
        OR: [
          { author_name: { contains: query.q, mode: 'insensitive' } },
          { organisation_name: { contains: query.q, mode: 'insensitive' } },
        ],
      }),
    };
    const { rows, total } = await repo.listTestimonials({
      where,
      orderBy: orderByArgs(query.sort),
      ...pageArgs(query),
    });
    return buildPage(await toTestimonials(rows), total, query, url);
  },

  async saveTestimonial(
    user: AuthUser,
    id: string | null,
    body: CreateTestimonialBody | PatchTestimonialBody,
    context: AuditContext,
  ) {
    const current = id ? await repo.findTestimonial(id) : null;
    if (id && !current) throw notFound('Testimonial');
    await assertWebsiteMedia([body.avatar_file_id]);
    if (body.consent_record_id && body.consent) {
      throw new ValidationError('Send consent_record_id or consent, not both');
    }
    let portfolio = current?.portfolio_items ?? null;
    if (body.portfolio_item_id !== undefined) {
      portfolio = body.portfolio_item_id
        ? await repo
            .portfolioConsent(body.portfolio_item_id)
            .then((p) => (p ? { ...p, slug: '' } : null))
        : null;
      if (body.portfolio_item_id && !portfolio) {
        throw new AppError(422, 'UNKNOWN_PORTFOLIO_ITEM', 'There is no such portfolio item');
      }
    }
    let record = current?.consent_records ?? null;
    if (body.consent_record_id !== undefined) {
      record = body.consent_record_id ? await repo.findConsent(body.consent_record_id) : null;
      if (
        body.consent_record_id &&
        (!record ||
          !record.granted ||
          record.withdrawn_at ||
          !TESTIMONIAL_CONSENT_TYPES.includes(record.consent_type))
      ) {
        throw new AppError(
          422,
          'INVALID_CONSENT_RECORD',
          'Use a granted, not withdrawn portfolio_use or marketing consent record',
        );
      }
    }
    if (body.consent) {
      const person = await repo.findUser(body.consent.user_id);
      if (!person || person.user_type !== 'client') {
        throw new AppError(
          422,
          'INVALID_CONSENT_USER',
          'Consent can be recorded for a client account only',
        );
      }
    }
    const visible = body.is_visible ?? current?.is_visible ?? false;
    const consented =
      Boolean(body.consent) ||
      testimonialConsented({ consent_records: record, portfolio_items: portfolio });
    if (visible && !consented) {
      throw consentRequired(
        "Record the client's consent (consent or consent_record_id) or link a consented case study",
      );
    }
    const saved = await repo.transaction(async (tx) => {
      let consentRecordId = body.consent_record_id;
      if (body.consent) {
        const created = await repo.insertConsent(tx, {
          userId: body.consent.user_id,
          projectId: null,
          consentType: 'portfolio_use',
          granted: true,
          evidence: { recorded_by: user.id, note: body.consent.note, source: 'cms_testimonial' },
        });
        consentRecordId = created.id;
      }
      const data = {
        ...(body.author_name !== undefined && { author_name: body.author_name }),
        ...(body.author_role !== undefined && { author_role: body.author_role }),
        ...(body.organisation_name !== undefined && { organisation_name: body.organisation_name }),
        ...(body.quote !== undefined && { quote: body.quote }),
        ...(body.rating !== undefined && { rating: body.rating }),
        ...(body.avatar_file_id !== undefined && { avatar_file_id: body.avatar_file_id }),
        ...(body.portfolio_item_id !== undefined && { portfolio_item_id: body.portfolio_item_id }),
        ...(consentRecordId !== undefined && { consent_record_id: consentRecordId }),
        ...(body.sort_order !== undefined && { sort_order: body.sort_order }),
        is_visible: visible,
      };
      const row = current
        ? await repo.updateTestimonial(tx, current.id, data)
        : await repo.createTestimonial(tx, {
            ...data,
            author_name: body.author_name!,
            quote: body.quote!,
          });
      await auditService.log({
        action: current ? 'testimonial.update' : 'testimonial.create',
        entityType: 'testimonial',
        entityId: row.id,
        before: current,
        after: {
          ...row,
          ...(body.consent && { consent_recorded: { by: user.id, note: body.consent.note } }),
        },
        context,
        tx,
      });
      return row;
    });
    return (await toTestimonials([saved]))[0];
  },

  async deleteTestimonial(id: string, context: AuditContext) {
    const row = await repo.findTestimonial(id);
    if (!row) throw notFound('Testimonial');
    return removeOrHide({
      entityType: 'testimonial',
      id,
      flag: 'is_visible',
      visibleNow: row.is_visible,
      before: row,
      hide: (tx) => repo.updateTestimonial(tx, id, { is_visible: false }),
      remove: (tx) => repo.deleteTestimonial(tx, id),
      context,
    });
  },

  /* Team */

  async listTeam(query: ListTeamQuery, url: string) {
    const where: Prisma.team_membersWhereInput = {
      ...(query.public !== undefined && { is_public: query.public }),
      ...(query.q && { name: { contains: query.q, mode: 'insensitive' } }),
    };
    const { rows, total } = await repo.listTeam({
      where,
      orderBy: orderByArgs(query.sort),
      ...pageArgs(query),
    });
    return buildPage(await toTeam(rows), total, query, url);
  },

  async saveTeamMember(
    id: string | null,
    body: CreateTeamBody | PatchTeamBody,
    context: AuditContext,
  ) {
    const current = id ? await repo.findTeamMember(id) : null;
    if (id && !current) throw notFound('Team member');
    await assertWebsiteMedia([body.photo_file_id]);
    if (body.user_id && !(await repo.findUser(body.user_id))) {
      throw new AppError(422, 'UNKNOWN_USER', 'There is no such user');
    }
    const data = {
      ...(body.user_id !== undefined && { user_id: body.user_id }),
      ...(body.name !== undefined && { name: body.name }),
      ...(body.role_title !== undefined && { role_title: body.role_title }),
      ...(body.bio !== undefined && { bio: body.bio ?? {} }),
      ...(body.photo_file_id !== undefined && { photo_file_id: body.photo_file_id }),
      ...(body.sort_order !== undefined && { sort_order: body.sort_order }),
      is_public: body.is_public ?? current?.is_public ?? false,
    };
    const saved = await repo.transaction(async (tx) => {
      const row = current
        ? await repo.updateTeamMember(tx, current.id, data)
        : await repo.createTeamMember(tx, {
            ...data,
            name: body.name!,
            role_title: body.role_title!,
          });
      await auditService.log({
        action: current ? 'team_member.update' : 'team_member.create',
        entityType: 'team_member',
        entityId: row.id,
        before: current,
        after: row,
        context,
        tx,
      });
      return row;
    });
    return (await toTeam([saved]))[0];
  },

  async deleteTeamMember(id: string, context: AuditContext) {
    const row = await repo.findTeamMember(id);
    if (!row) throw notFound('Team member');
    return removeOrHide({
      entityType: 'team_member',
      id,
      flag: 'is_public',
      visibleNow: row.is_public,
      before: row,
      hide: (tx) => repo.updateTeamMember(tx, id, { is_public: false }),
      remove: (tx) => repo.deleteTeamMember(tx, id),
      context,
    });
  },

  /* FAQs */

  async listFaqs(query: ListFaqsQuery, url: string) {
    const where: Prisma.faqsWhereInput = {
      ...(query.category && { category: query.category }),
      ...(query.published !== undefined && { is_published: query.published }),
      ...(query.q && { question: { path: ['en'], string_contains: query.q } }),
    };
    const { rows, total } = await repo.listFaqs({
      where,
      orderBy: orderByArgs(query.sort),
      ...pageArgs(query),
    });
    return buildPage(rows.map(toFaq), total, query, url);
  },

  async saveFaq(id: string | null, body: CreateFaqBody | PatchFaqBody, context: AuditContext) {
    const current = id ? await repo.findFaq(id) : null;
    if (id && !current) throw notFound('FAQ');
    const data = {
      ...(body.category !== undefined && { category: body.category }),
      ...(body.question !== undefined && { question: body.question }),
      ...(body.answer !== undefined && { answer: body.answer }),
      ...(body.sort_order !== undefined && { sort_order: body.sort_order }),
      is_published: body.is_published ?? current?.is_published ?? false,
    };
    const saved = await repo.transaction(async (tx) => {
      const row = current
        ? await repo.updateFaq(tx, current.id, data)
        : await repo.createFaq(tx, {
            ...data,
            category: body.category!,
            question: body.question!,
            answer: body.answer!,
          });
      await auditService.log({
        action: current ? 'faq.update' : 'faq.create',
        entityType: 'faq',
        entityId: row.id,
        before: current,
        after: row,
        context,
        tx,
      });
      return row;
    });
    return toFaq(saved);
  },

  /**
   * One transaction. ids must be exactly the FAQs of the category (or every FAQ when no
   * category is given), each once; they get sort_order 1, 2, 3... in that order.
   */
  async reorderFaqs(body: ReorderFaqsBody, context: AuditContext) {
    const ids = await repo.transaction(async (tx) => {
      const existing = await repo.lockFaqs(tx, body.category ?? null);
      const known = new Set(existing.map((r) => r.id));
      const sent = new Set(body.ids);
      const missing = existing.filter((r) => !sent.has(r.id)).map((r) => r.id);
      const unknown = body.ids.filter((id) => !known.has(id));
      if (missing.length > 0 || unknown.length > 0) {
        throw new AppError(
          422,
          'FAQ_SET_MISMATCH',
          body.category
            ? `List every FAQ of the category "${body.category}" exactly once`
            : 'List every FAQ exactly once',
          { missing, unknown },
        );
      }
      const before = [...existing].sort((a, b) => a.sort_order - b.sort_order).map((r) => r.id);
      await repo.setFaqOrder(tx, body.ids);
      await auditService.log({
        action: 'faq.reorder',
        entityType: 'faq',
        entityId: null,
        before: { category: body.category ?? null, order: before },
        after: { category: body.category ?? null, order: body.ids },
        context,
        tx,
      });
      return body.ids;
    });
    return { results: (await repo.faqsByIds(ids)).map(toFaq) };
  },

  async deleteFaq(id: string, context: AuditContext) {
    const row = await repo.findFaq(id);
    if (!row) throw notFound('FAQ');
    return removeOrHide({
      entityType: 'faq',
      id,
      flag: 'is_published',
      visibleNow: row.is_published,
      before: row,
      hide: (tx) => repo.updateFaq(tx, id, { is_published: false }),
      remove: (tx) => repo.deleteFaq(tx, id),
      context,
    });
  },

  /* Stats */

  /** Sets manual statistics (new keys need a label). Automatic ones are refused. */
  async putStats(body: PutStatsBody, context: AuditContext) {
    await repo.transaction(async (tx) => {
      const keys = body.stats.map((s) => s.key);
      const existing = new Map((await repo.lockStats(tx, keys)).map((r) => [r.stat_key, r]));
      const automatic = keys.filter((k) => existing.get(k)?.is_automatic);
      if (automatic.length > 0) {
        throw new AppError(
          409,
          'STAT_IS_AUTOMATIC',
          'These statistics are calculated automatically',
          {
            keys: automatic,
          },
        );
      }
      const noLabel = body.stats.filter((s) => !existing.has(s.key) && !s.label).map((s) => s.key);
      if (noLabel.length > 0) {
        throw new ValidationError('A new statistic needs a label', {
          issues: noLabel.map((k) => ({ path: 'stats', code: 'required', message: `${k}: label` })),
        });
      }
      for (const s of body.stats) {
        const before = existing.get(s.key);
        const after = await repo.upsertStat(tx, { key: s.key, label: s.label, value: s.value });
        await auditService.log({
          action: 'site_stat.update',
          entityType: 'site_stat',
          entityId: after.id,
          before: before ? toStat(before) : null,
          after: toStat(after),
          context,
          tx,
        });
      }
    });
    return { results: (await repo.listStats()).map(toStat) };
  },
};
