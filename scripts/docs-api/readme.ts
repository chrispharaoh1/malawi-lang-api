/*
 * docs/api-reference/README.md: how to use the reference and the conventions shared by every
 * endpoint. Prose is written here; tables (error codes, rate limits, statuses, idempotency,
 * re-authentication, file endpoints) are built from the code so they stay current.
 */
import { RATE_LIMITS, LOGIN_LOCKOUT } from '../../src/config/rate-limits.js';
import {
  PROJECT_STATUSES,
  SERVICE_REQUEST_STATUSES,
  TASK_STATUSES,
  TASK_TRANSITIONS,
  TRANSITIONS,
} from '../../src/services/status-machine.js';
import { CHAPTERS } from './chapters.js';
import { scanErrorCodes, uiAction } from './errors.js';
import type { Endpoint } from './model.js';
import { counts, GENERATED, table } from './render.js';

const code = (s: string) => `\`${s}\``;
const link = (e: Endpoint) => `[${e.method} ${e.path}](${e.chapter}#${e.id})`;
const json = (v: unknown) => `\`\`\`json\n${JSON.stringify(v, null, 2)}\n\`\`\``;

function exampleOf(endpoints: Endpoint[], key: string): unknown {
  const e = endpoints.find((x) => `${x.method} ${x.path}` === key);
  return e?.response?.example ?? null;
}

function requestOf(endpoints: Endpoint[], key: string): unknown {
  const e = endpoints.find((x) => `${x.method} ${x.path}` === key);
  return e?.response?.request_example?.body ?? null;
}

const transitions = (list: readonly { from: string; to: string; actors: readonly string[] }[]) =>
  table(
    ['From', 'To', 'Who'],
    list.map((t) => [code(t.from), code(t.to), t.actors.join(', ')]),
  );

