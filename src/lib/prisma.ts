import { PrismaClient } from '@prisma/client';

/** The single Prisma client for the whole process. Only repositories should use it. */
export const prisma = new PrismaClient();
