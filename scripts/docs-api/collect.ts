/*
 * Collects what the code says about every endpoint: registered routes (with the router
 * patching of tests/helpers/route-recorder.ts), their Zod schemas (validate()), middleware
 * facts (authentication, idempotency key, rate limit, multipart upload), joined with the rows of
 * docs/API_Endpoints.md and the recorded samples (docs/api-reference/samples.json).
 */
import 'dotenv/config';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { z, type ZodType } from 'zod';
import type { RouteSamples } from '../../tests/setup/response-recorder.js';
import type { JsonSchema } from './emit-ts.js';

type Fn = (...args: unknown[]) => unknown;

/** Limiters counted per signed-in user (src/middleware/rate-limit.ts perUser). */
const PER_USER = new Set([
  'resendVerification',
  'upload',
  'quoteRequest',
  'message',
  'contentWrite',
]);

export const API_PREFIX = '/api/v1';
export const SAMPLES_PATH = fileURLToPath(
  new URL('../../docs/api-reference/samples.json', import.meta.url),
);

export interface Samples {
  meta: { recorded_at: string; test_files: number; calls: number };
  routes: Record<string, RouteSamples>;
}

export interface CodeRoute {
  method: string;
  /** Full Express path, e.g. /api/v1/admin/tasks/:taskId. */
  fullPath: string;
  /** Spec style, relative to /api/v1 when under it: /admin/tasks/{taskId}. */
  path: string;
  /** Not under /api/v1: root aliases of operations endpoints, or development-only routes. */
  outsideApi: boolean;
  schemas: { params?: JsonSchema; query?: JsonSchema; body?: JsonSchema };
  authenticated: boolean;
  /** Idempotency-Key required (money endpoints). */
  idempotencyKey: boolean;
  /** Idempotency-Key honoured when sent (optionalIdempotency). */
  optionalIdempotencyKey: boolean;
  rateLimits: { name: string; limit: number; window_seconds: number; per: string }[];
  multipart: boolean;
  rawBody: boolean;
  /** requireReauth: current_password in the body (always, or only for sensitive changes). */
  reauth: boolean;
  /** singleFileUpload: multipart/form-data with one file field. */
  uploadField: string | null;
}

export interface SpecEntry {
  method: string;
  path: string;
  purpose: string;
  access: string;
  phase: number;
  section: string;
  line: number;
}

/** Express ":id" -> "{id}". */
export const specStyle = (path: string) => path.replace(/:([A-Za-z_]+)/g, '{$1}');
/** Paths compared without parameter names. */
export const shapeKey = (method: string, path: string) =>
  `${method} ${path.replace(/:[A-Za-z_]+/g, '{}').replace(/\{[^}]+\}/g, '{}')}`;

/** Drops noise: draft URL, the long regex Zod adds next to a format. */
function clean(schema: JsonSchema): JsonSchema {
  const visit = (s: unknown): unknown => {
    if (Array.isArray(s)) return s.map(visit);
    if (!s || typeof s !== 'object') return s;
    const o = { ...(s as Record<string, unknown>) };
    delete o.$schema;
    if (o.format && o.pattern) delete o.pattern;
    if (o.maximum === Number.MAX_SAFE_INTEGER) delete o.maximum;
    for (const [k, v] of Object.entries(o)) o[k] = visit(v);
    return o;
  };
  return visit(schema) as JsonSchema;
}

export function toJsonSchema(schema: ZodType): JsonSchema {
  return clean(
    z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' }) as unknown as JsonSchema,
  );
}

/** Loads the app under the test environment (no database query is made). */
export async function loadApp() {
  if (process.env.NODE_ENV !== 'test') {
    const { testEnv } = await import('../../tests/setup/test-env.js');
    Object.assign(process.env, testEnv());
  }
  // Must load before the app, so routes are recorded as they are registered.
  const recorder = await import('../../tests/helpers/route-recorder.js');
  const { app } = await import('../../src/app.js');
  const { VALIDATES } = await import('../../src/middleware/validate.js');
  const { authenticate } = await import('../../src/middleware/authenticate.js');
  const { requireIdempotencyKey } = await import('../../src/middleware/idempotency-key.js');
  const { OPTIONAL_IDEMPOTENCY } = await import('../../src/middleware/idempotency.js');
  const limiters = (await import('../../src/middleware/rate-limit.js')) as Record<string, unknown>;
  const { RATE_LIMITS } = await import('../../src/config/rate-limits.js');

  const limiterNames = new Map<unknown, { name: string; key: keyof typeof RATE_LIMITS }>();
  for (const [name, fn] of Object.entries(limiters)) {
    if (!name.endsWith('Limiter') || typeof fn !== 'function') continue;
    const base = name.replace(/Limiter$/, '');
    const key = (
      base.endsWith('Account') ? `${base.replace(/Account$/, '')}PerAccount` : base
    ) as keyof typeof RATE_LIMITS;
    if (RATE_LIMITS[key]) limiterNames.set(fn, { name, key });
  }

  const routes: CodeRoute[] = recorder.registeredRoutes(app).map((r) => {
    const schemas: CodeRoute['schemas'] = {};
    for (const h of r.handlers) {
      const s = (h as unknown as Record<symbol, Record<string, ZodType> | undefined>)[VALIDATES];
      if (!s) continue;
      for (const part of ['params', 'query', 'body'] as const) {
        if (s[part]) schemas[part] = toJsonSchema(s[part]);
      }
    }
    const limits = r.handlers.flatMap((h) => {
      const l = limiterNames.get(h);
      if (!l) return [];
      const { limit, windowMs } = RATE_LIMITS[l.key];
      return [
        {
          name: l.key,
          limit,
          window_seconds: windowMs / 1000,
          per: /PerAccount$/.test(l.key)
            ? 'account (the email in the body)'
            : PER_USER.has(l.key)
              ? 'signed-in user'
              : 'IP address',
        },
      ];
    });
    const outsideApi = !r.path.startsWith(`${API_PREFIX}/`);
    return {
      method: r.method,
      fullPath: r.path,
      path: specStyle(outsideApi ? r.path : r.path.slice(API_PREFIX.length)),
      outsideApi,
      schemas,
      authenticated: r.handlers.includes(authenticate as unknown as Fn),
      idempotencyKey: r.handlers.includes(requireIdempotencyKey as unknown as Fn),
      optionalIdempotencyKey: r.handlers.some(
        (h) => (h as unknown as Record<symbol, unknown>)[OPTIONAL_IDEMPOTENCY] !== undefined,
      ),
      rateLimits: limits,
      multipart: r.handlers.some((h) => String(h).includes('MulterError')),
      rawBody: r.path.startsWith(`${API_PREFIX}/webhooks/`),
      reauth: r.handlers.some(
        (h) => /current_password/.test(String(h)) && /options\.when/.test(String(h)),
      ),
      uploadField: r.handlers.some((h) => String(h).includes('MulterError')) ? 'file' : null,
    };
  });
  return { app, routes };
}

export async function loadSpec(): Promise<SpecEntry[]> {
  const { specRows } = await import('../../tests/helpers/spec.js');
  return specRows().map((r) => ({
    method: r.method,
    path: r.path,
    purpose: r.purpose,
    access: r.access,
    phase: r.phase,
    section: r.section,
    line: r.line,
  }));
}

export function loadSamples(): Samples | null {
  if (!existsSync(SAMPLES_PATH)) return null;
  return JSON.parse(readFileSync(SAMPLES_PATH, 'utf8')) as Samples;
}
