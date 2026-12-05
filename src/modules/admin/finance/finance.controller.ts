import type { Request, RequestHandler } from 'express';
import { requireUser } from '../../../common/request.js';
import type { Scope } from '../../../config/permissions.js';
import { auditContext } from '../../../middleware/audit.js';
import { idempotencyKey } from '../../../middleware/idempotency-key.js';
import type {
  ConfirmPaymentBody,
  CreateInvoiceBody,
  ListInvoicesQuery,
  ListPaymentsQuery,
  ListProofsQuery,
  ReasonBody,
  RecordPaymentBody,
} from './finance.schema.js';
import { financeService as service } from './finance.service.js';

/** Set by requirePermission on every admin route. */
const scope = (req: Request) => req.permissionScope as Scope;
const params = (req: Request) =>
  req.params as { invoiceId: string; paymentId: string; proofId: string };

export const financeController = {
  summary: (async (req, res) => {
    res.json(await service.summary(requireUser(req), scope(req), req.query));
  }) satisfies RequestHandler,

  listInvoices: (async (req, res) => {
    res.json(
      await service.listInvoices(
        requireUser(req),
        scope(req),
        req.query as unknown as ListInvoicesQuery,
        req.originalUrl,
      ),
    );
  }) satisfies RequestHandler,

  createInvoice: (async (req, res) => {
    res
      .status(201)
      .json(
        await service.createInvoice(
          requireUser(req),
          scope(req),
          req.body as CreateInvoiceBody,
          auditContext(req),
        ),
      );
  }) satisfies RequestHandler,

  getInvoice: (async (req, res) => {
    res.json(await service.getInvoice(requireUser(req), scope(req), params(req).invoiceId));
  }) satisfies RequestHandler,

  sendInvoice: (async (req, res) => {
    res.json(
      await service.sendInvoice(
        requireUser(req),
        scope(req),
        params(req).invoiceId,
        auditContext(req),
      ),
    );
  }) satisfies RequestHandler,

  voidInvoice: (async (req, res) => {
    res.json(
      await service.voidInvoice(
        requireUser(req),
        scope(req),
        params(req).invoiceId,
        req.body as ReasonBody,
        auditContext(req),
      ),
    );
  }) satisfies RequestHandler,

  recordPayment: (async (req, res) => {
    const result = await service.recordPayment(
      requireUser(req),
      scope(req),
      params(req).invoiceId,
      req.body as RecordPaymentBody,
      idempotencyKey(req),
      auditContext(req),
    );
    res.status(result.replayed ? 200 : 201).json(result);
  }) satisfies RequestHandler,

  listPayments: (async (req, res) => {
    res.json(
      await service.listPayments(
        requireUser(req),
        scope(req),
        req.query as unknown as ListPaymentsQuery,
        req.originalUrl,
      ),
    );
  }) satisfies RequestHandler,

  getPayment: (async (req, res) => {
    res.json(await service.getPayment(requireUser(req), scope(req), params(req).paymentId));
  }) satisfies RequestHandler,

  confirmPayment: (async (req, res) => {
    res.json(
      await service.confirmPayment(
        requireUser(req),
        scope(req),
        params(req).paymentId,
        req.body as ConfirmPaymentBody,
        auditContext(req),
      ),
    );
  }) satisfies RequestHandler,

  rejectPayment: (async (req, res) => {
    res.json(
      await service.rejectPayment(
        requireUser(req),
        scope(req),
        params(req).paymentId,
        req.body as ReasonBody,
        auditContext(req),
      ),
    );
  }) satisfies RequestHandler,

  listProofs: (async (req, res) => {
    res.json(
      await service.listProofs(
        requireUser(req),
        scope(req),
        req.query as unknown as ListProofsQuery,
        req.originalUrl,
      ),
    );
  }) satisfies RequestHandler,

  acceptProof: (async (req, res) => {
    res.json(
      await service.acceptProof(
        requireUser(req),
        scope(req),
        params(req).proofId,
        auditContext(req),
      ),
    );
  }) satisfies RequestHandler,

  rejectProof: (async (req, res) => {
    res.json(
      await service.rejectProof(
        requireUser(req),
        scope(req),
        params(req).proofId,
        req.body as ReasonBody,
        auditContext(req),
      ),
    );
  }) satisfies RequestHandler,
};
