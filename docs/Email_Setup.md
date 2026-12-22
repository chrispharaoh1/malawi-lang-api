# Email setup

The API sends email with Nodemailer (`src/lib/mailer.ts`). Every notification email goes
through the `send-email` job queue (pg-boss, `src/jobs/queues.ts`). A failed send is retried
5 times with backoff from 30 seconds up to 1 hour, and then marked `failed` on its
`notification_deliveries` row. Email bodies, one-time links, the SMTP user and the SMTP
password are never logged.

## Variables

| Variable | Example | Notes |
|---|---|---|
| `EMAIL_PROVIDER` | `smtp` | `log` (default when empty), `outbox` or `smtp`. Production requires `smtp`. |
| `SMTP_HOST` | `smtp.gmail.com` | Required when `EMAIL_PROVIDER=smtp`. |
| `SMTP_PORT` | `587` | Empty: `465` when `SMTP_SECURE=true`, otherwise `587`. |
| `SMTP_SECURE` | `false` | `true` = TLS from the start (port 465). `false`/empty = STARTTLS (port 587). |
| `SMTP_USER` | `you@gmail.com` | Secret. Set together with `SMTP_PASSWORD`. Required in production. |
| `SMTP_PASSWORD` | (app password) | Secret. Required in production. Never commit it. |
| `MAIL_FROM` | `no-reply@yourdomain.mw` | Sender address. Required with `smtp`. May be `Name <address>` when `MAIL_FROM_NAME` is empty. |
| `MAIL_FROM_NAME` | `Malawi Language Services` | Sender display name. |

### What each provider does

- **log**: the default in development and test. It sends nothing and writes only the masked
  recipient (`ja***@example.mw`) and the subject to the log.
- **outbox**: development only. It sends nothing. Each email is written as an `.eml` file to
  `./outbox-dev`. Open the file in any mail program to read it and click its verify or reset
  link.
- **smtp**: sends for real.

### Startup checks

The server refuses to start, printing only variable names, when:
- `NODE_ENV=production` and `EMAIL_PROVIDER` is empty, `log` or `outbox`.
- `EMAIL_PROVIDER=smtp` and `SMTP_HOST` or `MAIL_FROM` is missing.
- `NODE_ENV=production` with `smtp`, and `SMTP_USER` or `SMTP_PASSWORD` is missing.
- Only one of `SMTP_USER` and `SMTP_PASSWORD` is set.
- `MAIL_FROM` is not an email address.

### Other things needed for emails to arrive

- **Templates**: `npm run db:seed:templates` must have been run once on the database.
  Without a template, no email is queued.
- **A worker**: something must process the queue. In development the API runs the job
  workers itself (`RUN_WORKER_IN_API`, on by default in development). In production, run
  `npm run worker` (or `node` on the built worker) next to the API, or set
  `RUN_WORKER_IN_API=true`.

## Testing with Gmail (development only)

1. Turn on 2-Step Verification on the Google account (Google Account > Security).
2. Create an app password at https://myaccount.google.com/apppasswords. Copy the 16
   characters; Google shows them only once.
3. In `.env`:

   ```
   EMAIL_PROVIDER=smtp
   SMTP_HOST=smtp.gmail.com
   SMTP_PORT=587
   SMTP_SECURE=false
   SMTP_USER=your.address@gmail.com
   SMTP_PASSWORD=<the app password, without spaces>
   MAIL_FROM=your.address@gmail.com
   MAIL_FROM_NAME=Malawi Language Services (test)
   ```

   `MAIL_FROM` must be the Gmail address itself, or an alias added under Gmail > Settings >
   Accounts > "Send mail as". Otherwise Gmail rewrites the sender.
4. Send a test:

   ```powershell
   npm run dev:send-test-email -- someone@example.com
   ```

   It prints `sent: ...`, `not sent: EMAIL_PROVIDER=log ...` or `failed: <reason>`.
   `EAUTH` means the user or app password is wrong. `ETIMEDOUT` or `ECONNECTION` usually
   means a firewall is blocking the port. Try 465 with `SMTP_SECURE=true`.
5. The admin page has a matching check: `POST /api/v1/admin/integrations/email/test`
   sends to your own address.

Gmail limits personal accounts to about 500 recipients a day and may block automated mail.
Do not use it in production.

## Moving to a production provider

1. **Pick a transactional email provider that offers SMTP**, for example Amazon SES,
   Postmark, Mailgun, Brevo or SendGrid. Create SMTP credentials there and put them in the
   production environment (never in git):

   ```
   NODE_ENV=production
   EMAIL_PROVIDER=smtp
   SMTP_HOST=<provider host>
   SMTP_PORT=587
   SMTP_SECURE=false
   SMTP_USER=<provider SMTP user>
   SMTP_PASSWORD=<provider SMTP password>
   MAIL_FROM=no-reply@yourdomain.mw
   MAIL_FROM_NAME=Malawi Language Services
   ```

   Many cloud hosts block port 25. Use 587 (STARTTLS) or 465 (`SMTP_SECURE=true`).
2. **Verify the sending domain** in the provider's dashboard. It gives you DNS records to add
   at your domain's DNS host:
   - **SPF**: a TXT record on the domain, for example
     `v=spf1 include:<provider's SPF domain> ~all`. A domain may have only **one** SPF
     record. If one exists (for example for Google Workspace), add the provider's `include:`
     to it instead of adding a second record.
   - **DKIM**: one or more CNAME or TXT records at `<selector>._domainkey.yourdomain.mw`,
     copied exactly from the provider. They let receivers check that the provider signed
     the mail for your domain.
   - **DMARC** (recommended): a TXT record at `_dmarc.yourdomain.mw`. Start with
     `v=DMARC1; p=none; rua=mailto:dmarc@yourdomain.mw`. Once reports show SPF and DKIM
     passing, move to `p=quarantine` and later `p=reject`.
   - Some providers also ask for a custom return-path or bounce domain (a CNAME). Add it.
     This aligns SPF with your domain.
3. **Wait for DNS**, which can take minutes to hours, until the provider shows the domain as
   verified. Some providers (Amazon SES, for example) start in a sandbox that only sends to
   verified addresses. Ask them for production access.
4. **Check delivery**: send a test (admin integrations test, or a password reset). In Gmail
   use "Show original" and look for `SPF: PASS`, `DKIM: PASS` and `DMARC: PASS`.
5. **Watch failures**: `notification_deliveries` rows with status `failed` and their
   `error` column show what the SMTP server answered.

## Which emails are sent

All events in `src/services/notification-events.ts` have an English email template
(`prisma/notification-templates.ts`) and go through the provider above when the recipient has
an email address. Account emails (verify email, password reset, invitation) are always sent,
whatever the user's preferences. Other events follow `notification_preferences` (no row means
on). An invitation to someone without an email address goes by SMS instead. `new_message`
sends at most one email per conversation per recipient every 15 minutes, and none when the
conversation is muted. Messages in between are in-app only.
