/*
 * The endpoint model of docs/api-reference: registered routes joined with the spec rows of
 * docs/API_Endpoints.md and the recorded samples.
 */
import { CHAPTERS, chapterOf, UI_NOTES } from './chapters.js';
import { shapeKey, type CodeRoute, type Samples, type SpecEntry } from './collect.js';
import type { JsonSchema } from './emit-ts.js';
import { maskCall } from './mask.js';
import { shapeToJsonSchema, type ShapeNode } from './shape.js';

export type Source = 'observed' | 'code' | 'planned';

export interface EndpointError {
  status: number;
  code: string;
  message: string;
  /** observed: returned in a recorded test; code: follows from the middleware on the route. */
  from: 'observed' | 'code';
}

export interface Endpoint {
  id: string;
  method: string;
  /** Spec style, relative to /api/v1 (or absolute for routes outside it). */
  path: string;
  /** The real URL path pattern (Express style), null when planned. */
  full_path: string | null;
  chapter: string;
  section: string;
  purpose: string;
  access: string;
  caller: string;
  scope: string;
  phase: number | null;
  status: 'implemented' | 'planned';
  source: Source;
  auth: 'bearer' | 'none' | 'refresh token' | 'api key' | 'provider signature' | 'signed URL';
  headers: { name: string; required: boolean; description: string }[];
  rate_limits: CodeRoute['rateLimits'];
  /** true when the endpoint honours an Idempotency-Key header (required or optional). */
  idempotency_key: boolean;
  /** true when the header is required (money endpoints); false when optional or not read. */
  idempotency_key_required: boolean;
  reauth: 'always' | 'when sensitive' | null;
  upload_field: string | null;
  /**
   * Lists: page (count, next, previous, results), cursor (next_cursor, results) or none (a
   * lookup list: every item in { results }). null for responses that are not lists.
   */
  pagination: 'page' | 'cursor' | 'none' | null;
  /** false for lookup lists, true for page or cursor lists, null when not a list. */
  paginated: boolean | null;
  params: JsonSchema | null;
  query: JsonSchema | null;
  body: JsonSchema | null;
  response: {
    statuses: number[];
    content_types: string[];
    schema: JsonSchema | null;
    shape: ShapeNode | null;
    example: unknown;
    request_example: { query: unknown; body: unknown } | null;
  } | null;
  errors: EndpointError[];
  effects: { audit: string[]; notifications: string[]; jobs: string[]; storage: string[] };
  ui: { screen: string; notes: string | null; related: string[] };
  /** Names in docs/api-reference/types. */
  types: { body?: string; query?: string; response?: string };
  spec_line: number | null;
}

const OUTSIDE_PURPOSE: Record<string, string> = {
  'GET /health': 'Liveness check (same as GET /api/v1/health, kept at the root for load balancers)',
  'GET /health/ready': 'Readiness check (same as GET /api/v1/health/ready)',
  'GET /version': 'Build version and commit (same as GET /api/v1/version)',
};

