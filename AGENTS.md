# Project: Malawi Language and Media Services API

Backend for a platform selling transcription, Chichewa/English translation,
subtitling/captioning and Malawian-accent voice-over. Clients order through a
website; staff manage orders; linguists do the work. Built in phases:
1 = MVP, 2 = finance and team features, 3 = AI, 4 = partner API.

## Stack
Node.js 22+, TypeScript (strict, ESM), Express 5, PostgreSQL 15 via Prisma 6,
Zod validation, Pino logging, Vitest + Supertest tests.
Added later when a module needs them: Redis + BullMQ (jobs), AWS SDK v3
(S3-compatible file storage), Nodemailer. Do not add other frameworks or
libraries without asking me.

## Environment (already set up and working)
- Windows with PowerShell. Give commands that work in PowerShell.
- Database: PostgreSQL 15, database "transcript", port 5435, schema "public".
  The tables are already imported from docs/schema.sql (96 tables) and read
  into prisma/schema.prisma. DATABASE_URL is in .env. Never print or commit it.
- The prisma generator must stay: provider = "prisma-client-js" with no
  "output" line. Run "npx prisma generate" after any schema.prisma change.
- Existing files: src/app.ts (Express app, /health and /health/ready) and
  src/server.ts. Build on them. Do not recreate or replace them.
- The project is ESM with module "nodenext": relative imports must end in .js
  (example: import { app } from './app.js') even though the files are .ts.
- Scripts: npm run dev, build, start, test, db:pull, db:generate.

## Sources of truth (read before coding)
- docs/schema.sql and prisma/schema.prisma: the database. Never change
  tables, columns or relations without asking me first. Do not rename columns.
- docs/API_Endpoints.md and docs/openapi.yaml: every endpoint, its
  permission and its phase. Match paths, methods and permission names exactly.
  Never invent endpoints. If something is missing or contradictory, stop and ask.

## Architecture
Modular monolith. Each feature is a folder in src/modules/<feature>/ with:
  <feature>.routes.ts      URLs, authentication, permission, validation
  <feature>.controller.ts  reads request, calls service, sends response
  <feature>.service.ts     all business rules
  <feature>.repository.ts  all Prisma queries (nothing else touches the database)
  <feature>.schema.ts      Zod schemas and inferred types
  <feature>.test.ts        tests
Flow: routes -> controller -> service -> repository. Never skip a layer.
Controllers never call Prisma. Repositories never check permissions.
Services never read req or res.
Shared code: src/config, src/lib (Prisma, Redis, storage, mail, payment
adapters), src/middleware, src/common (errors, pagination, money, dates),
src/services (pricing, status machine, permissions, notifications, audit),
src/jobs (background workers), src/routes/index.ts (mounts all modules
under /api/v1).

## Rules
- Base path is /api/v1. JSON in the API is snake_case; code is camelCase.
- Errors: throw AppError subclasses. The error handler always returns
  { error: { code, message, details, request_id } } with correct HTTP status.
- Auth: JWT bearer (15 minute access token, rotating refresh token), argon2
  password hashing. Partner API uses the X-API-Key header.
- Admin endpoints use requirePermission("module:action"). Apply the user's
  scope (all, team, own, organisation) inside the database query, not after.
- Clients see only their own or their organisation's records. Linguists see
  only tasks assigned to them.
- Lists support page, page_size (max 100), q and sort. Messages use cursor
  pagination.
- Money endpoints (payments) require the Idempotency-Key header.
- Money is stored and calculated as decimal, never floating point.
  Currencies are MWK and USD.
- Files: uploads go directly to storage using signed multipart URLs, so they
  can resume. Downloads use short-lived signed URLs. Every download is written
  to the audit log. Never stream large files through the API.
- Every staff write action calls the audit service with before and after values.
- Validate all request bodies, params and queries with Zod (.strict() on bodies).
  Never accept fields the endpoint does not document.
- Never return password hashes, tokens or secrets. Never log secrets, tokens,
  passwords or full payment details.
- Secrets only come from environment variables, validated in src/config/env.ts.
- Text sent to users follows the Accept-Language header (en or ny).
- Every endpoint gets tests: success, permission denied, invalid input.

## Phases
Build Phase 1 endpoints first. For Phase 2, 3 and 4 endpoints leave a
// TODO(phase-N) comment and do not build them unless I ask.

## Done means
npm run build and npm test pass, the server starts with npm run dev, and the
endpoints behave as docs/API_Endpoints.md says. Run these before saying you
are finished.

Test database upkeep: tests never delete their rows, so transcript_test grows
with every run and staff alerts (sent to every matching staff member) get
slower. When the suite slows down or tests start timing out, run
npm run db:test:setup (recreates transcript_test from docs/schema.sql; it
refuses any database not ending in _test). Tests that need notification
templates seed them themselves.

## Working style
- Work on one module or prompt at a time.
- Before coding, list the endpoints you will build, the tables they use and
  any questions. Wait for my go-ahead if anything is unclear.
- Make small, focused changes. Do not refactor or reformat unrelated files.
- Never delete files, drop tables, reset the database or run destructive
  commands without asking me.
- When finished, give a short summary of what you built, what you tested,
  and anything left undone.

## Folder structure
  Full folder tree: docs/Folder_Structure.md. Create folders and files from it as modules are built.