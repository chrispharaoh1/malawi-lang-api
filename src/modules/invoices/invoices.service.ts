import { createHash, randomUUID } from 'node:crypto';
import type { Readable } from 'node:stream';
import type { Prisma, promo_codes } from '@prisma/client';
import { enqueue } from '../../jobs/queues.js';
import { logger } from '../../lib/logger.js';
import { storage, storageKeys } from '../../lib/storage.js';
import { formatDate } from '../../common/dates.js';
import { AppError, NotFoundError } from '../../common/errors.js';
import { Decimal, formatMoney, roundMoney, sum, ZERO } from '../../common/money.js';
import { buildPage, orderByArgs, pageArgs } from '../../common/pagination.js';
import type { AuthUser } from '../../common/types.js';
import { auditService, type AuditContext } from '../../services/audit.service.js';
import {
  assertCanManageBilling,
  billingInvoiceWhere,
} from '../../services/billing-access.service.js';
import { pdfDate, renderPdf } from '../../services/pdf.service.js';
import {
  appliesToServices,
  promoProblemFor,
  type PromoData,
} from '../../services/pricing.service.js';
import { settingsService } from '../../services/settings.service.js';
import { offeredMethods } from '../../services/payment-methods.service.js';
import type { Language } from '../../middleware/language.js';
import type { Currency } from '../../common/money.js';
import { businessToday } from '../../common/dates.js';
import { recordStatusHistory } from '../../services/status-machine.js';
import { releaseOrBlockOpenPayments } from '../payments/open-payments.js';
import { invoiceTaxRate, totalsFor } from './invoice-math.js';
import {
  balanceOf,
  billToLines,
  formatQuantity,
  formatUnitPrice,
  toInvoiceListItem,
  toInvoiceResponse,
} from './invoices.mapper.js';
import { invoicesRepository, type InvoiceRow } from './invoices.repository.js';
import type { ApplyPromoBody, ListInvoicesQuery } from './invoices.schema.js';

/*
 * TODO: release promo uses (used_count, promo_redemptions) when an invoice is voided or
 * expires, once staff can void invoices (admin finance step).
 */

/** Invoices that can still be paid (same as POST /invoices/{id}/payments). */
const PAYABLE_STATUSES = new Set(['issued', 'partially_paid', 'overdue']);

async function loadInvoice(user: AuthUser, invoiceId: string): Promise<InvoiceRow> {
  const invoice = await invoicesRepository.findVisible(invoiceId, billingInvoiceWhere(user));
  if (!invoice) throw new NotFoundError('Invoice not found');
  return invoice;
}

const promoNotValid = (reason: string) => new AppError(422, 'PROMO_NOT_VALID', reason, { reason });

const promoNotAllowed = (message: string, details: Record<string, unknown> = {}) =>
  new AppError(409, 'PROMO_NOT_ALLOWED', message, details);

/** Promo codes change only on an issued invoice with nothing paid and no payment running. */
async function assertPromoChangeAllowed(
  tx: Prisma.TransactionClient,
  invoice: InvoiceRow,
  userId: string,
): Promise<void> {
  if (invoice.status !== 'issued') {
    throw promoNotAllowed(`Promo codes cannot be changed on a ${invoice.status} invoice`, {
      status: invoice.status,
    });
  }
  if (invoice.amount_paid.greaterThan(ZERO)) {
    throw promoNotAllowed('Promo codes cannot be changed after a payment was made');
  }
  await releaseOrBlockOpenPayments(tx, invoice.id, userId, {
    code: 'PROMO_NOT_ALLOWED',
    message: 'Promo codes cannot be changed while a payment is in progress',
  });
}

function toPromoData(promo: promo_codes): PromoData {
  return {
    code: promo.code,
    description: promo.description,
    discountType: promo.discount_type,
    discountValue: promo.discount_value,
    currency: promo.currency,
    minOrder: promo.min_order,
    maxUses: promo.max_uses,
    usedCount: promo.used_count,
    validFrom: promo.valid_from,
    validTo: promo.valid_to,
    appliesTo: promo.applies_to,
    isActive: promo.is_active,
  };
}

/**
 * The discount a promo gives on an invoice. A promo limited to some services (applies_to)
 * applies only to those lines; min_order is checked against the same amount. The discount
 * never takes the invoice below zero.
 */
