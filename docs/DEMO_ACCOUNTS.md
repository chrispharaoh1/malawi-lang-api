# Demo accounts

Created by `npm run db:seed:demo` (development only; it refuses to run when
`NODE_ENV=production`). Running it again creates nothing that already exists.

**Password:** every demo account uses the same password. Set `DEMO_PASSWORD`
(12+ characters) before seeding to choose it; otherwise a random one is generated and
printed **once** in the seed output. It is not stored anywhere else. To get a new one,
remove the demo users or seed a fresh database.

| Role | Email | Notes |
|------|-------|-------|
| Super admin | superadmin.demo@example.com | All permissions |
| Admin | admin.demo@example.com | Sees every project (projects:view_all); assigns project officers |
| Moderator (demo reviewer) | moderator.demo@example.com | Sees every project (projects:view_all). quality:view, quality:review and quality:approve without tasks:edit: opens GET /admin/tasks/{id}/work and approves or returns submitted tasks only; returned the demo "changes requested" task |
| Officer | officer.demo@example.com | Sees only the projects they are assigned to (Prompt B8): a responsible officer (assigned by admin.demo) of every demo project of client.demo, and of none of orgclient.demo's, so the organisation's demo projects are hidden from them (404). Prepared the demo quotes, confirmed the demo payments; tasks:edit (every task move) |
| Client (organisation) | orgclient.demo@example.com | Owner of "[DEMO] Lilongwe Media Ltd" |
| Client (individual) | client.demo@example.com | |
| Linguist (transcriber) | transcriber.demo@example.com | Transcription, Chichewa and English; available |
| Linguist (translator, subtitler) | translator.demo@example.com | Translation and subtitling, Chichewa and English; available. The demo linguist of the quality review data: one subtitle task in review, one returned with comments, and one in progress to try the transcript import |

Also seeded:

- **Voice artist** "[DEMO] Chikondi": public consent recorded, one placeholder sample
  (2 seconds of silence), published.
