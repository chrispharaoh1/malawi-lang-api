import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma.js';

type Tx = Prisma.TransactionClient;

export const MAINTENANCE_KEYS = [
  'maintenance.enabled',
  'maintenance.message_en',
  'maintenance.message_ny',
  'maintenance.ends_at',
  'maintenance.allow_admin_sign_in',
] as const;
export type MaintenanceKey = (typeof MAINTENANCE_KEYS)[number];

const rowSelect = {
  id: true,
  setting_key: true,
  value: true,
  updated_at: true,
  users: { select: { id: true, full_name: true } },
} satisfies Prisma.settingsSelect;
export type MaintenanceRow = Prisma.settingsGetPayload<{ select: typeof rowSelect }>;

export const maintenanceModeRepository = {
  transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    return prisma.$transaction(fn, { timeout: 15_000 });
  },

  /** The maintenance settings rows that exist (no row: the default). */
  findRows(db: Tx | typeof prisma = prisma): Promise<MaintenanceRow[]> {
    return db.settings.findMany({
      where: { setting_key: { in: [...MAINTENANCE_KEYS] } },
      select: rowSelect,
    });
  },

  /** Locks the existing maintenance rows, so two switches cannot interleave. */
  async lockRows(tx: Tx): Promise<void> {
    await tx.$queryRaw`
      SELECT id FROM settings WHERE setting_key LIKE 'maintenance.%' FOR UPDATE`;
  },

  upsert(
    tx: Tx,
    data: {
      key: MaintenanceKey;
      /** null is stored as JSON null (the column itself is NOT NULL). */
      value: Prisma.InputJsonValue | null;
      description: string;
      updatedBy: string;
    },
  ) {
    const value = data.value === null ? Prisma.JsonNull : data.value;
    return tx.settings.upsert({
      where: { setting_key: data.key },
      create: {
        setting_key: data.key,
        value,
        category: 'maintenance',
        description: data.description,
        updated_by: data.updatedBy,
      },
      update: { value, updated_by: data.updatedBy, updated_at: new Date() },
      select: rowSelect,
    });
  },

  /** Role slugs of a user's roles that have not expired. */
  async activeRoleSlugs(userId: string): Promise<string[]> {
    const rows = await prisma.user_roles.findMany({
      where: { user_id: userId, OR: [{ expires_at: null }, { expires_at: { gt: new Date() } }] },
      select: { roles: { select: { slug: true } } },
    });
    return rows.map((r) => r.roles.slug);
  },
};
