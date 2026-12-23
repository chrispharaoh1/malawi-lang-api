# Missing Chichewa (ny) translations

These texts are shown to clients but have no Chichewa version yet. Their `ny` value is
`null`, so the API falls back to English for `Accept-Language: ny`. Please fill in the
**Chichewa** column. A developer then copies each translation into the place listed under
"Where".

## Status labels (project and service request)

Where: `src/modules/projects/status-display.ts` (`STATUS_LABELS`, `ENTITY_LABELS`).
Used in project lists, project detail, the timeline and the client dashboard.

| Key | English | Chichewa |
|---|---|---|
| draft | Draft | Siinathe |
| submitted | Submitted | Yatumizidwa |
| under_review | Under review | Ikuwunikidwa |
| quote_sent | Quote sent | Mtengo watumizidwa |
| awaiting_payment | Awaiting payment | Ikuyembekezera kulipilidwa |
| queued | Queued | Yaikidwa pa ndandanda|
| in_progress | In progress | Ikuchitika |
| quality_review | Quality review | Kuunika kolite|
| delivered | Delivered | Yaperekedwa|
| revision_requested | Revision requested | Kunsintha kwapemphedwa|
| completed | Completed | Yamalizika |
| on_hold | On hold | Yayimitsidwa kaye |
| cancelled | Cancelled | Yathetsedwa |
| refunded | Refunded | Ndalama zabwezedwa |
| project (entity) | Project | Ntchito (project) |
| service_request (entity) | Service request | Pempho la ntchito  |


The timeline label combines them, for example "Project: Submitted".

## Service options (project wizard)

Where: `prisma/seed-demo.ts` (`SERVICE_OPTIONS_SCHEMAS`), which fills `services.options_schema`.
If the seed has already run, also update the `services.options_schema` rows (for example from
the admin pricing screens once they exist).

### Shared fields (transcription and subtitling)

| Field / choice | English | Chichewa |
|---|---|---|
| difficulty (label) | Audio quality | Kolite ya mawu|
| difficulty: normal | Clear audio | Mawu onveka bwino|
| difficulty: difficult | Difficult (noise, accents, overlap) | kuvuta kunva (phokoso, manvekedwe, kukolanakolana)|
| difficulty (help) | Difficult audio takes longer and costs more. | Mawu osanveka bwino amatenga nthawi kuti timalize choncho akamakhala okwelerako mtengo |
| speakers (label) | Number of speakers | Nambala ya anthu oyankhula|
| speakers (help) | Three or more speakers may cost extra. | Oyankhura akakhala atatu kapena kuposera apo mtengo umatha kukwera |

### Transcription

| Field / choice | English | Chichewa |
|---|---|---|
| timestamps (label) | Timestamps | Nthawi|
| timestamps: none | No timestamps | Popanda nthawi|
| timestamps: 30s | Every 30 seconds | Pa masekandi 30 aliwonse |
| verbatim (label) | Verbatim (keep every um, ah and repetition) | Vebatimu |
| output_format (label) | Output format |Fomati ya zotsatira|
| output_format: docx | Word (.docx) | Word |
| output_format: txt | Plain text (.txt) | Mawu chabe |
| output_format: pdf | PDF | PDF |

### Translation

| Field / choice | English | Chichewa |
|---|---|---|
| document_type (label) | Document type | Mtundu wa chikalata |
| document_type: general | General |Mawu wamba |
| document_type: legal | Legal |Zamalamulo |
| document_type: medical | Medical or health | za umoyo|
| document_type: technical | Technical | Mawu a ukadaulo|
| document_type: marketing | Marketing | Zokhudza malonda ndi kutsatsa |
| document_type: academic | Academic | Zamaphunziro |
| keep_formatting (label) | Keep the original layout and formatting | Musasinthe maonekedwe ake |
| difficulty (label) | Text difficulty | Mavutidwe a mawu |
| difficulty: normal | Standard text | Mawu a chikatikati |
| difficulty: difficult | Specialist or hard to read | Apaderadera kapena ovuta kuwerenga  |
| difficulty (help) | Specialist or hard-to-read text costs more. | Mawu apaderadera kapena ovuta kunva amakhala odulirako|

