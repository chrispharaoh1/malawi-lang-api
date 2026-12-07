import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate.js';
import { noStore } from '../../middleware/cache-control.js';
import { requireClient } from '../../middleware/require-client.js';
import { validate } from '../../middleware/validate.js';
import { invoicesController as c } from './invoices.controller.js';
import { applyPromoBody, invoiceIdParams, listInvoicesQuery } from './invoices.schema.js';

/**
 * API_Endpoints.md, Client Portal > Invoices (Phase 1). Clients only (requireClient): their
 * own invoices and their organisation's. POST /invoices/{id}/payments is in the payments
 * module. TODO(phase-2): wallet and bundles.
 */
export const invoicesRouter = Router();

const client = [authenticate, requireClient, noStore];
const byId = validate({ params: invoiceIdParams });

invoicesRouter.get('/', ...client, validate({ query: listInvoicesQuery }), c.list);
invoicesRouter.get('/:invoiceId', ...client, byId, c.get);
invoicesRouter.get('/:invoiceId/payment-options', ...client, byId, c.paymentOptions);
invoicesRouter.get('/:invoiceId/pdf', ...client, byId, c.pdf);
invoicesRouter.post(
  '/:invoiceId/promo',
  ...client,
  validate({ params: invoiceIdParams, body: applyPromoBody }),
  c.applyPromo,
);
invoicesRouter.delete('/:invoiceId/promo', ...client, byId, c.removePromo);