- **Projects**, titled "[DEMO] Interview recording (...)", one per state: draft,
  quote sent, awaiting payment, queued, in progress (transcription task with the
  transcriber), delivered (deliverable waiting for the client's answer). They alternate
  between the organisation client and the individual client.
- **Individual client project states**: the individual client (client.demo) has a project in
  each of draft, submitted, quote_sent, awaiting_payment, in_progress, delivered and completed
  (the ones made before are kept with their ids; only missing states are added).
- **Quality review** (`prisma/seed-demo-review.ts`), three orders of the individual client,
  titled "[DEMO] Review: ...", each with a generated 20-second speech-like clip (8 kHz WAV,
  320 KB: synthetic vowel sounds in phrases that follow the lines, not real speech, no licence)
  and its waveform peaks (ready without ffmpeg):
  - *subtitled interview (in review)*: subtitling, Chichewa to English, priority high; the
    subtitle_timing task (translator.demo) is **submitted** with 10 cues: cues 2, 6 and 9 read
    faster than 25 characters per second, cue 5 overlaps cue 4. The Chichewa transcript gives
    the cues their source text. Review it at /admin/quality/{taskId}.
  - *interview transcript (in review)*: transcription, English; the transcribe task
    (transcriber.demo) is **submitted** with 6 segments and 2 speakers.
  - *subtitled interview (changes requested)*: like the first, but the task is **returned** by
    moderator.demo with a reason and two line comments (cues 2 and 5), round 1. The translator
    sees them in GET /work/tasks/{id} (review block, reviewer not named).

  - *Subtitles: import the transcript (in progress)* (Prompt B8; title "[DEMO] Subtitles: import
    the transcript (in progress)"): subtitling of the same clip into Chichewa (no target
    language). The transcribe task is **approved** with the 7-segment Chichewa transcript (two
    segments long enough to be split); the subtitle_timing task (translator.demo) is **in
    progress** with no track yet. Open the subtitle editor, then
    GET /work/subtitle-tracks/{trackId}/transcript-import proposes the cues.

  Each submitted round also has its snapshot in storage (`reviews/tasks/{taskId}/round-1.json`).
  The Chichewa transcript text is a placeholder (see docs/translations-todo.md).
- **Delivery** (`prisma/seed-demo-delivery.ts`), four transcription orders of the individual
  client, titled "[DEMO] Delivery: interview transcript (...)", English, 20-second silent WAV,
  each with the full task chain intake_check (officer, approved) -> transcribe (transcriber.demo)
  -> qa_review (officer) -> deliver, a paid invoice with a confirmed payment, a 4-segment
  transcript with 2 speakers, the submission snapshot and a txt deliverable made from it:
  - *ready to deliver*: every step approved except deliver (queued); transcript v1 draft and a
    **draft** deliverable v1. Publish it from the request page (passes the payment check).
  - *waiting for the client*: v1 **delivered** with a staff message, transcript final; the
    client can approve it or ask for a revision.
  - *revision requested*: v1 delivered, then an **open revision request** from client.demo
    (summary, a timestamp comment at 0:15 and a comment on segment 4); the transcribe task is
    **returned** (with the revision in its instructions), qa_review and deliver are queued
    again; the request is revision_requested. Staff see it in GET /admin/requests/{id}/revisions
    and can accept or decline it (decline window: 72 hours from the seed run).
  - *approved*: v1 **approved** by the client; request and project completed.
- **Delivered files for delivered requests**: every request of a demo client in status
  delivered that has no delivered deliverable (for example REQ-0021 on the development
  database) gets one on the next seed run: version = next number, a file rendered from the
  request's subtitle track or transcript (srt or txt), else a short placeholder; delivered_at
  from the status history, auto-approval at least 7 days ahead. Requests that already have a
  delivered deliverable are left alone.
- **Individual client billing**: a sent quote (the "quote sent" project), a paid invoice
  with a confirmed payment whose receipt can be downloaded (the "queued" project), and an
  extra "awaiting payment" project with an unpaid invoice.
- **Notifications** for the individual client: four in-app notifications, one already read.
- **Bank details** (`payments.bank_details` setting): a placeholder bank account shown for bank
  transfers. Replace it before going live.
- **Linguist pay rates** (PLACEHOLDER values in MWK per unit of the service; the owner sets
  the real ones in Admin > Settings). Assigning a demo task to a linguist gives it a rate, so
  there is no NO_PAY_RATE warning. Settings that already exist are left alone.

  | Setting | Demo value |
  |---------|------------|
  | `pay.task_rates.transcription` | `{ "transcribe": "600", "proofread": "250" }` (per audio minute) |
  | `pay.task_rates.translation` | `{ "translate": "10", "proofread": "4" }` (per word) |
  | `pay.task_rates.subtitling` | `{ "transcribe": "600", "translate": "700", "subtitle_timing": "500", "proofread": "250" }` (per video minute) |
  | `pay.task_rates.voice_over` | `{ "script_check": "1000", "record": "6000", "edit_audio": "2000" }` (per finished minute) |
  | `pay.default_rate.<service>` | Fallback for a task type not listed above: transcription 400, translation 8, subtitling 400, voice_over 3000 |

  Order used when a task is assigned: the linguist skill's `rate_override`, then
  `pay.task_rates.<service>` for the task type, then `pay.default_rate.<service>`. With none,
  the assignment still succeeds with a `NO_PAY_RATE` warning; set the rate with
  `PATCH /admin/tasks/{id}` (`pay_rate`, `currency`).
- **Task order setting** `tasks.wait_for_staff_steps` is not seeded: its default (true) makes
  linguist tasks wait for unfinished staff steps such as the intake check.
- **Waveforms:** the demo source files are short silent WAVs. To make their waveform peaks
  (GET /files/{id}/waveform) run `npm run dev:make-waveforms` (needs ffmpeg).
- **Notification templates** for task_returned, task_approved and task_unblocked (Prompt B5)
  and revision_declined plus the new versions of deliverable_ready, deliverable_approved and
  revision_requested (Prompt B6) are added by `npm run db:seed:templates` (run it once on an
  existing database).
- The seed has no target option (it always uses `DATABASE_URL`), and tests create their own
  users. The idempotency test (`tests/integration/seed-demo.test.ts`) runs the account and
  project part against transcript_test, so the demo accounts exist there too, with a random
  password nobody knows.

All emails use the reserved `example.com` domain, so no real mail is ever delivered.

## Project access and due dates (Prompt B8)

- **Who sees which project.** superadmin.demo, admin.demo and moderator.demo hold
  projects:view_all and see every project. officer.demo sees a project only while they are one
  of its officers or a task in it is assigned to them: every "[DEMO]" project of client.demo, none
  of orgclient.demo's. Log in as officer.demo and open an organisation project by its URL: 404.
  Assign or remove officers at /admin/projects/{id}/officers (admin.demo or superadmin.demo).
  Re-running the demo seed restores this split for the demo projects only.
- **Due dates.** Demo requests without one get due_at = the project's deadline, else created_at
  + the turnaround's hours (requests with no turnaround first get the default turnaround).
