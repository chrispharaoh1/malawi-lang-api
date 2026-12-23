import type { Prisma } from '@prisma/client';
import { AppError, NotFoundError } from '../../../common/errors.js';
import { buildPage, orderByArgs, pageArgs } from '../../../common/pagination.js';
import type { AuthUser } from '../../../common/types.js';
import type { Scope } from '../../../config/permissions.js';
import {
  projectAccessUserId,
  scopedOfficerId,
  staffProjectWhere,
} from '../../../services/admin-scope.js';
import { auditService, type AuditContext } from '../../../services/audit.service.js';
import { invitationService } from '../../../services/invitation.service.js';
import { scopeWhere } from '../../../services/permission.service.js';
import { recordStatusHistory } from '../../../services/status-machine.js';
import { isUniqueViolation } from '../../auth/auth.repository.js';
import { messagingRepository } from '../../messaging/messaging.repository.js';
import {
  addConversationParticipant,
  postMessage,
  toMessageResponse,
} from '../../messaging/messaging.service.js';
import { clientsRepository } from '../clients/clients.repository.js';
import { projectOfficersRepository } from '../project-officers/project-officers.repository.js';
import { adminProjectsRepository } from '../projects/projects.repository.js';
import {
  adminSupportRepository as repo,
  type AdminConversationRow,
  type AdminTicketRow,
  type EnquiryRow,
} from './support.repository.js';
import {
  CONVERTIBLE_ENQUIRY_TYPES,
  type AssignTicketBody,
  type ConvertEnquiryBody,
  type ListConversationsQuery,
  type ListEnquiriesQuery,
  type ListTicketsQuery,
  type PatchEnquiryBody,
  type PatchTicketBody,
  type ResolveTicketBody,
  type StaffMessageBody,
  type TicketMessageBody,
} from './support.schema.js';

/*
 * Support inbox (API_Endpoints.md, Admin > Support inbox, enquiries and conversations).
 * Scope: "own" (and "team", which is own for now) means tickets and enquiries assigned to
 * the staff member, and conversations of their projects or of tickets assigned to them.
 * Messages go through messaging's postMessage, so participants, unread counts, new_message
 * notifications (email at most every 15 minutes per conversation) and the closed-ticket rule
 * behave exactly as for clients. Internal notes are message_type "internal": staff only,
 * never notified, never in client endpoints, previews or unread counts.
 * Enquiry text is untrusted public input: returned as plain text (message_format "text"),
 * never rendered or interpreted as HTML by the API; lengths were capped when it was sent.
 */

const SUPPORT_VIEW = 'support:view';

/* Scope -------------------------------------------------------------------------- */

const ticketScope = (user: AuthUser, scope: Scope): Prisma.support_ticketsWhereInput =>
  scopeWhere(user, scope, { ownerField: 'assigned_to' });
const enquiryScope = (user: AuthUser, scope: Scope): Prisma.enquiriesWhereInput =>
  scopeWhere(user, scope, { ownerField: 'assigned_to' });

/**
 * Project conversations follow project access (services/admin-scope.ts: projects:view_all, or
 * assigned to the project); support conversations follow the support:view scope (own = tickets
 * assigned to me).
 */
function conversationScope(user: AuthUser, scope: Scope): Prisma.conversationsWhereInput {
  const ticketOwner = scopedOfficerId(user, scope);
  const projectsLimited = projectAccessUserId(user) !== null;
  const types: Prisma.conversationsWhereInput = {
    conversation_type: { in: ['project', 'support'] },
  };
  if (!ticketOwner && !projectsLimited) return types;
  return {
    AND: [
      types,
      {
        OR: [
          projectsLimited
            ? {
                conversation_type: 'project',
                projects: { AND: [{ deleted_at: null }, staffProjectWhere(user, scope)] },
              }
            : { conversation_type: 'project' },
          ticketOwner
            ? { conversation_type: 'support', support_tickets: { assigned_to: ticketOwner } }
            : { conversation_type: 'support' },
        ],
      },
    ],
  };
}

