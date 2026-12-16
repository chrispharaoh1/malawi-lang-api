import type { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma.js';

/** Deliverable statuses a client may see (never draft or pending_review). */
export const CLIENT_DELIVERABLE_STATUSES = ['delivered', 'approved', 'superseded'] as const;

export const fileAccessRepository = {
  /** True if the project (not deleted) matches the staff scope fragment. */
  async isProjectInScope(projectId: string, scope: Prisma.projectsWhereInput): Promise<boolean> {
    const project = await prisma.projects.findFirst({
      where: { AND: [{ id: projectId, deleted_at: null }, scope] },
      select: { id: true },
    });
    return project !== null;
  },

  /** True if a client-visible deliverable uses the file. */
  async isReleasedDeliverableFile(fileId: string): Promise<boolean> {
    const deliverable = await prisma.deliverables.findFirst({
      where: { file_id: fileId, status: { in: [...CLIENT_DELIVERABLE_STATUSES] } },
      select: { id: true },
    });
    return deliverable !== null;
  },

  /**
   * True if the file is the source media of a service request with a submitted task that
   * matches the staff task scope fragment (reviewers play it while reviewing).
   */
  async isMediaInReview(fileId: string, scope: Prisma.tasksWhereInput): Promise<boolean> {
    const task = await prisma.tasks.findFirst({
      where: {
        AND: [
          {
            status: 'submitted',
            service_requests: { file_id: fileId, projects: { deleted_at: null } },
          },
          scope,
        ],
      },
      select: { id: true },
    });
    return task !== null;
  },

  /**
   * True if the user is assigned to a live (not cancelled) task on a service request that
   * uses the file.
   */
  async isAssignedLinguist(userId: string, fileId: string): Promise<boolean> {
    const task = await prisma.tasks.findFirst({
      where: {
        assignee_id: userId,
        status: { not: 'cancelled' },
        service_requests: { file_id: fileId },
      },
      select: { id: true },
    });
    return task !== null;
  },
};
