import type { Prisma } from '@prisma/client';
import { AppError, NotFoundError, ValidationError } from '../../../common/errors.js';
import { buildPage, orderByArgs, pageArgs } from '../../../common/pagination.js';
import type { AuthUser } from '../../../common/types.js';
import { storageKeys } from '../../../lib/storage.js';
import type { Language } from '../../../middleware/language.js';
import { auditService, type AuditContext } from '../../../services/audit.service.js';
import {
  asPageSnapshot,
  imageFileIds,
  pageImageIds,
  renderPage,
  type PageSnapshot,
} from '../../../services/cms-render.js';
import { extensionOf, matchesSignature } from '../../../services/file-signature.js';
import { isPublicFile, publicMediaUrl, publicMediaUrls } from '../../../services/public-media.js';
import { storeSmallFile, type ReceivedFile } from '../../../services/small-file.service.js';
import { contentHash, missingChichewa } from './cms.blocks.js';
import {
  cmsRepository as repo,
  isUniqueViolation,
  type FileRow,
  type PageRow,
  type SectionRow,
  type VersionRow,
} from './cms.repository.js';
import type {
  CreatePageBody,
  ListPagesQuery,
  PatchPageBody,
  PatchSectionBody,
  PreviewQuery,
  PublishBody,
  ReplaceSectionsBody,
  UnpublishBody,
} from './cms.schema.js';

/*
 * Pages, sections, preview and media (API_Endpoints.md "Admin > Website content (CMS)").
 *
 * Draft and published: site_pages and page_sections are the draft. Publishing stores a
 * snapshot in content_versions (entity_type "page") and GET /public/pages/{slug} serves the
 * newest snapshot, so edits stay invisible until the next publish. The address (slug) and the
 * status are live: unpublishing or renaming takes effect at once. Pages published before
 * snapshots existed are served from their rows until they are published again.
 */

export const IMAGE_EXTENSIONS = ['png', 'jpg', 'jpeg', 'webp'] as const;
export const IMAGE_MAX_BYTES = 5 * 1024 * 1024;
export const PDF_MAX_BYTES = 10 * 1024 * 1024;
export const MEDIA_MAX_BYTES = PDF_MAX_BYTES;

const slugTaken = (slug: string) =>
  new AppError(409, 'SLUG_TAKEN', 'This address is already used by another page', { slug });

/* ---- Media checks shared by the CMS and voice-artist endpoints --------------- */

type MediaRule = 'image' | 'image_or_pdf' | 'audio';

function mediaProblem(file: FileRow | undefined, rule: MediaRule): string | null {
  if (!file) return 'not_found';
  if (file.scan_status === 'infected' || file.scan_status === 'failed') {
    return 'failed_virus_check';
  }
  if (!isPublicFile(file)) return 'not_website_media';
  if (rule === 'image' && !file.mime_type.startsWith('image/')) return 'not_an_image';
  if (rule === 'audio' && !file.mime_type.startsWith('audio/')) return 'not_audio';
  return null;
}

/**
 * Every file must be website media uploaded through POST /admin/cms/media (or a voice
 * sample), not deleted and not refused by the virus check. Otherwise 422 MEDIA_NOT_USABLE.
 * TODO(launch): the scan-file job now ends every upload in clean, infected or failed (Prompt
 * B7); consider requiring "clean" here (a pending file is still accepted).
 */
export async function assertWebsiteMedia(
  ids: readonly (string | null | undefined)[],
  rule: MediaRule = 'image',
): Promise<void> {
  const wanted = [...new Set(ids.filter((id): id is string => Boolean(id)))];
  if (wanted.length === 0) return;
  const files = new Map((await repo.filesByIds(wanted)).map((f) => [f.id, f]));
  const problems = wanted
    .map((id) => ({ file_id: id, reason: mediaProblem(files.get(id), rule) }))
    .filter((p) => p.reason !== null);
  if (problems.length > 0) {
    throw new AppError(
      422,
      'MEDIA_NOT_USABLE',
      'Use images uploaded through POST /admin/cms/media',
      { files: problems },
    );
  }
}

/** id -> public URL for the given files (null when a file may not be shown). */
export async function mediaUrls(ids: readonly (string | null | undefined)[]) {
  const wanted = ids.filter((id): id is string => Boolean(id));
  return publicMediaUrls(await repo.filesByIds(wanted));
}

/* ---- Mapping --------------------------------------------------------------- */

const draftOf = (page: PageRow) => ({
  page_type: page.page_type,
  title: page.title,
  seo: page.seo,
  sections: page.page_sections.map((s) => ({
    id: s.id,
    section_type: s.section_type,
    sort_order: s.sort_order,
    is_visible: s.is_visible,
    content: s.content,
  })),
});
const draftHash = (page: PageRow) => contentHash(draftOf(page));

