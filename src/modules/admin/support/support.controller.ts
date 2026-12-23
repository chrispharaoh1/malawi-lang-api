import type { Request, RequestHandler } from 'express';
import { requireUser } from '../../../common/request.js';
import type { Scope } from '../../../config/permissions.js';
import { auditContext } from '../../../middleware/audit.js';
import type {
  AssignTicketBody,
  ConvertEnquiryBody,
  ListConversationsQuery,
  ListEnquiriesQuery,
  ListTicketsQuery,
  PatchEnquiryBody,
  PatchTicketBody,
  ResolveTicketBody,
  StaffMessageBody,
  TicketMessageBody,
} from './support.schema.js';
import { adminSupportService as service } from './support.service.js';

const scope = (req: Request) => req.permissionScope as Scope;
const ticketId = (req: Request) => (req.params as { ticketId: string }).ticketId;
const enquiryId = (req: Request) => (req.params as { enquiryId: string }).enquiryId;
const query = <T>(req: Request) => req.query as unknown as T;

export const adminSupportController = {
  listTickets: (async (req, res) => {
    res.json(
      await service.listTickets(
        requireUser(req),
        scope(req),
        query<ListTicketsQuery>(req),
        req.originalUrl,
      ),
    );
  }) satisfies RequestHandler,
  getTicket: (async (req, res) => {
    res.json(await service.getTicket(requireUser(req), scope(req), ticketId(req)));
  }) satisfies RequestHandler,
  updateTicket: (async (req, res) => {
    res.json(
      await service.updateTicket(
        requireUser(req),
        scope(req),
        ticketId(req),
        req.body as PatchTicketBody,
        auditContext(req),
      ),
    );
  }) satisfies RequestHandler,
  reply: (async (req, res) => {
    res
      .status(201)
      .json(
        await service.replyToTicket(
          requireUser(req),
          scope(req),
          ticketId(req),
          req.body as TicketMessageBody,
          auditContext(req),
        ),
      );
  }) satisfies RequestHandler,
  note: (async (req, res) => {
    res
      .status(201)
      .json(
        await service.noteOnTicket(
          requireUser(req),
          scope(req),
          ticketId(req),
          req.body as TicketMessageBody,
          auditContext(req),
        ),
      );
  }) satisfies RequestHandler,
  assign: (async (req, res) => {
    res.json(
      await service.assignTicket(
        requireUser(req),
        scope(req),
        ticketId(req),
        req.body as AssignTicketBody,
        auditContext(req),
      ),
    );
  }) satisfies RequestHandler,
  resolve: (async (req, res) => {
    res.json(
      await service.resolveTicket(
        requireUser(req),
        scope(req),
        ticketId(req),
        req.body as ResolveTicketBody,
        auditContext(req),
      ),
    );
  }) satisfies RequestHandler,

  listEnquiries: (async (req, res) => {
    res.json(
      await service.listEnquiries(
        requireUser(req),
        scope(req),
        query<ListEnquiriesQuery>(req),
        req.originalUrl,
      ),
    );
  }) satisfies RequestHandler,
  getEnquiry: (async (req, res) => {
    res.json(await service.getEnquiry(requireUser(req), scope(req), enquiryId(req)));
  }) satisfies RequestHandler,
  updateEnquiry: (async (req, res) => {
    res.json(
      await service.updateEnquiry(
        requireUser(req),
        scope(req),
        enquiryId(req),
        req.body as PatchEnquiryBody,
        auditContext(req),
      ),
    );
  }) satisfies RequestHandler,
  convertEnquiry: (async (req, res) => {
    res
      .status(201)
      .json(
        await service.convertEnquiry(
          requireUser(req),
          scope(req),
          enquiryId(req),
          req.body as ConvertEnquiryBody,
          auditContext(req),
        ),
      );
  }) satisfies RequestHandler,

  listConversations: (async (req, res) => {
    res.json(
      await service.listConversations(
        requireUser(req),
        scope(req),
        query<ListConversationsQuery>(req),
        req.originalUrl,
      ),
    );
  }) satisfies RequestHandler,
  postMessage: (async (req, res) => {
    res
      .status(201)
      .json(
        await service.postToConversation(
          requireUser(req),
          scope(req),
          (req.params as { conversationId: string }).conversationId,
          req.body as StaffMessageBody,
          auditContext(req),
        ),
      );
  }) satisfies RequestHandler,
};
