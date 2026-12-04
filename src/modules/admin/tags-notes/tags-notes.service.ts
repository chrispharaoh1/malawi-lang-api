import { AppError, NotFoundError } from '../../../common/errors.js';
import { buildPage, orderByArgs, pageArgs } from '../../../common/pagination.js';
import type { AuthUser } from '../../../common/types.js';
import type { Scope } from '../../../config/permissions.js';
import {
  staffClientWhere,
  staffProjectWhere,
  staffRequestWhere,
} from '../../../services/admin-scope.js';
import { auditService, type AuditContext } from '../../../services/audit.service.js';
import { scopeWhere } from '../../../services/permission.service.js';
import { tagsNotesRepository as repo, type NoteRow } from './tags-notes.repository.js';
import {
  ENTITY_TYPES,
  type CreateTagBody,
  type EntityTypeName,
  type ListNotesQuery,
  type ListTagsQuery,
} from './tags-notes.schema.js';

/*
 * Tags and internal notes on projects, requests, clients, support tickets and enquiries
 * (API_Endpoints.md, Admin, Phase 1). The entity must exist and be in the caller's scope for
 * the entity type's permission (tags-notes.schema.ts); otherwise 404. Internal notes are
 * staff-only: no client endpoint reads internal_notes.
 */

/** 404 unless the entity exists and is in scope. */
async function assertEntity(
  user: AuthUser,
  scope: Scope,
  type: EntityTypeName,
  id: string,
): Promise<void> {
  const own = (field: string) => scopeWhere(user, scope, { ownerField: field });
  const found =
    type === 'projects'
      ? await repo.projectExists(id, staffProjectWhere(user, scope))
      : type === 'requests'
        ? await repo.requestExists(id, staffRequestWhere(user, scope))
        : type === 'clients'
          ? await repo.clientExists(id, staffClientWhere(user, scope))
          : type === 'tickets'
            ? await repo.ticketExists(id, own('assigned_to'))
            : await repo.enquiryExists(id, own('assigned_to'));
  if (!found) throw new NotFoundError('Not found');
}

const toNote = (row: NoteRow) => ({
  id: row.id,
  body: row.body,
  author: row.users,
  created_at: row.created_at,
  updated_at: row.updated_at,
});

export const tagsNotesService = {
  async listTags(query: ListTagsQuery, url: string) {
    const { rows, count } = await repo.listTags({
      q: query.q,
      orderBy: orderByArgs(query.sort),
      ...pageArgs(query),
    });
    return buildPage(rows, count, query, url);
  },

  /** A new tag; names are unique (case ignored). */
  async createTag(body: CreateTagBody, context: AuditContext) {
    if (await repo.findTagByName(body.name)) {
      throw new AppError(409, 'TAG_EXISTS', `A tag named "${body.name}" already exists`);
    }
    try {
      return await repo.transaction(async (tx) => {
        const tag = await repo.createTag(tx, body);
        await auditService.log({
          action: 'tag.create',
          entityType: 'tag',
          entityId: tag.id,
          after: { name: tag.name, colour: tag.colour },
          context,
          tx,
        });
        return tag;
      });
    } catch (err) {
      // Created by someone else at the same moment (unique name).
      if ((err as { code?: string }).code === 'P2002') {
        throw new AppError(409, 'TAG_EXISTS', `A tag named "${body.name}" already exists`);
      }
      throw err;
    }
  },

  /** Attaches a tag (no change when already attached); returns the entity's tags. */
  async attachTag(
    user: AuthUser,
    scope: Scope,
    type: EntityTypeName,
    entityId: string,
    tagId: string,
    context: AuditContext,
  ) {
    await assertEntity(user, scope, type, entityId);
    const tag = await repo.findTag(tagId);
    if (!tag) throw new NotFoundError('Tag not found');
    const stored = ENTITY_TYPES[type].stored;
    await repo.transaction(async (tx) => {
      if (await repo.attach(tx, tag.id, stored, entityId)) {
        await auditService.log({
          action: 'tag.attach',
          entityType: stored,
          entityId,
          after: { tag_id: tag.id, tag: tag.name },
          context,
          tx,
        });
      }
    });
    return this.entityTags(stored, entityId);
  },

  async detachTag(
    user: AuthUser,
    scope: Scope,
    type: EntityTypeName,
    entityId: string,
    tagId: string,
    context: AuditContext,
  ) {
    await assertEntity(user, scope, type, entityId);
    const stored = ENTITY_TYPES[type].stored;
    await repo.transaction(async (tx) => {
      if (!(await repo.detach(tx, tagId, stored, entityId))) {
        throw new NotFoundError('This tag is not attached');
      }
      await auditService.log({
        action: 'tag.detach',
        entityType: stored,
        entityId,
        before: { tag_id: tagId },
        context,
        tx,
      });
    });
  },

  async entityTags(stored: string, entityId: string) {
    const rows = await repo.entityTags(stored, entityId);
    return { results: rows.map((r) => r.tags) };
  },

  async listNotes(
    user: AuthUser,
    scope: Scope,
    type: EntityTypeName,
    entityId: string,
    query: ListNotesQuery,
    url: string,
  ) {
    await assertEntity(user, scope, type, entityId);
    const { rows, count } = await repo.listNotes({
      entityType: ENTITY_TYPES[type].stored,
      entityId,
      orderBy: orderByArgs(query.sort),
      ...pageArgs(query),
    });
    return buildPage(rows.map(toNote), count, query, url);
  },

  async createNote(
    user: AuthUser,
    scope: Scope,
    type: EntityTypeName,
    entityId: string,
    body: string,
    context: AuditContext,
  ) {
    await assertEntity(user, scope, type, entityId);
    const stored = ENTITY_TYPES[type].stored;
    const note = await repo.transaction(async (tx) => {
      const created = await repo.createNote(tx, {
        entityType: stored,
        entityId,
        authorId: user.id,
        body,
      });
      // The note text itself is internal: the audit log records that a note was added.
      await auditService.log({
        action: 'internal_note.create',
        entityType: stored,
        entityId,
        after: { note_id: created.id, length: body.length },
        context,
        tx,
      });
      return created;
    });
    return toNote(note);
  },
};
