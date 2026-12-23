/*
 * Maintenance mode (settings maintenance.*). While it is on, the gate
 * (src/middleware/maintenance-gate.ts) answers 503 MAINTENANCE_MODE with Retry-After to every
 * request except: health checks, GET /public/maintenance, GET /public/config, payment
 * webhooks, POST /auth/refresh and /auth/logout, sign-in (decided after the password, below),
 * and signed-in staff who may still work.
 *
 * Who may still work (mayWorkDuringMaintenance): staff accounts with the super_admin role,
 * always (only they hold settings:edit, so they can always switch it off); and staff with the
 * admin role while maintenance.allow_admin_sign_in is true (the default). Nobody else:
 * clients, linguists (the /work routes included) and other staff roles get the 503.
 *
 * Background jobs never pass through the gate: scans, emails and payment polling keep running.
 * The state is cached for 5 seconds per API process; a change clears this process's cache
 * at once, other processes follow within 5 seconds. If the settings cannot be read the gate
 * lets requests through (the API then fails or works as it would without maintenance).
 */
import { MaintenanceModeError } from '../common/errors.js';
import { pickText } from '../common/localize.js';
import { findSetting } from '../config/settings-registry.js';
import type { Language } from '../middleware/language.js';
import { auditService, type AuditContext } from './audit.service.js';
import {
  maintenanceModeRepository as repo,
  type MaintenanceKey,
  type MaintenanceRow,
} from './maintenance-mode.repository.js';

/** Retry-After when no end time is set, or it has passed (seconds). */
export const DEFAULT_RETRY_AFTER_SECONDS = 300;
const CACHE_MS = 5_000;

type Person = { id: string; full_name: string };

export interface MaintenanceState {
  enabled: boolean;
  message: { en: string | null; ny: string | null };
  endsAt: Date | null;
  allowAdminSignIn: boolean;
  /** Latest change of any maintenance setting. */
  updatedAt: Date | null;
  updatedBy: Person | null;
  /** Last switch on or off (the maintenance.enabled row). */
  switchedAt: Date | null;
  switchedBy: Person | null;
}

export interface MaintenanceUpdate {
  enabled: boolean;
  message?: { en?: string | null; ny?: string | null };
  ends_at?: string | null;
  allow_admin_sign_in?: boolean;
}

const text = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : null);

function toState(rows: readonly MaintenanceRow[]): MaintenanceState {
  const byKey = new Map(rows.map((r) => [r.setting_key, r]));
  const value = (key: MaintenanceKey) => byKey.get(key)?.value;
  const ends = text(value('maintenance.ends_at'));
  const endsAt = ends ? new Date(ends) : null;
  const latest = [...rows].sort((a, b) => b.updated_at.getTime() - a.updated_at.getTime())[0];
  const switched = byKey.get('maintenance.enabled');
  return {
    enabled: value('maintenance.enabled') === true,
    message: {
      en: text(value('maintenance.message_en')),
      ny: text(value('maintenance.message_ny')),
    },
    endsAt: endsAt && !Number.isNaN(endsAt.getTime()) ? endsAt : null,
    // Default true: no row means admins may sign in.
    allowAdminSignIn: value('maintenance.allow_admin_sign_in') !== false,
    updatedAt: latest?.updated_at ?? null,
    updatedBy: latest?.users ?? null,
    switchedAt: switched?.updated_at ?? null,
    switchedBy: switched?.users ?? null,
  };
}

let cache: { state: MaintenanceState; expiresAt: number } | null = null;

/** The documented access rule (see the top of this file). */
export function mayWorkDuringMaintenance(
  state: Pick<MaintenanceState, 'allowAdminSignIn'>,
  user: { userType: string; roles: readonly string[] },
): boolean {
  if (user.userType !== 'staff') return false;
  if (user.roles.includes('super_admin')) return true;
  return state.allowAdminSignIn && user.roles.includes('admin');
}

/** Seconds until the expected end, else DEFAULT_RETRY_AFTER_SECONDS. */
export function retryAfterSeconds(state: Pick<MaintenanceState, 'endsAt'>, now = new Date()) {
  if (state.endsAt && state.endsAt > now) {
    return Math.max(1, Math.ceil((state.endsAt.getTime() - now.getTime()) / 1000));
  }
  return DEFAULT_RETRY_AFTER_SECONDS;
}

