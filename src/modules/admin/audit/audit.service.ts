import type { Prisma } from '@prisma/client';
import { NotFoundError } from '../../../common/errors.js';
import { buildPage, pageArgs } from '../../../common/pagination.js';
import type { AuthUser } from '../../../common/types.js';
import type { Scope } from '../../../config/permissions.js';
import { REDACTED, SECRET_KEY } from '../../../services/audit.service.js';
import { scopeWhere } from '../../../services/permission.service.js';
import { adminAuditRepository as repo, type AuditLogRow } from './audit.repository.js';
import type { ListAuditLogsQuery } from './audit.schema.js';

/*
 * Audit log search (API_Endpoints.md, Admin > Audit, settings, compliance). Read only: there
 * is no route to change or delete an entry. Values were redacted when written
 * (auditService); they are redacted again here as a safety net, by key (password, token,
 * secret, hash, api key, otp, 2fa) and by value (JWTs, bearer tokens, private keys, provider
 * keys such as sk_live_...). Scope "own" shows the staff member's own actions.
 */

const SECRET_VALUE = [
  /^eyJ[\w-]+\.[\w-]+\.[\w-]+$/, // JWT
  /^bearer\s+\S+/i,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /^(sk|rk|pk)_(live|test)_\w+/i,
  /^(AKIA|ASIA)[A-Z0-9]{16}$/, // AWS access key id
];

/** Deep copy with secret-looking keys and values replaced by [REDACTED]. */
export function redactOnRead(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (Array.isArray(value)) return value.map(redactOnRead);
  if (typeof value === 'string') {
    return SECRET_VALUE.some((pattern) => pattern.test(value.trim())) ? REDACTED : value;
  }
  if (typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [
        k,
        SECRET_KEY.test(k) ? REDACTED : redactOnRead(v),
      ]),
    );
  }
  return value;
}

function toEntry(row: AuditLogRow) {
  return {
    id: row.id.toString(),
    action: row.action,
    entity_type: row.entity_type,
    entity_id: row.entity_id,
    actor: row.users
      ? {
          id: row.users.id,
          full_name: row.users.full_name,
          email: row.users.email,
          user_type: row.users.user_type,
        }
      : null,
    ip_address: row.ip_address,
    user_agent: row.user_agent,
    occurred_at: row.occurred_at,
  };
}

const auditScope = (user: AuthUser, scope: Scope): Prisma.audit_logsWhereInput =>
  scopeWhere(user, scope, { ownerField: 'actor_id' });

const malawiDay = (day: string) => new Date(`${day}T00:00:00+02:00`);

export const adminAuditService = {
  async list(user: AuthUser, scope: Scope, query: ListAuditLogsQuery, url: string) {
    const where: Prisma.audit_logsWhereInput = {
      AND: [
        auditScope(user, scope),
        {
          ...(query.actor && { actor_id: query.actor }),
          ...(query.action && { action: { startsWith: query.action } }),
          ...(query.entity_type && { entity_type: query.entity_type }),
          ...(query.entity_id && { entity_id: query.entity_id }),
          ...((query.from || query.to) && {
            occurred_at: {
              ...(query.from && { gte: malawiDay(query.from) }),
              ...(query.to && { lt: new Date(malawiDay(query.to).getTime() + 86_400_000) }),
            },
          }),
        },
      ],
    };
    const { rows, count } = await repo.list({ where, ...pageArgs(query) });
    return buildPage(rows.map(toEntry), count, query, url);
  },

  async get(user: AuthUser, scope: Scope, logId: string) {
    const row = await repo.find(BigInt(logId), auditScope(user, scope));
    if (!row) throw new NotFoundError('Audit log entry not found');
    return {
      ...toEntry(row),
      before: redactOnRead(row.before_data),
      after: redactOnRead(row.after_data),
    };
  },
};
