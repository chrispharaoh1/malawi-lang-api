import { Decimal, roundMoney, ZERO } from '../../common/money.js';

/*
 * Invoice totals. Money is Decimal throughout, rounded once per line (see roundMoney).
 *   taxable = subtotal - discount_total
 *   tax     = taxable x rate / 100, rounded to 2 decimals
 *   total   = taxable + tax
 */

export function taxFor(taxable: Decimal, ratePercent: Decimal): Decimal {
  if (taxable.lessThanOrEqualTo(0) || ratePercent.isZero()) return ZERO;
  return roundMoney(taxable.times(ratePercent).dividedBy(100));
}

export function totalsFor(subtotal: Decimal, discountTotal: Decimal, ratePercent: Decimal) {
  const taxable = Decimal.max(subtotal.minus(discountTotal), ZERO);
  const taxTotal = taxFor(taxable, ratePercent);
  return { discountTotal, taxTotal, total: taxable.plus(taxTotal) };
}

/**
 * The tax rate behind a quote's totals: a known rate (tax_rates) that gives exactly this
 * tax_total, otherwise tax_total / taxable x 100 rounded to 2 decimals. 0 when there is no tax.
 */
export function rateBehind(
  subtotal: Decimal,
  discountTotal: Decimal,
  taxTotal: Decimal,
  knownRates: readonly Decimal[] = [],
): Decimal {
  const taxable = subtotal.minus(discountTotal);
  if (taxTotal.isZero() || taxable.lessThanOrEqualTo(0)) return ZERO;
  const known = knownRates.find((rate) => taxFor(taxable, rate).equals(taxTotal));
  if (known) return known;
  return taxTotal.dividedBy(taxable).times(100).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
}

/**
 * The tax rate of an invoice: billing_snapshot.tax_rate_percent (stored when the invoice was
 * created from a quote), else derived from its totals (invoices made before that existed).
 */
export function invoiceTaxRate(invoice: {
  billing_snapshot: unknown;
  subtotal: Decimal;
  discount_total: Decimal;
  tax_total: Decimal;
}): Decimal {
  const snapshot = invoice.billing_snapshot;
  if (snapshot && typeof snapshot === 'object' && !Array.isArray(snapshot)) {
    const stored = (snapshot as Record<string, unknown>).tax_rate_percent;
    if (
      (typeof stored === 'string' || typeof stored === 'number') &&
      /^\d+(\.\d+)?$/.test(String(stored))
    ) {
      return new Decimal(stored);
    }
  }
  return rateBehind(invoice.subtotal, invoice.discount_total, invoice.tax_total);
}
