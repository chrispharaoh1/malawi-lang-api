import type { Prisma } from '@prisma/client';
import { AppError, NotFoundError, ValidationError } from '../../common/errors.js';
import { buildCursorPage, buildPage, decodeCursor, pageArgs } from '../../common/pagination.js';
import type { AuthUser } from '../../common/types.js';
import { notificationService } from '../../services/notification.service.js';
import { effectiveScope } from '../../services/permission.service.js';
import { projectVisibility } from '../projects/projects.service.js';
import {
  CONVERSATION_ORG_ROLES,
  messagingRepository,
  type ConversationRow,
  type MessageRow,
} from './messaging.repository.js';
import type {
  ListConversationsQuery,
  ListMessagesQuery,
  SendMessageBody,
} from './messaging.schema.js';

/*
 * Conversations and messages (API_Endpoints.md, Messages and notifications).
 * Who may open a conversation:
 *  - its participants;
 *  - clients who can see its project (project conversations) or its ticket (support). They
 *    read it through the project or ticket and become participants only when they first
 *    send a message or mark it read; only participants get notifications and unread counts.
 * Internal notes (message_type "internal") are shown to staff only, never to clients or
 * linguists, and never in previews or unread counts.
 */

/** Staff see internal notes; nobody else does. */
const seesInternal = (user: AuthUser) => user.userType === 'staff';

/** Projects a client can see (requests:view scope: own or organisation). */
export function clientProjectWhere(user: AuthUser): Prisma.projectsWhereInput | null {
  if (user.userType !== 'client') return null;
  return projectVisibility(user, effectiveScope(user, 'requests:view') ?? 'own');
}

/** Tickets a user can see: their own; a client also sees their organisation's. */
export function ticketVisibility(user: AuthUser): Prisma.support_ticketsWhereInput {
  const or: Prisma.support_ticketsWhereInput[] = [{ user_id: user.id }];
  if (user.userType === 'client' && user.organisationId) {
    or.push({ organisation_id: user.organisationId });
  }
  return { OR: or };
}

/* Responses ---------------------------------------------------------------- */

export function toMessageResponse(row: MessageRow) {
  const deleted = row.deleted_at !== null;
  return {
    id: row.id,
    conversation_id: row.conversation_id,
    sender: row.users
      ? { id: row.users.id, name: row.users.full_name, user_type: row.users.user_type }
      : null,
    message_type: row.message_type,
    channel: row.channel,
    status: deleted ? ('deleted' as const) : ('sent' as const),
    body: deleted ? '' : row.body,
    attachments: deleted
      ? []
      : row.message_attachments.map((a) => ({
          file_id: a.files.id,
          name: a.files.original_name,
          size_bytes: Number(a.files.size_bytes),
        })),
    reply_to_id: row.reply_to_id,
    edited_at: row.edited_at,
    created_at: row.created_at,
  };
}

/** A short preview for lists (never the text of a deleted message). */
function preview(row: MessageRow | null) {
  if (!row) return null;
  const message = toMessageResponse(row);
  return {
    id: message.id,
    sender: message.sender,
    status: message.status,
    body: message.body.length > 140 ? `${message.body.slice(0, 139)}…` : message.body,
    created_at: message.created_at,
  };
}

function conversationBase(row: ConversationRow) {
  return {
    id: row.id,
    conversation_type: row.conversation_type,
    subject:
      row.subject ??
      (row.projects
        ? row.projects.title
        : row.support_tickets
          ? row.support_tickets.subject
          : null),
    project: row.projects
      ? { id: row.projects.id, reference: row.projects.reference, title: row.projects.title }
      : null,
    ticket: row.support_tickets
      ? {
          id: row.support_tickets.id,
          reference: row.support_tickets.reference,
          status: row.support_tickets.status,
        }
      : null,
    last_message_at: row.last_message_at,
    created_at: row.created_at,
  };
}

/* Access ------------------------------------------------------------------- */

/** The conversation if the user may open it; 404 otherwise. */
export async function loadConversation(user: AuthUser, conversationId: string) {
  const conversation = await messagingRepository.findAccessible(
    conversationId,
    user.id,
    clientProjectWhere(user),
    user.userType === 'client' ? ticketVisibility(user) : null,
  );
  if (!conversation) throw new NotFoundError('Conversation not found');
  return conversation;
}

