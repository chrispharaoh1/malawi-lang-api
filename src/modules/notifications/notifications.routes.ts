import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate.js';
import { noStore } from '../../middleware/cache-control.js';
import { validate } from '../../middleware/validate.js';
import { notificationsController as c } from './notifications.controller.js';
import { emptyBody, listNotificationsQuery, notificationIdParams } from './notifications.schema.js';

/**
 * API_Endpoints.md, Messages and notifications (Phase 1). Any signed-in user, own
 * notifications only (another user's notification is 404).
 * TODO(phase-2): GET /events/stream (server-sent events for live notifications) and
 * GET/PUT /me/notification-preferences. notify() already honours notification_preferences.
 */
export const notificationsRouter = Router();

notificationsRouter.use(authenticate, noStore);

notificationsRouter.get('/', validate({ query: listNotificationsQuery }), c.list);
notificationsRouter.get('/unread-count', c.unreadCount);
notificationsRouter.post('/read-all', validate({ body: emptyBody }), c.markAllRead);
notificationsRouter.post(
  '/:notificationId/read',
  validate({ params: notificationIdParams, body: emptyBody }),
  c.markRead,
);
