import type { Prisma } from '@prisma/client';
import { auditRepository } from './audit.repository.js';

/** Who did it and from where; built from the request by auditContext() in middleware/audit.ts. */
export interface AuditContext {
  actorId: string | null;
  ipAddress: string | null;
  userAgent: string | null;
}

export interface AuditEntry {
  /** e.g. "role.create", "role.permissions.replace", "user.roles.replace" (max 60 chars). */
  action: string;
  /** e.g. "role", "user" (max 30 chars). */
  entityType: string;
  entityId: string | null;
  before?: unknown;
  after?: unknown;
  context: AuditContext;
  /**
   * Pass the transaction client of the change being recorded, so the change and its audit
   * entry are committed (or rolled back) together.
   */
  tx?: Prisma.TransactionClient;
}

// Keys whose values must never be stored in the audit log.
export const SECRET_KEY = /pass(word)?|token|secret|hash|api_?key|otp|2fa|two_factor/i;
export const REDACTED = '[REDACTED]';

/** Deep copy with secret-looking keys redacted, Dates as ISO strings and BigInts as strings. */
export function sanitizeAuditData(value: unknown): Prisma.InputJsonValue | null {
  if (value === undefined || value === null) return null;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'bigint') return value.toString();
  if (Array.isArray(value)) return value.map((v) => sanitizeAuditData(v) ?? null);
  if (typeof value === 'object') {
    const out: Record<string, Prisma.InputJsonValue | null> = {};
    for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
      out[key] = SECRET_KEY.test(key) ? REDACTED : sanitizeAuditData(v);
    }
    return out;
  }
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  return null;
}

export const auditService = {
  /**
   * Writes one audit_logs row. Every staff write action calls this with before and after
   * values. Secrets are redacted from before/after; the table is append-only.
   */
  async log(entry: AuditEntry): Promise<void> {
    await auditRepository.insert(
      {
        actor_id: entry.context.actorId,
        action: entry.action.slice(0, 60),
        entity_type: entry.entityType.slice(0, 30),
        entity_id: entry.entityId,
        before_data: sanitizeAuditData(entry.before),
        after_data: sanitizeAuditData(entry.after),
        ip_address: entry.context.ipAddress,
        user_agent: entry.context.userAgent,
      },
      entry.tx,
    );
  },
};

/** Short alias matching the docs: audit.log({ ... }). */
export const audit = auditService;
