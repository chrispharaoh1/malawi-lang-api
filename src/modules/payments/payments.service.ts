import { createHash } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { formatDate } from '../../common/dates.js';
import { AppError, NotFoundError, ValidationError } from '../../common/errors.js';
import { maskPhone } from '../../common/mask.js';
import { Decimal, formatMoney, ZERO } from '../../common/money.js';
import { buildPage, orderByArgs, pageArgs } from '../../common/pagination.js';
import type { AuthUser } from '../../common/types.js';
import { env } from '../../config/env.js';
import { logger } from '../../lib/logger.js';
import {
  isProviderMethod,
  paymentProvider,
  providerByName,
  type PaymentProvider,
  type ProviderMethod,
} from '../../lib/payments/index.js';
import type { StatusResult } from '../../lib/payments/provider.interface.js';
import {
  auditService,
  sanitizeAuditData,
  type AuditContext,
} from '../../services/audit.service.js';
import {
  assertCanManageBilling,
  billingInvoiceWhere,
} from '../../services/billing-access.service.js';
import { notificationService } from '../../services/notification.service.js';
import { methodForPayment, methodName } from '../../services/payment-methods.service.js';
import type { Language } from '../../middleware/language.js';
import type { Currency } from '../../common/money.js';
import { pdfDate, renderPdf } from '../../services/pdf.service.js';
import { settingsService } from '../../services/settings.service.js';
import { changeProjectAndRequests, recordStatusHistory } from '../../services/status-machine.js';
import { balanceOf } from '../invoices/invoices.mapper.js';
import { invoicesRepository } from '../invoices/invoices.repository.js';
import { releaseOrBlockOpenPayments } from './open-payments.js';
import {
  OPEN_PAYMENT_STATUSES,
  paymentsRepository,
  type PaymentRow,
} from './payments.repository.js';
import {
  MOBILE_MONEY_METHODS,
  type ListPaymentsQuery,
  type PaymentProofBody,
  type StartPaymentBody,
} from './payments.schema.js';

/** Invoices that can still be paid. */
const PAYABLE_INVOICE = new Set(['issued', 'partially_paid', 'overdue']);

/**
 * How long a started payment may stay open before the payment-poll job marks it expired
 * (minutes). Mobile money prompts time out on the phone within minutes; PayPal approval links
 * last about 3 hours; a bank transfer waits a week for its proof (a proof under review never
 * expires).
 */
export const PAYMENT_EXPIRY_MINUTES: Record<string, number> = {
  airtel_money: 30,
  tnm_mpamba: 30,
  card: 60,
  paypal: 180,
  bank_transfer: 7 * 24 * 60,
};
const DEFAULT_EXPIRY_MINUTES = 60;

/** Methods where the payer is sent to the provider's page and comes back. */
const REDIRECT_METHODS = new Set(['card', 'paypal']);

/**
 * Where the provider sends the payer back. Built here from APP_URL (never from the request),
 * with the /ny prefix for Chichewa:
 *   return: APP_URL[/ny]/invoices/{invoiceId}/pay/return?payment={paymentId}
 *   cancel: APP_URL[/ny]/invoices/{invoiceId}/pay?payment={paymentId}
 */
export function redirectUrls(invoiceId: string, paymentId: string, language: Language) {
  const base = `${env.APP_URL.replace(/\/+$/, '')}${language === 'ny' ? '/ny' : ''}`;
  const payment = encodeURIComponent(paymentId);
  return {
    returnUrl: `${base}/invoices/${invoiceId}/pay/return?payment=${payment}`,
    cancelUrl: `${base}/invoices/${invoiceId}/pay?payment=${payment}`,
  };
}

/** Context for changes the platform makes by itself (provider results). */
const SYSTEM_CONTEXT: AuditContext = { actorId: null, ipAddress: null, userAgent: null };

/* ------------------------------------------------------------------------- */
/* Status checks while the website polls (at most one per payment per 3 s)   */
/* ------------------------------------------------------------------------- */

export const STATUS_CHECK_INTERVAL_MS = 3_000;
const lastStatusCheck = new Map<string, number>();