### Subtitling

| Field / choice | English | Chichewa |
|---|---|---|
| subtitle_format (label) | Subtitle format | Subtitle format |
| subtitle_format: srt | SubRip (.srt) | .srt |
| subtitle_format: vtt | WebVTT (.vtt) | .vtt |
| subtitle_format: burned_in | Burned into the video | Oikidwilatu pamodzi ndi kanema |
| caption_type (label) | Captions | |
| caption_type: subtitles | Subtitles (speech only) | Su|
| caption_type: closed_captions | Closed captions (speech and sounds) | |
| caption_type (help) | The caption language is the target language you choose. | |

### Voice-over

| Field / choice | English | Chichewa |
|---|---|---|
| voice_gender (label) | Voice | Mawu|
| voice_gender: female | Female | Mkazi|
| voice_gender: male | Male | Mamuna |
| voice_gender: any | No preference | |
| tone (label) | Tone | |
| tone: conversational | Conversational | |
| tone: warm | Warm | |
| tone: energetic | Energetic | |
| tone: formal | Formal | |
| usage (label) | Where it will be used | |
| usage: broadcast | Radio or TV broadcast | |
| usage: other | Online, internal or other | |
| usage (help) | Broadcast use includes a licence fee. | |

## Notification templates (emails, in-app messages, SMS)

`npm run db:seed:templates` seeds **English** templates only. Every message below needs a
Chichewa version written by a translator before Chichewa-speaking users get messages in
their language. Until then they receive the English template (automatic fallback).

How to add one (Prompt B10): a super admin adds it in the admin notification templates screen
(POST /admin/notification-templates with language `ny`), which checks the variables, length and
HTML and keeps a history. Keep the `{{variables}}` exactly as in the English template (names in
English, do not translate them). Only the variables listed per event may be used; anything else
is refused when saving.

Also to translate: the maintenance message (maintenance.message_ny), typed in the admin
maintenance screen when maintenance is switched on.

Always available in every template: `{{name}}`, `{{app_url}}`.

| Code | Channels | Extra variables |
|---|---|---|
| verify_email | email, in_app, sms | verify_link |
| password_reset | email, in_app, sms | reset_link |
| invitation | email, in_app, sms | invitation_link, invited_by |
| project_submitted | email, in_app, sms | project_reference, project_title, project_link |
| project_submitted_staff | email, in_app, sms | project_reference, project_title, project_link, client_name |
| quote_request_received | email, in_app, sms | project_reference, project_title, project_link, client_name |
| new_enquiry | email, in_app, sms | enquiry_type, enquiry_link |
| quote_accepted | email, in_app, sms | quote_reference, project_reference, project_link, amount, currency |
| quote_declined | email, in_app, sms | quote_reference, project_reference, project_link, reason |
| quote_expired | email, in_app, sms | quote_reference, project_reference, project_link |
| payment_confirmed | email, in_app, sms | payment_reference, invoice_reference, amount, currency, receipt_link |
| payment_confirmed_staff | email, in_app, sms | payment_reference, invoice_reference, amount, currency, method, client_name |
| payment_failed | email, in_app, sms | payment_reference, invoice_reference, amount, currency, reason, invoice_link |
| payment_proof_submitted | email, in_app, sms | payment_reference, invoice_reference, amount, currency, client_name |

Priority: the client-facing ones first (verify_email, password_reset, invitation,
project_submitted, payment_confirmed, payment_failed). Staff alerts (`_staff`,
quote_*, new_enquiry, payment_proof_submitted) can stay English if all staff read English.

Note: `reason` in payment_failed and quote_declined is free text (from the provider or the
client) and is not translated.

### Added with deliverables, messaging and support

The same rules as above (keep the `{{variables}}` in English). `sms` is listed only where an
English SMS template exists.

