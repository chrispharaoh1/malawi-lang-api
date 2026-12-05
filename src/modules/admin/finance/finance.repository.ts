import type { Prisma } from '@prisma/client';
import { prisma } from '../../../lib/prisma.js';
import { invoiceSelect } from '../../invoices/invoices.repository.js';
import { paymentSelect } from '../../payments/payments.repository.js';

type Tx = Prisma.TransactionClient;
type Db = Tx | typeof prisma;

/** Invoices that still expect money. */
export const UNPAID_INVOICE_STATUSES = ['issued', 'partially_paid', 'overdue'];

export const adminInvoiceSelect = {
  ...invoiceSelect,
  pdf_file_id: true,
  quotes: { select: { id: true, reference: true, status: true } },
  users: { select: { id: true, full_name: true, email: true } },
} satisfies Prisma.invoicesSelect;
export type AdminInvoiceRow = Prisma.invoicesGetPayload<{ select: typeof adminInvoiceSelect }>;

export const adminPaymentSelect = {
  ...paymentSelect,
  users_payments_client_user_idTousers: { select: { id: true, full_name: true, email: true } },
  users_payments_confirmed_byTousers: { select: { id: true, full_name: true } },
  payment_proofs: {
    select: {
      id: true,
      file_id: true,
      status: true,
      reject_reason: true,
      reviewed_at: true,
      created_at: true,
      users_payment_proofs_reviewed_byTousers: { select: { id: true, full_name: true } },
    },
    orderBy: { created_at: 'asc' },
  },
} satisfies Prisma.paymentsSelect;
export type AdminPaymentRow = Prisma.paymentsGetPayload<{ select: typeof adminPaymentSelect }>;

export const proofSelect = {
  id: true,
  payment_id: true,
  file_id: true,
  status: true,
  reject_reason: true,
  reviewed_at: true,
  created_at: true,
  users_payment_proofs_submitted_byTousers: { select: { id: true, full_name: true } },
  users_payment_proofs_reviewed_byTousers: { select: { id: true, full_name: true } },
  payments: {
    select: {
      id: true,
      reference: true,
      invoice_id: true,
      method: true,
      amount: true,
      currency: true,
      status: true,
      invoices: {
        select: {
          id: true,
          reference: true,
          status: true,
          total: true,
          amount_paid: true,
          projects: { select: { id: true, reference: true, title: true, status: true } },
        },
      },
    },
  },
} satisfies Prisma.payment_proofsSelect;
export type ProofRow = Prisma.payment_proofsGetPayload<{ select: typeof proofSelect }>;

