/*
 * Every error code the API can return, found by scanning src/ for AppError and its
 * subclasses (common/errors.ts), with where it is raised and what the UI should do.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface ErrorCodeInfo {
  status: number;
  code: string;
  /** First message found in the code (may be one of several). */
  message: string;
  /** Source areas that raise it (module folders or middleware). */
  where: string[];
}

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const SRC = join(ROOT, 'src');

const BASE: Record<string, [number, string]> = {
  ValidationError: [400, 'VALIDATION_ERROR'],
  UnauthorizedError: [401, 'UNAUTHORIZED'],
  ForbiddenError: [403, 'FORBIDDEN'],
  NotFoundError: [404, 'NOT_FOUND'],
  ConflictError: [409, 'CONFLICT'],
  NotImplementedError: [501, 'NOT_IMPLEMENTED'],
  RateLimitError: [429, 'RATE_LIMITED'],
};

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === 'generated' ? [] : files(path);
    return /\.ts$/.test(name) && !/\.test\.ts$/.test(name) ? [path] : [];
  });
}

const area = (file: string) => {
  const rel = relative(SRC, file).replace(/\\/g, '/');
  const m = /^modules\/(admin\/)?([^/]+)/.exec(rel);
  if (m) return `${m[1] ? 'admin/' : ''}${m[2]}`;
  return rel.split('/')[0] === 'middleware' ? 'middleware' : rel.replace(/\.ts$/, '');
};

/** All (status, code) pairs, sorted by status then code. */
export function scanErrorCodes(): ErrorCodeInfo[] {
  const found = new Map<string, ErrorCodeInfo>();
  const add = (status: number, code: string, message: string, where: string) => {
    const key = `${status} ${code}`;
    const entry = found.get(key) ?? { status, code, message, where: [] };
    if (!entry.message && message) entry.message = message;
    if (!entry.where.includes(where)) entry.where.push(where);
    found.set(key, entry);
  };
  const appError =
    /(?:AppError\(|super\()\s*(\d{3}),\s*'([A-Z][A-Z0-9_]+)',\s*(?:'((?:[^'\\]|\\.)*)'|`([^`]*)`|"([^"]*)")?/g;
  const subclass = new RegExp(
    `new (${Object.keys(BASE).join('|')})\\(\\s*(?:'((?:[^'\\\\]|\\\\.)*)'|\`([^\`]*)\`)?`,
    'g',
  );
  for (const file of files(SRC)) {
    const text = readFileSync(file, 'utf8');
    const where = area(file);
    for (const m of text.matchAll(appError)) {
      add(Number(m[1]), m[2], (m[3] ?? m[4] ?? m[5] ?? '').replace(/\\'/g, "'"), where);
    }
    if (file.endsWith(join('common', 'errors.ts'))) continue;
    for (const m of text.matchAll(subclass)) {
      const [status, code] = BASE[m[1]];
      add(status, code, (m[2] ?? m[3] ?? '').replace(/\\'/g, "'"), where);
    }
  }
  add(500, 'INTERNAL_ERROR', 'Something went wrong', 'middleware');
  for (const list of found.values()) list.where.sort();
  return [...found.values()].sort((a, b) => a.status - b.status || a.code.localeCompare(b.code));
}

/** What the UI should do with a code. */
export function uiAction(status: number, code: string): string {
  const specific: Record<string, string> = {
    VALIDATION_ERROR: 'Show details.issues next to the matching fields (path) and keep the form.',
    INVALID_JSON: 'A client bug: log it; show a generic error.',
    JSON_TOO_DEEP: 'A client bug: log it; show a generic error.',
    TOKEN_EXPIRED: 'Call POST /auth/refresh, then retry the request once.',
    UNAUTHORIZED: 'Try a refresh once; if that fails, send the user to sign in.',
    INVALID_TOKEN:
      'The link or token is not valid: show "this link is invalid or has expired" and offer to request a new one.',
    SESSION_ENDED:
      'Clear tokens and send the user to sign in (they signed out elsewhere or were forced out).',
    ACCOUNT_SUSPENDED: 'Sign the user out and show the suspension message.',
    ACCOUNT_LOCKED: 'Show the message: sign-in is locked for a while after repeated failures.',
    INVALID_CREDENTIALS: 'Show "email or password is incorrect" on the form.',
    FORBIDDEN: 'Hide or disable the action; show "you do not have access".',
    REAUTH_REQUIRED:
      'Ask for the current password and repeat the request with current_password in the body.',
    EMAIL_NOT_VERIFIED: 'Prompt the user to verify their email (offer resend).',
    NOT_FOUND: 'Show a not-found state; the record does not exist or is not visible to this user.',
    CONFLICT: 'Reload the record and show the message; the action no longer fits its state.',
    VERSION_CONFLICT:
      'Someone else saved first: reload, show the differences, let the user save again.',
    IDEMPOTENCY_KEY_REQUIRED: 'A client bug: send an Idempotency-Key header.',
    IDEMPOTENCY_KEY_REUSED:
      'The key was used for a different request: make a new key for a new attempt.',
    PAYLOAD_TOO_LARGE: 'Tell the user the content is too large.',
    FILE_TOO_LARGE: 'Tell the user the file is too large (details carry the limit).',
    UNSUPPORTED_MEDIA_TYPE: 'A client bug: send JSON (or multipart for file endpoints).',
    RATE_LIMITED:
      'Wait for the RateLimit / Retry-After header time, then allow retry; show "too many attempts".',
    CAPTCHA_REQUIRED: 'Show the CAPTCHA and send its token.',
    CAPTCHA_FAILED: 'Reset the CAPTCHA and ask the user to try again.',
    INTERNAL_ERROR: 'Show a generic error with the request_id so support can find it.',
    NOT_IMPLEMENTED: 'Hide the feature; it is not available yet.',
    MAINTENANCE_MODE:
      'Show the maintenance page with details.message (request language) and details.ends_at; retry after the Retry-After header (seconds). GET /public/maintenance stays open.',
    INVITATION_EXPIRED: 'Tell the person the invitation expired and to ask the sender for a new one.',
    INVITATION_ALREADY_ACCEPTED: 'Offer Sign in (details.action is sign_in).',
    INVITATION_REVOKED:
      'details.reason replaced: ask for the latest email; account_closed: contact support.',
    EMAIL_ALREADY_REGISTERED: 'An account exists: offer Sign in (details.action is sign_in).',
    TEMPLATE_INVALID: 'Show each details.issues entry next to its field (subject, body, is_active).',
    TEMPLATE_EXISTS: 'Open the existing template (details.id) instead of creating one.',
    NO_DEFAULT: 'Hide Reset for templates without a default (has_default false).',
    PROVIDER_NOT_CONFIGURED:
      'The provider is not set up on this server: hide the option (Google sign-in: use GET /public/config auth_methods) or tell staff what is missing (details).',
  };
  if (specific[code]) return specific[code];
  if (status === 400) return 'Show the message next to the form; the input is not acceptable.';
  if (status === 401) return 'Send the user to sign in.';
  if (status === 403) return 'Hide or disable the action and show the message.';
  if (status === 404) return 'Show a not-found state.';
  if (status === 409)
    return 'Reload the record and show the message; the action does not fit the current state.';
  if (status === 410) return 'Show that the link or item has expired.';
  if (status === 413) return 'Tell the user the content is too large.';
  if (status === 422) return 'Show the message; the request is understood but cannot be applied.';
  if (status === 429) return 'Wait, then allow retry.';
  if (status >= 500)
    return 'Show a temporary error; allow retry later. Quote request_id to support.';
  return 'Show the message.';
}