| Code | Channels | Extra variables |
|---|---|---|
| deliverable_ready | email, in_app, sms | project_reference, project_title, request_reference, version, deliverable_link |
| new_message | email, in_app | sender_name, subject, conversation_link |
| deliverable_approved (staff) | email, in_app | project_reference, request_reference, version, approved_by, client_name, project_link |
| revision_requested (staff) | email, in_app | project_reference, request_reference, version, reason_type, summary, client_name, project_link |
| ticket_created (staff) | email, in_app | ticket_reference, subject, category, client_name, ticket_link |
| ticket_reply (staff) | email, in_app | ticket_reference, subject, client_name, ticket_link |

Priority: deliverable_ready and new_message (client-facing). Note: in deliverable_approved,
`approved_by` is filled in English by the API ("by the client" / "automatically (no answer
in time)"); a Chichewa template should not rely on its wording.

### Added with the admin orders step (requests, projects, quotes)

Same rules as above (keep the `{{variables}}` in English).

| Code | Channels | Extra variables |
|---|---|---|
| quote_sent | email, in_app, sms | quote_reference, project_reference, project_title, amount, currency, valid_until, quote_link |
| request_assigned (staff) | email, in_app | request_reference, project_reference, project_title, service_name, client_name, assigned_by, request_link |

Priority: quote_sent (client-facing, also by SMS). request_assigned goes to staff and can stay
English for now. Note: in request_assigned, `assigned_by` is a staff name, or "You" when
officers assign themselves (filled in English by the API).

### Added with the admin tasks, clients, users and linguists step

Same rules as above (keep the `{{variables}}` in English).

| Code | Channels | Extra variables |
|---|---|---|
| task_assigned (linguists and staff) | email, in_app, sms | task_reference, task_type, request_reference, service_name, due_at, assigned_by, task_link |
| task_unassigned (linguists and staff) | email, in_app | task_reference, task_type, request_reference, service_name |

The invitation texts (code `invitation`, email and SMS) already exist and are now used by
POST /admin/clients and POST /admin/users/invite; they are already listed above if not yet
translated. Clients created by staff with language "ny" get the invitation in Chichewa once
it exists. Note: `task_type` is filled in English by the API (e.g. "transcribe", "qa review"),
and `due_at` as "2026-12-31 17:00" or "no deadline".

### Added with the linguist workspace and transcript editor (prompt 12a)

Same rules as above (keep the `{{variables}}` in English).

| Code | Channels | Extra variables |
|---|---|---|
| work_started (client) | email, in_app | project_reference, project_title, request_reference, service_name, project_link |
| task_submitted (staff with quality:review) | email, in_app | task_reference, task_type, request_reference, service_name, linguist_name, task_link |

API messages a linguist sees in the workspace are English for now (like the rest of the
error messages), e.g. "Earlier steps of this order must be approved before you can start".

**Chichewa fillers to confirm.** A "clean" transcript export removes hesitation sounds. The
list is in `src/config/transcripts.ts` (`CLEAN_FILLERS`); today it has the English ones
(um, umm, uh, uhm, er, erm, ah, hmm, mm, eh) and "eee". Please ask a Chichewa transcriber
which Chichewa fillers should also be removed (for example "eee", "aaa", "mmm", "ehee", "kodi"
when used as a filler?) and whether any of these are real words that must be kept.
The unclear marker stays `[unclear]` in both languages.

## Prompt 12b: subtitle editor and deliverable publishing

No new notification templates: publishing reuses `deliverable_ready` (already listed).

**Subtitle check messages** (shown in the subtitle editor, English for now). Each starts with
"Cue {seq}: ". The numbers come from `src/config/subtitle-rules.ts`.

| Code | English text |
|---|---|
| EMPTY_TEXT | The cue has no text |
| TOO_MANY_LINES | More than {max} lines |
| LINE_TOO_LONG | A line has more than {max} characters |
| READING_SPEED_TOO_HIGH | Reading speed {cps} characters per second (maximum {max}) |
| READING_SPEED_HIGH | Reading speed {cps} characters per second (aim for {max} or less) |
| TOO_SHORT | On screen for {ms} ms (minimum {min}) |
| TOO_LONG | On screen for {ms} ms (maximum {max}) |
| OVERLAP | Starts {ms} ms before cue {seq} ends |
| GAP_TOO_SMALL | Only {ms} ms after cue {seq} (minimum {min}, or 0) |
| NO_SUBTITLES (submit) | Open the subtitles and add cues first |

