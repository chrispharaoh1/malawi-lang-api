import { readFileSync } from 'node:fs';
import { env } from '../../config/env.js';
import { pingQueue } from '../../jobs/queues.js';
import { getRedis } from '../../lib/redis.js';
import { storage } from '../../lib/storage.js';
import { healthRepository } from './health.repository.js';
import type {
  DependencyStatus,
  LivenessResponse,
  ReadinessResponse,
  VersionResponse,
} from './health.schema.js';

const CHECK_TIMEOUT_MS = 3000;

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Timed out after ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function check(run: () => Promise<unknown>): Promise<DependencyStatus> {
  try {
    await withTimeout(run(), CHECK_TIMEOUT_MS);
    return 'up';
  } catch {
    return 'down';
  }
}

async function checkRedis(): Promise<DependencyStatus> {
  const redis = getRedis();
  if (!redis) return 'not_configured';
  return check(async () => {
    if (redis.status === 'wait') await redis.connect();
    await redis.ping();
  });
}

// Same relative path from src/modules/health and dist/modules/health.
const packageJsonUrl = new URL('../../../package.json', import.meta.url);
let versionInfo: VersionResponse | undefined;

export const healthService = {
  liveness(): LivenessResponse {
    return { status: 'ok' };
  },

  async readiness(): Promise<ReadinessResponse> {
    const [database, redis, queue, files] = await Promise.all([
      check(() => healthRepository.pingDatabase()),
      checkRedis(),
      withTimeout(pingQueue(), CHECK_TIMEOUT_MS).catch(() => 'down' as const),
      // A missing object answers null: storage is reachable.
      check(() => storage().headObject('health/ready-probe')),
    ]);
    // A dependency that is not configured does not make the API unready.
    const checks = { database, redis, queue, storage: files };
    const ready = Object.values(checks).every((s) => s !== 'down');
    return { status: ready ? 'ready' : 'not_ready', checks };
  },

  version(): VersionResponse {
    if (!versionInfo) {
      const pkg = JSON.parse(readFileSync(packageJsonUrl, 'utf8')) as {
        name: string;
        version: string;
      };
      versionInfo = {
        name: pkg.name,
        // Set by the deployment (APP_VERSION, GIT_COMMIT); package.json otherwise.
        version: env.APP_VERSION ?? pkg.version,
        commit: env.GIT_COMMIT ?? null,
        api_version: 'v1',
      };
    }
    return versionInfo;
  },
};
