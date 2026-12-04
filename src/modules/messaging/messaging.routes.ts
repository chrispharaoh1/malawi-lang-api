import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate.js';
import { noStore } from '../../middleware/cache-control.js';
import { messageLimiter } from '../../middleware/rate-limit.js';
import { requireClient } from '../../middleware/require-client.js';
import { requirePermission } from '../../middleware/require-permission.js';
import { validate } from '../../middleware/validate.js';
import { projectIdParams } from '../projects/projects.schema.js';
import { messagingController as c } from './messaging.controller.js';
import {
  conversationIdParams,
  emptyBody,
  listConversationsQuery,
  listMessagesQuery,
  sendMessageBody,
} from './messaging.schema.js';

/**
 * API_Endpoints.md, Client Portal > Messages and notifications (Phase 1). Mounted at the API
 * root. /conversations/... are for any signed-in user (participants, or clients who can see
 * the project or ticket); /projects/:projectId/conversation is for clients.
 * TODO(phase-2): GET /events/stream for live messages.
 */
export const messagingRouter = Router();

const signedIn = [authenticate, noStore];
const conversation = validate({ params: conversationIdParams });

messagingRouter.get(
  '/conversations',
  ...signedIn,
  validate({ query: listConversationsQuery }),
  c.list,
);
messagingRouter.get(
  '/projects/:projectId/conversation',
  ...signedIn,
  requireClient,
  requirePermission('requests:view'),
  validate({ params: projectIdParams }),
  c.projectConversation,
);
messagingRouter.get(
  '/conversations/:conversationId/messages',
  ...signedIn,
  validate({ params: conversationIdParams, query: listMessagesQuery }),
  c.listMessages,
);
messagingRouter.post(
  '/conversations/:conversationId/messages',
  ...signedIn,
  messageLimiter,
  validate({ params: conversationIdParams, body: sendMessageBody }),
  c.send,
);
messagingRouter.post(
  '/conversations/:conversationId/read',
  ...signedIn,
  conversation,
  validate({ body: emptyBody }),
  c.markRead,
);
