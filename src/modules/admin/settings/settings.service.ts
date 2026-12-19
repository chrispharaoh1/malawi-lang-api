import type { Prisma } from '@prisma/client';
import type { Request } from 'express';
import { AppError, ValidationError } from '../../../common/errors.js';
import type { AuthUser } from '../../../common/types.js';
import { env } from '../../../config/env.js';
import {
  MASK,
  SETTINGS_REGISTRY,
  defaultFor,
  findSetting,
  type SettingDefinition,
} from '../../../config/settings-registry.js';
import { auditService, type AuditContext } from '../../../services/audit.service.js';
import { notificationService } from '../../../services/notification.service.js';
import { settingsService } from '../../../services/settings.service.js';
import { adminSettingsRepository as repo, type SettingRow } from './settings.repository.js';
import type { PutSettingBody } from './settings.schema.js';

/*
 * GET /admin/settings and PUT /admin/settings/{key}, driven by src/config/settings-registry.ts.
 * Only registered keys are listed or accepted. A change is validated against the key's
 * schema, audited with before and after values, and clears the in-memory settings cache of
 * this process (other API processes pick it up within the cache time, 60 s). Keys marked
 * sensitive are masked in responses and in the audit log; keys marked requiresReauth or
 * sensitive need current_password; keys marked alertSuperAdmins tell every super admin.
 */

const unknownSetting = (key: string) =>
  new AppError(400, 'UNKNOWN_SETTING', `"${key}" is not a setting this API knows`, { key });

const masked = (definition: SettingDefinition, value: unknown) =>
  definition.sensitive && value !== null && value !== undefined ? MASK : value;

function toSetting(
  definition: SettingDefinition,
  key: string,
  serviceCode: string | null,
  row: SettingRow | null,
) {
  return {
    key,
    group: definition.group,
    type: definition.type,
    description: definition.description,
    value: masked(definition, row ? row.value : defaultFor(definition, serviceCode)),
    default: masked(definition, defaultFor(definition, serviceCode)),
    is_set: row !== null,
    sensitive: definition.sensitive === true,
    requires_reauth: definition.sensitive === true || definition.requiresReauth === true,
    alerts_super_admins: definition.alertSuperAdmins === true,
    updated_at: row?.updated_at ?? null,
    updated_by: row?.users ?? null,
  };
}

/** For requireReauth({ when }): the key in the path needs the password again. */
export function settingNeedsReauth(req: Request): boolean {
  const found = findSetting((req.params as { key: string }).key);
  return Boolean(found && (found.definition.sensitive || found.definition.requiresReauth));
}

export const adminSettingsService = {
  /**
   * Every registered setting by group, with its value (or default) and who changed it last.
   * Per-service keys appear once per service that has a row, plus a pattern entry.
   */
  async list() {
    const rows = await repo.listRows();
    const byKey = new Map(rows.map((r) => [r.setting_key, r]));
    const groups = new Map<string, unknown[]>();
    const add = (group: string, entry: unknown) =>
      groups.set(group, [...(groups.get(group) ?? []), entry]);
    const patterns: unknown[] = [];

    for (const definition of SETTINGS_REGISTRY) {
      if (!definition.perService) {
        add(
          definition.group,
          toSetting(definition, definition.key, null, byKey.get(definition.key) ?? null),
        );
        continue;
      }
      patterns.push({
        key: `${definition.key}.<service_code>`,
        group: definition.group,
        type: definition.type,
        description: definition.description,
      });
      for (const row of rows) {
        if (!row.setting_key.startsWith(`${definition.key}.`)) continue;
        const found = findSetting(row.setting_key);
        if (found?.definition === definition) {
          add(definition.group, toSetting(definition, row.setting_key, found.serviceCode, row));
        }
      }
    }
    return {
      groups: [...groups.entries()].map(([group, settings]) => ({ group, settings })),
      patterns,
    };
  },

  async put(user: AuthUser, key: string, body: PutSettingBody, context: AuditContext) {
    const found = findSetting(key);
    if (!found) throw unknownSetting(key);
    const { definition, serviceCode } = found;
    const parsed = definition.schema.safeParse(body.value);
    if (!parsed.success) {
      throw new ValidationError(`The value is not valid for ${key}`, {
        issues: parsed.error.issues.map((issue) => ({
          path: ['value', ...issue.path].join('.'),
          code: issue.code,
          message: issue.message,
        })),
      });
    }
    const refused = definition.refuse?.(parsed.data, env.NODE_ENV) ?? null;
    if (refused) {
      throw new AppError(422, 'SETTING_NOT_ALLOWED', refused, {
        key,
        node_env: env.NODE_ENV,
      });
    }
    if (serviceCode && !(await repo.serviceExists(serviceCode))) {
      throw new AppError(422, 'UNKNOWN_SERVICE', `There is no service "${serviceCode}"`, {
        service: serviceCode,
      });
    }
    const value = parsed.data as Prisma.InputJsonValue;
    const changedAt = new Date();
    const row = await repo.transaction(async (tx) => {
      await repo.lockRow(tx, key);
      const before = await repo.findRow(key, tx);
      const saved = await repo.upsert(tx, {
        key,
        value,
        category: definition.group,
        description: definition.description,
        updatedBy: user.id,
      });
      await auditService.log({
        action: 'setting.update',
        entityType: 'setting',
        entityId: saved.id,
        before: {
          key,
          value: before ? masked(definition, before.value) : null,
          is_set: before !== null,
        },
        after: { key, value: masked(definition, value) },
        context,
        tx,
      });
      return saved;
    });
    settingsService.clearCache();
    if (definition.alertSuperAdmins) {
      notificationService.notifyCriticalSettingChanged({
        key,
        description: definition.description,
        changedById: user.id,
        settingId: row.id,
        changedAt,
      });
    }
    return toSetting(definition, key, serviceCode, row);
  },
};