/** Statuses without a transition table in status-machine.ts, documented from the services. */
const OTHER_STATUSES: { name: string; values: string; rows: string[][] }[] = [
  {
    name: 'Quote',
    values: 'draft, sent, accepted, declined, expired, superseded',
    rows: [
      ['draft', 'sent', 'staff', 'POST /admin/quotes/{quoteId}/send'],
      ['draft', '(deleted)', 'staff', 'DELETE /admin/quotes/{quoteId}'],
      [
        'sent',
        'accepted',
        'client',
        'POST /quotes/{quoteId}/accept (creates and issues the invoice)',
      ],
      ['sent', 'declined', 'client', 'POST /quotes/{quoteId}/decline'],
      [
        'sent',
        'expired',
        'system',
        'when valid_until has passed (checked when the quote is read or answered); is_expired is true from then',
      ],
      [
        'sent, declined, expired',
        'superseded',
        'staff',
        'POST /admin/quotes/{quoteId}/revise (a new draft replaces it)',
      ],
    ],
  },
  {
    name: 'Invoice',
    values: 'draft, issued, partially_paid, paid, overdue, void',
    rows: [
      [
        '(new)',
        'issued',
        'system',
        'quote accepted: the invoice is created already issued, with a frozen PDF',
      ],
      ['(new)', 'draft', 'staff', 'POST /admin/invoices'],
      ['draft', 'issued', 'staff', 'POST /admin/invoices/{invoiceId}/send'],
      [
        'issued, partially_paid, overdue',
        'partially_paid or paid',
        'system or staff',
        'a payment is confirmed (provider webhook, POST /admin/payments/{paymentId}/confirm, accepted proof, POST /admin/invoices/{invoiceId}/record-payment)',
      ],
      ['issued, partially_paid', 'overdue', 'system', 'daily job when due_at has passed'],
      [
        'draft, issued, overdue (no money received)',
        'void',
        'staff',
        'POST /admin/invoices/{invoiceId}/void (open payments are failed)',
      ],
    ],
  },
  {
    name: 'Payment',
    values: 'initiated, pending, confirmed, failed, rejected, refunded',
    rows: [
      [
        '(new)',
        'initiated or pending',
        'client',
        'POST /invoices/{invoiceId}/payments (bank transfers wait as pending for staff)',
      ],
      [
        'initiated, pending',
        'confirmed',
        'system or staff',
        'provider webhook, or staff confirm a bank transfer / accept its proof',
      ],
      [
        'initiated, pending',
        'failed',
        'system',
        'provider reports failure, or the invoice is voided',
      ],
      [
        'initiated, pending',
        'rejected',
        'staff',
        'POST /admin/payments/{paymentId}/reject, or a rejected proof',
      ],
      ['confirmed', 'refunded', 'staff', 'refunds (Phase 2)'],
    ],
  },
  {
    name: 'Payment proof',
    values: 'pending, accepted, rejected',
    rows: [
      ['(new)', 'pending', 'client', 'POST /payments/{paymentId}/proof'],
      [
        'pending',
        'accepted',
        'staff',
        'POST /admin/payment-proofs/{proofId}/accept (confirms the payment)',
      ],
      ['pending', 'rejected', 'staff', 'POST /admin/payment-proofs/{proofId}/reject'],
    ],
  },
  {
    name: 'Deliverable',
    values:
      'draft, pending_review, approved, delivered, superseded (pending_review is in the schema but not used by the Phase 1 code)',
    rows: [
      ['(new)', 'draft', 'staff', 'POST /admin/requests/{requestId}/deliverables'],
      [
        'draft, approved',
        'delivered',
        'staff',
        'POST /admin/deliverables/{deliverableId}/publish (the request becomes delivered)',
      ],
      [
        'delivered',
        'approved',
        'client',
        'POST /deliverables/{deliverableId}/approve (the request becomes completed)',
      ],
      [
        'any but superseded',
        'superseded',
        'system',
        'a newer version of the same deliverable is made',
      ],
    ],
  },
  {
    name: 'Support ticket',
    values: 'open, in_progress, waiting, resolved, closed',
    rows: [
      ['(new)', 'open', 'client', 'POST /support/tickets'],
      [
        'open',
        'in_progress',
        'staff',
        'first staff reply (POST /admin/support/tickets/{ticketId}/reply)',
      ],
      [
        'any but closed',
        'open, in_progress, waiting, closed',
        'staff',
        'PATCH /admin/support/tickets/{ticketId}',
      ],
      [
        'any but closed, resolved',
        'resolved',
        'staff',
        'POST /admin/support/tickets/{ticketId}/resolve',
      ],
      ['resolved, waiting', 'open', 'client', 'a client reply or message reopens it'],
      [
        'any but closed',
        'closed',
        'client',
        'POST /support/tickets/{ticketId}/close (closed is final)',
      ],
    ],
  },
];

