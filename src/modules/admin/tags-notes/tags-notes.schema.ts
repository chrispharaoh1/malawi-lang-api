import { z } from 'zod';
import { pageQuerySchema, sortParam } from '../../../common/pagination.js';

/**
 * The entity types tags and notes may be attached to: the URL name, the entity_type stored in
 * entity_tags / internal_notes, and the permissions to read and to write. Anything else 404.
 */
export const ENTITY_TYPES = {
  projects: { stored: 'project', read: 'requests:view', write: 'requests:edit' },
  requests: { stored: 'service_request', read: 'requests:view', write: 'requests:edit' },
  clients: { stored: 'user', read: 'clients:view', write: 'clients:edit' },
  tickets: { stored: 'ticket', read: 'support:view', write: 'support:reply' },
  enquiries: { stored: 'enquiry', read: 'support:view', write: 'support:reply' },
} as const;
export type EntityTypeName = keyof typeof ENTITY_TYPES;

export const isEntityType = (value: string): value is EntityTypeName =>
  Object.hasOwn(ENTITY_TYPES, value);

export const entityParams = z.object({
  entityType: z.string().max(30),
  entityId: z.uuid('Not a valid id'),
});
export const entityTagParams = entityParams.extend({ tagId: z.uuid('Not a valid tag id') });

export const listTagsQuery = pageQuerySchema
  .extend({ sort: sortParam(['name', 'created_at'] as const, 'name') })
  .strict();
export type ListTagsQuery = z.infer<typeof listTagsQuery>;

export const createTagBody = z
  .object({
    name: z.string().trim().min(1, 'Name is required').max(50),
    colour: z
      .string()
      .trim()
      .regex(/^#[0-9A-Fa-f]{6}$/, 'Use a colour such as #1E6B45')
      .transform((v) => v.toUpperCase())
      .optional(),
  })
  .strict();
export type CreateTagBody = z.infer<typeof createTagBody>;

export const attachTagBody = z.object({ tag_id: z.uuid('Not a valid tag id') }).strict();
export type AttachTagBody = z.infer<typeof attachTagBody>;

export const listNotesQuery = pageQuerySchema
  .omit({ q: true })
  .extend({ sort: sortParam(['created_at'] as const, '-created_at') })
  .strict();
export type ListNotesQuery = z.infer<typeof listNotesQuery>;

export const createNoteBody = z
  .object({ body: z.string().trim().min(1, 'The note is empty').max(5000) })
  .strict();
export type CreateNoteBody = z.infer<typeof createNoteBody>;
