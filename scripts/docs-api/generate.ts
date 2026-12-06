/*
 * npm run docs:api              regenerate docs/api-reference from the code and samples.json
 * npm run docs:api -- --record  run the test suite (transcript_test) recording every response,
 *                               rewrite samples.json, then regenerate
 * npm run docs:api -- --check   exit 1 when docs/api-reference is out of date (nothing written)
 */
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { RouteSamples } from '../../tests/setup/response-recorder.js';
import { buildReference, mergeRecordings, OUT_DIR } from './build.js';
import { SAMPLES_PATH } from './collect.js';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const args = new Set(process.argv.slice(2));
const started = Date.now();

function record(): void {
  const dir = mkdtempSync(join(tmpdir(), 'docs-api-record-'));
  console.log(`Recording: running the test suite (responses go to ${dir})…`);
  const vitest = join(ROOT, 'node_modules', 'vitest', 'vitest.mjs');
  // The coverage test checks the files this run is about to write, so it runs after (--check).
  const run = spawnSync(
    process.execPath,
    [vitest, 'run', '--exclude', 'tests/integration/api-reference.test.ts'],
    {
      cwd: ROOT,
      stdio: 'inherit',
      env: { ...process.env, DOCS_API_RECORD: dir },
    },
  );
  if (run.status !== 0) {
    console.error('The test suite failed; samples.json was not changed.');
    process.exit(1);
  }
  const parts = readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8')) as Record<string, RouteSamples>);
  const samples = mergeRecordings(parts, parts.length);
  mkdirSync(dirname(SAMPLES_PATH), { recursive: true });
  writeFileSync(SAMPLES_PATH, `${JSON.stringify(samples, null, 1)}\n`);
  console.log(
    `Recorded ${samples.meta.calls} calls on ${Object.keys(samples.routes).length} routes from ${parts.length} test files.`,
  );
}

async function main(): Promise<void> {
  if (args.has('--record')) record();
  const { endpoints, files } = await buildReference();
  const stale = Object.entries(files)
    .filter(([name, content]) => {
      const path = join(OUT_DIR, name);
      return !existsSync(path) || readFileSync(path, 'utf8').replace(/\r\n/g, '\n') !== content;
    })
    .map(([name]) => name);

  if (args.has('--check')) {
    if (stale.length) {
      console.error(
        `docs/api-reference is out of date: ${stale.join(', ')}\nRun npm run docs:api (or npm run docs:api -- --record when responses changed).`,
      );
      process.exit(1);
    }
    console.log(`docs/api-reference is up to date (${Date.now() - started} ms).`);
    process.exit(0);
  }

  for (const name of stale) {
    const path = join(OUT_DIR, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, files[name]);
  }
  const by = (f: (e: (typeof endpoints)[number]) => boolean) => endpoints.filter(f).length;
  console.log(
    `${endpoints.length} endpoints: ${by((e) => e.source === 'observed')} observed, ${by((e) => e.source === 'code')} documented from code, ${by((e) => e.status === 'planned')} planned.`,
  );
  console.log(
    `${stale.length} of ${Object.keys(files).length} files written (${Date.now() - started} ms).`,
  );
  process.exit(0);
}

await main();
