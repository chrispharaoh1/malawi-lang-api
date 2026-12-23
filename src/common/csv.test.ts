import { describe, expect, it } from 'vitest';
import { csvCell, csvFileName, csvLine } from './csv.js';

describe('csv', () => {
  it('guards text cells against formula injection', () => {
    expect(csvCell('=1+1')).toBe("'=1+1");
    expect(csvCell('+260')).toBe("'+260");
    expect(csvCell('-2+3')).toBe("'-2+3");
    expect(csvCell('@SUM(A1)')).toBe("'@SUM(A1)");
    expect(csvCell('\tcmd')).toBe("'\tcmd");
    // A carriage return also needs quotes.
    expect(csvCell('\rcmd')).toBe(`"'\rcmd"`);
    expect(csvCell('=HYPERLINK("http://x","y")')).toBe(`"'=HYPERLINK(""http://x"",""y"")"`);
    expect(csvCell('safe = text')).toBe('safe = text');
  });

  it('writes numbers and computed decimals as they are, other values as text', () => {
    expect(csvCell(-5)).toBe('-5');
    expect(csvCell({ decimal: '-12.50' })).toBe('-12.50');
    expect(csvCell({ decimal: '=1+1' })).toBe("'=1+1");
    expect(csvCell(null)).toBe('');
    expect(csvCell(undefined)).toBe('');
    expect(csvCell(true)).toBe('true');
  });

  it('quotes commas, quotes and line breaks and keeps Chichewa text', () => {
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell('say "moni"')).toBe('"say ""moni"""');
    expect(csvCell('line\nbreak')).toBe('"line\nbreak"');
    expect(csvCell('Ŵanthu ŵa ku Malaŵi')).toBe('Ŵanthu ŵa ku Malaŵi');
    expect(csvLine(['a', 1, null, { decimal: '2.00' }])).toBe('a,1,,2.00\r\n');
  });

  it('makes safe file names', () => {
    expect(csvFileName('report-revenue-2026-01-01-2026-01-31.csv')).toBe(
      'report-revenue-2026-01-01-2026-01-31.csv',
    );
    expect(csvFileName('a"b/c\\d.csv')).toBe('a-b-c-d.csv');
  });
});
