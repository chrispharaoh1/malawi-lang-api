import { z } from 'zod';
import { ValidationError } from './errors.js';

export const DEFAULT_PAGE_SIZE = 20;
export const MAX_PAGE_SIZE = 100;
export const MAX_SEARCH_LENGTH = 200;

/* ------------------------------------------------------------------------- */
/* Page-number pagination: ?page=&page_size=&q=&sort=                         */
/* ------------------------------------------------------------------------- */

export type SortDirection = 'asc' | 'desc';
export interface SortField<F extends string = string> {
  field: F;
  direction: SortDirection;
}

const emptyToUndefined = (value: unknown) =>
  typeof value === 'string' && value.trim() === '' ? undefined : value;

/** page, page_size and q. Extend it with module filters and a `sort` from sortParam(). */
export const pageQuerySchema = z.object({
  page: z.preprocess(emptyToUndefined, z.coerce.number().int().min(1).default(1)),
  page_size: z.preprocess(
    emptyToUndefined,
    z.coerce.number().int().min(1).max(MAX_PAGE_SIZE).default(DEFAULT_PAGE_SIZE),
  ),
  q: z.preprocess(emptyToUndefined, z.string().trim().max(MAX_SEARCH_LENGTH).optional()),
});
export type PageQuery = z.infer<typeof pageQuerySchema>;

/**
 * Parses a sort string such as "-created_at,title" against an allow-list.
 * A leading "-" means descending. Unknown or repeated fields are rejected.
 */
export function parseSort<F extends string>(value: string, allowed: readonly F[]): SortField<F>[] {
  const seen = new Set<string>();
  return value
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const direction: SortDirection = part.startsWith('-') ? 'desc' : 'asc';
      const field = part.replace(/^[-+]/, '');
      if (!(allowed as readonly string[]).includes(field)) {
        throw new ValidationError(`Cannot sort by "${field}"`, {
          issues: [
            { path: 'sort', code: 'invalid_value', message: `Allowed: ${allowed.join(', ')}` },
          ],
        });
      }
      if (seen.has(field)) {
        throw new ValidationError(`Sort field "${field}" is repeated`, {
          issues: [{ path: 'sort', code: 'invalid_value', message: 'Each field may appear once' }],
        });
      }
      seen.add(field);
      return { field: field as F, direction };
    });
}

/**
 * Zod schema for the `sort` query parameter with an allow-list and a default.
 * Example: pageQuerySchema.extend({ sort: sortParam(['created_at', 'title'], '-created_at') })
 */
export function sortParam<F extends string>(allowed: readonly F[], defaultSort: string) {
  // Check the default once, at startup, so a typo fails fast.
  parseSort(defaultSort, allowed);
  return z
    .preprocess(emptyToUndefined, z.string().max(200).default(defaultSort))
    .transform((value, ctx) => {
      try {
        return parseSort(value, allowed);
      } catch (err) {
        ctx.addIssue({ code: 'custom', message: (err as Error).message });
        return z.NEVER;
      }
    });
}

/** Prisma skip/take for a page. */
export function pageArgs(query: Pick<PageQuery, 'page' | 'page_size'>): {
  skip: number;
  take: number;
} {
  return { skip: (query.page - 1) * query.page_size, take: query.page_size };
}

type OrderKey<O> = Extract<keyof O, string>;

/**
 * Prisma orderBy for parsed sort fields. A unique tiebreaker (default "id") is appended so
 * pages are stable when sorted values are equal.
 *
 * O is the model's OrderBy input (e.g. Prisma.usersOrderByWithRelationInput), given
 * explicitly or taken from the context: every allowed sort field must then be a real field
 * of that model, checked by tsc. (Prisma's own query methods do not catch unknown names in
 * objects with several keys: see docs/Phase1_Status.md, "Type safety of Prisma queries".)
 */
export function orderByArgs<O extends object>(
  sort: readonly SortField<OrderKey<O>>[],
  tiebreaker: OrderKey<O> | null = 'id' as OrderKey<O>,
): O[] {
  const order = sort.map(({ field, direction }) => ({ [field]: direction }) as O);
  if (tiebreaker && !sort.some((s) => s.field === tiebreaker)) {
    order.push({ [tiebreaker]: 'asc' } as O);
  }
  return order;
}

