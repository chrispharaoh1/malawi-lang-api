import { createHash } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { businessToday, formatDate, todayIso } from '../../../common/dates.js';
import { AppError, NotFoundError } from '../../../common/errors.js';
import { Decimal, formatMoney, roundMoney, sum, ZERO } from '../../../common/money.js';
import { buildPage, orderByArgs, pageArgs } from '../../../common/pagination.js';
import type { AuthUser } from '../../../common/types.js';
import type { Scope } from '../../../config/permissions.js';
import { staffProjectWhere } from '../../../services/admin-scope.js';
import { auditService, type AuditContext } from '../../../services/audit.service.js';
import { notificationService } from '../../../services/notification.service.js';
import { settingsService } from '../../../services/settings.service.js';
import { recordStatusHistory } from '../../../services/status-machine.js';
import { rateBehind, totalsFor } from '../../invoices/invoice-math.js';
import { balanceOf, toInvoiceResponse } from '../../invoices/invoices.mapper.js';
import {
  freezeInvoicePdf,
  issuerSnapshot,
  renderInvoicePdf,
} from '../../invoices/invoices.service.js';
import {
  applyResultInTx,
  hashIdempotencyKey,
  notifyOutcome,
} from '../../payments/payments.service.js';
import { quotesRepository } from '../../quotes/quotes.repository.js';
import { billingSnapshot } from '../../quotes/quotes.service.js';
import {
  financeRepository as repo,
  UNPAID_INVOICE_STATUSES,
  type AdminInvoiceRow,
  type AdminPaymentRow,
  type ProofRow,
} from './finance.repository.js';
import type {
  ConfirmPaymentBody,
  CreateInvoiceBody,
  ListInvoicesQuery,
  ListPaymentsQuery,
  ListProofsQuery,
  ReasonBody,
  RecordPaymentBody,
  SummaryQuery,
} from './finance.schema.js';

/*
 * Admin finance: invoices, payments and bank transfer proofs. Money moves only through
 * applyResultInTx (payments.service.ts), the same code a provider confirmation uses, so a
 * staff confirmation pays the invoice and releases the project exactly like an online payment.
 */

const DAY_MS = 86_400_000;
/** Projects that can receive a manual invoice. */
const INVOICEABLE_PROJECT = new Set([
  'awaiting_payment',
  'queued',
  'in_progress',
  'quality_review',
  'delivered',
  'completed',
  'on_hold',
]);

const invoiceScope = (user: AuthUser, scope: Scope): Prisma.invoicesWhereInput => ({
  projects: staffProjectWhere(user, scope),
});
const paymentScope = (user: AuthUser, scope: Scope): Prisma.paymentsWhereInput => ({
  invoices: invoiceScope(user, scope),
});
const proofScope = (user: AuthUser, scope: Scope): Prisma.payment_proofsWhereInput => ({
  payments: paymentScope(user, scope),
});

const isUniqueViolation = (err: unknown) =>
  err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';

/** Receipt and bank references: spaces trimmed and collapsed, upper case ("ab  12 " -> "AB 12"). */
export function normaliseReference(value: string): string {
  return value.trim().replace(/\s+/g, ' ').toUpperCase();
}

/** "YYYY-MM-DD" in Malawi (UTC+2, no daylight saving) to the instant that day starts. */
const malawiDayStart = (day: string) => new Date(`${day}T00:00:00+02:00`);

function monthStart(today: string): string {
  return `${today.slice(0, 8)}01`;
}

function monthEnd(today: string): string {
  const [y, m] = today.split('-').map(Number) as [number, number];
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return `${today.slice(0, 8)}${String(last).padStart(2, '0')}`;
}

function toAdminInvoice(row: AdminInvoiceRow) {
  return {
    ...toInvoiceResponse(row),
    client: row.users,
    quote: row.quotes,
    pdf_file_id: row.pdf_file_id,
  };
}