**New API messages** (English for now, like other error messages):
- "This task does not use subtitles"
- "This version was delivered and cannot change; open the task again to work on a new version"
- "The subtitles were saved from somewhere else; reload them and apply your changes again"
- "The intake check and quality review must be approved before delivery"
- "Only a super admin can publish without the review steps"

**To confirm with a Chichewa subtitler:** the limits (42 characters per line, 2 lines, 20/25
characters per second) are common for English. Chichewa words are often longer, so please
check whether the reading speed limits suit Chichewa subtitles.

## Prompt 13: admin finance and pricing

**New notification templates** (`prisma/notification-templates.ts`, English only for now; the
client sees these):

`payment_proof_rejected`
- Subject: "We could not accept your bank transfer proof"
- Email: "Hi {{name}}," / "We could not accept the proof you sent for payment
  {{payment_reference}} ({{amount}} {{currency}}, invoice {{invoice_reference}})." /
  "Reason: {{reason}}" / "The payment is still open: please upload a clearer or corrected
  proof." / button "Upload a new proof"
- In-app: "Your proof for {{payment_reference}} was not accepted: {{reason}}"
- SMS: "Your bank transfer proof for {{payment_reference}} was not accepted. Please upload a new
  one."

`invoice_sent`
- Subject: "Invoice {{invoice_reference}} for {{project_reference}}"
- Email: "Hi {{name}}," / "Here is invoice {{invoice_reference}} for your project
  {{project_reference}}, {{project_title}}: {{amount}} {{currency}}, due on {{due_date}}." /
  buttons "View and pay the invoice", "Download the PDF"
- In-app and SMS: "Invoice {{invoice_reference}}: {{amount}} {{currency}}, due {{due_date}}."

Rejecting a payment reuses `payment_failed` (already listed). The reason staff type is sent to
the client as written; it is not translated.

**New API messages** (staff-facing, English for now, like other error messages):
- "A percentage must be between -100 and 100" / "A fixed amount cannot be negative"
- "An active rule for the same service, languages and currency covers these dates"
- "Price rules are never deleted; this rule is now inactive and no longer used for new prices."
- "A new rate cannot start in the past (history is kept as it was)"
- "The invoice was changed by someone else; reload it"
- "The project is still awaiting payment: create and send a replacement invoice." (void)

## Prompt 14: support inbox, enquiries, audit, settings and integrations

**New notification template** (staff only, sent to every active super admin when
`payments.bank_details` changes; email and in-app, no SMS):

`critical_setting_changed`
- Subject: "Setting changed: {{setting_key}}"
- Email: "Hi {{name}}," / "{{changed_by}} changed the setting {{setting_key}}
  ({{setting_description}}) on {{changed_at}}." / "If you did not expect this change, check it
  now: the before and after values are in the audit log." / button "Open the audit log"
- In-app: "{{changed_by}} changed {{setting_key}}. Check the audit log if you did not expect it."

Staff replies to tickets and conversations reuse `new_message` (already listed). Setting
descriptions in the settings registry are staff-facing and stay English for now.

**New API messages** (staff-facing, English for now):
- "This ticket is closed"
- "Assign the ticket to active staff with support:view" / "Assign the enquiry to active staff
  with support:view"
- "A converted enquiry keeps the status converted" / "This enquiry was already converted"
- "Only contact and quote enquiries become a client and a project"
- "The enquiry has no email address or phone number"
- "This email or phone belongs to a staff or linguist account"
- "The email and the phone belong to different accounts; link the enquiry by hand"
- "The matching client account is not active"
- "\"{key}\" is not a setting this API knows" / "The value is not valid for {key}" /
  "There is no service \"{code}\""
- "Your account has no email address to test with" / "Your account has no phone number to test
  with"
- PROVIDER_NOT_CONFIGURED: the provider cannot run live with the current environment

## Prompt 15: website CMS and voice artists

