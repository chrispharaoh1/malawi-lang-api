import { Prisma } from '@prisma/client';

/** Decimal arithmetic (decimal.js, as bundled with Prisma). Never use JS numbers for money. */
export const Decimal = Prisma.Decimal;
export type Decimal = Prisma.Decimal;
/** Anything Decimal accepts: number, string or Decimal. */
export type DecimalValue = Prisma.Decimal.Value;

export const CURRENCIES = ['MWK', 'USD'] as const;
export type Currency = (typeof CURRENCIES)[number];

export const ZERO = new Decimal(0);

/**
 * Rounding rule for money: every line of a breakdown is computed at full precision and then
 * rounded ONCE to 2 decimal places, half away from zero (ROUND_HALF_UP: 0.005 -> 0.01,
 * 2.345 -> 2.35). Totals are sums of already-rounded lines, so the lines always add up to
 * the total shown. The same rule is used for MWK and USD.
 */
export function roundMoney(value: DecimalValue): Decimal {
  return new Decimal(value).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
}

/** "1234.50": money as a string with 2 decimals, for JSON responses. */
export function formatMoney(value: DecimalValue): string {
  return roundMoney(value).toFixed(2);
}

export function sum(values: readonly DecimalValue[]): Decimal {
  return values.reduce<Decimal>((total, v) => total.plus(v), ZERO);
}