function statusCheckDue(paymentId: string, now = Date.now()): boolean {
  const last = lastStatusCheck.get(paymentId);
  if (last !== undefined && now - last < STATUS_CHECK_INTERVAL_MS) return false;
  lastStatusCheck.set(paymentId, now);
  // Keep the map small: forget entries older than a minute.
  if (lastStatusCheck.size > 1000) {
    for (const [id, at] of lastStatusCheck) if (now - at > 60_000) lastStatusCheck.delete(id);
  }
  return true;
}

/** Tests only. */
export function resetStatusChecksForTests(): void {
  lastStatusCheck.clear();
}

/* ------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* ------------------------------------------------------------------------- */

/** payments.idempotency_key = SHA-256 of "{userId}:{key}" (keys are per user). */
export function hashIdempotencyKey(userId: string, key: string): string {
  return createHash('sha256').update(`${userId}:${key}`).digest('hex');
}

/**
 * What a provider said, safe to store: secret-looking keys redacted and phone numbers masked.
 */
function safeProviderResponse(response: Record<string, unknown>): Prisma.InputJsonObject {
  const masked: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(response)) {
    masked[key] = /phone|msisdn/i.test(key) && typeof value === 'string' ? maskPhone(value) : value;
  }
  const clean = sanitizeAuditData(masked);
  return clean && typeof clean === 'object' && !Array.isArray(clean)
    ? (clean as Prisma.InputJsonObject)
    : {};
}