function promoDiscount(promo: promo_codes, invoice: InvoiceRow, now: Date): Decimal {
  const lines = invoice.invoice_items.map((item) => ({
    service: item.service_requests?.services.code ?? null,
    total: item.line_total,
  }));
  const services = appliesToServices(promo.applies_to);
  const base = services
    ? sum(lines.filter((l) => l.service && services.includes(l.service)).map((l) => l.total))
    : invoice.subtotal;
  const serviceCodes = [...new Set(lines.flatMap((l) => (l.service ? [l.service] : [])))];

  const problem = promoProblemFor(toPromoData(promo), serviceCodes, invoice.currency, base, now);
  if (problem) throw promoNotValid(problem);

  const raw =
    promo.discount_type === 'percent'
      ? roundMoney(base.times(promo.discount_value).dividedBy(100))
      : roundMoney(promo.discount_value);
  const room = invoice.subtotal.minus(invoice.discount_total);
  const discount = Decimal.min(raw, base, room);
  if (discount.lessThanOrEqualTo(0)) {
    throw promoNotValid(`Promo code ${promo.code} gives no discount on this invoice.`);
  }
  return discount;
}

export const invoicesService = {
  async list(user: AuthUser, query: ListInvoicesQuery, url: string) {
    const filters: Prisma.invoicesWhereInput[] = [
      billingInvoiceWhere(user),
      { status: query.status ?? { not: 'draft' } },
    ];
    if (query.q) filters.push({ reference: { contains: query.q, mode: 'insensitive' } });
    if (query.project_id) filters.push({ project_id: query.project_id });
    const { rows, total } = await invoicesRepository.listPage({
      where: { AND: filters },
      orderBy: orderByArgs(query.sort),
      ...pageArgs(query),
    });
    return buildPage(rows.map(toInvoiceListItem), total, query, url);
  },

  async get(user: AuthUser, invoiceId: string) {
    return toInvoiceResponse(await loadInvoice(user, invoiceId));
  },

  /**
   * How this invoice can be paid now, before anything is charged: each method offered in the
   * invoice's currency with the amount it would charge (the balance; never converted). PayPal
   * appears only for USD invoices and only when configured. Bank transfer carries the bank
   * details from settings. Nothing to pay (paid, void): payable false and no methods.
   */
  async paymentOptions(user: AuthUser, invoiceId: string, language: Language) {
    const invoice = await loadInvoice(user, invoiceId);
    const balance = balanceOf(invoice);
    const payable = PAYABLE_STATUSES.has(invoice.status) && balance.greaterThan(ZERO);
    const methods = payable
      ? await offeredMethods({ language, currency: invoice.currency as Currency })
      : [];
    const bankDetails = methods.some((m) => m.flow === 'bank')
      ? await settingsService.bankDetails()
      : null;
    return {
      invoice: {
        id: invoice.id,
        reference: invoice.reference,
        status: invoice.status,
        currency: invoice.currency,
        total: formatMoney(invoice.total),
        amount_paid: formatMoney(invoice.amount_paid),
        balance: formatMoney(balance),
      },
      payable,
      methods: methods.map((m) => ({
        code: m.code,
        name: m.name,
        flow: m.flow,
        amount: formatMoney(balance),
        currency: invoice.currency,
        // Same as amount and currency: amounts are never converted between currencies.
        invoice_amount: formatMoney(balance),
        invoice_currency: invoice.currency,
        exchange_rate: null,
        requires_payer_phone: m.requires_payer_phone,
        fields: m.fields,
        logo_url: m.logo_url,
        bank_details: m.flow === 'bank' ? bankDetails : null,
      })),
    };
  },

  async applyPromo(user: AuthUser, invoiceId: string, body: ApplyPromoBody, context: AuditContext) {
    const visible = await loadInvoice(user, invoiceId);
    await assertCanManageBilling(user, visible.projects);

    await invoicesRepository.transaction(async (tx) => {
      await invoicesRepository.lock(tx, visible.id);
      const invoice = await invoicesRepository.findById(tx, visible.id);
      await assertPromoChangeAllowed(tx, invoice, user.id);
      if (invoice.promo_code_id) {
        throw promoNotAllowed('This invoice already has a promo code; remove it first', {
          promo_code: invoice.promo_codes?.code ?? null,
        });
      }
      const promo = await invoicesRepository.findPromo(tx, body.code);
      if (!promo) throw promoNotValid(`Promo code ${body.code} was not found.`);

      const discount = promoDiscount(promo, invoice, new Date());
      // Atomic: two invoices cannot both take the last use.
      if (!(await invoicesRepository.takePromoUse(tx, promo.id))) {
        throw promoNotValid(`Promo code ${promo.code} has reached its usage limit.`);
      }
      await invoicesRepository.insertRedemption(tx, {
        promoId: promo.id,
        invoiceId: invoice.id,
        userId: user.id,
        discount,
      });
      const totals = totalsFor(
        invoice.subtotal,
        invoice.discount_total.plus(discount),
        invoiceTaxRate(invoice),
      );
      await invoicesRepository.updateTotals(tx, invoice.id, { promoCodeId: promo.id, ...totals });
      await auditService.log({
        action: 'invoice.promo.apply',
        entityType: 'invoice',
        entityId: invoice.id,
        before: totalsSnapshot(invoice),
        after: { promo_code: promo.code, discount: formatMoney(discount), ...formatTotals(totals) },
        context,
        tx,
      });
    });
    return this.get(user, visible.id);
  },

  async removePromo(user: AuthUser, invoiceId: string, context: AuditContext) {
    const visible = await loadInvoice(user, invoiceId);
    await assertCanManageBilling(user, visible.projects);

    await invoicesRepository.transaction(async (tx) => {
      await invoicesRepository.lock(tx, visible.id);
      const invoice = await invoicesRepository.findById(tx, visible.id);
      await assertPromoChangeAllowed(tx, invoice, user.id);
      if (!invoice.promo_code_id) throw promoNotAllowed('This invoice has no promo code');

      const redemption = await invoicesRepository.findRedemption(
        tx,
        invoice.promo_code_id,
        invoice.id,
      );
      const discount = redemption?.discount_amount ?? ZERO;
      if (redemption) await invoicesRepository.deleteRedemption(tx, redemption.id);
      await invoicesRepository.releasePromoUse(tx, invoice.promo_code_id);
      const totals = totalsFor(
        invoice.subtotal,
        Decimal.max(invoice.discount_total.minus(discount), ZERO),
        invoiceTaxRate(invoice),
      );
      await invoicesRepository.updateTotals(tx, invoice.id, { promoCodeId: null, ...totals });
      await auditService.log({
        action: 'invoice.promo.remove',
        entityType: 'invoice',
        entityId: invoice.id,
        before: { promo_code: invoice.promo_codes?.code ?? null, ...totalsSnapshot(invoice) },
        after: { promo_code: null, ...formatTotals(totals) },
        context,
        tx,
      });
    });
    return this.get(user, visible.id);
  },

  /**
   * The invoice as a PDF: the copy stored when it was issued, so later changes to settings or
   * the client's details never change it. Only if that copy is still missing (its render and
   * the invoice-pdf job's retries have not succeeded yet) is it rendered and stored now.
   */
  async pdf(user: AuthUser, invoiceId: string, context: AuditContext) {
    const invoice = await loadInvoice(user, invoiceId);
    const buffer = await issuedInvoicePdf(invoice);
    await auditService.log({
      action: 'invoice.pdf.download',
      entityType: 'invoice',
      entityId: invoice.id,
      context,
    });
    return { buffer, fileName: `${invoice.reference}.pdf` };
  },
};

