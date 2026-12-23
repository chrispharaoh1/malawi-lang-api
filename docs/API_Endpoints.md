# API Endpoints

Total endpoints: 522 (Phase 1: 335, Phase 2: 160, Phase 3: 12, Phase 4: 15), plus 5 operations-only routes outside `/api/v1` (see Webhooks and Operations).
Base path: `/api/v1`. Access column: a permission (module:action) or a role. Phase 1 = MVP, 2 = finance and team features, 3 = AI, 4 = partner API. Build Phase 1 first; mark later endpoints `TODO(phase-N)`.

## Authentication and Account

Sign-in, registration, password and security settings, and the signed-in user's own profile. Base paths: /auth and /me.

### Sign-up and sign-in

| Method | Path | Description | Access | Phase |
|---|---|---|---|---|
| POST | `/auth/register` | Create a client account with email or phone and password (Sends verification email or SMS) (terms_version must be the current terms version from GET /public/config: 400 TERMS_VERSION_REQUIRED when missing, 409 TERMS_VERSION_OUTDATED with details.current_version when old; any version is accepted while no terms are published) | Public | 1 |
| POST | `/auth/login` | Sign in with email or phone and password; returns tokens or a two-factor challenge (401 INVALID_CREDENTIALS for a wrong password or a locked account; after a correct password, 403 ACCOUNT_SUSPENDED or 403 INVITATION_NOT_ACCEPTED) | Public | 1 |
| POST | `/auth/google` | Sign in or register with a Google ID token (503 PROVIDER_NOT_CONFIGURED when GOOGLE_CLIENT_ID is not set; GET /public/config auth_methods.google tells the login screen) | Public | 1 |
| POST | `/auth/2fa/verify` | Complete sign-in with a two-factor code | Public (challenge token) | 2 |
| POST | `/auth/refresh` | Exchange a refresh token for a new access token (Rotates the refresh token) | Public (refresh token) | 1 |
| POST | `/auth/logout` | End the current session | Any user | 1 |
| POST | `/auth/logout-all` | End every session of the user | Any user | 1 |

### Verification, password and invitations

