/**
 * Demo accounts and projects for db:seed:demo (development only; seed-demo.ts refuses to run
 * in production). Idempotent: users are found by email, projects by their "[DEMO]" title;
 * anything that exists is left alone.
 *
 *   one user per staff role       super_admin, admin, moderator, officer
 *   clients                       an organisation owner, and an individual client
 *   linguists                     a transcriber; a translator and subtitler (both available)
 *   voice artist                  public consent recorded, one 2-second silent WAV sample
 *   projects                      draft, quote_sent, awaiting_payment, queued, in_progress,
 *                                 delivered; the individual client also has an unpaid invoice
 *                                 (awaiting_payment) and a paid one with a confirmed payment
 *                                 (queued), so receipts can be downloaded
 *   notifications                 a few in-app notifications for the individual client
 *   project officers (Prompt B8)  officer.demo is a responsible officer of the individual
 *                                 client's demo projects only (assigned by admin.demo); the
 *                                 organisation client's demo projects have no officer, so
 *                                 officer.demo does not see them; admin.demo, superadmin.demo
 *                                 and moderator.demo see every project
 *   due dates (Prompt B8)         demo requests without due_at get the project deadline, else
 *                                 created_at + their turnaround's hours (the migration's rule)
 *
 * Password: DEMO_PASSWORD (12+ characters) for every demo account, otherwise one random
 * password, printed once when accounts are created. Emails: <role>.demo@example.com
 * (docs/DEMO_ACCOUNTS.md).
 */
import { createHash, randomUUID } from 'node:crypto';
import type { Prisma, PrismaClient } from '@prisma/client';
import { generateToken, hashPassword } from '../src/common/crypto.js';
import { storage, storageKeys } from '../src/lib/storage.js';
import {
  backfillDeliverableReadyNotifications,
  backfillDeliveredFiles,
  seedDeliveryDemo,
} from './seed-demo-delivery.js';
import { seedReviewDemo } from './seed-demo-review.js';

type Db = PrismaClient;
type Result = { table: string; inserted: number | string };

export const DEMO_DOMAIN = 'example.com';
const email = (name: string) => `${name}.demo@${DEMO_DOMAIN}`;
const DEMO = '[DEMO]';
const DAY = 86_400_000;

export const DEMO_ACCOUNTS = [
  { key: 'superadmin', name: 'Demo Super Admin', type: 'staff', role: 'super_admin' },
  { key: 'admin', name: 'Demo Admin', type: 'staff', role: 'admin' },
  { key: 'moderator', name: 'Demo Moderator', type: 'staff', role: 'moderator' },
  { key: 'officer', name: 'Demo Officer', type: 'staff', role: 'officer' },
  { key: 'orgclient', name: 'Demo Organisation Client', type: 'client', role: 'client' },
  { key: 'client', name: 'Demo Individual Client', type: 'client', role: 'client' },
  { key: 'transcriber', name: 'Demo Transcriber', type: 'linguist', role: 'linguist' },
  { key: 'translator', name: 'Demo Translator', type: 'linguist', role: 'linguist' },
] as const;
type AccountKey = (typeof DEMO_ACCOUNTS)[number]['key'];
export const demoEmail = (key: AccountKey) => email(key);

