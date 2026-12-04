import type { Prisma } from '@prisma/client';
import { AppError, NotFoundError } from '../../common/errors.js';
import { buildPage, orderByArgs, pageArgs } from '../../common/pagination.js';
import type { AuthUser } from '../../common/types.js';
import { notificationService } from '../../services/notification.service.js';
import { settingsService } from '../../services/settings.service.js';
import { messagingRepository } from '../messaging/messaging.repository.js';
import {
  clientProjectWhere,
  messagingService,
  ticketVisibility,
  toMessageResponse,
} from '../messaging/messaging.service.js';
import { supportRepository, type TicketRow } from './support.repository.js';
import type { CreateTicketBody, ListTicketsQuery, ReplyBody } from './support.schema.js';

/*
 * Support tickets (API_Endpoints.md, Client Portal > Support). Any signed-in user sees their
 * own tickets; a client also sees their organisation's. Hidden tickets are 404.
 * The thread is the ticket's support conversation (internal notes are never shown here).
 * TODO(phase-2): POST /support/tickets/{id}/rating; attachments on support messages.
 */

function toTicketResponse(row: TicketRow) {
  return {
    id: row.id,
    reference: row.reference,
    subject: row.subject,
    description: row.description,
    category: row.category,
    priority: row.priority,
    status: row.status,
    source: row.source,
    project: row.projects,
    conversation_id: row.conversations[0]?.id ?? null,
    first_response_due_at: row.first_response_due_at,
    first_responded_at: row.first_responded_at,
    resolved_at: row.resolved_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

async function loadTicket(user: AuthUser, ticketId: string): Promise<TicketRow> {
  const row = await supportRepository.findVisible(ticketId, ticketVisibility(user));
  if (!row) throw new NotFoundError('Ticket not found');
  return row;
}

function assertNotClosed(row: TicketRow): void {
  if (row.status === 'closed') {
    throw new AppError(409, 'TICKET_CLOSED', 'This ticket is closed; open a new ticket instead');
  }
}

export const supportService = {
  async list(user: AuthUser, query: ListTicketsQuery, url: string) {
    const where: Prisma.support_ticketsWhereInput = {
      AND: [
        ticketVisibility(user),
        ...(query.status ? [{ status: query.status }] : []),
        ...(query.q
          ? [
              {
                OR: [
                  { subject: { contains: query.q, mode: 'insensitive' as const } },
                  { reference: { contains: query.q, mode: 'insensitive' as const } },
                ],
              },
            ]
          : []),
      ],
    };
    const { rows, count } = await supportRepository.list({
      where,
      orderBy: orderByArgs(query.sort),
      ...pageArgs(query),
    });
    return buildPage(rows.map(toTicketResponse), count, query, url);
  },

  async create(user: AuthUser, body: CreateTicketBody) {
    let projectOrgId: string | null = null;
    if (body.project_id) {
      const projectWhere = clientProjectWhere(user);
      const project = projectWhere
        ? await supportRepository.findVisibleProject(body.project_id, projectWhere)
        : null;
      if (!project) throw new NotFoundError('Project not found');
      projectOrgId = project.organisation_id;
    }
    const hours = await settingsService.supportFirstResponseHours();
    const ticket = await supportRepository.createWithConversation({
      userId: user.id,
      organisationId:
        user.userType === 'client' ? (projectOrgId ?? user.organisationId ?? null) : null,
      projectId: body.project_id ?? null,
      subject: body.subject,
      description: body.description,
      category: body.category,
      firstResponseDueAt: new Date(Date.now() + hours * 60 * 60 * 1000),
    });
    notificationService.notifyTicket({ ticketId: ticket.id, event: 'ticket_created' });
    return this.get(user, ticket.id);
  },

  /** The ticket with its thread, oldest message first (never internal notes). */
  async get(user: AuthUser, ticketId: string) {
    const row = await loadTicket(user, ticketId);
    const conversationId = row.conversations[0]?.id;
    const messages = conversationId
      ? await messagingRepository.listThread(conversationId, false)
      : [];
    return { ...toTicketResponse(row), messages: messages.map(toMessageResponse) };
  },

  /**
   * Adds a reply to the ticket's conversation. A resolved or waiting ticket becomes open
   * again; a closed one refuses (409). Staff are notified (ticket_reply).
   */
  async reply(user: AuthUser, ticketId: string, body: ReplyBody) {
    const row = await loadTicket(user, ticketId);
    assertNotClosed(row);
    const conversationId =
      row.conversations[0]?.id ??
      (await supportRepository.createConversation(row.id, row.project_id, row.subject, user.id)).id;
    const message = await messagingService.send(user, conversationId, {
      body: body.body,
      file_ids: [],
      reply_to_id: null,
    });
    const ticket = await loadTicket(user, ticketId);
    return { ticket: toTicketResponse(ticket), message };
  },

  async close(user: AuthUser, ticketId: string) {
    const row = await loadTicket(user, ticketId);
    assertNotClosed(row);
    // Closed by someone else meanwhile: same answer as closing twice.
    if (!(await supportRepository.close(row.id))) assertNotClosed({ ...row, status: 'closed' });
    return toTicketResponse(await loadTicket(user, ticketId));
  },
};
