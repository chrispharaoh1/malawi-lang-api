# Phase 1 backend status

As of 2026-12-23 (Prompt B11, admin reports with CSV export; Prompt B10, invitation check, enquiry by id, notification template API and maintenance mode; Prompt B8, due dates, officer access to assigned projects, task order and transcript import; Prompt B7, file scanning and non-blocking checks; Prompt B5, quality review backend; before that Prompt B4, task assignment and
workflow fixes, Prompt B1, backend changes requested by the frontend, and Prompt 16, webhooks,
hardening and Phase 1 close-out).

## What exists

**Endpoints.** `docs/API_Endpoints.md` lists 508 endpoints:

| Phase | Endpoints | Registered |
|-------|-----------|------------|
| 1 (MVP) | 309 | 309 (0 missing) |
| 2 (finance and team features) | 172 | not built |
| 3 (AI) | 12 | not built |
| 4 (partner API) | 15 | not built |

`tests/integration/spec-conformance.test.ts` fails when a Phase 1 row is not registered, or
when a route exists that the spec does not list (or lists for a later phase).
`tests/integration/access-sweep.test.ts` calls every `/api/v1` route outside the public
allow-list: no token is 401; a client on `/admin` and `/work` is 403 (or a documented 404); a
linguist on `/admin` is 403; staff without permissions on `/admin` is 403.

**Modules** (`src/modules`): auth, me, projects, service-requests, uploads, files, quotes,
invoices, payments, deliverables, messaging, notifications, support, public (website, forms,
public uploads), work (linguist tasks, transcript and subtitle editors), webhooks, health; admin:
dashboard, users, roles, clients, linguists, projects, requests, tasks, quotes, deliverables,
finance, pricing, support, tags and notes, audit, settings, integrations, CMS, voice artists.

**Background jobs** (pg-boss, started in the API process):

| Job | When | What |
|-----|------|------|
| send-email, send-sms, send-whatsapp | per notification | Deliveries, 5 retries with backoff |
| scan-file | right after each upload, and on rescan | Virus scan (own queue, polled every second, 2 at a time; 3 retries, then failed with a reason). See "Virus scanning" |
| analyse-media | after each upload | Checksum, duration, sample rate (ffprobe); waveform peaks of audio and video (ffmpeg), served by GET /files/{id}/waveform |
| invoice-pdf | when an invoice PDF could not be stored at issue | Renders and stores it; 5 retries with backoff |
| payment-poll | every 30 seconds | Asks providers about pending payments; expires payments past expires_at (asks the provider first, so a late success still confirms) |
| housekeeping | hourly at :07 | Quotes expired; invoices overdue; stale uploads failed; unused public attachments removed; delivered deliverables auto-approved (`deliverables.auto_complete_at`); overdue task alerts (once per deadline, to the assignee and the assigner); sessions and one-time tokens removed 30 days after expiry, revocation or use; idempotency keys removed after 24 hours |
| file-retention | daily 02:30 Malawi time | See "File retention" |

**File retention.** Source media are kept `files.retention_source_days` (default 90) after the
project is completed; deliverables `files.retention_deliverable_days` (default 365) after
approval. The job is a dry run unless `files.retention_delete_enabled` is true; it then deletes
the storage object and sets `files.deleted_at` (the row stays). Files of a project with an open
billing or delivery ticket, an open revision, an unpaid invoice, a pending payment or a refund not
yet processed are never removed. Every run writes one audit entry
(`files.retention_dry_run` or `files.retention_delete`) with counts and file ids.

**Invoice PDFs.** An issued invoice's PDF is rendered once at issue and stored (files row of
kind `asset` with no project, so it never appears in a project's file list; linked by
`invoices.pdf_file_id`; storage prefix `invoices/`). Downloads serve that stored copy. If the
render fails at issue, the `invoice-pdf` job retries; rendering at the first download is only a
last resort. Bill-to and our business name come from the invoice's billing snapshot
(`billing_snapshot.issuer`), not live settings. The stored copy shows the invoice as issued;
payments are shown on receipts.

**Demo data.** `npm run db:seed:demo` (refuses production): accounts per role, projects in each
state; the individual client also has an unpaid invoice, a paid invoice with a receipt and a
few notifications; a placeholder bank account (payments.bank_details). See
`docs/DEMO_ACCOUNTS.md`.

