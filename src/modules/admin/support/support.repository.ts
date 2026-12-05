import { Prisma } from '@prisma/client';
import { prisma } from '../../../lib/prisma.js';
import { conversationSelect } from '../../messaging/messaging.repository.js';
import { ticketSelect } from '../../support/support.repository.js';

type Tx = Prisma.TransactionClient;
type Db = Tx | typeof prisma;

const person = { select: { id: true, full_name: true } } as const;

export const adminTicketSelect = {
  ...ticketSelect,
  assigned_to: true,
  users_support_tickets_user_idTousers: {
    select: { id: true, full_name: true, email: true, phone: true, user_type: true },
  },
  users_support_tickets_assigned_toTousers: person,
} satisfies Prisma.support_ticketsSelect;
export type AdminTicketRow = Prisma.support_ticketsGetPayload<{ select: typeof adminTicketSelect }>;

export const enquirySelect = {
  id: true,
  enquiry_type: true,
  name: true,
  email: true,
  phone: true,
  subject: true,
  message: true,
  service_interest: true,
  attachments: true,
  source: true,
  utm: true,
  status: true,
  assigned_to: true,
  converted_project_id: true,
  consent_privacy: true,
  created_at: true,
  updated_at: true,
  users: person,
  projects: { select: { id: true, reference: true, title: true, status: true } },
} satisfies Prisma.enquiriesSelect;
export type EnquiryRow = Prisma.enquiriesGetPayload<{ select: typeof enquirySelect }>;

export const adminConversationSelect = {
  ...conversationSelect,
  projects: {
    select: {
      ...conversationSelect.projects.select,
      assigned_officer_id: true,
      users_projects_assigned_officer_idTousers: person,
    },
  },
  support_tickets: {
    select: {
      ...conversationSelect.support_tickets.select,
      assigned_to: true,
      users_support_tickets_assigned_toTousers: person,
    },
  },
} satisfies Prisma.conversationsSelect;
export type AdminConversationRow = Prisma.conversationsGetPayload<{
  select: typeof adminConversationSelect;
}>;

