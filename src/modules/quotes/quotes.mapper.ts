import { businessToday, formatDate } from '../../common/dates.js';
import { formatMoney } from '../../common/money.js';
import { formatQuantity, formatUnitPrice } from '../invoices/invoices.mapper.js';
import type { QuoteRow } from './quotes.repository.js';

/** A sent quote is valid until the end of valid_until (Malawi date). */
export function isPastValidity(quote: { valid_until: Date | null }, now = new Date()): boolean {
  return quote.valid_until !== null && quote.valid_until < businessToday(now);
}

export function toQuoteResponse(row: QuoteRow) {
  return {
    id: row.id,
    reference: row.reference,
    project: { id: row.projects.id, reference: row.projects.reference, title: row.projects.title },
    version: row.version,
    status: row.status,
    currency: row.currency,
    items: row.quote_items.map((item) => ({
      id: item.id,
      service_request_id: item.service_request_id,
      description: item.description,
      quantity: formatQuantity(item.quantity),
      unit: item.unit,
      unit_price: formatUnitPrice(item.unit_price),
      modifiers: item.modifiers,
      line_total: formatMoney(item.line_total),
    })),
    subtotal: formatMoney(row.subtotal),
    discount_total: formatMoney(row.discount_total),
    tax_total: formatMoney(row.tax_total),
    total: formatMoney(row.total),
    valid_until: row.valid_until ? formatDate(row.valid_until) : null,
    /** True when a sent quote can no longer be accepted (it becomes "expired" on accept). */
    is_expired: row.status === 'expired' || (row.status === 'sent' && isPastValidity(row)),
    sent_at: row.sent_at,
    accepted_at: row.accepted_at,
    terms_version: row.terms_version,
    notes: row.notes,
    created_at: row.created_at,
  };
}
