import { formatDate } from '../../common/dates.js';
import { formatMoney, type Decimal } from '../../common/money.js';
import type { InvoiceListRow, InvoiceRow } from './invoices.repository.js';

/** "10", "2.5": a quantity without trailing zeros. */
export function formatQuantity(value: Decimal): string {
  return value.toDecimalPlaces(3).toString();
}

/** Unit prices keep up to 4 decimals, at least 2 ("100.00", "0.0125"). */
export function formatUnitPrice(value: Decimal): string {
  const four = value.toFixed(4);
  return four.endsWith('00') ? value.toFixed(2) : four.replace(/0+$/, '');
}

export function balanceOf(invoice: { total: Decimal; amount_paid: Decimal }): Decimal {
  return invoice.total.minus(invoice.amount_paid);
}

/** Billing snapshot without internal keys (tax_rate_percent is shown on its own). */
function billTo(snapshot: unknown): Record<string, unknown> {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return {};
  // tax_rate_percent and issuer (our own details at issue, for the PDF) are not the client.
  const { tax_rate_percent: _rate, issuer: _issuer, ...rest } = snapshot as Record<string, unknown>;
  return rest;
}

function taxRate(snapshot: unknown): string | null {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return null;
  const value = (snapshot as Record<string, unknown>).tax_rate_percent;
  return typeof value === 'string' ? value : null;
}

export function toInvoiceListItem(row: InvoiceListRow) {
  return {
    id: row.id,
    reference: row.reference,
    project: { id: row.projects.id, reference: row.projects.reference, title: row.projects.title },
    quote_id: row.quote_id,
    status: row.status,
    currency: row.currency,
    subtotal: formatMoney(row.subtotal),
    discount_total: formatMoney(row.discount_total),
    tax_total: formatMoney(row.tax_total),
    total: formatMoney(row.total),
    amount_paid: formatMoney(row.amount_paid),
    balance: formatMoney(balanceOf(row)),
    promo_code: row.promo_codes ? row.promo_codes.code : null,
    issued_at: row.issued_at,
    due_at: row.due_at ? formatDate(row.due_at) : null,
    paid_at: row.paid_at,
    created_at: row.created_at,
  };
}

export function toInvoiceResponse(row: InvoiceRow) {
  return {
    ...toInvoiceListItem(row),
    tax_rate_percent: taxRate(row.billing_snapshot),
    promo: row.promo_codes
      ? { code: row.promo_codes.code, description: row.promo_codes.description }
      : null,
    bill_to: billTo(row.billing_snapshot),
    items: row.invoice_items.map((item) => ({
      id: item.id,
      service_request_id: item.service_request_id,
      description: item.description,
      quantity: formatQuantity(item.quantity),
      unit_price: formatUnitPrice(item.unit_price),
      line_total: formatMoney(item.line_total),
    })),
    payments: row.payments.map((p) => ({
      id: p.id,
      reference: p.reference,
      method: p.method,
      amount: formatMoney(p.amount),
      currency: p.currency,
      status: p.status,
      initiated_at: p.initiated_at,
      confirmed_at: p.confirmed_at,
      failure_reason: p.failure_reason,
    })),
  };
}

/** Lines of the billing snapshot for a PDF. */
export function billToLines(snapshot: unknown): string[] {
  const s = billTo(snapshot);
  const text = (key: string) => (typeof s[key] === 'string' && s[key] ? String(s[key]) : null);
  return [
    text('name'),
    text('tax_no') && `Tax no: ${text('tax_no')}`,
    text('address'),
    text('email'),
    text('phone'),
  ].filter((line): line is string => Boolean(line));
}