const assigneeWhere = (user: AuthUser, value: string | undefined) =>
  value === undefined
    ? {}
    : { assigned_to: value === 'none' ? null : value === 'me' ? user.id : value };

/** Malawi (UTC+2) day bounds: from 00:00 of `from` to the end of `to`. */
function createdBetween(from?: string, to?: string) {
  if (!from && !to) return {};
  const next = (day: string) => new Date(new Date(`${day}T00:00:00+02:00`).getTime() + 86_400_000);
  return {
    created_at: {
      ...(from && { gte: new Date(`${from}T00:00:00+02:00`) }),
      ...(to && { lt: next(to) }),
    },
  };
}

/** Plain text: control characters removed (new lines and tabs kept). */
const plainText = (value: string) =>
  // eslint-disable-next-line no-control-regex -- removing control characters is the point
  value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');

/* Responses --------------------------------------------------------------------------- */

function toTicket(row: AdminTicketRow) {
  const client = row.users_support_tickets_user_idTousers;
  return {
    id: row.id,
    reference: row.reference,
    subject: row.subject,
    description: row.description,
    category: row.category,
    priority: row.priority,
    status: row.status,
    source: row.source,
    client: client
      ? {
          id: client.id,
          full_name: client.full_name,
          email: client.email,
          phone: client.phone,
          user_type: client.user_type,
        }
      : null,
    organisation_id: row.organisation_id,
    project: row.projects,
    assignee: row.users_support_tickets_assigned_toTousers,
    conversation_id: row.conversations[0]?.id ?? null,
    first_response_due_at: row.first_response_due_at,
    first_responded_at: row.first_responded_at,
    resolved_at: row.resolved_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

/** A staff view of a message: internal notes flagged. */
function toStaffMessage(row: Parameters<typeof toMessageResponse>[0]) {
  return { ...toMessageResponse(row), internal: row.message_type === 'internal' };
}

function attachmentIds(row: EnquiryRow): string[] {
  return Array.isArray(row.attachments)
    ? row.attachments.filter((v): v is string => typeof v === 'string')
    : [];
}

function toEnquiry(
  row: EnquiryRow,
  files: Map<
    string,
    { id: string; original_name: string; size_bytes: bigint; mime_type: string | null }
  >,
) {
  return {
    id: row.id,
    enquiry_type: row.enquiry_type,
    status: row.status,
    name: row.name,
    email: row.email,
    phone: row.phone,
    subject: row.subject,
    /** Plain text from the public form: display it as text, never as HTML. */
    message: row.message,
    message_format: 'text' as const,
    service_interest: row.service_interest,
    attachments: attachmentIds(row).map((id) => {
      const f = files.get(id);
      return f
        ? {
            file_id: f.id,
            name: f.original_name,
            size_bytes: Number(f.size_bytes),
            mime_type: f.mime_type,
          }
        : { file_id: id, name: null, size_bytes: null, mime_type: null };
    }),
    source: row.source,
    utm: row.utm,
    consent_privacy: row.consent_privacy,
    assignee: row.users,
    converted_project: row.projects,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

async function enquiryFiles(rows: EnquiryRow[]) {
  const files = await repo.attachmentFiles([...new Set(rows.flatMap(attachmentIds))]);
  return new Map(files.map((f) => [f.id, f]));
}

const ticketAudit = (row: AdminTicketRow) => ({
  status: row.status,
  priority: row.priority,
  category: row.category,
  assigned_to: row.assigned_to,
  first_responded_at: row.first_responded_at,
  resolved_at: row.resolved_at,
});

const ticketClosed = () =>
  new AppError(409, 'TICKET_CLOSED', 'This ticket is closed; the client can open a new one');

/* Ticket helpers --------------------------------------------------------------------------- */

async function loadTicket(user: AuthUser, scope: Scope, ticketId: string) {
  const row = await repo.findTicket(ticketId, ticketScope(user, scope));
  if (!row) throw new NotFoundError('Ticket not found');
  return row;
}

async function ticketConversation(row: AdminTicketRow) {
  return (await repo.ticketConversation(row.id)) ?? (await repo.createTicketConversation(row));
}

/**
 * A staff message on the ticket's conversation. A public reply is the first response when
 * none was recorded (first_responded_at; an open ticket becomes in_progress). Audited as
 * ticket.reply or ticket.note in the same transaction.
 */
async function postOnTicket(
  user: AuthUser,
  row: AdminTicketRow,
  conversation: AdminConversationRow,
  body: { body: string; file_ids: string[]; reply_to_id?: string | null },
  internal: boolean,
  context: AuditContext,
) {
  if (row.status === 'closed') throw ticketClosed();
  return postMessage(
    user,
    conversation,
    { ...body, reply_to_id: body.reply_to_id ?? null },
    {
      internal,
      inTransaction: async (tx, messageId) => {
        const status = await repo.lockTicket(tx, row.id);
        if (status === 'closed') throw ticketClosed();
        let firstResponse = false;
        let movedTo: string | null = null;
        if (!internal) {
          const at = new Date();
          firstResponse = await repo.markFirstResponse(tx, row.id, at);
          if (firstResponse && status === 'open') {
            await repo.updateTicket(tx, row.id, { status: 'in_progress' });
            await recordStatusHistory(
              tx,
              'ticket',
              row.id,
              'open',
              'in_progress',
              user.id,
              'First reply',
            );
            movedTo = 'in_progress';
          }
        }
        await auditService.log({
          action: internal ? 'ticket.note' : 'ticket.reply',
          entityType: 'ticket',
          entityId: row.id,
          before: { status },
          after: {
            message_id: messageId,
            conversation_id: conversation.id,
            internal,
            first_response: firstResponse,
            status: movedTo ?? status,
          },
          context,
          tx,
        });
      },
    },
  );
}

/* Service ------------------------------------------------------------------------------------ */

export const adminSupportService = {
  /* Tickets */

  async listTickets(user: AuthUser, scope: Scope, query: ListTicketsQuery, url: string) {
    const where: Prisma.support_ticketsWhereInput = {
      AND: [
        ticketScope(user, scope),
        {
          ...(query.status && { status: query.status }),
          ...(query.priority && { priority: query.priority }),
          ...(query.category && { category: query.category }),
          ...assigneeWhere(user, query.assignee),
          ...createdBetween(query.from, query.to),
        },
        ...(query.q
          ? [
              {
                OR: [
                  { reference: { contains: query.q, mode: 'insensitive' as const } },
                  { subject: { contains: query.q, mode: 'insensitive' as const } },
                  {
                    users_support_tickets_user_idTousers: {
                      OR: [
                        { full_name: { contains: query.q, mode: 'insensitive' as const } },
                        { email: { contains: query.q, mode: 'insensitive' as const } },
                      ],
                    },
                  },
                ],
              },
            ]
          : []),
      ],
    };
    const { rows, count } = await repo.listTickets({
      where,
      orderBy: orderByArgs(query.sort),
      ...pageArgs(query),
    });
    return buildPage(rows.map(toTicket), count, query, url);
  },

  /** The ticket with its whole thread, internal notes included (flagged internal). */
  async getTicket(user: AuthUser, scope: Scope, ticketId: string) {
    const row = await loadTicket(user, scope, ticketId);
    const conversationId = row.conversations[0]?.id;
    const messages = conversationId
      ? await messagingRepository.listThread(conversationId, true)
      : [];
    return { ...toTicket(row), messages: messages.map(toStaffMessage) };
  },

  async updateTicket(
    user: AuthUser,
    scope: Scope,
    ticketId: string,
    body: PatchTicketBody,
    context: AuditContext,
  ) {
    const before = await loadTicket(user, scope, ticketId);
    await repo.transaction(async (tx) => {
      const status = await repo.lockTicket(tx, ticketId);
      if (status === 'closed') throw ticketClosed();
      const data: Prisma.support_ticketsUncheckedUpdateInput = {
        ...(body.priority && { priority: body.priority }),
        ...(body.category && { category: body.category }),
      };
      if (body.status && body.status !== status) {
        data.status = body.status;
        // Closing keeps (or sets) resolved_at; any other status clears it.
        data.resolved_at = body.status === 'closed' ? (before.resolved_at ?? new Date()) : null;
        await recordStatusHistory(
          tx,
          'ticket',
          ticketId,
          status,
          body.status,
          user.id,
          body.reason ?? null,
        );
      }
      await repo.updateTicket(tx, ticketId, data);
      const after = (await repo.findTicket(ticketId, {}, tx))!;
      await auditService.log({
        action: 'ticket.update',
        entityType: 'ticket',
        entityId: ticketId,
        before: ticketAudit(before),
        after: { ...ticketAudit(after), ...(body.reason && { reason: body.reason }) },
        context,
        tx,
      });
    });
    return toTicket((await repo.findTicket(ticketId, {}))!);
  },

  /** A reply the client sees (new_message notification, throttled like any message). */
  async replyToTicket(
    user: AuthUser,
    scope: Scope,
    ticketId: string,
    body: TicketMessageBody,
    context: AuditContext,
  ) {
    const row = await loadTicket(user, scope, ticketId);
    const message = await postOnTicket(
      user,
      row,
      await ticketConversation(row),
      { body: body.body, file_ids: [] },
      false,
      context,
    );
    return {
      ticket: toTicket((await repo.findTicket(ticketId, {}))!),
      message: { ...message, internal: false },
    };
  },

  /** An internal note: staff only, no notification, never shown to the client. */
  async noteOnTicket(
    user: AuthUser,
    scope: Scope,
    ticketId: string,
    body: TicketMessageBody,
    context: AuditContext,
  ) {
    const row = await loadTicket(user, scope, ticketId);
    const message = await postOnTicket(
      user,
      row,
      await ticketConversation(row),
      { body: body.body, file_ids: [] },
      true,
      context,
    );
    return {
      ticket: toTicket((await repo.findTicket(ticketId, {}))!),
      message: { ...message, internal: true },
    };
  },

  /**
   * Assigns (or unassigns with null) the ticket to an active staff member holding
   * support:view. The assignee joins the ticket's conversation, so client replies reach them.
   */
  async assignTicket(
    user: AuthUser,
    scope: Scope,
    ticketId: string,
    body: AssignTicketBody,
    context: AuditContext,
  ) {
    const before = await loadTicket(user, scope, ticketId);
    if (before.status === 'closed') throw ticketClosed();
    if (body.assignee_id && !(await repo.isActiveStaffWith(body.assignee_id, SUPPORT_VIEW))) {
      throw new AppError(
        422,
        'INVALID_ASSIGNEE',
        'Assign the ticket to active staff with support:view',
        {
          assignee_id: body.assignee_id,
        },
      );
    }
    if (before.assigned_to === body.assignee_id) {
      return { ticket: toTicket(before), changed: false };
    }
    const conversation = body.assignee_id ? await ticketConversation(before) : null;
    await repo.transaction(async (tx) => {
      if ((await repo.lockTicket(tx, ticketId)) === 'closed') throw ticketClosed();
      await repo.updateTicket(tx, ticketId, { assigned_to: body.assignee_id });
      if (conversation && body.assignee_id) {
        await addConversationParticipant(tx, conversation.id, body.assignee_id);
      }
      await auditService.log({
        action: 'ticket.assign',
        entityType: 'ticket',
        entityId: ticketId,
        before: { assigned_to: before.assigned_to },
        after: { assigned_to: body.assignee_id },
        context,
        tx,
      });
    });
    return { ticket: toTicket((await repo.findTicket(ticketId, {}))!), changed: true };
  },

  /**
   * Marks the ticket resolved (resolved_at now). An optional closing message is posted
   * first as a normal reply. A client reply later opens it again (messaging's rule).
   */
  async resolveTicket(
    user: AuthUser,
    scope: Scope,
    ticketId: string,
    body: ResolveTicketBody,
    context: AuditContext,
  ) {
    const row = await loadTicket(user, scope, ticketId);
    if (row.status === 'closed') throw ticketClosed();
    if (row.status === 'resolved' && !body.message) {
      return { ticket: toTicket(row), message: null, changed: false };
    }
    const message = body.message
      ? await postOnTicket(
          user,
          row,
          await ticketConversation(row),
          { body: body.message, file_ids: [] },
          false,
          context,
        )
      : null;
    await repo.transaction(async (tx) => {
      const status = await repo.lockTicket(tx, ticketId);
      if (status === 'closed') throw ticketClosed();
      if (status === 'resolved') return;
      const at = new Date();
      await repo.updateTicket(tx, ticketId, { status: 'resolved', resolved_at: at });
      await recordStatusHistory(tx, 'ticket', ticketId, status, 'resolved', user.id, null);
      await auditService.log({
        action: 'ticket.resolve',
        entityType: 'ticket',
        entityId: ticketId,
        before: { status, resolved_at: null },
        after: { status: 'resolved', resolved_at: at, closing_message_id: message?.id ?? null },
        context,
        tx,
      });
    });
    return {
      ticket: toTicket((await repo.findTicket(ticketId, {}))!),
      message: message ? { ...message, internal: false } : null,
      changed: true,
    };
  },

  /* Enquiries */

  async listEnquiries(user: AuthUser, scope: Scope, query: ListEnquiriesQuery, url: string) {
    const where: Prisma.enquiriesWhereInput = {
      AND: [
        enquiryScope(user, scope),
        {
          ...(query.status && { status: query.status }),
          ...(query.enquiry_type && { enquiry_type: query.enquiry_type }),
          ...assigneeWhere(user, query.assignee),
          ...createdBetween(query.from, query.to),
        },
        ...(query.q
          ? [
              {
                OR: (['name', 'email', 'phone', 'subject'] as const).map((field) => ({
                  [field]: { contains: query.q, mode: 'insensitive' as const },
                })),
              },
            ]
          : []),
      ],
    };
    const { rows, count } = await repo.listEnquiries({
      where,
      orderBy: orderByArgs(query.sort),
      ...pageArgs(query),
    });
    const files = await enquiryFiles(rows);
    return buildPage(
      rows.map((r) => toEnquiry(r, files)),
      count,
      query,
      url,
    );
  },

  /** One enquiry, shaped as a list item; 404 when it is outside the caller's support:view scope. */
  async getEnquiry(user: AuthUser, scope: Scope, enquiryId: string) {
    const row = await repo.findEnquiry(enquiryId, enquiryScope(user, scope));
    if (!row) throw new NotFoundError('Enquiry not found');
    return toEnquiry(row, await enquiryFiles([row]));
  },

  async updateEnquiry(
    user: AuthUser,
    scope: Scope,
    enquiryId: string,
    body: PatchEnquiryBody,
    context: AuditContext,
  ) {
    const before = await repo.findEnquiry(enquiryId, enquiryScope(user, scope));
    if (!before) throw new NotFoundError('Enquiry not found');
    if (body.assigned_to && !(await repo.isActiveStaffWith(body.assigned_to, SUPPORT_VIEW))) {
      throw new AppError(
        422,
        'INVALID_ASSIGNEE',
        'Assign the enquiry to active staff with support:view',
        {
          assigned_to: body.assigned_to,
        },
      );
    }
    await repo.transaction(async (tx) => {
      const locked = await repo.lockEnquiry(tx, enquiryId);
      if (body.status && locked?.status === 'converted') {
        throw new AppError(
          409,
          'ENQUIRY_CONVERTED',
          'A converted enquiry keeps the status converted',
        );
      }
      await repo.updateEnquiry(tx, enquiryId, {
        ...(body.status && { status: body.status }),
        ...(body.assigned_to !== undefined && { assigned_to: body.assigned_to }),
      });
      const note = body.note
        ? await repo.insertNote(tx, {
            entityType: 'enquiry',
            entityId: enquiryId,
            authorId: user.id,
            body: body.note,
          })
        : null;
      await auditService.log({
        action: 'enquiry.update',
        entityType: 'enquiry',
        entityId: enquiryId,
        before: { status: before.status, assigned_to: before.assigned_to },
        after: {
          status: body.status ?? before.status,
          assigned_to: body.assigned_to !== undefined ? body.assigned_to : before.assigned_to,
          ...(note && { note_id: note.id }),
        },
        context,
        tx,
      });
    });
    const row = (await repo.findEnquiry(enquiryId, {}))!;
    return toEnquiry(row, await enquiryFiles([row]));
  },

  /**
   * Turns a contact or quote enquiry into a client account and a draft project. An existing
   * account with the same email (any case) or phone is linked, never duplicated; a new one is
   * created as an invited client and gets the usual invitation. Converting twice is refused.
   */
  async convertEnquiry(
    user: AuthUser,
    scope: Scope,
    enquiryId: string,
    body: ConvertEnquiryBody,
    context: AuditContext,
  ) {
    const enquiry = await repo.findEnquiry(enquiryId, enquiryScope(user, scope));
    if (!enquiry) throw new NotFoundError('Enquiry not found');
    if (!(CONVERTIBLE_ENQUIRY_TYPES as readonly string[]).includes(enquiry.enquiry_type)) {
      throw new AppError(
        409,
        'ENQUIRY_NOT_CONVERTIBLE',
        'Only contact and quote enquiries become a client and a project',
        { enquiry_type: enquiry.enquiry_type },
      );
    }
    if (!enquiry.email && !enquiry.phone) {
      throw new AppError(
        409,
        'ENQUIRY_NO_CONTACT',
        'The enquiry has no email address or phone number',
      );
    }

    const title =
      (body.title ?? (enquiry.subject ? plainText(enquiry.subject).trim() : '') ?? '') ||
      `Enquiry from ${plainText(enquiry.name).trim()}`;

    let result: {
      client: {
        id: string;
        full_name: string;
        email: string | null;
        phone: string | null;
        language: string;
        status: string;
      };
      created: boolean;
      invite: { token: string; expiresAt: Date } | null;
      project: { id: string; reference: string; title: string; status: string };
    };
    try {
      result = await repo.transaction(async (tx) => {
        const locked = await repo.lockEnquiry(tx, enquiryId);
        if (locked?.status === 'converted') {
          throw new AppError(
            409,
            'ENQUIRY_ALREADY_CONVERTED',
            'This enquiry was already converted',
            {
              project_id: enquiry.converted_project_id,
            },
          );
        }
        const matches = await repo.usersByContact(enquiry.email, enquiry.phone, tx);
        if (matches.length > 1) {
          throw new AppError(
            409,
            'CONTACT_MATCHES_TWO_USERS',
            'The email and the phone belong to different accounts; link the enquiry by hand',
            { user_ids: matches.map((m) => m.id) },
          );
        }
        let client = matches[0] ?? null;
        let created = false;
        let invite: { token: string; expiresAt: Date } | null = null;
        if (client) {
          if (client.user_type !== 'client') {
            throw new AppError(
              409,
              'NOT_A_CLIENT',
              'This email or phone belongs to a staff or linguist account',
              {
                user_id: client.id,
                user_type: client.user_type,
              },
            );
          }
          if (client.status !== 'active' && client.status !== 'invited') {
            throw new AppError(
              409,
              'CLIENT_NOT_ACTIVE',
              'The matching client account is not active',
              {
                user_id: client.id,
                status: client.status,
              },
            );
          }
        } else {
          const { id } = await clientsRepository.createUser(tx, {
            full_name: plainText(enquiry.name).trim().slice(0, 150),
            email: enquiry.email,
            phone: enquiry.phone,
            user_type: 'client',
            status: 'invited',
            language: body.language,
          });
          await clientsRepository.addRole(
            tx,
            id,
            await clientsRepository.clientRoleId(tx),
            user.id,
          );
          invite = await invitationService.createToken(tx, id);
          created = true;
          client = {
            id,
            full_name: plainText(enquiry.name).trim().slice(0, 150),
            email: enquiry.email,
            phone: enquiry.phone,
            user_type: 'client',
            status: 'invited',
            language: body.language,
          };
          await auditService.log({
            action: 'client.create',
            entityType: 'user',
            entityId: id,
            before: null,
            after: { user_type: 'client', status: 'invited', from_enquiry: enquiryId },
            context,
            tx,
          });
        }
        const membership = await repo.activeOrganisationId(tx, client.id);
        const project = await adminProjectsRepository.create(tx, {
          client_user_id: client.id,
          organisation_id: membership?.organisation_id ?? null,
          title: title.slice(0, 200),
          description: enquiry.message ? plainText(enquiry.message).slice(0, 10_000) : null,
          currency: body.currency ?? 'MWK',
          source: 'web',
          status: 'draft',
          // Staff without projects:view_all become its officer, so they keep seeing it.
          assigned_officer_id: projectAccessUserId(user),
        });
        const officerId = projectAccessUserId(user);
        if (officerId) await projectOfficersRepository.add(tx, project.id, officerId, user.id);
        await repo.insertNote(tx, {
          entityType: 'project',
          entityId: project.id,
          authorId: user.id,
          body: `Created from a website ${enquiry.enquiry_type} enquiry (${enquiry.created_at.toISOString().slice(0, 10)}). The enquiry has ${attachmentIds(enquiry).length} attachment(s).`,
        });
        await repo.updateEnquiry(tx, enquiryId, {
          status: 'converted',
          converted_project_id: project.id,
          assigned_to: enquiry.assigned_to ?? user.id,
        });
        await auditService.log({
          action: 'project.create',
          entityType: 'project',
          entityId: project.id,
          before: null,
          after: {
            client_user_id: client.id,
            status: 'draft',
            source: 'web',
            from_enquiry: enquiryId,
            officers: projectAccessUserId(user) ? [user.id] : [],
          },
          context,
          tx,
        });
        await auditService.log({
          action: 'enquiry.convert',
          entityType: 'enquiry',
          entityId: enquiryId,
          before: { status: locked?.status ?? enquiry.status, converted_project_id: null },
          after: {
            status: 'converted',
            converted_project_id: project.id,
            client_user_id: client.id,
            client_created: created,
          },
          context,
          tx,
        });
        return {
          client,
          created,
          invite,
          project: {
            id: project.id,
            reference: project.reference,
            title: project.title,
            status: project.status,
          },
        };
      });
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new AppError(
          409,
          'CONFLICT',
          'An account with this email or phone was just created; try again',
        );
      }
      throw err;
    }
    if (result.invite) {
      await invitationService.send(result.client, result.invite.token, user.id);
    }
    const row = (await repo.findEnquiry(enquiryId, {}))!;
    return {
      enquiry: toEnquiry(row, await enquiryFiles([row])),
      client: {
        id: result.client.id,
        full_name: result.client.full_name,
        email: result.client.email,
        phone: result.client.phone,
        status: result.client.status,
        created: result.created,
      },
      project: result.project,
      invitation: result.invite
        ? invitationService.summary(result.client, result.invite.expiresAt)
        : null,
    };
  },

  /* Conversations */

  async listConversations(
    user: AuthUser,
    scope: Scope,
    query: ListConversationsQuery,
    url: string,
  ) {
    const and: Prisma.conversationsWhereInput[] = [conversationScope(user, scope)];
    if (query.type) and.push({ conversation_type: query.type });
    if (query.project) and.push({ project_id: query.project });
    if (query.assignee) {
      const id =
        query.assignee === 'me' ? user.id : query.assignee === 'none' ? null : query.assignee;
      and.push({
        OR: [
          // A project's officers are in project_officers (Prompt B8).
          {
            conversation_type: 'project',
            projects: id
              ? { project_officers: { some: { user_id: id } } }
              : { project_officers: { none: {} } },
          },
          { conversation_type: 'support', support_tickets: { assigned_to: id } },
        ],
      });
    }
    if (query.needs_reply !== undefined) {
      const ids = await repo.idsNeedingReply();
      and.push(query.needs_reply ? { id: { in: ids } } : { id: { notIn: ids } });
    }
    if (query.unread !== undefined) {
      const ids = await repo.idsUnreadBy(user.id);
      and.push(query.unread ? { id: { in: ids } } : { id: { notIn: ids } });
    }
    if (query.q) {
      and.push({
        OR: [
          { subject: { contains: query.q, mode: 'insensitive' } },
          { projects: { reference: { contains: query.q, mode: 'insensitive' } } },
          { projects: { title: { contains: query.q, mode: 'insensitive' } } },
          { support_tickets: { reference: { contains: query.q, mode: 'insensitive' } } },
        ],
      });
    }
    const { rows, count } = await repo.listConversations({
      where: { AND: and },
      userId: user.id,
      ...pageArgs(query),
    });
    const results = await Promise.all(
      rows.map(async (row) => {
        const me = row.conversation_participants[0] ?? null;
        const [last, unread] = await Promise.all([
          messagingRepository.lastVisibleMessage(row.id),
          me ? messagingRepository.countUnread(row.id, user.id, me.last_read_at) : null,
        ]);
        const preview = last ? toMessageResponse(last) : null;
        return {
          id: row.id,
          conversation_type: row.conversation_type,
          subject: row.subject ?? row.projects?.title ?? row.support_tickets?.subject ?? null,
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
          assignee:
            row.conversation_type === 'support'
              ? (row.support_tickets?.users_support_tickets_assigned_toTousers ?? null)
              : (row.projects?.users_projects_assigned_officer_idTousers ?? null),
          last_message: preview
            ? {
                id: preview.id,
                sender: preview.sender,
                status: preview.status,
                body: preview.body.length > 140 ? `${preview.body.slice(0, 139)}…` : preview.body,
                created_at: preview.created_at,
              }
            : null,
          needs_reply: preview !== null && preview.sender?.user_type !== 'staff',
          is_participant: me !== null,
          unread_count: unread,
          last_message_at: row.last_message_at,
          created_at: row.created_at,
        };
      }),
    );
    return buildPage(results, count, query, url);
  },

  /**
   * A staff message (or internal note) in a project or support conversation in scope. On a
   * support conversation it is a ticket reply or note (first response, audit as ticket.*).
   */
  async postToConversation(
    user: AuthUser,
    scope: Scope,
    conversationId: string,
    body: StaffMessageBody,
    context: AuditContext,
  ) {
    const conversation = await repo.findConversation(
      conversationId,
      conversationScope(user, scope),
    );
    if (!conversation) throw new NotFoundError('Conversation not found');
    if (conversation.conversation_type === 'support' && conversation.ticket_id) {
      const ticket = (await repo.findTicket(conversation.ticket_id, {}))!;
      const message = await postOnTicket(user, ticket, conversation, body, body.internal, context);
      return { ...message, internal: body.internal };
    }
    const message = await postMessage(
      user,
      conversation,
      { body: body.body, file_ids: body.file_ids, reply_to_id: body.reply_to_id ?? null },
      {
        internal: body.internal,
        inTransaction: async (tx, messageId) => {
          await auditService.log({
            action: body.internal ? 'conversation.note' : 'conversation.message',
            entityType: 'conversation',
            entityId: conversation.id,
            before: null,
            after: {
              message_id: messageId,
              project_id: conversation.project_id,
              internal: body.internal,
              attachments: body.file_ids.length,
            },
            context,
            tx,
          });
        },
      },
    );
    return { ...message, internal: body.internal };
  },
};
