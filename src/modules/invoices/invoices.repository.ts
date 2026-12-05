import type { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma.js';

type Tx = Prisma.TransactionClient;

const projectBrief = {
  select: {
    id: true,
    reference: true,
    title: true,
    status: true,
    client_user_id: true,
    organisation_id: true,
  },
} as const;

export const invoiceListSelect = {
  id: true,
  reference: true,
  project_id: true,
  quote_id: true,
  organisation_id: true,
  client_user_id: true,
  status: true,
  currency: true,
  subtotal: true,
  discount_total: true,
  tax_total: true,
  total: true,
  amount_paid: true,
  promo_code_id: true,
  billing_snapshot: true,
  issued_at: true,
  due_at: true,
  paid_at: true,
  created_at: true,
  updated_at: true,
  projects: projectBrief,
  promo_codes: { select: { code: true, description: true } },
} satisfies Prisma.invoicesSelect;
export type InvoiceListRow = Prisma.invoicesGetPayload<{ select: typeof invoiceListSelect }>;

export const invoiceSelect = {
  ...invoiceListSelect,
  invoice_items: {
    select: {
      id: true,
      service_request_id: true,
      description: true,
      quantity: true,
      unit_price: true,
      line_total: true,
      service_requests: { select: { services: { select: { code: true } } } },
    },
    orderBy: [{ created_at: 'asc' }, { id: 'asc' }],
  },
  payments: {
    select: {
      id: true,
      reference: true,
      method: true,
      amount: true,
      currency: true,
      status: true,
      initiated_at: true,
      confirmed_at: true,
      failure_reason: true,
    },
    orderBy: { initiated_at: 'desc' },
  },
} satisfies Prisma.invoicesSelect;
export type InvoiceRow = Prisma.invoicesGetPayload<{ select: typeof invoiceSelect }>;

export interface NewInvoice {
  projectId: string;
  quoteId: string;
  organisationId: string | null;
  clientUserId: string;
  currency: string;
  subtotal: Prisma.Decimal;
  discountTotal: Prisma.Decimal;
  taxTotal: Prisma.Decimal;
  total: Prisma.Decimal;
  billingSnapshot: Prisma.InputJsonObject;
  issuedAt: Date;
  dueAt: Date;
  items: {
    service_request_id: string | null;
    description: string;
    quantity: Prisma.Decimal;
    unit_price: Prisma.Decimal;
    line_total: Prisma.Decimal;
  }[];
}

/** Rolls back attachPdf when another copy was linked first. */
class PdfAlreadyStored extends Error {}

export const invoicesRepository = {
  transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    return prisma.$transaction(fn, { timeout: 15_000 });
  },

  /** The invoice for rendering its PDF (no scope: background jobs and the issue step). */
  findForPdf(invoiceId: string) {
    return prisma.invoices.findUnique({ where: { id: invoiceId }, select: invoiceSelect });
  },

  /** The stored (frozen) PDF of an issued invoice, or null while there is none. */
  async storedPdf(invoiceId: string): Promise<{ fileId: string; storageKey: string } | null> {
    const row = await prisma.invoices.findUnique({
      where: { id: invoiceId },
      select: { files: { select: { id: true, storage_key: true, deleted_at: true } } },
    });
    const file = row?.files;
    return file && !file.deleted_at ? { fileId: file.id, storageKey: file.storage_key } : null;
  },

  /**
   * Records the stored PDF and links it to the invoice, only if the invoice has none yet
   * (two renders at once: the first wins). The file has no project, so it never appears in a
   * project's file list. false when another copy was linked first (nothing is written).
   */
  async attachPdf(input: {
    invoiceId: string;
    fileId: string;
    storageKey: string;
    fileName: string;
    sizeBytes: number;
    checksum: string;
  }): Promise<boolean> {
    try {
      await prisma.$transaction(async (tx) => {
        await tx.files.create({
          data: {
            id: input.fileId,
            project_id: null,
            uploaded_by: null,
            kind: 'asset',
            original_name: input.fileName,
            storage_key: input.storageKey,
            mime_type: 'application/pdf',
            size_bytes: BigInt(input.sizeBytes),
            checksum_sha256: input.checksum,
            upload_status: 'complete',
            scan_status: 'clean',
          },
        });
        const linked = await tx.invoices.updateMany({
          where: { id: input.invoiceId, pdf_file_id: null },
          data: { pdf_file_id: input.fileId },
        });
        if (linked.count === 0) throw new PdfAlreadyStored();
      });
      return true;
    } catch (err) {
      if (err instanceof PdfAlreadyStored) return false;
      throw err;
    }
  },

  async listPage(input: {
    where: Prisma.invoicesWhereInput;
    orderBy: Prisma.invoicesOrderByWithRelationInput[];
    skip: number;
    take: number;
  }) {
    const [rows, total] = await prisma.$transaction([
      prisma.invoices.findMany({
        where: input.where,
        select: invoiceListSelect,
        orderBy: input.orderBy,
        skip: input.skip,
        take: input.take,
      }),
      prisma.invoices.count({ where: input.where }),
    ]);
    return { rows, total };
  },

  findVisible(
    invoiceId: string,
    where: Prisma.invoicesWhereInput,
    db: Tx | typeof prisma = prisma,
  ) {
    return db.invoices.findFirst({
      where: { AND: [{ id: invoiceId, status: { not: 'draft' } }, where] },
      select: invoiceSelect,
    });
  },

  findById(tx: Tx, invoiceId: string) {
    return tx.invoices.findUniqueOrThrow({ where: { id: invoiceId }, select: invoiceSelect });
  },

  /** SELECT ... FOR UPDATE: holds the invoice row until the transaction ends. */
  async lock(tx: Tx, invoiceId: string): Promise<void> {
    await tx.$queryRaw`SELECT id FROM invoices WHERE id = ${invoiceId}::uuid FOR UPDATE`;
  },

  createFromQuote(tx: Tx, input: NewInvoice) {
    return tx.invoices.create({
      data: {
        project_id: input.projectId,
        quote_id: input.quoteId,
        organisation_id: input.organisationId,
        client_user_id: input.clientUserId,
        status: 'issued',
        currency: input.currency,
        subtotal: input.subtotal,
        discount_total: input.discountTotal,
        tax_total: input.taxTotal,
        total: input.total,
        billing_snapshot: input.billingSnapshot,
        issued_at: input.issuedAt,
        due_at: input.dueAt,
        invoice_items: { create: input.items },
      },
      select: {
        id: true,
        reference: true,
        status: true,
        total: true,
        currency: true,
        due_at: true,
      },
    });
  },

  /** Unpaid invoices whose due date is before `today`. */
  findDueBefore(today: Date) {
    return prisma.invoices.findMany({
      where: { status: { in: ['issued', 'partially_paid'] }, due_at: { lt: today } },
      select: { id: true, status: true },
      take: 500,
    });
  },

  /** from -> overdue, only if the invoice still has status `from`. */
  async markOverdue(tx: Tx, invoiceId: string, from: string): Promise<boolean> {
    const result = await tx.invoices.updateMany({
      where: { id: invoiceId, status: from },
      data: { status: 'overdue', updated_at: new Date() },
    });
    return result.count === 1;
  },

  /** Tax rates (any period), used to recognise the rate behind a quote's tax_total. */
  taxRates(tx: Tx) {
    return tx.tax_rates.findMany({
      select: { rate_percent: true, is_default: true },
      orderBy: [{ is_default: 'desc' }, { effective_from: 'desc' }],
    });
  },

  /** Payments still running for an invoice (initiated or pending), with their proofs. */
  openPayments(tx: Tx, invoiceId: string) {
    return tx.payments.findMany({
      where: { invoice_id: invoiceId, status: { in: ['initiated', 'pending'] } },
      select: {
        id: true,
        reference: true,
        method: true,
        status: true,
        provider_reference: true,
        initiated_at: true,
        payment_proofs: { select: { status: true } },
      },
    });
  },

  /* Promo codes ----------------------------------------------------------- */

  findPromo(tx: Tx, code: string) {
    return tx.promo_codes.findFirst({ where: { code: { equals: code, mode: 'insensitive' } } });
  },

  /**
   * Uses one promo: UPDATE ... SET used_count = used_count + 1 WHERE used_count < max_uses.
   * Atomic, so two clients cannot both take the last use. Returns false when none was left.
   */
  async takePromoUse(tx: Tx, promoId: string): Promise<boolean> {
    const changed = await tx.$executeRaw`
      UPDATE promo_codes
         SET used_count = used_count + 1, updated_at = now()
       WHERE id = ${promoId}::uuid
         AND is_active
         AND (max_uses IS NULL OR used_count < max_uses)`;
    return changed === 1;
  },

  async releasePromoUse(tx: Tx, promoId: string): Promise<void> {
    await tx.$executeRaw`
      UPDATE promo_codes
         SET used_count = GREATEST(used_count - 1, 0), updated_at = now()
       WHERE id = ${promoId}::uuid`;
  },

  insertRedemption(
    tx: Tx,
    data: { promoId: string; invoiceId: string; userId: string; discount: Prisma.Decimal },
  ) {
    return tx.promo_redemptions.create({
      data: {
        promo_code_id: data.promoId,
        invoice_id: data.invoiceId,
        user_id: data.userId,
        discount_amount: data.discount,
      },
      select: { id: true },
    });
  },

  findRedemption(tx: Tx, promoId: string, invoiceId: string) {
    return tx.promo_redemptions.findUnique({
      where: {
        promo_code_id_invoice_id: {
          promo_code_id: promoId,
          invoice_id: invoiceId,
        },
      },
      select: { id: true, discount_amount: true },
    });
  },

  deleteRedemption(tx: Tx, redemptionId: string) {
    return tx.promo_redemptions.delete({ where: { id: redemptionId }, select: { id: true } });
  },

  updateTotals(
    tx: Tx,
    invoiceId: string,
    data: {
      promoCodeId: string | null;
      discountTotal: Prisma.Decimal;
      taxTotal: Prisma.Decimal;
      total: Prisma.Decimal;
    },
  ) {
    return tx.invoices.update({
      where: { id: invoiceId },
      data: {
        promo_code_id: data.promoCodeId,
        discount_total: data.discountTotal,
        tax_total: data.taxTotal,
        total: data.total,
        updated_at: new Date(),
      },
      select: { id: true },
    });
  },
};
