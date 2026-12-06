// First: records routes as the app registers them (validation and docs coverage tests).
import '../helpers/route-recorder.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import express, { type Request, type Response } from 'express';
import { afterAll, afterEach } from 'vitest';
import { maskCall } from '../../scripts/docs-api/mask.js';
import { driftOf, mergeShapes, shapeOf, type ShapeNode } from '../../scripts/docs-api/shape.js';

/*
 * API reference recorder and drift check (docs/api-reference).
 *
 * Every request the tests make is followed: the route pattern it matched, the request, the
 * response and its side effects (audit actions, notifications, jobs, stored files).
 *
 * - Record mode (DOCS_API_RECORD=<folder>, set by `npm run docs:api -- --record`): each test
 *   file writes what it saw to that folder; the generator merges it into samples.json.
 * - Otherwise (every normal test run): each successful JSON response is compared with the
 *   documented shape; a new field or a type never documented fails the test. Harmless
 *   widening (null, missing fields, new enum values) is allowed.
 */

type Fn = (...args: unknown[]) => unknown;

export interface RecordedCall {
  status: number;
  content_type: string;
  request: { query: Record<string, string> | null; body: unknown; content_type: string | null };
  response: unknown;
}

export interface RouteSamples {
  calls: number;
  statuses: Record<string, number>;
  content_types: string[];
  shape?: ShapeNode;
  success?: RecordedCall & { score: number };
  /** "<status> <code>" -> first message seen. */
  errors: Record<string, string>;
  effects: { audit: string[]; notifications: string[]; jobs: string[]; storage: string[] };
}

interface Ctx {
  key?: string;
  query: Record<string, string> | null;
  body: unknown;
  requestType: string | null;
  json?: unknown;
  audit: string[];
  notifications: string[];
  storage: string[];
  jobsAt: number;
}

const RECORD_DIR = process.env.DOCS_API_RECORD;
const SAMPLES = fileURLToPath(new URL('../../docs/api-reference/samples.json', import.meta.url));
const REFRESH = 'npm run docs:api -- --record';

const als = new AsyncLocalStorage<Ctx>();
const routes = new Map<string, RouteSamples>();
const drift: string[] = [];

/* Patches (before the app is created by the test file) ------------------------------------ */

const require = createRequire(import.meta.url);
const { Route } = createRequire(require.resolve('express'))('router') as {
  Route: { prototype: { dispatch: Fn; path: string } };
};

const application = express.application as unknown as { handle: Fn };
const originalHandle = application.handle;
application.handle = function (this: unknown, ...args: unknown[]) {
  const res = args[1] as Response;
  const ctx: Ctx = {
    query: null,
    body: undefined,
    requestType: null,
    audit: [],
    notifications: [],
    storage: [],
    jobsAt: jobsCount(),
  };
  res.on('finish', () => finish(ctx, res));
  return als.run(ctx, () => originalHandle.apply(this, args));
};

const originalDispatch = Route.prototype.dispatch;
Route.prototype.dispatch = function (this: { path: string }, ...args: unknown[]) {
  const req = args[0] as Request;
  const ctx = als.getStore();
  if (ctx && !ctx.key) {
    // "/api/v1/projects" + "/" -> "/api/v1/projects".
    ctx.key = `${req.method} ${`${req.baseUrl}${this.path}`.replace(/(.)\/$/, '$1')}`;
    const search = req.originalUrl.split('?')[1];
    ctx.query = search ? Object.fromEntries(new URLSearchParams(search)) : null;
    ctx.requestType = (req.get('content-type') ?? '').split(';')[0] || null;
    ctx.body = requestBody(req.body);
  }
  return originalDispatch.apply(this, args);
};

const response = express.response as unknown as { json: Fn };
const originalJson = response.json;
response.json = function (this: unknown, ...args: unknown[]) {
  const ctx = als.getStore();
  // As sent: dates as ISO strings, decimals as strings.
  if (ctx)
    ctx.json = args[0] === undefined ? undefined : (JSON.parse(JSON.stringify(args[0])) as unknown);
  return originalJson.apply(this, args);
};

function requestBody(body: unknown): unknown {
  if (Buffer.isBuffer(body)) {
    try {
      return JSON.parse(body.toString('utf8')) as unknown;
    } catch {
      return body.length ? `<${body.length} bytes>` : undefined;
    }
  }
  return body && typeof body === 'object' ? structuredClone(body) : body;
}

/* Side effects ------------------------------------------------------------------------------ */

const { auditService } = await import('../../src/services/audit.service.js');
const { notificationService } = await import('../../src/services/notification.service.js');
const { storage } = await import('../../src/lib/storage.js');
const { testJobs } = await import('../../src/jobs/queues.js');

function jobsCount(): number {
  return testJobs().length;
}

const audit = auditService as unknown as Record<string, Fn>;
const originalLog = audit.log;
audit.log = function (this: unknown, ...args: unknown[]) {
  const ctx = als.getStore();
  const entry = args[0] as { action?: string; before?: unknown; after?: unknown };
  if (ctx && entry?.action) {
    const status = (v: unknown) =>
      v && typeof v === 'object' && typeof (v as { status?: unknown }).status === 'string'
        ? (v as { status: string }).status
        : null;
    const from = status(entry.before);
    const to = status(entry.after);
    ctx.audit.push(
      from && to && from !== to ? `${entry.action} (status ${from} → ${to})` : entry.action,
    );
  }
  return originalLog.apply(this, args);
};

