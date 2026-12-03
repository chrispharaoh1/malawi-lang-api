import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ValidationError } from './errors.js';
import {
  buildCursorPage,
  buildPage,
  cursorWhere,
  decodeCursor,
  encodeCursor,
  orderByArgs,
  pageArgs,
  pageQuerySchema,
  parseSort,
  sortParam,
} from './pagination.js';

describe('pageQuerySchema', () => {
  it('applies defaults', () => {
    expect(pageQuerySchema.parse({})).toEqual({ page: 1, page_size: 20 });
  });

  it('coerces strings and trims q', () => {
    expect(pageQuerySchema.parse({ page: '3', page_size: '50', q: '  hello ' })).toEqual({
      page: 3,
      page_size: 50,
      q: 'hello',
    });
  });

  it('rejects page_size above 100 and page below 1', () => {
    expect(pageQuerySchema.safeParse({ page_size: '101' }).success).toBe(false);
    expect(pageQuerySchema.safeParse({ page: '0' }).success).toBe(false);
  });
});

describe('sort', () => {
  const allowed = ['created_at', 'title'] as const;

  it('parses ascending and descending fields', () => {
    expect(parseSort('-created_at,title', allowed)).toEqual([
      { field: 'created_at', direction: 'desc' },
      { field: 'title', direction: 'asc' },
    ]);
  });

  it('rejects fields that are not allow-listed', () => {
    expect(() => parseSort('password_hash', allowed)).toThrow(ValidationError);
  });

  it('sortParam uses the default and reports unknown fields as a Zod issue', () => {
    const schema = sortParam(allowed, '-created_at');
    expect(schema.parse(undefined)).toEqual([{ field: 'created_at', direction: 'desc' }]);
    expect(schema.safeParse('nope').success).toBe(false);
  });

  it('orderByArgs appends an id tiebreaker', () => {
    expect(orderByArgs([{ field: 'title', direction: 'asc' }])).toEqual([
      { title: 'asc' },
      { id: 'asc' },
    ]);
  });
});

describe('buildPage', () => {
  it('returns count, next, previous and results, keeping other query parameters', () => {
    const query = { page: 2, page_size: 10 };
    expect(pageArgs(query)).toEqual({ skip: 10, take: 10 });

    const page = buildPage(['a'], 35, query, '/api/v1/projects?page=2&page_size=10&status=open');
    expect(page).toEqual({
      count: 35,
      next: '/api/v1/projects?page=3&page_size=10&status=open',
      previous: '/api/v1/projects?page_size=10&status=open',
      results: ['a'],
    });
  });

  it('has no next on the last page and no previous on the first', () => {
    const page = buildPage([], 5, { page: 1, page_size: 20 }, '/api/v1/projects');
    expect(page.next).toBeNull();
    expect(page.previous).toBeNull();
  });
});

describe('cursor pagination', () => {
  const row = (minutes: number) => ({
    id: randomUUID(),
    created_at: new Date(Date.UTC(2026, 0, 1, 0, minutes)),
  });

  it('round-trips a cursor', () => {
    const position = { createdAt: new Date('2026-01-01T10:00:00.000Z'), id: randomUUID() };
    expect(decodeCursor(encodeCursor(position))).toEqual(position);
  });

  it('rejects a tampered cursor', () => {
    expect(() => decodeCursor('not-a-cursor')).toThrow(ValidationError);
  });

  it('returns next_cursor only when more rows exist', () => {
    const rows = [row(3), row(2), row(1)];
    const more = buildCursorPage(rows, 2);
    expect(more.results).toHaveLength(2);
    expect(more.next_cursor).not.toBeNull();
    expect(decodeCursor(more.next_cursor!).id).toBe(rows[1].id);

    const done = buildCursorPage(rows, 3);
    expect(done.next_cursor).toBeNull();
  });

  it('builds a keyset where clause', () => {
    const position = { createdAt: new Date('2026-01-01T00:00:00.000Z'), id: randomUUID() };
    expect(cursorWhere(position, 'before')).toEqual({
      OR: [
        { created_at: { lt: position.createdAt } },
        { created_at: position.createdAt, id: { lt: position.id } },
      ],
    });
  });
});
