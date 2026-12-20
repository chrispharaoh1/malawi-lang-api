/**
 * Permission codes exactly as seeded into the `permissions` table by docs/schema.sql.
 * Do not add codes here that are not in the database; permissions.test.ts checks both match.
 */
export const PERMISSIONS = [
  'requests:view',
  'requests:create',
  'requests:edit',
  'requests:assign',
  'requests:change_status',
  'requests:delete',
  'quotes:view',
  'quotes:create',
  'quotes:send',
  'quotes:approve',
  'tasks:view',
  'tasks:create',
  'tasks:edit',
  'tasks:assign',
  'tasks:work',
  'quality:view',
  'quality:review',
  'quality:approve',
  'clients:view',
  'clients:create',
  'clients:edit',
  'clients:delete',
  'users:view',
  'users:create',
  'users:edit',
  'users:suspend',
  'users:delete',
  'roles:view',
  'roles:manage',
  'finance:view',
  'finance:confirm_payment',
  'finance:refund',
  'finance:payout',
  'finance:export',
  'pricing:view',
  'pricing:edit',
  'content:view',
  'content:edit',
  'content:publish',
  'reports:view',
  'reports:export',
  'audit:view',
  'settings:view',
  'settings:edit',
  'support:view',
  'support:reply',
  'support:assign',
  'files:download',
  // Prompt B8: every project and what is in it; without it staff see only assigned projects.
  'projects:view_all',
] as const;

export type PermissionCode = (typeof PERMISSIONS)[number];

/** Permissions marked is_sensitive in the database (re-authentication may be required). */
export const SENSITIVE_PERMISSIONS: readonly PermissionCode[] = [
  'users:delete',
  'roles:manage',
  'finance:confirm_payment',
  'finance:refund',
  'finance:payout',
  'pricing:edit',
  'settings:edit',
];

/**
 * How far a permission reaches (role_permissions.scope):
 * all = every record, team = records of the user's team, own = records the user owns
 * or is assigned to, org = records of the user's organisation.
 */
export const SCOPES = ['all', 'team', 'own', 'org'] as const;
export type Scope = (typeof SCOPES)[number];

const permissionSet: ReadonlySet<string> = new Set(PERMISSIONS);
const scopeSet: ReadonlySet<string> = new Set(SCOPES);

export const isPermissionCode = (value: string): value is PermissionCode =>
  permissionSet.has(value);

export const isScope = (value: string): value is Scope => scopeSet.has(value);
