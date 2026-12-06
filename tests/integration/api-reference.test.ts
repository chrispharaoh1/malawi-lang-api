import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { app } from '../../src/app.js';
import { buildReference, OUT_DIR } from '../../scripts/docs-api/build.js';
import { registeredRoutes } from '../helpers/route-recorder.js';
import { specRows } from '../helpers/spec.js';

/*
 * docs/api-reference (npm run docs:api) covers every route and every spec row, and is up to
 * date with the code. Response shapes are checked by the drift check on every test
 * (tests/setup/response-recorder.ts).
 */

interface RefEndpoint {
  method: string;
  path: string;
  full_path: string | null;
  status: 'implemented' | 'planned';
  phase: number | null;
  paginated: boolean | null;
}

const reference = JSON.parse(readFileSync(join(OUT_DIR, 'api-reference.json'), 'utf8')) as {
  endpoints: RefEndpoint[];
};
const index = readFileSync(join(OUT_DIR, 'INDEX.md'), 'utf8');
const shape = (method: string, path: string) =>
  `${method} ${path.replace(/:[A-Za-z_]+/g, '{}').replace(/\{[^}]+\}/g, '{}')}`;

describe('API reference coverage (docs/api-reference)', () => {
  it('documents every registered route, and only registered routes as implemented', () => {
    const routes = registeredRoutes(app).map((r) => `${r.method} ${r.path}`);
    const documented = reference.endpoints
      .filter((e) => e.status === 'implemented')
      .map((e) => `${e.method} ${e.full_path}`);
    expect(routes.length).toBeGreaterThan(300);
    expect(routes.filter((r) => !documented.includes(r))).toEqual([]);
    expect(documented.filter((d) => !routes.includes(d))).toEqual([]);
  });

  it('lists every Phase 1-4 row of docs/API_Endpoints.md in INDEX.md and api-reference.json', () => {
    const rows = specRows();
    expect(rows.length).toBeGreaterThan(450);
    const inJson = new Set(reference.endpoints.map((e) => shape(e.method, e.path)));
    expect(rows.filter((r) => !inJson.has(shape(r.method, r.path))).map((r) => r.line)).toEqual([]);
    const missing = rows.filter((r) => !index.includes(`| ${r.method} | \`${r.path}\` |`));
    expect(missing.map((r) => `${r.method} ${r.path}`)).toEqual([]);
    for (const phase of [2, 3, 4]) {
      const planned = reference.endpoints.filter((e) => e.phase === phase);
      expect(planned.length).toBe(rows.filter((r) => r.phase === phase).length);
    }
  });

  it('states the real endpoint count in the header of docs/API_Endpoints.md', () => {
    const rows = specRows();
    const header = readFileSync(join(OUT_DIR, '..', 'API_Endpoints.md'), 'utf8');
    const total =
      /^Total endpoints: (\d+) \(Phase 1: (\d+), Phase 2: (\d+), Phase 3: (\d+), Phase 4: (\d+)\)/m.exec(
        header,
      );
    expect(total, 'header "Total endpoints: N (Phase 1: …)"').not.toBeNull();
    expect(total!.slice(1).map(Number)).toEqual([
      rows.length,
      ...[1, 2, 3, 4].map((p) => rows.filter((r) => r.phase === p).length),
    ]);
  });

  it('marks exactly the unpaginated lookup lists as such, in the spec and the reference', () => {
    const lookups = reference.endpoints.filter((e) => e.paginated === false);
    expect(lookups.length).toBeGreaterThan(10);
    const marked = specRows().filter((r) => r.purpose.includes('Lookup list, unpaginated'));
    expect(marked.map((r) => `${r.method} ${r.path}`).sort()).toEqual(
      lookups.map((e) => `${e.method} ${e.path}`).sort(),
    );
  });

  it('is up to date with the code (otherwise run npm run docs:api)', async () => {
    const { files } = await buildReference();
    const stale = Object.entries(files)
      .filter(([name, content]) => {
        try {
          return readFileSync(join(OUT_DIR, name), 'utf8').replace(/\r\n/g, '\n') !== content;
        } catch {
          return true;
        }
      })
      .map(([name]) => name);
    expect(stale, 'Run npm run docs:api to regenerate docs/api-reference').toEqual([]);
  });
});
