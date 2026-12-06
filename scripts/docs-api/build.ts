/*
 * Builds every file of docs/api-reference in memory (used by the CLI and the coverage test).
 */
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { RouteSamples } from '../../tests/setup/response-recorder.js';
import { CHAPTERS } from './chapters.js';
import { loadApp, loadSamples, loadSpec, type Samples } from './collect.js';
import { buildModel, checkRelated, type Endpoint } from './model.js';
import { renderReadme } from './readme.js';
import { renderChapter, renderIndex, renderJson } from './render.js';
import { mergeShapes } from './shape.js';
import { nameTypes, renderTypes } from './types.js';

export const OUT_DIR = fileURLToPath(new URL('../../docs/api-reference/', import.meta.url));

export interface Reference {
  endpoints: Endpoint[];
  /** Path relative to docs/api-reference -> content. */
  files: Record<string, string>;
}

export async function buildReference(): Promise<Reference> {
  const { routes } = await loadApp();
  const spec = await loadSpec();
  const endpoints = buildModel(routes, spec, loadSamples());
  const unknown = checkRelated(endpoints);
  if (unknown.length) {
    throw new Error(
      `scripts/docs-api/chapters.ts names endpoints that do not exist: ${unknown.join(', ')}`,
    );
  }
  nameTypes(endpoints);
  const files: Record<string, string> = {
    'README.md': renderReadme(endpoints),
    'INDEX.md': renderIndex(endpoints),
    'api-reference.json': renderJson(endpoints),
  };
  for (const ch of CHAPTERS) files[ch.file] = renderChapter(ch.file, endpoints);
  for (const [name, content] of Object.entries(renderTypes(endpoints))) {
    files[join('types', name).replace(/\\/g, '/')] = content;
  }
  return { endpoints, files };
}

const unique = (a: string[], b: string[]) => [...new Set([...a, ...b])].sort();

/** Merges what two test files recorded for the same route. */
export function mergeRouteSamples(a: RouteSamples, b: RouteSamples): RouteSamples {
  const statuses = { ...a.statuses };
  for (const [s, n] of Object.entries(b.statuses)) statuses[s] = (statuses[s] ?? 0) + n;
  return {
    calls: a.calls + b.calls,
    statuses,
    content_types: unique(a.content_types, b.content_types),
    shape: a.shape && b.shape ? mergeShapes(a.shape, b.shape) : (a.shape ?? b.shape),
    success:
      a.success && b.success
        ? b.success.score > a.success.score
          ? b.success
          : a.success
        : (a.success ?? b.success),
    errors: { ...b.errors, ...a.errors },
    effects: {
      audit: unique(a.effects.audit, b.effects.audit),
      notifications: unique(a.effects.notifications, b.effects.notifications),
      jobs: unique(a.effects.jobs, b.effects.jobs),
      storage: unique(a.effects.storage, b.effects.storage),
    },
  };
}

export function mergeRecordings(parts: Record<string, RouteSamples>[], testFiles: number): Samples {
  const routes: Record<string, RouteSamples> = {};
  for (const part of parts) {
    for (const [key, s] of Object.entries(part)) {
      routes[key] = routes[key] ? mergeRouteSamples(routes[key], s) : s;
    }
  }
  const calls = Object.values(routes).reduce((n, r) => n + r.calls, 0);
  return {
    meta: { recorded_at: new Date().toISOString(), test_files: testFiles, calls },
    // Routes sorted (small diffs); inside each route the API's own field order is kept.
    routes: Object.fromEntries(
      Object.keys(routes)
        .sort()
        .map((k) => [k, routes[k]]),
    ),
  };
}