async function conversationDetail(user: AuthUser, row: ConversationRow) {
  const [participant, participants] = await Promise.all([
    messagingRepository.findParticipant(row.id, user.id),
    messagingRepository.listParticipants(row.id),
  ]);
  return {
    ...conversationBase(row),
    is_participant: participant !== null,
    last_read_at: participant?.last_read_at ?? null,
    // Unread counts are kept for participants only.
    unread_count: participant
      ? await messagingRepository.countUnread(row.id, user.id, participant.last_read_at)
      : null,
    participants: participants.map((p) => ({
      user_id: p.users.id,
      name: p.users.full_name,
      user_type: p.users.user_type,
    })),
  };
}

/* Service ------------------------------------------------------------------ */

/**
 * The project's conversation, created when missing (locking the project row so two callers
 * never create two) with the client and the organisation's owners, managers and billing
 * members as participants. Runs inside the caller's transaction. Also used by staff
 * (POST /admin/requests/{id}/assign).
 */
export async function ensureProjectConversation(
  tx: Prisma.TransactionClient,
  project: { id: string; client_user_id: string; organisation_id: string | null },
) {
  const existing = await messagingRepository.findProjectConversation(project.id, tx);
  if (existing) return existing;
  await messagingRepository.lockProject(tx, project.id);
  // Someone else may have created it while we waited for the lock.
  return (
    (await messagingRepository.findProjectConversation(project.id, tx)) ??
    (await messagingRepository.createConversation(tx, {
      type: 'project',
      projectId: project.id,
      ticketId: null,
      subject: null,
      participantIds: [
        project.client_user_id,
        ...(project.organisation_id
          ? await messagingRepository.orgMembersWithRoles(
              tx,
              project.organisation_id,
              CONVERSATION_ORG_ROLES,
            )
          : []),
      ],
    }))
  );
}

/** Adds a participant (no change when already one). Inside the caller's transaction. */
export function addConversationParticipant(
  tx: Prisma.TransactionClient,
  conversationId: string,
  userId: string,
) {
  return messagingRepository.addParticipant(tx, conversationId, userId);
}

export const messagingService = {
  /**
   * The project's conversation, created on first use with the project's client and the
   * organisation's owners, managers and billing contacts as participants. The caller is
   * not added (they join by sending a message or marking it read).
   */
  async projectConversation(user: AuthUser, projectId: string) {
    const projectWhere = clientProjectWhere(user);
    const project = projectWhere
      ? await messagingRepository.transaction(async (tx) => {
          const visible = await tx.projects.findFirst({
            where: { id: projectId, AND: [{ deleted_at: null }, projectWhere] },
            select: { id: true, title: true, client_user_id: true, organisation_id: true },
          });
          if (!visible) return null;
          return ensureProjectConversation(tx, visible);
        })
      : null;
    if (!project) throw new NotFoundError('Project not found');
    return conversationDetail(user, project);
  },

  /** Conversations the user takes part in, newest activity first, with unread counts. */
  async list(user: AuthUser, query: ListConversationsQuery, url: string) {
    const { rows, count } = await messagingRepository.listForUser({
      userId: user.id,
      ...pageArgs(query),
    });
    const results = await Promise.all(
      rows.map(async (row) => {
        const me = row.conversation_participants[0];
        const [last, unread] = await Promise.all([
          messagingRepository.lastVisibleMessage(row.id),
          messagingRepository.countUnread(row.id, user.id, me?.last_read_at ?? null),
        ]);
        return {
          ...conversationBase(row),
          is_muted: me?.is_muted ?? false,
          last_read_at: me?.last_read_at ?? null,
          last_message: preview(last),
          unread_count: unread,
        };
      }),
    );
    return buildPage(results, count, query, url);
  },

  /** A page of messages: newest page first, oldest to newest within the page. */
  async listMessages(user: AuthUser, conversationId: string, query: ListMessagesQuery) {
    const conversation = await loadConversation(user, conversationId);
    const rows = await messagingRepository.listMessages({
      conversationId: conversation.id,
      includeInternal: seesInternal(user),
      before: query.before ? decodeCursor(query.before) : null,
      take: query.limit + 1,
    });
    const page = buildCursorPage(rows, query.limit);
    return {
      next_cursor: page.next_cursor,
      results: page.results.reverse().map(toMessageResponse),
    };
  },

  /**
   * Sends a portal message. The sender becomes a participant (if not one yet) and has read
   * everything up to their message. On a support conversation a closed ticket refuses it and
   * a resolved or waiting ticket opens again. Other participants are notified (new_message);
   * staff are told about support replies (ticket_reply).
   */
  async send(user: AuthUser, conversationId: string, body: SendMessageBody) {
    const conversation = await loadConversation(user, conversationId);
    return postMessage(user, conversation, body);
  },

  /** Marks the conversation read (and makes the user a participant if needed). */
  async markRead(user: AuthUser, conversationId: string) {
    const conversation = await loadConversation(user, conversationId);
    const row = await messagingRepository.upsertParticipant(conversation.id, user.id, new Date());
    return { conversation_id: conversation.id, last_read_at: row.last_read_at, unread_count: 0 };
  },
};

