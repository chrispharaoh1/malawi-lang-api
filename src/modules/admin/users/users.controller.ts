import type { RequestHandler } from 'express';
import { requireUser } from '../../../common/request.js';
import { auditContext } from '../../../middleware/audit.js';
import type { ReplaceUserRolesBody } from './users.schema.js';
import { usersService } from './users.service.js';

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
};
