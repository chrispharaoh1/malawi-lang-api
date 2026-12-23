import { Router } from 'express';
import { noStore } from '../../../middleware/cache-control.js';
import { requirePermission } from '../../../middleware/require-permission.js';
import { validate } from '../../../middleware/validate.js';
import { messageLimiter } from '../../../middleware/rate-limit.js';
import { adminSupportController as c } from './support.controller.js';
import {
  assignTicketBody,
  conversationIdParams,
  convertEnquiryBody,
  enquiryIdParams,
  listConversationsQuery,
  listEnquiriesQuery,
  listTicketsQuery,
  patchEnquiryBody,
  patchTicketBody,
  resolveTicketBody,
  staffMessageBody,
  ticketIdParams,
  ticketMessageBody,
} from './support.schema.js';

/**
 * API_Endpoints.md "Admin > Support inbox, enquiries and conversations" (Phase 1). Mounted
 * under /admin, after authenticate and requireStaff.
 * TODO(phase-2): GET /admin/newsletter/subscribers.
 */
export const adminSupportRouter = Router();

const VIEW = requirePermission('support:view');
const REPLY = requirePermission('support:reply');

adminSupportRouter.use(['/support', '/enquiries', '/conversations'], noStore);

adminSupportRouter.get(
  '/support/tickets',
  VIEW,
  validate({ query: listTicketsQuery }),
  c.listTickets,
);
adminSupportRouter.get(
  '/support/tickets/:ticketId',
  VIEW,
  validate({ params: ticketIdParams }),
  c.getTicket,
);
adminSupportRouter.patch(
  '/support/tickets/:ticketId',
  REPLY,
  validate({ params: ticketIdParams, body: patchTicketBody }),
  c.updateTicket,
);
adminSupportRouter.post(
  '/support/tickets/:ticketId/reply',
  REPLY,
  messageLimiter,
  validate({ params: ticketIdParams, body: ticketMessageBody }),
  c.reply,
);
adminSupportRouter.post(
  '/support/tickets/:ticketId/note',
  REPLY,
  validate({ params: ticketIdParams, body: ticketMessageBody }),
  c.note,
);
adminSupportRouter.post(
  '/support/tickets/:ticketId/assign',
  requirePermission('support:assign'),
  validate({ params: ticketIdParams, body: assignTicketBody }),
  c.assign,
);
adminSupportRouter.post(
  '/support/tickets/:ticketId/resolve',
  REPLY,
  validate({ params: ticketIdParams, body: resolveTicketBody }),
  c.resolve,
);

adminSupportRouter.get(
  '/enquiries',
  VIEW,
  validate({ query: listEnquiriesQuery }),
  c.listEnquiries,
);
adminSupportRouter.get(
  '/enquiries/:enquiryId',
  VIEW,
  validate({ params: enquiryIdParams }),
  c.getEnquiry,
);
adminSupportRouter.patch(
  '/enquiries/:enquiryId',
  REPLY,
  validate({ params: enquiryIdParams, body: patchEnquiryBody }),
  c.updateEnquiry,
);
adminSupportRouter.post(
  '/enquiries/:enquiryId/convert',
  requirePermission('requests:create'),
  validate({ params: enquiryIdParams, body: convertEnquiryBody }),
  c.convertEnquiry,
);

adminSupportRouter.get(
  '/conversations',
  VIEW,
  validate({ query: listConversationsQuery }),
  c.listConversations,
);
adminSupportRouter.post(
  '/conversations/:conversationId/messages',
  REPLY,
  messageLimiter,
  validate({ params: conversationIdParams, body: staffMessageBody }),
  c.postMessage,
);
