// Must be first: records routes as the app registers them.
import { registeredRoutes, type RegisteredRoute } from '../helpers/route-recorder.js';
import { describe, expect, it } from 'vitest';
import type { ZodType } from 'zod';
import { app } from '../../src/app.js';
import { VALIDATES } from '../../src/middleware/validate.js';

/*
 * AGENTS.md: every body, params and query is validated with Zod, bodies with .strict().
 * Checks every /api/v1 route: path parameters validated, write bodies validated with a strict
 * object schema. Fails with a readable list.
 */

type Schemas = { body?: ZodType; params?: ZodType; query?: ZodType };

/** Bodies checked elsewhere, with the reason. */
const BODY_EXCEPTIONS: Record<string, string> = {
  // Raw bytes: the signature is checked first, then the provider's event schema (Zod).
  'POST /api/v1/webhooks/payments/:provider': 'raw body, parsed by the provider adapter',
};

const schemasOf = (route: RegisteredRoute): Schemas[] =>
  route.handlers.flatMap((h) => {
    const s = (h as unknown as Record<symbol, Schemas | undefined>)[VALIDATES];
    return s ? [s] : [];
  });

/** Object schemas (through unions, pipes and wrappers) that are not .strict(). */
function looseObjects(schema: ZodType): string[] {
  const def = (schema as unknown as { _zod: { def: Record<string, unknown> } })._zod.def;
  switch (def.type) {
    case 'object': {
      const catchall = def.catchall as { _zod?: { def: { type: string } } } | undefined;
      return catchall?._zod?.def.type === 'never'
        ? []
        : [`object { ${Object.keys(def.shape as object).join(', ')} }`];
    }
    case 'union':
      return (def.options as ZodType[]).flatMap(looseObjects);
    case 'pipe':
      return looseObjects(def.in as ZodType);
    case 'optional':
    case 'nullable':
    case 'default':
    case 'readonly':
    case 'catch':
      return looseObjects(def.innerType as ZodType);
    case 'intersection':
      return [...looseObjects(def.left as ZodType), ...looseObjects(def.right as ZodType)];
    default:
      return [];
  }
}

const apiRoutes = () => registeredRoutes(app).filter((r) => r.path.startsWith('/api/v1/'));

describe('Zod validation on every route', () => {
  it('validates the path parameters of every route that has them', () => {
    const withParams = apiRoutes().filter((r) => r.path.includes(':'));
    expect(withParams.length).toBeGreaterThan(150);
    const missing = withParams
      .filter((r) => !schemasOf(r).some((s) => s.params))
      .map((r) => `${r.method} ${r.path}`);
    expect(missing, `Routes without validate({ params }):\n${missing.join('\n')}`).toEqual([]);
  });

  it('validates the body of every POST, PUT and PATCH with a strict schema', () => {
    const problems: string[] = [];
    let checked = 0;
    for (const r of apiRoutes().filter((x) => ['POST', 'PUT', 'PATCH'].includes(x.method))) {
      const key = `${r.method} ${r.path}`;
      if (BODY_EXCEPTIONS[key]) continue;
      checked += 1;
      const bodies = schemasOf(r).flatMap((s) => (s.body ? [s.body] : []));
      if (bodies.length === 0) problems.push(`${key}: no validate({ body })`);
      for (const loose of bodies.flatMap(looseObjects))
        problems.push(`${key}: not strict: ${loose}`);
    }
    expect(checked).toBeGreaterThan(100);
    expect(problems, `Body validation gaps:\n${problems.join('\n')}`).toEqual([]);
  });

  it('validates the query of every route whose controller reads it', () => {
    // Controllers read the query as req.query or through a local query(req) helper.
    const readsQuery = (fn: unknown) => /req\.query|\bquery(<[^>]*>)?\(req\)/.test(String(fn));
    const users = apiRoutes().filter((r) =>
      r.handlers.some((h) => !(VALIDATES in h) && readsQuery(h)),
    );
    expect(users.length).toBeGreaterThan(30);
    const missing = users
      .filter((r) => !schemasOf(r).some((s) => s.query))
      .map((r) => `${r.method} ${r.path}`);
    expect(
      missing,
      `Routes reading the query without validate({ query }):\n${missing.join('\n')}`,
    ).toEqual([]);
  });

  it('every exception is a real route', () => {
    const keys = new Set(apiRoutes().map((r) => `${r.method} ${r.path}`));
    expect(Object.keys(BODY_EXCEPTIONS).filter((k) => !keys.has(k))).toEqual([]);
  });
});