export interface Page<T> {
  count: number;
  next: string | null;
  previous: string | null;
  results: T[];
}

/** Returns `url` with `page` set (or removed when page is 1), keeping all other parameters. */
function withPage(url: string, page: number): string {
  const parsed = new URL(url, 'http://placeholder');
  if (page <= 1) parsed.searchParams.delete('page');
  else parsed.searchParams.set('page', String(page));
  const search = parsed.searchParams.toString();
  return `${parsed.pathname}${search ? `?${search}` : ''}`;
}

/**
 * Builds { count, next, previous, results }. `url` is the request path with its query string
 * (req.originalUrl); next and previous are the same URL with `page` changed, or null.
 */
export function buildPage<T>(
  results: T[],
  count: number,
  query: Pick<PageQuery, 'page' | 'page_size'>,
  url: string,
): Page<T> {
  const lastPage = Math.max(1, Math.ceil(count / query.page_size));
  return {
    count,
    next: query.page < lastPage ? withPage(url, query.page + 1) : null,
    previous: query.page > 1 ? withPage(url, Math.min(query.page - 1, lastPage)) : null,
    results,
  };
}

/* ------------------------------------------------------------------------- */
/* Cursor pagination (message lists): ?cursor=&limit=                         */
/* ------------------------------------------------------------------------- */

export const DEFAULT_CURSOR_LIMIT = 50;

export const cursorQuerySchema = z.object({
  cursor: z.preprocess(emptyToUndefined, z.string().max(500).optional()),
  limit: z.preprocess(
    emptyToUndefined,
    z.coerce.number().int().min(1).max(MAX_PAGE_SIZE).default(DEFAULT_CURSOR_LIMIT),
  ),
});
export type CursorQuery = z.infer<typeof cursorQuerySchema>;

/** Position of a row in a (created_at, id) ordering. */
export interface CursorPosition {
  createdAt: Date;
  id: string;
}

/** Opaque, URL-safe cursor. */
export function encodeCursor(position: CursorPosition): string {
  return Buffer.from(
    JSON.stringify({ c: position.createdAt.toISOString(), i: position.id }),
    'utf8',
  ).toString('base64url');
}

export function decodeCursor(cursor: string): CursorPosition {
  const invalid = () =>
    new ValidationError('The cursor is not valid', {
      issues: [{ path: 'cursor', code: 'invalid_value', message: 'Malformed cursor' }],
    });
  try {
    const raw = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown;
    const parsed = z.object({ c: z.iso.datetime(), i: z.uuid() }).safeParse(raw);
    if (!parsed.success) throw invalid();
    return { createdAt: new Date(parsed.data.c), id: parsed.data.i };
  } catch {
    throw invalid();
  }
}

/**
 * Prisma `where` fragment for rows strictly before (older than) or after (newer than) a cursor
 * in a (created_at, id) ordering. Combine it with the list's own filters using AND.
 */
export function cursorWhere(position: CursorPosition, direction: 'before' | 'after') {
  const op = direction === 'before' ? 'lt' : 'gt';
  return {
    OR: [
      { created_at: { [op]: position.createdAt } },
      { created_at: position.createdAt, id: { [op]: position.id } },
    ],
  };
}

export interface CursorPage<T> {
  next_cursor: string | null;
  results: T[];
}

/**
 * Query `limit + 1` rows, then pass them here: the extra row only tells whether more exist.
 * next_cursor points at the last returned row, or is null when there are no more.
 */
export function buildCursorPage<T extends { created_at: Date; id: string }>(
  rows: T[],
  limit: number,
): CursorPage<T> {
  const hasMore = rows.length > limit;
  const results = hasMore ? rows.slice(0, limit) : rows;
  const last = results.at(-1);
  return {
    next_cursor: hasMore && last ? encodeCursor({ createdAt: last.created_at, id: last.id }) : null,
    results,
  };
}