**Prompt B1 (frontend requests).** Public config adds social links, business hours, tax name and
the terms version (enforced at registration); services follow Accept-Language; GET
/public/status-labels; distinct ACCOUNT_SUSPENDED and INVITATION_NOT_ACCEPTED codes; signed-out
verification resend; project rows with services, unread_message_count and allowed_actions;
optional Idempotency-Key on project create, submit, service-request create, quote accept and
decline (table idempotency_keys); submit refuses unscanned files (FILES_PENDING_SCAN, setting
files.allow_unscanned_submit); quote request-changes; invoice project_id filter and
payment-options; payment methods with flow, currency and fields; payment statuses cancelled and
expired with expires_at; a PayPal provider (USD only, off until configured in settings).

**Prompt B4 (task assignment and workflow).**

- *Pay rates.* Assigning answers 200 with `warnings`; NO_PAY_RATE carries `fix` (PATCH
  /admin/tasks/{id}, field pay_rate) and the settings that give a rate. Rates come from the
  skill rate_override, then `pay.task_rates.<service>` (per task type, new), then
  `pay.default_rate.<service>`; such rates are MWK and set the task currency to MWK. PATCH
  takes `currency`. A linguist task without a rate can be assigned, worked and approved
  (approval answers the same warning; `pay.rate_missing` flags it); payouts (Phase 2,
  TODO(phase-2) in finance) must refuse tasks without a rate. Demo seed sets placeholder rates.
- *Staff steps.* GET /admin/linguists?suitable_for_task= on a staff step lists staff with
  tasks:work or tasks:view (candidate_type staff) instead of 400 VALIDATION_ERROR. POST
  /admin/tasks/{id}/status accepts tasks:work for the assignee completing a staff step, and
  `to: "skipped"` (reason required, intake_check and deliver only; recorded as approved,
  audit task.skip); every move answers `unblocked`.
- *Blocked tasks.* Every admin and linguist task has `blocked`, `blocked_by` and
  `unblock_hint`; transcript and subtitle edits answer 409 TASK_BLOCKED while an earlier step
  is unfinished. Setting `tasks.wait_for_staff_steps` (default true, the earlier behaviour)
  lets linguist tasks ignore unfinished staff steps.
- *Waveforms.* analyse-media stores peaks at `waveforms/{file_id}/peaks-v2.json` (BBC
  audiowaveform JSON v2, 8-bit min/max, 100 pairs per second) and records
  `quality_flags.waveform`; GET /files/{id}/waveform answers ready (signed link), pending or
  unavailable. `npm run dev:make-waveforms` makes peaks for files stored before.

**Prompt B5 (quality review).**

- *Staff read of submitted work.* GET /admin/tasks/{id}/work (tasks:view or quality:review,
  each within its scope): transcript segments or subtitle cues (with the transcript as
  source_text when the subtitles are a translation), media file id with stream and waveform
  paths, version, round, submitted_at, previous_submission, automatic checks and the review
  decisions. Readable while submitted, returned or approved (409 WORK_NOT_SUBMITTED otherwise;
  409 NO_REVIEWABLE_WORK for tasks without editor content). Reviewers (quality:review or
  tasks:view) may stream, not download, the source media of a request with a submitted task in
  their scope (file-access rule, action "stream").
- *Snapshots.* Transcripts and tracks are edited in place, so each submit copies the work to
  storage (`reviews/tasks/{taskId}/round-{n}.json`): previous_submission and, once decided,
  the submitted version come from there. A storage error never fails the submit (logged).
- *Decisions.* quality:review without tasks:edit may approve or return a submitted task, nothing
  else. Returning takes line comments (segment or cue, at most 50, 1000 characters each).
  Each decision on submitted work is a quality_reviews row; the table has no round or
  structured comment column, so `comments` holds JSON `{ format: "review.v1", round, reason,
  comments }`. Round n = the n-th row to "submitted" in status_history.
- *Linguist.* /work/tasks items and detail have `review` { round, status, last_decision,
  decision_round, reason, comments, decided_at, decided_by: "Reviewer" }.
- *Notifications.* task_returned, task_approved (assignee) and task_unblocked (assignees of
  tasks that no longer wait), in-app and email, English. task_submitted now goes to staff with
  quality:review or tasks:edit whose scope includes the task, linking to /admin/quality/{id}.