function toAdminPayment(row: AdminPaymentRow) {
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
      status: row.invoices.projects.status,
    },
    client: row.users_payments_client_user_idTousers,
    method: row.method,
    provider: row.provider,
    provider_reference: row.provider_reference,
    amount: formatMoney(row.amount),
    currency: row.currency,
    status: row.status,
    /** Stored already cleaned: secret-looking keys redacted, phone numbers masked. */
    provider_response: row.provider_response,
    proofs: row.payment_proofs.map((p) => ({
      id: p.id,
      file_id: p.file_id,
      status: p.status,
      reject_reason: p.reject_reason,
      reviewed_by: p.users_payment_proofs_reviewed_byTousers,
      reviewed_at: p.reviewed_at,
      created_at: p.created_at,
    })),
    initiated_at: row.initiated_at,
    confirmed_at: row.confirmed_at,
    confirmed_by: row.users_payments_confirmed_byTousers,
    failure_reason: row.failure_reason,
    created_at: row.created_at,
  };
}

function toProof(row: ProofRow) {
  const payment = row.payments;
  return {
    id: row.id,
    status: row.status,
    file_id: row.file_id,
    reject_reason: row.reject_reason,
    submitted_by: row.users_payment_proofs_submitted_byTousers,
    reviewed_by: row.users_payment_proofs_reviewed_byTousers,
    reviewed_at: row.reviewed_at,
    created_at: row.created_at,
    payment: {
      id: payment.id,
      reference: payment.reference,
      method: payment.method,
      amount: formatMoney(payment.amount),
      currency: payment.currency,
      status: payment.status,
    },
    invoice: {
      id: payment.invoices.id,
      reference: payment.invoices.reference,
      status: payment.invoices.status,
      balance: formatMoney(balanceOf(payment.invoices)),
    },
    project: payment.invoices.projects,
  };
}

async function loadInvoice(user: AuthUser, scope: Scope, invoiceId: string) {
  const row = await repo.findInvoice(invoiceId, invoiceScope(user, scope));
  if (!row) throw new NotFoundError('Invoice not found');
  return row;
}

async function loadPayment(user: AuthUser, scope: Scope, paymentId: string) {
  const row = await repo.findPayment(paymentId, paymentScope(user, scope));
  if (!row) throw new NotFoundError('Payment not found');
  return row;
}

async function loadProof(user: AuthUser, scope: Scope, proofId: string) {
  const row = await repo.findProof(proofId, proofScope(user, scope));
  if (!row) throw new NotFoundError('Payment proof not found');
  return row;
}

const reloadPayment = async (paymentId: string) =>
  toAdminPayment((await repo.findPayment(paymentId, {}))!);
const reloadInvoice = async (invoiceId: string) =>
  toAdminInvoice((await repo.findInvoice(invoiceId, {}))!);

const isOpen = (status: string) => status === 'initiated' || status === 'pending';

function notOpen(row: { status: string }, action: string): AppError {
  return new AppError(
    409,
    'PAYMENT_NOT_OPEN',
    `This payment is ${row.status}; it cannot be ${action}`,
    {
      status: row.status,
    },
  );
}

/** Whether `amount` is above the re-authentication threshold for its currency. */
async function overThreshold(amount: Decimal, currency: string): Promise<boolean> {
  const threshold = await settingsService.financeApprovalThreshold(currency);
  return threshold !== null && amount.greaterThan(threshold);
}