export const missingTranslationsOf = (page: PageRow) =>
  missingChichewa({
    title: page.title,
    seo: page.seo,
    sections: page.page_sections.map((s) => s.content),
  });

const hasUnpublishedChanges = (page: PageRow, version: VersionRow | undefined) =>
  !version || asPageSnapshot(version.snapshot)?.draft_hash !== draftHash(page);

const everPublished = (page: PageRow, version: VersionRow | undefined) =>
  page.status !== 'draft' || page.published_at !== null || version !== undefined;

function toSection(s: SectionRow) {
  return {
    id: s.id,
    section_type: s.section_type,
    sort_order: s.sort_order,
    is_visible: s.is_visible,
    content: s.content,
    updated_at: s.updated_at,
  };
}

function toPageSummary(page: PageRow, version: VersionRow | undefined) {
  return {
    id: page.id,
    slug: page.slug,
    page_type: page.page_type,
    title: page.title,
    status: page.status,
    published_at: page.published_at,
    has_unpublished_changes: hasUnpublishedChanges(page, version),
    section_count: page.page_sections.length,
    created_at: page.created_at,
    updated_at: page.updated_at,
    updated_by: page.users,
  };
}

function toPage(page: PageRow, version: VersionRow | undefined) {
  return {
    ...toPageSummary(page, version),
    seo: page.seo,
    sections: page.page_sections.map(toSection),
    published_version: version
      ? {
          version_no: version.version_no,
          published_at: version.created_at,
          published_by: version.users,
          note: version.note,
        }
      : null,
    missing_translations: missingTranslationsOf(page),
  };
}

async function loadPage(id: string) {
  const page = await repo.findPage(id);
  if (!page) throw new NotFoundError('Page not found');
  const version = (await repo.latestVersions('page', [id])).get(id);
  return { page, version };
}

async function pageDetail(id: string) {
  const { page, version } = await loadPage(id);
  return toPage(page, version);
}

/* ---- Service --------------------------------------------------------------- */

