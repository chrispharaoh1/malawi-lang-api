import { pickText } from '../../common/localize.js';
import type { Language } from '../../middleware/language.js';

/**
 * Friendly status labels and progress for the client portal.
 * Chichewa (ny) labels are null until a translator provides them; pickText then falls back
 * to English. Every missing label is listed in docs/translations-todo.md.
 */
const label = (en: string, ny: string | null = null) => ({ en, ny });

export const STATUS_LABELS: Record<string, { en: string; ny: string | null }> = {
  draft: label('Draft', 'Siinathe'),
  submitted: label('Submitted', 'Yatumizidwa'),
  under_review: label('Under review', 'Ikuwunikidwa'),
  quote_sent: label('Quote sent', 'Mtengo watumizidwa'),
  awaiting_payment: label('Awaiting payment', 'Ikuyembekezera kulipilidwa'),
  queued: label('Queued', 'Yaikidwa pa ndandanda'),
  in_progress: label('In progress', 'Ikuchitika'),
  quality_review: label('Quality review', 'Kuunika kolite'),
  delivered: label('Delivered', 'Yaperekedwa'),
  revision_requested: label('Revision requested', 'Kunsintha kwapemphedwa'),
  completed: label('Completed', 'Yamalizika'),
  on_hold: label('On hold', 'Yayimitsidwa kaye'),
  cancelled: label('Cancelled', 'Yathetsedwa'),
  refunded: label('Refunded', 'Ndalama zabwezedwa'),
};

export const ENTITY_LABELS: Record<string, { en: string; ny: string | null }> = {
  project: label('Project', 'Ntchito (project)'),
  service_request: label('Service request', 'Pempho la ntchito'),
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