const notifications = notificationService as unknown as Record<string, unknown>;
for (const [name, fn] of Object.entries(notifications)) {
  if (typeof fn !== 'function' || !name.startsWith('notify')) continue;
  notifications[name] = function (this: unknown, ...args: unknown[]) {
    const ctx = als.getStore();
    const event = name === 'notifyStaff' ? (args[0] as { eventKey?: string })?.eventKey : null;
    ctx?.notifications.push(event ? `${name}(${event})` : name);
    return (fn as Fn).apply(this, args);
  };
}

const driver = storage() as unknown as Record<string, unknown>;
const STORAGE_ACTIONS: Record<string, string> = {
  putObject: 'stores a file',
  createMultipart: 'starts a multipart upload',
  completeMultipart: 'completes a multipart upload',
  deleteObject: 'deletes a stored file',
};
for (const [name, label] of Object.entries(STORAGE_ACTIONS)) {
  const fn = driver[name];
  if (typeof fn !== 'function') continue;
  driver[name] = function (this: unknown, ...args: unknown[]) {
    als.getStore()?.storage.push(label);
    return (fn as Fn).apply(this, args);
  };
}

/* Recording and drift ----------------------------------------------------------------------- */

const reference: Record<string, RouteSamples> | null =
  !RECORD_DIR && existsSync(SAMPLES)
    ? (JSON.parse(readFileSync(SAMPLES, 'utf8')) as { routes: Record<string, RouteSamples> }).routes
    : null;

const unique = (list: string[], add: string[]) => [...new Set([...list, ...add])].sort();

function leaves(v: unknown, depth = 0): number {
  if (depth > 6) return 0;
  if (Array.isArray(v)) return v.slice(0, 3).reduce<number>((n, x) => n + leaves(x, depth + 1), 0);
  if (v && typeof v === 'object') {
    return Object.values(v).reduce<number>((n, x) => n + leaves(x, depth + 1), 0);
  }
  return v === null || v === undefined ? 0 : 1;
}

function finish(ctx: Ctx, res: Response): void {
  if (!ctx.key) return;
  const status = res.statusCode;
  const contentType = String(res.getHeader('content-type') ?? '').split(';')[0];
  const ok = status < 300;
  const isJson = ctx.json !== undefined;

  if (!RECORD_DIR) {
    if (!reference || !ok || !isJson) return;
    const documented = reference[ctx.key]?.shape;
    if (!documented) {
      drift.push(`${ctx.key}: a successful response that the API reference does not document`);
      return;
    }
    for (const d of driftOf(ctx.json, documented)) drift.push(`${ctx.key} ${status}: ${d}`);
    return;
  }

  let entry = routes.get(ctx.key);
  if (!entry) {
    entry = {
      calls: 0,
      statuses: {},
      content_types: [],
      errors: {},
      effects: { audit: [], notifications: [], jobs: [], storage: [] },
    };
    routes.set(ctx.key, entry);
  }
  entry.calls += 1;
  entry.statuses[status] = (entry.statuses[status] ?? 0) + 1;
  if (contentType) entry.content_types = unique(entry.content_types, [contentType]);

  if (!ok) {
    const code = (ctx.json as { error?: { code?: string; message?: string } } | undefined)?.error;
    if (code?.code) entry.errors[`${status} ${code.code}`] ??= maskCall(code.message ?? '');
    return;
  }
  // Message deliveries (send-*) come from notifications, listed separately; background
  // deliveries of earlier requests would otherwise be counted here.
  const jobs = testJobs()
    .slice(ctx.jobsAt)
    .map((j) => j.name)
    .filter((name) => !name.startsWith('send-'));
  entry.effects = {
    audit: unique(entry.effects.audit, ctx.audit),
    notifications: unique(entry.effects.notifications, ctx.notifications),
    jobs: unique(entry.effects.jobs, jobs),
    storage: unique(entry.effects.storage, ctx.storage),
  };
  if (isJson) {
    const shape = shapeOf(ctx.json);
    entry.shape = entry.shape ? mergeShapes(entry.shape, shape) : shape;
  }
  const score =
    (isJson ? Math.min(leaves(ctx.json), 400) : 1) +
    (status === 200 || status === 201 ? 20 : 0) +
    ((ctx.json as { results?: unknown[] } | undefined)?.results?.length ? 50 : 0);
  if (!entry.success || score > entry.success.score) {
    const masked = maskCall({
      request: { query: ctx.query, body: ctx.body, content_type: ctx.requestType },
      response: isJson ? ctx.json : null,
    });
    entry.success = { status, content_type: contentType, score, ...masked };
  }
}

afterEach(() => {
  if (drift.length === 0) return;
  const lines = drift.splice(0);
  throw new Error(
    `API responses no longer match docs/api-reference:\n${lines.slice(0, 20).join('\n')}\n` +
      `If the change is intended, refresh the reference with: ${REFRESH}`,
  );
});

afterAll(() => {
  if (!RECORD_DIR || routes.size === 0) return;
  mkdirSync(RECORD_DIR, { recursive: true });
  writeFileSync(
    join(RECORD_DIR, `${process.pid}-${randomUUID()}.json`),
    JSON.stringify(Object.fromEntries(routes)),
  );
});
