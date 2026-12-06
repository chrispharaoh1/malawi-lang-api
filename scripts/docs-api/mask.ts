/*
 * Masks recorded requests and responses before they are written to
 * docs/api-reference/samples.json: no tokens, secrets, real-looking emails or phone numbers;
 * ids replaced with stable fake uuids; test names replaced with realistic placeholders;
 * long lists and strings shortened.
 */
import { createHash } from 'node:crypto';

const NAMES = [
  'Chikondi Banda',
  'Thokozani Phiri',
  'Tiwonge Mwale',
  'Mphatso Chirwa',
  'Kondwani Nyirenda',
  'Chisomo Kumwenda',
  'Limbani Gondwe',
  'Takondwa Mbewe',
];
const ORGS = ['[DEMO] Lilongwe Media Ltd', '[DEMO] Zomba Schools Trust', '[DEMO] Blantyre Radio'];
const EMAILS = [
  'client.demo@example.com',
  'orgclient.demo@example.com',
  'officer.demo@example.com',
  'admin.demo@example.com',
  'transcriber.demo@example.com',
  'translator.demo@example.com',
];
const SECRET_KEYS =
  /^(password|current_password|new_password|password_hash|token|token_hash|refresh_token|access_token|secret|api_key|key_hash|signature|refresh_token_hash|otp|code_hash)$/;
const NAME_KEYS =
  /(^|_)(full_name|contact_name|assignee_name|author_name|display_name|client_name|reviewer_name|sender_name|name)$/;

export const MAX_ARRAY = 2;
const MAX_STRING = 240;

const pick = <T>(list: readonly T[], seed: string): T =>
  list[parseInt(createHash('sha1').update(seed).digest('hex').slice(0, 8), 16) % list.length];

/** Per example: the same real id always gets the same fake id. */
export class Masker {
  private ids = new Map<string, string>();

  private fakeId(real: string): string {
    let fake = this.ids.get(real);
    if (!fake) {
      const n = (this.ids.size + 1).toString(16).padStart(12, '0');
      fake = `00000000-0000-4000-8000-${n}`;
      this.ids.set(real, fake);
    }
    return fake;
  }

  private text(key: string, s: string): string {
    if (SECRET_KEYS.test(key)) {
      return key.includes('password') ? 'S3cure-example-passw0rd' : 'eyJhbGciOi…(shortened)';
    }
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s)) {
      return this.fakeId(s.toLowerCase());
    }
    if (/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s)) return pick(EMAILS, s);
    if (/phone/.test(key) && /\d{6,}/.test(s)) return '+26599*****67';
    if (/^eyJ[\w-]+\.[\w-]+\.[\w-]+$/.test(s)) return 'eyJhbGciOi…(shortened)';
    let out = s;
    // Signed links: keep the path, hide the signature.
    if (/^https?:\/\//.test(out)) {
      const url = out.replace(
        /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?/,
        'https://api.example.com',
      );
      out = url.replace(/\?.*$/, (q) =>
        /signature|token|X-Amz-/i.test(q) ? '?signature=…(shortened)' : q,
      );
      out = out.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, (m) =>
        this.fakeId(m.toLowerCase()),
      );
    }
    // Codes the tests make unique with a random suffix.
    out = out
      .replace(/\b(?:Test|Demo) service [a-z]_[0-9a-f]{6,}\b/g, 'Audio transcription')
      .replace(/\btest_role_[0-9a-f]{6,}\b/g, 'project_coordinator')
      .replace(/\bt_[0-9a-f]{6,}\b/g, 'transcription')
      .replace(/\bm_[0-9a-f]{6,}\b/g, 'rush_delivery');
    if (key === 'name' && /^Test (client|user|staff|linguist|admin|officer|member)\b/i.test(out)) {
      out = pick(NAMES, out);
    }
    if (NAME_KEYS.test(key) && !/^\[DEMO\]/.test(out)) {
      out =
        key === 'name' && /ltd|organisation|org|company|school/i.test(out)
          ? pick(ORGS, out)
          : key === 'name'
            ? out
            : pick(NAMES, out);
    }
    // Test data: "Test project 1a2b3c4d" -> "Demo project".
    out = out
      .replace(/\b[0-9a-f]{8,}\b/g, (m) => (/[a-f]/.test(m) && /\d/.test(m) ? '' : m))
      .replace(/\bTest\b/g, 'Demo')
      .replace(/\btest\b/g, 'demo')
      .replace(/\s{2,}/g, ' ')
      .trim();
    if (/^(\d{1,3}\.){3}\d{1,3}$|^::1$|^::ffff:/.test(out)) out = '203.0.113.10';
    if (out.length > MAX_STRING) out = `${out.slice(0, MAX_STRING)}…`;
    return out;
  }

  value(v: unknown, key = ''): unknown {
    if (typeof v === 'string') return this.text(key, v);
    if (Array.isArray(v)) return v.slice(0, MAX_ARRAY).map((x) => this.value(x, key));
    if (v && typeof v === 'object') {
      return Object.fromEntries(
        Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, this.value(x, k)]),
      );
    }
    return v;
  }
}

/** Masks one recorded call (request and response share the id mapping). */
export function maskCall<T>(call: T): T {
  return new Masker().value(call) as T;
}
