import { afterEach } from 'vitest';
import { logger } from '../../src/lib/logger.js';

/*
 * Fails the test when Prisma rejected a query because of an unknown field, relation or
 * argument, even when the error was caught and only logged (background notifications, jobs).
 *
 * Why: tsc does not catch every wrong name in Prisma arguments. Prisma's query methods are
 * generic, so property names in object literals with several keys and in conditional spreads
 * are not checked (docs/Phase1_Status.md, "Type safety of Prisma queries"). Prisma checks
 * them at run time; this guard makes sure no such error goes unnoticed in the test suite.
 */

// Validation errors only (PrismaClientValidationError wording). Request errors such as a
// unique-constraint conflict (P2002) are expected in some flows and are not matched.
const PRISMA_REJECTED =
  /Unknown (?:argument|field|arg) `|Argument `[^`]+` is missing|Invalid value (?:for argument|provided)/;
const found: string[] = [];

function scan(value: unknown, depth = 0): void {
  if (depth > 3 || value === null || value === undefined) return;
  if (typeof value === 'string') {
    if (PRISMA_REJECTED.test(value)) found.push(value.slice(0, 400));
    return;
  }
  if (value instanceof Error) {
    scan(value.message, depth + 1);
    return;
  }
  if (typeof value === 'object') {
    for (const v of Object.values(value as Record<string, unknown>)) scan(v, depth + 1);
  }
}

for (const level of ['error', 'warn'] as const) {
  const original = logger[level];
  logger[level] = (...args: unknown[]) => {
    for (const arg of args) scan(arg);
    Reflect.apply(original, logger, args);
  };
}

afterEach(() => {
  if (found.length === 0) return;
  const messages = found.splice(0);
  throw new Error(
    `Prisma rejected a query (wrong field or argument name) and the error was only logged:\n${messages.join('\n---\n')}`,
  );
});