| Method | Path | Description | Access | Phase |
|---|---|---|---|---|
| POST | `/auth/verify-email` | Confirm an email address with the emailed token | Public | 1 |
| POST | `/auth/verify-email/resend` | Send a new verification email (Rate limited) (Signed in: no body, the account's address; signed out: { email }, always the same 202 answer whether or not the account exists, limited per IP and per address) | Public or any user | 1 |
| POST | `/auth/verify-phone/send` | Send a verification code by SMS | Any user | 2 |
| POST | `/auth/verify-phone/confirm` | Confirm the SMS code | Any user | 2 |
| POST | `/auth/password/forgot` | Request a password reset by email or SMS (Always returns 202) | Public | 1 |
| POST | `/auth/password/reset` | Set a new password using the reset token | Public | 1 |
| POST | `/auth/invitations/check` | Check an invitation before accepting it (Body: { token }; the token stays out of URLs and logs) (Rate limited like accept). 200: { email, full_name, user_type (client, staff or linguist), role { slug, name } or null, organisation { name } or null, invited_by { full_name } or null, expires_at, name_required }; never the token, hashes or ids. Errors as accept; checking does not use the invitation up | Public (invite token) | 1 |
| POST | `/auth/invitations/accept` | Accept a staff, linguist or team invitation and set a password (full_name is optional unless check says name_required). Errors: 400 INVALID_TOKEN (unknown token), 400 INVITATION_EXPIRED, 409 INVITATION_ALREADY_ACCEPTED (details.action sign_in), 409 INVITATION_REVOKED (details.reason replaced: a newer invitation was sent; account_closed: the account was suspended or removed), 409 EMAIL_ALREADY_REGISTERED (the account is already active, e.g. signed in with Google; details.action sign_in). A refused accept never uses the token | Public (invite token) | 1 |

### My profile and security

| Method | Path | Description | Access | Phase |
|---|---|---|---|---|
| GET | `/me` | Profile, roles, permissions with scopes, organisation and unread counts (Called on every app start) | Any user | 1 |
| PATCH | `/me` | Update name, phone, language and time zone | Any user | 1 |
| POST | `/me/avatar` | Upload or replace profile photo (Uses the file upload flow) | Any user | 1 |
| DELETE | `/me/avatar` | Remove profile photo | Any user | 1 |
| PUT | `/me/password` | Change password (requires current password) (A wrong current_password gives 403 REAUTH_REQUIRED, as every re-authentication; it was 400 INVALID_CURRENT_PASSWORD) | Any user | 1 |
| GET | `/me/sessions` | List active sessions and devices | Any user | 2 |
| DELETE | `/me/sessions/{sessionId}` | End one session | Any user | 2 |
| POST | `/me/2fa/setup` | Start two-factor setup; returns secret and QR code | Any user | 2 |
| POST | `/me/2fa/enable` | Confirm code and enable two-factor (Returns recovery codes) | Any user | 2 |
| POST | `/me/2fa/disable` | Disable two-factor (requires password) | Any user | 2 |
| GET | `/me/notification-preferences` | Channel choices per event | Any user | 2 |
| PUT | `/me/notification-preferences` | Save channel choices per event | Any user | 2 |
| GET | `/me/consents` | List consents given | Any user | 1 |
| POST | `/me/consents` | Record a consent (terms, privacy, AI training, portfolio use, marketing) | Any user | 1 |
| POST | `/me/consents/{consentId}/withdraw` | Withdraw a consent (Never deletes the record) | Any user | 1 |
| GET | `/me/data-requests` | List my privacy requests | Any user | 2 |
| POST | `/me/data-requests` | Request data export, correction or deletion | Any user | 2 |
| DELETE | `/me` | Request deletion of my account (Creates a data request) | Any user | 2 |

## Public Website

Endpoints used by the public website and its forms. No sign-in needed. Responses are cached at the CDN. Text is returned in the language requested with Accept-Language (en or ny). Base path: /public.

### Catalogue and pricing

| Method | Path | Description | Access | Phase |
|---|---|---|---|---|
| GET | `/public/services` | List active services with descriptions (Names and descriptions follow Accept-Language: ny with English fallback) | Public | 1 |
| GET | `/public/services/{code}` | One service with options, formats and sample output (Name and description follow Accept-Language) | Public | 1 |
| GET | `/public/languages` | Active languages | Public | 1 |
| GET | `/public/turnaround-options` | Delivery speed choices (Optional service filter) | Public | 1 |
| GET | `/public/pricing` | Rate cards by service and currency (currency=MWK or USD) (Lookup list, unpaginated: { results } with every item; no page, page_size, count, next or previous) | Public | 1 |
| POST | `/public/estimates` | Instant price estimate for a service and quantity (Used by the quick estimate card) | Public | 1 |
| GET | `/public/payment-methods` | Payment methods currently offered (Lookup list, unpaginated: { results } with every item; no page, page_size, count, next or previous) (Each: code, name, flow redirect/phone/bank, currency, currencies, requires_payer_phone, fields, logo_url; optional ?currency=MWK or USD; PayPal is USD only and listed only when configured) | Public | 1 |
| GET | `/public/config` | Public settings: currencies, file limits, supported formats, contact details (Also auth_methods: { password, google }, the sign-in methods this server accepts; social_links, business_hours { timezone, periods }, tax_name, tax_rate_percent and terms_version, the version to send when registering) | Public | 1 |
| GET | `/public/status-labels` | Every status label for projects and service requests, in the request language (ny with English fallback) (Lookup list, unpaginated: { results } with every item; no page, page_size, count, next or previous) (Optional ?entity_type=project or service_request; each status has label, label_en and label_ny) | Public | 1 |

### Showcase content

| Method | Path | Description | Access | Phase |
|---|---|---|---|---|
| GET | `/public/pages/{slug}` | Page content with visible sections in order (Landing, about, legal and custom pages) | Public | 1 |
| GET | `/public/portfolio` | Portfolio list (Filters: service, sector, language) | Public | 1 |
| GET | `/public/portfolio/{slug}` | One case study with media and related items | Public | 1 |
| GET | `/public/voices` | Voice artists in the library (Filters: language, gender, age, tone, use) | Public | 1 |
| GET | `/public/voices/{id}` | One voice artist with samples | Public | 1 |
| GET | `/public/partners` | Partner and client logos | Public | 1 |
| GET | `/public/testimonials` | Approved testimonials | Public | 1 |
| GET | `/public/team` | Team members | Public | 1 |
| GET | `/public/stats` | Headline statistics (Lookup list, unpaginated: { results } with every item; no page, page_size, count, next or previous) | Public | 1 |
| GET | `/public/faqs` | FAQs (Filter: category) | Public | 1 |
| GET | `/public/blog` | Blog posts (Filters: tag) | Public | 2 |
| GET | `/public/blog/{slug}` | One blog post | Public | 2 |
| GET | `/public/legal/{type}` | Current terms, privacy, refund, cookie or NDA text | Public | 1 |
| GET | `/public/maintenance` | Maintenance status, polled by the website (never cached: Cache-Control no-store; open while maintenance is on): { enabled, message { en, ny } (null when not set), ends_at, allow_admin_sign_in, updated_at }; no staff names or ids | Public | 1 |
| GET | `/public/search` | Search help articles, services and blog (q parameter) | Public | 2 |

### Forms and sign-ups

| Method | Path | Description | Access | Phase |
|---|---|---|---|---|
| POST | `/public/enquiries` | Contact form (Protected by CAPTCHA) | Public | 1 |
| POST | `/public/quote-requests` | Quick-quote or custom quote request with optional files | Public | 1 |
| POST | `/public/voice-auditions` | Request an audition from a voice artist | Public | 1 |
| POST | `/public/casting-requests` | Request custom voice casting | Public | 1 |
| POST | `/public/join-requests` | Linguist or voice artist application | Public | 2 |
| POST | `/public/newsletter/subscribe` | Subscribe to the newsletter | Public | 2 |
| POST | `/public/newsletter/unsubscribe` | Unsubscribe using the emailed token | Public | 2 |
| POST | `/public/uploads` | Upload a small attachment for a public form (Size limited) | Public | 1 |

## Client Portal

Everything a signed-in client does. Clients see only their own records, or their organisation's when they belong to one.

### Dashboard

| Method | Path | Description | Access | Phase |
|---|---|---|---|---|
| GET | `/dashboard/client` | Items needing attention, counts and recent projects (counts.completed_this_month; attention.revisions_awaiting_answer: open or in-progress revision requests) | Client | 1 |

### Projects

| Method | Path | Description | Access | Phase |
|---|---|---|---|---|
| GET | `/projects` | List my projects (Filters: status, service, q, from, to) (Each row: services, unread_message_count and allowed_actions) | Client | 1 |
| POST | `/projects` | Create a project (wizard step 1) (Creates a draft) (Optional Idempotency-Key header: a retry with the same key and body returns the first result; another body: 422 IDEMPOTENCY_KEY_REUSED) | Client | 1 |
| GET | `/projects/{projectId}` | Project detail with request summaries and status timeline (Also services, unread_message_count and allowed_actions: the action codes the user may do now) | Client | 1 |
| PATCH | `/projects/{projectId}` | Update title, description, purpose, deadline, confidentiality (Limited fields after submit) (A new deadline_at becomes the due_at of every request of the draft) | Client | 1 |
| DELETE | `/projects/{projectId}` | Delete a draft project | Client | 1 |
| POST | `/projects/{projectId}/submit` | Submit the project for review (Validates files, services and terms) (422 FILES_PENDING_SCAN while a file's scan is pending or failed, unless files.allow_unscanned_submit allows it (default: allowed in development and test, refused in production); infected files are always refused. With files.scan_mode off (development) files are clean seconds after upload, so the setting rarely matters there; optional Idempotency-Key header) | Client | 1 |
| POST | `/projects/{projectId}/cancel` | Cancel a project that has not started | Client | 1 |
| POST | `/projects/{projectId}/duplicate` | Create a new draft from this project (repeat order) | Client | 2 |
| GET | `/projects/{projectId}/timeline` | Status history shown on the project page (Lookup list, unpaginated: { results } with every item; no page, page_size, count, next or previous) | Client | 1 |
| GET | `/projects/{projectId}/summary` | Price, payment, due date and assigned officer | Client | 1 |

### Files and uploads

| Method | Path | Description | Access | Phase |
|---|---|---|---|---|
| POST | `/uploads` | Start an upload; returns upload id and signed URLs (Body: file name, size, type, project, kind) | Any user | 1 |
| GET | `/uploads/{uploadId}` | Upload progress and which parts are received (Used to resume) | Any user | 1 |
| POST | `/uploads/{uploadId}/parts` | Get signed URLs for more parts | Any user | 1 |
| POST | `/uploads/{uploadId}/complete` | Finish the upload and start scanning and analysis (The scan-file job runs within seconds on its own queue and always ends in clean, infected or failed; see files.scan_mode) | Any user | 1 |
| DELETE | `/uploads/{uploadId}` | Abort an upload | Any user | 1 |
| POST | `/projects/{projectId}/files/link` | Import a file from a YouTube, Google Drive or Dropbox link | Client | 2 |
| GET | `/projects/{projectId}/files` | List files in a project | Client | 1 |
| GET | `/files/{fileId}` | File details including duration and quality notes (Virus scan: scan_status pending, clean, infected or failed; scanned_at; scan_error when failed: scanner_not_configured, scan_mode_off_not_allowed, timeout, scanner_unreachable, scanner_error, file_missing; scan_skipped true when files.scan_mode is off) | Any user (access checked) | 1 |
| PATCH | `/files/{fileId}` | Rename a file | Client | 1 |
| DELETE | `/files/{fileId}` | Remove a file from a draft project | Client | 1 |
| GET | `/files/{fileId}/download` | Short-lived signed download URL (Logged in the audit log with the scan status; answers scan_status. 409 FILE_INFECTED for everyone. While the file is not clean (scan pending or failed) only staff get it, controlled by files.staff_access_while_scanning (default true); clients and linguists get 409 FILE_NOT_SCANNED with details scan_status and scan_error) | Any user (access checked) | 1 |
| GET | `/files/{fileId}/stream` | Signed URL for a compressed preview (Low-data playback) (Reviewers, staff with quality:review or tasks:view, may stream the source media of a request with a submitted task in their scope; not download it. Same virus-scan rules as download) | Any user (access checked) | 1 |
| GET | `/files/{fileId}/waveform` | Waveform peaks of an audio or video file for the editors (Never an error for a file the caller may see: status ready with waveform { format audiowaveform-json-v2, sample_rate, samples_per_pixel, samples_per_second, length, duration_ms, url, expires_at }, the url a short-lived link to the peaks JSON; pending while the upload or the analyse-media job is not finished; unavailable with reason not_media, file_infected, ffmpeg_missing, no_audio, decode_failed or missing) | Any user (access checked) | 1 |

### Services and estimates (project wizard)

| Method | Path | Description | Access | Phase |
|---|---|---|---|---|
| GET | `/services/{code}/options-schema` | Fields the wizard shows for a service | Client | 1 |
| POST | `/service-requests/estimate` | Price estimate for chosen options without saving | Client | 1 |
| GET | `/projects/{projectId}/service-requests` | List service requests in a project | Client | 1 |
| POST | `/projects/{projectId}/service-requests` | Add a service to a file (Body: file, service, languages, options, turnaround) (Optional Idempotency-Key header) | Client | 1 |
| GET | `/service-requests/{requestId}` | Request detail with status and progress (due_at is the requested deadline (the project's deadline_at) when given, else created_at + the turnaround's hours; standard_due_at is created_at + the turnaround's hours; deadline_shorter_than_turnaround is true when the requested deadline is earlier than standard_due_at (the price does not change). The same fields on every request in lists and on create and update) | Client | 1 |
| PATCH | `/service-requests/{requestId}` | Change options before work starts | Client | 1 |
| DELETE | `/service-requests/{requestId}` | Remove a request from a draft project | Client | 1 |
| POST | `/projects/{projectId}/service-requests/apply-options` | Apply the same options to all matching files | Client | 2 |

### Quotes

| Method | Path | Description | Access | Phase |
|---|---|---|---|---|
| GET | `/projects/{projectId}/quotes` | Quotes for a project (Lookup list, unpaginated: { results } with every item; no page, page_size, count, next or previous) | Client | 1 |
| GET | `/quotes/{quoteId}` | Quote with items and totals | Client | 1 |
| POST | `/quotes/{quoteId}/accept` | Accept a quote and create the invoice (Records the terms version) (Optional Idempotency-Key header) | Client | 1 |
| POST | `/quotes/{quoteId}/decline` | Decline a quote with a reason (Optional Idempotency-Key header) | Client | 1 |
| POST | `/quotes/{quoteId}/request-changes` | Ask for changes to a sent quote (Body: message); the quote stays open; the project officer is notified; audited | Client | 1 |
| POST | `/projects/{projectId}/quote-requests` | Ask for a custom quote | Client | 1 |
| GET | `/quotes/{quoteId}/pdf` | Download the quote as a PDF | Client | 1 |

### Invoices, payments and wallet

| Method | Path | Description | Access | Phase |
|---|---|---|---|---|
| GET | `/invoices` | List invoices (Filters: status, project_id) | Client | 1 |
| GET | `/invoices/{invoiceId}` | Invoice detail | Client | 1 |
| GET | `/invoices/{invoiceId}/payment-options` | How the invoice can be paid now: each method offered in the invoice currency with the amount it would charge (never converted), flow, fields and bank_details; PayPal only for USD invoices | Client | 1 |
| GET | `/invoices/{invoiceId}/pdf` | Download the invoice as a PDF | Client | 1 |
| POST | `/invoices/{invoiceId}/promo` | Apply a promo code | Client | 1 |
| DELETE | `/invoices/{invoiceId}/promo` | Remove a promo code | Client | 1 |
| POST | `/invoices/{invoiceId}/payments` | Start a payment with any method code offered for the invoice (mobile money, card, bank transfer, PayPal) (Requires Idempotency-Key header) (Response, and every payment response, includes next_action { type: redirect, approve_on_phone, upload_proof, wait, retry or none; url; poll_url; poll_after_seconds } next to status, plus expires_at, invoice_amount, invoice_currency and exchange_rate; statuses include cancelled and expired; redirect methods return to server-built URLs under APP_URL; 422 METHOD_NOT_AVAILABLE) | Client | 1 |
| GET | `/payments` | List payments | Client | 1 |
| GET | `/payments/{paymentId}` | Payment status (Polled while a mobile money request is pending) | Client | 1 |
| POST | `/payments/{paymentId}/retry` | Retry a failed payment | Client | 2 |
| POST | `/payments/{paymentId}/proof` | Upload proof of a bank transfer | Client | 1 |
| GET | `/payments/{paymentId}/receipt` | Download the receipt | Client | 1 |
| GET | `/wallet` | Prepaid balance | Client | 2 |
| GET | `/wallet/transactions` | Wallet ledger | Client | 2 |
| GET | `/bundles` | Prepaid bundles for sale | Client | 2 |
| POST | `/bundles/{bundleId}/purchase` | Buy a bundle | Client | 2 |

### Deliverables and revisions

| Method | Path | Description | Access | Phase |
|---|---|---|---|---|
| GET | `/service-requests/{requestId}/deliverables` | Versions of the deliverable (Each with delivery_message: the staff message sent with the delivery, or null; and delivered_at) | Client | 1 |
| GET | `/deliverables/{deliverableId}` | Deliverable detail (Includes revisions, its 20 newest revision requests, and revision_count; delivery_message, the staff message sent with the delivery, or null; delivered_at) | Client | 1 |
| GET | `/deliverables/{deliverableId}/content` | Text, subtitles or audio list for in-browser preview | Client | 1 |
| GET | `/deliverables/{deliverableId}/download` | Signed download URL | Client | 1 |
| POST | `/deliverables/{deliverableId}/approve` | Approve and complete | Client | 1 |
| POST | `/deliverables/{deliverableId}/revisions` | Request a revision (Body: reason, comments) | Client | 1 |
| GET | `/deliverables/{deliverableId}/revisions` | Revision requests for a deliverable | Client | 1 |
| GET | `/revisions/{revisionId}` | One revision request with comments | Client | 1 |
| POST | `/revisions/{revisionId}/comments` | Add a comment pinned to a timestamp, line or page | Client | 1 |
| PATCH | `/revisions/comments/{commentId}` | Edit or resolve a comment | Client | 1 |

### Messages and notifications

| Method | Path | Description | Access | Phase |
|---|---|---|---|---|
| GET | `/conversations` | List conversations | Any user | 1 |
| GET | `/projects/{projectId}/conversation` | The conversation for a project | Client | 1 |
| GET | `/conversations/{conversationId}/messages` | Messages, newest last (Cursor pagination) | Any user (participant) | 1 |
| POST | `/conversations/{conversationId}/messages` | Send a message with optional file ids | Any user (participant) | 1 |
| POST | `/conversations/{conversationId}/read` | Mark as read | Any user (participant) | 1 |
| GET | `/notifications` | List notifications | Any user | 1 |
| GET | `/notifications/unread-count` | Number of unread notifications | Any user | 1 |
| POST | `/notifications/{notificationId}/read` | Mark one as read | Any user | 1 |
| POST | `/notifications/read-all` | Mark all as read | Any user | 1 |
| GET | `/events/stream` | Server-sent events for live messages, notifications and status changes | Any user | 2 |

### Support

| Method | Path | Description | Access | Phase |
|---|---|---|---|---|
| GET | `/support/tickets` | My tickets | Any user | 1 |
| POST | `/support/tickets` | Open a ticket | Any user | 1 |
| GET | `/support/tickets/{ticketId}` | Ticket with replies | Any user | 1 |
| POST | `/support/tickets/{ticketId}/replies` | Reply to a ticket | Any user | 1 |
| POST | `/support/tickets/{ticketId}/close` | Close a ticket | Any user | 1 |
| POST | `/support/tickets/{ticketId}/rating` | Rate the support received | Any user | 2 |

### Organisation and team

| Method | Path | Description | Access | Phase |
|---|---|---|---|---|
| GET | `/organisation` | My organisation | Client (member) | 2 |
| PATCH | `/organisation` | Update organisation and billing details | Client (owner, manager) | 2 |
| GET | `/organisation/members` | List team members | Client (member) | 2 |
| POST | `/organisation/members` | Invite a team member | Client (owner, manager) | 2 |
| PATCH | `/organisation/members/{memberId}` | Change a member's role | Client (owner) | 2 |
| DELETE | `/organisation/members/{memberId}` | Remove a member | Client (owner) | 2 |
| GET | `/organisation/glossaries` | Saved glossaries | Client (member) | 2 |
| POST | `/organisation/glossaries` | Create a glossary | Client (member) | 2 |
| PUT | `/organisation/glossaries/{glossaryId}/terms` | Replace or import terms | Client (member) | 2 |
| GET | `/organisation/style-guide` | Saved style guide | Client (member) | 2 |
| PUT | `/organisation/style-guide` | Save style guide | Client (member) | 2 |

## Admin and Staff Portal

Used by Super Admin, Admin, Moderator, Officer and custom roles. Every endpoint checks a permission (shown in the Access column); the scope (all, team, own) filters the records returned. Base path: /admin.

**Project access (Prompt B8).** Staff holding `projects:view_all` (super admin, admin and moderator) see every project and everything in it. Any other staff member (the officer role) sees a project only while an admin has assigned them to it as a responsible officer (`/admin/projects/{projectId}/officers`, many per project) or a task or staff step in it is assigned to them, and nothing else: project and request lists and their counts, dashboards, alerts and workload, list searches, direct reads by id (404 NOT_FOUND, never 403), files and downloads, project conversations and messages, quotes, invoices, payments and proofs, deliverables, revisions, tasks, notes and tags, clients (through their projects) and staff alerts about a project all follow this. Removing an officer takes effect on their next request. Support tickets and enquiries keep their own support:view scope.

### Dashboard

| Method | Path | Description | Access | Phase |
|---|---|---|---|---|
| GET | `/admin/dashboard` | KPI cards and charts | requests:view | 1 |
| GET | `/admin/dashboard/alerts` | Overdue tasks, items awaiting review, proofs to confirm | requests:view | 1 |
| GET | `/admin/dashboard/workload` | Workload per team member | tasks:view | 1 |

### Requests

| Method | Path | Description | Access | Phase |
|---|---|---|---|---|
| GET | `/admin/requests` | List and filter service requests (Filters: status, service, assignee, deadline, priority, q) (Each request has due_at (the client's requested deadline when given, else created_at + the turnaround's hours), standard_due_at (created_at + the turnaround's hours) and deadline_shorter_than_turnaround (the requested deadline is earlier than standard_due_at; prices are unchanged)) | requests:view | 1 |
| GET | `/admin/requests/{requestId}` | Full request: files, specifications, tasks, client, activity (transcripts [{ id, file_id, version, status, style, word_count, language, updated_at }] and subtitle_tracks [{ id, version, status, track_type, format, cue_count, language, updated_at }] of the request, newest version first; approval { approved_at, automatic, approved_by } once the client approved, approved_by null and automatic true when housekeeping approved it, else null; organisation includes payment_terms_days; delivery_checks { require_payment (setting delivery.require_payment), setting, payment_terms_days (0 when none), payment_checked, payment_required (publishing would answer 409 PAYMENT_REQUIRED now), unpaid_invoices [{ id, reference, status, currency, total, amount_paid, balance_due, issued_at, due_at }] }) | requests:view | 1 |
| PATCH | `/admin/requests/{requestId}` | Edit priority, difficulty, due date, price | requests:edit | 1 |
| POST | `/admin/requests/{requestId}/status` | Change status with a reason | requests:change_status | 1 |
| POST | `/admin/requests/{requestId}/assign` | Assign the responsible officer (Called by staff with projects:view_all, the officer also becomes one of the project's officers. Staff without it may only name someone who already reaches the project: 422 OFFICER_NOT_ELIGIBLE with details.reason no_project_access) | requests:assign | 1 |
| POST | `/admin/requests/{requestId}/hold` | Put on hold with a reason | requests:change_status | 1 |
| POST | `/admin/requests/{requestId}/cancel` | Cancel with a reason | requests:change_status | 1 |
| POST | `/admin/requests/{requestId}/generate-tasks` | Create tasks from the service pipeline | tasks:create | 1 |
| POST | `/admin/requests/bulk` | Bulk assign or change status (Body: ids, action) | requests:change_status | 1 |
| GET | `/admin/requests/{requestId}/history` | Status history (Lookup list, unpaginated: { results } with every item; no page, page_size, count, next or previous) | requests:view | 1 |
| GET | `/admin/requests/{requestId}/revisions` | The client's revision requests on the request, oldest first: id, round, status, reason_type, summary, is_billable, requested_by, comment_count, decision { decision, reason, decided_by, decided_at } or null, deliverable, service_request, project, tasks_reopened [{ id, reference, task_type, status, assignee, reopened_from }], limits { open_revision_limit, open_revisions, open_revisions_left, free_window_days, free_window_ends_at, within_free_window, decline_window_hours, decline_until, can_decline } (Lookup list, unpaginated: { results } with every item; no page, page_size, count, next or previous) | requests:view | 1 |
| GET | `/admin/revisions/{revisionId}` | One revision request, as in the list, with comments [{ id, anchor_type, anchor_ms, anchor_ref, comment, is_resolved, author, created_at }] (revision requests carry no attachments). limits.can_decline and limits.decline_blocked_reason: null, or the code a decline would get (DECLINE_WINDOW_PASSED, REVISION_WORK_STARTED, DELIVERABLE_NOT_CURRENT, REVISION_ALREADY_DECIDED) | requests:view | 1 |
| POST | `/admin/revisions/{revisionId}/decision` | Accept or decline a revision request (Body: decision accept or decline, reason (required to decline), billable). Accept confirms the reopened work (status in_progress). Decline, within settings revisions.decline_window_hours (72) and before the linguist starts the rework: reopened tasks back to approved, request and project back to delivered, the client told (revision_declined) with the reason, the delivered version's auto-approval clock restarted. 409 REVISION_ALREADY_DECIDED, DECLINE_WINDOW_PASSED, REVISION_WORK_STARTED, DELIVERABLE_NOT_CURRENT, each with details.reason set to the same code. Honours an optional Idempotency-Key header (a retry answers the first result instead of REVISION_ALREADY_DECIDED). Audited | requests:edit | 1 |
| GET | `/admin/requests/export` | Export the filtered list as CSV | requests:view | 2 |

### Deliverables

Finished work sent to the client. A draft is made from the request's transcript, subtitle track or a file staff uploaded with kind `deliverable`; the client sees nothing until it is published. There is no unpublish: a newer version supersedes a delivered one.

| Method | Path | Description | Access | Phase |
|---|---|---|---|---|
| POST | `/admin/requests/{requestId}/deliverables` | Create a draft deliverable (Body: source transcript, subtitles or upload; transcript_id + format txt/srt/csv/docx (timestamps: false leaves the times out of txt and docx), track_id + format srt/vtt (max_line_length 20 to 100 re-wraps each cue's lines), or file_id; notes) | requests:edit | 1 |
| GET | `/admin/requests/{requestId}/deliverables` | All versions with status and signed download links (Lookup list, unpaginated: { results } with every item; no page, page_size, count, next or previous) | requests:view | 1 |
| POST | `/admin/deliverables/{deliverableId}/publish` | Deliver to the client: needs intake check and QA approved (409 NOT_READY_TO_DELIVER); a super admin may override with a reason (Body: override, reason, payment_override, message). Honours an optional Idempotency-Key header (a retry answers the first result with Idempotent-Replayed: true). message (up to 2000 characters) is stored with the version and sent in the client's deliverable_ready notification. With settings delivery.require_payment (default true), 409 PAYMENT_REQUIRED with details.invoices [{ id, reference, status, total, balance_due, currency }] while an issued, partially paid or overdue invoice of the project is unpaid, unless the organisation has payment terms; a super admin may deliver anyway with payment_override and a reason (audited); anyone else sending override or payment_override gets 403 FORBIDDEN with details.code SUPER_ADMIN_REQUIRED. Publishing resolves the request's open revision requests | requests:change_status | 1 |
| POST | `/admin/requests/{requestId}/deliverables/publish-all` | Publish every draft of the request in one transaction with one client notification (Body and checks as publish; optional Idempotency-Key). Returns { count, results }. Errors: 409 NO_DRAFTS, NOT_READY_TO_DELIVER, PAYMENT_REQUIRED, FILE_NOT_READY, REQUEST_NOT_ACTIVE, INVALID_STATUS_TRANSITION; 403 FORBIDDEN (details.code SUPER_ADMIN_REQUIRED) when someone other than a super admin sends override or payment_override | requests:change_status | 1 |
| DELETE | `/admin/deliverables/{deliverableId}` | Delete a draft (a generated file is marked deleted; an uploaded file stays). 409 DELIVERABLE_NOT_DRAFT for any other status. Audited | requests:edit | 1 |
| GET | `/admin/deliverables/{deliverableId}/content` | Staff preview of any version, draft included: type text or subtitles (cues), up to 1 MB, as for the client; otherwise type media or file with link { url, expires_at, disposition } (inline for audio and video) to staff with files:download, else link null with a hint. Each link is written to the audit log | requests:view | 1 |

### Projects

| Method | Path | Description | Access | Phase |
|---|---|---|---|---|
| GET | `/admin/projects` | List projects | requests:view | 1 |
| POST | `/admin/projects` | Create a project on behalf of a client (For phone and WhatsApp orders) | requests:create | 1 |
| GET | `/admin/projects/{projectId}` | Project detail (Also officers [{ user_id, full_name, assigned_at }]) | requests:view | 1 |
| PATCH | `/admin/projects/{projectId}` | Edit project details (A new deadline_at becomes the due_at of every open request) | requests:edit | 1 |
| POST | `/admin/projects/{projectId}/status` | Override project status | requests:change_status | 1 |
| POST | `/admin/projects/{projectId}/files` | Add a file on behalf of a client (Uses the upload flow) | requests:edit | 1 |
| POST | `/admin/projects/{projectId}/service-requests` | Add a service request | requests:create | 1 |
| GET | `/admin/projects/{projectId}/officers` | The project's responsible officers, first assigned first: [{ user_id, full_name, email, status, assigned_at, assigned_by { id, full_name } or null }] (Lookup list, unpaginated: { results } with every item; no page, page_size, count, next or previous) | requests:assign and projects:view_all (admin and super admin) | 1 |
| POST | `/admin/projects/{projectId}/officers` | Assign a responsible officer (Body: user_id). An active staff member with requests:view and without projects:view_all (422 OFFICER_NOT_ELIGIBLE with details.reason not_staff, not_active, cannot_view_requests or sees_all_projects). They join the project conversation, become the project's assigned_officer when it has none, and are notified (project_officer_assigned). 201 { created: true, officer }; 200 { created: false, officer } when already assigned. Audited (project.officer_assign: who, whom, when) | requests:assign and projects:view_all (admin and super admin) | 1 |
| DELETE | `/admin/projects/{projectId}/officers/{userId}` | Remove an officer: they lose the project at once (unless a task in it is assigned to them), leave its conversation, and stop being its assigned_officer (the next officer takes over) and the officer of its requests. 204; 404 when they are not an officer of the project. Audited (project.officer_unassign) | requests:assign and projects:view_all (admin and super admin) | 1 |
| GET | `/admin/officers/available` | Staff who can be assigned to projects: active, with requests:view, without projects:view_all (q searches name and email; sort full_name or email; project_id marks those already on that project). Each: id, full_name, email, roles [{ slug, name }], project_count, assigned_to_project (null without project_id) | requests:assign and projects:view_all (admin and super admin) | 1 |

### Quotes

| Method | Path | Description | Access | Phase |
|---|---|---|---|---|
| GET | `/admin/quotes` | List quotes | quotes:view | 1 |
| POST | `/admin/projects/{projectId}/quotes` | Create a quote (draft) | quotes:create | 1 |
| GET | `/admin/quotes/{quoteId}` | Quote detail | quotes:view | 1 |
| PATCH | `/admin/quotes/{quoteId}` | Edit draft quote and items | quotes:create | 1 |
| POST | `/admin/quotes/{quoteId}/send` | Send quote to the client | quotes:send | 1 |
| POST | `/admin/quotes/{quoteId}/revise` | Create a new version | quotes:create | 1 |
| DELETE | `/admin/quotes/{quoteId}` | Delete a draft | quotes:create | 1 |

### Tasks and assignment

| Method | Path | Description | Access | Phase |
|---|---|---|---|---|
| GET | `/admin/tasks` | List tasks (Each task has title, blocked, blocked_by and unblock_hint, e.g. "Complete or reassign TSK-0010 (Intake check)"; pay.rate_missing for a linguist task without a rate) (Also round (submissions so far, 0 = never submitted), priority (low, normal, high, urgent) and language_pair { source, target } ({ code, name } or null). Filters language_source, language_target (codes) and priority; sort due_at, created_at or submitted_at. Default sort -created_at, except status=submitted alone (the review queue): submitted_at, oldest first) | tasks:view | 1 |
| GET | `/admin/tasks/board` | Kanban data grouped by status | tasks:view | 2 |
| GET | `/admin/tasks/{taskId}` | Task detail (Also blocked, blocked_by and unblock_hint, as in the list) (history items are { id, from, to, reason, actor { id, name } or null, at }, oldest first; from_status, to_status, changed_by and changed_at repeat them for existing callers) | tasks:view | 1 |
| GET | `/admin/tasks/{taskId}/work` | Submitted work, read only, for review (The task's current submission: task, kind (transcript or subtitles), round, version, submitted_at; segments [{ id, seq, start_ms, end_ms, speaker { id, label, name } or null, text, is_unclear, updated_at }] or cues [{ id, seq, start_ms, end_ms, text, char_count, reading_speed_cps, source_text, updated_at }] (source_text: the transcript spoken during the cue when the subtitles are a translation); transcript or track; media { file_id, name, mime_type, duration_ms, stream_path, waveform_path }, played through GET /files/{fileId}/stream and /waveform, which reviewers may read while the task is submitted; previous_submission { round, submitted_at, version, segments, cues } or null; checks { limits, total, empty, overlaps, over_max_cps, long_lines, small_gaps, lines_with_problems } (each { count, ids }, null when it does not apply to transcripts; limits from settings quality.checks.max_cps (25), max_chars_per_line (42), max_lines_per_cue (2), min_gap_ms (80)); warnings [{ code, message, seq, cue_id or segment_id, limit, value }]: the editor checks' warnings as the linguist saw them at this submit (warnings_source submission), or computed from the work shown with the current limits for older submissions (warnings_source computed); checks and warnings come from the same rules; reviews [{ id, round, decision, reason, comments, reviewer, decided_at }]. editing_in_progress: true while the task is returned or the linguist is reworking it (then the last submitted snapshot is answered, never the work in progress); 409 WORK_NOT_SUBMITTED before the first submission; 409 NO_REVIEWABLE_WORK for tasks without a transcript or subtitles) | tasks:view or quality:review (each within its scope) | 1 |
| POST | `/admin/requests/{requestId}/tasks` | Add a task to a request | tasks:create | 1 |
| PATCH | `/admin/tasks/{taskId}` | Edit deadline, instructions, rate (Fields due_at, instructions, pay_rate, pay_unit, currency (MWK or USD); answers the updated task with pay_amount = pay_rate x request quantity) | tasks:edit | 1 |
| POST | `/admin/tasks/{taskId}/assign` | Assign to a linguist (Someone who cannot take the task: 409 ASSIGNEE_NOT_ELIGIBLE with details.reason, 409 LINGUIST_UNAVAILABLE or 409 NDA_REQUIRED) (Staff steps go to active staff with tasks:work or tasks:view. Assigned is always 200 with warnings [{ code, message, fix?, settings? }]: NO_PAY_RATE has fix { method PATCH, path /admin/tasks/{id}, field pay_rate } and the settings that give a rate (pay.task_rates.<service>, pay.default_rate.<service>); LINGUIST_BUSY) | tasks:assign | 1 |
| POST | `/admin/tasks/{taskId}/reassign` | Reassign with a reason (Someone who cannot take the task: 409 ASSIGNEE_NOT_ELIGIBLE with details.reason, 409 LINGUIST_UNAVAILABLE or 409 NDA_REQUIRED) (Warnings as for assign) | tasks:assign | 1 |
| POST | `/admin/tasks/{taskId}/status` | Change status (Returning takes optional comments [{ target_type segment or cue, target_id, text }] (at most 50, text up to 1000 characters; only with to returned; 422 INVALID_COMMENT_TARGET for lines not in the task's work); a reason is still required. Each decision on a submitted task is stored as a review (round, decision, reason, comments, reviewer, time) and the linguist is notified (task_returned, task_approved); assignees of unblocked tasks get task_unblocked) (to: approved, returned, cancelled or skipped. Staff steps are completed with approved from queued or in progress; skipped (reason required) is for intake_check and deliver only, recorded as approved with "Skipped: <reason>" and audit task.skip; 409 SKIP_NOT_ALLOWED otherwise. Answers the task with unblocked [{ task_id, task_number, title, task_type, status, assignee }], the queued tasks that no longer wait, and warnings (NO_PAY_RATE when a linguist task without a rate is approved: allowed, payout waits)) | tasks:edit; quality:review for approved or returned on a submitted task only; or tasks:work for the staff member a staff step is assigned to (complete only) | 1 |
| DELETE | `/admin/tasks/{taskId}` | Cancel a task | tasks:edit | 1 |
| POST | `/admin/tasks/bulk-assign` | Assign several tasks | tasks:assign | 2 |
| GET | `/admin/tasks/{taskId}/suggested-linguists` | Linguists suited to the task by skill, availability and workload | tasks:assign | 2 |

### Quality review

| Method | Path | Description | Access | Phase |
|---|---|---|---|---|
| GET | `/admin/quality/queue` | Work waiting for review | quality:view | 2 |
| GET | `/admin/quality/tasks/{taskId}` | Review workspace: deliverable, draft comparison, checklist (Replaced by GET /admin/tasks/{taskId}/work in Phase 1: build nothing here) | quality:view | 2 |
| POST | `/admin/quality/reviews` | Submit a review: score, checklist answers, decision | quality:review | 2 |
| GET | `/admin/quality/reviews` | Past reviews | quality:view | 2 |
| GET | `/admin/quality/checklists` | Checklist templates | quality:view | 2 |
| PUT | `/admin/quality/checklists/{serviceId}` | Replace checklist for a service | settings:edit | 2 |

### Clients and organisations

| Method | Path | Description | Access | Phase |
|---|---|---|---|---|
| GET | `/admin/clients` | List clients | clients:view | 1 |
| POST | `/admin/clients` | Create a client manually | clients:create | 1 |
| GET | `/admin/clients/{userId}` | Client profile, projects, spend, notes | clients:view | 1 |
| PATCH | `/admin/clients/{userId}` | Edit client | clients:edit | 1 |
| GET | `/admin/clients/{userId}/projects` | Client's projects | clients:view | 1 |
| GET | `/admin/clients/{userId}/invoices` | Client's invoices | finance:view | 1 |
| DELETE | `/admin/clients/{userId}` | Anonymise and close account | clients:delete | 2 |
| GET | `/admin/organisations` | List organisations | clients:view | 2 |
| POST | `/admin/organisations` | Create an organisation | clients:create | 2 |
| GET | `/admin/organisations/{organisationId}` | Organisation detail and members | clients:view | 2 |
| PATCH | `/admin/organisations/{organisationId}` | Edit organisation, payment terms and credit limit | clients:edit | 2 |

### Users, linguists and voice artists

**Voice artists** (`content:*`): an artist is listed in `GET /public/voices` only when all of these hold: consent to show the voice publicly is recorded (`public_consent_at`), the artist is active, published (`is_public`), and has at least one public sample whose file is website media that has not failed the virus check. Only `display_name` is ever shown publicly; the linked account is staff-only. Samples are measured with ffprobe (FFMPEG_PATH, or ffprobe on PATH); a sample whose length cannot be measured can be stored but not made public. Every write is audited.

| Method | Path | Description | Access | Phase |
|---|---|---|---|---|
| GET | `/admin/users` | List staff and linguist users | users:view | 1 |
| POST | `/admin/users/invite` | Invite a user by email or phone | users:create | 1 |
| GET | `/admin/users/{userId}` | User detail | users:view | 1 |
| PATCH | `/admin/users/{userId}` | Edit user | users:edit | 1 |
| PUT | `/admin/users/{userId}/roles` | Replace the user's roles (Re-authentication required) | roles:manage | 1 |
| POST | `/admin/users/{userId}/suspend` | Suspend an account | users:suspend | 1 |
| POST | `/admin/users/{userId}/activate` | Reactivate an account | users:suspend | 1 |
| POST | `/admin/users/{userId}/reset-password` | Send a password reset | users:edit | 1 |
| POST | `/admin/users/{userId}/force-logout` | End all sessions | users:edit | 1 |
| GET | `/admin/users/{userId}/sessions` | Active sessions | users:view | 2 |
| GET | `/admin/users/{userId}/login-history` | Sign-in attempts | users:view | 2 |
| DELETE | `/admin/users/{userId}` | Anonymise and delete | users:delete | 2 |
| GET | `/admin/linguists` | List linguists with skills and performance (Filter suitable_for_task={taskId}: only linguists the task could be assigned to, as assign checks: skill for the service in the needed language, not away, NDA for confidential projects; ranked available before busy, then fewest open tasks; each item adds suitability { rank, warnings }; sort is ignored. For a staff step (intake_check, qa_review, deliver) the candidates are active staff with tasks:work or tasks:view, ranked by fewest open tasks, with candidate_type staff and roles; q searches name and email; the linguist filters are ignored. Every item has candidate_type linguist or staff) | users:view | 1 |
| GET | `/admin/linguists/{userId}` | Linguist profile | users:view | 1 |
| PATCH | `/admin/linguists/{userId}` | Edit tier, availability and notes | users:edit | 1 |
| PUT | `/admin/linguists/{userId}/skills` | Replace skills | users:edit | 1 |
| GET | `/admin/linguists/{userId}/performance` | Quality and punctuality history | users:view | 2 |
| GET | `/admin/voice-artists` | List voice artists (Filters: published, status active (default), inactive or all; q on display name and accent; sort sort_order, display_name, created_at, updated_at). Each artist carries samples with links, listed_publicly, voice_line_count and (staff only) the linked user | content:view | 1 |
| POST | `/admin/voice-artists` | Add a voice artist, not public (Body: display_name, gender, age_range, accent, languages, tone_tags, bio, photo_file_id, user_id of a linguist, sort_order). display_name is the only name ever shown publicly; 422 UNKNOWN_LANGUAGE, INVALID_USER, MEDIA_NOT_USABLE; 409 USER_ALREADY_LINKED | content:edit | 1 |
| PATCH | `/admin/voice-artists/{id}` | Edit a voice artist (same fields, plus public_consent { granted, note } and active). Consent sets or clears public_consent_at (who and when audited); for an artist linked to an account a voice_licence consent record is appended. Withdrawing consent unpublishes. active false deactivates and unpublishes; artists are never deleted, since voice work may reference them | content:edit | 1 |
| POST | `/admin/voice-artists/{id}/samples` | Add a sample, multipart (file: mp3, wav or m4a, at most 20 MB and 3 minutes, checked by content and measured with ffprobe; title, language, tone, use_case, is_public "true"/"false"). Public samples need consent and a measured length. 409 ARTIST_INACTIVE, DURATION_UNKNOWN; 415 UNSUPPORTED_FILE_TYPE, FILE_CONTENT_MISMATCH; 413 FILE_TOO_LARGE; 422 CONSENT_REQUIRED, SAMPLE_TOO_LONG, UNKNOWN_LANGUAGE | content:edit | 1 |
| DELETE | `/admin/voice-artists/{id}/samples/{sampleId}` | Remove a sample: a public one is unpublished first (audited), then removed; its file is no longer served. An artist left with no public sample leaves the public library | content:edit | 1 |
| POST | `/admin/voice-artists/{id}/publish` | Publish to (published true, default) or remove from (false) the public library. Needs recorded consent, an active artist and a public sample: 422 CONSENT_REQUIRED, NO_PUBLIC_SAMPLE; 409 ARTIST_INACTIVE | content:publish | 1 |

### Roles and permissions

| Method | Path | Description | Access | Phase |
|---|---|---|---|---|
| GET | `/admin/roles` | List roles with user counts | roles:view | 1 |
| POST | `/admin/roles` | Create a role | roles:manage | 1 |
| GET | `/admin/roles/{roleId}` | Role with its permissions and scopes | roles:view | 1 |
| PATCH | `/admin/roles/{roleId}` | Rename or describe a role | roles:manage | 1 |
| DELETE | `/admin/roles/{roleId}` | Delete a custom role (System roles refused) | roles:manage | 1 |
| PUT | `/admin/roles/{roleId}/permissions` | Replace the permission matrix (Re-authentication for sensitive permissions) | roles:manage | 1 |
| POST | `/admin/roles/{roleId}/duplicate` | Copy a role | roles:manage | 1 |
| GET | `/admin/roles/{roleId}/users` | Users holding the role | roles:view | 1 |
| GET | `/admin/permissions` | Permission catalogue by module (Lookup list, unpaginated: { results } with every item; no page, page_size, count, next or previous) | roles:view | 1 |

### Pricing, services and languages

Every change is written to the audit log with before and after values. There is no server-side price cache: the next public estimate uses an edit at once. Public catalogue GET responses carry `Cache-Control` (services 300 s, estimates and pricing 60 s), so a browser or CDN may show the old list for up to that long. Quotes and invoices store their own amounts, so no edit here changes an existing quote or invoice. Currencies are MWK and USD. Service `code` and `unit` cannot be edited.

| Method | Path | Description | Access | Phase |
|---|---|---|---|---|
| GET | `/admin/services` | List services (Lookup list, unpaginated: { results } with every item; no page, page_size, count, next or previous) | pricing:view | 1 |
| POST | `/admin/services` | Add a service | pricing:edit | 2 |
| PATCH | `/admin/services/{serviceId}` | Edit a service (Body: name, description, is_active, sort_order; code and unit are fixed) | pricing:edit | 1 |
| PUT | `/admin/services/{serviceId}/options-schema` | Define wizard options | pricing:edit | 2 |
| PUT | `/admin/services/{serviceId}/languages` | Set supported language pairs (Body: pairs [{source, target or null}]); pairs not listed are deactivated, never deleted; 422 UNKNOWN_LANGUAGE | pricing:edit | 1 |
| GET | `/admin/languages` | List languages (Filter: active) (Lookup list, unpaginated: { results } with every item; no page, page_size, count, next or previous) | pricing:view | 1 |
| POST | `/admin/languages` | Add a language | pricing:edit | 2 |
| PATCH | `/admin/languages/{languageId}` | Activate, rename or order (Body: name, native_name, is_active, sort_order, text_direction) | pricing:edit | 1 |
| GET | `/admin/turnaround-options` | List options (Filters: service, active) (Lookup list, unpaginated: { results } with every item; no page, page_size, count, next or previous) | pricing:view | 1 |
| POST | `/admin/turnaround-options` | Add an option (Body: service, code, name, hours, price_multiplier 0–10, is_default, is_active); one default per service; 409 TURNAROUND_CODE_EXISTS | pricing:edit | 1 |
| PATCH | `/admin/turnaround-options/{id}` | Edit an option | pricing:edit | 1 |
| GET | `/admin/price-rules` | List price rules (Filters: service, currency, active) | pricing:view | 1 |
| POST | `/admin/price-rules` | Create a price rule (Body: service, source_language, target_language, currency MWK/USD, unit_price, min_charge, effective_from, effective_to, is_active); 409 PRICE_RULE_OVERLAP when an active rule for the same service, languages and currency covers the dates | pricing:edit | 1 |
| PATCH | `/admin/price-rules/{ruleId}` | Edit a price rule (Body: unit_price, min_charge, effective_from, effective_to, is_active); same overlap check | pricing:edit | 1 |
| DELETE | `/admin/price-rules/{ruleId}` | Deactivate a rule: never deletes; sets is_active false and ends a running rule today; returns deleted false, deactivated true | pricing:edit | 1 |
| GET | `/admin/price-modifiers` | List modifiers (Lookup list, unpaginated: { results } with every item; no page, page_size, count, next or previous) | pricing:view | 1 |
| POST | `/admin/price-modifiers` | Create a modifier (Body: code, name, service, modifier_type percent/fixed/fixed_per_unit, value, condition, is_active); percent −100 to 100, fixed amounts in MWK and not negative; 409 MODIFIER_CODE_EXISTS | pricing:edit | 1 |
| PATCH | `/admin/price-modifiers/{id}` | Edit a modifier (Body: name, value, condition, is_active) | pricing:edit | 1 |
| POST | `/admin/pricing/test` | Calculate a price for sample inputs: same body and same calculation as POST /public/estimates; writes nothing | pricing:view | 1 |
| GET | `/admin/exchange-rates` | Rate history (Filter: currency), newest first | pricing:view | 1 |
| POST | `/admin/exchange-rates` | Set a new rate (Body: base_currency, quote_currency, rate, effective_from): appends a row, never edits one; 422 RATE_IN_PAST | pricing:edit | 1 |
| GET | `/admin/tax-rates` | List tax rates | pricing:view | 2 |
| POST | `/admin/tax-rates` | Add a tax rate | pricing:edit | 2 |
| PATCH | `/admin/tax-rates/{id}` | Edit a tax rate | pricing:edit | 2 |
| GET | `/admin/promo-codes` | List promo codes | pricing:view | 2 |
| POST | `/admin/promo-codes` | Create a promo code | pricing:edit | 2 |
| PATCH | `/admin/promo-codes/{id}` | Edit a promo code | pricing:edit | 2 |
| GET | `/admin/bundles` | List prepaid bundles | pricing:view | 2 |
| POST | `/admin/bundles` | Create a bundle | pricing:edit | 2 |
| PATCH | `/admin/bundles/{id}` | Edit a bundle | pricing:edit | 2 |

### Finance

Staff can read with finance:view. Creating, sending and recording money, and confirming or rejecting payments and proofs, need finance:confirm_payment; voiding needs finance:refund. Every write is audited with before and after values. Amounts are decimal strings, never floating point. A staff confirmation goes through the same code as an online payment: when the invoice is paid, the project and its requests move from awaiting_payment to queued.

**Large amounts.** When the setting `finance.approval_threshold_minor` (minor units per currency, for example `{"MWK": 500000000, "USD": 300000}`) is set and the amount is above it, record-payment, payment confirm and proof accept need `current_password` in the body (403 REAUTH_REQUIRED). This re-confirms the acting staff member's own password; it is not a second approver. Without the setting there is no check.

| Method | Path | Description | Access | Phase |
|---|---|---|---|---|
| GET | `/admin/finance/summary` | Revenue, outstanding, proofs and payouts due, per currency (Query: from, to; default this month in Malawi time); payouts_due is null until Phase 2 | finance:view | 1 |
| GET | `/admin/invoices` | List invoices (Filters: status, currency, project, client) | finance:view | 1 |
| POST | `/admin/invoices` | Create an invoice manually, as a draft the client does not see (Body: project_id and either quote_id or currency + items); tax is computed by the server; 409 PROJECT_NOT_INVOICEABLE, QUOTE_NOT_ACCEPTED, QUOTE_ALREADY_INVOICED | finance:confirm_payment | 1 |
| GET | `/admin/invoices/{invoiceId}` | Invoice detail | finance:view | 1 |
| POST | `/admin/invoices/{invoiceId}/send` | Email or message the invoice: issues a draft (due date from invoices.due_days), checks the PDF builds, notifies the client with a link; sending again only notifies again; 409 INVOICE_NOT_SENDABLE | finance:confirm_payment | 1 |
| POST | `/admin/invoices/{invoiceId}/remind` | Send a payment reminder | finance:view | 2 |
| POST | `/admin/invoices/{invoiceId}/void` | Void an invoice (Body: reason): only with nothing paid; open payments are closed; the project stays awaiting_payment and needs a replacement invoice; 409 INVOICE_NOT_VOIDABLE, PROOF_PENDING | finance:refund | 1 |
| POST | `/admin/invoices/{invoiceId}/record-payment` | Record a cash or offline payment (Idempotency-Key header; Body: amount, method cash/bank_transfer, reference, received_at, current_password above the threshold); reference is trimmed and upper-cased; 409 DUPLICATE_PAYMENT_REFERENCE, 422 AMOUNT_EXCEEDS_BALANCE | finance:confirm_payment | 1 |
| GET | `/admin/payments` | List payments (Filters: status, method, currency, invoice) | finance:view | 1 |
| GET | `/admin/payments/{paymentId}` | Payment detail with gateway response | finance:view | 1 |
| POST | `/admin/payments/{paymentId}/confirm` | Confirm a manual payment: pending bank transfers only (409 PAYMENT_NOT_MANUAL for mobile money and card); confirming twice changes nothing (Body: note, current_password) | finance:confirm_payment | 1 |
| POST | `/admin/payments/{paymentId}/reject` | Reject a payment with a reason (Body: reason); the client is told | finance:confirm_payment | 1 |
| GET | `/admin/payment-proofs` | Proofs waiting for review (Filter: status, default pending) | finance:view | 1 |
| POST | `/admin/payment-proofs/{proofId}/accept` | Accept a proof and confirm the payment; accepting twice changes nothing (Body: current_password above the threshold) | finance:confirm_payment | 1 |
| POST | `/admin/payment-proofs/{proofId}/reject` | Reject a proof (Body: reason); the payment stays pending so the client can send a new proof | finance:confirm_payment | 1 |
| GET | `/admin/refunds` | List refunds | finance:view | 2 |
| POST | `/admin/payments/{paymentId}/refunds` | Request a refund | finance:refund | 2 |
| POST | `/admin/refunds/{refundId}/approve` | Approve a refund | finance:refund | 2 |
| POST | `/admin/refunds/{refundId}/reject` | Reject a refund | finance:refund | 2 |
| POST | `/admin/refunds/{refundId}/process` | Send the refund to the provider | finance:refund | 2 |
| GET | `/admin/payouts` | List linguist payouts | finance:view | 2 |
| GET | `/admin/payouts/due` | Approved tasks not yet paid, grouped by linguist | finance:payout | 2 |
| POST | `/admin/payouts` | Create a payout from selected tasks | finance:payout | 2 |
| GET | `/admin/payouts/{payoutId}` | Payout detail | finance:view | 2 |
| POST | `/admin/payouts/{payoutId}/approve` | Approve a payout | finance:payout | 2 |
| POST | `/admin/payouts/{payoutId}/mark-paid` | Record payment | finance:payout | 2 |
| GET | `/admin/payouts/{payoutId}/statement` | Download statement | finance:export | 2 |
| GET | `/admin/wallets` | List wallets | finance:view | 2 |
| POST | `/admin/wallets/{walletId}/adjust` | Adjust a wallet with a reason | finance:refund | 2 |
| GET | `/admin/finance/export` | Export payments or invoices as CSV | finance:export | 2 |

### Website content (CMS)

All routes need a staff account with the permission shown; responses are `Cache-Control: no-store`. Writes are limited to 120 a minute per user. Every write is audited with before and after values.

**Draft and published.** Pages and case studies are edited as drafts. Publish stores a snapshot (`content_versions`) and the public API serves the newest snapshot, so draft edits never show until the next publish. Pages published before snapshots existed are served from their rows. Partners, testimonials, team members and FAQs have no draft: their visible, public or published flag is live. Public content responses are cached for up to 5 minutes (`Cache-Control: public, max-age=300`; prices 60 s), so a publish or unpublish can take up to 5 minutes to show everywhere.

**Content blocks.** Section `content` is `{ heading?, subheading?, blocks[] }`, and every visible text is `{ "en": "...", "ny": "..." }` (Chichewa optional; the public API falls back to English; publish lists the gaps in `missing_translations`). Text is plain: anything that looks like an HTML tag is refused, and nothing is ever rendered as HTML. Unknown block types and unknown keys are refused. Allowed blocks (at most 100 a section):

| type | fields |
|---|---|
| heading | level (2, 3 or 4), text |
| paragraph | text |
| list | style (bullet or number), items[] (at most 50) |
| link | text, href |
| image | file_id, alt (required), caption? |
| button | text, href, style (primary or secondary) |

`href` may be `https://` with a host, `mailto:`, `tel:`, a site path `/...` (not `//`) or `#anchor`. `javascript:`, `data:`, `http:` and anything else are refused. Section types: hero, content, cta, contact, services, stats, faq, portfolio, testimonials, partners, team, voices. Slugs are lowercase letters, digits and hyphens; reserved words (admin, api, auth, login, dashboard, me, work, public, portal, partner, portfolio, voices, blog, legal, support and others) are refused.

**Media.** Images and documents are uploaded with `POST /admin/cms/media` and stored under the `site/` storage prefix, which is the only prefix ever linked publicly. Uploads from anonymous public forms use a different prefix and can never be placed on the website. Links use `PUBLIC_MEDIA_BASE_URL` (a CDN or public bucket for `site/`) when it is set; otherwise they are 7-day signed links. Content may only reference website media that has not failed the virus check (422 MEDIA_NOT_USABLE), and images need alt text where used.

> **Before launch: add a virus scanner.** No scanner is connected yet. Uploaded files stay `scan_status: pending` and are allowed on the website; only files marked infected or failed are refused. A scanner (for example ClamAV run as a background job) must be added before launch (`TODO(launch)` in `cms.service.ts`).

**Consent.** A case study is published only with the client's consent (`consent_status` approved, or anonymised, which hides the client name; `consent_note` records how). A testimonial or partner is visible only with consent, and the public API also shows only consented testimonials. Consent records are append-only; recording or withdrawing consent is audited with who and when.

**Delete.** Nothing that was ever public is hard-deleted. Case studies are archived. Partners, testimonials, team members and FAQs are hidden if they were ever visible (checked in the audit log), otherwise deleted. Pages are taken offline with unpublish.

| Method | Path | Description | Access | Phase |
|---|---|---|---|---|
| GET | `/admin/cms/pages` | List pages (Filters: status, page_type, q on slug and English title; sort updated_at (default newest), created_at, slug) | content:view | 1 |
| POST | `/admin/cms/pages` | Create a draft page (Body: slug, page_type, title, seo, sections; at most 50 sections, 256 KB). 409 SLUG_TAKEN; 422 MEDIA_NOT_USABLE; 413 PAYLOAD_TOO_LARGE | content:edit | 1 |
| GET | `/admin/cms/pages/{pageId}` | The draft with sections, the published version, has_unpublished_changes and missing_translations | content:view | 1 |
| PATCH | `/admin/cms/pages/{pageId}` | Edit title, SEO, page type or slug (draft only until publish; the slug is live). Changing a published slug needs a reason; the old slug is audited (page.slug_change). 409 SLUG_TAKEN | content:edit | 1 |
| PUT | `/admin/cms/pages/{pageId}/sections` | Replace the draft section list in one go (Body: sections [{ id?, section_type, content, is_visible }]): order is list order, sections without id are added, unlisted ones removed. 422 UNKNOWN_SECTION, MEDIA_NOT_USABLE; 413 PAYLOAD_TOO_LARGE | content:edit | 1 |
| PATCH | `/admin/cms/sections/{sectionId}` | Edit one section's type, content or visibility (draft only). Returns { section, page } | content:edit | 1 |
| POST | `/admin/cms/pages/{pageId}/publish` | Snapshot the draft and serve it publicly (Body: optional note). Missing Chichewa is allowed and listed in missing_translations. Returns { page, version_no, missing_translations } | content:publish | 1 |
| POST | `/admin/cms/pages/{pageId}/unpublish` | Take a page offline (status archived; public 404). Snapshots kept. Body: optional reason | content:publish | 1 |
| GET | `/admin/cms/pages/{pageId}/versions` | Version history | content:view | 2 |
| POST | `/admin/cms/versions/{versionId}/restore` | Restore a version as a draft | content:edit | 2 |
| GET | `/admin/cms/pages/{pageId}/preview` | The draft rendered as the public page would show it (Query: device desktop or mobile; Accept-Language applies). Staff only, no-store, X-Robots-Tag noindex | content:view | 1 |
| POST | `/admin/cms/media` | Upload website media, multipart field "file": png, jpg, webp up to 5 MB, pdf up to 10 MB; no SVG; content must match the extension. Stored under site/. 415 UNSUPPORTED_FILE_TYPE, FILE_CONTENT_MISMATCH; 413 FILE_TOO_LARGE | content:edit | 1 |
| GET | `/admin/cms/portfolio` | List case studies (Filters: status, consent_status, service, featured, q on slug, title and client name; sort sort_order (default), updated_at, created_at, slug) | content:view | 1 |
| POST | `/admin/cms/portfolio` | Create a draft case study (Body: slug, title, summary, body { blocks, cover_alt }, service, sector, languages, client_name, year, cover_file_id, project_id, is_featured, sort_order, consent_status, consent_note). A cover needs body.cover_alt; approved or anonymised needs consent_note. 409 SLUG_TAKEN; 422 UNKNOWN_SERVICE, UNKNOWN_LANGUAGE, UNKNOWN_PROJECT, MEDIA_NOT_USABLE | content:edit | 1 |
| PATCH | `/admin/cms/portfolio/{itemId}` | Edit a case study. Text, client name, year and cover go public only on publish; consent, filters, featured and order are live. A published slug change needs a reason (audited) | content:edit | 1 |
| POST | `/admin/cms/portfolio/{itemId}/publish` | Publish (snapshot). Needs consent_status approved or anonymised (client name then hidden): 422 CONSENT_REQUIRED | content:publish | 1 |
| DELETE | `/admin/cms/portfolio/{itemId}` | Archive an item that was ever published (row and snapshots kept); delete a never-published draft. Returns { deleted, archived } | content:edit | 1 |
| GET | `/admin/cms/partners` | List partners (Filters: visible; sort sort_order, created_at, updated_at) | content:view | 1 |
| POST | `/admin/cms/partners` | Add a partner, hidden by default (Body: name, logo_file_id, website_url (https), partner_type, is_visible, sort_order, consent_recorded, consent_note). Visible needs recorded consent: 422 CONSENT_REQUIRED | content:edit | 1 |
| PATCH | `/admin/cms/partners/{id}` | Edit a partner (same fields; consent_recorded false withdraws consent and hides) | content:edit | 1 |
| DELETE | `/admin/cms/partners/{id}` | Remove: hidden if ever visible, otherwise deleted. Returns { deleted, hidden } | content:edit | 1 |
| GET | `/admin/cms/testimonials` | List testimonials (Filters: visible; sort sort_order, created_at, updated_at); has_consent shown | content:view | 1 |
| POST | `/admin/cms/testimonials` | Add a testimonial, hidden by default (Body: author_name, author_role, organisation_name, quote, rating 1-5, avatar_file_id, portfolio_item_id, consent_record_id or consent { user_id of a client, note }, is_visible, sort_order). Visible needs consent: 422 CONSENT_REQUIRED, INVALID_CONSENT_RECORD, INVALID_CONSENT_USER, UNKNOWN_PORTFOLIO_ITEM | content:edit | 1 |
| PATCH | `/admin/cms/testimonials/{id}` | Edit a testimonial (same fields and consent rules) | content:edit | 1 |
| DELETE | `/admin/cms/testimonials/{id}` | Remove: hidden if ever visible, otherwise deleted | content:edit | 1 |
| GET | `/admin/cms/faqs` | List FAQs (Filters: category, published, q on the English question; sort sort_order, created_at, updated_at) | content:view | 1 |
| POST | `/admin/cms/faqs` | Add a FAQ (Body: category, question, answer, is_published (default false), sort_order); public as soon as published | content:edit | 1 |
| PATCH | `/admin/cms/faqs/{id}` | Edit a FAQ | content:edit | 1 |
| PUT | `/admin/cms/faqs/order` | Reorder in one transaction (Body: category, ids): ids must be exactly the FAQs of the category, each once. 422 FAQ_SET_MISMATCH { missing, unknown } | content:edit | 1 |
| DELETE | `/admin/cms/faqs/{id}` | Remove: hidden if ever published, otherwise deleted | content:edit | 1 |
| GET | `/admin/cms/blog` | List posts | content:view | 2 |
| POST | `/admin/cms/blog` | Create a post | content:edit | 2 |
| PATCH | `/admin/cms/blog/{postId}` | Edit a post | content:edit | 2 |
| POST | `/admin/cms/blog/{postId}/publish` | Publish a post | content:publish | 2 |
| DELETE | `/admin/cms/blog/{postId}` | Archive a post | content:edit | 2 |
| GET | `/admin/cms/team` | List team members (Filters: public; sort sort_order, created_at, updated_at) | content:view | 1 |
| POST | `/admin/cms/team` | Add a team member, not public by default (Body: user_id, name, role_title, bio, photo_file_id, is_public, sort_order). 422 UNKNOWN_USER, MEDIA_NOT_USABLE | content:edit | 1 |
| PATCH | `/admin/cms/team/{id}` | Edit a team member | content:edit | 1 |
| DELETE | `/admin/cms/team/{id}` | Remove: hidden if ever public, otherwise deleted | content:edit | 1 |
| PUT | `/admin/cms/stats` | Set manual headline statistics in one transaction (Body: stats [{ key, label, value }]; value 0 or more, 2 decimals; a new key needs a label). 409 STAT_IS_AUTOMATIC | content:edit | 1 |

### Support inbox, enquiries and conversations

Scope "own" (and "team", which is own for now) means tickets and enquiries assigned to you, and conversations of your projects or of tickets assigned to you. A ticket's thread is its support conversation. Staff messages go through the same messaging code as client messages: participants, unread counts, the `new_message` notification (email at most once per conversation every 15 minutes) and the closed-ticket rule (409 TICKET_CLOSED) behave the same. **Internal notes** (`message_type` internal) are staff only: never in client endpoints, previews, unread counts or notifications, and they send no notification. The first public staff reply sets `first_responded_at` and moves an open ticket to in_progress; `resolved_at` is set by resolve and cleared when a client reply reopens the ticket. Support conversations take no attachments yet; on project conversations staff may attach only their own finished uploads of that project. Enquiry text is untrusted public input: returned as plain text (`message_format: "text"`), never interpreted as HTML. Every write is audited.

| Method | Path | Description | Access | Phase |
|---|---|---|---|---|
| GET | `/admin/support/tickets` | List tickets (Filters: status, priority, category, assignee = id, me or none, from, to, q on reference, subject, client name or email; sort created_at, updated_at, priority, status) | support:view | 1 |
| GET | `/admin/support/tickets/{ticketId}` | Ticket with client, assignee, linked project and the whole thread, internal notes included and flagged `internal` | support:view | 1 |
| POST | `/admin/support/tickets/{ticketId}/reply` | Reply to the client (Body: body); notifies the client (new_message, throttled); first reply sets first_responded_at; 409 TICKET_CLOSED | support:reply | 1 |
| POST | `/admin/support/tickets/{ticketId}/note` | Add an internal note (Body: body); staff only, no notification | support:reply | 1 |
| PATCH | `/admin/support/tickets/{ticketId}` | Change status (open, in_progress, waiting, closed), priority or category (Body: status, priority, category, reason); status history kept; 409 TICKET_CLOSED | support:reply | 1 |
| POST | `/admin/support/tickets/{ticketId}/assign` | Assign a ticket (Body: assignee_id or null) to active staff with support:view (422 INVALID_ASSIGNEE); the assignee joins the conversation | support:assign | 1 |
| POST | `/admin/support/tickets/{ticketId}/resolve` | Mark resolved (Body: optional closing message, posted as a reply); a client reply reopens it | support:reply | 1 |
| GET | `/admin/enquiries` | Website enquiries and leads (Filters: status, enquiry_type, assignee, from, to, q on name, email, phone, subject); text returned as plain text | support:view | 1 |
| GET | `/admin/enquiries/{enquiryId}` | One enquiry, shaped as a list item; same support:view scope as the list (own: assigned to you); 404 NOT_FOUND when not visible | support:view | 1 |
| PATCH | `/admin/enquiries/{enquiryId}` | Update status or assignee, or add an internal note (Body: status new/contacted/closed/spam, assigned_to, note); 409 ENQUIRY_CONVERTED | support:reply | 1 |
| POST | `/admin/enquiries/{enquiryId}/convert` | Convert to a client and project (Body: title, currency, language): links the existing client with the same email (any case) or phone, else creates an invited client and sends the invitation; creates a draft project; 409 ENQUIRY_ALREADY_CONVERTED, ENQUIRY_NOT_CONVERTIBLE, NOT_A_CLIENT, CONTACT_MATCHES_TWO_USERS | requests:create | 1 |
| GET | `/admin/newsletter/subscribers` | Subscribers | support:view | 2 |
| GET | `/admin/conversations` | All project and support conversations in scope (Filters: type, project, assignee, needs_reply, unread, q); each with last message, needs_reply and your unread count | support:view | 1 |
| POST | `/admin/conversations/{conversationId}/messages` | Message the client or add an internal note (Body: body, file_ids, reply_to_id, internal); on a support conversation it counts as a ticket reply | support:reply | 1 |

### Notifications and templates

**Notification templates (Prompt B10).** A template is the current (highest) version of one event, channel (email, sms, in_app) and language (en, ny). Placeholders are `{{name}}` only (lower-case letters, digits and _; spaces inside the braces allowed; no logic or filters); a variable the event does not offer, a missing required one (the link of verify_email, password_reset and invitation, on email and SMS) or a stray `{{` is refused with 422 TEMPLATE_INVALID. Values are HTML-escaped in email bodies; subjects, SMS and in-app texts are plain text. Email bodies may use only p, br, strong, b, em, i, u, a (href: https, http, mailto or one placeholder), ul, ol, li, h1 to h3, blockquote and hr; no attributes except href. Limits: email subject 200 and body 20,000 characters; in-app title 200 and body 1,000; SMS 480 characters of template text and, with sample values filled in, at most 3 parts (GSM-7: 160 in one SMS, 153 per part; any other character makes it UCS-2: 70 and 67). Editing raises version, which is also the concurrency token. Inactive: not used in that language (Chichewa falls back to English; an inactive English template sends nothing on that channel); the English email and SMS of account messages cannot be switched off. Chichewa text is only ever typed by staff. Every change is kept in the history and audited (notification_template.create, update, reset, test). Running the template seed again never overwrites a template staff created or edited.

| Method | Path | Description | Access | Phase |
|---|---|---|---|---|
| GET | `/admin/notification-templates` | Current template of each event, channel (email, sms, in_app) and language (en, ny) (Filters: event, channel, language, is_active, q on event, subject and body). Each: id, event, channel, language, subject (null for sms), body, is_active, version, updated_at, updated_by { id, full_name } or null, is_edited, has_default, variables [{ name, required, description, sample }] (Lookup list, unpaginated: { results } with every item; no page, page_size, count, next or previous) (Built ahead in Prompt B10; was Phase 2) | settings:view | 1 |
| GET | `/admin/notification-templates/events` | For each event: audience, account, title and variables [{ name, required, description, sample }]; also the placeholder syntax ({{name}}), formats, length limits, SMS limits and the allowed email HTML (Lookup list, unpaginated: { results } with every item; no page, page_size, count, next or previous) | settings:view | 1 |
| GET | `/admin/notification-templates/{id}` | One current template (404 for an older version) | settings:view | 1 |
| POST | `/admin/notification-templates` | Add a language version that does not exist yet, e.g. the first Chichewa one (Body: event, channel, language, subject, body, is_active); 409 TEMPLATE_EXISTS (details.id); 422 TEMPLATE_INVALID (details.issues) (Built ahead in Prompt B10; was Phase 2) | settings:edit | 1 |
| PATCH | `/admin/notification-templates/{id}` | Edit subject (email subject or in-app title; none for SMS), body and is_active (Body: subject, body, is_active, version: the version you edited); 409 VERSION_CONFLICT (details.current_version); 422 TEMPLATE_INVALID with details.issues [{ path, code, message }] for unknown or missing variables, lengths, SMS parts, unsafe HTML, or switching off an English account message (Built ahead in Prompt B10; was Phase 2) | settings:edit | 1 |
| POST | `/admin/notification-templates/preview` | Render unsaved text with sample values only, never customer data (Body: event, channel, language, subject, body) → { subject, body, text (email plain text), sms { encoding, characters, parts } or null }; 422 TEMPLATE_INVALID | settings:view | 1 |
| POST | `/admin/notification-templates/{id}/test` | Send the saved template with sample values to your own verified email or phone through the normal provider (in_app: a notification in your own panel) → { sent, channel, to (masked) }; 409 NO_EMAIL or NO_PHONE; 502 SEND_FAILED; rate limited (5 per 10 minutes); audited (Built ahead in Prompt B10; was Phase 2) | settings:edit | 1 |
| POST | `/admin/notification-templates/{id}/reset` | Restore the English default text and switch it on (Body: version, optional); 409 NO_DEFAULT for Chichewa and templates without a default; 409 VERSION_CONFLICT | settings:edit | 1 |
| GET | `/admin/notification-templates/{id}/versions` | History, newest first: version, action (original, create, edit, reset, seed), subject, body, is_active, changed_fields, changed_by { id, full_name } or null, changed_at | settings:view | 1 |
| GET | `/admin/notification-deliveries` | Delivery log | settings:view | 2 |
| POST | `/admin/notification-deliveries/{id}/retry` | Retry a failed delivery | settings:edit | 2 |

### Glossaries, style guides and translation memory

| Method | Path | Description | Access | Phase |
|---|---|---|---|---|
| GET | `/admin/glossaries` | List glossaries | tasks:view | 2 |
| POST | `/admin/glossaries` | Create a glossary | tasks:edit | 2 |
| GET | `/admin/glossaries/{glossaryId}/terms` | List terms | tasks:view | 2 |
| POST | `/admin/glossaries/{glossaryId}/terms` | Add or import terms | tasks:edit | 2 |
| PATCH | `/admin/glossary-terms/{termId}` | Edit a term | tasks:edit | 2 |
| DELETE | `/admin/glossary-terms/{termId}` | Remove a term | tasks:edit | 2 |
| GET | `/admin/style-guides` | List style guides | tasks:view | 2 |
| POST | `/admin/style-guides` | Create a style guide | tasks:edit | 2 |
| PATCH | `/admin/style-guides/{guideId}` | Edit a style guide | tasks:edit | 2 |
| GET | `/admin/translation-memory` | Search memory | tasks:view | 2 |
| POST | `/admin/translation-memory/import` | Import a memory file | tasks:edit | 2 |
| DELETE | `/admin/translation-memory/{entryId}` | Remove an entry | tasks:edit | 2 |

### Reports

**Admin reports (Prompt B11)** answer only staff holding **reports:view with scope all** (granted to super_admin and admin; officers, moderators and linguists do not hold it: 403 PERMISSION_DENIED, also for a narrower scope, with details { permission, scope, required_scope: "all" }). GET /admin/reports lists the reports; GET /admin/reports/{key} runs one. **Parameters** (all optional; a parameter the report does not list answers 400 REPORT_PARAMETER_NOT_SUPPORTED with details { parameter, ... }, an unknown one 400 VALIDATION_ERROR): from and to (YYYY-MM-DD, whole days in Malawi time (Africa/Blantyre, UTC+2), inclusive; default the last 30 days, today included; at most 24 months, else 400 REPORT_RANGE_TOO_LONG with details { max_months, latest_to }); group_by (the report's options; default in the catalogue); table (the report's tables; default the first); filters service (code), source_language and target_language (codes), organisation (id), linguist (id), status (the report's status_values), currency (MWK or USD); page and page_size (max 100, default 20) for the table; format=csv for a download. **Response** { key, title, group, from, to, time_zone, uses_range (false: a snapshot of now; from and to do not change it), generated_at, group_by, table, filters (as given), currency_notes [text], summary [{ key, label, value, unit, currency? }], series [{ key, label, unit, currency?, points [{ x (period start, YYYY-MM-DD), y }] }], columns [{ key, label, type (text, count, number, percent, hours, money, date, datetime, boolean), currency? }], rows [{ <column key>: value, key (group key: a period, code, linguist id, "organisation:<id>" or "client:<id>"), ... }], pagination { count, page, page_size, next, previous } }. **Money** is a decimal string with 2 places and is never added across currencies: summary items and series carry unit and currency (MWK and USD are separate items and separate series), table rows a currency column or a column currency. Percentages have 1 decimal (null when there is nothing to divide by), hours 2. Every period of the range appears in time groups, with zeros. Weeks start on Monday. Nothing is cached (Cache-Control: no-store). Names appear only where a report needs them (linguist names in linguist reports, organisation or client names in finance and top clients); never phone numbers, emails or file contents. Labels are in English for both languages (staff tool). **CSV** (format=csv): UTF-8 with a byte order mark, CRLF lines, a header row with the same labels as the JSON columns, then every row of the chosen table (page and page_size do not apply), datetimes in ISO with +02:00, dates YYYY-MM-DD; text cells starting with = + - @, a tab or a carriage return are prefixed with an apostrophe (formula injection). File name report-<key>-<from>-<to>.csv (report-<key>-<table>-<from>-<to>.csv for a table other than the first); header X-Report-Rows. At most 100000 rows (422 REPORT_TOO_LARGE with details { rows, max_rows }). Every export is audited as report.export (who, report, table, group_by, range, filters, rows).

**Definitions** (the same as the dashboard and lists): *open request* status not delivered, completed or cancelled; *late request* delivered (first delivery) after due_at, or open with due_at already past; *at risk* open with due_at within the next 24 hours; *open task* status queued, in_progress, submitted or returned; *stage* intake = intake_check, work = transcribe, translate, subtitle_timing, script_check, record, edit_audio, proofread = proofread, review = qa_review, delivery = deliver; *linguist task* any type but intake_check, qa_review and deliver; *unpaid invoice* status issued, partially_paid or overdue, balance = total - amount_paid; *overdue invoice* unpaid with status overdue or due_at before today (ageing by days past due_at: 0-30, 31-60, 61+; no due_at counts as 0-30); *invoiced* invoices issued in the range, not draft or void; *paid* payments confirmed in the range; *request population* requests of projects that are not deleted and not draft (as on the dashboard: requests of a draft project, and its tasks, deliveries, reviews, quotes, invoices and payments, count nowhere in the reports or the dashboard figures, Prompt B11b; drafts still appear in the lists and in the dashboard's projects_by_status). Per report:
- **requests-overview** (Operations): requests created in the range; open, delivered (delivered or completed), cancelled; value = line totals per currency. group_by day, week, month, status, service, language_pair. Filters service, languages, organisation, status (request status), currency.
- **turnaround** (Operations): requests whose first delivery (earliest deliverables.delivered_at) is in the range; average and median hours from the project's submitted_at (the request's created_at when the project has none) to first delivery; on time = first delivery on or before due_at (rate over those with a due_at). Summary also counts open requests past due and at risk now. table late: late deliveries in the range, then open requests past due and at risk now (any creation date; hours_past_due negative = hours left). group_by service, language_pair, day, week, month.
- **queue-by-stage** (Operations, snapshot): open tasks now per stage or task type, unassigned, queued, in progress, awaiting review (submitted), returned, oldest age in hours since created_at and its reference. Filters service, languages, organisation, linguist.
- **revenue** (Finance): per currency invoiced and paid in the range; summary outstanding and overdue now (all unpaid invoices, as in GET /admin/finance/summary) with ageing; rows outstanding and overdue = the current balance of the invoices issued in that row. group_by month, week, day, organisation (invoices without one per client, client_type individual), service (invoice lines before discount and tax per service of the line's request, "Other" without one; paid, outstanding and overdue empty: payments cannot be split by service). Filters currency, organisation, service.
- **payments** (Finance): payments initiated in the range; outcome paid = confirmed or refunded, failed = failed or rejected, cancelled, expired, pending = initiated or pending; success rate = paid / (paid + failed + cancelled + expired). group_by payment_method, provider ("none" = manual), day, week, month. Filters currency, organisation, status (outcome).
- **client-balances** (Finance, snapshot): unpaid balance per organisation (or client) and currency, overdue, unpaid invoices, oldest unpaid invoice (earliest issued) with its dates, most days overdue. Filters currency, organisation.
- **linguist-pay** (Linguists): linguist tasks approved in the range (status approved); earned = pay_amount in the task's currency; paid = their payout items in a payout with status paid; owed = earned - paid; no_pay_rate = completed without pay_rate (the NO_PAY_RATE task warning). table no_pay_rate lists them with fix PATCH /admin/tasks/{taskId}. group_by linguist, task_type, day, week, month. Filters linguist, service, currency.
- **linguist-workload** (Linguists): per linguist or task type: open tasks now; completed (approved in the range); average hours from started_at (else assigned_at) to the last submitted_at; return rate = reviews in the range that returned the work / reviews approved or returned; late rate = completed tasks last submitted after due_at / completed with a due_at. Filters linguist, service.
- **quality-reviews** (Quality): review decisions made in the range; return rate = returned / (approved + returned); reassigned apart; average round of the approving reviews; average accuracy score. table return_reasons: the reviewer's reason grouped by text (case and spaces ignored), most frequent first, with its share of returns. group_by service, task_type, linguist (the task's assignee). Filters service, linguist.
- **revisions** (Quality): client revision requests created in the range; accepted = in_progress or resolved, declined = rejected, open; billable; average hours to resolved_at (redelivery for accepted, the decision for declined). group_by service, reason_type, day, week, month. Filters service, organisation.
- **customers** (Customers): new clients (client accounts created), active clients (submitted a project in the range), repeat clients (active with two or more submitted projects up to the end of the range); enquiries received (not spam) and converted (status converted or a linked project), conversion rate; tickets opened (created), closed (resolved_at in the range), median hours to first response (tickets opened in the range). group_by month, week, day. table top_clients: payments confirmed in the range per organisation (or client) and currency, biggest first (filter currency applies to this table only).
- **delivery** (Delivery): deliveries = a request's deliverables published together (same delivered_at) in the range; files per delivery; hours from the request's last task approval before the delivery (deliver steps excluded) to the delivery; hours from delivery to client approval; deliveries that needed a revision (a revision request on one of their files). group_by service, day, week, month. Filters service, languages, organisation.
- **system-health** (System): emails, SMS and WhatsApp created in the range, sent (sent or delivered) and failed (failed or bounced) per event; payment webhooks received, processed, failed, ignored per provider; uploaded files created in the range by scan status (pending, clean, infected, failed) with the oldest pending age measured now over every pending file; background job failures still kept by pg-boss (1 to 24 hours; null when its tables do not exist yet); maintenance mode changes (audit maintenance.enable, maintenance.disable, maintenance.update). Tables notifications, webhooks, files, jobs, maintenance. No filters.

| Method | Path | Description | Access | Phase |
|---|---|---|---|---|
| GET | `/admin/reports` | The report catalogue (Lookup list, unpaginated: { results } with every item; no page, page_size, count, next or previous): { results [{ key, title, group, description, uses_range, filters, status_values, group_by { options, default } or null, tables [{ key, title, uses_group_by }], definitions [{ term, meaning }] }], time_zone, default_range_days, max_range_months, max_csv_rows } (Prompt B11) | reports:view | 1 |
| GET | `/admin/reports/{key}` | Run a report: summary, series, columns and a page of rows, or format=csv for the whole table as a download (audited as report.export). Keys requests-overview, turnaround, queue-by-stage, revenue, payments, client-balances, linguist-pay, linguist-workload, quality-reviews, revisions, customers, delivery, system-health; parameters and definitions above. 404 NOT_FOUND (details.reason REPORT_NOT_FOUND); 400 REPORT_PARAMETER_NOT_SUPPORTED, REPORT_RANGE_TOO_LONG, VALIDATION_ERROR; 422 REPORT_TOO_LARGE (CSV over 100000 rows) (Prompt B11; replaces the planned Phase 2 overview, revenue, services, turnaround, quality, clients and linguists reports) | reports:view | 1 |
| POST | `/admin/reports/exports` | Create a CSV or PDF export | reports:export | 2 |
| GET | `/admin/reports/exports/{exportId}` | Export status and download link | reports:export | 2 |

### Files

| Method | Path | Description | Access | Phase |
|---|---|---|---|---|
| POST | `/admin/files/{fileId}/rescan` | Scan the file for viruses again (Sets scan_status pending and queues the scan-file job; answers 202 with the file. Any scan status may be rescanned. 404 for a file the staff member may not download; 409 FILE_NOT_READY while the upload is unfinished or the file is deleted. Audited as file.rescan with before and after) | files:download | 1 |

### Audit, settings, compliance and utilities

**Audit log** is read only forever: no route changes or deletes an entry. Values were redacted when written and are redacted again on read (keys such as password, token, secret, hash, api_key; values that look like JWTs, bearer tokens, private keys or provider keys). There is no request id column, so there is no request id filter.

**Settings** come from a registry (`src/config/settings-registry.ts`): each key has a type, a schema, a default, a description and a group. Unknown keys are 400 UNKNOWN_SETTING; values are checked against the key's schema (400 VALIDATION_ERROR). A change is audited with before and after values and clears the settings cache (other API processes see it within 60 s). `payments.bank_details` needs `current_password` and every active super admin is told (in-app and email, template `critical_setting_changed`); its value is shown and audited in full so a change can be checked. Keys marked `sensitive` (none yet) would be masked in responses and audit and need the password.

**Integrations: secrets live only in environment variables.** The database keeps only non-secret choices (`enabled`, `mode`, `config`, last test) in the setting `integrations.<provider>`; responses list which variables are set, never their values. In Phase 1 the adapters still choose themselves from the environment; the stored mode is shown next to the effective one. Switching to live needs a super admin and `current_password`, and is refused with **503 PROVIDER_NOT_CONFIGURED** (details.missing lists unset variables) when the environment or the code cannot run the provider live.

| Provider | Environment variables (secrets in bold) | Live possible today |
|---|---|---|
| payment | PAYMENT_PROVIDER_MODE (sandbox uses the simulator) | No: no live adapter yet |
| email | EMAIL_PROVIDER, SMTP_HOST, SMTP_PORT, **SMTP_USER**, **SMTP_PASSWORD**, SMTP_SECURE, MAIL_FROM, MAIL_FROM_NAME | Yes, when EMAIL_PROVIDER=smtp (docs/Email_Setup.md) |
| sms | SMS_PROVIDER, **SMS_API_KEY**, SMS_SENDER_ID | No: no live adapter yet (Phase 2) |
| whatsapp | WHATSAPP_API_URL, **WHATSAPP_ACCESS_TOKEN**, WHATSAPP_PHONE_NUMBER_ID | No: no live adapter yet (Phase 2) |
| storage | STORAGE_DRIVER, S3_ENDPOINT, S3_REGION, S3_BUCKET, **S3_ACCESS_KEY**, **S3_SECRET_KEY** (local driver: **STORAGE_SIGNING_SECRET**) | Yes, when STORAGE_DRIVER=s3 |

| Method | Path | Description | Access | Phase |
|---|---|---|---|---|
**Maintenance mode (Prompt B10)** is stored in the settings maintenance.enabled, maintenance.message_en, maintenance.message_ny, maintenance.ends_at and maintenance.allow_admin_sign_in (listed by GET /admin/settings; only POST /admin/maintenance-mode changes them: PUT /admin/settings answers 422 SETTING_NOT_ALLOWED). No row means off; the seed never turns it on. While it is on, every request answers **503 MAINTENANCE_MODE** with a Retry-After header (seconds to ends_at, else 300), Cache-Control no-store and details { message (request language), ends_at }, except: GET /health, /health/ready and /version, GET /public/maintenance, GET /public/config, every /webhooks route (payment callbacks are still verified and processed), POST /auth/refresh and /auth/logout, and signed-in staff who may still work. **Who may work:** staff with the super_admin role, always (by default only they hold settings:edit, so they can always switch it off), and staff with the admin role while allow_admin_sign_in is true (the default); everyone else gets the 503, including clients, linguists (all /work routes) and other staff roles. POST /auth/login and /auth/google check this after the password: allowed staff get a session, everyone else the 503 (a wrong password is still 401). A request with an invalid or expired token is still 401, so apps can refresh. Background jobs (virus scans, email and SMS, payment polling) keep running. A change applies at once in the API process that made it and within 5 seconds in others.

| GET | `/admin/audit-logs` | Search the audit log, newest first (Filters: actor, action prefix, entity_type, entity_id, from, to in Malawi time); scope own shows your own actions | audit:view | 1 |
| GET | `/admin/audit-logs/{logId}` | One entry with before and after values, secrets redacted again on read | audit:view | 1 |
| GET | `/admin/audit-logs/export` | Export as CSV | audit:view | 2 |
| GET | `/admin/settings` | All registered settings by group, with value or default, who changed it last, and per-service patterns | settings:view | 1 |
| PUT | `/admin/settings/{key}` | Change a setting (Body: value, current_password when the key needs it); 400 UNKNOWN_SETTING, VALIDATION_ERROR; 403 REAUTH_REQUIRED; 422 UNKNOWN_SERVICE | settings:edit | 1 |
| GET | `/admin/integrations` | Integration status for payment, sms, whatsapp, email and storage: stored choice, effective adapter and mode, which variables are set (never values), last test (Lookup list, unpaginated: { results } with every item; no page, page_size, count, next or previous) | settings:view | 1 |
| PUT | `/admin/integrations/{provider}` | Configure an integration (Body: enabled, mode, non-secret config); live needs a super admin and current_password; 503 PROVIDER_NOT_CONFIGURED | settings:edit | 1 |
| POST | `/admin/integrations/{provider}/test` | Test connection safely: email or message only to you, never a payment; result stored and audited (200 with ok false when it fails; 409 NO_EMAIL or NO_PHONE) | settings:edit | 1 |
| POST | `/admin/maintenance-mode` | Switch maintenance mode on or off and set its message and end time (Body: enabled, message { en, ny } (at most 1000 characters each; empty clears), ends_at (future ISO date and time, or null), allow_admin_sign_in; a field left out keeps its value) → the status as GET /public/maintenance plus updated_by, switched_at and switched_by; audited as maintenance.enable, maintenance.disable or maintenance.update (Built ahead in Prompt B10; was Phase 2) | settings:edit | 1 |
| GET | `/admin/legal-documents` | List legal document versions | settings:view | 2 |
| POST | `/admin/legal-documents` | Add a new version | settings:edit | 2 |
| POST | `/admin/legal-documents/{id}/make-current` | Make a version current | settings:edit | 2 |
| GET | `/admin/data-requests` | Privacy requests | users:view | 2 |
| PATCH | `/admin/data-requests/{id}` | Update or complete a request | users:edit | 2 |
| GET | `/admin/tags` | List tags | requests:view | 1 |
| POST | `/admin/tags` | Create a tag | requests:edit | 1 |
| POST | `/admin/{entityType}/{entityId}/tags` | Attach a tag | requests:edit | 1 |
| DELETE | `/admin/{entityType}/{entityId}/tags/{tagId}` | Detach a tag | requests:edit | 1 |
| GET | `/admin/{entityType}/{entityId}/notes` | Internal notes | requests:view | 1 |
| POST | `/admin/{entityType}/{entityId}/notes` | Add an internal note | requests:edit | 1 |
| GET | `/admin/saved-views` | My saved filters | requests:view | 2 |
| POST | `/admin/saved-views` | Save a filter | requests:view | 2 |
| DELETE | `/admin/saved-views/{viewId}` | Delete a saved filter | requests:view | 2 |

### AI administration

| Method | Path | Description | Access | Phase |
|---|---|---|---|---|
| GET | `/admin/ai/datasets` | List datasets | settings:view | 3 |
| POST | `/admin/ai/datasets` | Create a dataset | settings:edit | 3 |
| GET | `/admin/ai/datasets/{datasetId}` | Dataset detail and statistics | settings:view | 3 |
| POST | `/admin/ai/datasets/{datasetId}/build` | Add eligible consented items | settings:edit | 3 |
| GET | `/admin/ai/datasets/{datasetId}/items` | List items | settings:view | 3 |
| PATCH | `/admin/ai/dataset-items/{itemId}` | Exclude or restore an item | settings:edit | 3 |
| GET | `/admin/ai/models` | List models and metrics | settings:view | 3 |
| POST | `/admin/ai/models` | Register a model | settings:edit | 3 |
| POST | `/admin/ai/models/{modelId}/deploy` | Deploy or retire a model | settings:edit | 3 |
| GET | `/admin/ai/jobs` | AI job history | settings:view | 3 |
| GET | `/admin/ai/metrics` | Accuracy and usage over time | reports:view | 3 |

## Linguist Workspace

For transcribers, translators, subtitlers, proofreaders and voice artists. Linguists see only tasks assigned to them. Base path: /work.

### Tasks, profile and earnings

| Method | Path | Description | Access | Phase |
|---|---|---|---|---|
| GET | `/work/dashboard` | Open tasks, due today, earnings, quality score | Linguist | 1 |
| GET | `/work/tasks` | My tasks (Filters: status, service, due) (sort: assigned_at_desc (default: the newest assigned first) or due_at_asc (soonest deadline first, none last); ties by id; the older due_at, -due_at, created_at and -created_at are still accepted. Each task has project { id, reference, title, is_confidential }) (Each task has blocked, blocked_by and unblock_hint, e.g. "Waiting for: Intake check (staff)"; assignee is always null for the linguist) (Each task has review { round, status (not_submitted, in_review, changes_requested, approved), last_decision (returned, approved or null), decision_round, reason, comments [{ target_type, target_id, text }], decided_at, decided_by ("Reviewer" or null; the reviewer is never named) }) | Linguist | 1 |
| GET | `/work/tasks/{taskId}` | Task with brief, files and deadline (Also blocked, blocked_by and unblock_hint, and review, as in the list: a returned task keeps its reason and line comments through the next round) | Linguist | 1 |
| POST | `/work/tasks/{taskId}/accept` | Accept a task offered to me | Linguist | 2 |
| POST | `/work/tasks/{taskId}/decline` | Decline or release a task with a reason | Linguist | 2 |
| POST | `/work/tasks/{taskId}/start` | Start work (409 TASK_BLOCKED while an earlier step is unfinished, with details task_id, waiting_for, blocked_by, unblock_hint and legacy_code TASK_NOT_READY, the code this answered before) | Linguist | 1 |
| POST | `/work/tasks/{taskId}/time` | Record time spent | Linguist | 2 |
| POST | `/work/tasks/{taskId}/submit` | Submit for review (Runs automatic checks first. They are warnings: the submit goes ahead and answers warnings [{ code, message, seq, cue_id or segment_id, limit, value }], stored with the submission for the reviewer. 422 SUBMIT_CHECKS_FAILED only for work with nothing in it (NO_SUBTITLES, NO_TRANSCRIPT, NO_SEGMENTS) or for rules listed in setting quality.checks.block_submit (default false: none; true: the rules that blocked before) | Linguist | 1 |
| GET | `/work/tasks/{taskId}/files` | Files for the task (Lookup list, unpaginated: { results } with every item; no page, page_size, count, next or previous) | Linguist | 1 |
| GET | `/work/tasks/{taskId}/brief` | Instructions, glossary and style guide together | Linguist | 1 |
| GET | `/work/calendar` | Deadlines in calendar form | Linguist | 2 |
| GET | `/work/profile` | My linguist profile | Linguist | 1 |
| PATCH | `/work/profile` | Update bio and details | Linguist | 1 |
| PUT | `/work/availability` | Set availability | Linguist | 2 |
| GET | `/work/performance` | Quality and punctuality history | Linguist | 2 |
| GET | `/work/earnings/summary` | This month, pending, next payout, total | Linguist | 2 |
| GET | `/work/earnings/monthly` | Earnings by month | Linguist | 2 |
| GET | `/work/payouts` | Payout history | Linguist | 2 |
| GET | `/work/payouts/{payoutId}` | Payout detail with tasks | Linguist | 2 |
| GET | `/work/payouts/{payoutId}/statement` | Download statement | Linguist | 2 |
| GET | `/work/payout-accounts` | My payout accounts (masked) | Linguist | 2 |
| POST | `/work/payout-accounts` | Add a payout account | Linguist | 2 |
| PATCH | `/work/payout-accounts/{id}` | Edit or set as default | Linguist | 2 |
| DELETE | `/work/payout-accounts/{id}` | Remove an account | Linguist | 2 |

### Transcript editor

| Method | Path | Description | Access | Phase |
|---|---|---|---|---|
| GET | `/work/tasks/{taskId}/transcript` | Transcript with segments and speakers (Also brief { instructions, client_notes, glossaries with term_count, style_guides } and media { file_id, url, expires_at }, a short-lived stream URL of the source, or null; the full brief stays at GET /work/tasks/{taskId}/brief) | Linguist | 1 |
| PUT | `/work/transcripts/{transcriptId}/segments` | Save many segments at once (auto-save) (Optimistic version check) (Body: base_version, segments: the whole list; send each existing segment with its id to keep the id, leave id out for new ones; segments left out are deleted. saved { updated, inserted, deleted, inserted_ids, removed_ids }) (Every transcript and subtitle edit: 409 TASK_BLOCKED with details blocked_by and unblock_hint while the task waits for an earlier step; 409 TASK_NOT_EDITABLE when it only needs starting) | Linguist | 1 |
| POST | `/work/transcripts/{transcriptId}/segments` | Insert a segment | Linguist | 1 |
| PATCH | `/work/transcripts/{transcriptId}/segments/{segmentId}` | Edit text, time or speaker | Linguist | 1 |
| DELETE | `/work/transcripts/{transcriptId}/segments/{segmentId}` | Delete a segment | Linguist | 1 |
| POST | `/work/transcripts/{transcriptId}/segments/{segmentId}/split` | Split a segment at a time | Linguist | 2 |
| POST | `/work/transcripts/{transcriptId}/segments/merge` | Merge adjacent segments | Linguist | 2 |
| GET | `/work/transcripts/{transcriptId}/speakers` | List speakers (Lookup list, unpaginated: { results } with every item; no page, page_size, count, next or previous) | Linguist | 1 |
| POST | `/work/transcripts/{transcriptId}/speakers` | Add a speaker | Linguist | 1 |
| PATCH | `/work/transcripts/{transcriptId}/speakers/{speakerId}` | Rename a speaker | Linguist | 1 |
| GET | `/work/transcripts/{transcriptId}/waveform` | Waveform peaks for display | Linguist | 1 |
| POST | `/work/transcripts/{transcriptId}/find-replace` | Find and replace text | Linguist | 2 |
| GET | `/work/transcripts/{transcriptId}/export` | Export as DOCX, TXT, SRT or CSV | Linguist | 1 |
| POST | `/work/transcripts/{transcriptId}/ai-draft` | Request a machine draft | Linguist | 3 |

### Subtitle editor

| Method | Path | Description | Access | Phase |
|---|---|---|---|---|
| GET | `/work/tasks/{taskId}/subtitles` | Subtitle track with cues (Also brief and media, as for the transcript editor) | Linguist | 1 |
| PUT | `/work/subtitle-tracks/{trackId}/cues` | Save many cues at once (Body: base_version, cues: the whole list; ids kept for cues sent with their id, new ids for the rest, cues left out deleted. saved { kept, inserted, deleted, inserted_ids, removed_ids }) (409 TASK_BLOCKED or TASK_NOT_EDITABLE, as for transcript edits) | Linguist | 1 |
| POST | `/work/subtitle-tracks/{trackId}/cues` | Add a cue | Linguist | 1 |
| PATCH | `/work/subtitle-tracks/{trackId}/cues/{cueId}` | Edit text or timing | Linguist | 1 |
| DELETE | `/work/subtitle-tracks/{trackId}/cues/{cueId}` | Delete a cue | Linguist | 1 |
| GET | `/work/subtitle-tracks/{trackId}/transcript-import` | Proposed cues from the transcript of the track's own request, nothing saved: { track_id, source_task_id, source_transcript_id, source_version, language { code, name }, cue_count, cues [{ start_ms, end_ms, text, speaker? }], warnings [{ code, message, seq, segment_id }], limits }. The transcript must be in the track's language and submitted or approved (the transcribe task submitted or approved, or the version delivered). Segments keep their times; one that breaks the limits of POST .../check (characters per line, lines per cue, longest duration) is split at sentence ends, then commas, then spaces, its time shared by text length; short pieces are lengthened, cues never overlap, gaps under min_gap_ms are closed, empty text is dropped, speaker labels go to speaker. Warnings: EMPTY_SEGMENT_SKIPPED, LINE_TOO_LONG, TOO_MANY_LINES, TOO_LONG, TOO_SHORT, TRACK_HAS_CUES. 404 NO_TRANSCRIPT_AVAILABLE with details.reason no_transcript, not_submitted or other_language; 404 NOT_FOUND for a track the linguist cannot read | Linguist | 1 |
| POST | `/work/subtitle-tracks/{trackId}/auto-segment` | Create cues from a transcript | Linguist | 2 |
| POST | `/work/subtitle-tracks/{trackId}/check` | Run quality checks: length, speed, overlaps, spelling (limits from settings quality.checks.*, the same the reviewer sees; answered in limits. warnings [{ code, message, seq, cue_id, limit, value }] never block; errors are the problems whose rule quality.checks.block_submit lists (none by default), as submit splits them; block_submit lists those rules; passed means no errors. Saving cues never refuses a check problem, only corrupt data: an unknown cue id, end before start, a bad seq) | Linguist | 1 |
| POST | `/work/subtitle-tracks/{trackId}/import` | Import an SRT or VTT file | Linguist | 2 |
| GET | `/work/subtitle-tracks/{trackId}/export` | Export as SRT or VTT | Linguist | 1 |

### Translation editor

| Method | Path | Description | Access | Phase |
|---|---|---|---|---|
| GET | `/work/tasks/{taskId}/translation` | Segments with source and target text | Linguist | 2 |
| PUT | `/work/translation-units` | Save many segments at once | Linguist | 2 |
| PATCH | `/work/translation-units/{unitId}` | Edit one segment | Linguist | 2 |
| POST | `/work/translation-units/{unitId}/confirm` | Confirm a segment | Linguist | 2 |
| GET | `/work/translation-units/{unitId}/matches` | Translation memory and glossary suggestions | Linguist | 2 |
| GET | `/work/tasks/{taskId}/translation/export` | Export in the source format | Linguist | 2 |

### Voice-over delivery

| Method | Path | Description | Access | Phase |
|---|---|---|---|---|
| GET | `/work/tasks/{taskId}/voice-lines` | Script lines with pronunciation notes and status | Linguist | 2 |
| POST | `/work/voice-lines/{lineId}/recording` | Attach an uploaded recording to a line | Linguist | 2 |
| DELETE | `/work/voice-lines/{lineId}/recording` | Remove a recording | Linguist | 2 |
| POST | `/work/tasks/{taskId}/voice-lines/batch-upload` | Match many uploaded files to lines by name | Linguist | 2 |
| GET | `/work/voice-lines/{lineId}/checks` | Automatic audio check results | Linguist | 2 |
| POST | `/work/tasks/{taskId}/voice-lines/submit` | Submit the batch for review | Linguist | 2 |

### Style guides and glossaries

| Method | Path | Description | Access | Phase |
|---|---|---|---|---|
| GET | `/work/style-guides` | Guides relevant to my tasks | Linguist | 2 |
| GET | `/work/style-guides/{guideId}` | One guide | Linguist | 2 |
| GET | `/work/glossaries` | Glossaries relevant to my tasks | Linguist | 2 |
| GET | `/work/glossaries/{glossaryId}/terms` | Terms | Linguist | 2 |
| POST | `/work/glossary-suggestions` | Suggest a new term | Linguist | 2 |

## Webhooks and Operations

Inbound callbacks from payment, SMS, WhatsApp and email providers, plus operational endpoints.

### Inbound webhooks

| Method | Path | Description | Access | Phase |
|---|---|---|---|---|
| POST | `/webhooks/payments/{provider}` | Payment status from mobile money and card gateways (Stored in webhook_events first; raw body up to 64 KB, HMAC SHA-256 signature checked in constant time, timestamps older than 5 minutes refused, event ids de-duplicated; 200 {received, event_id, outcome} for every accepted event, 401 bad or missing signature, 400 malformed event, 404 unknown or unavailable provider; an amount or currency mismatch never confirms and alerts finance staff. Phase 1: the simulator (sandbox only, X-Simulator-Signature: t=<unix>,v1=<hex HMAC of "t.body">); Airtel Money, TNM Mpamba and card adapters await provider documentation; paypal: available when PayPal is configured, signature verified with PayPal (verify-webhook-signature and payments.paypal.webhook_id), CHECKOUT.ORDER.APPROVED is captured server-side, PAYMENT.CAPTURE.COMPLETED confirms) | Provider signature | 1 |
| POST | `/webhooks/sms/{provider}` | SMS delivery reports | Provider signature | 2 |
| POST | `/webhooks/whatsapp` | WhatsApp delivery reports and inbound messages | Provider signature | 2 |
| POST | `/webhooks/email/{provider}` | Bounces and complaints | Provider signature | 2 |

### Operations

| Method | Path | Description | Access | Phase |
|---|---|---|---|---|
| GET | `/health` | Liveness check | Public | 1 |
| GET | `/health/ready` | Readiness check: database, cache, storage | Public (network restricted) | 1 |
| GET | `/version` | Application and API version | Public | 1 |

Operations only, outside `/api/v1` (not counted above, not for the frontend):

- `GET /health`, `GET /health/ready` and `GET /version` also answer at the root, for load balancers and deployment checks. Same responses as under `/api/v1`.
- `PUT /dev-storage/part` and `GET /dev-storage/object`: development only. Signed upload and download URLs point here when `STORAGE_DRIVER=local`; never mounted in production. The browser uses them only through the signed URLs the API returns.

## Partner API

For organisations (for example language-app developers) that submit work from their own systems. Authenticated with an API key sent as X-API-Key. Available from Phase 4. Base path: /partner.

### Projects and deliverables

| Method | Path | Description | Access | Phase |
|---|---|---|---|---|
| GET | `/partner/services` | Services, languages and options available to the key | Partner key | 4 |
| POST | `/partner/estimates` | Price estimate | Partner key | 4 |
| POST | `/partner/projects` | Create a project with service requests | Partner key | 4 |
| GET | `/partner/projects` | List projects | Partner key | 4 |
| GET | `/partner/projects/{projectId}` | Project and status | Partner key | 4 |
| POST | `/partner/projects/{projectId}/files` | Start an upload for a project | Partner key | 4 |
| POST | `/partner/projects/{projectId}/submit` | Submit the project | Partner key | 4 |
| GET | `/partner/projects/{projectId}/deliverables` | List deliverables | Partner key | 4 |
| GET | `/partner/deliverables/{deliverableId}/download` | Signed download URL | Partner key | 4 |
| GET | `/partner/invoices` | Invoices | Partner key | 4 |
| GET | `/partner/usage` | Usage and spend in a period | Partner key | 4 |

### Outbound webhooks

| Method | Path | Description | Access | Phase |
|---|---|---|---|---|
| GET | `/partner/webhooks` | List webhook subscriptions | Partner key | 4 |
| POST | `/partner/webhooks` | Subscribe to events | Partner key | 4 |
| DELETE | `/partner/webhooks/{id}` | Remove a webhook subscription | Partner key | 4 |
| POST | `/partner/webhooks/{id}/test` | Send a test event | Partner key | 4 |
