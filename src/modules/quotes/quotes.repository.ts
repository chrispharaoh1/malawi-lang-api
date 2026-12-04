import type { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma.js';

export const quoteSelect = {
  id: true,
  reference: true,
  project_id: true,
  version: true,
  status: true,
  currency: true,
  subtotal: true,
  discount_total: true,
  tax_total: true,
  total: true,
  valid_until: true,
  sent_at: true,
  accepted_at: true,
  accepted_by: true,
  terms_version: true,
  notes: true,
  created_at: true,
  updated_at: true,
  quote_items: {
    select: {
      id: true,
      service_request_id: true,
      description: true,
      quantity: true,
      unit: true,
      unit_price: true,
      modifiers: true,
      line_total: true,
      sort_order: true,
    },
    orderBy: [{ sort_order: 'asc' }, { created_at: 'asc' }],
  },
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
} satisfies Prisma.quotesSelect;
export type QuoteRow = Prisma.quotesGetPayload<{ select: typeof quoteSelect }>;

/** Clients never see draft quotes. */
const NOT_DRAFT = { status: { not: 'draft' } } as const;

export const quotesRepository = {
  transaction<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    return prisma.$transaction(fn, { timeout: 15_000 });
  },

  listForProject(projectId: string) {
    return prisma.quotes.findMany({
      where: { project_id: projectId, ...NOT_DRAFT },
      select: quoteSelect,
      orderBy: [{ version: 'desc' }],
    });
  },

  findVisible(quoteId: string, projectWhere: Prisma.projectsWhereInput) {
    return prisma.quotes.findFirst({
      where: { id: quoteId, ...NOT_DRAFT, projects: projectWhere },
      select: quoteSelect,
    });
  },

  /** "sent" quotes valid until a date before `today`. */
  findSentBefore(today: Date) {
    return prisma.quotes.findMany({
      where: { status: 'sent', valid_until: { lt: today } },
      select: { id: true, reference: true, project_id: true },
      take: 500,
    });
  },

  async projectStatus(tx: Prisma.TransactionClient, projectId: string): Promise<string | null> {
    const row = await tx.projects.findUnique({
      where: { id: projectId },
      select: { status: true },
    });
    return row?.status ?? null;
  },

  /** sent -> expired; returns the number of rows changed. */
  async markExpired(tx: Prisma.TransactionClient, quoteId: string): Promise<number> {
    const result = await tx.quotes.updateMany({
      where: { id: quoteId, status: 'sent' },
      data: { status: 'expired', updated_at: new Date() },
    });
    return result.count;
  },

  /** sent -> accepted, only if still sent (so accepting twice changes nothing). */
  async markAccepted(
    tx: Prisma.TransactionClient,
    quoteId: string,
    userId: string,
    termsVersion: string,
  ): Promise<number> {
    const now = new Date();
    const result = await tx.quotes.updateMany({
      where: { id: quoteId, status: 'sent' },
      data: {
        status: 'accepted',
        accepted_at: now,
        accepted_by: userId,
        terms_version: termsVersion,
        updated_at: now,
      },
    });
    return result.count;
  },

  async markDeclined(tx: Prisma.TransactionClient, quoteId: string): Promise<number> {
    const result = await tx.quotes.updateMany({
      where: { id: quoteId, status: 'sent' },
      data: { status: 'declined', updated_at: new Date() },
    });
    return result.count;
  },

  /** Who the invoice is for: the user, and their organisation when the project has one. */
  async billingParty(userId: string, organisationId: string | null, tx: Prisma.TransactionClient) {
    const [user, organisation] = await Promise.all([
      tx.users.findUnique({
        where: { id: userId },
        select: { full_name: true, email: true, phone: true },
      }),
      organisationId
        ? tx.organisations.findUnique({
            where: { id: organisationId },
            select: {
              name: true,
              tax_no: true,
              billing_email: true,
              billing_phone: true,
              billing_address: true,
              country: true,
            },
          })
        : null,
    ]);
    return { user, organisation };
  },

  findUserContact(userId: string) {
    return prisma.users.findUnique({
      where: { id: userId },
      select: { full_name: true, email: true, phone: true, email_verified_at: true },
    });
  },

  insertQuoteEnquiry(data: {
    name: string;
    email: string | null;
    phone: string | null;
    subject: string;
    message: string;
  }) {
    return prisma.enquiries.create({
      data: {
        enquiry_type: 'quote',
        name: data.name,
        email: data.email,
        phone: data.phone,
        subject: data.subject,
        message: data.message,
        source: 'client_portal',
        // Privacy was accepted when the client registered.
        consent_privacy: true,
      },
      select: { id: true, enquiry_type: true, status: true, subject: true, created_at: true },
    });
  },
};
