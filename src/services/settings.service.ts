import { pipelineSchema, type PipelineStep, toPipeline } from '../config/pipelines.js';
import { BLOCKING_BEFORE_B7, QUALITY_CHECK_DEFAULTS } from '../config/subtitle-rules.js';
import { logger } from '../lib/logger.js';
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

/** A pay rate setting value as a decimal string (at most 4 decimals), else null. */
function rateOf(value: unknown): string | null {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  const text = String(value).trim();
  return /^\d{1,10}(\.\d{1,4})?$/.test(text) ? text : null;
}

export interface QualityCheckLimits {
  max_cps: number;
  max_chars_per_line: number;
  max_lines_per_cue: number;
  min_gap_ms: number;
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

  /** settings "payments.methods" as stored (null when not set); read by payment-methods.service. */
  async paymentMethodsValue(): Promise<unknown> {
    return (await cachedValue('payments.methods')) ?? null;
  },

  /** The payments.paypal.* settings as stored (null for each key that is not set). */
  async paypalValues(): Promise<{
    clientId: unknown;
    secretRef: unknown;
    mode: unknown;
    webhookId: unknown;
  }> {
    const [clientId, secretRef, mode, webhookId] = await Promise.all([
      cachedValue('payments.paypal.client_id'),
      cachedValue('payments.paypal.secret_ref'),
      cachedValue('payments.paypal.mode'),
      cachedValue('payments.paypal.webhook_id'),
    ]);
    return {
      clientId: clientId ?? null,
      secretRef: secretRef ?? null,
      mode: mode ?? null,
      webhookId: webhookId ?? null,
    };
  },

  /**
   * Whether a project may be submitted with files whose virus scan is pending or failed,
   * from settings "files.allow_unscanned_submit". Not set: allowed in development and test,
   * refused in production.
   */
  async allowUnscannedSubmit(nodeEnv: string): Promise<boolean> {
    const value = await cachedValue('files.allow_unscanned_submit');
    return typeof value === 'boolean' ? value : nodeEnv !== 'production';
  },

  /**
   * files.scan_mode: "off" (development and test default) or "clamav" (production default).
   * "off" is never used in production: a stored "off" there reads as "off_refused", which the
   * scan job records as a failed scan.
   */
  async scanMode(nodeEnv: string): Promise<'off' | 'clamav' | 'off_refused'> {
    const value = await cachedValue('files.scan_mode');
    const production = nodeEnv === 'production';
    if (value === 'clamav') return 'clamav';
    if (value === 'off') return production ? 'off_refused' : 'off';
    return production ? 'clamav' : 'off';
  },

  /** files.staff_access_while_scanning: staff may open pending or failed files (default true). */
  async staffAccessWhileScanning(): Promise<boolean> {
    return (await cachedValue('files.staff_access_while_scanning')) !== false;
  },

  /**
   * quality.checks.block_submit: which editor checks stop a submit. false or unset (default):
   * none, every check is a warning. true: the rules that blocked before Prompt B7
   * (BLOCKING_BEFORE_B7). A list of codes: only those.
   */
  async blockingCheckCodes(): Promise<ReadonlySet<string>> {
    const value = await cachedValue('quality.checks.block_submit');
    if (value === true) return new Set(BLOCKING_BEFORE_B7);
    if (Array.isArray(value)) return new Set(value.filter((v) => typeof v === 'string'));
    return new Set();
  },

  /**
   * Days after delivery before a deliverable the client has not answered is approved
   * automatically, from settings "deliverables.auto_complete_days" (default 14).
   */
  async deliverableAutoCompleteDays(): Promise<number> {
    const value = Number(await cachedValue('deliverables.auto_complete_days'));
    return Number.isInteger(value) && value >= 1 && value <= 365 ? value : 14;
  },

  /** File retention (file-retention job): days to keep source media and deliverables. */
  async retentionDays(): Promise<{ source: number; deliverable: number }> {
    const read = async (key: string, fallback: number) => {
      const value = Number(await cachedValue(key));
      return Number.isInteger(value) && value >= 1 && value <= 3650 ? value : fallback;
    };
    return {
      source: await read('files.retention_source_days', 90),
      deliverable: await read('files.retention_deliverable_days', 365),
    };
  },

