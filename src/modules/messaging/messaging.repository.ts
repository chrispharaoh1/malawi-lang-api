import type { Prisma } from '@prisma/client';
import { cursorWhere, type CursorPosition } from '../../common/pagination.js';
import { prisma } from '../../lib/prisma.js';

type Tx = Prisma.TransactionClient;

/** Organisation roles added to a new project conversation. */
export const CONVERSATION_ORG_ROLES = ['owner', 'manager', 'billing'] as const;

/** Files that may be attached to a project message. */
export const ATTACHABLE_KINDS = ['attachment', 'reference'] as const;

export const conversationSelect = {
  id: true,
  conversation_type: true,
  project_id: true,
  ticket_id: true,
  subject: true,
  last_message_at: true,
  created_at: true,
  projects: {
    select: {
      id: true,
      reference: true,
      title: true,
      client_user_id: true,
      organisation_id: true,
    },
  },
  support_tickets: { select: { id: true, reference: true, subject: true, status: true } },
} satisfies Prisma.conversationsSelect;
export type ConversationRow = Prisma.conversationsGetPayload<{
  select: typeof conversationSelect;
}>;

export const messageSelect = {
  id: true,
  conversation_id: true,
  sender_id: true,
  message_type: true,
  channel: true,
  body: true,
  reply_to_id: true,
  edited_at: true,
  created_at: true,
  deleted_at: true,
  users: { select: { id: true, full_name: true, user_type: true } },
  message_attachments: {
    select: { files: { select: { id: true, original_name: true, size_bytes: true } } },
    orderBy: { id: 'asc' },
  },
} satisfies Prisma.messagesSelect;
export type MessageRow = Prisma.messagesGetPayload<{ select: typeof messageSelect }>;

/** Messages a user may read: internal notes only for staff. */
export function readableMessages(includeInternal: boolean): Prisma.messagesWhereInput {
  return includeInternal ? {} : { message_type: { not: 'internal' } };
}

