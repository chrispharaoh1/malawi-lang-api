import { Router } from 'express';
import { requirePermission } from '../../../middleware/require-permission.js';
import { validate } from '../../../middleware/validate.js';
import { adminLinguistsController as c } from './linguists.controller.js';
import {
  linguistIdParams,
  listLinguistsQuery,
  patchLinguistBody,
  replaceSkillsBody,
} from './linguists.schema.js';

/**
 * API_Endpoints.md "Users, linguists and voice artists": /admin/linguists (Phase 1).
 * Mounted under /admin, after authenticate and requireStaff.
 * TODO(phase-2): GET /linguists/{userId}/performance.
 * /admin/voice-artists: see ../voice-artists/voice-artists.routes.ts.
 */
export const adminLinguistsRouter = Router();

adminLinguistsRouter.get(
  '/linguists',
  requirePermission('users:view'),
  validate({ query: listLinguistsQuery }),
  c.list,
);
adminLinguistsRouter.get(
  '/linguists/:userId',
  requirePermission('users:view'),
  validate({ params: linguistIdParams }),
  c.get,
);
adminLinguistsRouter.patch(
  '/linguists/:userId',
  requirePermission('users:edit'),
  validate({ params: linguistIdParams, body: patchLinguistBody }),
  c.update,
);
adminLinguistsRouter.put(
  '/linguists/:userId/skills',
  requirePermission('users:edit'),
  validate({ params: linguistIdParams, body: replaceSkillsBody }),
  c.replaceSkills,
);
