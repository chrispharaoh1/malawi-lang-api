import { Router, type RequestHandler } from 'express';
import { NotFoundError } from '../../../common/errors.js';
import { requirePermission } from '../../../middleware/require-permission.js';
import { validate } from '../../../middleware/validate.js';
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
 * enquiries. An entity type outside the list is 404.
 */
function requireEntityPermission(action: 'read' | 'write'): RequestHandler {
  return (req, res, next) => {
    const { entityType } = req.params as { entityType: string };
    if (!isEntityType(entityType)) throw new NotFoundError('Not found');
    return requirePermission(ENTITY_TYPES[entityType][action])(req, res, next);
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
  validate({ params: entityParams }),
  requireEntityPermission('write'),
  validate({ body: attachTagBody }),
  c.attachTag,
);
tagsNotesRouter.delete(
  '/:entityType/:entityId/tags/:tagId',
  validate({ params: entityTagParams }),
  requireEntityPermission('write'),
  c.detachTag,
);
tagsNotesRouter.get(
  '/:entityType/:entityId/notes',
  validate({ params: entityParams }),
  requireEntityPermission('read'),
  validate({ query: listNotesQuery }),
  c.listNotes,
);
tagsNotesRouter.post(
  '/:entityType/:entityId/notes',
  validate({ params: entityParams }),
  requireEntityPermission('write'),
  validate({ body: createNoteBody }),
  c.createNote,
);