export const financeRepository = {
  transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    return prisma.$transaction(fn, { timeout: 15_000 });
  },

  /* Invoices -------------------------------------------------------------- */

  async listInvoices(input: {
    where: Prisma.invoicesWhereInput;
    orderBy: Prisma.invoicesOrderByWithRelationInput[];
    skip: number;
    take: number;
  }) {
    const [rows, total] = await prisma.$transaction([
      prisma.invoices.findMany({ ...input, select: adminInvoiceSelect }),
      prisma.invoices.count({ where: input.where }),
    ]);
    return { rows, total };
  },

  findInvoice(invoiceId: string, scope: Prisma.invoicesWhereInput, db: Db = prisma) {
    return db.invoices.findFirst({
      where: { AND: [{ id: invoiceId }, scope] },
      select: adminInvoiceSelect,
    });
  },

  findProject(projectId: string, scope: Prisma.projectsWhereInput) {
    return prisma.projects.findFirst({
      where: { AND: [{ id: projectId, deleted_at: null }, scope] },
      select: {
        id: true,
        reference: true,
        status: true,
        client_user_id: true,
        organisation_id: true,
        service_requests: { select: { id: true } },
      },
    });
  },

  findQuote(quoteId: string) {
    return prisma.quotes.findUnique({
      where: { id: quoteId },
      select: {
        id: true,
        reference: true,
        project_id: true,
        status: true,
        currency: true,
        subtotal: true,
        discount_total: true,
        tax_total: true,
        quote_items: {
          select: {
            service_request_id: true,
            description: true,
            quantity: true,
            unit_price: true,
            line_total: true,
          },
          orderBy: [{ sort_order: 'asc' }, { created_at: 'asc' }],
        },
      },
    });
  },

  /** An invoice of the quote that is not void (a quote is invoiced once at a time). */
  liveInvoiceForQuote(tx: Tx, quoteId: string) {
    return tx.invoices.findFirst({
      where: { quote_id: quoteId, status: { not: 'void' } },
      select: { id: true, reference: true, status: true },
    });
  },

  taxRates(tx: Tx) {
    return tx.tax_rates.findMany({
      select: { rate_percent: true, is_default: true, effective_from: true, effective_to: true },
      orderBy: [{ is_default: 'desc' }, { effective_from: 'desc' }],
    });
  },

  createDraftInvoice(tx: Tx, data: Prisma.invoicesUncheckedCreateInput) {
    return tx.invoices.create({ data, select: { id: true, reference: true } });
  },

  async createInvoiceItems(
    tx: Tx,
    invoiceId: string,
    items: readonly Omit<Prisma.invoice_itemsCreateManyInput, 'invoice_id'>[],
  ): Promise<void> {
    await tx.invoice_items.createMany({
      data: items.map((i) => ({ ...i, invoice_id: invoiceId })),
    });
  },

  /** draft -> issued with its dates; false when it was no longer a draft. */
  async issue(
    tx: Tx,
    invoiceId: string,
    issuedAt: Date,
    dueAt: Date,
    billingSnapshot: Prisma.InputJsonObject,
  ): Promise<boolean> {
    const result = await tx.invoices.updateMany({
      where: { id: invoiceId, status: 'draft' },
      data: {
        status: 'issued',
        issued_at: issuedAt,
        due_at: dueAt,
        billing_snapshot: billingSnapshot,
        updated_at: issuedAt,
      },
    });
    return result.count === 1;
  },

  async markVoid(tx: Tx, invoiceId: string, from: string): Promise<boolean> {
    const result = await tx.invoices.updateMany({
      where: { id: invoiceId, status: from, amount_paid: 0 },
      data: { status: 'void', updated_at: new Date() },
    });
    return result.count === 1;
  },

  /** Payments of the invoice by status (to decide whether it can be voided). */
  invoicePayments(tx: Tx, invoiceId: string) {
    return tx.payments.findMany({
      where: { invoice_id: invoiceId },
      select: {
        id: true,
        reference: true,
        status: true,
        payment_proofs: { select: { id: true, status: true } },
      },
    });
  },

  /* Payments -------------------------------------------------------------- */

  async listPayments(input: {
    where: Prisma.paymentsWhereInput;
    orderBy: Prisma.paymentsOrderByWithRelationInput[];
    skip: number;
    take: number;
  }) {
    const [rows, total] = await prisma.$transaction([
      prisma.payments.findMany({ ...input, select: adminPaymentSelect }),
      prisma.payments.count({ where: input.where }),
    ]);
    return { rows, total };
  },

  findPayment(paymentId: string, scope: Prisma.paymentsWhereInput, db: Db = prisma) {
    return db.payments.findFirst({
      where: { AND: [{ id: paymentId }, scope] },
      select: adminPaymentSelect,
    });
  },

  findByIdempotencyKey(hashedKey: string) {
    return prisma.payments.findUnique({
      where: { idempotency_key: hashedKey },
      select: { id: true, invoice_id: true, amount: true, method: true },
    });
  },

  findByProviderReference(reference: string, db: Db = prisma) {
    return db.payments.findUnique({
      where: { provider_reference: reference },
      select: { id: true, reference: true, invoice_id: true },
    });
  },

  createRecordedPayment(tx: Tx, data: Prisma.paymentsUncheckedCreateInput) {
    return tx.payments.create({ data, select: { id: true, reference: true } });
  },

  /** pending|initiated -> rejected or failed. Returns rows changed. */
  async closePayment(
    tx: Tx,
    paymentId: string,
    status: 'rejected' | 'failed',
    reason: string,
  ): Promise<number> {
    const result = await tx.payments.updateMany({
      where: { id: paymentId, status: { in: ['initiated', 'pending'] } },
      data: { status, failure_reason: reason, updated_at: new Date() },
    });
    return result.count;
  },

  /** SELECT ... FOR UPDATE: holds the invoice row until the transaction ends. */
  async lockInvoice(tx: Tx, invoiceId: string): Promise<void> {
    await tx.$queryRaw`SELECT id FROM invoices WHERE id = ${invoiceId}::uuid FOR UPDATE`;
  },

  async lockPayment(tx: Tx, paymentId: string): Promise<void> {
    await tx.$queryRaw`SELECT id FROM payments WHERE id = ${paymentId}::uuid FOR UPDATE`;
  },

  /* Proofs ---------------------------------------------------------------- */

  async listProofs(input: {
    where: Prisma.payment_proofsWhereInput;
    orderBy: Prisma.payment_proofsOrderByWithRelationInput[];
    skip: number;
    take: number;
  }) {
    const [rows, total] = await prisma.$transaction([
      prisma.payment_proofs.findMany({ ...input, select: proofSelect }),
      prisma.payment_proofs.count({ where: input.where }),
    ]);
    return { rows, total };
  },

  findProof(proofId: string, scope: Prisma.payment_proofsWhereInput, db: Db = prisma) {
    return db.payment_proofs.findFirst({
      where: { AND: [{ id: proofId }, scope] },
      select: proofSelect,
    });
  },

  /** pending -> accepted|rejected, once. Returns rows changed. */
  async reviewProof(
    tx: Tx,
    where: Prisma.payment_proofsWhereInput,
    data: { status: 'accepted' | 'rejected'; reviewedBy: string; reason: string | null },
  ): Promise<number> {
    const now = new Date();
    const result = await tx.payment_proofs.updateMany({
      where: { ...where, status: 'pending' },
      data: {
        status: data.status,
        reviewed_by: data.reviewedBy,
        reviewed_at: now,
        reject_reason: data.reason,
        updated_at: now,
      },
    });
    return result.count;
  },

  /* Summary --------------------------------------------------------------- */

  /**
   * Every total of the finance summary in five grouped queries (no per-row queries):
   * invoiced and collected in the period, outstanding and overdue now, proofs waiting.
   */
  summary(input: {
    from: Date;
    toExclusive: Date;
    today: Date;
    invoiceScope: Prisma.invoicesWhereInput;
  }) {
    const scope = input.invoiceScope;
    const unpaid = { status: { in: UNPAID_INVOICE_STATUSES } };
    return Promise.all([
      prisma.invoices.groupBy({
        by: ['currency'],
        where: {
          AND: [
            scope,
            { status: { notIn: ['draft', 'void'] } },
            { issued_at: { gte: input.from, lt: input.toExclusive } },
          ],
        },
        _sum: { total: true },
        _count: { _all: true },
      }),
      prisma.payments.groupBy({
        by: ['currency'],
        where: {
          status: 'confirmed',
          confirmed_at: { gte: input.from, lt: input.toExclusive },
          invoices: scope,
        },
        _sum: { amount: true },
        _count: { _all: true },
      }),
      prisma.invoices.groupBy({
        by: ['currency'],
        where: { AND: [scope, unpaid] },
        _sum: { total: true, amount_paid: true },
        _count: { _all: true },
      }),
      prisma.invoices.groupBy({
        by: ['currency'],
        where: {
          AND: [scope, unpaid, { OR: [{ status: 'overdue' }, { due_at: { lt: input.today } }] }],
        },
        _sum: { total: true, amount_paid: true },
        _count: { _all: true },
      }),
      prisma.payments.groupBy({
        by: ['currency'],
        where: {
          status: 'pending',
          payment_proofs: { some: { status: 'pending' } },
          invoices: scope,
        },
        _sum: { amount: true },
        _count: { _all: true },
      }),
    ]);
  },
};
