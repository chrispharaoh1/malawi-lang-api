import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate.js';
import { noStore } from '../../middleware/cache-control.js';
import { requireIdempotencyKey } from '../../middleware/idempotency-key.js';
import { requireClient } from '../../middleware/require-client.js';
import { validate } from '../../middleware/validate.js';
import { invoiceIdParams } from '../invoices/invoices.schema.js';
import { paymentsController as c } from './payments.controller.js';
import {
  listPaymentsQuery,
  paymentIdParams,
  paymentProofBody,
  startPaymentBody,
} from './payments.schema.js';

/**
 * API_Endpoints.md, Client Portal > Invoices, payments and wallet (Phase 1). Clients only
 * (requireClient). Mounted at the API root: paths start with /invoices and /payments.
 * TODO(phase-2): POST /payments/{id}/retry, refunds, wallet and bundles.
 * The webhook endpoint (POST /webhooks/payments/{provider}) comes in a later step and calls
 * applyProviderResult from payments.service.ts.
 */
export const paymentsRouter = Router();

const client = [authenticate, requireClient, noStore];
const byId = validate({ params: paymentIdParams });

// Idempotency-Key is checked before the body, so a missing key is always 400 IDEMPOTENCY_KEY_REQUIRED.
paymentsRouter.post(
  '/invoices/:invoiceId/payments',
  ...client,
  requireIdempotencyKey,
  validate({ params: invoiceIdParams, body: startPaymentBody }),
  c.start,
);
paymentsRouter.get('/payments', ...client, validate({ query: listPaymentsQuery }), c.list);
paymentsRouter.get('/payments/:paymentId', ...client, byId, c.get);
paymentsRouter.post(
  '/payments/:paymentId/proof',
  ...client,
  validate({ params: paymentIdParams, body: paymentProofBody }),
  c.addProof,
);
paymentsRouter.get('/payments/:paymentId/receipt', ...client, byId, c.receipt);