- *Review queue.* GET /admin/tasks items add round, priority and language_pair; filters
  language_source, language_target, priority; sort submitted_at (default for status=submitted).
  Task detail history items add from, to, actor, at.
- *Settings.* quality.checks.max_cps (25), max_chars_per_line (42), max_lines_per_cue (2),
  min_gap_ms (80).
- *Demo data.* Review orders (subtitles in review, transcript in review, subtitles returned
  with two line comments), a generated speech-like clip with its waveform, and the individual
  client's projects in every portal state (docs/DEMO_ACCOUNTS.md).

### Prompt B6: delivery and review gaps

- *Stable ids.* PUT /work/transcripts/{id}/segments and PUT /work/subtitle-tracks/{id}/cues
  already kept the id of every item sent back with its id; the answer now lists inserted_ids
  and removed_ids in saved. Ids change only when a delivered transcript or track is reopened by
  a revision: the new version copies the rows with new ids (the old version and the review
  snapshots keep the old ones).
- *Reviewer read while reworking.* GET /admin/tasks/{id}/work answers editing_in_progress and,
  while the linguist reworks a returned task, the last submitted snapshot instead of 409.
- *Revisions for staff.* GET /admin/requests/{id}/revisions, GET /admin/revisions/{id},
  POST /admin/revisions/{id}/decision (accept or decline with a reason; decline restores the
  delivered state within revisions.decline_window_hours, 72, before the rework starts, and
  tells the client: revision_declined). A revision still reopens the work when the client
  makes it. Publishing a new version resolves open revisions.
- *Delivery.* Publish honours an optional Idempotency-Key and takes a message (stored with the
  version, sent to the client); POST /admin/requests/{id}/deliverables/publish-all;
  DELETE /admin/deliverables/{id} for drafts; GET /admin/deliverables/{id}/content (staff
  preview). Setting delivery.require_payment (default true): 409 PAYMENT_REQUIRED while an
  issued invoice of the project is unpaid, except organisations with payment terms; super
  admin payment_override with a reason. New draft options: timestamps (transcripts) and
  max_line_length (subtitles). Request detail lists transcripts, subtitle_tracks and approval.
- *Editor and links.* Start answers 409 TASK_BLOCKED (details.legacy_code TASK_NOT_READY); the
  editor's warnings, check and submit use the quality.checks.* settings. Notification links
  fixed to the website routes (/work/tasks, /admin/finance/payments, /invoices/{id}/pay,
  /messages?conversation=, /admin/support/{id}, /admin/audit); deliverable_approved and
  revision_requested now point staff at /admin/requests/{id}.
- *Review records.* quality_reviews has round and line_comments columns (migration
  prisma/migrations/2026-12-19_quality_reviews_round_and_line_comments.sql, backfilled from the
  JSON in comments, which is still written for older readers).
- *Demo data.* Four "[DEMO] Delivery" orders (ready to deliver, waiting, revision requested,
  approved) and a delivered file for every delivered demo request.
- Planned GET /admin/quality/tasks/{taskId} (Phase 2) is replaced by GET /admin/tasks/{id}/work.

### Prompt B7: file scanning, non-blocking checks, small gaps

- *Why files stayed pending for hours.* There was no scanner and no scan job: nothing ever
  changed scan_status after an upload (the development database had 17 files pending since
  2026-12-06), and the admin page disables download until a file is clean.
- *Virus scanning.* A scan-file job, queued before analyse-media on its own queue, ends every
  file in clean, infected or failed (the table only allows these values, so "scan failed" is
  stored as failed). Details in files.quality_flags.scan; file responses add scanned_at,
  scan_error and scan_skipped. Setting files.scan_mode: "off" (development and test default:
  clean with scan_skipped true; refused in production with 422 SETTING_NOT_ALLOWED, and a stored
  "off" there fails every scan) or "clamav" (production default; clamd over TCP via
  CLAMAV_HOST, CLAMAV_PORT, SCAN_TIMEOUT_SECONDS 120; without CLAMAV_HOST scans fail with
  scanner_not_configured). analyse-media now merges its flags so it never erases the scan
  result.