/** Status for GET /public/maintenance: no staff names or ids. */
function publicView(state: MaintenanceState) {
  return {
    enabled: state.enabled,
    message: state.message,
    ends_at: state.endsAt?.toISOString() ?? null,
    allow_admin_sign_in: state.allowAdminSignIn,
    updated_at: state.updatedAt?.toISOString() ?? null,
  };
}

/** Status for POST /admin/maintenance-mode: who changed it last and who switched it. */
function adminView(state: MaintenanceState) {
  return {
    ...publicView(state),
    updated_by: state.updatedBy,
    switched_at: state.switchedAt?.toISOString() ?? null,
    switched_by: state.switchedBy,
  };
}

export const maintenanceModeService = {
  /** The current state (cached for 5 seconds). */
  async state(): Promise<MaintenanceState> {
    if (cache && cache.expiresAt > Date.now()) return cache.state;
    const state = toState(await repo.findRows());
    cache = { state, expiresAt: Date.now() + CACHE_MS };
    return state;
  },

  clearCache(): void {
    cache = null;
  },

  /** The 503 for a refused request: details { message (request language), ends_at }. */
  error(state: MaintenanceState, language: Language): MaintenanceModeError {
    return new MaintenanceModeError(retryAfterSeconds(state), {
      message: pickText(state.message, language),
      ends_at: state.endsAt?.toISOString() ?? null,
    });
  },

  /**
   * Sign-in (password or Google) during maintenance: called after the credentials are
   * checked and before a session is opened. userId null: a new account (always refused).
   */
  async assertMaySignIn(
    user: { id: string; user_type: string } | null,
    language: Language,
  ): Promise<void> {
    const state = await maintenanceModeService.state();
    if (!state.enabled) return;
    const roles = user ? await repo.activeRoleSlugs(user.id) : [];
    if (user && mayWorkDuringMaintenance(state, { userType: user.user_type, roles })) return;
    throw maintenanceModeService.error(state, language);
  },

  async publicStatus() {
    return publicView(await maintenanceModeService.state());
  },

  /**
   * POST /admin/maintenance-mode. Writes only the keys that change; the maintenance.enabled
   * row keeps who switched it and when. Audited as maintenance.enable, maintenance.disable
   * or maintenance.update with before and after values.
   */
  async update(actorId: string, body: MaintenanceUpdate, context: AuditContext) {
    const state = await repo.transaction(async (tx) => {
      await repo.lockRows(tx);
      const before = toState(await repo.findRows(tx));
      const wanted: Partial<Record<MaintenanceKey, string | boolean | null>> = {
        'maintenance.enabled': body.enabled,
        ...(body.message?.en !== undefined && { 'maintenance.message_en': text(body.message.en) }),
        ...(body.message?.ny !== undefined && { 'maintenance.message_ny': text(body.message.ny) }),
        ...(body.ends_at !== undefined && {
          'maintenance.ends_at': body.ends_at ? new Date(body.ends_at).toISOString() : null,
        }),
        ...(body.allow_admin_sign_in !== undefined && {
          'maintenance.allow_admin_sign_in': body.allow_admin_sign_in,
        }),
      };
      const current: Record<MaintenanceKey, string | boolean | null> = {
        'maintenance.enabled': before.enabled,
        'maintenance.message_en': before.message.en,
        'maintenance.message_ny': before.message.ny,
        'maintenance.ends_at': before.endsAt?.toISOString() ?? null,
        'maintenance.allow_admin_sign_in': before.allowAdminSignIn,
      };
      const changed = (Object.keys(wanted) as MaintenanceKey[]).filter(
        (key) => wanted[key] !== current[key],
      );
      if (changed.length === 0) return before;

      let entityId: string | null = null;
      for (const key of changed) {
        const row = await repo.upsert(tx, {
          key,
          value: wanted[key] ?? null,
          description: findSetting(key)?.definition.description ?? key,
          updatedBy: actorId,
        });
        // The audit entry points at the switch row when it changed, else the first changed row.
        if (key === 'maintenance.enabled' || entityId === null) entityId = row.id;
      }
      const after = toState(await repo.findRows(tx));
      const action =
        !before.enabled && after.enabled
          ? 'maintenance.enable'
          : before.enabled && !after.enabled
            ? 'maintenance.disable'
            : 'maintenance.update';
      await auditService.log({
        action,
        entityType: 'setting',
        entityId,
        before: publicView(before),
        after: { ...publicView(after), changed_keys: changed },
        context,
        tx,
      });
      return after;
    });
    maintenanceModeService.clearCache();
    return adminView(state);
  },
};
