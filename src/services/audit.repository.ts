import type { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma.js';

export interface AuditRow {
  actor_id: string | null;
  action: string;
  entity_type: string | null;
  entity_id: string | null;
  before_data: Prisma.InputJsonValue | null;
  after_data: Prisma.InputJsonValue | null;
  ip_address: string | null;
  user_agent: string | null;
}

export const auditRepository = {
  /** audit_logs is append-only (a trigger blocks UPDATE and DELETE): insert only. */
  async insert(row: AuditRow, tx?: Prisma.TransactionClient): Promise<void> {
    const db = tx ?? prisma;
    await db.audit_logs.create({
      data: {
        ...row,
        before_data: row.before_data ?? undefined,
        after_data: row.after_data ?? undefined,
      },
    });
  },
};