  /** Only literally true removes files; anything else keeps the job a dry run. */
  async retentionDeleteEnabled(): Promise<boolean> {
    return (await cachedValue('files.retention_delete_enabled')) === true;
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

  /**
   * A service's task pipeline from settings "tasks.pipeline.<service_code>", or null when the
   * setting is missing or invalid (the caller then uses the default in config/pipelines.ts).
   */
  async taskPipeline(serviceCode: string): Promise<PipelineStep[] | null> {
    const key = `tasks.pipeline.${serviceCode}`;
    const value = await cachedValue(key);
    if (value === null || value === undefined) return null;
    const parsed = pipelineSchema.safeParse(value);
    if (!parsed.success) {
      logger.warn(
        { event: 'settings.invalid', setting: key },
        'Invalid pipeline setting; using the default',
      );
      return null;
    }
    return toPipeline(parsed.data);
  },

  /**
   * Default linguist pay rate per unit for a service, from settings
   * "pay.default_rate.<service_code>" (a number, at most 4 decimals); null when not set.
   */
  async defaultPayRate(serviceCode: string): Promise<string | null> {
    return rateOf(await cachedValue(`pay.default_rate.${serviceCode}`));
  },

  /**
   * Default pay rate for one task type of a service: "pay.task_rates.<service_code>"
   * ({ task_type: rate }), else "pay.default_rate.<service_code>". `source` names the
   * setting the rate came from (null when neither is set).
   */
  async taskPayRate(
    serviceCode: string,
    taskType: string,
  ): Promise<{ rate: string | null; source: string | null }> {
    const perType = await cachedValue(`pay.task_rates.${serviceCode}`);
    if (perType && typeof perType === 'object' && !Array.isArray(perType)) {
      const rate = rateOf((perType as Record<string, unknown>)[taskType]);
      if (rate !== null) return { rate, source: `pay.task_rates.${serviceCode}` };
    }
    const rate = await this.defaultPayRate(serviceCode);
    return { rate, source: rate === null ? null : `pay.default_rate.${serviceCode}` };
  },

  /**
   * Whether linguist tasks wait for unfinished earlier staff steps (intake check, quality
   * review), from "tasks.wait_for_staff_steps" (default true).
   */
  /** delivery.require_payment: publishing waits for unpaid invoices (default true). */
  async deliveryRequiresPayment(): Promise<boolean> {
    return (await cachedValue('delivery.require_payment')) !== false;
  },

  /** revisions.decline_window_hours: how long staff may decline a revision (default 72). */
  async revisionDeclineWindowHours(): Promise<number> {
    const value = Number(await cachedValue('revisions.decline_window_hours'));
    return Number.isInteger(value) && value >= 1 && value <= 1440 ? value : 72;
  },

  /** revisions.free_window_days: free correction window after delivery (default 7). */
  async revisionFreeWindowDays(): Promise<number> {
    const value = Number(await cachedValue('revisions.free_window_days'));
    return Number.isInteger(value) && value >= 0 && value <= 365 ? value : 7;
  },

  async waitForStaffSteps(): Promise<boolean> {
    return (await cachedValue('tasks.wait_for_staff_steps')) !== false;
  },

  /**
   * Limits of the automatic review checks, from "quality.checks.<name>" (defaults in
   * QUALITY_CHECK_DEFAULTS: 25 characters per second, 42 characters per line, 2 lines,
   * 80 ms gap). A missing or invalid value uses the default.
   */
  async qualityCheckLimits(): Promise<QualityCheckLimits> {
    const read = async (name: keyof QualityCheckLimits, integer: boolean) => {
      const value = await cachedValue(`quality.checks.${name}`);
      const ok =
        typeof value === 'number' &&
        Number.isFinite(value) &&
        value >= 0 &&
        (!integer || Number.isInteger(value));
      return ok ? value : QUALITY_CHECK_DEFAULTS[name];
    };
    const [maxCps, maxChars, maxLines, minGap] = await Promise.all([
      read('max_cps', false),
      read('max_chars_per_line', true),
      read('max_lines_per_cue', true),
      read('min_gap_ms', true),
    ]);
    return {
      max_cps: maxCps,
      max_chars_per_line: maxChars,
      max_lines_per_cue: maxLines,
      min_gap_ms: minGap,
    };
  },

  /**
   * Amount (in the currency, as a decimal string) above which confirming or recording a
   * payment needs the staff member's password again. Settings
   * "finance.approval_threshold_minor" = { "MWK": 500000000, "USD": 300000 } in minor units
   * (tambala, cents). null for a currency that is not set (no check).
   */
  async financeApprovalThreshold(currency: string): Promise<string | null> {
    const value = await cachedValue('finance.approval_threshold_minor');
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const minor = (value as Record<string, unknown>)[currency];
    if (typeof minor !== 'number' && typeof minor !== 'string') return null;
    const text = String(minor).trim();
    if (!/^\d{1,15}$/.test(text)) return null;
    const padded = text.padStart(3, '0');
    return `${padded.slice(0, -2).replace(/^0+(?=\d)/, '')}.${padded.slice(-2)}`;
  },

  /** Forget cached settings (tests, or after an admin edits settings). */
  clearCache(): void {
    cache.clear();
  },
};
