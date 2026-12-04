/** Business time zone: Malawi (Central Africa Time, UTC+2, no daylight saving). */
export const BUSINESS_TIME_ZONE = 'Africa/Blantyre';

/** Today's date in Malawi as "YYYY-MM-DD". */
export function todayIso(now: Date = new Date()): string {
  // en-CA formats dates as YYYY-MM-DD.
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: BUSINESS_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

/**
 * Today's date in Malawi as a Date at 00:00 UTC, the form Prisma uses for `date` columns
 * (effective_from, effective_to). Compare date columns with this, not with new Date().
 */
export function businessToday(now: Date = new Date()): Date {
  return new Date(`${todayIso(now)}T00:00:00.000Z`);
}

/** "YYYY-MM-DD" for a Prisma `date` column value. */
export function formatDate(value: Date): string {
  return value.toISOString().slice(0, 10);
}
