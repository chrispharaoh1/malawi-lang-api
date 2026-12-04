import { pickText } from '../../common/localize.js';
import type { Language } from '../../middleware/language.js';

/**
 * Friendly status labels and progress for the client portal.
 * Chichewa (ny) labels are null until a translator provides them; pickText then falls back
 * to English. Every missing label is listed in docs/translations-todo.md.
 */
const label = (en: string) => ({ en, ny: null as string | null });

export const STATUS_LABELS: Record<string, { en: string; ny: string | null }> = {
  draft: label('Draft'),
  submitted: label('Submitted'),
  under_review: label('Under review'),
  quote_sent: label('Quote sent'),
  awaiting_payment: label('Awaiting payment'),
  queued: label('Queued'),
  in_progress: label('In progress'),
  quality_review: label('Quality review'),
  delivered: label('Delivered'),
  revision_requested: label('Revision requested'),
  completed: label('Completed'),
  on_hold: label('On hold'),
  cancelled: label('Cancelled'),
  refunded: label('Refunded'),
};

export const ENTITY_LABELS: Record<string, { en: string; ny: string | null }> = {
  project: label('Project'),
  service_request: label('Service request'),
};

export function statusLabel(status: string | null, language: Language): string | null {
  if (status === null) return null;
  return pickText(STATUS_LABELS[status], language) ?? status;
}

export function entityLabel(entity: string, language: Language): string {
  return pickText(ENTITY_LABELS[entity], language) ?? entity;
}

/** Progress (percent) for each status. on_hold, cancelled and refunded are handled apart. */
export const STATUS_PROGRESS: Record<string, number> = {
  draft: 0,
  submitted: 10,
  under_review: 20,
  quote_sent: 30,
  awaiting_payment: 40,
  queued: 50,
  in_progress: 60,
  revision_requested: 70,
  quality_review: 80,
  delivered: 90,
  completed: 100,
};

/** Statuses after which work has started; a project then shows its requests' average. */
const WORK_STARTED = new Set(['in_progress', 'quality_review', 'delivered']);

/**
 * Progress of one entity.
 *  - cancelled, refunded: null.
 *  - on_hold: the progress of `statusBeforeHold` (the last non-hold status history entry);
 *    null if unknown.
 */
export function statusProgress(status: string, statusBeforeHold?: string | null): number | null {
  if (status === 'cancelled' || status === 'refunded') return null;
  if (status === 'on_hold') {
    return statusBeforeHold && statusBeforeHold !== 'on_hold'
      ? statusProgress(statusBeforeHold)
      : null;
  }
  return STATUS_PROGRESS[status] ?? null;
}

/**
 * Project progress: from its own status, or (once work has started) the average progress of
 * its requests that are not cancelled.
 */
export function projectProgress(
  status: string,
  requestProgress: readonly (number | null)[],
  statusBeforeHold?: string | null,
): number | null {
  const effective = status === 'on_hold' ? (statusBeforeHold ?? null) : status;
  if (status === 'on_hold' && (!effective || effective === 'on_hold')) return null;
  const own = statusProgress(status, statusBeforeHold);
  if (own === null || !effective || !WORK_STARTED.has(effective)) return own;
  const values = requestProgress.filter((p): p is number => p !== null);
  if (!values.length) return own;
  return Math.round(values.reduce((a, b) => a + b, 0) / values.length);
}
