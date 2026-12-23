/*
 * CSV for spreadsheet downloads (RFC 4180, CRLF line ends).
 *
 * - UTF-8 with a byte order mark (CSV_BOM) first, so Excel reads Chichewa text correctly.
 * - Formula injection: a text cell starting with = + - @, a tab or a carriage return is
 *   prefixed with an apostrophe, so a spreadsheet shows it as text instead of running it.
 *   Numbers the API itself produces (counts, rates, amounts) are written as they are.
 * - A cell is quoted when it holds a comma, a quote or a line break; quotes are doubled.
 */

export const CSV_BOM = '\uFEFF';
export const CSV_CONTENT_TYPE = 'text/csv; charset=utf-8';

const FORMULA_START = /^[=+\-@\t\r]/;
const NEEDS_QUOTES = /[",\r\n]/;

/** A decimal the API computed (money such as "-12.50"): written as a number, not as text. */
export interface CsvDecimal {
  decimal: string;
}

export type CsvValue = string | number | boolean | null | undefined | CsvDecimal;

const DECIMAL = /^-?\d+(\.\d+)?$/;

/** One cell. Text is guarded against formula injection; numbers are written as they are. */
export function csvCell(value: CsvValue): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'object') {
    // Only a well-formed decimal skips the text rules; anything else is treated as text.
    return DECIMAL.test(value.decimal) ? value.decimal : csvCell(value.decimal);
  }
  let text = String(value);
  if (typeof value === 'string' && FORMULA_START.test(text)) text = `'${text}`;
  return NEEDS_QUOTES.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** One line, ending in CRLF. */
export function csvLine(values: readonly CsvValue[]): string {
  return `${values.map(csvCell).join(',')}\r\n`;
}

/** A safe file name for Content-Disposition (letters, digits, dot, dash and underscore). */
export function csvFileName(name: string): string {
  return name.replace(/[^A-Za-z0-9._-]+/g, '-');
}
