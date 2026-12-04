import type { PrismaClient } from '@prisma/client';
import { businessToday } from '../../src/common/dates.js';
import { Decimal, roundMoney, sum, ZERO } from '../../src/common/money.js';
import {
  changeProjectAndRequests,
  recordStatusHistory,
} from '../../src/services/status-machine.js';

/*
 * DEVELOPMENT ONLY. Stands in for the admin quote screens (a later step): makes a "sent"
 * quote from a project's service requests and moves the project (and its requests) to
 * quote_sent through the status machine, acting as staff.
 */

export interface MadeQuote {
  id: string;
  reference: string;
  version: number;
  currency: string;
  subtotal: string;
  taxRatePercent: string;
  taxTotal: string;
  total: string;
  validUntil: string;
}

export interface MakeQuoteOptions {
  /** Days the quote is valid (default 14). Negative values make an already expired quote (tests). */
  validDays?: number;
  /** Tax rate to use instead of the default tax_rates row (tests). */
  taxRatePercent?: string;
  /** Create the quote as a draft (tests: drafts are hidden from clients). */
  draft?: boolean;
}

/** The default tax rate in effect today, or 0. */
async function defaultTaxRate(db: PrismaClient): Promise<Decimal> {
  const today = businessToday();
  const rate = await db.tax_rates.findFirst({
    where: {
      is_default: true,
      effective_from: { lte: today },
      OR: [{ effective_to: null }, { effective_to: { gte: today } }],
    },
    orderBy: { effective_from: 'desc' },
    select: { rate_percent: true },
  });
  return rate?.rate_percent ?? ZERO;
}

export async function makeQuote(
  db: PrismaClient,
  projectId: string,
  options: MakeQuoteOptions = {},
): Promise<MadeQuote> {
  const project = await db.projects.findFirst({
    where: { id: projectId, deleted_at: null },
    select: { id: true, reference: true, status: true, currency: true },
  });
  if (!project) throw new Error(`Project ${projectId} not found`);
  if (!['submitted', 'under_review', 'quote_sent'].includes(project.status)) {
    throw new Error(
      `Project ${project.reference} is "${project.status}"; submit it first (quotes are made for submitted, under_review or quote_sent projects)`,
    );
  }

  const requests = await db.service_requests.findMany({
    where: { project_id: project.id, status: { not: 'cancelled' } },
    orderBy: { created_at: 'asc' },
    select: {
      id: true,
      reference: true,
      quantity: true,
      unit: true,
      unit_price: true,
      line_total: true,
      services: { select: { name: true } },
      languages_service_requests_source_language_idTolanguages: { select: { code: true } },
      languages_service_requests_target_language_idTolanguages: { select: { code: true } },
    },
  });
  if (!requests.length) throw new Error(`Project ${project.reference} has no service requests`);

  const rate = options.taxRatePercent
    ? new Decimal(options.taxRatePercent)
    : await defaultTaxRate(db);
  const subtotal = sum(requests.map((r) => r.line_total));
  const taxTotal = roundMoney(subtotal.times(rate).dividedBy(100));
  const total = subtotal.plus(taxTotal);
  const validUntil = new Date(businessToday().getTime() + (options.validDays ?? 14) * 86_400_000);

  return db.$transaction(async (tx) => {
    const last = await tx.quotes.aggregate({
      where: { project_id: project.id },
      _max: { version: true },
    });
    // A new sent quote replaces any quote still open (a draft replaces nothing).
    const open = options.draft
      ? []
      : await tx.quotes.findMany({
          where: { project_id: project.id, status: 'sent' },
          select: { id: true },
        });
    for (const old of open) {
      await tx.quotes.update({ where: { id: old.id }, data: { status: 'superseded' } });
      await recordStatusHistory(tx, 'quote', old.id, 'sent', 'superseded', null, 'New quote');
    }

    const status = options.draft ? 'draft' : 'sent';
    const quote = await tx.quotes.create({
      data: {
        project_id: project.id,
        version: (last._max.version ?? 0) + 1,
        status,
        currency: project.currency,
        subtotal,
        discount_total: ZERO,
        tax_total: taxTotal,
        total,
        valid_until: validUntil,
        sent_at: options.draft ? null : new Date(),
        notes: 'Development quote (dev:make-quote).',
        quote_items: {
          create: requests.map((r, i) => {
            const source = r.languages_service_requests_source_language_idTolanguages?.code;
            const target = r.languages_service_requests_target_language_idTolanguages?.code;
            const pair = source ? ` (${source}${target ? ` to ${target}` : ''})` : '';
            return {
              service_request_id: r.id,
              description: `${r.services.name}${pair}, ${r.reference}`.slice(0, 255),
              quantity: r.quantity,
              unit: r.unit,
              unit_price: r.unit_price,
              line_total: r.line_total,
              sort_order: i,
            };
          }),
        },
      },
      select: { id: true, reference: true, version: true },
    });
    await recordStatusHistory(tx, 'quote', quote.id, null, status, null);

    if (!options.draft) {
      if (project.status === 'submitted') {
        await changeProjectAndRequests(tx, project.id, 'submitted', 'under_review', {
          actorId: null,
          actor: 'staff',
          reason: 'Reviewed (dev:make-quote)',
        });
      }
      if (project.status !== 'quote_sent') {
        await changeProjectAndRequests(tx, project.id, 'under_review', 'quote_sent', {
          actorId: null,
          actor: 'staff',
          reason: `Quote ${quote.reference} sent`,
        });
      }
    }

    return {
      id: quote.id,
      reference: quote.reference,
      version: quote.version,
      currency: project.currency,
      subtotal: subtotal.toFixed(2),
      taxRatePercent: rate.toFixed(2),
      taxTotal: taxTotal.toFixed(2),
      total: total.toFixed(2),
      validUntil: validUntil.toISOString().slice(0, 10),
    };
  });
}
