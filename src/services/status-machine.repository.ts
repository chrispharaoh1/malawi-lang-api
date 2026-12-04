import type { Prisma } from '@prisma/client';
import type { HistoryEntity, StatusEntity } from './status-machine.js';

type Tx = Prisma.TransactionClient;

/** Queries for the status machine; always run inside the caller's transaction. */
export const statusMachineRepository = {
  async currentStatus(tx: Tx, entity: StatusEntity, id: string): Promise<string | null> {
    const row =
      entity === 'project'
        ? await tx.projects.findFirst({ where: { id, deleted_at: null }, select: { status: true } })
        : await tx.service_requests.findUnique({ where: { id }, select: { status: true } });
    return row?.status ?? null;
  },

  /** UPDATE ... WHERE id = ? AND status = expected. Returns the number of rows changed. */
  async updateIfStatus(
    tx: Tx,
    entity: StatusEntity,
    id: string,
    expected: string,
    data: Record<string, unknown>,
  ): Promise<number> {
    const result =
      entity === 'project'
        ? await tx.projects.updateMany({
            where: { id, status: expected, deleted_at: null },
            data: data,
          })
        : await tx.service_requests.updateMany({
            where: { id, status: expected },
            data: data,
          });
    return result.count;
  },

  insertHistory(
    tx: Tx,
    row: {
      entityType: HistoryEntity;
      entityId: string;
      fromStatus: string | null;
      toStatus: string;
      changedBy: string | null;
      reason: string | null;
    },
  ) {
    return tx.status_history.create({
      data: {
        entity_type: row.entityType,
        entity_id: row.entityId,
        from_status: row.fromStatus,
        to_status: row.toStatus,
        changed_by: row.changedBy,
        reason: row.reason,
      },
      select: { id: true },
    });
  },

  /** Requests of a project that currently have `status`. */
  requestsWithStatus(tx: Tx, projectId: string, status: string) {
    return tx.service_requests.findMany({
      where: { project_id: projectId, status },
      select: { id: true },
      orderBy: { created_at: 'asc' },
    });
  },

  findProject(tx: Tx, id: string) {
    return tx.projects.findUniqueOrThrow({ where: { id } });
  },

  findServiceRequest(tx: Tx, id: string) {
    return tx.service_requests.findUniqueOrThrow({ where: { id } });
  },
};
