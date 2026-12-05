import { createRequire } from 'node:module';

/*
 * Records every route registered on Express routers. Import this module FIRST in a test file
 * (before anything that imports the app): it patches the router methods when it loads, so the
 * app's routes are recorded as the modules register them.
 */

const require = createRequire(import.meta.url);
// Express 5 builds its routers with the "router" package.
const Router = createRequire(require.resolve('express'))('router') as {
  prototype: Record<string, (...args: unknown[]) => unknown>;
};

type Fn = (...args: unknown[]) => unknown;
const isRouter = (fn: unknown): fn is Fn & { stack: unknown } =>
  typeof fn === 'function' && 'stack' in fn;

const METHODS = ['get', 'post', 'put', 'patch', 'delete'] as const;
const routes = new Map<object, { method: string; path: string; handlers: Fn[] }[]>();
const mounts = new Map<object, { path: string; child: object }[]>();
/** Router-level middleware (router.use(fn) or router.use('/x', fn)), in order. */
const middleware = new Map<object, { path: string; fn: Fn }[]>();

for (const m of METHODS) {
  const original = Router.prototype[m];
  Router.prototype[m] = function (this: object, path: unknown, ...rest: unknown[]) {
    if (typeof path === 'string') {
      if (!routes.has(this)) routes.set(this, []);
      const handlers = rest.flat(Infinity).filter((f): f is Fn => typeof f === 'function');
      routes.get(this)!.push({ method: m.toUpperCase(), path, handlers });
    }
    return original.call(this, path, ...rest);
  };
}
const originalUse = Router.prototype.use;
Router.prototype.use = function (this: object, ...args: unknown[]) {
  const path = typeof args[0] === 'string' ? args[0] : '/';
  const fns = (typeof args[0] === 'string' ? args.slice(1) : args).flat(Infinity);
  for (const fn of fns) {
    if (isRouter(fn)) {
      if (!mounts.has(this)) mounts.set(this, []);
      mounts.get(this)!.push({ path, child: fn });
    } else if (typeof fn === 'function') {
      if (!middleware.has(this)) middleware.set(this, []);
      middleware.get(this)!.push({ path, fn: fn as Fn });
    }
  }
  return originalUse.apply(this, args);
};

export interface RegisteredRoute {
  method: string;
  /** Full path with Express parameters, e.g. /api/v1/admin/tasks/:taskId. */
  path: string;
  /** The route's own handlers, after the router middleware that applies to it. */
  handlers: Fn[];
}

const join = (a: string, b: string) => a.replace(/\/$/, '') + (b === '/' ? '' : b) || '/';

/** Every route reachable from the app's root router, each once. */
export function registeredRoutes(app: { router?: object; _router?: object }): RegisteredRoute[] {
  const root = app.router ?? app._router;
  if (!root) throw new Error('No router on the app');
  const out = new Map<string, RegisteredRoute>();
  const walk = (router: object, prefix: string, seen: Set<object>, inherited: Fn[]) => {
    if (seen.has(router)) return;
    const next = new Set(seen).add(router);
    const own = middleware.get(router) ?? [];
    // Path-specific router middleware applies to routes under its path.
    const applying = (path: string) =>
      own
        .filter((m) => m.path === '/' || path === m.path || path.startsWith(`${m.path}/`))
        .map((m) => m.fn);
    for (const r of routes.get(router) ?? []) {
      const path = join(prefix, r.path);
      out.set(`${r.method} ${path}`, {
        method: r.method,
        path,
        handlers: [...inherited, ...applying(r.path), ...r.handlers],
      });
    }
    for (const m of mounts.get(router) ?? []) {
      walk(m.child, join(prefix, m.path), next, [...inherited, ...applying(m.path)]);
    }
  };
  walk(root, '', new Set(), []);
  return [...out.values()];
}

/** "/a/:id/b/{x}" -> "/a/{}/b/{}": compares paths without parameter names. */
export const shapeOf = (path: string) =>
  path.replace(/:[A-Za-z_]+/g, '{}').replace(/\{[^}]+\}/g, '{}');
