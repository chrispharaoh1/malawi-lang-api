import type { Request, RequestHandler } from 'express';
import { requireUser } from '../../common/request.js';
import { sendPdf } from '../../common/send-pdf.js';
import { auditContext } from '../../middleware/audit.js';
import { idempotencyKey } from '../../middleware/idempotency-key.js';
import { paymentsService } from './payments.service.js';
import type { ListPaymentsQuery, PaymentProofBody, StartPaymentBody } from './payments.schema.js';

const paymentId = (req: Request) => (req.params as { paymentId: string }).paymentId;

export const paymentsController = {
  start: (async (req, res) => {
    const { payment, replayed } = await paymentsService.start(
      requireUser(req),
      (req.params as { invoiceId: string }).invoiceId,
      req.body as StartPaymentBody,
      idempotencyKey(req),
      auditContext(req),
      req.language,
    );
    if (replayed) res.setHeader('Idempotent-Replayed', 'true');
    res.status(201).json(payment);
  }) satisfies RequestHandler,

  list: (async (req, res) => {
    res.json(
      await paymentsService.list(
        requireUser(req),
        req.query as unknown as ListPaymentsQuery,
        req.originalUrl,
      ),
    );
  }) satisfies RequestHandler,

  get: (async (req, res) => {
    res.json(await paymentsService.get(requireUser(req), paymentId(req)));
  }) satisfies RequestHandler,

  addProof: (async (req, res) => {
    res
      .status(201)
      .json(
        await paymentsService.addProof(
          requireUser(req),
          paymentId(req),
          req.body as PaymentProofBody,
          auditContext(req),
        ),
      );
  }) satisfies RequestHandler,

  receipt: (async (req, res) => {
    sendPdf(
      res,
      await paymentsService.receipt(requireUser(req), paymentId(req), auditContext(req)),
    );
  }) satisfies RequestHandler,
};
