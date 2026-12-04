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

  /** Days until an invoice is due, from settings "invoices.due_days" (default 7). */
  async invoiceDueDays(): Promise<number> {
    const value = Number(await cachedValue('invoices.due_days'));
    return Number.isInteger(value) && value >= 0 && value <= 365 ? value : 7;
  },

  /** Business name for documents, from settings "business.name". */
  async businessName(): Promise<string> {
    const value = await cachedValue('business.name');
    return typeof value === 'string' && value.trim() ? value.trim() : 'Malawi Language Services';
  },

  /**
   * Bank details shown for bank transfers, from settings "payments.bank_details" (any JSON
   * object), or null when not set up.
   */
  async bankDetails(): Promise<Record<string, unknown> | null> {
    const value = await cachedValue('payments.bank_details');
    return value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  },

  /**
   * Days after delivery before a deliverable the client has not answered is approved
   * automatically, from settings "deliverables.auto_complete_days" (default 14).
   */
  async deliverableAutoCompleteDays(): Promise<number> {
    const value = Number(await cachedValue('deliverables.auto_complete_days'));
    return Number.isInteger(value) && value >= 1 && value <= 365 ? value : 14;
  },

  /** Hours to the first support answer, from "support.first_response_hours" (default 24). */
  async supportFirstResponseHours(): Promise<number> {
    const value = Number(await cachedValue('support.first_response_hours'));
    return Number.isFinite(value) && value > 0 && value <= 24 * 30 ? value : 24;
  },

  /** Days a new quote is valid, from settings "quotes.valid_days" (default 14). */
  async quoteValidDays(): Promise<number> {
    const value = Number(await cachedValue('quotes.valid_days'));
    return Number.isInteger(value) && value >= 1 && value <= 365 ? value : 14;
  },

  /**
   * Quotes with a total at or above this amount (in the quote currency) need quotes:approve
   * to be sent; settings "quotes.approval_threshold". null when not set (no approval step).
   */
  async quoteApprovalThreshold(): Promise<string | null> {
    const value = await cachedValue('quotes.approval_threshold');
    if (typeof value !== 'number' && typeof value !== 'string') return null;
    const text = String(value).trim();
    return /^\d+(\.\d+)?$/.test(text) ? text : null;
  },

  /** Forget cached settings (tests, or after an admin edits settings). */
  clearCache(): void {
    cache.clear();
  },
};
