import type { Request, RequestHandler } from 'express';
import { requireUser } from '../../common/request.js';
import { sendPdf } from '../../common/send-pdf.js';
import { auditContext } from '../../middleware/audit.js';
import { quotesService } from './quotes.service.js';
import type {
  AcceptQuoteBody,
  DeclineQuoteBody,
  QuoteRequestBody,
  RequestQuoteChangesBody,
} from './quotes.schema.js';

const quoteId = (req: Request) => (req.params as { quoteId: string }).quoteId;
const projectId = (req: Request) => (req.params as { projectId: string }).projectId;

export const quotesController = {
  listForProject: (async (req, res) => {
    res.json(await quotesService.listForProject(requireUser(req), projectId(req)));
  }) satisfies RequestHandler,

  get: (async (req, res) => {
    res.json(await quotesService.get(requireUser(req), quoteId(req)));
  }) satisfies RequestHandler,

  accept: (async (req, res) => {
    res.json(
      await quotesService.accept(
        requireUser(req),
        quoteId(req),
        req.body as AcceptQuoteBody,
        auditContext(req),
      ),
    );
  }) satisfies RequestHandler,

  decline: (async (req, res) => {
    res.json(
      await quotesService.decline(
        requireUser(req),
        quoteId(req),
        req.body as DeclineQuoteBody,
        auditContext(req),
      ),
    );
  }) satisfies RequestHandler,

  requestChanges: (async (req, res) => {
    res.json(
      await quotesService.requestChanges(
        requireUser(req),
        quoteId(req),
        req.body as RequestQuoteChangesBody,
        auditContext(req),
      ),
    );
  }) satisfies RequestHandler,

  requestQuote: (async (req, res) => {
    res
      .status(201)
      .json(
        await quotesService.requestQuote(
          requireUser(req),
          projectId(req),
          req.body as QuoteRequestBody,
        ),
      );
  }) satisfies RequestHandler,

  pdf: (async (req, res) => {
    sendPdf(res, await quotesService.pdf(requireUser(req), quoteId(req), auditContext(req)));
  }) satisfies RequestHandler,
};
