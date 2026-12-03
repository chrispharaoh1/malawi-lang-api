/**
 * Seed: only adds what docs/schema.sql does not. Safe to run any number of times.
 *
 *   npm run db:seed
 *
 * 1. Checks the starter data from docs/schema.sql exists (roles, permissions, role
 *    permissions, services, languages). If anything is missing it prints what and stops.
 * 2. Creates the first Super Admin from SEED_ADMIN_EMAIL, SEED_ADMIN_PASSWORD and
 *    SEED_ADMIN_NAME. If a user with that email already exists, nothing is changed.
 *
 * The password is never printed or logged.
 */
import 'dotenv/config';
import { pathToFileURL } from 'node:url';
import { Prisma, PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { hashPassword } from '../src/common/crypto.js';
import { SYSTEM_ROLES } from '../src/config/constants.js';
import { PERMISSIONS } from '../src/config/permissions.js';

/** Starter rows inserted by docs/schema.sql. */
export const REQUIRED_SERVICES = ['transcription', 'translation', 'subtitling', 'voice_over'];
export const REQUIRED_LANGUAGES = ['ny', 'en', 'tum', 'yao', 'lom', 'sen'];

type Db = PrismaClient | Prisma.TransactionClient;

/* ------------------------------------------------------------------------- */
/* 1. Starter data check                                                     */
/* ------------------------------------------------------------------------- */

const missingFrom = (required: readonly string[], found: { key: string }[]) => {
  const present = new Set(found.map((f) => f.key));
  return required.filter((key) => !present.has(key));
};

/** Returns a description of every missing starter row; empty when all is present. */
export async function findMissingStarterData(db: Db): Promise<string[]> {
  const roles = await db.roles.findMany({ select: { slug: true } });
  const permissions = await db.permissions.findMany({ select: { code: true } });
  const services = await db.services.findMany({ select: { code: true } });
  const languages = await db.languages.findMany({ select: { code: true } });
  const roleGrants = await db.role_permissions.count();

  const problems: string[] = [];
  const report = (label: string, missing: string[]) => {
    if (missing.length) problems.push(`${label}: ${missing.join(', ')}`);
  };
  report(
    'roles',
    missingFrom(
      SYSTEM_ROLES,
      roles.map((r) => ({ key: r.slug })),
    ),
  );
  report(
    'permissions',
    missingFrom(
      PERMISSIONS,
      permissions.map((p) => ({ key: p.code })),
    ),
  );
  report(
    'services',
    missingFrom(
      REQUIRED_SERVICES,
      services.map((s) => ({ key: s.code })),
    ),
  );
  report(
    'languages',
    missingFrom(
      REQUIRED_LANGUAGES,
      languages.map((l) => ({ key: l.code })),
    ),
  );
  if (roleGrants === 0) problems.push('role_permissions: table is empty');
  return problems;
}

/* ------------------------------------------------------------------------- */
/* 2. First Super Admin                                                      */
/* ------------------------------------------------------------------------- */

const adminEnvSchema = z.object({
  SEED_ADMIN_EMAIL: z.string().trim().pipe(z.email('must be a valid email address')),
  SEED_ADMIN_PASSWORD: z
    .string()
    .min(12, 'must be at least 12 characters')
    .max(256, 'must be at most 256 characters'),
  SEED_ADMIN_NAME: z
    .string()
    .trim()
    .min(1, 'must not be empty')
    .max(150, 'must be at most 150 characters'),
});

export interface AdminInput {
  email: string;
  password: string;
  name: string;
}

/** Reads SEED_ADMIN_* from the environment. Errors name the variable, never its value. */
export function readAdminInput(
  source: NodeJS.ProcessEnv,
): { ok: true; input: AdminInput } | { ok: false; errors: string[] } {
  const keys = Object.keys(adminEnvSchema.shape) as (keyof typeof adminEnvSchema.shape)[];
  const missing = keys.filter((key) => !source[key]?.trim());
  if (missing.length) return { ok: false, errors: [`Missing variables: ${missing.join(', ')}`] };

  const parsed = adminEnvSchema.safeParse(source);
  if (!parsed.success) {
    return {
      ok: false,
      errors: parsed.error.issues.map((issue) => `${issue.path.join('.')} ${issue.message}`),
    };
  }
  return {
    ok: true,
    input: {
      email: parsed.data.SEED_ADMIN_EMAIL.toLowerCase(),
      password: parsed.data.SEED_ADMIN_PASSWORD,
      name: parsed.data.SEED_ADMIN_NAME,
    },
  };
}

export type EnsureAdminResult =
  | { status: 'created'; userId: string }
  | { status: 'exists'; userId: string; hasSuperAdminRole: boolean };

/**
 * Creates the Super Admin unless a user with the email exists. users.email is citext, so the
 * lookup is case-insensitive. Run it inside a transaction so the user and role go in together.
 */
export async function ensureSuperAdmin(
  tx: Prisma.TransactionClient,
  input: { email: string; name: string; passwordHash: string },
): Promise<EnsureAdminResult> {
  const existing = await tx.users.findUnique({
    where: { email: input.email },
    select: {
      id: true,
      user_roles_user_roles_user_idTousers: {
        where: { roles: { slug: 'super_admin' } },
        select: { role_id: true },
      },
    },
  });
  if (existing) {
    return {
      status: 'exists',
      userId: existing.id,
      hasSuperAdminRole: existing.user_roles_user_roles_user_idTousers.length > 0,
    };
  }

  const role = await tx.roles.findUnique({ where: { slug: 'super_admin' }, select: { id: true } });
  if (!role) throw new Error('Role super_admin not found');

  const user = await tx.users.create({
    data: {
      email: input.email,
      full_name: input.name,
      password_hash: input.passwordHash,
      user_type: 'staff',
      status: 'active',
      email_verified_at: new Date(),
    },
    select: { id: true },
  });
  await tx.user_roles.create({ data: { user_id: user.id, role_id: role.id } });
  return { status: 'created', userId: user.id };
}

/* ------------------------------------------------------------------------- */
/* Runner                                                                    */
/* ------------------------------------------------------------------------- */

async function main(): Promise<number> {
  const prisma = new PrismaClient();
  try {
    console.log('Seed: checking starter data from docs/schema.sql ...');
    const missing = await findMissingStarterData(prisma);
    if (missing.length) {
      console.error('Starter data is missing. Load docs/schema.sql first. Missing:');
      for (const line of missing) console.error(`  - ${line}`);
      return 1;
    }
    console.log('  ok: roles, permissions, role permissions, services and languages present');

    console.log('Seed: first Super Admin ...');
    const admin = readAdminInput(process.env);
    if (!admin.ok) {
      console.error('  Cannot create the Super Admin. Set these in .env (see .env.example):');
      for (const line of admin.errors) console.error(`  - ${line}`);
      return 1;
    }

    const passwordHash = await hashPassword(admin.input.password);
    let result: EnsureAdminResult;
    try {
      result = await prisma.$transaction((tx) =>
        ensureSuperAdmin(tx, { email: admin.input.email, name: admin.input.name, passwordHash }),
      );
    } catch (err) {
      // Another run created the same email at the same moment.
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        console.log(`  exists: ${admin.input.email} was created by another run; nothing changed`);
        return 0;
      }
      throw err;
    }

    if (result.status === 'created') {
      console.log(`  created: ${admin.input.email} (user ${result.userId}) with role super_admin`);
    } else {
      console.log(`  exists: ${admin.input.email} (user ${result.userId}); nothing changed`);
      if (!result.hasSuperAdminRole) {
        console.warn('  warning: that user does not have the super_admin role');
      }
    }
    console.log('Seed complete.');
    return 0;
  } finally {
    await prisma.$disconnect();
  }
}

// Run only when executed directly (tsx prisma/seed.ts), not when imported by tests.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err: unknown) => {
      console.error('Seed failed:', err instanceof Error ? err.message : err);
      process.exitCode = 1;
    });
}
