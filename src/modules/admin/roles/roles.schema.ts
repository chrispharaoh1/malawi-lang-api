import { z } from 'zod';
import { pageQuerySchema, sortParam } from '../../../common/pagination.js';
import { SCOPES, type Scope } from '../../../config/permissions.js';

/** roles.applies_to CHECK (staff, linguist, client). */
export const APPLIES_TO = ['staff', 'linguist', 'client'] as const;

/** roles.name varchar(60) UNIQUE. */
const roleName = z.string().trim().min(2, 'Name must be at least 2 characters').max(60);
/** roles.slug varchar(60) UNIQUE: lowercase words joined by underscores. */
const roleSlug = z
  .string()
  .trim()
  .max(60)
  .regex(/^[a-z0-9]+(_[a-z0-9]+)*$/, 'Use lowercase letters, digits and underscores');
const description = z.string().trim().max(500).nullable();
/** Optional here; require-reauth checks it and removes it before the service runs. */
const currentPassword = z.string().max(256).optional();

/** "Voice Artists (Senior)" -> "voice_artists_senior". */
export function slugFromName(name: string): string {
  return name
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 60)
    .replace(/_+$/, '');
}

export const roleIdParams = z.object({ roleId: z.uuid('Role id must be a UUID') });

export const listRolesQuery = pageQuerySchema.extend({
  applies_to: z.enum(APPLIES_TO).optional(),
  sort: sortParam(['sort_order', 'name', 'created_at'] as const, 'sort_order'),
});
export type ListRolesQuery = z.infer<typeof listRolesQuery>;

export const createRoleBody = z
  .object({
    name: roleName,
    description: description.optional(),
    applies_to: z.enum(APPLIES_TO).default('staff'),
  })
  .strict();
export type CreateRoleBody = z.infer<typeof createRoleBody>;

export const patchRoleBody = z
  .object({
    name: roleName.optional(),
    slug: roleSlug.optional(),
    description: description.optional(),
    applies_to: z.enum(APPLIES_TO).optional(),
  })
  .strict()
  .refine((body) => Object.keys(body).length > 0, 'Provide at least one field to update');
export type PatchRoleBody = z.infer<typeof patchRoleBody>;

export const replacePermissionsBody = z
  .object({
    permissions: z
      .array(
        z
          .object({
            permission: z.string().trim().min(1).max(80),
            scope: z.enum(SCOPES),
          })
          .strict(),
      )
      .max(200),
    current_password: currentPassword,
  })
  .strict()
  .refine(
    (body) => new Set(body.permissions.map((p) => p.permission)).size === body.permissions.length,
    { message: 'Each permission may appear only once', path: ['permissions'] },
  );
export type ReplacePermissionsBody = z.infer<typeof replacePermissionsBody>;

export const duplicateRoleBody = z
  .object({
    name: roleName,
    description: description.optional(),
    current_password: currentPassword,
  })
  .strict();
export type DuplicateRoleBody = z.infer<typeof duplicateRoleBody>;

export const roleUsersQuery = pageQuerySchema.extend({
  sort: sortParam(['assigned_at', 'full_name'] as const, '-assigned_at'),
});
export type RoleUsersQuery = z.infer<typeof roleUsersQuery>;

/* ---- Responses ---- */

export interface RoleSummary {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  is_system: boolean;
  applies_to: string;
  sort_order: number;
  user_count: number;
  permission_count: number;
  created_at: string;
  updated_at: string;
}

export interface RolePermission {
  code: string;
  module: string;
  action: string;
  scope: Scope;
  is_sensitive: boolean;
}

export interface RoleDetail extends RoleSummary {
  permissions: RolePermission[];
}

export interface PermissionCatalogue {
  results: {
    module: string;
    permissions: {
      id: string;
      code: string;
      action: string;
      description: string | null;
      is_sensitive: boolean;
    }[];
  }[];
}