Website content is entered in both languages by staff (`{ en, ny }` on every visible text; the
public API falls back to English, and publish lists the gaps in `missing_translations`), so the
CMS adds no fixed public text. Voice artist names, accents and sample titles are entered by staff.

**New API messages** (staff-facing, English for now):
- "This address is already used by another page" / "... by another case study"
- "Give a reason to change the address of a published page" / "... of a published case study";
  "The old address is kept in the audit log"
- "Some sections do not belong to this page"
- "Use images uploaded through POST /admin/cms/media"
- "Upload a png, jpg, webp or pdf file" / "Upload an mp3, wav or m4a file" / "The file content is
  not a real .{extension} file" / "The request body is too large"
- "The cover image needs alt text" / "Describe the cover image in English (and Chichewa if you can)"
- "Record the client's consent first (consent_status approved or anonymised)"
- "Record the client's consent (consent or consent_record_id) or link a consented case study"
- "Record the organisation's consent (consent_recorded) before showing it"
- "Record the artist's consent to show their voice publicly first (PATCH public_consent)"
- "Use a granted, not withdrawn portfolio_use or marketing consent record" / "Consent can be
  recorded for a client account only" / "Send consent_record_id or consent, not both"
- "It was public before, so it is hidden and kept instead of deleted." / "It was published, so it
  is archived instead."
- "List every FAQ of the category \"{category}\" exactly once" / "List every FAQ exactly once"
- "These statistics are calculated automatically" / "A new statistic needs a label"
- "There is no such portfolio item" / "There is no such project" / "There is no such user" /
  "There is no service \"{code}\"" / "Unknown language \"{code}\""
- "Link a linguist account (or leave user_id empty)" / "This account is already linked to another
  voice artist" / "This voice artist is deactivated; reactivate them first"
- "A sample may be at most 3 minutes long" / "The length of the sample could not be measured, so it
  cannot be public. Upload it with is_public false, or try again later" / "Add at least one public
  sample before publishing the artist"
- Validation details (`details.issues[].message`): "HTML is not allowed: use plain text and
  content blocks" / "Use an https://, mailto: or tel: link, a path such as /about, or #anchor" /
  "Use an https:// link" / "This address is reserved" / "Use lowercase letters, digits and single
  hyphens" / "Say how the client gave consent (who, when, where it is filed)" / "Say how consent
  was given" / "Send at least one field to change" / "An id is listed twice" / "A key is listed
  twice" / "Listed twice" / "Use a number of 0 or more with at most 2 decimals" / "Use a code" /
  "Use a short code" / "Use a short code such as payments" / "Use a short tag"

## Prompt 16: webhooks, hardening and Phase 1 close-out

Notification templates (prisma/notification-templates.ts; English only, `ny` rows still to add):

- `payment_amount_mismatch` (staff with finance:confirm_payment), email, in-app and SMS:
  subject "Check payment {{payment_reference}}: amount does not match"; email "{{provider}}
  reported {{reported_amount}} for payment {{payment_reference}} (invoice
  {{invoice_reference}}), but {{expected_amount}} was expected. The payment was NOT confirmed." /
  "Check the payment with the provider before confirming it by hand." / button "Open the
  payment"; in-app "Payment {{payment_reference}}: {{provider}} reported {{reported_amount}},
  expected {{expected_amount}}. Not confirmed; please check."; SMS "Payment
  {{payment_reference}}: amount does not match. Not confirmed; please check."
- `task_overdue` (assignee and the staff member who assigned the task), email and in-app:
  subject "Task {{task_reference}} is overdue"; email "Task {{task_reference}} ({{task_type}}) for
  {{request_reference}}, {{service_name}}, assigned to {{assignee_name}}, was due on {{due_at}}
  and is not submitted yet." / button "Open the task"; in-app "Task {{task_reference}}
  ({{request_reference}}) was due on {{due_at}} and is overdue."

API messages (error `message` texts):

- Webhooks (read by payment providers; translating them is optional): "The webhook signature
  is missing" / "The webhook signature is not valid" / "The webhook is older than 5 minutes; it
  may be a replay" / "Unknown payment provider"
- "The request body is nested too deeply"

