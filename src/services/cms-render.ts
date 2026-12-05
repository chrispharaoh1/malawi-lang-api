import { localizeDeep, pickText } from '../common/localize.js';
import type { Language } from '../middleware/language.js';

/*
 * Renders a CMS page the way the public API serves it. Used by GET /public/pages/{slug}
 * (published snapshot) and GET /admin/cms/pages/{id}/preview (draft), so a preview always
 * matches what visitors will see.
 */

export interface RenderableSection {
  id: string;
  section_type: string;
  sort_order: number;
  is_visible: boolean;
  content: unknown;
}

export interface RenderablePage {
  slug: string;
  page_type: string;
  title: unknown;
  seo: unknown;
  sections: readonly RenderableSection[];
  published_at: Date | null;
  updated_at: Date;
}

/** Stored in content_versions.snapshot when a page is published. */
export interface PageSnapshot {
  page_type: string;
  title: unknown;
  seo: unknown;
  sections: RenderableSection[];
  draft_hash: string;
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** Every image file id inside stored content (image blocks at any depth). */
export function imageFileIds(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(imageFileIds);
  if (!isObject(value)) return [];
  const own = value.type === 'image' && typeof value.file_id === 'string' ? [value.file_id] : [];
  return [...own, ...Object.values(value).flatMap(imageFileIds)];
}

/** Adds `url` to every image block; files that may not be shown get url null. */
export function withImageUrls(value: unknown, urls: ReadonlyMap<string, string | null>): unknown {
  if (Array.isArray(value)) return value.map((v) => withImageUrls(v, urls));
  if (!isObject(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) out[k] = withImageUrls(v, urls);
  if (value.type === 'image' && typeof value.file_id === 'string') {
    out.url = urls.get(value.file_id) ?? null;
  }
  return out;
}

/** Image ids used by the visible sections of a page. */
export const pageImageIds = (page: Pick<RenderablePage, 'sections'>) =>
  page.sections.filter((s) => s.is_visible).flatMap((s) => imageFileIds(s.content));

export function renderPage(
  page: RenderablePage,
  language: Language,
  urls: ReadonlyMap<string, string | null>,
) {
  return {
    slug: page.slug,
    page_type: page.page_type,
    title: pickText(page.title, language),
    seo: localizeDeep(page.seo, language),
    published_at: page.published_at?.toISOString() ?? null,
    updated_at: page.updated_at.toISOString(),
    sections: [...page.sections]
      .filter((s) => s.is_visible)
      .sort((a, b) => a.sort_order - b.sort_order)
      .map((s) => ({
        id: s.id,
        section_type: s.section_type,
        sort_order: s.sort_order,
        content: localizeDeep(withImageUrls(s.content, urls), language),
      })),
  };
}

/** A stored snapshot, or null when the value is not one (pages published before snapshots). */
export function asPageSnapshot(value: unknown): PageSnapshot | null {
  if (!isObject(value) || !Array.isArray(value.sections) || typeof value.page_type !== 'string') {
    return null;
  }
  return value as unknown as PageSnapshot;
}
