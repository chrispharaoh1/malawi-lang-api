import type { Request, RequestHandler } from 'express';
import { requireUser } from '../../common/request.js';
import { supportService as service } from './support.service.js';
import type { CreateTicketBody, ListTicketsQuery, ReplyBody } from './support.schema.js';

const ticketId = (req: Request) => (req.params as { ticketId: string }).ticketId;

export const supportController = {
  list: (async (req, res) => {
    res.json(
      await service.list(
        requireUser(req),
        req.query as unknown as ListTicketsQuery,
        req.originalUrl,
      ),
    );
  }) satisfies RequestHandler,

  create: (async (req, res) => {
    res.status(201).json(await service.create(requireUser(req), req.body as CreateTicketBody));
  }) satisfies RequestHandler,

  get: (async (req, res) => {
    res.json(await service.get(requireUser(req), ticketId(req)));
  }) satisfies RequestHandler,

  reply: (async (req, res) => {
    res
      .status(201)
      .json(await service.reply(requireUser(req), ticketId(req), req.body as ReplyBody));
  }) satisfies RequestHandler,

  close: (async (req, res) => {
    res.json(await service.close(requireUser(req), ticketId(req)));
  }) satisfies RequestHandler,
};