export function renderReadme(endpoints: Endpoint[]): string {
  const c = counts(endpoints);
  const impl = endpoints.filter((e) => e.status === 'implemented');
  const errors = scanErrorCodes();
  const out: string[] = [];
  const p = (...lines: string[]) => out.push(...lines, '');

  p(GENERATED);
  p('# Malawi Language and Media Services API: frontend reference');
  p(
    'This folder is the reference for building the website, client portal, admin portal and linguist workspace against the API. It is generated from the real code (routes, Zod schemas, middleware), the endpoint list in `docs/API_Endpoints.md`, and responses recorded while the test suite runs. Run `npm run docs:api` to regenerate it; `npm run docs:api -- --check` fails when it is out of date, and `npm run docs:api -- --record` re-records the examples from the tests.',
  );
  p('## How to use this reference');
  p(
    `- [INDEX.md](INDEX.md): every endpoint (${c.total}: ${c.implemented} implemented, ${c.planned} planned) with its access, phase, status and a link to its chapter.`,
    '- One chapter per area, each endpoint in the same block: purpose, who can call it, phase and status, request (headers, path and query parameters, body with an example), response (fields with types and nullability, a recorded example), errors, side effects and UI notes:',
    ...CHAPTERS.map((ch) => `  - [${ch.file}](${ch.file}): ${ch.title}`),
    '- [api-reference.json](api-reference.json): the same data, one object per endpoint, for tools (JSON Schemas of the params, query, body and inferred response).',
    '- [types/](types/index.ts): TypeScript types, one file per chapter. Request bodies and queries come from the Zod schemas (exact). Response types are inferred from the recorded responses and marked `@remarks Inferred`: a field that was never seen in the tests is missing, and a field documented as only `null` was never seen with a value.',
    '- [samples.json](samples.json): the recorded data the examples come from (masked: ids are fake, names, emails and phone numbers are placeholders, tokens shortened).',
  );
  p(
    '"Implemented (example observed in tests)" means a real response was recorded. "Implemented (documented from code)" means the route exists but no successful call was recorded: the request side is exact, the response is not shown. "Planned" endpoints are listed with the wording of the spec only; they return 404 today.',
  );
  p(
    'Screens are described in generic terms (for example "client project detail"); map them to the wireframes. A drift check runs with every test: when a response gains a field or changes type, the test fails and asks for `npm run docs:api -- --record`.',
  );

  p('## Base URL and versioning');
  p(
    '- Every endpoint is under `/api/v1` (for example `https://api.example.com/api/v1/projects`). Paths in this reference are relative to it.',
    '- A breaking change will get a new version prefix; fields may be added to responses within v1, so ignore unknown fields.',
    '- `GET /health`, `GET /health/ready` and `GET /version` also answer at the root for load balancers.',
    '- Every response carries `X-Request-Id`; send your own `X-Request-Id` to correlate logs. Error bodies repeat it as `request_id`.',
  );

  p('## Authentication');
  p(
    '1. Sign in with `POST /auth/login` (email or phone and password) or `POST /auth/google`. The response holds `access_token` (a JWT, valid 15 minutes; `expires_in` is in seconds), `refresh_token` (valid 30 days) and `refresh_token_expires_at`, plus the user.',
    '2. Send the access token on every call: `Authorization: Bearer <access_token>`.',
    '3. When a call returns **401 `TOKEN_EXPIRED`**, call `POST /auth/refresh` with `{ "refresh_token": "..." }`. It returns a new access token **and a new refresh token**: the old refresh token stops working (rotation). Store the new one, then retry the original call once. Make only one refresh at a time and queue other calls behind it: a second refresh with the old token fails with 401 `INVALID_REFRESH_TOKEN`.',
    '4. **401 `SESSION_ENDED`** or **401 `INVALID_REFRESH_TOKEN`** on refresh: the session is over (signed out, signed out everywhere, password changed, account suspended). Clear tokens and show sign-in.',
    '5. `POST /auth/logout` ends this session; `POST /auth/logout-all` ends every session of the user.',
    '',
    `Sign-in is locked for ${LOGIN_LOCKOUT.lockMinutes} minutes after ${LOGIN_LOCKOUT.maxFailures} failed attempts on one account. Never store the access token in localStorage; keep it in memory, and the refresh token in an httpOnly cookie set by your web server or in secure storage on mobile.`,
  );
  const login = exampleOf(endpoints, 'POST /auth/login');
  if (login) p('Example `POST /auth/login` response (recorded):', json(login));

  p('## Users, roles and permissions');
  p(
    '- Every account has a **user type**: `client` (customers, individual or members of an organisation), `staff` (the company team) or `linguist` (transcribers, translators, subtitlers, voice artists).',
    '- Staff get **roles** (system roles: Super Admin, Admin, Moderator, Officer; custom roles can be created). A role grants **permissions** named `module:action` (for example `requests:view`, `finance:confirm_payment`), each with a **scope**: `all`, `team` or `own`. Admin endpoints check one permission (the Access column) and apply the scope inside the database query, so lists only contain records the user may see.',
    '- `GET /me` returns the user type, roles and permissions: use it to pick the portal and hide actions the user cannot do. The API still checks every call: 403 `PERMISSION_DENIED` (missing permission), `CLIENT_ONLY`, `LINGUIST_ONLY` or `FORBIDDEN` (wrong account type).',
    "- Clients see only their own records, or their organisation's records when they belong to one. Linguists see only tasks assigned to them. A record outside the scope answers 404 `NOT_FOUND`, not 403, so ids cannot be probed.",
    "- Some client actions on organisation projects are for the project's creator only (403 `PROJECT_OWNER_ONLY`). Submitting a project needs a verified email (403 `EMAIL_NOT_VERIFIED`).",
  );
  p('### Re-authentication (`current_password`)');
  p(
    'Sensitive actions ask the signed-in user to confirm their password (`PUT /me/password` too: a wrong `current_password` there is also 403 `REAUTH_REQUIRED`, no longer 400 `INVALID_CURRENT_PASSWORD`): add `current_password` to the JSON body. Missing or wrong gives **403 `REAUTH_REQUIRED`** with `details.field = "current_password"`: show a password prompt and send the request again. The password is checked and removed before the action runs; it is never stored or logged. On these endpoints (some only when the change is sensitive, e.g. a payment over the approval threshold or granting sensitive permissions):',
    '',
    ...endpoints
      .filter((e) => e.reauth)
      .map((e) => `- ${link(e)}${e.reauth === 'when sensitive' ? ' (when sensitive)' : ''}`),
  );
  p('### Idempotency-Key');
  p(
    'Money endpoints need an `Idempotency-Key` header (8 to 64 characters; use a new UUID per payment attempt). If the network fails, send the same request with the same key: you get the first result and no second payment. The same key with a different body gives **422 `IDEMPOTENCY_KEY_REUSED`**; no key gives **400 `IDEMPOTENCY_KEY_REQUIRED`**. Endpoints:',
    '',
    ...endpoints.filter((e) => e.idempotency_key_required).map((e) => `- ${link(e)}`),
  );
  p(
    'Other actions that must not happen twice honour an **optional** `Idempotency-Key` (same rules: 8 to 64 characters, a new value per action, the same value when retrying after a lost answer). With a key, a retry gets the first answer again (header `Idempotent-Replayed: true`) instead of doing the action twice or failing because it was already done; without one, the endpoint works as usual. An invalid key gives **400 `IDEMPOTENCY_KEY_INVALID`**, the same key with a different body **422 `IDEMPOTENCY_KEY_REUSED`**, and a retry while the first request is still running **409 `IDEMPOTENCY_REQUEST_IN_PROGRESS`**. In api-reference.json these endpoints have `idempotency_key: true` and `idempotency_key_required: false`. Endpoints:',
    '',
    ...endpoints
      .filter((e) => e.idempotency_key && !e.idempotency_key_required)
      .map((e) => `- ${link(e)}`),
  );

  p('## Requests and responses');
  p(
    '- **JSON names** are snake_case in both directions. Request bodies are strict: an unknown field gives 400 `VALIDATION_ERROR`. Query strings are validated too.',
    "- **Dates and times** are ISO 8601 strings in UTC (`2026-12-05T07:30:00.000Z`). Date-only fields (due dates, filters `from`/`to`) are `YYYY-MM-DD` in the business time zone, Africa/Blantyre (UTC+2). Show times in the user's local time.",
    '- **Money** is a decimal string with 2 places (`"25000.00"`), never a number, with a `currency` of `MWK` or `USD`. Do arithmetic with a decimal library or not at all; display the server totals.',
    '- **Ids** are UUIDs. Human references (`PRJ-0567`, `INV-0125`, `QUO-…`, `TKT-…`) are for display and search, not for URLs.',
    '- **Enums** are lowercase snake_case strings. Treat an unknown value as "other" rather than failing: values can be added.',
    '- **null versus missing**: in responses, a documented field is always present and `null` when it has no value (the field tables say which can be null; "sometimes" means the field only appears in some variants of the response). In PATCH bodies, a missing field is left unchanged and `null` clears it (where the field allows null).',
    '- **Language**: send `Accept-Language: en` or `ny` (Chichewa). Messages (errors, notifications) and public website content come back in that language, falling back to English; the response has `Content-Language`. Users also have a saved `language` used for emails and SMS.',
    '- **Localised fields**: content that staff edit in both languages (CMS pages, services, FAQs…) is stored as `{ "en": "…", "ny": "…" }`. Admin endpoints read and write that object; public endpoints return the single string for the requested language.',
    '- **Request size**: JSON bodies are limited to 16 kB on `/auth`, 64 kB on `/public` and 1 MB elsewhere (413 `PAYLOAD_TOO_LARGE`), and nesting to 20 levels (400 `JSON_TOO_DEEP`). Files never go in JSON: see Files.',
  );

  p('<a id="lists"></a>', '## Lists: pagination, sorting, search and filters');
  p(
    'List endpoints take `page` (from 1, default 1), `page_size` (1 to 100, default 20), `q` (free-text search, up to 200 characters, on the fields named in the endpoint) and `sort`, plus their own filters (status, dates `from`/`to`, ids). `sort` is a comma-separated list of allowed fields, `-` in front for descending: `sort=-created_at,reference`. A field that is not allowed gives 400 `VALIDATION_ERROR` naming the allowed ones; each endpoint lists them in its query table.',
    '',
    'Every list returns:',
  );
  p(
    json({
      count: 42,
      next: 'https://api.example.com/api/v1/projects?page=3&page_size=20',
      previous: 'https://api.example.com/api/v1/projects?page=1&page_size=20',
      results: ['…'],
    }),
  );
  p(
    `**Lookup lists, unpaginated.** A few short lists return every item at once as \`{ "results": [...] }\`, with no page, page_size, count, next or previous (\`paginated: false\` in api-reference.json): ${endpoints
      .filter((e) => e.paginated === false)
      .map((e) => link(e))
      .join(', ')}.`,
    '',
    'Messages use a cursor instead: `GET /conversations/{conversationId}/messages?limit=30` returns `{ "next_cursor": "…" | null, "results": [...] }` with the newest page first (oldest to newest inside the page). Pass `before=<next_cursor>` to load older messages; `null` means there are no more.',
  );

  p('<a id="errors"></a>', '## Errors');
  p('Every error has the same shape and an HTTP status that matches it:');
  p(
    json({
      error: {
        code: 'VALIDATION_ERROR',
        message: 'The request is not valid',
        details: {
          issues: [
            {
              path: 'items.0.quantity',
              code: 'too_small',
              message: 'Too small: expected number to be >0',
            },
          ],
        },
        request_id: '6f1c2a9e-1d2b-4c1e-9a43-0b7d0c6f2e11',
      },
    }),
  );
  p(
    '- `code` is stable: branch on it, never on `message`.',
    '- `message` is safe to show to the user and follows Accept-Language when translated.',
    '- `details` carries extra facts or is `null`. For **400 `VALIDATION_ERROR`** it is `{ "issues": [{ "path", "code", "message" }] }`, where `path` is the dotted field path in the body, query or params (`items.0.quantity`): show each message next to its field.',
    '- `request_id` identifies the request in the server logs: show it on unexpected errors.',
    '- **413** comes as `PAYLOAD_TOO_LARGE` (JSON body) or `FILE_TOO_LARGE` (file; `details` gives the limit). **429** comes as `RATE_LIMITED` with the headers below.',
  );
  p(`### All error codes (${errors.length}), by HTTP status`);
  p(
    'Found in the code. "Where" is the module or middleware that raises it; each endpoint lists the codes it was seen returning in the tests plus those its middleware can return.',
  );
  p(
    table(
      ['Status', 'Code', 'Meaning (a typical message)', 'Where', 'What the UI should do'],
      errors.map((e) => [
        e.status,
        code(e.code),
        e.message.replace(/\$\{[^}]*\}/g, '…') || '-',
        e.where.length > 4
          ? `${e.where.slice(0, 4).join(', ')} and ${e.where.length - 4} more`
          : e.where.join(', '),
        uiAction(e.status, e.code),
      ]),
    ),
  );

  p('## Rate limits');
  p(
    'Limited endpoints answer **429 `RATE_LIMITED`** when the limit is reached. Responses from limited endpoints carry the IETF draft-8 headers `RateLimit-Policy` and `RateLimit` (`limit`, `remaining` and `reset` in seconds), and a 429 also carries `Retry-After` (seconds). Disable the button and show when the user can try again. Counts are per IP address, per signed-in user or per account (the email in the body), as below. There is no global limit on other endpoints.',
  );
  const using = (name: string) => impl.filter((e) => e.rate_limits.some((r) => r.name === name));
  p(
    table(
      ['Limit', 'Requests', 'Window', 'Counted per', 'Endpoints'],
      Object.entries(RATE_LIMITS).map(([name, l]) => {
        const list = using(name);
        return [
          code(name),
          l.limit,
          l.windowMs >= 3_600_000 ? `${l.windowMs / 3_600_000} h` : `${l.windowMs / 60_000} min`,
          list[0]?.rate_limits.find((r) => r.name === name)?.per ?? '-',
          list.length > 6
            ? `${list.length} endpoints (${list
                .slice(0, 3)
                .map((e) => `${e.method} ${e.path}`)
                .join(', ')}, …)`
            : list.map((e) => `${e.method} ${e.path}`).join(', ') || '-',
        ];
      }),
    ),
  );

  p('## Files');
  p(
    'Files never pass through JSON bodies, and large files never pass through the API. There are two ways in and one way out.',
  );
  p('### Large files: signed multipart upload (resumable)');
  p(
    '1. `POST /uploads` with the file facts. The answer has the `upload_id` (the file id), the `part_size` in bytes, the number of parts and signed URLs for the first parts.',
  );
  const start = requestOf(endpoints, 'POST /uploads');
  if (start) p('Request (recorded):', json(start));
  const started = exampleOf(endpoints, 'POST /uploads');
  if (started) p('Response (recorded):', json(started));
  p(
    '2. Cut the file into parts of `part_size` bytes (the last one smaller) and `PUT` each part\'s bytes straight to its signed URL (no Authorization header). Keep the `ETag` response header of each part. Need more URLs (or fresh ones after they expire)? `POST /uploads/{uploadId}/parts` with `{ "part_numbers": [4, 5, 6] }` (at most 100 per call).',
    '3. `POST /uploads/{uploadId}/complete` with every part number and its ETag:',
  );
  const complete = requestOf(endpoints, 'POST /uploads/{uploadId}/complete');
  p(json(complete ?? { parts: [{ part_number: 1, etag: '"9b2cf535f27731c974343645a3985328"' }] }));
  p(
    '4. The file then has `upload_status: "complete"` and is virus-scanned (`scan_status`). Files still uploading or not clean cannot be used: submitting a project with them gives 422 `FILES_NOT_READY`.',
    '',
    'To resume after a reload, `GET /uploads/{uploadId}` shows the parts already received; upload the rest. `DELETE /uploads/{uploadId}` cancels. An upload left too long gives 409 `UPLOAD_EXPIRED`: start again. Uploads are limited to 120 calls a minute per user.',
  );
  p('### Small files: multipart/form-data');
  p(
    'Avatars, CMS media, voice samples and public form attachments are sent as `multipart/form-data` with the file in the field named `file` (other fields as text fields). Over the limit gives 413 `FILE_TOO_LARGE`; a wrong type 415 `UNSUPPORTED_FILE_TYPE` or `FILE_CONTENT_MISMATCH` (the content is checked, not only the extension).',
    '',
    table(
      ['Endpoint', 'Field', 'Limit'],
      endpoints
        .filter((e) => e.upload_field)
        .map((e) => [
          link(e),
          code(e.upload_field!),
          {
            '/me/avatar': '2 MB (png, jpg or webp)',
            '/admin/cms/media': '10 MB (png, jpg, webp or pdf)',
            '/admin/voice-artists/{id}/samples': '20 MB (audio)',
            '/public/uploads': 'PUBLIC_UPLOAD_MAX_MB (default 10 MB)',
          }[e.path] ?? '-',
        ]),
    ),
  );
  p('### Downloads: short-lived signed URLs');
  p(
    'Download endpoints (`GET /files/{fileId}/download`, `GET /files/{fileId}/stream`, `GET /deliverables/{deliverableId}/download`, work files…) return JSON with a signed `url` and when it expires. The URL works without the Authorization header for a short time (`SIGNED_URL_TTL_SECONDS`, default 300 seconds): open it straight away, never store it, and ask again for a new one. Every download is written to the audit log. Infected files give 409 `FILE_INFECTED`; files not finished 409 `FILE_NOT_READY`.',
  );
  const nonJson = impl.filter((e) =>
    e.response?.content_types.some((t) => t !== 'application/json'),
  );
  p('### Endpoints that return a file directly');
  p(
    'A few endpoints answer with the document itself (with `Content-Disposition: attachment`) instead of JSON. Errors are still JSON.',
    '',
    table(
      ['Endpoint', 'Content-Type'],
      nonJson.map((e) => [
        link(e),
        e.response!.content_types.filter((t) => t !== 'application/json').join(', '),
      ]),
    ),
  );

  p('## Saving editor work: `base_version` and 409 `VERSION_CONFLICT`');
  p(
    'The transcript and subtitle editors use optimistic locking on the bulk save (auto-save): `PUT /work/transcripts/{transcriptId}/segments` and `PUT /work/subtitle-tracks/{trackId}/cues` replace the whole list and must send `base_version`, the `base_version` (the `updated_at`) you last received from the editor GET or the previous save. If someone saved in between, the API answers **409 `VERSION_CONFLICT`** with the current server state in `details.current` and changes nothing: show the differences and let the user save again on top of the current version. Single-item changes (POST, PATCH, DELETE of one segment, speaker or cue) do not take `base_version`; each returns the new `base_version` to use for the next bulk save.',
  );

  p('## Statuses');
  p(
    'Status changes are recorded in status history and the audit log, and most notify the client or staff. "Who" is the actor allowed to make the move: `client`, `staff`, `linguist` or `system` (automatic: jobs, payments, other modules).',
  );
  p(`### Project (${PROJECT_STATUSES.length} values)`, PROJECT_STATUSES.map(code).join(', '));
  p(transitions(TRANSITIONS.project));
  p(
    `### Service request (${SERVICE_REQUEST_STATUSES.length} values)`,
    SERVICE_REQUEST_STATUSES.map(code).join(', '),
  );
  p(
    'On hold: staff can put any status from submitted to quality_review on hold and resume it to the same status.',
    '',
    transitions(TRANSITIONS.service_request),
  );
  p(`### Task (${TASK_STATUSES.length} values)`, TASK_STATUSES.map(code).join(', '));
  p(
    table(
      ['From', 'To', 'Who', 'Note'],
      TASK_TRANSITIONS.map((t) => [
        code(t.from),
        code(t.to),
        t.actors.join(', '),
        t.staffTypesOnly ? 'staff-only steps (intake check, QA review, deliver)' : '',
      ]),
    ),
  );
  for (const s of OTHER_STATUSES) {
    p(`### ${s.name}`, `Values: ${s.values}.`);
    p(
      table(
        ['From', 'To', 'Who', 'How'],
        s.rows.map((r) => [r[0], code(r[1]), r[2], r[3]]),
      ),
    );
  }
  return `${out
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trimEnd()}\n`;
}
