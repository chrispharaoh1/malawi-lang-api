/*
 * Rules for notification template text typed by staff (POST and PATCH
 * /admin/notification-templates, and preview). Returns field issues; never throws.
 *
 * Placeholders: {{name}} (spaces inside the braces are allowed: {{ name }}), where name is a
 * lower-case variable name (letters, digits, _). No logic, filters or other {{ }} forms; a
 * stray "{{" or "}}" is refused. Values are HTML-escaped in email bodies by the renderer
 * (template.service.ts); subjects, SMS and in-app texts are plain text.
 *
 * Email bodies are HTML limited to SAFE_TAGS; a link (a href) must be https://, http://,
 * mailto: or a single placeholder. SMS, in-app texts and every subject take no HTML at all.
 */
import { NOTIFICATION_EVENTS, type EventDefinition, type EventKey } from './notification-events.js';
import {
  allowedVariables,
  requiredVariables,
  sampleValues as sampleValuesFor,
} from './notification-template-variables.js';
import {
  htmlToText,
  renderTemplate,
  templateVariables,
  TemplateError,
} from './template.service.js';

export const TEMPLATE_CHANNELS = ['email', 'sms', 'in_app'] as const;
export type TemplateChannel = (typeof TEMPLATE_CHANNELS)[number];

/** SMS: GSM-7 160 characters in one message, 153 per part when split; UCS-2 70 and 67. */
export const SMS_LIMITS = {
  gsm7: { single: 160, perPart: 153 },
  ucs2: { single: 70, perPart: 67 },
  /** Most parts one SMS may use, measured with the sample values filled in. */
  maxParts: 3,
} as const;

/** Length limits (characters of the template text, placeholders included). */
export const TEMPLATE_LIMITS = {
  email: { subject: 200, body: 20_000 },
  in_app: { subject: 200, body: 1_000 },
  sms: { subject: 0, body: 480 },
} as const satisfies Record<TemplateChannel, { subject: number; body: number }>;

export const SAFE_TAGS = [
  'p',
  'br',
  'strong',
  'b',
  'em',
  'i',
  'u',
  'a',
  'ul',
  'ol',
  'li',
  'h1',
  'h2',
  'h3',
  'blockquote',
  'hr',
] as const;
const SAFE_TAG_SET = new Set<string>(SAFE_TAGS);

export interface TemplateIssue {
  path: 'subject' | 'body' | 'is_active' | 'channel';
  code: string;
  message: string;
}

/* SMS length ------------------------------------------------------------------------ */

const GSM_BASIC = new Set(
  '@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&\'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà',
);
const GSM_EXTENDED = new Set('^{}\\[~]|€');

/** Encoding, length (in that encoding's units) and number of parts of an SMS text. */
export function smsInfo(text: string): {
  encoding: 'GSM-7' | 'UCS-2';
  characters: number;
  parts: number;
} {
  let gsmUnits = 0;
  let gsm = true;
  for (const ch of text) {
    if (GSM_BASIC.has(ch)) gsmUnits += 1;
    else if (GSM_EXTENDED.has(ch)) gsmUnits += 2;
    else {
      gsm = false;
      break;
    }
  }
  if (gsm) {
    const { single, perPart } = SMS_LIMITS.gsm7;
    return {
      encoding: 'GSM-7',
      characters: gsmUnits,
      parts: gsmUnits <= single ? 1 : Math.ceil(gsmUnits / perPart),
    };
  }
  // UCS-2 counts UTF-16 code units (an emoji is 2).
  const units = text.length;
  const { single, perPart } = SMS_LIMITS.ucs2;
  return {
    encoding: 'UCS-2',
    characters: units,
    parts: units <= single ? 1 : Math.ceil(units / perPart),
  };
}

/* HTML -------------------------------------------------------------------------------- */

