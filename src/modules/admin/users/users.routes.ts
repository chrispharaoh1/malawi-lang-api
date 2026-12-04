import { Router } from 'express';
import { requirePermission } from '../../../middleware/require-permission.js';
import { requireReauth } from '../../../middleware/require-reauth.js';
import { validate } from '../../../middleware/validate.js';
import { usersController } from './users.controller.js';
import {
  emptyUserBody,
  inviteUserBody,
  listUsersQuery,
  patchUserBody,
  replaceUserRolesBody,
  suspendUserBody,
  userIdParams,
} from './users.schema.js';

/** API_Endpoints.md "Users, linguists and voice artists". Mounted under /admin, after authenticate. */
export const usersRouter = Router();

// TODO(phase-2): GET /users/{userId}/sessions, GET /users/{userId}/login-history,
// DELETE /users/{userId}. /admin/linguists is in modules/admin/linguists.
usersRouter.get(
  '/users',
  requirePermission('users:view'),
  validate({ query: listUsersQuery }),
  usersController.list,
);
// Before /users/:userId so "invite" is not read as an id.
usersRouter.post(
  '/users/invite',
  requirePermission('users:create'),
  validate({ body: inviteUserBody }),
  usersController.invite,
);
usersRouter.get(
  '/users/:userId',
  requirePermission('users:view'),
  validate({ params: userIdParams }),
  usersController.get,
);
usersRouter.patch(
  '/users/:userId',
  requirePermission('users:edit'),
  validate({ params: userIdParams, body: patchUserBody }),
  usersController.update,
);
usersRouter.post(
  '/users/:userId/suspend',
  requirePermission('users:suspend'),
  validate({ params: userIdParams, body: suspendUserBody }),
  usersController.suspend,
);
usersRouter.post(
  '/users/:userId/activate',
  requirePermission('users:suspend'),
  validate({ params: userIdParams, body: emptyUserBody }),
  usersController.activate,
);
usersRouter.post(
  '/users/:userId/reset-password',
  requirePermission('users:edit'),
  validate({ params: userIdParams, body: emptyUserBody }),
  usersController.resetPassword,
);
usersRouter.post(
  '/users/:userId/force-logout',
  requirePermission('users:edit'),
  validate({ params: userIdParams, body: emptyUserBody }),
  usersController.forceLogout,
);
usersRouter.put(
  '/users/:userId/roles',
  requirePermission('roles:manage'),
  validate({ params: userIdParams, body: replaceUserRolesBody }),
  requireReauth(),
  usersController.replaceRoles,
);
