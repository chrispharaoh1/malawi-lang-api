import type { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma.js';

export const notificationSelect = {
  id: true,
  event_type: true,
  title: true,
  body: true,
  entity_type: true,
  entity_id: true,
  data: true,
  is_read: true,
  read_at: true,
  created_at: true,
} satisfies Prisma.notificationsSelect;
export type NotificationRow = Prisma.notificationsGetPayload<{ select: typeof notificationSelect }>;

export const notificationsRepository = {
  async listPage(input: {
    where: Prisma.notificationsWhereInput;
    orderBy: Prisma.notificationsOrderByWithRelationInput[];
    skip: number;
    take: number;
  }) {
    const [rows, total] = await prisma.$transaction([
      prisma.notifications.findMany({
        where: input.where,
        select: notificationSelect,
        orderBy: input.orderBy,
        skip: input.skip,
        take: input.take,
      }),
      prisma.notifications.count({ where: input.where }),
    ]);
    return { rows, total };
  },

  countUnread(userId: string) {
    return prisma.notifications.count({ where: { user_id: userId, is_read: false } });
  },

  findOwn(notificationId: string, userId: string) {
    return prisma.notifications.findFirst({
      where: { id: notificationId, user_id: userId },
      select: notificationSelect,
    });
  },

  /** Marks one of the user's notifications read (keeps the first read_at). */
  async markRead(notificationId: string, userId: string): Promise<void> {
    await prisma.notifications.updateMany({
      where: { id: notificationId, user_id: userId, is_read: false },
      data: { is_read: true, read_at: new Date(), updated_at: new Date() },
    });
  },

  async markAllRead(userId: string): Promise<number> {
    const result = await prisma.notifications.updateMany({
      where: { user_id: userId, is_read: false },
      data: { is_read: true, read_at: new Date(), updated_at: new Date() },
    });
    return result.count;
  },
};