/**
 * Posts a message to a conversation the caller has already been allowed to open (clients
 * through loadConversation, staff through the admin modules' scope). The same rules for
 * everyone: closed tickets refuse, attachments must be the sender's own finished uploads of
 * the project, the sender becomes a participant and has read up to their message, other
 * participants get new_message (in-app; email at most every 15 minutes per conversation).
 * Staff may post an internal note (options.internal): staff only, no notifications, no
 * unread counts, and it neither reopens nor answers a ticket. options.inTransaction runs
 * in the same transaction (e.g. a ticket's first response).
 */
export async function postMessage(
  user: AuthUser,
  conversation: ConversationRow,
  body: SendMessageBody,
  options: {
    internal?: boolean;
    inTransaction?: (tx: Prisma.TransactionClient, messageId: string) => Promise<void>;
  } = {},
) {
  const internal = options.internal === true;
  if (internal && !seesInternal(user)) {
    throw new AppError(403, 'FORBIDDEN', 'Only staff can add internal notes');
  }
  const fileIds = body.file_ids;
  const ticket = conversation.support_tickets;

  if (ticket && ticket.status === 'closed') {
    throw new AppError(409, 'TICKET_CLOSED', 'This ticket is closed; open a new ticket instead');
  }
  if (fileIds.length) {
    if (conversation.conversation_type !== 'project' || !conversation.project_id) {
      // TODO(phase-2): attachments on support conversations.
      throw new ValidationError('This conversation does not accept attachments yet', {
        issues: [
          { path: 'file_ids', code: 'custom', message: 'Attachments are not supported here' },
        ],
      });
    }
    const found = await messagingRepository.findAttachableFiles(
      fileIds,
      user.id,
      conversation.project_id,
    );
    if (found.length !== fileIds.length) {
      const ok = new Set(found.map((f) => f.id));
      throw new ValidationError('Some files cannot be attached', {
        issues: fileIds
          .map((id, i) => ({ id, i }))
          .filter(({ id }) => !ok.has(id))
          .map(({ i }) => ({
            path: `file_ids.${i}`,
            code: 'custom',
            message:
              'Attach your own finished uploads of kind attachment or reference from this project',
          })),
      });
    }
  }
  if (body.reply_to_id) {
    const replyTo = await messagingRepository.findMessageInConversation(
      body.reply_to_id,
      conversation.id,
    );
    if (!replyTo || (replyTo.message_type === 'internal' && !seesInternal(user))) {
      throw new ValidationError('The message you reply to is not in this conversation', {
        issues: [{ path: 'reply_to_id', code: 'custom', message: 'Message not found' }],
      });
    }
  }

  const message = await messagingRepository.transaction(async (tx) => {
    if (ticket && (await messagingRepository.ticketStatus(tx, ticket.id)) === 'closed') {
      throw new AppError(409, 'TICKET_CLOSED', 'This ticket is closed; open a new ticket instead');
    }
    const at = new Date();
    const created = await messagingRepository.createMessage(tx, {
      conversationId: conversation.id,
      senderId: user.id,
      body: body.body,
      replyToId: body.reply_to_id ?? null,
      fileIds,
      at,
      messageType: internal ? 'internal' : 'user',
    });
    await messagingRepository.upsertParticipant(conversation.id, user.id, at, tx);
    if (ticket && user.userType !== 'staff') await messagingRepository.reopenTicket(tx, ticket.id);
    if (options.inTransaction) await options.inTransaction(tx, created.id);
    return created;
  });

  // notifyNewMessage ignores internal notes.
  notificationService.notifyNewMessage({ messageId: message.id });
  if (ticket && user.userType !== 'staff') {
    notificationService.notifyTicket({ ticketId: ticket.id, event: 'ticket_reply' });
  }
  return toMessageResponse((await messagingRepository.findMessage(message.id))!);
}