export const adminSupportRepository = {
  transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    return prisma.$transaction(fn, { timeout: 15_000 });
  },

  /* Tickets ------------------------------------------------------------------ */

  async listTickets(input: {
    where: Prisma.support_ticketsWhereInput;
    orderBy: Prisma.support_ticketsOrderByWithRelationInput[];
    skip: number;
    take: number;
  }) {
    const [rows, count] = await prisma.$transaction([
      prisma.support_tickets.findMany({ ...input, select: adminTicketSelect }),
      prisma.support_tickets.count({ where: input.where }),
    ]);
    return { rows, count };
  },

  findTicket(ticketId: string, where: Prisma.support_ticketsWhereInput, db: Db = prisma) {
    return db.support_tickets.findFirst({
      where: { AND: [{ id: ticketId }, where] },
      select: adminTicketSelect,
    });
  },

  /** Locks the ticket row; returns its current status (null when gone). */
  async lockTicket(tx: Tx, ticketId: string): Promise<string | null> {
    const rows = await tx.$queryRaw<{ status: string }[]>`
      SELECT status FROM support_tickets WHERE id = ${ticketId}::uuid FOR UPDATE`;
    return rows[0]?.status ?? null;
  },

  updateTicket(tx: Tx, ticketId: string, data: Prisma.support_ticketsUncheckedUpdateInput) {
    return tx.support_tickets.update({
      where: { id: ticketId },
      data: { ...data, updated_at: new Date() },
      select: { id: true },
    });
  },

  /** First public staff answer: first_responded_at, and an open ticket becomes in_progress. */
  async markFirstResponse(tx: Tx, ticketId: string, at: Date): Promise<boolean> {
    const result = await tx.support_tickets.updateMany({
      where: { id: ticketId, first_responded_at: null },
      data: { first_responded_at: at, updated_at: at },
    });
    return result.count === 1;
  },

  ticketConversation(ticketId: string) {
    return prisma.conversations.findFirst({
      where: { ticket_id: ticketId, conversation_type: 'support' },
      select: adminConversationSelect,
      orderBy: { created_at: 'asc' },
    });
  },

  /** A support conversation for a ticket that has none (tickets from other channels). */
  createTicketConversation(ticket: {
    id: string;
    project_id: string | null;
    subject: string;
    user_id: string | null;
  }) {
    return prisma.conversations.create({
      data: {
        conversation_type: 'support',
        ticket_id: ticket.id,
        project_id: ticket.project_id,
        subject: ticket.subject,
        ...(ticket.user_id && {
          conversation_participants: { create: [{ user_id: ticket.user_id }] },
        }),
      },
      select: adminConversationSelect,
    });
  },

  /** Active, not deleted staff holding the permission (any scope). */
  async isActiveStaffWith(userId: string, permission: string): Promise<boolean> {
    const rows = await prisma.$queryRaw<{ id: string }[]>`
      SELECT u.id
        FROM users u
        JOIN v_user_permissions p ON p.user_id = u.id
       WHERE u.id = ${userId}::uuid
         AND p.permission = ${permission}
         AND u.user_type = 'staff'
         AND u.status = 'active'
         AND u.deleted_at IS NULL
       LIMIT 1`;
    return rows.length > 0;
  },

  /* Enquiries ------------------------------------------------------------------ */

  async listEnquiries(input: {
    where: Prisma.enquiriesWhereInput;
    orderBy: Prisma.enquiriesOrderByWithRelationInput[];
    skip: number;
    take: number;
  }) {
    const [rows, count] = await prisma.$transaction([
      prisma.enquiries.findMany({ ...input, select: enquirySelect }),
      prisma.enquiries.count({ where: input.where }),
    ]);
    return { rows, count };
  },

  findEnquiry(enquiryId: string, where: Prisma.enquiriesWhereInput, db: Db = prisma) {
    return db.enquiries.findFirst({
      where: { AND: [{ id: enquiryId }, where] },
      select: enquirySelect,
    });
  },

  async lockEnquiry(tx: Tx, enquiryId: string): Promise<{ status: string } | null> {
    const rows = await tx.$queryRaw<{ status: string }[]>`
      SELECT status FROM enquiries WHERE id = ${enquiryId}::uuid FOR UPDATE`;
    return rows[0] ?? null;
  },

  updateEnquiry(tx: Tx, enquiryId: string, data: Prisma.enquiriesUncheckedUpdateInput) {
    return tx.enquiries.update({
      where: { id: enquiryId },
      data: { ...data, updated_at: new Date() },
      select: { id: true },
    });
  },

  attachmentFiles(ids: string[]) {
    if (!ids.length) return Promise.resolve([]);
    return prisma.files.findMany({
      where: { id: { in: ids } },
      select: { id: true, original_name: true, size_bytes: true, mime_type: true },
    });
  },

  /** Users (not deleted) whose email or phone matches, at most 3. */
  usersByContact(email: string | null, phone: string | null, db: Db = prisma) {
    const or: Prisma.usersWhereInput[] = [
      ...(email ? [{ email: { equals: email, mode: 'insensitive' as const } }] : []),
      ...(phone ? [{ phone }] : []),
    ];
    if (!or.length) return Promise.resolve([]);
    return db.users.findMany({
      where: { OR: or, deleted_at: null },
      select: {
        id: true,
        full_name: true,
        email: true,
        phone: true,
        user_type: true,
        status: true,
        language: true,
      },
      take: 3,
    });
  },

  activeOrganisationId(tx: Tx, userId: string) {
    return tx.organisation_members.findFirst({
      where: { user_id: userId, status: 'active', organisations: { deleted_at: null } },
      orderBy: { joined_at: 'asc' },
      select: { organisation_id: true },
    });
  },

  insertNote(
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
      select: { id: true },
    });
  },

  /* Conversations ------------------------------------------------------------------ */

  async listConversations(input: {
    where: Prisma.conversationsWhereInput;
    userId: string;
    skip: number;
    take: number;
  }) {
    const [rows, count] = await prisma.$transaction([
      prisma.conversations.findMany({
        where: input.where,
        select: {
          ...adminConversationSelect,
          conversation_participants: {
            where: { user_id: input.userId },
            select: { last_read_at: true },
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
      prisma.conversations.count({ where: input.where }),
    ]);
    return { rows, count };
  },

  findConversation(conversationId: string, where: Prisma.conversationsWhereInput) {
    return prisma.conversations.findFirst({
      where: { AND: [{ id: conversationId }, where] },
      select: adminConversationSelect,
    });
  },

  /**
   * Conversations whose latest visible message (not internal, not deleted) was sent by
   * someone who is not staff: the client is waiting for an answer.
   */
  async idsNeedingReply(): Promise<string[]> {
    const rows = await prisma.$queryRaw<{ id: string }[]>(Prisma.sql`
      SELECT c.id
        FROM conversations c
        JOIN LATERAL (
              SELECT m.sender_id
                FROM messages m
               WHERE m.conversation_id = c.id
                 AND m.message_type <> 'internal'
                 AND m.deleted_at IS NULL
               ORDER BY m.created_at DESC, m.id DESC
               LIMIT 1
             ) last ON TRUE
        LEFT JOIN users u ON u.id = last.sender_id
       WHERE c.conversation_type IN ('project', 'support')
         AND (u.id IS NULL OR u.user_type <> 'staff')`);
    return rows.map((r) => r.id);
  },

  /** Conversations where the user is a participant with unread messages from others. */
  async idsUnreadBy(userId: string): Promise<string[]> {
    const rows = await prisma.$queryRaw<{ id: string }[]>(Prisma.sql`
      SELECT DISTINCT p.conversation_id AS id
        FROM conversation_participants p
        JOIN messages m ON m.conversation_id = p.conversation_id
       WHERE p.user_id = ${userId}::uuid
         AND m.message_type <> 'internal'
         AND m.deleted_at IS NULL
         AND (m.sender_id IS NULL OR m.sender_id <> ${userId}::uuid)
         AND (p.last_read_at IS NULL OR m.created_at > p.last_read_at)`);
    return rows.map((r) => r.id);
  },
};