## Prompt B1: frontend requests (public, auth, projects, payments)

Service names and descriptions (Accept-Language: ny on GET /public/services). Fill the `ny`
texts in `src/modules/public/service-text.ts`; until then the English text from the
`services` table is shown:

- transcription, translation, subtitling, voice_over: name and description (copy the English
  from the services table, Admin > Services)

Payment methods (GET /public/payment-methods, GET /invoices/{invoiceId}/payment-options; ny in
`src/services/payment-methods.service.ts`):

- Method names: "Airtel Money", "TNM Mpamba", "Card", "Bank transfer", "PayPal" (brand names
  may stay as they are; "Card" and "Bank transfer" need ny)
- Field label: "Mobile money number"
- Payment instruction: "Continue to PayPal to approve the payment. This page updates when it is
  confirmed."

Notification template:

- `quote_changes_requested` (staff: the project officer, else the quote's preparer, else
  staff who can prepare quotes), email, in-app and SMS: subject "Changes requested to quote
  {{quote_reference}}"; email "Hi {{name}}," / "{{client_name}} asked for changes to quote
  {{quote_reference}} for project {{project_reference}}:" / "{{message}}" / "The quote is still
  open. Send a revised quote, or reply in the project messages." / button "Open the project";
  in-app "{{client_name}} asked for changes to quote {{quote_reference}}
  ({{project_reference}}): {{message}}"; SMS "Changes requested to quote {{quote_reference}}
  for {{project_reference}}."

API messages (error `message` texts):

- ACCOUNT_SUSPENDED: "This account has been suspended. Please contact support."
- INVITATION_NOT_ACCEPTED: "Accept your invitation before signing in. Use the link in the
  invitation email."
- TERMS_VERSION_REQUIRED: "Send terms_version: the version of the terms you accepted"
- TERMS_VERSION_OUTDATED: "The terms have changed. Please read and accept the current version."
- IDEMPOTENCY_KEY_INVALID: "Send an Idempotency-Key header of 8 to 64 characters (for example a
  UUID), or none"
- IDEMPOTENCY_KEY_REUSED: "This Idempotency-Key was already used for a different request; use
  a new key"
- IDEMPOTENCY_REQUEST_IN_PROGRESS: "Please try again"
- METHOD_NOT_AVAILABLE: "This payment method is not available for {{currency}} invoices" /
  "PayPal takes USD invoices only"
- FILES_PENDING_SCAN: "Some files are still being checked for viruses. Please try again in a
  few minutes."

## Prompt B4: task order and workflow (linguist workspace)

Where: `src/config/pipelines.ts` (`TASK_TYPE_LABELS`, the `ny` values) and
`src/services/task-blocking.ts` (the hint sentence). Shown to linguists in their task list and
task detail (`blocked_by[].title`, `unblock_hint`) and in the TASK_BLOCKED message of the
editors.

| Key | English | Chichewa |
|---|---|---|
| intake_check | Intake check | |
| transcribe | Transcription | |
| translate | Translation | |
| proofread | Proofreading | |
| subtitle_timing | Subtitle timing | |
| script_check | Script check | |
| record | Recording | |
| edit_audio | Audio editing | |
| qa_review | Quality review | |
| deliver | Delivery | |
| hint | Waiting for: {{steps}} | |
| staff step marker | {{step}} (staff) | |
| TASK_BLOCKED message | This task cannot be edited yet. Waiting for: {{steps}}. | |

## Prompt B5: quality review (notifications and messages)

Where: `prisma/notification-templates.ts` (in-app and email templates, seeded with
`npm run db:seed:templates`), `src/services/notification-events.ts` (fallback in-app titles) and
the error messages of `src/modules/admin/tasks/tasks.service.ts`. Add the Chichewa templates as
`notification_templates` rows with language `ny` (same codes and variables).

