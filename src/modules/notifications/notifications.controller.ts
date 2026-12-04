import type { Request, RequestHandler } from 'express';
import { requireUser } from '../../common/request.js';
import { notificationsService } from './notifications.service.js';
import type { ListNotificationsQuery } from './notifications.schema.js';

const notificationId = (req: Request) => (req.params as { notificationId: string }).notificationId;

export const notificationsController = {
  list: (async (req, res) => {
    res.json(
      await notificationsService.list(
        requireUser(req),
        req.query as unknown as ListNotificationsQuery,
        req.originalUrl,
      ),
    );
  }) satisfies RequestHandler,

  unreadCount: (async (req, res) => {
    res.json(await notificationsService.unreadCount(requireUser(req)));
  }) satisfies RequestHandler,

  markRead: (async (req, res) => {
    res.json(await notificationsService.markRead(requireUser(req), notificationId(req)));
  }) satisfies RequestHandler,

  markAllRead: (async (req, res) => {
    res.json(await notificationsService.markAllRead(requireUser(req)));
  }) satisfies RequestHandler,
};
