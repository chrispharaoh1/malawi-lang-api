import type { Request, RequestHandler } from 'express';
import { requireUser } from '../../../common/request.js';
import type { Scope } from '../../../config/permissions.js';
import { auditContext } from '../../../middleware/audit.js';
import type {
  InviteUserBody,
  ListUsersQuery,
  PatchUserBody,
  ReplaceUserRolesBody,
  SuspendUserBody,
} from './users.schema.js';
import { userAccountsService, usersService } from './users.service.js';

const userId = (req: Request) => (req.params as { userId: string }).userId;
/** Set by requirePermission on every admin route. */
const scope = (req: Request) => req.permissionScope as Scope;

export const usersController = {
  replaceRoles: (async (req, res) => {
    const { userId } = req.params as { userId: string };
    res.json(
      await usersService.replaceUserRoles(
        requireUser(req),
        userId,
        req.body as ReplaceUserRolesBody,
        auditContext(req),
      ),
    );
  }) satisfies RequestHandler,

  list: (async (req, res) => {
    res.json(
      await userAccountsService.list(
        scope(req),
        req.query as unknown as ListUsersQuery,
        req.originalUrl,
      ),
    );
  }) satisfies RequestHandler,

  get: (async (req, res) => {
    res.json(await userAccountsService.get(scope(req), userId(req)));
  }) satisfies RequestHandler,

  invite: (async (req, res) => {
    res
      .status(201)
      .json(
        await userAccountsService.invite(
          requireUser(req),
          req.body as InviteUserBody,
          auditContext(req),
        ),
      );
  }) satisfies RequestHandler,

  update: (async (req, res) => {
    res.json(
      await userAccountsService.update(
        scope(req),
        userId(req),
        req.body as PatchUserBody,
        auditContext(req),
      ),
    );
  }) satisfies RequestHandler,

  suspend: (async (req, res) => {
    res.json(
      await userAccountsService.suspend(
        requireUser(req),
        scope(req),
        userId(req),
        (req.body as SuspendUserBody).reason,
        auditContext(req),
      ),
    );
  }) satisfies RequestHandler,

  activate: (async (req, res) => {
    res.json(await userAccountsService.activate(scope(req), userId(req), auditContext(req)));
  }) satisfies RequestHandler,

  resetPassword: (async (req, res) => {
    res
      .status(202)
      .json(
        await userAccountsService.resetPassword(
          requireUser(req),
          scope(req),
          userId(req),
          auditContext(req),
        ),
      );
  }) satisfies RequestHandler,

  forceLogout: (async (req, res) => {
    res.json(await userAccountsService.forceLogout(scope(req), userId(req), auditContext(req)));
  }) satisfies RequestHandler,
};
