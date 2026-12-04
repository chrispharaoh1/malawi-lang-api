import type { Prisma } from '@prisma/client';
import { NotFoundError } from '../../common/errors.js';
import { buildPage, orderByArgs, pageArgs } from '../../common/pagination.js';
import type { AuthUser } from '../../common/types.js';
import { notificationsRepository, type NotificationRow } from './notifications.repository.js';
import type { ListNotificationsQuery } from './notifications.schema.js';

function toResponse(row: NotificationRow) {
  return {
    id: row.id,
    event_type: row.event_type,
    title: row.title,
    body: row.body,
    entity: row.entity_type && row.entity_id ? { type: row.entity_type, id: row.entity_id } : null,
    data: row.data,
    is_read: row.is_read,
    read_at: row.read_at,
    created_at: row.created_at,
  };
}

/** The signed-in user's own notifications only; anyone else's are "not found". */
export const notificationsService = {
  async list(user: AuthUser, query: ListNotificationsQuery, url: string) {
    const where: Prisma.notificationsWhereInput = {
      user_id: user.id,
      ...(query.is_read !== undefined && { is_read: query.is_read }),
      ...(query.event_type && { event_type: query.event_type }),
      ...(query.q && {
        OR: [
          { title: { contains: query.q, mode: 'insensitive' } },
          { body: { contains: query.q, mode: 'insensitive' } },
        ],
      }),
    };
    const { rows, total } = await notificationsRepository.listPage({
      where,
      orderBy: orderByArgs(query.sort),
      ...pageArgs(query),
    });
    return buildPage(rows.map(toResponse), total, query, url);
  },

  async unreadCount(user: AuthUser) {
    return { unread: await notificationsRepository.countUnread(user.id) };
  },

  async markRead(user: AuthUser, notificationId: string) {
    const row = await notificationsRepository.findOwn(notificationId, user.id);
    if (!row) throw new NotFoundError('Notification not found');
    await notificationsRepository.markRead(row.id, user.id);
    const updated = await notificationsRepository.findOwn(row.id, user.id);
    return toResponse(updated ?? row);
  },

  async markAllRead(user: AuthUser) {
    return { marked: await notificationsRepository.markAllRead(user.id), unread: 0 };
  },
};
