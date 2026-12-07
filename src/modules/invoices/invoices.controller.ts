import type { Request, RequestHandler } from 'express';
import { requireUser } from '../../common/request.js';
import { sendPdf } from '../../common/send-pdf.js';
import { auditContext } from '../../middleware/audit.js';
import { invoicesService } from './invoices.service.js';
import type { ApplyPromoBody, ListInvoicesQuery } from './invoices.schema.js';

const invoiceId = (req: Request) => (req.params as { invoiceId: string }).invoiceId;

export const invoicesController = {
  list: (async (req, res) => {
    res.json(
      await invoicesService.list(
        requireUser(req),
        req.query as unknown as ListInvoicesQuery,
        req.originalUrl,
      ),
    );
  }) satisfies RequestHandler,

  get: (async (req, res) => {
    res.json(await invoicesService.get(requireUser(req), invoiceId(req)));
  }) satisfies RequestHandler,

  paymentOptions: (async (req, res) => {
    res.json(await invoicesService.paymentOptions(requireUser(req), invoiceId(req), req.language));
  }) satisfies RequestHandler,

  pdf: (async (req, res) => {
    sendPdf(res, await invoicesService.pdf(requireUser(req), invoiceId(req), auditContext(req)));
  }) satisfies RequestHandler,

  applyPromo: (async (req, res) => {
    res.json(
      await invoicesService.applyPromo(
        requireUser(req),
        invoiceId(req),
        req.body as ApplyPromoBody,
        auditContext(req),
      ),
    );
  }) satisfies RequestHandler,

  removePromo: (async (req, res) => {
    res.json(
      await invoicesService.removePromo(requireUser(req), invoiceId(req), auditContext(req)),
    );
  }) satisfies RequestHandler,
};