/**
 * Our details at the moment of issue, stored in billing_snapshot.issuer so that a PDF rendered
 * later (a retry) shows what was true at issue. Not part of bill_to.
 */
export async function issuerSnapshot(): Promise<Prisma.InputJsonObject> {
  return { business_name: await settingsService.businessName() };
}

function snapshotBusinessName(snapshot: unknown): string | null {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return null;
  const issuer = (snapshot as Record<string, unknown>).issuer;
  if (!issuer || typeof issuer !== 'object') return null;
  const name = (issuer as Record<string, unknown>).business_name;
  return typeof name === 'string' && name.trim() ? name : null;
}

/**
 * The invoice PDF (pdfkit). Bill-to and our business name come from the invoice's billing
 * snapshot; live settings only for invoices issued before the snapshot held them.
 */
export async function renderInvoicePdf(invoice: InvoiceRow): Promise<Buffer> {
  const businessName =
    snapshotBusinessName(invoice.billing_snapshot) ?? (await settingsService.businessName());
  const totals: [string, string][] = [['Subtotal', formatMoney(invoice.subtotal)]];
  if (invoice.discount_total.greaterThan(ZERO)) {
    const label = invoice.promo_codes ? `Discount (${invoice.promo_codes.code})` : 'Discount';
    totals.push([label, `-${formatMoney(invoice.discount_total)}`]);
  }
  totals.push(['Tax', formatMoney(invoice.tax_total)], ['Total', formatMoney(invoice.total)]);
  if (invoice.amount_paid.greaterThan(ZERO)) {
    totals.push(['Paid', formatMoney(invoice.amount_paid)]);
  }
  totals.push(['Balance due', formatMoney(balanceOf(invoice))]);

  const buffer = await renderPdf({
    businessName,
    title: 'Invoice',
    reference: invoice.reference,
    details: [
      ['Issued', pdfDate(invoice.issued_at)],
      ['Due', invoice.due_at ? formatDate(invoice.due_at) : '-'],
      ['Project', `${invoice.projects.reference} - ${invoice.projects.title}`],
      ['Status', invoice.status.replace('_', ' ')],
    ],
    billTo: billToLines(invoice.billing_snapshot),
    items: invoice.invoice_items.map((item) => ({
      description: item.description,
      quantity: formatQuantity(item.quantity),
      unitPrice: formatUnitPrice(item.unit_price),
      lineTotal: formatMoney(item.line_total),
    })),
    currency: invoice.currency,
    totals,
  });
  return buffer;
}

