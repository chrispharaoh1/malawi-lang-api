import { describe, expect, it } from 'vitest';
import {
  escapeHtml,
  htmlToText,
  renderTemplate,
  TemplateError,
  templateVariables,
} from './template.service.js';

describe('renderTemplate', () => {
  it('fills {{name}} placeholders, with or without spaces', () => {
    expect(renderTemplate('Hi {{name}}, ref {{ ref }}', { name: 'Chisomo', ref: 'P-1' })).toBe(
      'Hi Chisomo, ref P-1',
    );
  });

  it('HTML-escapes values in emails but not the template itself', () => {
    const html = renderTemplate(
      '<p>Hi {{name}}</p>',
      { name: '<script>x</script> & "q"' },
      {
        html: true,
      },
    );
    expect(html).toBe('<p>Hi &lt;script&gt;x&lt;/script&gt; &amp; &quot;q&quot;</p>');
    expect(escapeHtml(`'`)).toBe('&#39;');
  });

  it('does not escape plain text (SMS, in-app)', () => {
    expect(renderTemplate('{{name}}', { name: 'A & B' })).toBe('A & B');
  });

  it('rejects a variable that was not supplied', () => {
    expect(() => renderTemplate('Hi {{nme}}', { name: 'x' })).toThrow(TemplateError);
    expect(() => renderTemplate('Hi {{nme}}', { name: 'x' })).toThrow(/Unknown template variable/);
  });

  it('rejects placeholders that are not simple names', () => {
    expect(() => renderTemplate('{{user.name}}', { name: 'x' })).toThrow(TemplateError);
    expect(() => renderTemplate('{{ }}', {})).toThrow(TemplateError);
  });

  it('lists the variables a template uses', () => {
    expect(templateVariables('{{a}} {{ b }} {{a}}').sort()).toEqual(['a', 'b']);
  });

  it('turns HTML into readable text with links', () => {
    expect(htmlToText('<p>Hi &amp; bye</p><p><a href="https://x.test/a">Open</a></p>')).toContain(
      'Open: https://x.test/a',
    );
  });
});
