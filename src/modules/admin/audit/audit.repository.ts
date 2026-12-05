import type { Prisma } from '@prisma/client';
import { prisma } from '../../../lib/prisma.js';

export const auditLogSelect = {
  id: true,
  actor_id: true,
  action: true,
  entity_type: true,
  entity_id: true,
  ip_address: true,
  user_agent: true,
  occurred_at: true,
  users: { select: { id: true, full_name: true, email: true, user_type: true } },
} satisfies Prisma.audit_logsSelect;
export type AuditLogRow = Prisma.audit_logsGetPayload<{ select: typeof auditLogSelect }>;

/** Read only: audit_logs rows are never updated or deleted by the API. */
export const adminAuditRepository = {
  async list(input: { where: Prisma.audit_logsWhereInput; skip: number; take: number }) {
    const [rows, count] = await prisma.$transaction([
      prisma.audit_logs.findMany({
        where: input.where,
        select: auditLogSelect,
        orderBy: [{ occurred_at: 'desc' }, { id: 'desc' }],
        skip: input.skip,
        take: input.take,
      }),
      prisma.audit_logs.count({ where: input.where }),
    ]);
    return { rows, count };
  },

  find(id: bigint, where: Prisma.audit_logsWhereInput) {
    return prisma.audit_logs.findFirst({
      where: { AND: [{ id }, where] },
      select: { ...auditLogSelect, before_data: true, after_data: true },
    });
  },
};