- *Access.* Infected: never served. Pending or failed: staff only (files.staff_access_while_scanning,
  default true; audited with the scan status); clients and linguists get 409 FILE_NOT_SCANNED.
  Before B7 clients and linguists could download pending files. Project submit is unchanged:
  files.allow_unscanned_submit decides whether pending or failed files may be submitted (default
  allowed in development and test, refused in production); with scan_mode off files are clean
  seconds after upload.
- *POST /admin/files/{fileId}/rescan* (files:download, the file in scope): back to pending and
  queued; 202 with the file; audited file.rescan.
- *Check warnings.* The subtitle and transcript checks no longer block a submit: they are
  warnings with code, message, seq, cue_id or segment_id, limit and value, stored with the
  submission snapshot; GET /admin/tasks/{id}/work answers the same warnings (warnings_source)
  and counts its checks with the editor's rules. Setting quality.checks.block_submit (default
  false; true for the rules that blocked before; or a list of rule codes). Empty work
  (NO_SUBTITLES, NO_TRANSCRIPT, NO_SEGMENTS) and corrupt data (unknown ids, end before start)
  are still refused. Saving a transcript still refuses overlapping segments (INVALID_SEGMENTS).
- *Small gaps.* Client deliverables carry delivery_message; the demo seed adds the
  deliverable_ready notification for delivered demo deliverables. POST
  /admin/revisions/{id}/decision honours an optional Idempotency-Key; the API reference marks
  optional keys (idempotency_key true, idempotency_key_required false). Decline refusals carry
  details.reason and the revision read limits.decline_blocked_reason. GET /admin/requests/{id}
  adds delivery_checks and organisation.payment_terms_days. Invitation emails link to
  /accept-invite (the frontend's route); payment receipts to /invoices/{id}/pay/return?payment=
  and rejected proofs to /invoices/{id}/pay?payment=. Still no frontend page: /invoices/{id}/pdf
  and /admin/enquiries/{id}.
- *API reference recording.* CMS lists, voice artists and price modifiers were recorded only
  before their tests created rows, so a fresh test database recorded empty lists; the tests now
  list them again after creating content.

### Prompt B8: due dates, officer access, task order, transcript import

Migration `prisma/migrations/2026-12-20_request_due_dates_and_project_officers.sql`
(idempotent; mirrored in docs/schema.sql).

- *Due dates.* Every request-creating path (client wizard, admin add request) sets due_at: the
  project's deadline_at when given, else created_at + the turnaround's hours. New column
  service_requests.deadline_shorter_than_turnaround; client and admin responses also give
  standard_due_at (created_at + turnaround hours, computed on read). Prices do not change. A new
  project deadline (client PATCH on a draft, admin PATCH) becomes the due_at of its open
  requests. The migration fills due_at where null and sets the flag. Before: due_at stayed null
  on create.
- *Officer access.* New permission projects:view_all (super_admin, admin, moderator) and table
  project_officers (many officers per project). Staff without it see a project only while they
  are one of its officers or a task in it is assigned to them; everything about a project follows
  (src/services/admin-scope.ts), hidden records answer 404, staff alerts about a project go only
  to staff who reach it. New endpoints GET/POST /admin/projects/{id}/officers, DELETE
  /admin/projects/{id}/officers/{userId}, GET /admin/officers/available (requests:assign and
  projects:view_all). The migration copies existing projects.assigned_officer_id and
  service_requests.assigned_officer_id into project_officers. Before: the officer role had
  scope all and saw every project.
- *Task order.* GET /work/tasks: newest assigned first (assigned_at desc, then id);
  sort=due_at_asc for the deadline order. Before: due_at ascending.
- *Transcript import.* GET /work/subtitle-tracks/{id}/transcript-import proposes cues from the
  submitted transcript of the track's own request (src/modules/work/transcript-import.ts), saves
  nothing; 404 NO_TRANSCRIPT_AVAILABLE with a reason. Linguists only (as every /work route).
- *Demo.* officer.demo is an officer of client.demo's demo projects only; a Chichewa subtitle
  order to try the import (docs/DEMO_ACCOUNTS.md).

### Prompt B10: invitation check, enquiry by id, template API, maintenance mode

Migration `prisma/migrations/2026-12-23_notification_template_history.sql` (new table
notification_template_history only; idempotent; mirrored in docs/schema.sql).

- *Invitations.* POST /auth/invitations/check { token } (rate limited like accept) shows the
  invited email, name, user type, role, organisation, inviter and expiry; never the token or ids.
  Check and accept tell problems apart: INVALID_TOKEN, INVITATION_EXPIRED,
  INVITATION_ALREADY_ACCEPTED, INVITATION_REVOKED (replaced or account_closed),
  EMAIL_ALREADY_REGISTERED. A refused accept no longer uses the token up. Invitation emails
  already linked to /accept-invite. Before: one INVALID_TOKEN for every case.
- *Enquiry by id.* GET /admin/enquiries/{id} (support:view, same scope as the list).
- *Notification templates* (Phase 2 rows built ahead, now Phase 1): list, events (variables,
  samples, placeholder syntax, limits), one, create a language version, edit with version
  check, preview with sample data, test send to your own verified address, reset to the
  English default, history. The English defaults moved to
  src/services/notification-template-defaults.ts (prisma/notification-templates.ts re-exports
  them). The seeder never overwrites a template staff created or edited. Rendering: only the
  highest version of a channel and language counts (an inactive one falls back to English,
  never to an older version), and every variable the event allows is always filled (empty
  when missing). Before: templates were editable only in the database.
- *Maintenance mode.* Settings maintenance.* (off when absent), POST /admin/maintenance-mode,
  GET /public/maintenance and a gate (src/middleware/maintenance-gate.ts) answering
  503 MAINTENANCE_MODE with Retry-After; rules in docs/API_Endpoints.md (Settings).

### Prompt B11: admin reports with CSV export

Migration `prisma/migrations/2026-12-23_reports_permission_and_indexes.sql` (reports:view kept
for super_admin and admin only, removed from moderator, officer and linguist; 17 date-range
indexes; no table or column changed; idempotent; mirrored in docs/schema.sql and the
@@index lines of prisma/schema.prisma).

- *Reports* (src/modules/admin/reports): GET /admin/reports (catalogue) and
  GET /admin/reports/{key} for 13 reports (operations, finance, linguist pay and workload,
  quality, customers, delivery, system health), JSON or format=csv. Needs reports:view with
  scope all. Aggregated in SQL (raw queries in reports.repository.ts), tables paged with
  LIMIT/OFFSET, the CSV streamed in batches of 1000 (at most 100000 rows), audited as
  report.export. Money per currency, never added together. Status sets are the dashboard's
  (FINISHED, OPEN_TASK, UNPAID_INVOICE) and the finance summary's rules (invoiced, collected,
  outstanding, overdue). Definitions in docs/API_Endpoints.md (Reports).
