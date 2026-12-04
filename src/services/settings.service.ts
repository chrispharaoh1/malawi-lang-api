import { settingsRepository } from './settings.repository.js';

/** Settings change rarely; cache each value in memory for a short time. */
const CACHE_TTL_MS = 60_000;
const cache = new Map<string, { value: unknown; expiresAt: number }>();

async function cachedValue(key: string): Promise<unknown> {
  const hit = cache.get(key);
  if (hit && hit.expiresAt > Date.now()) return hit.value;
  const value = await settingsRepository.findValue(key);
  cache.set(key, { value, expiresAt: Date.now() + CACHE_TTL_MS });
  return value;
}

const GIB = 1024 ** 3;
export const DEFAULT_MAX_FILE_SIZE_GB = 5;

export const settingsService = {
  /** Largest allowed upload, from settings "files.max_size_gb" (default 5 GB). */
  async maxFileSizeBytes(): Promise<number> {
    const value = Number(await cachedValue('files.max_size_gb'));
    const gb = Number.isFinite(value) && value > 0 ? value : DEFAULT_MAX_FILE_SIZE_GB;
    return Math.floor(gb * GIB);
  },

  /** Forget cached settings (tests, or after an admin edits settings). */
  clearCache(): void {
    cache.clear();
  },
};