const anchor = (method: string, path: string) =>
  `${method}-${path}`
    .toLowerCase()
    .replace(/[{}]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');

function callerOf(access: string): { caller: string; scope: string } {
  if (/^[a-z_]+:[a-z_]+$/.test(access)) {
    return {
      caller: `Staff with the \`${access}\` permission`,
      scope:
        "The scope of the permission in the user's roles (all, team or own) filters the records, inside the database query.",
    };
  }
  if (/^Client \(member\)/.test(access)) {
    return {
      caller: 'Client account that belongs to an organisation',
      scope: "The user's organisation.",
    };
  }
  if (/^Client \(owner/.test(access)) {
    return {
      caller: `Client account (${access.replace(/^Client \(|\)$/g, '')} of the organisation)`,
      scope: "The user's organisation.",
    };
  }
  if (/^Client/.test(access)) {
    return {
      caller: 'Client account',
      scope: "Own records, or the organisation's records for organisation members.",
    };
  }
  if (/^Linguist/.test(access))
    return { caller: 'Linguist account', scope: 'Only tasks assigned to the linguist.' };
  if (/^Any user/.test(access)) {
    const note = access.replace(/^Any user ?/, '').replace(/[()]/g, '');
    return {
      caller: 'Any signed-in user (client, staff or linguist)',
      scope: note ? `Checked per record (${note}).` : 'The signed-in user.',
    };
  }
  if (/^Partner key/.test(access))
    return { caller: 'Partner system (X-API-Key)', scope: "The partner's own records." };
  if (/^Provider signature/.test(access))
    return { caller: 'Payment provider', scope: 'Verified by the provider signature.' };
  if (/^Public/.test(access)) {
    const note = access.replace(/^Public ?/, '').replace(/[()]/g, '');
    return { caller: note ? `Anyone (${note})` : 'Anyone, no sign-in', scope: 'None.' };
  }
  return { caller: access, scope: '-' };
}

function authOf(access: string, route: CodeRoute | null): Endpoint['auth'] {
  if (route?.authenticated) return 'bearer';
  if (/refresh token/.test(access)) return 'refresh token';
  if (/Partner key/.test(access)) return 'api key';
  if (/Provider signature/.test(access)) return 'provider signature';
  if (route?.fullPath.startsWith('/dev-storage')) return 'signed URL';
  if (!route && !/^Public/.test(access)) return 'bearer';
  return 'none';
}

function impliedErrors(e: Endpoint, route: CodeRoute): EndpointError[] {
  const out: EndpointError[] = [];
  const add = (status: number, code: string, message: string) =>
    out.push({ status, code, message, from: 'code' });
  if (route.schemas.body || route.schemas.query || route.schemas.params) {
    add(400, 'VALIDATION_ERROR', 'The request is not valid (details.issues lists the fields)');
  }
  if (route.idempotencyKey) {
    add(400, 'IDEMPOTENCY_KEY_REQUIRED', 'The Idempotency-Key header is missing');
    add(422, 'IDEMPOTENCY_KEY_REUSED', 'The key was used for a different request');
  } else if (route.optionalIdempotencyKey) {
    add(400, 'IDEMPOTENCY_KEY_INVALID', 'The Idempotency-Key header is not 8 to 64 characters');
    add(422, 'IDEMPOTENCY_KEY_REUSED', 'The key was used for a different request');
    add(
      409,
      'IDEMPOTENCY_REQUEST_IN_PROGRESS',
      'A request with the same key is still running: retry shortly',
    );
  }
  if (route.authenticated) {
    add(401, 'UNAUTHORIZED', 'No or invalid access token');
    add(401, 'TOKEN_EXPIRED', 'The access token has expired: refresh it');
  }
  if (/^[a-z_]+:[a-z_]+$/.test(e.access))
    add(403, 'PERMISSION_DENIED', `The user does not have ${e.access}`);
  else if (route.authenticated && /^(Client|Linguist)/.test(e.access)) {
    add(
      403,
      /^Client/.test(e.access) ? 'CLIENT_ONLY' : 'LINGUIST_ONLY',
      `Only for ${e.access.split(' ')[0].toLowerCase()} accounts`,
    );
  }
  if (route.reauth) add(403, 'REAUTH_REQUIRED', 'current_password missing or wrong');
  if (route.schemas.params)
    add(404, 'NOT_FOUND', 'The record does not exist or is not visible to this user');
  if (route.uploadField) add(413, 'FILE_TOO_LARGE', 'The file is over the size limit');
  if (route.rateLimits.length) add(429, 'RATE_LIMITED', 'Too many requests');
  return out;
}

function uiOf(method: string, path: string) {
  const key = `${method} ${path}`;
  const note = UI_NOTES.find((n) => n.match.test(key));
  return {
    screen: note?.screen ?? 'not mapped',
    notes: note?.notes ?? null,
    related: (note?.related ?? []).filter((r) => r !== key),
  };
}

/** The kind of list a GET response is, from its recorded shape. */
export function paginationOf(method: string, shape: ShapeNode | null): Endpoint['pagination'] {
  const keys = Object.keys(shape?.props ?? {});
  if (method !== 'GET' || !keys.includes('results')) return null;
  if (['count', 'next', 'previous'].every((k) => keys.includes(k))) return 'page';
  return keys.includes('next_cursor') ? 'cursor' : 'none';
}

/** Builds the endpoint list, sorted by chapter, then path, then method. */
export function buildModel(
  routes: CodeRoute[],
  spec: SpecEntry[],
  samples: Samples | null,
): Endpoint[] {
  const specByShape = new Map(spec.map((s) => [shapeKey(s.method, s.path), s]));
  const seen = new Set<string>();
  const endpoints: Endpoint[] = [];

  for (const route of routes) {
    const sk = shapeKey(route.method, route.path);
    const row = route.outsideApi ? undefined : specByShape.get(sk);
    if (row) seen.add(sk);
    const path = row ? row.path : route.path;
    const access =
      row?.access ?? (route.fullPath.startsWith('/dev-storage') ? 'Public (signed URL)' : 'Public');
    const sample = samples?.routes[`${route.method} ${route.fullPath}`];
    const statuses = Object.keys(sample?.statuses ?? {})
      .map(Number)
      .filter((s) => s < 300)
      .sort();
    const ok = Boolean(sample?.success);
    const { caller, scope } = callerOf(access);
    const e: Endpoint = {
      id: anchor(route.method, route.outsideApi ? `root${path}` : path),
      method: route.method,
      path,
      full_path: route.fullPath,
      chapter: chapterOf(path, route.outsideApi),
      section: row?.section ?? (route.outsideApi ? 'Outside /api/v1' : 'Other'),
      purpose:
        row?.purpose ??
        OUTSIDE_PURPOSE[`${route.method} ${route.fullPath}`] ??
        (route.fullPath.startsWith('/dev-storage')
          ? 'Development only: local file storage that signed upload and download URLs point to (not mounted in production)'
          : 'Not in docs/API_Endpoints.md'),
      access,
      caller,
      scope,
      phase: row?.phase ?? null,
      status: 'implemented',
      source: ok ? 'observed' : 'code',
      auth: authOf(access, route),
      headers: [],
      rate_limits: route.rateLimits,
      idempotency_key: route.idempotencyKey || route.optionalIdempotencyKey,
      idempotency_key_required: route.idempotencyKey,
      reauth: route.reauth
        ? route.schemas.body?.required?.includes('current_password')
          ? 'always'
          : 'when sensitive'
        : null,
      upload_field: route.uploadField,
      params: route.schemas.params ?? null,
      query: route.schemas.query ?? null,
      body: route.schemas.body ?? null,
      response: sample
        ? {
            statuses,
            content_types: sample.content_types,
            schema: sample.shape ? shapeToJsonSchema(sample.shape) : null,
            shape: sample.shape ?? null,
            example: sample.success?.response ?? null,
            request_example: sample.success
              ? { query: sample.success.request.query, body: sample.success.request.body ?? null }
              : null,
          }
        : null,
      errors: [],
      effects: sample?.effects ?? { audit: [], notifications: [], jobs: [], storage: [] },
      ui: uiOf(route.method, path),
      types: {},
      pagination: null,
      paginated: null,
      spec_line: row ? specLine(spec, row) : null,
    };
    if (e.auth === 'bearer') {
      e.headers.push({
        name: 'Authorization',
        required: true,
        description: 'Bearer <access token>',
      });
    }
    if (e.idempotency_key) {
      e.headers.push({
        name: 'Idempotency-Key',
        required: e.idempotency_key_required,
        description: e.idempotency_key_required
          ? '8 to 64 characters, a new value (e.g. a UUID) per attempt; repeat it when retrying the same attempt'
          : 'Optional. 8 to 64 characters, a new value (e.g. a UUID) per action; repeat it when retrying after a lost answer to get the first result instead of a second action',
      });
    }
    if (route.uploadField) {
      e.headers.push({
        name: 'Content-Type',
        required: true,
        description: `multipart/form-data, with the file in the "${route.uploadField}" field`,
      });
    }
    if (route.rawBody) {
      e.headers.push({
        name: 'Signature header of the provider',
        required: true,
        description: 'Checked against the raw body',
      });
    }
    const observed: EndpointError[] = Object.entries(sample?.errors ?? {}).map(([k, message]) => {
      const [status, code] = k.split(' ');
      return { status: Number(status), code, message: maskCall(message), from: 'observed' };
    });
    const implied = impliedErrors(e, route).filter(
      (i) => !observed.some((o) => o.status === i.status && o.code === i.code),
    );
    e.pagination = paginationOf(e.method, e.response?.shape ?? null);
    e.paginated = e.pagination === null ? null : e.pagination !== 'none';
    e.errors = [...observed, ...implied].sort(
      (a, b) => a.status - b.status || a.code.localeCompare(b.code),
    );
    endpoints.push(e);
  }

  for (const row of spec) {
    const sk = shapeKey(row.method, row.path);
    if (seen.has(sk)) continue;
    seen.add(sk);
    const { caller, scope } = callerOf(row.access);
    endpoints.push({
      id: anchor(row.method, row.path),
      method: row.method,
      path: row.path,
      full_path: null,
      chapter: chapterOf(row.path, false),
      section: row.section,
      purpose: row.purpose,
      access: row.access,
      caller,
      scope,
      phase: row.phase,
      status: 'planned',
      source: 'planned',
      auth: authOf(row.access, null),
      headers: [],
      rate_limits: [],
      idempotency_key: false,
      idempotency_key_required: false,
      reauth: null,
      upload_field: null,
      params: null,
      query: null,
      body: null,
      response: null,
      errors: [],
      effects: { audit: [], notifications: [], jobs: [], storage: [] },
      ui: uiOf(row.method, row.path),
      types: {},
      pagination: null,
      paginated: null,
      spec_line: specLine(spec, row),
    });
  }

  const order = new Map(CHAPTERS.map((c, i) => [c.file, i]));
  const methods = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];
  endpoints.sort(
    (a, b) =>
      order.get(a.chapter)! - order.get(b.chapter)! ||
      Number(a.full_path !== null && !a.full_path.startsWith('/api/')) -
        Number(b.full_path !== null && !b.full_path.startsWith('/api/')) ||
      a.path.localeCompare(b.path) ||
      methods.indexOf(a.method) - methods.indexOf(b.method),
  );
  const ids = new Set<string>();
  for (const e of endpoints) {
    if (ids.has(e.id)) throw new Error(`Duplicate anchor ${e.id}`);
    ids.add(e.id);
  }
  return endpoints;
}

function specLine(spec: SpecEntry[], row: SpecEntry): number {
  return spec.find((s) => s === row)!.line;
}

/** Related endpoints named in chapters.ts must exist. */
export function checkRelated(endpoints: Endpoint[]): string[] {
  const keys = new Set(endpoints.map((e) => `${e.method} ${e.path}`));
  return [...new Set(endpoints.flatMap((e) => e.ui.related))].filter((r) => !keys.has(r));
}
