import type { Prisma } from '@prisma/client';
import { prisma } from '../../../lib/prisma.js';

type Tx = Prisma.TransactionClient;

const tagSelect = { id: true, name: true, colour: true, created_at: true } as const;
const noteSelect = {
  id: true,
  body: true,
  created_at: true,
  updated_at: true,
  users: { select: { id: true, full_name: true } },
} satisfies Prisma.internal_notesSelect;
export type NoteRow = Prisma.internal_notesGetPayload<{ select: typeof noteSelect }>;

export const tagsNotesRepository = {
  transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    return prisma.$transaction(fn);
  },

  /* Entities in scope (each returns the id or null). */
  async projectExists(id: string, scope: Prisma.projectsWhereInput) {
    return prisma.projects.findFirst({
      where: { AND: [{ id, deleted_at: null }, scope] },
      select: { id: true },
    });
  },
  async requestExists(id: string, scope: Prisma.service_requestsWhereInput) {
    return prisma.service_requests.findFirst({
      where: { AND: [{ id, projects: { deleted_at: null } }, scope] },
      select: { id: true },
    });
  },
  async clientExists(id: string, scope: Prisma.usersWhereInput) {
    return prisma.users.findFirst({
      where: { AND: [{ id, user_type: 'client', deleted_at: null }, scope] },
      select: { id: true },
    });
  },
  async ticketExists(id: string, scope: Prisma.support_ticketsWhereInput) {
    return prisma.support_tickets.findFirst({
      where: { AND: [{ id }, scope] },
      select: { id: true },
    });
  },
  async enquiryExists(id: string, scope: Prisma.enquiriesWhereInput) {
    return prisma.enquiries.findFirst({ where: { AND: [{ id }, scope] }, select: { id: true } });
  },

  async listTags(args: {
    q?: string;
    orderBy: Prisma.tagsOrderByWithRelationInput[];
    skip: number;
    take: number;
  }) {
    const where: Prisma.tagsWhereInput = args.q
      ? { name: { contains: args.q, mode: 'insensitive' } }
      : {};
    const [rows, count] = await Promise.all([
      prisma.tags.findMany({
        where,
        orderBy: args.orderBy,
        skip: args.skip,
        take: args.take,
        select: tagSelect,
      }),
      prisma.tags.count({ where }),
    ]);
    return { rows, count };
  },

  findTag(id: string) {
    return prisma.tags.findUnique({ where: { id }, select: tagSelect });
  },

  findTagByName(name: string) {
    return prisma.tags.findFirst({
      where: { name: { equals: name, mode: 'insensitive' } },
      select: { id: true },
    });
  },

  createTag(tx: Tx, data: { name: string; colour?: string }) {
    return tx.tags.create({ data, select: tagSelect });
  },

  entityTags(entityType: string, entityId: string) {
    return prisma.entity_tags.findMany({
      where: { entity_type: entityType, entity_id: entityId },
      select: { tags: { select: tagSelect } },
      orderBy: { tags: { name: 'asc' } },
    });
  },

  /** Attaches the tag; false when it was already attached. */
  async attach(tx: Tx, tagId: string, entityType: string, entityId: string): Promise<boolean> {
    const result = await tx.entity_tags.createMany({
      data: [{ tag_id: tagId, entity_type: entityType, entity_id: entityId }],
      skipDuplicates: true,
    });
    return result.count === 1;
  },

  async detach(tx: Tx, tagId: string, entityType: string, entityId: string): Promise<boolean> {
    const result = await tx.entity_tags.deleteMany({
      where: { tag_id: tagId, entity_type: entityType, entity_id: entityId },
    });
    return result.count === 1;
  },

  async listNotes(args: {
    entityType: string;
    entityId: string;
    orderBy: Prisma.internal_notesOrderByWithRelationInput[];
    skip: number;
    take: number;
  }) {
    const where = { entity_type: args.entityType, entity_id: args.entityId };
    const [rows, count] = await Promise.all([
      prisma.internal_notes.findMany({
        where,
        orderBy: args.orderBy,
        skip: args.skip,
        take: args.take,
        select: noteSelect,
      }),
      prisma.internal_notes.count({ where }),
    ]);
    return { rows, count };
  },

  createNote(
    tx: Tx,
    data: { entityType: string; entityId: string; authorId: string; body: string },
  ) {
    return tx.internal_notes.create({
      data: {
        entity_type: data.entityType,
        entity_id: data.entityId,
        author_id: data.authorId,
        body: data.body,
      },
      select: noteSelect,
    });
  },
};
