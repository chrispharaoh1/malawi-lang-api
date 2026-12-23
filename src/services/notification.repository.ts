import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma.js';
import { assignedProjectWhere, VIEW_ALL_PROJECTS } from './admin-scope.js';

export type Channel = 'email' | 'sms' | 'whatsapp' | 'in_app';

/** Queries for the notification service and the delivery processors. */
export const notificationRepository = {
  findUser(userId: string) {
    return prisma.users.findFirst({
      where: { id: userId, deleted_at: null },
      select: {
        id: true,
        full_name: true,
        email: true,
        phone: true,
        language: true,
        status: true,
        user_type: true,
      },
    });
  },

  /** language code -> id for the given codes. */
  async languageIds(codes: readonly string[]): Promise<Map<string, string>> {
    const rows = await prisma.languages.findMany({
      where: { code: { in: [...codes] } },
      select: { id: true, code: true },
    });
    return new Map(rows.map((r) => [r.code, r.id]));
  },

  /** Active templates of an event for some languages, highest version first. */
  /**
   * Every version of an event's templates in these languages, highest version first. Only
   * the highest version of each channel and language counts (inactive ones included, so an
   * older active version never comes back when staff switch the current one off).
   */
  findTemplates(code: string, languageIds: readonly string[]) {
    return prisma.notification_templates.findMany({
      where: { code, language_id: { in: [...languageIds] } },
      select: {
        id: true,
        channel: true,
        language_id: true,
        subject: true,
        body: true,
        version: true,
        is_active: true,
      },
      orderBy: { version: 'desc' },
    });
  },

  /** Channels the user switched off for this event (no row = enabled). */
  async disabledChannels(userId: string, eventType: string): Promise<Set<string>> {
    const rows = await prisma.notification_preferences.findMany({
      where: { user_id: userId, event_type: eventType, enabled: false },
      select: { channel: true },
    });
    return new Set(rows.map((r) => r.channel));
  },

  createNotification(data: {
    userId: string;
    eventType: string;
    title: string;
    body: string | null;
    entityType: string | null;
    entityId: string | null;
    data: Prisma.InputJsonObject;
  }) {
    return prisma.notifications.create({
      data: {
        user_id: data.userId,
        event_type: data.eventType,
        title: data.title,
        body: data.body,
        entity_type: data.entityType,
        entity_id: data.entityId,
        data: data.data,
      },
      select: { id: true },
    });
  },

  createDelivery(data: {
    notificationId: string | null;
    userId: string | null;
    templateId: string;
    channel: Channel;
    toAddress: string;
  }) {
    return prisma.notification_deliveries.create({
      data: {
        notification_id: data.notificationId,
        user_id: data.userId,
        template_id: data.templateId,
        channel: data.channel,
        to_address: data.toAddress,
        status: 'queued',
      },
      select: { id: true },
    });
  },

  findDelivery(deliveryId: string) {
    return prisma.notification_deliveries.findUnique({
      where: { id: deliveryId },
      select: {
        id: true,
        channel: true,
        to_address: true,
        status: true,
        notification_templates: {
          select: { code: true, subject: true, body: true, whatsapp_template_id: true },
        },
      },
    });
  },

  /** queued -> sent (only once). */
  async markDeliverySent(deliveryId: string, messageId: string | null): Promise<boolean> {
    const result = await prisma.notification_deliveries.updateMany({
      where: { id: deliveryId, status: 'queued' },
      data: {
        status: 'sent',
        sent_at: new Date(),
        provider_message_id: messageId?.slice(0, 120) ?? null,
        error: null,
        updated_at: new Date(),
      },
    });
    return result.count === 1;
  },

  /** Records the error; the status becomes failed only on the final attempt. */
  async markDeliveryError(deliveryId: string, error: string, final: boolean): Promise<void> {
    await prisma.notification_deliveries.updateMany({
      where: { id: deliveryId, status: 'queued' },
      data: { error, ...(final && { status: 'failed' }), updated_at: new Date() },
    });
  },

  /** Active staff users holding a permission (any scope), through v_user_permissions. */
  /** Active staff holding an unexpired super_admin role. */
  async activeSuperAdmins(): Promise<string[]> {
    const rows = await prisma.users.findMany({
      where: {
        user_type: 'staff',
        status: 'active',
        deleted_at: null,
        user_roles_user_roles_user_idTousers: {
          some: {
            roles: { slug: 'super_admin' },
            OR: [{ expires_at: null }, { expires_at: { gt: new Date() } }],
          },
        },
      },
      select: { id: true },
    });
    return rows.map((r) => r.id);
  },

  /**
   * Active staff holding `permission` (any scope). With projectId, only those who can open
   * that project (Prompt B8): projects:view_all, one of its officers, or a task in it.
   */
  async staffWithPermission(permission: string, projectId?: string | null): Promise<string[]> {
    const reach = projectId
      ? Prisma.sql`
         AND (EXISTS (SELECT 1 FROM v_user_permissions a
                       WHERE a.user_id = u.id AND a.permission = ${VIEW_ALL_PROJECTS})
              OR EXISTS (SELECT 1 FROM project_officers po
                          WHERE po.user_id = u.id AND po.project_id = ${projectId}::uuid)
              OR EXISTS (SELECT 1 FROM tasks t
                           JOIN service_requests sr ON sr.id = t.service_request_id
                          WHERE t.assignee_id = u.id AND sr.project_id = ${projectId}::uuid))`
      : Prisma.empty;
    const rows = await prisma.$queryRaw<{ id: string }[]>`
      SELECT DISTINCT u.id
        FROM users u
        JOIN v_user_permissions p ON p.user_id = u.id
       WHERE p.permission = ${permission}
         AND u.user_type = 'staff'
         AND u.status = 'active'
         AND u.deleted_at IS NULL${reach}`;
    return rows.map((r) => r.id);
  },

  /**
   * Active staff holding any of the permissions who can open the task (services/admin-scope.ts
   * staffTaskWhere): projects:view_all, or the task's project is assigned to them.
   */
  async taskReviewers(taskId: string, permissions: readonly string[]): Promise<string[]> {
    const rows = await prisma.$queryRaw<{ id: string; sees_all: boolean }[]>`
      SELECT DISTINCT u.id,
             EXISTS (SELECT 1 FROM v_user_permissions a
                      WHERE a.user_id = u.id AND a.permission = ${VIEW_ALL_PROJECTS}) AS sees_all
        FROM users u
        JOIN v_user_permissions p ON p.user_id = u.id
       WHERE p.permission = ANY(${[...permissions]}::text[])
         AND u.user_type = 'staff'
         AND u.status = 'active'
         AND u.deleted_at IS NULL`;
    const out: string[] = [];
    for (const row of rows) {
      if (row.sees_all) {
        out.push(row.id);
        continue;
      }
      const task = await prisma.tasks.findFirst({
        where: {
          id: taskId,
          OR: [
            { assignee_id: row.id },
            { service_requests: { projects: assignedProjectWhere(row.id) } },
          ],
        },
        select: { id: true },
      });
      if (task) out.push(row.id);
    }
    return out;
  },

  /* Details for the messages ------------------------------------------------ */

  findProject(projectId: string) {
    return prisma.projects.findUnique({
      where: { id: projectId },
      select: {
        id: true,
        reference: true,
        title: true,
        client_user_id: true,
        users_projects_client_user_idTousers: { select: { full_name: true } },
      },
    });
  },

  findQuote(quoteId: string) {
    return prisma.quotes.findUnique({
      where: { id: quoteId },
      select: {
        id: true,
        reference: true,
        total: true,
        currency: true,
        prepared_by: true,
        projects: {
          select: { id: true, reference: true, title: true, assigned_officer_id: true },
        },
      },
    });
  },

  /** A quote with its project and client, for the quote_sent message. */
  findSentQuote(quoteId: string) {
    return prisma.quotes.findUnique({
      where: { id: quoteId },
      select: {
        id: true,
        reference: true,
        total: true,
        currency: true,
        valid_until: true,
        projects: { select: { reference: true, title: true, client_user_id: true } },
      },
    });
  },

  /** A request with its service, project and client, for the request_assigned message. */
  findAssignedRequest(requestId: string) {
    return prisma.service_requests.findUnique({
      where: { id: requestId },
      select: {
        id: true,
        reference: true,
        services: { select: { name: true } },
        projects: {
          select: {
            reference: true,
            title: true,
            users_projects_client_user_idTousers: { select: { full_name: true } },
          },
        },
      },
    });
  },

  /** A user's display name. */
  /** A task with its request and service, for task messages. */
  findTaskForMessage(taskId: string) {
    return prisma.tasks.findUnique({
      where: { id: taskId },
      select: {
        id: true,
        reference: true,
        task_type: true,
        due_at: true,
        service_requests: { select: { reference: true, services: { select: { name: true } } } },
      },
    });
  },

  /** A request with its project and client (work started message). */
  findRequestForClient(requestId: string) {
    return prisma.service_requests.findUnique({
      where: { id: requestId },
      select: {
        id: true,
        reference: true,
        services: { select: { name: true } },
        projects: {
          select: { id: true, reference: true, title: true, client_user_id: true },
        },
      },
    });
  },

  /** users.user_type, to choose between the staff and linguist links. */
  async userType(userId: string): Promise<string | null> {
    const user = await prisma.users.findUnique({
      where: { id: userId },
      select: { user_type: true },
    });
    return user?.user_type ?? null;
  },

  async userName(userId: string): Promise<string | null> {
    const user = await prisma.users.findUnique({
      where: { id: userId },
      select: { full_name: true },
    });
    return user?.full_name ?? null;
  },

  /** A deliverable with its request, project and client, for messages. */
  findDeliverable(deliverableId: string) {
    return prisma.deliverables.findUnique({
      where: { id: deliverableId },
      select: {
        id: true,
        version: true,
        service_requests: {
          select: {
            id: true,
            reference: true,
            projects: {
              select: {
                id: true,
                reference: true,
                title: true,
                client_user_id: true,
                users_projects_client_user_idTousers: { select: { full_name: true } },
              },
            },
          },
        },
      },
    });
  },

  findRevision(revisionId: string) {
    return prisma.revision_requests.findUnique({
      where: { id: revisionId },
      select: {
        id: true,
        reason_type: true,
        summary: true,
        deliverable_id: true,
        users_revision_requests_requested_byTousers: { select: { id: true, full_name: true } },
      },
    });
  },

  /** A message with its conversation and the participants to tell (not the body). */
  findMessage(messageId: string) {
    return prisma.messages.findUnique({
      where: { id: messageId },
      select: {
        id: true,
        sender_id: true,
        message_type: true,
        users: { select: { full_name: true } },
        conversations: {
          select: {
            id: true,
            conversation_type: true,
            subject: true,
            projects: { select: { id: true, reference: true, title: true } },
            support_tickets: { select: { reference: true, subject: true } },
            conversation_participants: { select: { user_id: true, is_muted: true } },
          },
        },
      },
    });
  },

  /**
   * True if the user was emailed about this event and entity since `since` (used to send at
   * most one new-message email per conversation every 15 minutes).
   */
  async emailedSince(
    userId: string,
    eventType: string,
    entityId: string,
    since: Date,
  ): Promise<boolean> {
    const row = await prisma.notification_deliveries.findFirst({
      where: {
        user_id: userId,
        channel: 'email',
        created_at: { gte: since },
        notifications: { event_type: eventType, entity_id: entityId },
      },
      select: { id: true },
    });
    return row !== null;
  },

  findTicket(ticketId: string) {
    return prisma.support_tickets.findUnique({
      where: { id: ticketId },
      select: {
        id: true,
        reference: true,
        subject: true,
        category: true,
        users_support_tickets_user_idTousers: { select: { full_name: true } },
      },
    });
  },

  findInvoice(invoiceId: string) {
    return prisma.invoices.findUnique({
      where: { id: invoiceId },
      select: {
        id: true,
        reference: true,
        client_user_id: true,
        currency: true,
        total: true,
        amount_paid: true,
        due_at: true,
        projects: { select: { reference: true, title: true } },
      },
    });
  },

  findPayment(paymentId: string) {
    return prisma.payments.findUnique({
      where: { id: paymentId },
      select: {
        id: true,
        reference: true,
        amount: true,
        currency: true,
        method: true,
        failure_reason: true,
        client_user_id: true,
        users_payments_client_user_idTousers: { select: { full_name: true } },
        invoices: { select: { id: true, reference: true, project_id: true } },
      },
    });
  },
};