| Key | English | Chichewa |
|---|---|---|
| task_returned (title) | Changes requested on your task | |
| task_returned (email subject) | Changes requested on task {{task_reference}} | |
| task_returned (email) | A reviewer returned task {{task_reference}} ({{task_type}}) for {{request_reference}}, {{service_name}}, and asked for changes. / Reason: {{reason}} / Comments on lines: {{comment_count}}. You can see them next to the lines in the task. / Open the task | |
| task_returned (in-app) | Changes requested on {{task_reference}} ({{task_type}}): {{reason}} ({{comment_count}} line comments) | |
| task_approved (title) | Your task was approved | |
| task_approved (email subject) | Task {{task_reference}} approved | |
| task_approved (email) | A reviewer approved task {{task_reference}} ({{task_type}}) for {{request_reference}}, {{service_name}}. Thank you for your work. / Open the task | |
| task_approved (in-app) | Task {{task_reference}} ({{task_type}}, {{request_reference}}) was approved. | |
| task_unblocked (title) | Your task can start | |
| task_unblocked (email subject) | Task {{task_reference}} can start | |
| task_unblocked (email) | The earlier steps of {{request_reference}} ({{service_name}}) are finished: you can now start task {{task_reference}} ({{task_type}}). / Open the task | |
| task_unblocked (in-app) | You can now start task {{task_reference}} ({{task_type}}, {{request_reference}}). | |
| review block | Reviewer (decided_by: the reviewer is never named to linguists) | |
| WORK_NOT_SUBMITTED | The linguist has not submitted this work yet / The work is not submitted: the linguist is still working on it | |
| NO_REVIEWABLE_WORK | This task has no transcript or subtitles to review | |
| INVALID_COMMENT_TARGET | Some comments point at lines that are not part of this task's work | |
| comments validation | Line comments can only be sent when returning the work / Write the comment / At most 50 comments | |

The demo seed's Chichewa transcript lines (`prisma/seed-demo-review.ts`, `NY_SEGMENTS`) are
placeholders written without a Chichewa speaker: please replace them with correct text.

## Prompt B6: delivery and revisions (notifications, labels and messages)

Where: `prisma/notification-templates.ts` (new versions: deliverable_ready v2, deliverable_approved
v2, revision_requested v2; new revision_declined v1; seed with `npm run db:seed:templates`),
`src/services/notification-events.ts` (fallback in-app titles), and the error messages of
`src/modules/admin/deliverables/deliverables.service.ts`,
`src/modules/admin/revisions/revisions.service.ts` and `src/modules/work/work.service.ts`.
Chichewa rows of an updated template need the same version number as the English one.

| Key | English | Chichewa |
|---|---|---|
| revision_declined (title) | Your revision request was declined | |
| revision_declined (email subject) | About your revision request for {{request_reference}} | |
| revision_declined (email) | Hi {{name}}, / We looked at your revision request for version {{version}} of {{request_reference}} (project {{project_reference}}) and could not accept it. / Reason: {{reason}} / The delivered files stay available. You can approve them, or reply to us from your project page if you have questions. / Review your files | |
| revision_declined (in-app) | Your revision request for {{request_reference}} was declined: {{reason}} | |
| deliverable_ready v2 (email) | Adds the staff member's message as its own paragraph: {{delivery_message}} (the rest is unchanged) | |
| deliverable_ready v2 (in-app) | Version {{version}} of {{request_reference}} ({{project_reference}}) is ready to review. {{delivery_message}} | |
| staff email button (deliverable_approved, revision_requested v2) | Open the request | |
| status history reason | Revision declined: {{reason}} | |
| PAYMENT_REQUIRED | The invoice must be paid before the work is delivered | |
| PAYMENT_REQUIRED override hint | A super admin may publish with payment_override and a reason | |
| override refused | Only a super admin can override the delivery checks | |
| NO_DRAFTS | This request has no draft deliverables to publish | |
| DELIVERABLE_NOT_DRAFT | Only a draft can be deleted; a delivered version stays (a newer version replaces it) | |
| REVISION_ALREADY_DECIDED | This revision request was already answered | |
| DECLINE_WINDOW_PASSED | A revision request can be declined within {{hours}} hours | |
| REVISION_WORK_STARTED | The work on this revision has started; it can no longer be declined | |
| DELIVERABLE_NOT_CURRENT | The deliverable of this revision is no longer the delivered version | |
| TASK_BLOCKED (start) | Earlier steps of this order must be approved before you can start | |
| preview hint (media) | Play it from the link. | |
| preview hint (file) | This format cannot be shown in the browser. Download the file to open it. | |
| preview hint (no permission) | You need files:download to open this file. | |
| decision labels | Accept / Decline | |