const TAG = /<\/?([a-zA-Z][a-zA-Z0-9]*)\b([^<>]*)>/g;
const SAFE_HREF = /^(https?:\/\/|mailto:)[^\s"'<>]*$|^\{\{\s*[a-z][a-z0-9_]*\s*\}\}$/;

/** Problems with an email body's HTML (allowed tags and attributes only). */
function htmlIssues(body: string): string[] {
  const problems: string[] = [];
  if (/<!--|<!\[CDATA\[|<\?|<!doctype/i.test(body))
    problems.push('Comments and declarations are not allowed');
  // Anything that looks like a tag but is not a well-formed one (e.g. "<script" without ">").
  const leftover = body.replace(TAG, '');
  if (/<[a-zA-Z/!?]/.test(leftover)) problems.push('A tag is not closed properly');
  for (const match of body.matchAll(TAG)) {
    const tag = (match[1] ?? '').toLowerCase();
    const attributes = (match[2] ?? '').trim().replace(/\/$/, '').trim();
    if (!SAFE_TAG_SET.has(tag)) {
      problems.push(`<${tag}> is not allowed`);
      continue;
    }
    if (match[0].startsWith('</') || !attributes) continue;
    if (tag !== 'a') {
      problems.push(`<${tag}> takes no attributes`);
      continue;
    }
    const href = /^href\s*=\s*"([^"]*)"$/i.exec(attributes);
    if (!href) {
      problems.push('A link may only have href="..." (in double quotes)');
    } else if (!SAFE_HREF.test((href[1] ?? '').trim())) {
      problems.push('A link must start with https://, http:// or mailto:, or be one placeholder');
    }
  }
  return [...new Set(problems)];
}

/* Placeholders ------------------------------------------------------------------------ */

const VALID_PLACEHOLDER = /\{\{\s*[a-z][a-z0-9_]*\s*\}\}/g;

function placeholderIssues(text: string): string[] {
  const problems: string[] = [];
  for (const raw of templateVariables(text)) {
    if (!/^[a-z][a-z0-9_]*$/.test(raw)) problems.push(`"{{${raw}}}" is not a placeholder`);
  }
  const rest = text.replace(VALID_PLACEHOLDER, '');
  if (rest.includes('{{') || rest.includes('}}')) {
    problems.push('Unmatched "{{" or "}}": write placeholders as {{name}}');
  }
  return problems;
}

/* Validation -------------------------------------------------------------------------- */

export interface TemplateText {
  event: EventKey;
  channel: TemplateChannel;
  subject: string | null;
  body: string;
}

/** Every problem with the text; empty when it may be saved. */
export function templateIssues(t: TemplateText): TemplateIssue[] {
  const issues: TemplateIssue[] = [];
  const limits = TEMPLATE_LIMITS[t.channel];
  const add = (path: TemplateIssue['path'], code: string, message: string) =>
    issues.push({ path, code, message });

  // Subject: email subject line or in-app title; SMS has none.
  if (t.channel === 'sms') {
    if (t.subject !== null && t.subject !== '')
      add('subject', 'not_allowed', 'SMS messages have no subject');
  } else if (!t.subject?.trim()) {
    add('subject', 'required', t.channel === 'email' ? 'Enter a subject' : 'Enter a title');
  } else {
    if (t.subject.length > limits.subject) {
      add('subject', 'too_long', `At most ${limits.subject} characters`);
    }
    if (/[\r\n]/.test(t.subject)) add('subject', 'invalid', 'The subject must be one line');
    if (/<[a-zA-Z/!?]/.test(t.subject))
      add('subject', 'html_not_allowed', 'No HTML in the subject');
  }

  if (!t.body.trim()) add('body', 'required', 'Enter the message text');
  if (t.body.length > limits.body) add('body', 'too_long', `At most ${limits.body} characters`);

  for (const [path, text] of [
    ['subject', t.subject ?? ''],
    ['body', t.body],
  ] as const) {
    for (const problem of placeholderIssues(text)) add(path, 'invalid_placeholder', problem);
  }

  if (t.channel === 'email') {
    for (const problem of htmlIssues(t.body)) add('body', 'unsafe_html', problem);
  } else if (/<[a-zA-Z/!?]/.test(t.body)) {
    add('body', 'html_not_allowed', 'SMS and in-app messages are plain text: no HTML');
  }

  const allowed = new Set(allowedVariables(t.event));
  const used = new Set(
    templateVariables(`${t.subject ?? ''} ${t.body}`).filter((v) => /^[a-z][a-z0-9_]*$/.test(v)),
  );
  for (const name of used) {
    if (!allowed.has(name)) {
      add('body', 'unknown_variable', `{{${name}}} is not available for ${t.event}`);
    }
  }
  for (const name of requiredVariables(t.event, t.channel)) {
    if (!used.has(name)) add('body', 'missing_variable', `{{${name}}} is required`);
  }

  if (t.channel === 'sms' && issues.length === 0) {
    const info = smsInfo(renderSample(t).body);
    if (info.parts > SMS_LIMITS.maxParts) {
      add(
        'body',
        'sms_too_long',
        `With sample values this SMS needs ${info.parts} parts; at most ${SMS_LIMITS.maxParts}`,
      );
    }
  }
  return issues;
}

/** Account messages whose English email and SMS must stay active (sign-up, reset, invite). */
export function mustStayActive(event: EventKey, channel: TemplateChannel, language: string) {
  const definition: EventDefinition = NOTIFICATION_EVENTS[event];
  return definition.account === true && language === 'en' && channel !== 'in_app';
}

/** Renders with sample values only (never customer data). Call after templateIssues. */
export function renderSample(
  t: TemplateText,
  samples: Record<string, string> = sampleValuesFor(t.event),
): { subject: string | null; body: string; text: string | null } {
  try {
    const body = renderTemplate(t.body, samples, { html: t.channel === 'email' });
    return {
      subject: t.subject === null ? null : renderTemplate(t.subject, samples),
      body,
      text: t.channel === 'email' ? htmlToText(body) : null,
    };
  } catch (err) {
    if (err instanceof TemplateError) return { subject: t.subject, body: t.body, text: null };
    throw err;
  }
}