- *CSV helper* src/common/csv.ts: BOM, CRLF, quoting, formula-injection guard.
- Replaces the planned Phase 2 rows GET /admin/reports/overview, revenue, services,
  turnaround, quality, clients and linguists. POST /admin/reports/exports and
  GET /admin/reports/exports/{exportId} (background CSV or PDF, reports:export) stay Phase 2.

## Deferred work: TODO(phase-N) markers by module

| Module | Phase 2 | Phase 3 | Phase 4 |
|--------|---------|---------|---------|
| admin/audit | 1 | | |
| admin/clients | 2 | | |
| admin/cms | 3 | | |
| admin/finance | 2 | | |
| admin/linguists | 2 | | |
| admin/pricing | 1 | | |
| admin/reports | 1 (background exports) | | |
| admin/requests | 2 | | |
| admin/settings | 1 | | |
| admin/support | 1 | | |
| admin/tasks | 2 | | |
| admin/users | 2 | | |
| auth | 3 | | |
| deliverables | 1 | | |
| files | 1 | | |
| invoices | 1 | | |
| lib (adapters) | 2 | | |
| me | 5 | | |
| messaging | 2 | | |
| middleware | | | 1 |
| notifications | 1 | | |
| payments | 2 | | |
| projects | 1 | | |
| public | 2 | | |
| service-requests | 1 | | |
| services | 1 | | |
| support | 2 | | |
| webhooks | 1 (SMS, WhatsApp, email webhooks) | | |
| work | 3 | 1 | |

Phase 3 (AI, 12 endpoints) and Phase 4 (partner API, 15 endpoints) have no module yet; the
markers above are only where a Phase 1 module will connect to them.

