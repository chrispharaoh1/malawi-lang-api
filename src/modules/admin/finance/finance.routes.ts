import { Router, type Request } from 'express';
import { requireIdempotencyKey } from '../../../middleware/idempotency-key.js';
import { requirePermission } from '../../../middleware/require-permission.js';
import { requireReauth } from '../../../middleware/require-reauth.js';
import { validate } from '../../../middleware/validate.js';
import { financeController as c } from './finance.controller.js';
import {
  acceptProofBody,
  confirmPaymentBody,
  createInvoiceBody,
  emptyBody,
  invoiceIdParams,
  listInvoicesQuery,
  listPaymentsQuery,
  listProofsQuery,
  paymentIdParams,
  proofIdParams,
  reasonBody,
  recordPaymentBody,
  summaryQuery,
} from './finance.schema.js';
import { financeService } from './finance.service.js';

/**
 * API_Endpoints.md "Admin > Finance" (Phase 1). Mounted under /admin, after authenticate and
 * requireStaff. Money-moving actions need finance:confirm_payment (void: finance:refund).
 * Amounts above settings "finance.approval_threshold_minor" need the acting staff member's
 * current_password (requireReauth): a re-confirmation of identity, not a second approver.
 * TODO(phase-2): /invoices/{id}/remind, refunds, payouts, wallets and /finance/export.
 */
export const adminFinanceRouter = Router();

const VIEW = requirePermission('finance:view');
const MOVE_MONEY = requirePermission('finance:confirm_payment');
const p = (req: Request) => req.params as { invoiceId: string; paymentId: string; proofId: string };

adminFinanceRouter.get('/finance/summary', VIEW, validate({ query: summaryQuery }), c.summary);

adminFinanceRouter.get('/invoices', VIEW, validate({ query: listInvoicesQuery }), c.listInvoices);
adminFinanceRouter.post(
  '/invoices',
  MOVE_MONEY,
  validate({ body: createInvoiceBody }),
  c.createInvoice,
);
adminFinanceRouter.get(
  '/invoices/:invoiceId',
  VIEW,
  validate({ params: invoiceIdParams }),
  c.getInvoice,
);
adminFinanceRouter.post(
  '/invoices/:invoiceId/send',
  MOVE_MONEY,
  validate({ params: invoiceIdParams, body: emptyBody }),
  c.sendInvoice,
);
adminFinanceRouter.post(
  '/invoices/:invoiceId/void',
  requirePermission('finance:refund'),
  validate({ params: invoiceIdParams, body: reasonBody }),
  c.voidInvoice,
);
// Idempotency-Key is checked before the body, as for client payments.
adminFinanceRouter.post(
  '/invoices/:invoiceId/record-payment',
  MOVE_MONEY,
  requireIdempotencyKey,
  validate({ params: invoiceIdParams, body: recordPaymentBody }),
  requireReauth({
    when: (req) =>
      financeService.recordNeedsReauth(p(req).invoiceId, (req.body as { amount: string }).amount),
  }),
  c.recordPayment,
);

adminFinanceRouter.get('/payments', VIEW, validate({ query: listPaymentsQuery }), c.listPayments);
adminFinanceRouter.get(
  '/payments/:paymentId',
  VIEW,
  validate({ params: paymentIdParams }),
  c.getPayment,
);
adminFinanceRouter.post(
  '/payments/:paymentId/confirm',
  MOVE_MONEY,
  validate({ params: paymentIdParams, body: confirmPaymentBody }),
  requireReauth({ when: (req) => financeService.paymentNeedsReauth(p(req).paymentId) }),
  c.confirmPayment,
);
adminFinanceRouter.post(
  '/payments/:paymentId/reject',
  MOVE_MONEY,
  validate({ params: paymentIdParams, body: reasonBody }),
  c.rejectPayment,
);

adminFinanceRouter.get('/payment-proofs', VIEW, validate({ query: listProofsQuery }), c.listProofs);
adminFinanceRouter.post(
  '/payment-proofs/:proofId/accept',
  MOVE_MONEY,
  validate({ params: proofIdParams, body: acceptProofBody }),
  requireReauth({ when: (req) => financeService.proofNeedsReauth(p(req).proofId) }),
  c.acceptProof,
);
adminFinanceRouter.post(
  '/payment-proofs/:proofId/reject',
  MOVE_MONEY,
  validate({ params: proofIdParams, body: reasonBody }),
  c.rejectProof,
);
