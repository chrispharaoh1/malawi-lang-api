import { prisma } from '../../lib/prisma.js';

export const healthRepository = {
  /** Runs a trivial query to prove the database answers. */
  async pingDatabase(): Promise<void> {
    await prisma.$queryRaw`SELECT 1`;
  },
};
