import type { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma.js';

type Tx = Prisma.TransactionClient;
type Db = Tx | typeof prisma;

export const paymentSelect = {
  id: true,
  reference: true,
  invoice_id: true,
  client_user_id: true,
  method: true,
  provider: true,
  provider_reference: true,
  idempotency_key: true,
  amount: true,
  currency: true,
  status: true,
  payer_phone: true,
  initiated_at: true,
  confirmed_at: true,
  failure_reason: true,
  provider_response: true,
  expires_at: true,
  created_at: true,
  updated_at: true,
  invoices: {
    select: {
      id: true,
      reference: true,
      project_id: true,
      status: true,
      total: true,
      amount_paid: true,
      currency: true,
      billing_snapshot: true,
      projects: {
        select: {
          id: true,
          reference: true,
          title: true,
          status: true,
          client_user_id: true,
          organisation_id: true,
        },
      },
    },
  },
  payment_proofs: {
    select: { id: true, file_id: true, status: true, reject_reason: true, created_at: true },
    orderBy: { created_at: 'asc' },
  },
} satisfies Prisma.paymentsSelect;
export type PaymentRow = Prisma.paymentsGetPayload<{ select: typeof paymentSelect }>;

/** Payment statuses that are still running. */
export const OPEN_PAYMENT_STATUSES = ['initiated', 'pending'] as const;

export const paymentsRepository = {
  transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    return prisma.$transaction(fn, { timeout: 15_000 });
  },

  async listPage(input: {
    where: Prisma.paymentsWhereInput;
    orderBy: Prisma.paymentsOrderByWithRelationInput[];
    skip: number;
    take: number;
  }) {
    const [rows, total] = await prisma.$transaction([
      prisma.payments.findMany({
        where: input.where,
        select: paymentSelect,
        orderBy: input.orderBy,
        skip: input.skip,
        take: input.take,
      }),
      prisma.payments.count({ where: input.where }),
    ]);
    return { rows, total };
  },

  findVisible(paymentId: string, invoiceWhere: Prisma.invoicesWhereInput) {
    return prisma.payments.findFirst({
      where: { id: paymentId, invoices: invoiceWhere },
      select: paymentSelect,
    });
  },

  findById(paymentId: string, db: Db = prisma) {
    return db.payments.findUnique({ where: { id: paymentId }, select: paymentSelect });
  },

  findByIdempotencyKey(key: string, db: Db = prisma) {
    return db.payments.findUnique({ where: { idempotency_key: key }, select: paymentSelect });
  },

  /** SELECT ... FOR UPDATE on the payment row. */
  async lock(tx: Tx, paymentId: string): Promise<void> {
    await tx.$queryRaw`SELECT id FROM payments WHERE id = ${paymentId}::uuid FOR UPDATE`;
  },

  create(
    tx: Tx,
    data: {
      invoiceId: string;
      clientUserId: string;
      method: string;
      provider: string | null;
      idempotencyKey: string;
      amount: Prisma.Decimal;
      currency: string;
      status: 'initiated' | 'pending';
      payerPhone: string | null;
      expiresAt: Date;
    },
  ) {
    return tx.payments.create({
      data: {
        invoice_id: data.invoiceId,
        client_user_id: data.clientUserId,
        method: data.method,
        provider: data.provider,
        idempotency_key: data.idempotencyKey,
        amount: data.amount,
        currency: data.currency,
        status: data.status,
        payer_phone: data.payerPhone,
        expires_at: data.expiresAt,
      },
      select: { id: true, reference: true, status: true },
    });
  },

  /** Changes a payment only while it is still initiated or pending. Returns rows changed. */
  async updateIfOpen(
    db: Db,
    paymentId: string,
    data: Prisma.paymentsUpdateManyMutationInput,
    from: readonly string[] = OPEN_PAYMENT_STATUSES,
  ): Promise<number> {
    const result = await db.payments.updateMany({
      where: { id: paymentId, status: { in: [...from] } },
      data: { ...data, updated_at: new Date() },
    });
    return result.count;
  },

  /** Adds a confirmed payment to the invoice; marks it paid when nothing is left. */
  async addToInvoice(tx: Tx, invoiceId: string, amount: Prisma.Decimal) {
    const invoice = await tx.invoices.findUniqueOrThrow({
      where: { id: invoiceId },
      select: { status: true, total: true, amount_paid: true },
    });
    const amountPaid = invoice.amount_paid.plus(amount);
    const paid = amountPaid.greaterThanOrEqualTo(invoice.total);
    const status = paid ? 'paid' : 'partially_paid';
    await tx.invoices.update({
      where: { id: invoiceId },
      data: {
        amount_paid: amountPaid,
        status,
        ...(paid && { paid_at: new Date() }),
        updated_at: new Date(),
      },
    });
    return { from: invoice.status, to: status, paid, amountPaid };
  },

  /** Pending mobile money, card and PayPal payments with a provider reference, oldest first. */
  findPollable(limit: number) {
    return prisma.payments.findMany({
      where: {
        status: 'pending',
        method: { in: ['airtel_money', 'tnm_mpamba', 'card', 'paypal'] },
        provider_reference: { not: null },
      },
      select: { id: true, provider: true, provider_reference: true },
      orderBy: { initiated_at: 'asc' },
      take: limit,
    });
  },

  /**
   * Open payments whose expires_at has passed, oldest first. A bank transfer whose proof is
   * being reviewed never expires (staff decide it).
   */
  findExpired(now: Date, limit: number) {
    return prisma.payments.findMany({
      where: {
        status: { in: [...OPEN_PAYMENT_STATUSES] },
        expires_at: { lt: now },
        payment_proofs: { none: { status: 'pending' } },
      },
      select: { id: true, status: true, provider: true, provider_reference: true },
      orderBy: { expires_at: 'asc' },
      take: limit,
    });
  },

  /** "initiated" payments with no provider reference started before `before`. */
  findAbandoned(before: Date) {
    return prisma.payments.findMany({
      where: { status: 'initiated', provider_reference: null, initiated_at: { lt: before } },
      select: { id: true },
      take: 500,
    });
  },

  /** A proof file: the client's own upload, kind proof, on the given project. */
  findProofFile(fileId: string, userId: string, projectId: string) {
    return prisma.files.findFirst({
      where: {
        id: fileId,
        uploaded_by: userId,
        project_id: projectId,
        kind: 'proof',
        deleted_at: null,
      },
      select: { id: true, upload_status: true, scan_status: true },
    });
  },

  insertProof(tx: Tx, data: { paymentId: string; fileId: string; userId: string }) {
    return tx.payment_proofs.create({
      data: { payment_id: data.paymentId, file_id: data.fileId, submitted_by: data.userId },
      select: { id: true, status: true, created_at: true },
    });
  },
};