function storedResponse(row: { provider_response: unknown }): Record<string, unknown> {
  const value = row.provider_response;
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

const invalidFile = (message: string) =>
  new ValidationError('The request is not valid', {
    issues: [{ path: 'file_id', code: 'invalid_value', message }],
  });

function instructionsFor(row: PaymentRow): string | null {
  if (row.status === 'confirmed') return 'Payment received. Thank you.';
  if (CLOSED_UNPAID.has(row.status)) return null;
  switch (row.method) {
    case 'paypal':
      return 'Continue to PayPal to approve the payment. This page updates when it is confirmed.';
    case 'airtel_money':
    case 'tnm_mpamba':
      return `Approve the payment of ${formatMoney(row.amount)} ${row.currency} on your phone. This page updates when it is confirmed.`;
    case 'card':
      return 'Open the checkout page to pay by card.';
    case 'bank_transfer':
      return `Transfer ${formatMoney(row.amount)} ${row.currency} to the account below and write ${row.reference} as the payment reference, then upload the proof of payment.`;
    default:
      return null;
  }
}

/** Payments that ended without money: the client may start a new one. */
const CLOSED_UNPAID = new Set(['failed', 'rejected', 'cancelled', 'expired']);

/** Seconds between status polls the API answers with a fresh provider check. */
const POLL_AFTER_SECONDS = 3;

/**
 * What the client should do next, so the payment screen needs no method-specific logic:
 *  - redirect: open `url` (card checkout, PayPal approval), then poll;
 *  - approve_on_phone: the payer approves on their phone (mobile money); poll;
 *  - upload_proof: bank transfer made, send the proof to `url` (POST /payments/{id}/proof);
 *  - wait: nothing to do but poll (provider still starting, or proof under review);
 *  - retry: the payment failed, was rejected, cancelled or expired; start a new one with a
 *    new Idempotency-Key;
 *  - none: paid.
 */
function nextAction(row: PaymentRow, checkoutUrl: string | null) {
  const poll = `/api/v1/payments/${row.id}`;
  const action = (
    type: 'redirect' | 'approve_on_phone' | 'upload_proof' | 'wait' | 'retry' | 'none',
    url: string | null = null,
    polling = true,
  ) => ({
    type,
    url,
    poll_url: polling ? poll : null,
    poll_after_seconds: polling ? POLL_AFTER_SECONDS : null,
  });
  if (row.status === 'confirmed' || row.status === 'refunded') return action('none', null, false);
  if (CLOSED_UNPAID.has(row.status)) {
    return action('retry', `/api/v1/invoices/${row.invoices.id}/payments`, false);
  }
  if (row.method === 'bank_transfer') {
    return row.payment_proofs.some((p) => p.status === 'pending')
      ? action('wait')
      : action('upload_proof', `/api/v1/payments/${row.id}/proof`);
  }
  if (REDIRECT_METHODS.has(row.method)) {
    return checkoutUrl ? action('redirect', checkoutUrl) : action('wait');
  }
  if (MOBILE_MONEY_METHODS.includes(row.method)) return action('approve_on_phone');
  return action('wait');
}

async function toPaymentResponse(row: PaymentRow) {
  const response = storedResponse(row);
  const checkoutUrl = typeof response.checkout_url === 'string' ? response.checkout_url : null;
  return {
    id: row.id,
    reference: row.reference,
    invoice: {
      id: row.invoices.id,
      reference: row.invoices.reference,
      status: row.invoices.status,
      total: formatMoney(row.invoices.total),
      amount_paid: formatMoney(row.invoices.amount_paid),
      balance: formatMoney(balanceOf(row.invoices)),
    },
    project: {
      id: row.invoices.projects.id,
      reference: row.invoices.projects.reference,
      title: row.invoices.projects.title,
    },
    method: row.method,
    provider: row.provider,
    provider_reference: row.provider_reference,
    // As charged by the provider.
    amount: formatMoney(row.amount),
    currency: row.currency,
    // The invoice amount this payment covers, in the invoice's currency. Amounts are never
    // converted today, so these equal amount and currency and exchange_rate is null.
    invoice_amount: formatMoney(row.amount),
    invoice_currency: row.invoices.currency,
    exchange_rate: null as string | null,
    status: row.status,
    expires_at: row.expires_at,
    payer_phone: maskPhone(row.payer_phone),
    checkout_url: row.status === 'pending' ? checkoutUrl : null,
    instructions: instructionsFor(row),
    next_action: nextAction(row, row.status === 'pending' ? checkoutUrl : null),
    bank_transfer:
      row.method === 'bank_transfer'
        ? { payment_reference: row.reference, bank_details: await settingsService.bankDetails() }
        : null,
    proofs: row.payment_proofs.map((p) => ({
      id: p.id,
      file_id: p.file_id,
      status: p.status,
      reject_reason: p.reject_reason,
      created_at: p.created_at,
    })),
    initiated_at: row.initiated_at,
    confirmed_at: row.confirmed_at,
    failure_reason: row.failure_reason,
    created_at: row.created_at,
  };
}

async function loadPayment(user: AuthUser, paymentId: string): Promise<PaymentRow> {
  const row = await paymentsRepository.findVisible(paymentId, billingInvoiceWhere(user));
  if (!row) throw new NotFoundError('Payment not found');
  return row;
}

async function reload(paymentId: string): Promise<PaymentRow> {
  const row = await paymentsRepository.findById(paymentId);
  if (!row) throw new NotFoundError('Payment not found');
  return row;
}

/** Same invoice, method, amount (when sent) and payer phone as the stored payment. */
function sameRequest(existing: PaymentRow, invoiceId: string, body: StartPaymentBody): boolean {
  if (existing.invoice_id !== invoiceId || existing.method !== body.method) return false;
  if (body.amount !== undefined && !new Decimal(body.amount).equals(existing.amount)) return false;
  if (MOBILE_MONEY_METHODS.includes(body.method) && existing.payer_phone !== body.payer_phone) {
    return false;
  }
  return true;
}

function replay(existing: PaymentRow, invoiceId: string, body: StartPaymentBody) {
  if (!sameRequest(existing, invoiceId, body)) {
    throw new AppError(
      422,
      'IDEMPOTENCY_KEY_REUSED',
      'This Idempotency-Key was already used for a different payment; use a new key',
    );
  }
  return existing;
}

const isUniqueViolation = (err: unknown) =>
  err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';

/** Asks the provider to start the payment, then stores pending (with reference) or failed. */
async function initiateWithProvider(
  provider: PaymentProvider,
  payment: { id: string; reference: string },
  input: {
    method: ProviderMethod;
    amount: Decimal;
    currency: string;
    payerPhone: string | null;
    description: string;
    returnUrl: string | null;
    cancelUrl: string | null;
  },
): Promise<void> {
  let result;
  try {
    result = await provider.initiate({
      paymentId: payment.id,
      reference: payment.reference,
      ...input,
    });
  } catch (err) {
    // A refusal we raised ourselves (e.g. PayPal not configured) is passed on as it is.
    const known = err instanceof AppError ? err : null;
    logger.error(
      {
        event: 'payment.provider.error',
        payment_id: payment.id,
        provider: provider.name,
        error: (err as Error).message,
      },
      'Payment provider call failed',
    );
    await paymentsRepository.transaction(async (tx) => {
      const changed = await paymentsRepository.updateIfOpen(tx, payment.id, {
        status: 'failed',
        failure_reason: 'Could not reach the payment provider',
      });
      if (changed)
        await recordStatusHistory(
          tx,
          'payment',
          payment.id,
          'initiated',
          'failed',
          null,
          'provider_error',
        );
    });
    throw (
      known ??
      new AppError(502, 'PROVIDER_UNAVAILABLE', 'The payment provider could not be reached; try again')
    );
  }

  const response = safeProviderResponse({
    ...result.response,
    ...(result.checkoutUrl && { checkout_url: result.checkoutUrl }),
  });
  await paymentsRepository.transaction(async (tx) => {
    const to = result.status === 'pending' ? 'pending' : 'failed';
    const changed = await paymentsRepository.updateIfOpen(
      tx,
      payment.id,
      {
        status: to,
        provider: provider.name,
        provider_reference: result.providerReference,
        provider_response: response,
        failure_reason: result.failureReason,
      },
      ['initiated'],
    );
    if (changed) {
      await recordStatusHistory(
        tx,
        'payment',
        payment.id,
        'initiated',
        to,
        null,
        result.failureReason,
      );
    }
  });
}

/* ------------------------------------------------------------------------- */
/* Core: apply what a provider reported                                       */
/* ------------------------------------------------------------------------- */

/**
 * Applies a provider result to a payment. Idempotent and safe to call twice or concurrently:
 * the invoice and payment rows are locked, and only an initiated or pending payment changes.
 *  confirmed: payment confirmed, amount added to the invoice (paid when nothing is left),
 *             project and its requests awaiting_payment -> queued, receipt notification;
 *  failed:    payment failed with the reason;
 *  pending:   nothing changes.
 * A confirmed (or failed) payment never changes again. Webhooks and background polling
 * (later steps) call this same function.
 */
export async function applyProviderResult(
  paymentId: string,
  result: StatusResult,
  by?: StaffConfirmation,
): Promise<{ changed: boolean; status: string }> {
  const first = await paymentsRepository.findById(paymentId);
  if (!first) throw new NotFoundError('Payment not found');
  if (result.status === 'pending') return { changed: false, status: first.status };

  const outcome = await paymentsRepository.transaction((tx) =>
    applyResultInTx(tx, first.invoice_id, paymentId, result, by),
  );
  if (!outcome) return { changed: false, status: (await reload(paymentId)).status };
  notifyOutcome(outcome);
  return { changed: true, status: outcome.status };
}

/**
 * Who confirmed a payment when it was not the provider: finance staff confirming a bank
 * transfer, accepting a proof or recording a cash payment. Their id goes into status history,
 * payments.confirmed_by and the audit row; confirmedAt is when the money was received.
 */
export interface StaffConfirmation {
  userId: string;
  context: AuditContext;
  reason?: string;
  confirmedAt?: Date;
}

type ResultOutcome = { status: string; notify: boolean; payment: PaymentRow };

/**
 * Sends the receipt (confirmed) or failure message after the transaction committed.
 * Cancelled and expired payments send nothing (the payer chose to stop, or never approved).
 */
export function notifyOutcome(outcome: ResultOutcome): void {
  if (outcome.status === 'cancelled' || outcome.status === 'expired') return;
  if (outcome.notify) {
    notificationService.notifyPaymentReceipt({
      paymentId: outcome.payment.id,
      reference: outcome.payment.reference,
      userId: outcome.payment.client_user_id,
    });
  } else {
    notificationService.notifyPaymentFailed({ paymentId: outcome.payment.id });
  }
}

/**
 * The body of applyProviderResult inside the caller's transaction, so staff actions can
 * confirm a payment and change other rows (the proof) atomically. Returns null when the
 * payment was no longer open (nothing changed: a second confirm is a no-op).
 */
export async function applyResultInTx(
  tx: Prisma.TransactionClient,
  invoiceId: string,
  paymentId: string,
  result: StatusResult,
  by?: StaffConfirmation,
): Promise<ResultOutcome | null> {
  const actorId = by?.userId ?? null;
  const context = by?.context ?? SYSTEM_CONTEXT;
  // Same lock order as starting a payment: invoice, then payment.
  await invoicesRepository.lock(tx, invoiceId);
  await paymentsRepository.lock(tx, paymentId);
  const payment = await paymentsRepository.findById(paymentId, tx);
  if (!payment || !(OPEN_PAYMENT_STATUSES as readonly string[]).includes(payment.status)) {
    if (payment && CLOSED_UNPAID.has(payment.status) && result.status === 'confirmed') {
      // TODO: a provider confirmed a payment we had closed (failed, cancelled, expired);
      // staff must check it.
      logger.warn(
        { event: 'payment.late_confirmation', payment_id: paymentId },
        'Provider confirmed a payment that is already failed',
      );
    }
    return null;
  }
  const response = safeProviderResponse({ ...storedResponse(payment), ...result.response });

  if (result.status === 'cancelled' || result.status === 'expired') {
    const to = result.status;
    await paymentsRepository.updateIfOpen(tx, payment.id, {
      status: to,
      failure_reason: result.failureReason ?? to,
      provider_response: response,
    });
    await recordStatusHistory(tx, 'payment', payment.id, payment.status, to, actorId, result.failureReason);
    await auditService.log({
      action: to === 'cancelled' ? 'payment.cancel' : 'payment.expire',
      entityType: 'payment',
      entityId: payment.id,
      before: { status: payment.status },
      after: { status: to, failure_reason: result.failureReason },
      context,
      tx,
    });
    return { status: to, notify: false, payment };
  }

  if (result.status === 'failed') {
    await paymentsRepository.updateIfOpen(tx, payment.id, {
      status: 'failed',
      failure_reason: result.failureReason ?? 'The payment failed',
      provider_response: response,
    });
    await recordStatusHistory(
      tx,
      'payment',
      payment.id,
      payment.status,
      'failed',
      actorId,
      result.failureReason,
    );
    await auditService.log({
      action: 'payment.fail',
      entityType: 'payment',
      entityId: payment.id,
      before: { status: payment.status },
      after: { status: 'failed', failure_reason: result.failureReason },
      context,
      tx,
    });
    return { status: 'failed', notify: false, payment };
  }

  await paymentsRepository.updateIfOpen(tx, payment.id, {
    status: 'confirmed',
    confirmed_at: by?.confirmedAt ?? new Date(),
    ...(by && { confirmed_by: by.userId }),
    failure_reason: null,
    provider_response: response,
  });
  await recordStatusHistory(
    tx,
    'payment',
    payment.id,
    payment.status,
    'confirmed',
    actorId,
    by?.reason,
  );
  const invoice = await paymentsRepository.addToInvoice(tx, payment.invoice_id, payment.amount);
  if (invoice.from !== invoice.to) {
    await recordStatusHistory(
      tx,
      'invoice',
      payment.invoice_id,
      invoice.from,
      invoice.to,
      actorId,
      `Payment ${payment.reference}`,
    );
  }
  const project = payment.invoices.projects;
  if (invoice.paid && project.status === 'awaiting_payment') {
    await changeProjectAndRequests(tx, project.id, 'awaiting_payment', 'queued', {
      actorId,
      actor: by ? 'staff' : 'system',
      reason: `Payment ${payment.reference} received`,
    });
  }
  await auditService.log({
    action: 'payment.confirm',
    entityType: 'payment',
    entityId: payment.id,
    before: { status: payment.status, invoice_status: invoice.from },
    after: {
      status: 'confirmed',
      amount: formatMoney(payment.amount),
      invoice_status: invoice.to,
      invoice_amount_paid: formatMoney(invoice.amountPaid),
      ...(by && { confirmed_by: by.userId }),
    },
    context,
    tx,
  });
  return { status: 'confirmed', notify: true, payment };
}

/* ------------------------------------------------------------------------- */
/* Endpoints                                                                  */
/* ------------------------------------------------------------------------- */

export const paymentsService = {
  /**
   * Starts a payment for the invoice's balance. Returns the payment and whether this was a
   * replay of an earlier request with the same Idempotency-Key.
   */
  async start(
    user: AuthUser,
    invoiceId: string,
    body: StartPaymentBody,
    key: string,
    context: AuditContext,
    language: Language = 'en',
  ) {
    const hashedKey = hashIdempotencyKey(user.id, key);
    const existing = await paymentsRepository.findByIdempotencyKey(hashedKey);
    if (existing) {
      return {
        payment: await toPaymentResponse(replay(existing, invoiceId, body)),
        replayed: true,
      };
    }

    const visible = await invoicesRepository.findVisible(invoiceId, billingInvoiceWhere(user));
    if (!visible) throw new NotFoundError('Invoice not found');
    await assertCanManageBilling(user, visible.projects);
    // Only methods offered for the invoice's currency (422 METHOD_NOT_AVAILABLE otherwise).
    // TODO(phase-2): wallet payments.
    const offered = await methodForPayment(body.method, visible.currency as Currency, language);
    const method = offered.code;
    // Throws 503 PROVIDER_NOT_CONFIGURED in live mode until real adapters exist.
    const provider = isProviderMethod(method) ? paymentProvider(method) : null;
    const payerPhone = MOBILE_MONEY_METHODS.includes(method) ? (body.payer_phone ?? null) : null;

    let created: { id: string; reference: string; amount: Decimal; currency: string } | null;
    try {
      created = await paymentsRepository.transaction(async (tx) => {
        await invoicesRepository.lock(tx, visible.id);
        // A request with the same key may have finished while we waited for the lock.
        if (await paymentsRepository.findByIdempotencyKey(hashedKey, tx)) return null;

        const invoice = await invoicesRepository.findById(tx, visible.id);
        const balance = balanceOf(invoice);
        if (!PAYABLE_INVOICE.has(invoice.status) || balance.lessThanOrEqualTo(ZERO)) {
          throw new AppError(
            409,
            'INVOICE_NOT_PAYABLE',
            invoice.status === 'paid' || balance.lessThanOrEqualTo(ZERO)
              ? 'This invoice is already paid'
              : `This invoice is ${invoice.status}`,
            { status: invoice.status, balance: formatMoney(balance) },
          );
        }
        if (body.amount !== undefined && !new Decimal(body.amount).equals(balance)) {
          // Partial payments are not supported in Phase 1.
          throw new AppError(
            422,
            'AMOUNT_MISMATCH',
            `The amount must be the full balance of ${formatMoney(balance)} ${invoice.currency}`,
            { balance: formatMoney(balance), currency: invoice.currency },
          );
        }
        await releaseOrBlockOpenPayments(tx, invoice.id, user.id);

        const status = provider ? 'initiated' : 'pending';
        const payment = await paymentsRepository.create(tx, {
          invoiceId: invoice.id,
          clientUserId: user.id,
          method,
          provider: provider?.name ?? null,
          idempotencyKey: hashedKey,
          amount: balance,
          currency: invoice.currency,
          status,
          payerPhone,
          expiresAt: new Date(
            Date.now() + (PAYMENT_EXPIRY_MINUTES[method] ?? DEFAULT_EXPIRY_MINUTES) * 60_000,
          ),
        });
        await recordStatusHistory(tx, 'payment', payment.id, null, status, user.id);
        await auditService.log({
          action: 'payment.start',
          entityType: 'payment',
          entityId: payment.id,
          after: {
            invoice_id: invoice.id,
            method,
            amount: formatMoney(balance),
            currency: invoice.currency,
            status,
            payer_phone: maskPhone(payerPhone),
          },
          context,
          tx,
        });
        return {
          id: payment.id,
          reference: payment.reference,
          amount: balance,
          currency: invoice.currency,
        };
      });
    } catch (err) {
      // Two requests with the same key for different invoices: the second insert fails.
      if (!isUniqueViolation(err)) throw err;
      created = null;
    }

    if (!created) {
      const winner = await paymentsRepository.findByIdempotencyKey(hashedKey);
      if (!winner) throw new AppError(409, 'CONFLICT', 'Please try again');
      return { payment: await toPaymentResponse(replay(winner, invoiceId, body)), replayed: true };
    }

    if (provider && isProviderMethod(method)) {
      const urls = REDIRECT_METHODS.has(method)
        ? redirectUrls(visible.id, created.id, language)
        : { returnUrl: null, cancelUrl: null };
      await initiateWithProvider(provider, created, {
        method,
        amount: created.amount,
        currency: created.currency,
        payerPhone,
        description: `Invoice ${visible.reference}`,
        ...urls,
      });
    }
    return { payment: await toPaymentResponse(await reload(created.id)), replayed: false };
  },

  async list(user: AuthUser, query: ListPaymentsQuery, url: string) {
    const filters: Prisma.paymentsWhereInput[] = [{ invoices: billingInvoiceWhere(user) }];
    if (query.status) filters.push({ status: query.status });
    if (query.invoice_id) filters.push({ invoice_id: query.invoice_id });
    if (query.q) filters.push({ reference: { contains: query.q, mode: 'insensitive' } });
    const { rows, total } = await paymentsRepository.listPage({
      where: { AND: filters },
      orderBy: orderByArgs(query.sort),
      ...pageArgs(query),
    });
    return buildPage(await Promise.all(rows.map(toPaymentResponse)), total, query, url);
  },

  /**
   * Payment status. While a mobile money or card payment is pending, asks the provider
   * (at most once every 3 seconds per payment) and applies the result, so the site can poll.
   */
  async get(user: AuthUser, paymentId: string) {
    let row = await loadPayment(user, paymentId);
    if (
      row.status === 'pending' &&
      row.provider_reference &&
      isProviderMethod(row.method) &&
      statusCheckDue(row.id)
    ) {
      const provider = providerByName(row.provider);
      if (provider) {
        try {
          const result = await provider.getStatus(row.provider_reference);
          if (result.status !== 'pending') {
            await applyProviderResult(row.id, result);
            row = await reload(row.id);
          }
        } catch (err) {
          logger.warn(
            {
              event: 'payment.status_check.error',
              payment_id: row.id,
              error: (err as Error).message,
            },
            'Payment status check failed; will retry on the next poll',
          );
        }
      }
    }
    return toPaymentResponse(row);
  },

  /** Proof of a bank transfer; staff review it in the admin finance step (later). */
  async addProof(user: AuthUser, paymentId: string, body: PaymentProofBody, context: AuditContext) {
    const row = await loadPayment(user, paymentId);
    await assertCanManageBilling(user, row.invoices.projects);
    if (row.method !== 'bank_transfer' || row.status !== 'pending') {
      throw new AppError(
        409,
        'PROOF_NOT_ALLOWED',
        'Proof can only be added to a pending bank transfer',
        { method: row.method, status: row.status },
      );
    }
    if (row.payment_proofs.some((p) => p.status === 'pending')) {
      throw new AppError(
        409,
        'PROOF_ALREADY_SUBMITTED',
        'A proof for this payment is already being reviewed',
      );
    }
    const file = await paymentsRepository.findProofFile(
      body.file_id,
      user.id,
      row.invoices.project_id,
    );
    if (!file) throw invalidFile('Upload the proof to this project with kind "proof" first');
    if (file.upload_status !== 'complete') throw invalidFile('The file has not finished uploading');
    if (file.scan_status === 'infected') throw invalidFile('The file failed the virus check');

    const proof = await paymentsRepository.transaction(async (tx) => {
      const created = await paymentsRepository.insertProof(tx, {
        paymentId: row.id,
        fileId: file.id,
        userId: user.id,
      });
      await auditService.log({
        action: 'payment.proof.submit',
        entityType: 'payment',
        entityId: row.id,
        after: { proof_id: created.id, file_id: file.id },
        context,
        tx,
      });
      return created;
    });
    // Review (accept/reject) comes with the admin finance step.
    notificationService.notifyPaymentProofSubmitted({ paymentId: row.id });
    return {
      proof: { id: proof.id, status: proof.status, created_at: proof.created_at },
      payment: await toPaymentResponse(await reload(row.id)),
    };
  },

  /** Receipt PDF for a confirmed payment, generated on request (not stored). */
  async receipt(user: AuthUser, paymentId: string, context: AuditContext) {
    const row = await loadPayment(user, paymentId);
    if (row.status !== 'confirmed') {
      throw new AppError(
        409,
        'RECEIPT_NOT_AVAILABLE',
        'A receipt is available once the payment is confirmed',
        {
          status: row.status,
        },
      );
    }
    const businessName = await settingsService.businessName();
    const details: [string, string][] = [
      ['Date paid', pdfDate(row.confirmed_at)],
      ['Invoice', row.invoices.reference],
      ['Project', `${row.invoices.projects.reference} - ${row.invoices.projects.title}`],
      ['Method', methodName(row.method)],
    ];
    if (row.provider_reference) details.push(['Transaction', row.provider_reference]);
    const buffer = await renderPdf({
      businessName,
      title: 'Receipt',
      reference: row.reference,
      details,
      billTo: [],
      currency: row.currency,
      totals: [
        ['Invoice total', formatMoney(row.invoices.total)],
        ['Balance after payment', formatMoney(balanceOf(row.invoices))],
        ['Amount paid', formatMoney(row.amount)],
      ],
      notes: row.confirmed_at
        ? `Received on ${formatDate(row.confirmed_at)}. Thank you for your payment.`
        : null,
    });
    await auditService.log({
      action: 'payment.receipt.download',
      entityType: 'payment',
      entityId: row.id,
      context,
    });
    return { buffer, fileName: `${row.reference}-receipt.pdf` };
  },
};

/**
 * Marks open payments whose expires_at has passed as expired (payment-poll job). A payment
 * with a provider reference is checked with the provider first, so money that did arrive
 * (or a PayPal approval, which is captured) is confirmed instead. Safe to run twice.
 */
export async function expireStalePayments(
  now = new Date(),
  limit = 200,
): Promise<{ expired: number; confirmed: number }> {
  let expired = 0;
  let confirmed = 0;
  for (const payment of await paymentsRepository.findExpired(now, limit)) {
    try {
      const provider = payment.provider_reference ? providerByName(payment.provider) : null;
      if (provider && payment.provider_reference) {
        const result = await provider.getStatus(payment.provider_reference);
        if (result.status === 'confirmed') {
          if ((await applyProviderResult(payment.id, result)).changed) confirmed += 1;
          continue;
        }
      }
      const outcome = await applyProviderResult(payment.id, {
        status: 'expired',
        failureReason: 'Not completed in time',
        response: { expired_at: now.toISOString() },
      });
      if (outcome.changed) expired += 1;
    } catch (err) {
      logger.warn(
        { event: 'payment.expire_error', payment_id: payment.id, error: (err as Error).message },
        'Could not expire a payment; will retry on the next run',
      );
    }
  }
  return { expired, confirmed };
}

/**
 * The payment-poll job: asks the provider about every pending mobile money and card payment
 * and applies the answer. Safe to run twice (applyProviderResult changes a payment once).
 * Errors for one payment are logged and do not stop the others.
 */
export async function pollPendingPayments(
  limit = 200,
): Promise<{ checked: number; changed: number }> {
  let checked = 0;
  let changed = 0;
  for (const payment of await paymentsRepository.findPollable(limit)) {
    const provider = providerByName(payment.provider);
    if (!provider || !payment.provider_reference) continue;
    checked += 1;
    try {
      const result = await provider.getStatus(payment.provider_reference);
      if (result.status !== 'pending' && (await applyProviderResult(payment.id, result)).changed) {
        changed += 1;
      }
    } catch (err) {
      logger.warn(
        { event: 'payment.poll_error', payment_id: payment.id, error: (err as Error).message },
        'Payment status check failed; will retry on the next run',
      );
    }
  }
  return { checked, changed };
}
