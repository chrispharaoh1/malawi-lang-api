import { Router } from 'express';
import { adminRouter } from '../modules/admin/admin.routes.js';
import { authRouter } from '../modules/auth/auth.routes.js';
import { dashboardRouter } from '../modules/dashboard/dashboard.routes.js';
import { deliverablesRouter } from '../modules/deliverables/deliverables.routes.js';
import { healthRouter } from '../modules/health/health.routes.js';
import { filesRouter } from '../modules/files/files.routes.js';
import { meRouter } from '../modules/me/me.routes.js';
import { messagingRouter } from '../modules/messaging/messaging.routes.js';
import { notificationsRouter } from '../modules/notifications/notifications.routes.js';
import { invoicesRouter } from '../modules/invoices/invoices.routes.js';
import { paymentsRouter } from '../modules/payments/payments.routes.js';
import { projectsRouter } from '../modules/projects/projects.routes.js';
import { publicRouter } from '../modules/public/public.routes.js';
import { quotesRouter } from '../modules/quotes/quotes.routes.js';
import { serviceRequestsRouter } from '../modules/service-requests/service-requests.routes.js';
import { supportRouter } from '../modules/support/support.routes.js';
import { uploadsRouter } from '../modules/uploads/uploads.routes.js';
import { webhooksRouter } from '../modules/webhooks/webhooks.routes.js';
import { workRouter } from '../modules/work/work.routes.js';

/** Every module is mounted here; app.ts mounts this router under /api/v1. */
export const apiRouter = Router();

apiRouter.use(healthRouter);
apiRouter.use('/auth', authRouter);
apiRouter.use('/me', meRouter);
apiRouter.use('/notifications', notificationsRouter);
apiRouter.use('/admin', adminRouter);
apiRouter.use('/public', publicRouter);
apiRouter.use('/uploads', uploadsRouter);
// /projects/:projectId/files and /files/...: each route signs in on its own.
apiRouter.use(filesRouter);
apiRouter.use('/dashboard', dashboardRouter);
apiRouter.use('/projects', projectsRouter);
// /services/:code/options-schema, /service-requests/..., /projects/:projectId/service-requests
apiRouter.use(serviceRequestsRouter);
// /projects/:projectId/quotes, /projects/:projectId/quote-requests, /quotes/...
apiRouter.use(quotesRouter);
apiRouter.use('/invoices', invoicesRouter);
// /invoices/:invoiceId/payments and /payments/...
apiRouter.use(paymentsRouter);
// /service-requests/:requestId/deliverables, /deliverables/... and /revisions/...
apiRouter.use(deliverablesRouter);
// /conversations/... and /projects/:projectId/conversation
apiRouter.use(messagingRouter);
apiRouter.use('/support', supportRouter);
// Linguist workspace: tasks, profile and the transcript editor.
apiRouter.use('/work', workRouter);
// Payment provider callbacks (public, signed). Bodies arrive raw: see app.ts.
apiRouter.use('/webhooks', webhooksRouter);
