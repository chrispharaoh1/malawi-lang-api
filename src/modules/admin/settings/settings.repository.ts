import type { Prisma } from '@prisma/client';
import { prisma } from '../../../lib/prisma.js';

type Tx = Prisma.TransactionClient;

export const settingRowSelect = {
  id: true,
  setting_key: true,
  value: true,
  category: true,
  description: true,
  updated_at: true,
  users: { select: { id: true, full_name: true } },
} satisfies Prisma.settingsSelect;
export type SettingRow = Prisma.settingsGetPayload<{ select: typeof settingRowSelect }>;

export const adminSettingsRepository = {
  transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    return prisma.$transaction(fn, { timeout: 15_000 });
  },

  listRows(where: Prisma.settingsWhereInput = {}) {
    return prisma.settings.findMany({
      where,
      select: settingRowSelect,
      orderBy: { setting_key: 'asc' },
    });
  },

  findRow(key: string, db: Tx | typeof prisma = prisma) {
    return db.settings.findUnique({ where: { setting_key: key }, select: settingRowSelect });
  },

  /** Locks the row (if it exists) so two edits of one key cannot interleave. */
  async lockRow(tx: Tx, key: string): Promise<void> {
    await tx.$queryRaw`SELECT id FROM settings WHERE setting_key = ${key} FOR UPDATE`;
  },

  upsert(
    tx: Tx,
    data: {
      key: string;
      value: Prisma.InputJsonValue;
      category: string;
      description: string;
      updatedBy: string;
    },
  ) {
    const now = new Date();
    return tx.settings.upsert({
      where: { setting_key: data.key },
      create: {
        setting_key: data.key,
        value: data.value,
        category: data.category,
        description: data.description,
        updated_by: data.updatedBy,
      },
      update: { value: data.value, updated_by: data.updatedBy, updated_at: now },
      select: settingRowSelect,
    });
  },

  serviceExists(code: string) {
    return prisma.services.findUnique({ where: { code }, select: { id: true } });
  },

  contactOf(userId: string) {
    return prisma.users.findUnique({
      where: { id: userId },
      select: { id: true, full_name: true, email: true, phone: true },
    });
  },
};
