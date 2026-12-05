import { Router, type RequestHandler } from 'express';
import { AppError, NotFoundError } from '../../../common/errors.js';
import { requirePermission } from '../../../middleware/require-permission.js';
import { validate } from '../../../middleware/validate.js';
import { effectiveScope } from '../../../services/permission.service.js';
import { tagsNotesController as c } from './tags-notes.controller.js';
import {
  attachTagBody,
  createNoteBody,
  createTagBody,
  ENTITY_TYPES,
  entityParams,
  entityTagParams,
  isEntityType,
  listNotesQuery,
  listTagsQuery,
} from './tags-notes.schema.js';

/**
 * API_Endpoints.md "Admin" tags and notes (Phase 1). Mounted under /admin (after
 * authenticate and requireStaff) and last, because /:entityType/... would match other paths.
 */
export const tagsNotesRouter = Router();

/**
 * The permission depends on the entity type (tags-notes.schema.ts): requests:view/edit for
 * projects and requests, clients:view/edit for clients, support:view/reply for tickets and
 * enquiries. Runs BEFORE any validation, so people without access learn nothing from 400s.
 * An entity type outside the list is 404 for staff who could use some type, else 403.
 */
function requireEntityPermission(action: 'read' | 'write'): RequestHandler {
  return (req, res, next) => {
    const { entityType } = req.params as { entityType: string };
    if (isEntityType(entityType)) {
      return requirePermission(ENTITY_TYPES[entityType][action])(req, res, next);
    }
    const possible = [...new Set(Object.values(ENTITY_TYPES).map((t) => t[action]))];
    if (!possible.some((code) => req.user && effectiveScope(req.user, code))) {
      throw new AppError(
        403,
        'PERMISSION_DENIED',
        'You do not have access to these notes and tags',
        {
          permission: possible,
        },
      );
    }
    throw new NotFoundError('Not found');
  };
}

tagsNotesRouter.get(
  '/tags',
  requirePermission('requests:view'),
  validate({ query: listTagsQuery }),
  c.listTags,
);
tagsNotesRouter.post(
  '/tags',
  requirePermission('requests:edit'),
  validate({ body: createTagBody }),
  c.createTag,
);
tagsNotesRouter.post(
  '/:entityType/:entityId/tags',
  requireEntityPermission('write'),
  validate({ params: entityParams }),
  validate({ body: attachTagBody }),
  c.attachTag,
);
tagsNotesRouter.delete(
  '/:entityType/:entityId/tags/:tagId',
  requireEntityPermission('write'),
  validate({ params: entityTagParams }),
  c.detachTag,
);
tagsNotesRouter.get(
  '/:entityType/:entityId/notes',
  requireEntityPermission('read'),
  validate({ params: entityParams }),
  validate({ query: listNotesQuery }),
  c.listNotes,
);
tagsNotesRouter.post(
  '/:entityType/:entityId/notes',
  requireEntityPermission('write'),
  validate({ params: entityParams }),
  validate({ body: createNoteBody }),
  c.createNote,
);
