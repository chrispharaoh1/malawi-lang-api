/*
 * Notification template rendering. Deliberately tiny: {{name}} placeholders only, no logic.
 *  - A placeholder whose variable was not given is an error (TemplateError), so a typo never
 *    sends "Hi {{nmae}}".
 *  - Anything else between {{ }} (e.g. {{#if x}}) is rejected too.
 *  - For email HTML, values are HTML-escaped; the template text itself is trusted HTML.
 */

export class TemplateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TemplateError';
  }
}

const PLACEHOLDER = /\{\{\s*([^{}]*?)\s*\}\}/g;
const VARIABLE_NAME = /^[a-z][a-z0-9_]*$/;

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Replaces {{name}} with variables[name]; escapes values when `html` is true. */
export function renderTemplate(
  template: string,
  variables: Readonly<Record<string, string>>,
  options: { html?: boolean } = {},
): string {
  return template.replace(PLACEHOLDER, (_match, rawName: string) => {
    const name = rawName.trim();
    if (!VARIABLE_NAME.test(name)) {
      throw new TemplateError(`Unsupported template expression "{{${name}}}"`);
    }
    if (!Object.hasOwn(variables, name)) {
      throw new TemplateError(`Unknown template variable "${name}"`);
    }
    const value = variables[name] ?? '';
    return options.html ? escapeHtml(value) : value;
  });
}

/** The variable names a template uses. */
export function templateVariables(template: string): string[] {
  return [...new Set([...template.matchAll(PLACEHOLDER)].map((m) => (m[1] ?? '').trim()))];
}

/** Plain-text version of a simple HTML email body: links become "text: url". */
export function htmlToText(html: string): string {
  return html
    .replace(/<a\s[^>]*href="([^"]*)"[^>]*>(.*?)<\/a>/gi, (_m, href: string, text: string) =>
      text && text !== href ? `${text}: ${href}` : href,
    )
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|h[1-6]|li)>/gi, '\n\n')
    .replace(/<li[^>]*>/gi, '- ')
    .replace(/<[^>]+>/g, '')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
