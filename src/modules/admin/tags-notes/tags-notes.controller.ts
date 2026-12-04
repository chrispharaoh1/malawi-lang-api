import type { Request, RequestHandler } from 'express';
import { requireUser } from '../../../common/request.js';
import type { Scope } from '../../../config/permissions.js';
import { auditContext } from '../../../middleware/audit.js';
import { tagsNotesService } from './tags-notes.service.js';
import type {
  AttachTagBody,
  CreateNoteBody,
  CreateTagBody,
  EntityTypeName,
  ListNotesQuery,
  ListTagsQuery,
} from './tags-notes.schema.js';

const scope = (req: Request) => req.permissionScope as Scope;
const entity = (req: Request) =>
  req.params as { entityType: EntityTypeName; entityId: string; tagId?: string };

export const tagsNotesController = {
  listTags: (async (req, res) => {
    res.json(
      await tagsNotesService.listTags(req.query as unknown as ListTagsQuery, req.originalUrl),
    );
  }) satisfies RequestHandler,

  createTag: (async (req, res) => {
    res
      .status(201)
      .json(await tagsNotesService.createTag(req.body as CreateTagBody, auditContext(req)));
  }) satisfies RequestHandler,

  attachTag: (async (req, res) => {
    const { entityType, entityId } = entity(req);
    res.json(
      await tagsNotesService.attachTag(
        requireUser(req),
        scope(req),
        entityType,
        entityId,
        (req.body as AttachTagBody).tag_id,
        auditContext(req),
      ),
    );
  }) satisfies RequestHandler,

  detachTag: (async (req, res) => {
    const { entityType, entityId, tagId } = entity(req);
    await tagsNotesService.detachTag(
      requireUser(req),
      scope(req),
      entityType,
      entityId,
      tagId!,
      auditContext(req),
    );
    res.status(204).end();
  }) satisfies RequestHandler,

  listNotes: (async (req, res) => {
    const { entityType, entityId } = entity(req);
    res.json(
      await tagsNotesService.listNotes(
        requireUser(req),
        scope(req),
        entityType,
        entityId,
        req.query as unknown as ListNotesQuery,
        req.originalUrl,
      ),
    );
  }) satisfies RequestHandler,

  createNote: (async (req, res) => {
    const { entityType, entityId } = entity(req);
    res
      .status(201)
      .json(
        await tagsNotesService.createNote(
          requireUser(req),
          scope(req),
          entityType,
          entityId,
          (req.body as CreateNoteBody).body,
          auditContext(req),
        ),
      );
  }) satisfies RequestHandler,
};
