import type { Request, RequestHandler } from 'express';
import { requireUser } from '../../../common/request.js';
import type { Scope } from '../../../config/permissions.js';
import { auditContext } from '../../../middleware/audit.js';
import type {
  ListLinguistsQuery,
  PatchLinguistBody,
  ReplaceSkillsBody,
} from './linguists.schema.js';
import { adminLinguistsService } from './linguists.service.js';

const userId = (req: Request) => (req.params as { userId: string }).userId;
/** Set by requirePermission on every admin route. */
const scope = (req: Request) => req.permissionScope as Scope;

export const adminLinguistsController = {
  list: (async (req, res) => {
    res.json(
      await adminLinguistsService.list(
        scope(req),
        req.query as unknown as ListLinguistsQuery,
        req.originalUrl,
        requireUser(req),
      ),
    );
  }) satisfies RequestHandler,

  get: (async (req, res) => {
    res.json(await adminLinguistsService.get(scope(req), userId(req)));
  }) satisfies RequestHandler,

  update: (async (req, res) => {
    res.json(
      await adminLinguistsService.update(
        scope(req),
        userId(req),
        req.body as PatchLinguistBody,
        auditContext(req),
      ),
    );
  }) satisfies RequestHandler,

  replaceSkills: (async (req, res) => {
    res.json(
      await adminLinguistsService.replaceSkills(
        scope(req),
        userId(req),
        req.body as ReplaceSkillsBody,
        auditContext(req),
      ),
    );
  }) satisfies RequestHandler,
};
