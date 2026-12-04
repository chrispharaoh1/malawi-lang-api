import { prisma } from '../lib/prisma.js';

export const fileAccessRepository = {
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