## Known limitations

- **Virus scanner:** the scan-file job and a clamd (ClamAV) adapter exist (Prompt B7); production
  needs a clamd server and CLAMAV_HOST. Without it every scan ends in failed
  (scanner_not_configured): staff can still open such files, clients and linguists cannot.
  Staff-generated files (deliverables, invoice PDFs) are marked clean when stored.
- **Real payment providers:** only the simulator is complete (sandbox only). The Airtel Money,
  TNM Mpamba and card gateway adapters (polling and webhooks) are placeholders with
  `TODO(launch)` notes describing what their documentation must give.
- **SMS and WhatsApp:** development adapters only (log a masked number, send nothing).
- **Chichewa translations:** user-facing texts and templates are English, with every text
  waiting for a translation listed in `docs/translations-todo.md`.
- **Rate limits** use the in-memory store: counts are per process and reset on restart. Use a
  Redis store before running several API instances.
- **Retention notice:** TODO: notify clients 14 days before their files are removed.
- **npm audit** (production dependencies): 4 high findings, all in the Prisma CLI's config
  loader (`@prisma/config` via `deepmerge-ts` and `effect`); the fix is Prisma 7 (a major
  upgrade, not done). They affect loading `prisma.config`, not request handling.

## Type safety of Prisma queries

`tsc` does not check every property name in Prisma query arguments. Prisma's query methods are
generic, for example `findMany<T extends Args>(args: SelectSubset<T, Args>)`: TypeScript infers
`T` from the object you pass and only checks that it is assignable. An object literal assigned to
an inferred type parameter gets no excess-property check, so a wrong name in a nested object with
two or more keys compiles (`where`, `data`, `select`, `orderBy`, relation filters). A nested
object with a single wrong key is still caught, by the "no properties in common" rule. A wrong
name in a conditional spread (`...(x && { wrong: 1 })`) is never caught.

Real cases found here: the super-admin relation filter in users (`activeSuperAdmins`), and
during this prompt an `orderBy` on `audit_logs.created_at` (the column is `occurred_at`). Prisma
rejects such queries at run time, but in background work the error is only logged.

What the code now does:

- Sort lists are typed against their model: `orderByArgs<Prisma.XOrderByWithRelationInput>()`
  (all 35 lists were checked by adding a bogus field to each one; every one failed to compile).
- Query fragments built separately use `satisfies Prisma.XWhereInput` (or `...Input`), which
  does check names.
- Data objects are built with property assignments, not conditional spreads.
- `tests/setup/prisma-guard.ts` fails any test during which Prisma rejected a query because of
  an unknown field or argument, even when the error was caught and only logged.

## Launch checklist

1. Environment: `NODE_ENV=production`; strong, different `JWT_ACCESS_SECRET` and
   `JWT_REFRESH_SECRET`; `STORAGE_DRIVER=s3` with its bucket and keys; `CORS_ORIGINS` set to
   the real website origins; `PAYMENT_PROVIDER_MODE=live`; `TRUST_PROXY` matching the proxies in
   front; `APP_VERSION` and `GIT_COMMIT` from the build. The API refuses to start with weak or
   default secrets, local storage, the simulator, or `*`/localhost origins.
2. Payment providers: build the Airtel Money, TNM Mpamba and card adapters (status polling and
   webhook signature) from their documentation; test in their sandboxes.
3. SMS and WhatsApp: choose providers and build the live adapters.
4. Virus scanning: run clamd, set CLAMAV_HOST (and CLAMAV_PORT), leave files.scan_mode unset
   or "clamav"; rescan files left pending from before (POST /admin/files/{id}/rescan).
5. Real prices, tax rate, exchange rate and website texts (replace the demo seed's
   placeholders); do not run `db:seed:demo` on the live database.
6. Chichewa translations from `docs/translations-todo.md`.
7. Retention: review `files.retention_source_days` and `files.retention_deliverable_days`,
   read the dry-run audit entries, build the 14-day client notice, then set
   `files.retention_delete_enabled` to true.
8. Restrict `/health/ready` to the internal network at the proxy.
9. Redis store for rate limits if more than one API instance runs.
10. Backups of PostgreSQL and the storage bucket, with a tested restore.
11. Review the npm audit findings (Prisma 7 upgrade).
