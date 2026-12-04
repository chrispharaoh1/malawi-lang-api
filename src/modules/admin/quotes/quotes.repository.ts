import type { Prisma } from '@prisma/client';
import { prisma } from '../../../lib/prisma.js';
import { quoteSelect } from '../../quotes/quotes.repository.js';

type Tx = Prisma.TransactionClient;
type Db = Tx | typeof prisma;

export const adminQuoteSelect = {
  ...quoteSelect,
  prepared_by: true,
  users_quotes_prepared_byTousers: { select: { id: true, full_name: true } },
  projects: {
    select: {
      ...quoteSelect.projects.select,
      currency: true,
      users_projects_client_user_idTousers: {
        select: { id: true, full_name: true, email: true },
      },
    },
  },
} satisfies Prisma.quotesSelect;
export type AdminQuoteRow = Prisma.quotesGetPayload<{ select: typeof adminQuoteSelect }>;

/** Quotes of projects that are not deleted and are in the staff scope. */
const inScope = (
  projectScope: Prisma.projectsWhereInput,
  extra: Prisma.quotesWhereInput = {},
): Prisma.quotesWhereInput => ({
  AND: [{ projects: { AND: [{ deleted_at: null }, projectScope] } }, extra],
});

export interface ItemData {
  service_request_id: string | null;
  description: string;
  quantity: Prisma.Decimal;
  unit: string;
  unit_price: Prisma.Decimal;
  modifiers: Prisma.InputJsonValue;
  line_total: Prisma.Decimal;
  sort_order: number;
}

export const adminQuotesRepository = {
  transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    return prisma.$transaction(fn);
  },

  async list(args: {
    projectScope: Prisma.projectsWhereInput;
    where: Prisma.quotesWhereInput;
    orderBy: Prisma.quotesOrderByWithRelationInput[];
    skip: number;
    take: number;
  }) {
    const where = inScope(args.projectScope, args.where);
    const [rows, count] = await Promise.all([
      prisma.quotes.findMany({
        where,
        orderBy: args.orderBy,
        skip: args.skip,
        take: args.take,
        select: adminQuoteSelect,
      }),
      prisma.quotes.count({ where }),
    ]);
    return { rows, count };
  },

  findInScope(quoteId: string, projectScope: Prisma.projectsWhereInput, db: Db = prisma) {
    return db.quotes.findFirst({
      where: inScope(projectScope, { id: quoteId }),
      select: adminQuoteSelect,
    });
  },

  /** A project in scope, for creating a quote. */
  findProject(projectId: string, projectScope: Prisma.projectsWhereInput) {
    return prisma.projects.findFirst({
      where: { AND: [{ id: projectId, deleted_at: null }, projectScope] },
      select: { id: true, reference: true, status: true, currency: true },
    });
  },

  projectStatus(tx: Tx, projectId: string) {
    return tx.projects.findUniqueOrThrow({
      where: { id: projectId },
      select: { status: true },
    });
  },

  /** The project's requests that are not cancelled, with what pricing needs. */
  requestsForQuote(projectId: string) {
    return prisma.service_requests.findMany({
      where: { project_id: projectId, status: { not: 'cancelled' } },
      orderBy: { created_at: 'asc' },
      select: {
        id: true,
        reference: true,
        quantity: true,
        unit: true,
        unit_price: true,
        line_total: true,
        difficulty: true,
        options: true,
        estimated_by_system: true,
        services: { select: { code: true, name: true } },
        files: { select: { original_name: true } },
        turnaround_options: { select: { code: true } },
        languages_service_requests_source_language_idTolanguages: { select: { code: true } },
        languages_service_requests_target_language_idTolanguages: { select: { code: true } },
      },
    });
  },

  /** Ids of the project's requests that are not cancelled. */
  async openRequestIds(projectId: string): Promise<Set<string>> {
    const rows = await prisma.service_requests.findMany({
      where: { project_id: projectId, status: { not: 'cancelled' } },
      select: { id: true },
    });
    return new Set(rows.map((r) => r.id));
  },

  hasDraft(projectId: string, db: Db = prisma) {
    return db.quotes.findFirst({
      where: { project_id: projectId, status: 'draft' },
      select: { id: true, reference: true },
    });
  },

  async nextVersion(tx: Tx, projectId: string): Promise<number> {
    const last = await tx.quotes.aggregate({
      where: { project_id: projectId },
      _max: { version: true },
    });
    return (last._max.version ?? 0) + 1;
  },

  /** The default tax rate in effect on a date, or null when there is none. */
  async defaultTaxRateOn(date: Date): Promise<Prisma.Decimal | null> {
    const rate = await prisma.tax_rates.findFirst({
      where: {
        is_default: true,
        effective_from: { lte: date },
        OR: [{ effective_to: null }, { effective_to: { gte: date } }],
      },
      orderBy: { effective_from: 'desc' },
      select: { rate_percent: true },
    });
    return rate?.rate_percent ?? null;
  },

  createQuote(
    tx: Tx,
    data: Omit<Prisma.quotesUncheckedCreateInput, 'quote_items'>,
    items: readonly ItemData[],
  ) {
    return tx.quotes.create({
      data: { ...data, quote_items: { create: items.map((i) => ({ ...i })) } },
      select: { id: true },
    });
  },

  deleteItemsExcept(tx: Tx, quoteId: string, keepIds: readonly string[]) {
    return tx.quote_items.deleteMany({ where: { quote_id: quoteId, id: { notIn: [...keepIds] } } });
  },

  updateItem(tx: Tx, itemId: string, data: ItemData) {
    return tx.quote_items.update({
      where: { id: itemId },
      data: { ...data, updated_at: new Date() },
    });
  },

  createItem(tx: Tx, quoteId: string, data: ItemData) {
    return tx.quote_items.create({ data: { ...data, quote_id: quoteId } });
  },

  updateQuote(tx: Tx, quoteId: string, data: Prisma.quotesUncheckedUpdateInput) {
    return tx.quotes.update({
      where: { id: quoteId },
      data: { ...data, updated_at: new Date() },
      select: { id: true },
    });
  },

  /** draft -> sent only if still a draft; 1 when it changed. */
  async markSent(tx: Tx, quoteId: string, preparedBy: string): Promise<number> {
    const result = await tx.quotes.updateMany({
      where: { id: quoteId, status: 'draft' },
      data: {
        status: 'sent',
        sent_at: new Date(),
        prepared_by: preparedBy,
        updated_at: new Date(),
      },
    });
    return result.count;
  },

  /** Sent quotes of the project other than `quoteId`. */
  openSentQuotes(tx: Tx, projectId: string, quoteId: string) {
    return tx.quotes.findMany({
      where: { project_id: projectId, status: 'sent', id: { not: quoteId } },
      select: { id: true },
    });
  },

  async markSuperseded(tx: Tx, quoteId: string): Promise<number> {
    const result = await tx.quotes.updateMany({
      where: { id: quoteId, status: 'sent' },
      data: { status: 'superseded', updated_at: new Date() },
    });
    return result.count;
  },

  async deleteDraft(tx: Tx, quoteId: string): Promise<number> {
    const result = await tx.quotes.deleteMany({ where: { id: quoteId, status: 'draft' } });
    return result.count;
  },
};
