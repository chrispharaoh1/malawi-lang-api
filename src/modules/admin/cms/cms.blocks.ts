import { createHash } from 'node:crypto';
import { z } from 'zod';

/*
 * Website content is stored as structured blocks, never as HTML. The website renders each
 * block with its own component and escapes all text. Allowed blocks: heading, paragraph,
 * list, link, image, button. Text is plain (no markup) and bilingual: { en, ny? }. Links
 * allow https://, mailto:, tel:, site-relative paths (/about) and #anchors only.
 *
 * Sanitising on write: control characters are removed and text that looks like an HTML tag
 * is refused (400), so nothing that a careless renderer could execute is ever stored.
 */

// eslint-disable-next-line no-control-regex -- removing control characters is the point
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
/** <tag, </tag, <!-- or <? : HTML is refused, a plain "<" in text ("2 < 3") is fine. */
const HTML_TAG = /<\s*[/!?]?\s*[a-z]/i;

/** Plain text: trimmed, control characters removed, no HTML tags. */
export const plainText = (max: number, min = 1) =>
  z
    .string()
    .transform((v) => v.replace(CONTROL, '').trim())
    .pipe(
      z
        .string()
        .min(min)
        .max(max)
        .refine((v) => !HTML_TAG.test(v), {
          message: 'HTML is not allowed: use plain text and content blocks',
        }),
    );

/** Bilingual text: English required, Chichewa optional (the website falls back to English). */
export const translated = (max: number) =>
  z
    .object({
      en: plainText(max),
      ny: z.preprocess(
        (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
        plainText(max).optional(),
      ),
    })
    .strict();
export type Translated = z.infer<ReturnType<typeof translated>>;

const SAFE_SCHEMES = ['https:', 'mailto:', 'tel:'];

/** True for https://, mailto:, tel:, /relative/path and #anchor; false for anything else. */
export function isSafeHref(value: string): boolean {
  if (/\s/.test(value) || value.replace(CONTROL, '') !== value) return false;
  if (value.startsWith('#')) return /^#[A-Za-z0-9_-]{1,100}$/.test(value);
  if (value.startsWith('/')) return !value.startsWith('//') && !value.includes('\\');
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (!SAFE_SCHEMES.includes(url.protocol)) return false;
  return url.protocol !== 'https:' || url.hostname.length > 0;
}

export const safeHref = z.string().trim().min(1).max(2000).refine(isSafeHref, {
  message: 'Use an https://, mailto: or tel: link, a path such as /about, or #anchor',
});

/** An https:// address only (partner websites). */
export const httpsUrl = z
  .string()
  .trim()
  .max(2000)
  .refine((v) => v.startsWith('https://') && isSafeHref(v), { message: 'Use an https:// link' });

const image = z
  .object({
    type: z.literal('image'),
    file_id: z.uuid(),
    alt: translated(300),
    caption: translated(300).optional(),
  })
  .strict();

export const BLOCK_TYPES = ['heading', 'paragraph', 'list', 'link', 'image', 'button'] as const;

export const blockSchema = z.discriminatedUnion(
  'type',
  [
    z
      .object({
        type: z.literal('heading'),
        level: z.union([z.literal(2), z.literal(3), z.literal(4)]).default(2),
        text: translated(200),
      })
      .strict(),
    z.object({ type: z.literal('paragraph'), text: translated(5000) }).strict(),
    z
      .object({
        type: z.literal('list'),
        style: z.enum(['bullet', 'number']).default('bullet'),
        items: z.array(translated(500)).min(1).max(50),
      })
      .strict(),
    z.object({ type: z.literal('link'), text: translated(200), href: safeHref }).strict(),
    image,
    z
      .object({
        type: z.literal('button'),
        text: translated(80),
        href: safeHref,
        style: z.enum(['primary', 'secondary']).default('primary'),
      })
      .strict(),
  ],
  { error: `Block type must be one of: ${BLOCK_TYPES.join(', ')}` },
);
export type Block = z.infer<typeof blockSchema>;

export const blocksSchema = z.array(blockSchema).max(100);

/**
 * Section types tell the website which component to use. Data sections (services, stats,
 * faq, portfolio, testimonials, partners, team, voices) take their items from the public
 * endpoints; their content holds the heading and optional blocks.
 */
export const SECTION_TYPES = [
  'hero',
  'content',
  'cta',
  'contact',
  'services',
  'stats',
  'faq',
  'portfolio',
  'testimonials',
  'partners',
  'team',
  'voices',
] as const;

export const sectionContent = z
  .object({
    heading: translated(200).optional(),
    subheading: translated(500).optional(),
    blocks: blocksSchema.default([]),
  })
  .strict();
export type SectionContent = z.infer<typeof sectionContent>;

export const seoSchema = z
  .object({
    title: translated(120).optional(),
    description: translated(300).optional(),
    noindex: z.boolean().optional(),
  })
  .strict();

/* ---- Helpers over stored content ---------------------------------------- */

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** Paths of bilingual values that have English but no Chichewa ("sections[0].blocks[1].text"). */
export function missingChichewa(value: unknown, path = ''): string[] {
  if (Array.isArray(value)) {
    return value.flatMap((item, i) => missingChichewa(item, `${path}[${i}]`));
  }
  if (!isObject(value)) return [];
  const keys = Object.keys(value);
  if (keys.length > 0 && keys.every((k) => k === 'en' || k === 'ny')) {
    const ny = value.ny;
    return typeof value.en === 'string' && (typeof ny !== 'string' || ny.trim() === '')
      ? [path || '(value)']
      : [];
  }
  return keys.flatMap((k) => missingChichewa(value[k], path ? `${path}.${k}` : k));
}

/** JSON with sorted keys, so equal content always gives the same hash. */
function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (isObject(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableJson(value[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

export const contentHash = (value: unknown) =>
  createHash('sha256').update(stableJson(value)).digest('hex');

/* ---- Slugs --------------------------------------------------------------- */

/** Paths the website or API already uses: a page may never take them. */
export const RESERVED_SLUGS = new Set([
  'admin',
  'api',
  'app',
  'auth',
  'login',
  'logout',
  'register',
  'signup',
  'sign-in',
  'sign-up',
  'dashboard',
  'account',
  'me',
  'work',
  'public',
  'portal',
  'partner',
  'webhooks',
  'health',
  'static',
  'assets',
  'media',
  'files',
  'uploads',
  'preview',
  'portfolio',
  'voices',
  'blog',
  'legal',
  'pay',
  'payments',
  'invoices',
  'support',
]);

export const slugSchema = z
  .string()
  .trim()
  .min(2)
  .max(120)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'Use lowercase letters, digits and single hyphens')
  .refine((v) => !RESERVED_SLUGS.has(v), { message: 'This address is reserved' });