/* ------------------------------------------------------------------------- */
/* Frozen PDF of an issued invoice                                            */
/* ------------------------------------------------------------------------- */

async function readAll(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream as AsyncIterable<Buffer | string>) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks);
}

/**
 * Renders and stores the PDF of an issued invoice once (files row, kind asset, no project;
 * invoices.pdf_file_id). `rendered`: a PDF already rendered at issue, stored as is. Returns
 * the stored copy's storage key, or null for a draft (drafts are never frozen).
 */
export async function storeInvoicePdf(
  invoiceId: string,
  rendered?: Buffer,
): Promise<string | null> {
  const existing = await invoicesRepository.storedPdf(invoiceId);
  if (existing) return existing.storageKey;
  const invoice = await invoicesRepository.findForPdf(invoiceId);
  if (!invoice) throw new NotFoundError('Invoice not found');
  if (invoice.status === 'draft' || !invoice.issued_at) return null;
  const buffer = rendered ?? (await renderInvoicePdf(invoice));
  const fileId = randomUUID();
  const fileName = `${invoice.reference}.pdf`;
  const storageKey = storageKeys.invoice(invoice.id, fileId, fileName);
  await storage().putObject(storageKey, buffer, 'application/pdf');
  const linked = await invoicesRepository.attachPdf({
    invoiceId: invoice.id,
    fileId,
    storageKey,
    fileName,
    sizeBytes: buffer.length,
    checksum: createHash('sha256').update(buffer).digest('hex'),
  });
  if (linked) return storageKey;
  // Another render won: keep that copy, drop this one.
  await storage()
    .deleteObject(storageKey)
    .catch(() => undefined);
  return (await invoicesRepository.storedPdf(invoiceId))?.storageKey ?? null;
}

/**
 * Called right after an invoice is issued (after the transaction). Never throws: when the
 * render or upload fails, the invoice-pdf job retries it (pg-boss, with backoff).
 */
export async function freezeInvoicePdf(invoiceId: string, rendered?: Buffer): Promise<void> {
  try {
    await storeInvoicePdf(invoiceId, rendered);
  } catch (err) {
    logger.warn(
      { event: 'invoice.pdf_store_failed', invoice_id: invoiceId, error: (err as Error).message },
      'Invoice PDF not stored at issue; queued for retry',
    );
    await enqueue('invoice-pdf', { invoiceId }).catch((queueErr: unknown) =>
      logger.error(
        {
          event: 'invoice.pdf_queue_failed',
          invoice_id: invoiceId,
          error: (queueErr as Error).message,
        },
        'Invoice PDF retry not queued; it is rendered on first download',
      ),
    );
  }
}

/** The stored PDF; rendered and stored now only as a last resort (see pdf()). */
async function issuedInvoicePdf(invoice: InvoiceRow): Promise<Buffer> {
  const key =
    (await invoicesRepository.storedPdf(invoice.id))?.storageKey ??
    (await storeInvoicePdf(invoice.id));
  const stream = key ? await storage().getObjectStream(key) : null;
  if (stream) return readAll(stream);
  logger.error(
    { event: 'invoice.pdf_missing', invoice_id: invoice.id },
    'Stored invoice PDF missing; rendered from the invoice instead',
  );
  return renderInvoicePdf(invoice);
}

function totalsSnapshot(invoice: InvoiceRow) {
  return {
    discount_total: formatMoney(invoice.discount_total),
    tax_total: formatMoney(invoice.tax_total),
    total: formatMoney(invoice.total),
  };
}

function formatTotals(totals: { discountTotal: Decimal; taxTotal: Decimal; total: Decimal }) {
  return {
    discount_total: formatMoney(totals.discountTotal),
    tax_total: formatMoney(totals.taxTotal),
    total: formatMoney(totals.total),
  };
}

/**
 * Housekeeping: issued or partially paid invoices whose due date (Malawi date) has passed
 * become "overdue", with a status-history row. Safe to run twice. Returns the count.
 */
export async function markOverdueInvoices(now = new Date()): Promise<number> {
  let count = 0;
  for (const invoice of await invoicesRepository.findDueBefore(businessToday(now))) {
    await invoicesRepository.transaction(async (tx) => {
      if (await invoicesRepository.markOverdue(tx, invoice.id, invoice.status)) {
        count += 1;
        await recordStatusHistory(
          tx,
          'invoice',
          invoice.id,
          invoice.status,
          'overdue',
          null,
          'Due date passed',
        );
      }
    });
  }
  return count;
}
