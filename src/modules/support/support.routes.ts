import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate.js';
import { noStore } from '../../middleware/cache-control.js';
import { messageLimiter } from '../../middleware/rate-limit.js';
import { validate } from '../../middleware/validate.js';
import { supportController as c } from './support.controller.js';
import {
  createTicketBody,
  emptyBody,
  listTicketsQuery,
  replyBody,
  ticketIdParams,
} from './support.schema.js';

/**
 * API_Endpoints.md, Client Portal > Support (Phase 1). Any signed-in user; mounted at
 * /support. TODO(phase-2): POST /support/tickets/:ticketId/rating.
 */
export const supportRouter = Router();

supportRouter.use(authenticate, noStore);

supportRouter.get('/tickets', validate({ query: listTicketsQuery }), c.list);
supportRouter.post('/tickets', validate({ body: createTicketBody }), c.create);
supportRouter.get('/tickets/:ticketId', validate({ params: ticketIdParams }), c.get);
supportRouter.post(
  '/tickets/:ticketId/replies',
  messageLimiter,
  validate({ params: ticketIdParams, body: replyBody }),
  c.reply,
);
supportRouter.post(
  '/tickets/:ticketId/close',
  validate({ params: ticketIdParams, body: emptyBody }),
  c.close,
);
