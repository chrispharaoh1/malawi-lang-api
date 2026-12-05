// FIRST: records routes as the app registers them (see the helper).
import { registeredRoutes, shapeOf } from '../helpers/route-recorder.js';
import { describe, expect, it } from 'vitest';
import { app } from '../../src/app.js';
import { specRows } from '../helpers/spec.js';

/*
 * Spec conformance: every Phase 1 row of docs/API_Endpoints.md is registered in code (method
 * and path; parameter names ignored), and nothing outside the spec is registered under /api/v1.
 * Operations rows (/health, /version) are served at the root and under /api/v1.
 */
describe('spec conformance', () => {
  const routes = registeredRoutes(app as never);
  const inCode = new Set(routes.map((r) => `${r.method} ${shapeOf(r.path)}`));
  const rows = specRows();

  it('reads the spec', () => {
    expect(rows.length).toBeGreaterThan(400);
  });

  it('every Phase 1 endpoint is registered', () => {
    const missing = rows
      .filter((r) => r.phase === 1)
      .filter((r) => !inCode.has(`${r.method} ${shapeOf(`/api/v1${r.path}`)}`))
      .map((r) => `${r.method} ${r.path} (API_Endpoints.md line ${r.line})`);
    expect(missing, `Phase 1 rows not registered:\n${missing.join('\n')}`).toEqual([]);
  });

  it('no route under /api/v1 is outside the spec, and none of Phase 2-4 is built', () => {
    const byShape = new Map(rows.map((r) => [`${r.method} ${shapeOf(`/api/v1${r.path}`)}`, r]));
    const problems = routes
      .filter((r) => r.path.startsWith('/api/v1/'))
      .flatMap((r) => {
        const row = byShape.get(`${r.method} ${shapeOf(r.path)}`);
        if (!row) return [`${r.method} ${r.path}: not in the spec`];
        return row.phase === 1 ? [] : [`${r.method} ${r.path}: Phase ${row.phase}`];
      });
    expect(problems, problems.join('\n')).toEqual([]);
  });
});