export const messagingRepository = {
  transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    return prisma.$transaction(fn, { timeout: 15_000 });
  },

  /**
   * A conversation the user may open: they take part in it, or (clients) it belongs to a
   * project or ticket they can see (`projectWhere` / `ticketWhere`; null when not allowed).
   */
  findAccessible(
    conversationId: string,
    userId: string,
    projectWhere: Prisma.projectsWhereInput | null,
    ticketWhere: Prisma.support_ticketsWhereInput | null,
  ) {
    const or: Prisma.conversationsWhereInput[] = [
      { conversation_participants: { some: { user_id: userId } } },
    ];
    if (projectWhere) {
      or.push({
        conversation_type: 'project',
        projects: { AND: [{ deleted_at: null }, projectWhere] },
      });
    }
    if (ticketWhere) or.push({ conversation_type: 'support', support_tickets: ticketWhere });
    return prisma.conversations.findFirst({
      where: { id: conversationId, OR: or },
      select: conversationSelect,
    });
  },

  findParticipant(conversationId: string, userId: string, db: Tx | typeof prisma = prisma) {
    return db.conversation_participants.findUnique({
      where: { conversation_id_user_id: { conversation_id: conversationId, user_id: userId } },
      select: { id: true, last_read_at: true, is_muted: true },
    });
  },

  /** Adds the user (if missing) and sets last_read_at. */
  upsertParticipant(
    conversationId: string,
    userId: string,
    readAt: Date,
    db: Tx | typeof prisma = prisma,
  ) {
    return db.conversation_participants.upsert({
      where: { conversation_id_user_id: { conversation_id: conversationId, user_id: userId } },
      create: { conversation_id: conversationId, user_id: userId, last_read_at: readAt },
      update: { last_read_at: readAt, updated_at: new Date() },
      select: { last_read_at: true },
    });
  },

  listParticipants(conversationId: string) {
    return prisma.conversation_participants.findMany({
      where: { conversation_id: conversationId },
      select: { users: { select: { id: true, full_name: true, user_type: true } } },
      orderBy: { created_at: 'asc' },
    });
  },

  /* Project conversations ---------------------------------------------------- */

  findProjectConversation(projectId: string, db: Tx | typeof prisma = prisma) {
    return db.conversations.findFirst({
      where: { project_id: projectId, conversation_type: 'project' },
      select: conversationSelect,
      orderBy: { created_at: 'asc' },
    });
  },

  /** Locks the project row so two requests cannot both create its conversation. */
  /** Adds a participant if not one yet (read position left alone when already there). */
  addParticipant(tx: Tx, conversationId: string, userId: string) {
    return tx.conversation_participants.upsert({
      where: { conversation_id_user_id: { conversation_id: conversationId, user_id: userId } },
      create: { conversation_id: conversationId, user_id: userId },
      update: {},
      select: { user_id: true },
    });
  },

  async lockProject(tx: Tx, projectId: string): Promise<void> {
    await tx.$queryRaw`SELECT id FROM projects WHERE id = ${projectId}::uuid FOR UPDATE`;
  },

  /** Active members of an organisation with one of the roles. */
  async orgMembersWithRoles(tx: Tx, organisationId: string, roles: readonly string[]) {
    const rows = await tx.organisation_members.findMany({
      where: { organisation_id: organisationId, status: 'active', org_role: { in: [...roles] } },
      select: { user_id: true },
    });
    return rows.map((r) => r.user_id);
  },

  createConversation(
    tx: Tx,
    data: {
      type: 'project' | 'support';
      projectId: string | null;
      ticketId: string | null;
      subject: string | null;
      participantIds: readonly string[];
    },
  ) {
    return tx.conversations.create({
      data: {
        conversation_type: data.type,
        project_id: data.projectId,
        ticket_id: data.ticketId,
        subject: data.subject,
        conversation_participants: {
          create: [...new Set(data.participantIds)].map((user_id) => ({ user_id })),
        },
      },
      select: conversationSelect,
    });
  },

  /* Conversation list --------------------------------------------------------- */

  async listForUser(input: { userId: string; skip: number; take: number }) {
    const where: Prisma.conversationsWhereInput = {
      conversation_participants: { some: { user_id: input.userId } },
    };
    const [rows, count] = await prisma.$transaction([
      prisma.conversations.findMany({
        where,
        select: {
          ...conversationSelect,
          conversation_participants: {
            where: { user_id: input.userId },
            select: { last_read_at: true, is_muted: true },
          },
        },
        orderBy: [
          { last_message_at: { sort: 'desc', nulls: 'last' } },
          { created_at: 'desc' },
          { id: 'desc' },
        ],
        skip: input.skip,
        take: input.take,
      }),
      prisma.conversations.count({ where }),
    ]);
    return { rows, count };
  },

  /** Newest message the user may see (never internal) for a list preview. */
  lastVisibleMessage(conversationId: string) {
    return prisma.messages.findFirst({
      where: { conversation_id: conversationId, message_type: { not: 'internal' } },
      select: messageSelect,
      orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
    });
  },

  /** Messages from others (not internal, not deleted) after `since` (all when null). */
  countUnread(conversationId: string, userId: string, since: Date | null) {
    return prisma.messages.count({
      where: {
        conversation_id: conversationId,
        message_type: { not: 'internal' },
        deleted_at: null,
        OR: [{ sender_id: null }, { sender_id: { not: userId } }],
        ...(since && { created_at: { gt: since } }),
      },
    });
  },

  /* Messages ------------------------------------------------------------------ */

  /** Newest first, `take` rows, older than `before` when given. */
  listMessages(input: {
    conversationId: string;
    includeInternal: boolean;
    before: CursorPosition | null;
    take: number;
  }) {
    return prisma.messages.findMany({
      where: {
        AND: [
          { conversation_id: input.conversationId },
          readableMessages(input.includeInternal),
          ...(input.before ? [cursorWhere(input.before, 'before')] : []),
        ],
      },
      select: messageSelect,
      orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
      take: input.take,
    });
  },

  /** Every message of a conversation, oldest first (ticket threads; capped). */
  listThread(conversationId: string, includeInternal: boolean, take = 500) {
    return prisma.messages.findMany({
      where: { conversation_id: conversationId, ...readableMessages(includeInternal) },
      select: messageSelect,
      orderBy: [{ created_at: 'asc' }, { id: 'asc' }],
      take,
    });
  },

  findMessageInConversation(messageId: string, conversationId: string) {
    return prisma.messages.findFirst({
      where: { id: messageId, conversation_id: conversationId },
      select: { id: true, message_type: true },
    });
  },

  /** Files the user may attach: own, complete, attachment/reference, of the project. */
  findAttachableFiles(fileIds: readonly string[], userId: string, projectId: string) {
    return prisma.files.findMany({
      where: {
        id: { in: [...fileIds] },
        project_id: projectId,
        uploaded_by: userId,
        kind: { in: [...ATTACHABLE_KINDS] },
        upload_status: 'complete',
        deleted_at: null,
      },
      select: { id: true },
    });
  },

  async createMessage(
    tx: Tx,
    data: {
      conversationId: string;
      senderId: string;
      body: string;
      replyToId: string | null;
      fileIds: readonly string[];
      at: Date;
      /** "internal": a staff note, never shown to clients or linguists. */
      messageType?: 'user' | 'internal';
    },
  ) {
    const message = await tx.messages.create({
      data: {
        conversation_id: data.conversationId,
        sender_id: data.senderId,
        message_type: data.messageType ?? 'user',
        channel: 'portal',
        body: data.body,
        reply_to_id: data.replyToId,
        created_at: data.at,
        updated_at: data.at,
      },
      select: { id: true },
    });
    if (data.fileIds.length) {
      await tx.message_attachments.createMany({
        data: data.fileIds.map((file_id) => ({ message_id: message.id, file_id })),
      });
    }
    // An internal note is not conversation activity for clients (list order, previews).
    if (data.messageType !== 'internal') {
      await tx.conversations.update({
        where: { id: data.conversationId },
        data: { last_message_at: data.at, updated_at: data.at },
      });
    }
    return message;
  },

  findMessage(messageId: string) {
    return prisma.messages.findUnique({ where: { id: messageId }, select: messageSelect });
  },

  /** A client message reopens a resolved or waiting ticket. */
  async reopenTicket(tx: Tx, ticketId: string): Promise<boolean> {
    const result = await tx.support_tickets.updateMany({
      where: { id: ticketId, status: { in: ['resolved', 'waiting'] } },
      data: { status: 'open', resolved_at: null, updated_at: new Date() },
    });
    return result.count === 1;
  },

  async ticketStatus(tx: Tx | typeof prisma, ticketId: string): Promise<string | null> {
    const row = await tx.support_tickets.findUnique({
      where: { id: ticketId },
      select: { status: true },
    });
    return row?.status ?? null;
  },
};