/** Two seconds of 8 kHz mono 16-bit silence (voice sample placeholder). */
export function silentWav(seconds = 2): Buffer {
  const rate = 8000;
  const data = Buffer.alloc(rate * 2 * seconds);
  const h = Buffer.alloc(44);
  h.write('RIFF', 0);
  h.writeUInt32LE(36 + data.length, 4);
  h.write('WAVEfmt ', 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36);
  h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');

/** Stores a small object and its files row. */
export async function storedFile(
  db: Db,
  input: {
    projectId: string | null;
    uploadedBy: string | null;
    kind: string;
    name: string;
    mime: string;
    body: Buffer;
    durationSeconds?: number;
  },
) {
  const id = randomUUID();
  const key = input.projectId
    ? storageKeys.project(input.projectId, id, input.name)
    : storageKeys.site(id, input.name);
  await storage().putObject(key, input.body, input.mime);
  const data = {
    id,
    project_id: input.projectId,
    uploaded_by: input.uploadedBy,
    kind: input.kind,
    original_name: input.name,
    storage_key: key,
    mime_type: input.mime,
    size_bytes: BigInt(input.body.length),
    duration_seconds: input.durationSeconds ?? null,
    checksum_sha256: sha256(input.body),
    upload_status: 'complete',
    scan_status: 'clean',
  } satisfies Prisma.filesUncheckedCreateInput;
  return db.files.create({ data, select: { id: true } });
}

function demoPassword(): { password: string; generated: boolean } {
  const fromEnv = process.env.DEMO_PASSWORD?.trim();
  if (fromEnv) {
    if (fromEnv.length < 12) throw new Error('DEMO_PASSWORD must be at least 12 characters');
    return { password: fromEnv, generated: false };
  }
  return { password: `Demo-${generateToken(12)}`, generated: true };
}

async function seedAccounts(db: Db): Promise<{ ids: Map<AccountKey, string>; result: Result }> {
  const { password, generated } = demoPassword();
  let hash: string | null = null;
  const ids = new Map<AccountKey, string>();
  let created = 0;
  for (const account of DEMO_ACCOUNTS) {
    const existing = await db.users.findUnique({
      where: { email: email(account.key) },
      select: { id: true },
    });
    if (existing) {
      ids.set(account.key, existing.id);
      continue;
    }
    hash ??= await hashPassword(password);
    const role = await db.roles.findUniqueOrThrow({
      where: { slug: account.role },
      select: { id: true },
    });
    const data = {
      email: email(account.key),
      full_name: account.name,
      user_type: account.type,
      status: 'active',
      password_hash: hash,
      email_verified_at: new Date(),
    } satisfies Prisma.usersUncheckedCreateInput;
    const user = await db.users.create({ data, select: { id: true } });
    await db.user_roles.create({ data: { user_id: user.id, role_id: role.id } });
    ids.set(account.key, user.id);
    created += 1;
  }
  if (created > 0) {
    console.warn('');
    console.warn(`Demo accounts created: ${created}. Every demo account signs in with:`);
    console.warn(
      generated
        ? `  password: ${password}   (generated; shown only now; set DEMO_PASSWORD to choose one)`
        : '  the DEMO_PASSWORD you set',
    );
    console.warn('');
  }
  return { ids, result: { table: 'users (demo accounts)', inserted: created } };
}

async function seedOrganisation(db: Db, ownerId: string): Promise<{ id: string; result: Result }> {
  const name = `${DEMO} Lilongwe Media Ltd`;
  const existing = await db.organisations.findFirst({ where: { name }, select: { id: true } });
  if (existing) return { id: existing.id, result: { table: 'organisations', inserted: 0 } };
  const org = await db.organisations.create({
    data: {
      name,
      org_type: 'media',
      billing_email: email('orgclient'),
    } satisfies Prisma.organisationsUncheckedCreateInput,
    select: { id: true },
  });
  await db.organisation_members.create({
    data: {
      organisation_id: org.id,
      user_id: ownerId,
      org_role: 'owner',
      status: 'active',
    } satisfies Prisma.organisation_membersUncheckedCreateInput,
  });
  return { id: org.id, result: { table: 'organisations', inserted: 1 } };
}

async function seedLinguists(
  db: Db,
  ids: Map<AccountKey, string>,
  services: Map<string, string>,
  languages: Map<string, string>,
): Promise<Result> {
  const skills: Record<'transcriber' | 'translator', [string, string][]> = {
    transcriber: [
      ['transcription', 'ny'],
      ['transcription', 'en'],
    ],
    translator: [
      ['translation', 'ny'],
      ['translation', 'en'],
      ['subtitling', 'ny'],
      ['subtitling', 'en'],
    ],
  };
  let created = 0;
  for (const key of ['transcriber', 'translator'] as const) {
    const userId = ids.get(key)!;
    if (
      await db.linguist_profiles.findUnique({ where: { user_id: userId }, select: { id: true } })
    ) {
      continue;
    }
    const profile = await db.linguist_profiles.create({
      data: {
        user_id: userId,
        availability: 'available',
        tier: 'standard',
        nda_signed_at: new Date(),
      } satisfies Prisma.linguist_profilesUncheckedCreateInput,
      select: { id: true },
    });
    for (const [service, language] of skills[key]) {
      await db.linguist_skills.create({
        data: {
          linguist_id: profile.id,
          service_id: services.get(service)!,
          language_id: languages.get(language)!,
          level: 'standard',
        } satisfies Prisma.linguist_skillsUncheckedCreateInput,
      });
    }
    created += 1;
  }
  return { table: 'linguist_profiles', inserted: created };
}

async function seedVoiceArtist(db: Db, languages: Map<string, string>): Promise<Result> {
  const name = `${DEMO} Chikondi`;
  if (await db.voice_artists.findFirst({ where: { display_name: name }, select: { id: true } })) {
    return { table: 'voice_artists', inserted: 0 };
  }
  const artist = await db.voice_artists.create({
    data: {
      display_name: name,
      gender: 'female',
      accent: 'Central Malawian',
      languages: ['ny', 'en'],
      tone_tags: ['warm', 'clear'],
      bio: 'Placeholder voice artist for demos.',
      public_consent_at: new Date(),
      is_public: true,
    } satisfies Prisma.voice_artistsUncheckedCreateInput,
    select: { id: true },
  });
  const file = await storedFile(db, {
    projectId: null,
    uploadedBy: null,
    kind: 'asset',
    name: 'demo-sample.wav',
    mime: 'audio/wav',
    body: silentWav(2),
    durationSeconds: 2,
  });
  await db.voice_samples.create({
    data: {
      voice_artist_id: artist.id,
      file_id: file.id,
      title: 'Placeholder sample (2 s of silence)',
      language_id: languages.get('ny') ?? null,
      duration_seconds: 2,
      is_public: true,
    } satisfies Prisma.voice_samplesUncheckedCreateInput,
  });
  return { table: 'voice_artists', inserted: 1 };
}

/** One project per state, alternating between the two clients (order kept: ids stay stable). */
const PROJECT_STATES = [
  'draft',
  'quote_sent',
  'awaiting_payment',
  'queued',
  'in_progress',
  'delivered',
] as const;
/** Every state a demo project can be seeded in, in lifecycle order. */
const LIFECYCLE = [
  'draft',
  'submitted',
  'quote_sent',
  'awaiting_payment',
  'queued',
  'in_progress',
  'delivered',
  'completed',
] as const;
type DemoState = (typeof LIFECYCLE)[number];
const at = (s: DemoState, from: DemoState) => LIFECYCLE.indexOf(s) >= LIFECYCLE.indexOf(from);
/**
 * The individual client has a project in each of these (Prompt B5); the ones the per-state
 * loop or the unpaid-invoice project already made are found by title and kept.
 */
const CLIENT_STATES: readonly DemoState[] = [
  'draft',
  'submitted',
  'quote_sent',
  'awaiting_payment',
  'in_progress',
  'delivered',
  'completed',
];

/** Request status for a project status (the draft's request is still "submitted"). */
const requestStatus = (s: DemoState) => (s === 'draft' ? 'submitted' : s);

async function seedProject(
  db: Db,
  state: DemoState,
  input: {
    clientId: string;
    organisationId: string | null;
    transcriberId: string;
    staffId: string;
    serviceId: string;
    languageId: string;
  },
): Promise<boolean> {
  const title = `${DEMO} Interview recording (${state.replace('_', ' ')})`;
  if (
    await db.projects.findFirst({
      where: { title, client_user_id: input.clientId },
      select: { id: true },
    })
  ) {
    return false;
  }
  const now = Date.now();
  const unitPrice = '1000.0000';
  const quantity = '12.000';
  const total = '12000.00';
  const project = await db.projects.create({
    data: {
      client_user_id: input.clientId,
      organisation_id: input.organisationId,
      title,
      status: state,
      currency: 'MWK',
      total_amount: state === 'draft' ? '0' : total,
      ...(state !== 'draft' && { submitted_at: new Date(now - 10 * DAY) }),
      ...(state === 'completed' && { completed_at: new Date(now - DAY) }),
    } satisfies Prisma.projectsUncheckedCreateInput,
    select: { id: true },
  });
  const source = await storedFile(db, {
    projectId: project.id,
    uploadedBy: input.clientId,
    kind: 'source',
    name: 'interview.wav',
    mime: 'audio/wav',
    body: silentWav(2),
    durationSeconds: 2,
  });
  const request = await db.service_requests.create({
    data: {
      project_id: project.id,
      service_id: input.serviceId,
      file_id: source.id,
      source_language_id: input.languageId,
      status: requestStatus(state),
      quantity,
      unit: 'audio_minute',
      unit_price: unitPrice,
      line_total: total,
      currency: 'MWK',
    } satisfies Prisma.service_requestsUncheckedCreateInput,
    select: { id: true },
  });
  if (state === 'draft' || state === 'submitted') return true;

  const quote = await db.quotes.create({
    data: {
      project_id: project.id,
      status: state === 'quote_sent' ? 'sent' : 'accepted',
      currency: 'MWK',
      subtotal: total,
      total,
      prepared_by: input.staffId,
      sent_at: new Date(now - 9 * DAY),
      valid_until: new Date(now + 5 * DAY),
      ...(state !== 'quote_sent' && {
        accepted_at: new Date(now - 8 * DAY),
        accepted_by: input.clientId,
        terms_version: 'demo',
      }),
    } satisfies Prisma.quotesUncheckedCreateInput,
    select: { id: true },
  });
  await db.quote_items.create({
    data: {
      quote_id: quote.id,
      service_request_id: request.id,
      description: 'Transcription, Chichewa (12 minutes)',
      quantity,
      unit: 'audio_minute',
      unit_price: unitPrice,
      line_total: total,
    } satisfies Prisma.quote_itemsUncheckedCreateInput,
  });
  if (state === 'quote_sent') return true;

  const paid = at(state, 'queued');
  const invoice = await db.invoices.create({
    data: {
      project_id: project.id,
      quote_id: quote.id,
      organisation_id: input.organisationId,
      client_user_id: input.clientId,
      status: paid ? 'paid' : 'issued',
      currency: 'MWK',
      subtotal: total,
      total,
      amount_paid: paid ? total : '0',
      billing_snapshot: { type: 'individual', name: 'Demo client', tax_rate_percent: '0.00' },
      issued_at: new Date(now - 8 * DAY),
      due_at: new Date(now + 7 * DAY),
      ...(paid && { paid_at: new Date(now - 7 * DAY) }),
      invoice_items: {
        create: [
          {
            service_request_id: request.id,
            description: 'Transcription, Chichewa (12 minutes)',
            quantity,
            unit_price: unitPrice,
            line_total: total,
          },
        ],
      },
    } satisfies Prisma.invoicesUncheckedCreateInput,
    select: { id: true },
  });
  if (!paid) return true;

  await db.payments.create({
    data: {
      invoice_id: invoice.id,
      client_user_id: input.clientId,
      method: 'bank_transfer',
      idempotency_key: `demo-${invoice.id}`,
      amount: total,
      currency: 'MWK',
      status: 'confirmed',
      confirmed_at: new Date(now - 7 * DAY),
      confirmed_by: input.staffId,
    } satisfies Prisma.paymentsUncheckedCreateInput,
  });
  if (state === 'queued') return true;

  const delivered = at(state, 'delivered');
  await db.tasks.create({
    data: {
      service_request_id: request.id,
      task_type: 'intake_check',
      sequence: 1,
      status: 'approved',
      approved_at: new Date(now - 6 * DAY),
    } satisfies Prisma.tasksUncheckedCreateInput,
  });
  await db.tasks.create({
    data: {
      service_request_id: request.id,
      task_type: 'transcribe',
      sequence: 2,
      assignee_id: input.transcriberId,
      status: delivered ? 'approved' : 'in_progress',
      assigned_at: new Date(now - 6 * DAY),
      started_at: new Date(now - 5 * DAY),
      due_at: new Date(now + 2 * DAY),
      ...(delivered && {
        submitted_at: new Date(now - 3 * DAY),
        approved_at: new Date(now - 2 * DAY),
      }),
    } satisfies Prisma.tasksUncheckedCreateInput,
  });
  if (!delivered) return true;

  const file = await storedFile(db, {
    projectId: project.id,
    uploadedBy: input.staffId,
    kind: 'deliverable',
    name: 'interview-transcript.txt',
    mime: 'text/plain',
    body: Buffer.from('[DEMO] Placeholder transcript.\n'),
  });
  await db.deliverables.create({
    data: {
      service_request_id: request.id,
      file_id: file.id,
      format: 'txt',
      status: state === 'completed' ? 'approved' : 'delivered',
      delivered_at: new Date(now - DAY),
      auto_complete_at: new Date(now + 13 * DAY),
      ...(state === 'completed' && { client_approved_at: new Date(now - DAY) }),
      created_by: input.staffId,
    } satisfies Prisma.deliverablesUncheckedCreateInput,
  });
  return true;
}

/**
 * In-app notifications for the individual client (the bell and notification list), one of
 * them already read. Skipped when the client has any notification.
 */
async function seedClientNotifications(db: Db, clientId: string): Promise<Result> {
  if (await db.notifications.findFirst({ where: { user_id: clientId }, select: { id: true } })) {
    return { table: 'notifications (demo client)', inserted: 0 };
  }
  const now = Date.now();
  const rows = [
    {
      event_type: 'quote_sent',
      title: 'Your quote is ready',
      body: `${DEMO} Your quote for "Interview recording" is ready to review.`,
      ageDays: 9,
      read: true,
    },
    {
      event_type: 'invoice_issued',
      title: 'Invoice issued',
      body: `${DEMO} An invoice for "Interview recording" is waiting for payment.`,
      ageDays: 3,
      read: false,
    },
    {
      event_type: 'payment_confirmed',
      title: 'Payment received',
      body: `${DEMO} We received your payment. Thank you.`,
      ageDays: 2,
      read: false,
    },
    {
      event_type: 'new_message',
      title: 'New message',
      body: `${DEMO} The project officer sent you a message.`,
      ageDays: 1,
      read: false,
    },
  ];
  for (const row of rows) {
    const createdAt = new Date(now - row.ageDays * DAY);
    await db.notifications.create({
      data: {
        user_id: clientId,
        event_type: row.event_type,
        title: row.title,
        body: row.body,
        data: { demo: true },
        is_read: row.read,
        read_at: row.read ? createdAt : null,
        created_at: createdAt,
      } satisfies Prisma.notificationsUncheckedCreateInput,
    });
  }
  return { table: 'notifications (demo client)', inserted: rows.length };
}

/**
 * officer.demo is an officer of the individual client's demo projects and of none of the
 * organisation client's (Prompt B8). Re-running sets the same split again: the demo
 * organisation's projects lose officer.demo (also as their assigned officer); real projects are
 * never touched.
 */
async function seedProjectOfficers(db: Db, ids: Map<string, string>): Promise<Result> {
  const officerId = ids.get('officer')!;
  const demo = (clientKey: string) =>
    db.projects.findMany({
      where: { client_user_id: ids.get(clientKey)!, title: { startsWith: DEMO } },
      select: { id: true, assigned_officer_id: true },
    });
  const [mine, others] = [await demo('client'), await demo('orgclient')];
  const added = await db.project_officers.createMany({
    data: mine.map((p) => ({
      project_id: p.id,
      user_id: officerId,
      assigned_by: ids.get('admin')!,
    })),
    skipDuplicates: true,
  });
  await db.projects.updateMany({
    where: { id: { in: mine.map((p) => p.id) }, assigned_officer_id: null },
    data: { assigned_officer_id: officerId },
  });
  const otherIds = others.map((p) => p.id);
  await db.project_officers.deleteMany({
    where: { project_id: { in: otherIds }, user_id: officerId },
  });
  await db.projects.updateMany({
    where: { id: { in: otherIds }, assigned_officer_id: officerId },
    data: { assigned_officer_id: null },
  });
  await db.service_requests.updateMany({
    where: { project_id: { in: otherIds }, assigned_officer_id: officerId },
    data: { assigned_officer_id: null },
  });
  return { table: 'project_officers (officer.demo)', inserted: added.count };
}

/**
 * Demo requests without a due date get one (the rule of the Prompt B8 migration): those with no
 * turnaround first get the default turnaround, so they have a standard due date.
 */
async function backfillDemoDueDates(db: Db): Promise<Result> {
  await db.$executeRaw`
    UPDATE service_requests sr
       SET turnaround_id = d.id
      FROM projects p,
           (SELECT id FROM turnaround_options
             WHERE is_default AND is_active AND service_id IS NULL
             ORDER BY created_at LIMIT 1) d
     WHERE p.id = sr.project_id
       AND sr.turnaround_id IS NULL
       AND p.title LIKE '[DEMO]%'`;
  const updated = await db.$executeRaw`
    UPDATE service_requests sr
       SET due_at = COALESCE(p.deadline_at, sr.created_at + make_interval(hours => t.hours))
      FROM projects p, turnaround_options t
     WHERE p.id = sr.project_id
       AND t.id = sr.turnaround_id
       AND sr.due_at IS NULL
       AND p.title LIKE '[DEMO]%'`;
  await db.$executeRaw`
    UPDATE service_requests sr
       SET deadline_shorter_than_turnaround =
           (p.deadline_at IS NOT NULL
            AND p.deadline_at < sr.created_at + make_interval(hours => t.hours))
      FROM projects p, turnaround_options t
     WHERE p.id = sr.project_id
       AND t.id = sr.turnaround_id
       AND p.title LIKE '[DEMO]%'`;
  return { table: 'service_requests (demo due dates filled)', inserted: updated };
}

/** Accounts, organisation, linguists, voice artist and one project per state. */
export async function seedDemoAccounts(
  db: Db,
  services: Map<string, string>,
  languages: Map<string, string>,
): Promise<Result[]> {
  const { ids, result } = await seedAccounts(db);
  const org = await seedOrganisation(db, ids.get('orgclient')!);
  const results = [
    result,
    org.result,
    await seedLinguists(db, ids, services, languages),
    await seedVoiceArtist(db, languages),
  ];
  let projects = 0;
  for (const [i, state] of PROJECT_STATES.entries()) {
    // Alternate between the organisation's client and the individual client.
    const forOrg = i % 2 === 0;
    const created = await seedProject(db, state, {
      clientId: ids.get(forOrg ? 'orgclient' : 'client')!,
      organisationId: forOrg ? org.id : null,
      transcriberId: ids.get('transcriber')!,
      staffId: ids.get('officer')!,
      serviceId: services.get('transcription')!,
      languageId: languages.get('ny')!,
    });
    if (created) projects += 1;
  }
  results.push({ table: 'projects (one per state)', inserted: projects });

  // The individual client also gets an unpaid invoice (the per-state awaiting_payment project
  // belongs to the organisation client); their queued project already has a paid invoice.
  const unpaid = await seedProject(db, 'awaiting_payment', {
    clientId: ids.get('client')!,
    organisationId: null,
    transcriberId: ids.get('transcriber')!,
    staffId: ids.get('officer')!,
    serviceId: services.get('transcription')!,
    languageId: languages.get('ny')!,
  });
  results.push({ table: 'projects (client unpaid invoice)', inserted: unpaid ? 1 : 0 });

  // The individual client's projects in every state the client portal shows.
  let clientStates = 0;
  for (const state of CLIENT_STATES) {
    const created = await seedProject(db, state, {
      clientId: ids.get('client')!,
      organisationId: null,
      transcriberId: ids.get('transcriber')!,
      staffId: ids.get('officer')!,
      serviceId: services.get('transcription')!,
      languageId: languages.get('ny')!,
    });
    if (created) clientStates += 1;
  }
  results.push({ table: 'projects (client, every state)', inserted: clientStates });

  // Quality review: work in review and returned work (prisma/seed-demo-review.ts).
  results.push(
    await seedReviewDemo(db, {
      clientId: ids.get('client')!,
      officerId: ids.get('officer')!,
      moderatorId: ids.get('moderator')!,
      translatorId: ids.get('translator')!,
      transcriberId: ids.get('transcriber')!,
      services,
      languages,
    }),
  );
  // Delivery: ready to deliver, waiting, revision requested, approved (prisma/seed-demo-delivery.ts).
  results.push(
    await seedDeliveryDemo(db, {
      clientId: ids.get('client')!,
      officerId: ids.get('officer')!,
      transcriberId: ids.get('transcriber')!,
      services,
      languages,
    }),
  );
  // Every delivered request of a demo client has a delivered file (REQ-0021 and the like).
  results.push(await backfillDeliveredFiles(db, [ids.get('client')!, ids.get('orgclient')!]));
  results.push(
    await backfillDeliverableReadyNotifications(db, [ids.get('client')!, ids.get('orgclient')!]),
  );
  results.push(await seedClientNotifications(db, ids.get('client')!));
  results.push(await seedProjectOfficers(db, ids));
  results.push(await backfillDemoDueDates(db));
  return results;
}
