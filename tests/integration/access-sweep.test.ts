// FIRST: records routes as the app registers them (see the helper).
import { registeredRoutes, shapeOf, type RegisteredRoute } from '../helpers/route-recorder.js';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { app } from '../../src/app.js';
import { prisma } from '../../src/lib/prisma.js';
import { newClient } from '../helpers/projects.js';
import { specRows } from '../helpers/spec.js';
import { createUserWithRoles } from '../helpers/staff.js';

/*
 * Automated access sweep: every route under /api/v1 that is not explicitly public must refuse
 *   - no token: 401
 *   - a client token on /admin and /work: 403
 *   - a linguist token on /admin: 403
 *   - a staff token without any permission on /admin: 403
 * Anything else is collected and reported in one readable list.
 */

/** The spec's public Phase 1 rows (Access "Public ..." or "Provider signature"). */
const PUBLIC = [
  'POST /auth/register',
  'POST /auth/login',
  'POST /auth/google',
  'POST /auth/refresh',
  'POST /auth/verify-email',
  'POST /auth/verify-email/resend',
  'POST /auth/password/forgot',
  'POST /auth/password/reset',
  'POST /auth/invitations/check',
  'POST /auth/invitations/accept',
  'GET /public/services',
  'GET /public/services/{code}',
  'GET /public/languages',
  'GET /public/turnaround-options',
  'GET /public/pricing',
  'POST /public/estimates',
  'GET /public/payment-methods',
  'GET /public/config',
  'GET /public/status-labels',
  'GET /public/pages/{slug}',
  'GET /public/portfolio',
  'GET /public/portfolio/{slug}',
  'GET /public/voices',
  'GET /public/voices/{id}',
  'GET /public/partners',
  'GET /public/testimonials',
  'GET /public/team',
  'GET /public/stats',
  'GET /public/faqs',
  'GET /public/legal/{type}',
  'GET /public/maintenance',
  'POST /public/enquiries',
  'POST /public/quote-requests',
  'POST /public/voice-auditions',
  'POST /public/casting-requests',
  'POST /public/uploads',
  'POST /webhooks/payments/{provider}',
  'GET /health',
  'GET /health/ready',
  'GET /version',
] as const;

const PREFIX = '/api/v1';
const key = (method: string, path: string) => `${method} ${shapeOf(path)}`;
const publicKeys = new Set(PUBLIC.map((r) => key(r.split(' ')[0], PREFIX + r.split(' ')[1])));

const api = request(app);
let routes: RegisteredRoute[];
const tokens: Record<'client' | 'linguist' | 'bareStaff', Record<string, string>> = {
  client: {},
  linguist: {},
  bareStaff: {},
};

beforeAll(async () => {
  routes = registeredRoutes(app as never).filter(
    (r) => r.path.startsWith(`${PREFIX}/`) && !publicKeys.has(key(r.method, r.path)),
  );
  const [client, linguist, bareStaff] = await Promise.all([
    newClient(),
    createUserWithRoles(['linguist'], 'linguist'),
    createUserWithRoles([], 'staff'), // staff, but no role and so no permission
  ]);
  tokens.client = client.auth;
  tokens.linguist = linguist.auth;
  tokens.bareStaff = bareStaff.auth;
});
afterAll(async () => {
  await prisma.$disconnect();
});

/** A concrete URL: every parameter becomes a random uuid (auth runs before validation). */
const urlOf = (path: string) => path.replace(/:[A-Za-z_]+/g, () => randomUUID());

function call(route: RegisteredRoute, auth: Record<string, string> = {}) {
  const url = urlOf(route.path);
  const m = route.method.toLowerCase() as 'get' | 'post' | 'put' | 'patch' | 'delete';
  const req = api[m](url).set(auth);
  return m === 'get' || m === 'delete' ? req : req.send({});
}

describe('access sweep', () => {
  it('the allow-list is exactly the spec public Phase 1 rows', () => {
    const fromSpec = specRows()
      .filter((r) => r.phase === 1 && /^public|provider signature/i.test(r.access))
      .map((r) => `${r.method} ${r.path}`)
      .sort();
    expect([...PUBLIC].sort()).toEqual(fromSpec);
  });

  it('every protected route refuses missing tokens and the wrong kind of user', async () => {
    expect(routes.length).toBeGreaterThan(250);
    const wrong: string[] = [];
    const expectStatus = async (
      route: RegisteredRoute,
      who: string,
      auth: Record<string, string> | undefined,
      expected: number,
    ) => {
      const res = await call(route, auth);
      if (res.status !== expected) {
        const code = (res.body as { error?: { code?: string } })?.error?.code ?? '-';
        wrong.push(
          `${route.method} ${route.path} as ${who}: ${res.status} ${code} (want ${expected})`,
        );
      }
    };
    for (const route of routes) {
      const area = route.path.slice(PREFIX.length).split('/')[1];
      await expectStatus(route, 'no token', undefined, 401);
      if (area === 'admin' || area === 'work') {
        await expectStatus(route, 'client', tokens.client, 403);
      }
      if (area === 'admin') {
        await expectStatus(route, 'linguist', tokens.linguist, 403);
        await expectStatus(route, 'staff without permissions', tokens.bareStaff, 403);
      }
    }
    expect(wrong, `Routes with the wrong answer:\n${wrong.join('\n')}`).toEqual([]);
  }, 300_000);
});