The delivery demo data (`prisma/seed-demo-delivery.ts`) is in English and needs no translation.

## Prompt B7: virus scanning, check warnings

API error and check messages (English; Chichewa to be written by the owner).

| Key | English | Chichewa |
|---|---|---|
| FILE_NOT_SCANNED (pending) | This file is still being checked for viruses; try again in a moment | |
| FILE_NOT_SCANNED (failed) | This file could not be checked for viruses yet, so it cannot be opened | |
| FILE_NOT_READY (rescan) | Only a stored, complete file can be scanned | |
| SETTING_NOT_ALLOWED (files.scan_mode) | Virus scanning cannot be turned off in production | |
| scan_error scanner_not_configured | No virus scanner is set up | |
| scan_error timeout | The virus check took too long | |
| scan_error scanner_unreachable | The virus scanner could not be reached | |
| scan_error scanner_error | The virus scanner reported an error | |
| scan_error file_missing | The stored file was not found | |
| scan_error scan_mode_off_not_allowed | Virus scanning is off, which is not allowed on the live site | |
| SUBMIT_CHECKS_FAILED (setting) | The automatic checks found problems | |
| check NO_SUBTITLES | Open the subtitles and add cues first | |
| check NO_TRANSCRIPT | Open the transcript and add segments first | |

The scan_error rows are codes in the API; the frontend shows its own text for them. The demo
deliverable_ready notifications (`prisma/seed-demo-delivery.ts`) are English demo data.

## Prompt B8: due dates, project officers, transcript import

API messages, the new notification and import warnings (English; Chichewa to be written by
the owner).

| Key | English | Chichewa |
|---|---|---|
| OFFICER_NOT_ELIGIBLE not_staff | Choose a staff member | |
| OFFICER_NOT_ELIGIBLE not_active | This staff account is not active | |
| OFFICER_NOT_ELIGIBLE cannot_view_requests | This staff member cannot view requests | |
| OFFICER_NOT_ELIGIBLE sees_all_projects | This staff member already sees every project | |
| OFFICER_NOT_ELIGIBLE no_project_access | This staff member is not assigned to the project; ask an administrator to add them | |
| NO_TRANSCRIPT_AVAILABLE no_transcript (no step) | This order has no transcription step, so there is no transcript to import | |
| NO_TRANSCRIPT_AVAILABLE no_transcript (not started) | The transcription of this order has not been started, so there is no transcript yet | |
| NO_TRANSCRIPT_AVAILABLE not_submitted | The transcript has not been submitted yet; import it once the transcription is submitted | |
| NO_TRANSCRIPT_AVAILABLE other_language | The transcript is in {transcript language}, but these subtitles are in {track language} | |
| import EMPTY_SEGMENT_SKIPPED | An empty segment was skipped / A segment without duration was skipped | |
| import LINE_TOO_LONG | Cue {seq} has a word longer than {n} characters | |
| import TOO_MANY_LINES | Cue {seq} could not be split into {n} lines | |
| import TOO_LONG | Cue {seq} stays on screen longer than {n} seconds | |
| import TOO_SHORT | Cue {seq} is shorter than {n} second(s) | |
| import TRACK_HAS_CUES | The track already has {n} cue(s); saving these cues replaces them | |
| template project_officer_assigned (subject) | {{project_reference}} assigned to you | |
| template project_officer_assigned (email) | Hi {{name}}, {{assigned_by}} made you a responsible officer for project {{project_reference}}: {{project_title}}, for {{client_name}}. [Open the project] | |
| template project_officer_assigned (in-app) | You are now an officer of {{project_reference}} ({{project_title}}). | |

The new demo order "[DEMO] Subtitles: import the transcript (in progress)" reuses the Chichewa
placeholder transcript of the review demo (already listed above for the owner to replace).
