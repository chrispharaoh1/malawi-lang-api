/** Built-in roles seeded by docs/schema.sql (roles.slug), in their sort order. */
export const SYSTEM_ROLES = [
  'super_admin',
  'admin',
  'moderator',
  'officer',
  'linguist',
  'client',
] as const;
export type SystemRole = (typeof SYSTEM_ROLES)[number];

/** users.user_type values (ck_users_user_type). */
export const USER_TYPES = ['client', 'staff', 'linguist'] as const;
export type UserType = (typeof USER_TYPES)[number];

/** users.status values (ck_users_status). */
export const USER_STATUSES = ['active', 'invited', 'suspended', 'deleted'] as const;
export type UserStatus = (typeof USER_STATUSES)[number];
