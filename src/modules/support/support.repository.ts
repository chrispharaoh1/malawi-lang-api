import type { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma.js';

type Tx = Prisma.TransactionClient;

export const ticketSelect = {
  id: true,
  reference: true,
  user_id: true,
  organisation_id: true,
  project_id: true,
  subject: true,
  description: true,
  category: true,
  priority: true,
  status: true,
  source: true,
  first_response_due_at: true,
  first_responded_at: true,
  resolved_at: true,
  created_at: true,
  updated_at: true,
  projects: { select: { id: true, reference: true, title: true } },
  conversations: {
    where: { conversation_type: 'support' },
    select: { id: true },
    orderBy: { created_at: 'asc' },
    take: 1,
  },
} satisfies Prisma.support_ticketsSelect;
export type TicketRow = Prisma.support_ticketsGetPayload<{ select: typeof ticketSelect }>;

export const supportRepository = {
  transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    return prisma.$transaction(fn, { timeout: 15_000 });
  },

  async list(input: {
    where: Prisma.support_ticketsWhereInput;
    orderBy: Prisma.support_ticketsOrderByWithRelationInput[];
    skip: number;
    take: number;
  }) {
    const [rows, count] = await prisma.$transaction([
      prisma.support_tickets.findMany({
        where: input.where,
        select: ticketSelect,
        orderBy: input.orderBy,
        skip: input.skip,
        take: input.take,
      }),
      prisma.support_tickets.count({ where: input.where }),
    ]);
    return { rows, count };
  },

  findVisible(ticketId: string, where: Prisma.support_ticketsWhereInput) {
    return prisma.support_tickets.findFirst({
      where: { AND: [{ id: ticketId }, where] },
      select: ticketSelect,
    });
  },

  findVisibleProject(projectId: string, where: Prisma.projectsWhereInput) {
    return prisma.projects.findFirst({
      where: { id: projectId, AND: [{ deleted_at: null }, where] },
      select: { id: true, organisation_id: true },
    });
  },

  /**
   * The ticket, its support conversation (the user as participant) and the first message
   * holding the description, in one transaction.
   */
  async createWithConversation(data: {
    userId: string;
    organisationId: string | null;
    projectId: string | null;
    subject: string;
    description: string;
    category: string;
    firstResponseDueAt: Date;
  }) {
    return prisma.$transaction(async (tx) => {
      const now = new Date();
      const ticket = await tx.support_tickets.create({
        data: {
          user_id: data.userId,
          organisation_id: data.organisationId,
          project_id: data.projectId,
          subject: data.subject,
          description: data.description,
          category: data.category,
          priority: 'normal',
          status: 'open',
          source: 'portal',
          first_response_due_at: data.firstResponseDueAt,
        },
        select: { id: true },
      });
      await tx.conversations.create({
        data: {
          conversation_type: 'support',
          ticket_id: ticket.id,
          project_id: data.projectId,
          subject: data.subject,
          last_message_at: now,
          conversation_participants: {
            create: [{ user_id: data.userId, last_read_at: now }],
          },
          messages: {
            create: [
              {
                sender_id: data.userId,
                message_type: 'user',
                channel: 'portal',
                body: data.description,
                created_at: now,
                updated_at: now,
              },
            ],
          },
        },
        select: { id: true },
      });
      return ticket;
    });
  },

  /** A support conversation for a ticket that has none (tickets from other sources). */
  createConversation(ticketId: string, projectId: string | null, subject: string, userId: string) {
    return prisma.conversations.create({
      data: {
        conversation_type: 'support',
        ticket_id: ticketId,
        project_id: projectId,
        subject,
        conversation_participants: { create: [{ user_id: userId }] },
      },
      select: { id: true },
    });
  },

  /** Any status except closed -> closed. */
  async close(ticketId: string): Promise<boolean> {
    const now = new Date();
    const result = await prisma.support_tickets.updateMany({
      where: { id: ticketId, status: { not: 'closed' } },
      data: { status: 'closed', updated_at: now },
    });
    if (result.count === 1) {
      await prisma.support_tickets.updateMany({
        where: { id: ticketId, resolved_at: null },
        data: { resolved_at: now },
      });
    }
    return result.count === 1;
  },
};
