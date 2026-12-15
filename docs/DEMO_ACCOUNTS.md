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
| Admin | admin.demo@example.com | |
| Moderator | moderator.demo@example.com | |
| Officer | officer.demo@example.com | Prepared the demo quotes, confirmed the demo payments |
| Client (organisation) | orgclient.demo@example.com | Owner of "[DEMO] Lilongwe Media Ltd" |
| Client (individual) | client.demo@example.com | |
| Linguist (transcriber) | transcriber.demo@example.com | Transcription, Chichewa and English; available |
| Linguist (translator, subtitler) | translator.demo@example.com | Translation and subtitling, Chichewa and English; available |

Also seeded:

- **Voice artist** "[DEMO] Chikondi": public consent recorded, one placeholder sample
  (2 seconds of silence), published.
- **Projects**, titled "[DEMO] Interview recording (...)", one per state: draft,
  quote sent, awaiting payment, queued, in progress (transcription task with the
  transcriber), delivered (deliverable waiting for the client's answer). They alternate
  between the organisation client and the individual client.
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
- No second set of demo accounts for the test database: the seed has no target option (it
  always uses `DATABASE_URL`), and tests create their own users.

All emails use the reserved `example.com` domain, so no real mail is ever delivered.