export const adminCmsService = {
  async listPages(query: ListPagesQuery, url: string) {
    const where: Prisma.site_pagesWhereInput = {
      ...(query.status && { status: query.status }),
      ...(query.page_type && { page_type: query.page_type }),
      ...(query.q && {
        OR: [
          { slug: { contains: query.q, mode: 'insensitive' } },
          { title: { path: ['en'], string_contains: query.q } },
        ],
      }),
    };
    const { rows, total } = await repo.listPages({
      where,
      orderBy: orderByArgs(query.sort),
      ...pageArgs(query),
    });
    const versions = await repo.latestVersions(
      'page',
      rows.map((r) => r.id),
    );
    return buildPage(
      rows.map((r) => toPageSummary(r, versions.get(r.id))),
      total,
      query,
      url,
    );
  },

  getPage: pageDetail,

  async createPage(user: AuthUser, body: CreatePageBody, context: AuditContext) {
    await assertWebsiteMedia(body.sections.flatMap((s) => imageFileIds(s.content)));
    if (await repo.pageSlugTaken(body.slug, null)) throw slugTaken(body.slug);
    let id: string;
    try {
      id = await repo.transaction(async (tx) => {
        const page = await repo.createPage(tx, {
          slug: body.slug,
          pageType: body.page_type,
          title: body.title,
          seo: body.seo,
          updatedBy: user.id,
        });
        for (const [i, s] of body.sections.entries()) {
          await repo.createSection(tx, {
            pageId: page.id,
            sectionType: s.section_type,
            content: s.content,
            sortOrder: i + 1,
            isVisible: s.is_visible,
          });
        }
        const created = (await repo.findPage(page.id, tx))!;
        await auditService.log({
          action: 'page.create',
          entityType: 'page',
          entityId: page.id,
          after: { slug: created.slug, ...draftOf(created) },
          context,
          tx,
        });
        return page.id;
      });
    } catch (err) {
      if (isUniqueViolation(err)) throw slugTaken(body.slug);
      throw err;
    }
    return pageDetail(id);
  },

  async updatePage(user: AuthUser, id: string, body: PatchPageBody, context: AuditContext) {
    const { page, version } = await loadPage(id);
    const slugChanges = body.slug !== undefined && body.slug !== page.slug;
    if (slugChanges && everPublished(page, version) && !body.reason) {
      throw new ValidationError('Give a reason to change the address of a published page', {
        issues: [
          {
            path: 'reason',
            code: 'required',
            message: 'The old address is kept in the audit log so a redirect can be added',
          },
        ],
      });
    }
    if (slugChanges && (await repo.pageSlugTaken(body.slug!, id))) throw slugTaken(body.slug!);
    try {
      await repo.transaction(async (tx) => {
        await repo.lockPage(tx, id);
        const before = (await repo.findPage(id, tx))!;
        await repo.updatePage(tx, id, {
          ...(body.slug !== undefined && { slug: body.slug }),
          ...(body.page_type !== undefined && { page_type: body.page_type }),
          ...(body.title !== undefined && { title: body.title }),
          ...(body.seo !== undefined && { seo: body.seo }),
          updated_by: user.id,
        });
        const after = (await repo.findPage(id, tx))!;
        await auditService.log({
          action: 'page.update',
          entityType: 'page',
          entityId: id,
          before: {
            slug: before.slug,
            title: before.title,
            seo: before.seo,
            page_type: before.page_type,
          },
          after: {
            slug: after.slug,
            title: after.title,
            seo: after.seo,
            page_type: after.page_type,
          },
          context,
          tx,
        });
        if (slugChanges) {
          await auditService.log({
            action: 'page.slug_change',
            entityType: 'page',
            entityId: id,
            before: { slug: before.slug, status: before.status },
            after: { slug: after.slug, reason: body.reason ?? null, old_slug: before.slug },
            context,
            tx,
          });
        }
      });
    } catch (err) {
      if (isUniqueViolation(err)) throw slugTaken(body.slug!);
      throw err;
    }
    return pageDetail(id);
  },

  async replaceSections(
    user: AuthUser,
    id: string,
    body: ReplaceSectionsBody,
    context: AuditContext,
  ) {
    const { page } = await loadPage(id);
    const own = new Set(page.page_sections.map((s) => s.id));
    const unknown = body.sections.flatMap((s) => (s.id && !own.has(s.id) ? [s.id] : []));
    if (unknown.length > 0) {
      throw new AppError(422, 'UNKNOWN_SECTION', 'Some sections do not belong to this page', {
        section_ids: unknown,
      });
    }
    await assertWebsiteMedia(body.sections.flatMap((s) => imageFileIds(s.content)));
    await repo.transaction(async (tx) => {
      await repo.lockPage(tx, id);
      const before = (await repo.findPage(id, tx))!;
      const keep = body.sections.flatMap((s) => (s.id ? [s.id] : []));
      await repo.deleteSectionsExcept(tx, id, keep);
      for (const [i, s] of body.sections.entries()) {
        const data = {
          section_type: s.section_type,
          content: s.content as Prisma.InputJsonValue,
          sort_order: i + 1,
          is_visible: s.is_visible,
        };
        if (s.id) await repo.updateSection(tx, s.id, data);
        else {
          await repo.createSection(tx, {
            pageId: id,
            sectionType: s.section_type,
            content: data.content,
            sortOrder: data.sort_order,
            isVisible: s.is_visible,
          });
        }
      }
      await repo.updatePage(tx, id, { updated_by: user.id });
      const after = (await repo.findPage(id, tx))!;
      await auditService.log({
        action: 'page.sections_replace',
        entityType: 'page',
        entityId: id,
        before: { sections: draftOf(before).sections },
        after: { sections: draftOf(after).sections },
        context,
        tx,
      });
    });
    return pageDetail(id);
  },

  async updateSection(
    user: AuthUser,
    sectionId: string,
    body: PatchSectionBody,
    context: AuditContext,
  ) {
    const section = await repo.findSection(sectionId);
    if (!section) throw new NotFoundError('Section not found');
    if (body.content) await assertWebsiteMedia(imageFileIds(body.content));
    await repo.transaction(async (tx) => {
      await repo.lockPage(tx, section.page_id);
      const before = (await repo.findSection(sectionId, tx))!;
      const after = await repo.updateSection(tx, sectionId, {
        ...(body.section_type !== undefined && { section_type: body.section_type }),
        ...(body.content !== undefined && { content: body.content }),
        ...(body.is_visible !== undefined && { is_visible: body.is_visible }),
      });
      await repo.updatePage(tx, section.page_id, { updated_by: user.id });
      await auditService.log({
        action: 'page.section_update',
        entityType: 'page_section',
        entityId: sectionId,
        before: toSection(before),
        after: toSection(after),
        context,
        tx,
      });
    });
    const detail = await pageDetail(section.page_id);
    return { section: detail.sections.find((s) => s.id === sectionId), page: detail };
  },

  /** Snapshot the draft and serve it publicly. Missing Chichewa is allowed and reported. */
  async publishPage(user: AuthUser, id: string, body: PublishBody, context: AuditContext) {
    const { page } = await loadPage(id);
    await assertWebsiteMedia(pageImageIds({ sections: page.page_sections }));
    const versionNo = await repo.transaction(async (tx) => {
      await repo.lockPage(tx, id);
      const current = (await repo.findPage(id, tx))!;
      const snapshot: PageSnapshot = { ...draftOf(current), draft_hash: draftHash(current) };
      const version = await repo.insertVersion(tx, {
        entityType: 'page',
        entityId: id,
        snapshot: snapshot as unknown as Prisma.InputJsonValue,
        createdBy: user.id,
        note: body.note ?? null,
      });
      await repo.updatePage(tx, id, {
        status: 'published',
        published_at: new Date(),
        updated_by: user.id,
      });
      await auditService.log({
        action: 'page.publish',
        entityType: 'page',
        entityId: id,
        before: { status: current.status, published_at: current.published_at },
        after: {
          status: 'published',
          slug: current.slug,
          version_no: version.version_no,
          missing_translations: missingTranslationsOf(current),
        },
        context,
        tx,
      });
      return version.version_no;
    });
    const detail = await pageDetail(id);
    return {
      page: detail,
      version_no: versionNo,
      missing_translations: detail.missing_translations,
    };
  },

  async unpublishPage(user: AuthUser, id: string, body: UnpublishBody, context: AuditContext) {
    const { page } = await loadPage(id);
    if (page.status !== 'published') return { page: await pageDetail(id), changed: false };
    await repo.transaction(async (tx) => {
      await repo.lockPage(tx, id);
      await repo.updatePage(tx, id, { status: 'archived', updated_by: user.id });
      await auditService.log({
        action: 'page.unpublish',
        entityType: 'page',
        entityId: id,
        before: { status: page.status, slug: page.slug },
        after: { status: 'archived', reason: body.reason ?? null },
        context,
        tx,
      });
    });
    return { page: await pageDetail(id), changed: true };
  },

  /** The draft rendered exactly as the public page would be. Staff only, never cached. */
  async previewPage(id: string, query: PreviewQuery, language: Language) {
    const { page, version } = await loadPage(id);
    const draft = draftOf(page);
    const urls = await mediaUrls(pageImageIds(draft));
    return {
      preview: true,
      device: query.device,
      status: page.status,
      has_unpublished_changes: hasUnpublishedChanges(page, version),
      missing_translations: missingTranslationsOf(page),
      page: renderPage(
        {
          slug: page.slug,
          ...draft,
          published_at: page.published_at,
          updated_at: page.updated_at,
        },
        language,
        urls,
      ),
    };
  },

  /**
   * POST /admin/cms/media: png, jpg or webp up to 5 MB, or pdf up to 10 MB. SVG is never
   * accepted (it can carry scripts). The first bytes must match the extension. Stored under
   * "site/" (the only prefix served publicly) as files.kind "asset".
   */
  async uploadMedia(user: AuthUser, file: ReceivedFile, context: AuditContext) {
    const extension = extensionOf(file.originalname);
    const isPdf = extension === 'pdf';
    if (!isPdf && !(IMAGE_EXTENSIONS as readonly string[]).includes(extension)) {
      throw new AppError(415, 'UNSUPPORTED_FILE_TYPE', 'Upload a png, jpg, webp or pdf file', {
        extension: extension || null,
        allowed_extensions: [...IMAGE_EXTENSIONS, 'pdf'],
      });
    }
    if (!matchesSignature(extension, file.buffer)) {
      throw new AppError(
        415,
        'FILE_CONTENT_MISMATCH',
        `The file content is not a real .${extension} file`,
        { extension },
      );
    }
    const stored = await storeSmallFile({
      file,
      allowed: isPdf ? ['documents'] : ['images'],
      maxBytes: isPdf ? PDF_MAX_BYTES : IMAGE_MAX_BYTES,
      kind: 'asset',
      projectId: null,
      uploadedBy: user.id,
      keyFor: storageKeys.site,
    });
    const [row] = await repo.filesByIds([stored.id]);
    await auditService.log({
      action: 'cms.media.upload',
      entityType: 'file',
      entityId: stored.id,
      after: {
        original_name: row.original_name,
        mime_type: row.mime_type,
        size_bytes: Number(row.size_bytes),
      },
      context,
    });
    return toMedia(row);
  },
};

export async function toMedia(row: FileRow) {
  return {
    id: row.id,
    original_name: row.original_name,
    mime_type: row.mime_type,
    size_bytes: Number(row.size_bytes),
    kind: row.kind,
    scan_status: row.scan_status,
    url: await publicMediaUrl(row),
    created_at: row.created_at,
  };
}
