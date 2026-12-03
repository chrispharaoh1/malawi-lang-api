import { Router } from 'express';
import { SENSITIVE_PERMISSIONS } from '../../../config/permissions.js';
import { requirePermission } from '../../../middleware/require-permission.js';
import { requireReauth } from '../../../middleware/require-reauth.js';
import { validate } from '../../../middleware/validate.js';
import { rolesController } from './roles.controller.js';
import {
  createRoleBody,
  duplicateRoleBody,
  listRolesQuery,
  patchRoleBody,
  replacePermissionsBody,
  roleIdParams,
  roleUsersQuery,
  type ReplacePermissionsBody,
} from './roles.schema.js';
import { rolesService } from './roles.service.js';

/** API_Endpoints.md "Roles and permissions" (Phase 1). Mounted under /admin, after authenticate. */
export const rolesRouter = Router();

const sensitive = new Set<string>(SENSITIVE_PERMISSIONS);

rolesRouter.get(
  '/permissions',
  requirePermission('roles:view'),
  rolesController.permissionCatalogue,
);

rolesRouter.get(
  '/roles',
  requirePermission('roles:view'),
  validate({ query: listRolesQuery }),
  rolesController.list,
);
rolesRouter.post(
  '/roles',
  requirePermission('roles:manage'),
  validate({ body: createRoleBody }),
  rolesController.create,
);
rolesRouter.get(
  '/roles/:roleId',
  requirePermission('roles:view'),
  validate({ params: roleIdParams }),
  rolesController.get,
);
rolesRouter.patch(
  '/roles/:roleId',
  requirePermission('roles:manage'),
  validate({ params: roleIdParams, body: patchRoleBody }),
  rolesController.update,
);
rolesRouter.delete(
  '/roles/:roleId',
  requirePermission('roles:manage'),
  validate({ params: roleIdParams }),
  rolesController.remove,
);
rolesRouter.put(
  '/roles/:roleId/permissions',
  requirePermission('roles:manage'),
  validate({ params: roleIdParams, body: replacePermissionsBody }),
  // Re-authentication when the new list includes any sensitive permission.
  requireReauth({
    when: (req) =>
      (req.body as ReplacePermissionsBody).permissions.some((p) => sensitive.has(p.permission)),
  }),
  rolesController.replacePermissions,
);
rolesRouter.post(
  '/roles/:roleId/duplicate',
  requirePermission('roles:manage'),
  validate({ params: roleIdParams, body: duplicateRoleBody }),
  // Copying a role with sensitive permissions grants them, so it needs re-authentication too.
  requireReauth({
    when: (req) =>
      rolesService.roleHasSensitivePermissions((req.params as { roleId: string }).roleId),
  }),
  rolesController.duplicate,
);
rolesRouter.get(
  '/roles/:roleId/users',
  requirePermission('roles:view'),
  validate({ params: roleIdParams, query: roleUsersQuery }),
  rolesController.users,
);