export const financeService = {
  /* Re-authentication checks (used by requireReauth in the routes) -------- */

  async recordNeedsReauth(invoiceId: string, amount: string): Promise<boolean> {
    const invoice = await repo.findInvoice(invoiceId, {});
    if (!invoice) return false;
    return overThreshold(new Decimal(amount), invoice.currency);
  },

  async paymentNeedsReauth(paymentId: string): Promise<boolean> {
    const payment = await repo.findPayment(paymentId, {});
    return payment ? overThreshold(payment.amount, payment.currency) : false;
  },

  async proofNeedsReauth(proofId: string): Promise<boolean> {
    const proof = await repo.findProof(proofId, {});
    return proof ? overThreshold(proof.payments.amount, proof.payments.currency) : false;
  },

  /* Summary ---------------------------------------------------------------- */

  /**
   * Totals per currency: invoiced and collected in the period (default: this month in Malawi),
   * outstanding and overdue now, and proofs waiting for review.
   */
  async summary(user: AuthUser, scope: Scope, query: SummaryQuery) {
    const today = todayIso();
    const from = query.from ?? monthStart(today);
    const to = query.to ?? monthEnd(today);
    const toExclusive = new Date(malawiDayStart(to).getTime() + DAY_MS);
    const [invoiced, collected, outstanding, overdue, proofs] = await repo.summary({
      from: malawiDayStart(from),
      toExclusive,
      today: businessToday(),
      invoiceScope: invoiceScope(user, scope),
    });
    const currencies = [
      ...new Set(
        [invoiced, collected, outstanding, overdue, proofs].flatMap((g) =>
          g.map((r) => r.currency),
        ),
      ),
    ].sort();
    const find = <T extends { currency: string }>(rows: T[], currency: string) =>
      rows.find((r) => r.currency === currency);
    const due = (r?: { _sum: { total: Decimal | null; amount_paid: Decimal | null } }) =>
      formatMoney((r?._sum.total ?? ZERO).minus(r?._sum.amount_paid ?? ZERO));
    return {
      period: { from, to },
      by_currency: currencies.map((currency) => {
        const inv = find(invoiced, currency);
        const col = find(collected, currency);
        const out = find(outstanding, currency);
        const ovd = find(overdue, currency);
        const prf = find(proofs, currency);
        return {
          currency,
          invoiced: { amount: formatMoney(inv?._sum.total ?? ZERO), count: inv?._count._all ?? 0 },
          collected: {
            amount: formatMoney(col?._sum.amount ?? ZERO),
            count: col?._count._all ?? 0,
          },
          outstanding: { amount: due(out), count: out?._count._all ?? 0 },
          overdue: { amount: due(ovd), count: ovd?._count._all ?? 0 },
          proofs_waiting: {
            amount: formatMoney(prf?._sum.amount ?? ZERO),
            count: prf?._count._all ?? 0,
          },
        };
      }),
      // TODO(phase-2): linguist payouts due. Tasks without pay_rate (tasks.pay.rate_missing)
      // are never paid out: the payout run must refuse or list them until a rate is set.
      payouts_due: null,
    };
  },

  /* Invoices --------------------------------------------------------------- */

  async listInvoices(user: AuthUser, scope: Scope, query: ListInvoicesQuery, url: string) {
    const contains = query.q ? { contains: query.q, mode: 'insensitive' as const } : undefined;
    const where: Prisma.invoicesWhereInput = {
      AND: [
        invoiceScope(user, scope),
        ...(query.status ? [{ status: query.status }] : []),
        ...(query.currency ? [{ currency: query.currency }] : []),
        ...(query.project ? [{ project_id: query.project }] : []),
        ...(query.client ? [{ client_user_id: query.client }] : []),
        ...(contains
          ? [
              {
                OR: [
                  { reference: contains },
                  { projects: { reference: contains } },
                  { projects: { title: contains } },
                  { users: { full_name: contains } },
                  { users: { email: contains } },
                ],
              },
            ]
          : []),
      ],
    };
    const { rows, total } = await repo.listInvoices({
      where,
      orderBy: orderByArgs(query.sort),
      ...pageArgs(query),
    });
    return buildPage(rows.map(toAdminInvoice), total, query, url);
  },

  async getInvoice(user: AuthUser, scope: Scope, invoiceId: string) {
    return toAdminInvoice(await loadInvoice(user, scope, invoiceId));
  },

  /**
   * A draft invoice from the project's accepted quote (not already invoiced, or only by
   * void invoices) or from line items. Line totals, tax (the quote's rate, or the default tax
   * rate effective today) and totals are computed here; the client sees it once it is sent.
   */
  async createInvoice(
    user: AuthUser,
    scope: Scope,
    body: CreateInvoiceBody,
    context: AuditContext,
  ) {
    const project = await repo.findProject(body.project_id, staffProjectWhere(user, scope));
    if (!project) throw new NotFoundError('Project not found');
    if (!INVOICEABLE_PROJECT.has(project.status)) {
      throw new AppError(
        409,
        'PROJECT_NOT_INVOICEABLE',
        `Invoices can be made once a quote was accepted; the project is "${project.status}"`,
        { project_status: project.status },
      );
    }
    const quote = body.quote_id ? await repo.findQuote(body.quote_id) : null;
    if (body.quote_id) {
      if (!quote || quote.project_id !== project.id) throw new NotFoundError('Quote not found');
      if (quote.status !== 'accepted') {
        throw new AppError(409, 'QUOTE_NOT_ACCEPTED', 'Only an accepted quote can be invoiced', {
          quote_status: quote.status,
        });
      }
    }
    const requestIds = new Set(project.service_requests.map((r) => r.id));
    for (const item of body.items ?? []) {
      if (item.service_request_id && !requestIds.has(item.service_request_id)) {
        throw new AppError(
          422,
          'REQUEST_NOT_IN_PROJECT',
          'A line refers to a request of another project',
          {
            service_request_id: item.service_request_id,
          },
        );
      }
    }

    const created = await repo.transaction(async (tx) => {
      const rates = await repo.taxRates(tx);
      let currency: string;
      let items: {
        service_request_id: string | null;
        description: string;
        quantity: Decimal;
        unit_price: Decimal;
        line_total: Decimal;
      }[];
      let subtotal: Decimal;
      let discountTotal = ZERO;
      let ratePercent: Decimal;
      if (quote) {
        const live = await repo.liveInvoiceForQuote(tx, quote.id);
        if (live) {
          throw new AppError(
            409,
            'QUOTE_ALREADY_INVOICED',
            `Quote ${quote.reference} already has invoice ${live.reference}`,
            {
              invoice_id: live.id,
              invoice_status: live.status,
            },
          );
        }
        currency = quote.currency;
        subtotal = quote.subtotal;
        discountTotal = quote.discount_total;
        ratePercent = rateBehind(
          quote.subtotal,
          quote.discount_total,
          quote.tax_total,
          rates.map((r) => r.rate_percent),
        );
        items = quote.quote_items.map((i) => ({
          service_request_id: i.service_request_id,
          description: i.description,
          quantity: i.quantity,
          unit_price: i.unit_price,
          line_total: i.line_total,
        }));
      } else {
        currency = body.currency!;
        items = body.items!.map((i) => ({
          service_request_id: i.service_request_id ?? null,
          description: i.description,
          quantity: new Decimal(i.quantity),
          unit_price: new Decimal(i.unit_price),
          line_total: roundMoney(new Decimal(i.quantity).times(i.unit_price)),
        }));
        subtotal = sum(items.map((i) => i.line_total));
        const today = businessToday();
        const live = rates.find(
          (r) =>
            r.is_default &&
            r.effective_from <= today &&
            (!r.effective_to || r.effective_to >= today),
        );
        ratePercent = live?.rate_percent ?? ZERO;
      }
      const totals = totalsFor(subtotal, discountTotal, ratePercent);
      const party = await quotesRepository.billingParty(
        project.client_user_id,
        project.organisation_id,
        tx,
      );
      const invoice = await repo.createDraftInvoice(tx, {
        project_id: project.id,
        quote_id: quote?.id ?? null,
        organisation_id: project.organisation_id,
        client_user_id: project.client_user_id,
        status: 'draft',
        currency,
        subtotal,
        discount_total: totals.discountTotal,
        tax_total: totals.taxTotal,
        total: totals.total,
        billing_snapshot: billingSnapshot(party, ratePercent.toFixed(2)),
      });
      await repo.createInvoiceItems(tx, invoice.id, items);
      await recordStatusHistory(
        tx,
        'invoice',
        invoice.id,
        null,
        'draft',
        user.id,
        'Manual invoice',
      );
      await auditService.log({
        action: 'invoice.create',
        entityType: 'invoice',
        entityId: invoice.id,
        before: null,
        after: {
          project_id: project.id,
          quote_id: quote?.id ?? null,
          currency,
          subtotal: formatMoney(subtotal),
          tax_rate_percent: ratePercent.toFixed(2),
          tax_total: formatMoney(totals.taxTotal),
          total: formatMoney(totals.total),
          items: items.length,
        },
        context,
        tx,
      });
      return invoice;
    });
    return reloadInvoice(created.id);
  },

  /**
   * Sends the invoice to the client. A draft is issued first (issued_at now, due after the
   * invoices.due_days setting); an unpaid issued invoice is simply sent again. The PDF is
   * generated (pdfkit) to check it renders; the email links to it.
   */
  async sendInvoice(user: AuthUser, scope: Scope, invoiceId: string, context: AuditContext) {
    const row = await loadInvoice(user, scope, invoiceId);
    if (row.status !== 'draft' && !UNPAID_INVOICE_STATUSES.includes(row.status)) {
      throw new AppError(409, 'INVOICE_NOT_SENDABLE', `A ${row.status} invoice cannot be sent`, {
        status: row.status,
      });
    }
    const dueDays = await settingsService.invoiceDueDays();
    const issuer = await issuerSnapshot();
    const pdf = await repo.transaction(async (tx) => {
      const issued = row.status === 'draft';
      if (issued) {
        const now = new Date();
        const dueAt = new Date(businessToday(now).getTime() + dueDays * DAY_MS);
        const snapshot = {
          ...(row.billing_snapshot as Prisma.JsonObject),
          issuer,
        } satisfies Prisma.InputJsonObject;
        if (!(await repo.issue(tx, row.id, now, dueAt, snapshot))) {
          throw new AppError(409, 'CONFLICT', 'The invoice was changed by someone else; reload it');
        }
        await recordStatusHistory(
          tx,
          'invoice',
          row.id,
          'draft',
          'issued',
          user.id,
          'Sent to the client',
        );
      }
      const current = (await repo.findInvoice(row.id, {}, tx))!;
      const buffer = await renderInvoicePdf(current);
      const checksum = createHash('sha256').update(buffer).digest('hex');
      await auditService.log({
        action: 'invoice.send',
        entityType: 'invoice',
        entityId: row.id,
        before: { status: row.status, issued_at: row.issued_at },
        after: {
          status: current.status,
          issued_at: current.issued_at,
          due_at: current.due_at ? formatDate(current.due_at) : null,
          pdf_bytes: buffer.length,
          pdf_sha256: checksum,
          first_send: issued,
        },
        context,
        tx,
      });
      return { bytes: buffer.length, buffer, issued };
    });
    // First send: this render becomes the invoice's stored PDF (later sends keep that copy).
    await freezeInvoicePdf(row.id, pdf.issued ? pdf.buffer : undefined);
    notificationService.notifyInvoiceSent({ invoiceId: row.id });
    return { invoice: await reloadInvoice(row.id), sent: true, pdf_bytes: pdf.bytes };
  },

  /**
   * Voids an invoice that has received no money: draft, issued or overdue, nothing paid and no
   * confirmed payment. Open payments are closed as failed; a proof waiting for review blocks
   * the void (the client may have paid). The project and quote are not moved: issue a
   * replacement invoice (POST /admin/invoices) for the same project.
   */
  async voidInvoice(
    user: AuthUser,
    scope: Scope,
    invoiceId: string,
    body: ReasonBody,
    context: AuditContext,
  ) {
    const row = await loadInvoice(user, scope, invoiceId);
    await repo.transaction(async (tx) => {
      await repo.lockInvoice(tx, row.id);
      const current = (await repo.findInvoice(row.id, {}, tx))!;
      const payments = await repo.invoicePayments(tx, row.id);
      if (
        !['draft', 'issued', 'overdue'].includes(current.status) ||
        current.amount_paid.greaterThan(ZERO) ||
        payments.some((p) => p.status === 'confirmed' || p.status === 'refunded')
      ) {
        throw new AppError(
          409,
          'INVOICE_NOT_VOIDABLE',
          'Only an invoice with no money received can be voided',
          {
            status: current.status,
            amount_paid: formatMoney(current.amount_paid),
          },
        );
      }
      const waiting = payments.filter((p) => p.payment_proofs.some((x) => x.status === 'pending'));
      if (waiting.length) {
        throw new AppError(409, 'PROOF_PENDING', 'Review the bank transfer proof before voiding', {
          payments: waiting.map((p) => p.reference),
        });
      }
      const closed: string[] = [];
      for (const p of payments.filter((x) => isOpen(x.status))) {
        if (await repo.closePayment(tx, p.id, 'failed', 'The invoice was voided')) {
          await recordStatusHistory(
            tx,
            'payment',
            p.id,
            p.status,
            'failed',
            user.id,
            'Invoice voided',
          );
          closed.push(p.reference);
        }
      }
      if (!(await repo.markVoid(tx, row.id, current.status))) {
        throw new AppError(409, 'CONFLICT', 'The invoice was changed by someone else; reload it');
      }
      await recordStatusHistory(
        tx,
        'invoice',
        row.id,
        current.status,
        'void',
        user.id,
        body.reason,
      );
      await auditService.log({
        action: 'invoice.void',
        entityType: 'invoice',
        entityId: row.id,
        before: { status: current.status, total: formatMoney(current.total) },
        after: { status: 'void', reason: body.reason, payments_closed: closed },
        context,
        tx,
      });
    });
    const invoice = await reloadInvoice(row.id);
    return {
      invoice,
      project_status: row.projects.status,
      note:
        row.projects.status === 'awaiting_payment'
          ? 'The project is still awaiting payment: create and send a replacement invoice.'
          : null,
    };
  },

  /**
   * Records cash or a bank deposit received offline (Idempotency-Key required). The payment is
   * created and confirmed in one transaction through applyResultInTx, so the invoice and the
   * project move exactly as for an online payment. It cannot be more than the balance.
   */
  async recordPayment(
    user: AuthUser,
    scope: Scope,
    invoiceId: string,
    body: RecordPaymentBody,
    key: string,
    context: AuditContext,
  ) {
    const hashedKey = hashIdempotencyKey(user.id, key);
    const amount = new Decimal(body.amount);
    const reference = normaliseReference(body.reference);
    const found = await repo.findByIdempotencyKey(hashedKey);
    if (found) {
      if (
        found.invoice_id !== invoiceId ||
        !found.amount.equals(amount) ||
        found.method !== body.method
      ) {
        throw new AppError(
          422,
          'IDEMPOTENCY_KEY_REUSED',
          'This Idempotency-Key was already used for a different payment; use a new key',
        );
      }
      return { payment: await reloadPayment(found.id), replayed: true };
    }

    const invoice = await loadInvoice(user, scope, invoiceId);
    const receivedAt = new Date(body.received_at);
    if (receivedAt.getTime() > Date.now() + 5 * 60_000) {
      throw new AppError(422, 'RECEIVED_IN_FUTURE', 'received_at cannot be in the future');
    }
    const duplicate = await repo.findByProviderReference(reference);
    if (duplicate) {
      throw new AppError(
        409,
        'DUPLICATE_PAYMENT_REFERENCE',
        `Reference ${reference} was already recorded`,
        {
          reference,
          payment_id: duplicate.id,
          payment_reference: duplicate.reference,
        },
      );
    }

    let outcome: Awaited<ReturnType<typeof applyResultInTx>>;
    try {
      outcome = await repo.transaction(async (tx) => {
        await repo.lockInvoice(tx, invoice.id);
        const current = (await repo.findInvoice(invoice.id, {}, tx))!;
        if (!UNPAID_INVOICE_STATUSES.includes(current.status)) {
          throw new AppError(
            409,
            'INVOICE_NOT_PAYABLE',
            `A ${current.status} invoice cannot take payments`,
            {
              status: current.status,
            },
          );
        }
        const balance = balanceOf(current);
        if (amount.greaterThan(balance)) {
          throw new AppError(
            422,
            'AMOUNT_EXCEEDS_BALANCE',
            `The balance due is ${formatMoney(balance)} ${current.currency}`,
            {
              balance: formatMoney(balance),
              currency: current.currency,
            },
          );
        }
        const payment = await repo.createRecordedPayment(tx, {
          invoice_id: current.id,
          client_user_id: current.client_user_id,
          method: body.method,
          provider: null,
          provider_reference: reference,
          idempotency_key: hashedKey,
          amount,
          currency: current.currency,
          status: 'pending',
          provider_response: {
            recorded_by: user.id,
            reference,
            received_at: receivedAt.toISOString(),
          },
        });
        await recordStatusHistory(
          tx,
          'payment',
          payment.id,
          null,
          'pending',
          user.id,
          'Recorded by finance',
        );
        const result = await applyResultInTx(
          tx,
          current.id,
          payment.id,
          { status: 'confirmed', failureReason: null, response: {} },
          { userId: user.id, context, reason: `Recorded ${body.method}`, confirmedAt: receivedAt },
        );
        await auditService.log({
          action: 'payment.record',
          entityType: 'payment',
          entityId: payment.id,
          before: { invoice_status: current.status, balance: formatMoney(balance) },
          after: {
            method: body.method,
            amount: formatMoney(amount),
            reference,
            received_at: receivedAt.toISOString(),
          },
          context,
          tx,
        });
        return result;
      });
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new AppError(
          409,
          'DUPLICATE_PAYMENT_REFERENCE',
          `Reference ${reference} was already recorded`,
          {
            reference,
          },
        );
      }
      throw err;
    }
    if (outcome) notifyOutcome(outcome);
    return { payment: await reloadPayment(outcome!.payment.id), replayed: false };
  },

  /* Payments --------------------------------------------------------------- */

  async listPayments(user: AuthUser, scope: Scope, query: ListPaymentsQuery, url: string) {
    const contains = query.q ? { contains: query.q, mode: 'insensitive' as const } : undefined;
    const where: Prisma.paymentsWhereInput = {
      AND: [
        paymentScope(user, scope),
        ...(query.status ? [{ status: query.status }] : []),
        ...(query.method ? [{ method: query.method }] : []),
        ...(query.currency ? [{ currency: query.currency }] : []),
        ...(query.invoice ? [{ invoice_id: query.invoice }] : []),
        ...(contains
          ? [
              {
                OR: [
                  { reference: contains },
                  { provider_reference: contains },
                  { invoices: { reference: contains } },
                  { users_payments_client_user_idTousers: { full_name: contains } },
                ],
              },
            ]
          : []),
      ],
    };
    const { rows, total } = await repo.listPayments({
      where,
      orderBy: orderByArgs(query.sort),
      ...pageArgs(query),
    });
    return buildPage(rows.map(toAdminPayment), total, query, url);
  },

  async getPayment(user: AuthUser, scope: Scope, paymentId: string) {
    return toAdminPayment(await loadPayment(user, scope, paymentId));
  },

  /**
   * Confirms a pending bank transfer (staff checked the bank statement). Idempotent: a
   * payment that is already confirmed is returned unchanged. A proof waiting for review is
   * accepted with it. Mobile money and card payments are confirmed by their provider only.
   */
  async confirmPayment(
    user: AuthUser,
    scope: Scope,
    paymentId: string,
    body: ConfirmPaymentBody,
    context: AuditContext,
  ) {
    const row = await loadPayment(user, scope, paymentId);
    if (row.status === 'confirmed') return { payment: toAdminPayment(row), changed: false };
    if (row.method !== 'bank_transfer') {
      throw new AppError(
        409,
        'PAYMENT_NOT_MANUAL',
        'Only bank transfers are confirmed by staff; the provider confirms this payment',
        {
          method: row.method,
        },
      );
    }
    if (!isOpen(row.status)) throw notOpen(row, 'confirmed');
    const outcome = await repo.transaction(async (tx) => {
      const result = await applyResultInTx(
        tx,
        row.invoice_id,
        row.id,
        { status: 'confirmed', failureReason: null, response: {} },
        { userId: user.id, context, reason: body.note ?? 'Confirmed by finance' },
      );
      if (result) {
        await repo.reviewProof(
          tx,
          { payment_id: row.id },
          {
            status: 'accepted',
            reviewedBy: user.id,
            reason: null,
          },
        );
      }
      return result;
    });
    if (outcome) notifyOutcome(outcome);
    return { payment: await reloadPayment(row.id), changed: outcome !== null };
  },

  /** Rejects an open bank transfer with a reason; waiting proofs are rejected with it. */
  async rejectPayment(
    user: AuthUser,
    scope: Scope,
    paymentId: string,
    body: ReasonBody,
    context: AuditContext,
  ) {
    const row = await loadPayment(user, scope, paymentId);
    if (row.method !== 'bank_transfer') {
      throw new AppError(409, 'PAYMENT_NOT_MANUAL', 'Only bank transfers are reviewed by staff', {
        method: row.method,
      });
    }
    if (!isOpen(row.status)) throw notOpen(row, 'rejected');
    await repo.transaction(async (tx) => {
      await repo.lockInvoice(tx, row.invoice_id);
      await repo.lockPayment(tx, row.id);
      if (!(await repo.closePayment(tx, row.id, 'rejected', body.reason))) {
        throw notOpen((await repo.findPayment(row.id, {}, tx))!, 'rejected');
      }
      await repo.reviewProof(
        tx,
        { payment_id: row.id },
        {
          status: 'rejected',
          reviewedBy: user.id,
          reason: body.reason,
        },
      );
      await recordStatusHistory(
        tx,
        'payment',
        row.id,
        row.status,
        'rejected',
        user.id,
        body.reason,
      );
      await auditService.log({
        action: 'payment.reject',
        entityType: 'payment',
        entityId: row.id,
        before: { status: row.status },
        after: { status: 'rejected', reason: body.reason },
        context,
        tx,
      });
    });
    notificationService.notifyPaymentFailed({ paymentId: row.id });
    return { payment: await reloadPayment(row.id) };
  },

  /* Proofs ----------------------------------------------------------------- */

  async listProofs(user: AuthUser, scope: Scope, query: ListProofsQuery, url: string) {
    const contains = query.q ? { contains: query.q, mode: 'insensitive' as const } : undefined;
    const where: Prisma.payment_proofsWhereInput = {
      AND: [
        proofScope(user, scope),
        { status: query.status },
        ...(contains
          ? [
              {
                OR: [
                  { payments: { reference: contains } },
                  { payments: { invoices: { reference: contains } } },
                ],
              },
            ]
          : []),
      ],
    };
    const { rows, total } = await repo.listProofs({
      where,
      orderBy: orderByArgs(query.sort),
      ...pageArgs(query),
    });
    return buildPage(rows.map(toProof), total, query, url);
  },

  /**
   * Accepts a proof and confirms its payment in one transaction (same path as an online
   * payment: invoice paid or partially paid, project and requests awaiting_payment -> queued).
   * Idempotent: an accepted proof is returned unchanged.
   */
  async acceptProof(user: AuthUser, scope: Scope, proofId: string, context: AuditContext) {
    const proof = await loadProof(user, scope, proofId);
    if (proof.status === 'accepted') return { proof: toProof(proof), changed: false };
    if (proof.status !== 'pending') {
      throw new AppError(409, 'PROOF_ALREADY_REVIEWED', `This proof was ${proof.status}`, {
        status: proof.status,
      });
    }
    const payment = proof.payments;
    if (payment.status !== 'confirmed' && !isOpen(payment.status))
      throw notOpen(payment, 'confirmed');
    const outcome = await repo.transaction(async (tx) => {
      const result = isOpen(payment.status)
        ? await applyResultInTx(
            tx,
            payment.invoice_id,
            payment.id,
            { status: 'confirmed', failureReason: null, response: {} },
            { userId: user.id, context, reason: 'Bank transfer proof accepted' },
          )
        : null;
      const reviewed = await repo.reviewProof(
        tx,
        { id: proof.id },
        {
          status: 'accepted',
          reviewedBy: user.id,
          reason: null,
        },
      );
      if (reviewed) {
        await auditService.log({
          action: 'payment.proof.accept',
          entityType: 'payment_proof',
          entityId: proof.id,
          before: { status: 'pending', payment_status: payment.status },
          after: { status: 'accepted', payment_confirmed: result !== null },
          context,
          tx,
        });
      }
      return result;
    });
    if (outcome) notifyOutcome(outcome);
    const fresh = (await repo.findProof(proof.id, {}))!;
    return { proof: toProof(fresh), changed: fresh.status === 'accepted' && outcome !== null };
  },

  /** Rejects a proof with a reason; the payment stays pending so the client can send a new one. */
  async rejectProof(
    user: AuthUser,
    scope: Scope,
    proofId: string,
    body: ReasonBody,
    context: AuditContext,
  ) {
    const proof = await loadProof(user, scope, proofId);
    if (proof.status !== 'pending') {
      throw new AppError(409, 'PROOF_ALREADY_REVIEWED', `This proof was ${proof.status}`, {
        status: proof.status,
      });
    }
    await repo.transaction(async (tx) => {
      const changed = await repo.reviewProof(
        tx,
        { id: proof.id },
        {
          status: 'rejected',
          reviewedBy: user.id,
          reason: body.reason,
        },
      );
      if (!changed) {
        throw new AppError(409, 'PROOF_ALREADY_REVIEWED', 'This proof was reviewed meanwhile');
      }
      await auditService.log({
        action: 'payment.proof.reject',
        entityType: 'payment_proof',
        entityId: proof.id,
        before: { status: 'pending' },
        after: { status: 'rejected', reason: body.reason },
        context,
        tx,
      });
    });
    notificationService.notifyPaymentProofRejected({
      paymentId: proof.payment_id,
      reason: body.reason,
    });
    return { proof: toProof((await repo.findProof(proof.id, {}))!) };
  },
};
