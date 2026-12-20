import type { Prisma } from '@prisma/client';
import { serviceRequestsRepository } from '../modules/service-requests/service-requests.repository.js';

/*
 * Due date of a service request (Prompt B8):
 *   due_at = the client's requested deadline (projects.deadline_at) when there is one,
 *            otherwise created_at + the turnaround's hours ("Standard (3 days)" = 72 hours).
 *   standard_due_at = created_at + the turnaround's hours (what due_at would be without a
 *            requested deadline); null when the request has no turnaround.
 *   deadline_shorter_than_turnaround = a requested deadline earlier than standard_due_at.
 * Prices never depend on this. Used by every path that creates or re-prices a request, by the
 * project deadline change, and by the responses (standard_due_at is not stored).
 */

const HOUR_MS = 3_600_000;

export interface RequestDue {
  dueAt: Date | null;
  standardDueAt: Date | null;
  deadlineShorterThanTurnaround: boolean;
}

/** created_at + the turnaround's hours, or null without a turnaround. */
export function standardDueAt(createdAt: Date, turnaroundHours: number | null | undefined) {
  return turnaroundHours == null ? null : new Date(createdAt.getTime() + turnaroundHours * HOUR_MS);
}

export function requestDue(input: {
  createdAt: Date;
  turnaroundHours: number | null | undefined;
  deadline: Date | null | undefined;
}): RequestDue {
  const standard = standardDueAt(input.createdAt, input.turnaroundHours);
  const deadline = input.deadline ?? null;
  return {
    dueAt: deadline ?? standard,
    standardDueAt: standard,
    deadlineShorterThanTurnaround:
      deadline !== null && standard !== null && deadline.getTime() < standard.getTime(),
  };
}

/** Requests whose due date no longer moves with the project deadline. */
const CLOSED_REQUEST_STATUSES = new Set(['delivered', 'completed', 'cancelled']);

/**
 * After the project's requested deadline changed: every open request of the project gets the
 * due date and flag of the rule above (a due date staff set by hand on an open request is
 * replaced too; delivered, completed and cancelled requests keep theirs). Runs in the
 * caller's transaction.
 */
export async function applyProjectDeadline(
  tx: Prisma.TransactionClient,
  projectId: string,
  deadline: Date | null,
): Promise<void> {
  for (const r of await serviceRequestsRepository.listForProject(projectId, tx)) {
    if (CLOSED_REQUEST_STATUSES.has(r.status)) continue;
    const due = requestDue({
      createdAt: r.created_at,
      turnaroundHours: r.turnaround_options?.hours,
      deadline,
    });
    await serviceRequestsRepository.update(
      r.id,
      { due_at: due.dueAt, deadline_shorter_than_turnaround: due.deadlineShorterThanTurnaround },
      tx,
    );
  }
}
