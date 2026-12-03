import { PrismaClient, type Prisma } from '@prisma/client';
import { isDevelopment } from '../config/env.js';
import { logger } from './logger.js';

// All levels are emitted as events and routed to Pino. Queries are only emitted in
// development; in production Prisma never produces query events at all.
const logLevels: Prisma.LogDefinition[] = [
  { emit: 'event', level: 'warn' },
  { emit: 'event', level: 'error' },
  ...(isDevelopment ? [{ emit: 'event', level: 'query' } as const] : []),
];

/** The single Prisma client for the whole process. Only repositories should use it. */
export const prisma = new PrismaClient({ log: logLevels }) as PrismaClient<
  Prisma.PrismaClientOptions,
  'query' | 'warn' | 'error'
>;

if (isDevelopment) {
  // Query text and timing only: parameters can hold password hashes, tokens or personal data.
  prisma.$on('query', (e) => {
    logger.debug({ duration_ms: e.duration }, `prisma: ${e.query}`);
  });
}
prisma.$on('warn', (e) => logger.warn({ target: e.target }, e.message));
prisma.$on('error', (e) => logger.error({ target: e.target }, e.message));
