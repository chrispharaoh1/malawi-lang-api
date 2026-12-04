import type { Request, RequestHandler } from 'express';
import { requireUser } from '../../common/request.js';
import { messagingService as service } from './messaging.service.js';
import type {
  ListConversationsQuery,
  ListMessagesQuery,
  SendMessageBody,
} from './messaging.schema.js';

const param = (req: Request, name: string) => (req.params as Record<string, string>)[name];

export const messagingController = {
  list: (async (req, res) => {
    res.json(
      await service.list(
        requireUser(req),
        req.query as unknown as ListConversationsQuery,
        req.originalUrl,
      ),
    );
  }) satisfies RequestHandler,

  projectConversation: (async (req, res) => {
    res.json(await service.projectConversation(requireUser(req), param(req, 'projectId')));
  }) satisfies RequestHandler,

  listMessages: (async (req, res) => {
    res.json(
      await service.listMessages(
        requireUser(req),
        param(req, 'conversationId'),
        req.query as unknown as ListMessagesQuery,
      ),
    );
  }) satisfies RequestHandler,

  send: (async (req, res) => {
    res
      .status(201)
      .json(
        await service.send(
          requireUser(req),
          param(req, 'conversationId'),
          req.body as SendMessageBody,
        ),
      );
  }) satisfies RequestHandler,

  markRead: (async (req, res) => {
    res.json(await service.markRead(requireUser(req), param(req, 'conversationId')));
  }) satisfies RequestHandler,
};
