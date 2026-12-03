import { Router } from 'express';
import { requirePermission } from '../../../middleware/require-permission.js';
import { requireReauth } from '../../../middleware/require-reauth.js';
import { validate } from '../../../middleware/validate.js';
import { usersController } from './users.controller.js';
import { replaceUserRolesBody, userIdParams } from './users.schema.js';

/** API_Endpoints.md "Users, linguists and voice artists". Mounted under /admin, after authenticate. */
export const usersRouter = Router();

// TODO: the other Phase 1 /admin/users endpoints (list, invite, detail, edit, suspend,
// activate, reset-password, force-logout) and /admin/linguists come in the users module step.
usersRouter.put(
  '/users/:userId/roles',
  requirePermission('roles:manage'),
  validate({ params: userIdParams, body: replaceUserRolesBody }),
  requireReauth(),
  usersController.replaceRoles,
);
