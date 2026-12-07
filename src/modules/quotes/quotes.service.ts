import type { Prisma } from '@prisma/client';
import { businessToday, formatDate } from '../../common/dates.js';
import { AppError, NotFoundError } from '../../common/errors.js';
import { formatMoney, ZERO } from '../../common/money.js';
import type { AuthUser } from '../../common/types.js';
import { auditService, type AuditContext } from '../../services/audit.service.js';
import {
  assertCanManageBilling,
  billingProjectWhere,
} from '../../services/billing-access.service.js';
import { notificationService } from '../../services/notification.service.js';
import { pdfDate, renderPdf } from '../../services/pdf.service.js';
import { settingsService } from '../../services/settings.service.js';
import { changeProjectAndRequests, recordStatusHistory } from '../../services/status-machine.js';
import { rateBehind } from '../invoices/invoice-math.js';
import { formatQuantity, formatUnitPrice } from '../invoices/invoices.mapper.js';
import { invoicesRepository } from '../invoices/invoices.repository.js';
import { freezeInvoicePdf, issuerSnapshot } from '../invoices/invoices.service.js';
import { projectsRepository } from '../projects/projects.repository.js';
import { isPastValidity, toQuoteResponse } from './quotes.mapper.js';
import { quotesRepository, type QuoteRow } from './quotes.repository.js';
import type {
  AcceptQuoteBody,
  DeclineQuoteBody,
  QuoteRequestBody,
  RequestQuoteChangesBody,
} from './quotes.schema.js';

/** Projects that are finished; no custom quote can be asked for them. */
const CLOSED_PROJECT = new Set(['completed', 'cancelled', 'refunded']);

async function loadQuote(user: AuthUser, quoteId: string): Promise<QuoteRow> {
  const quote = await quotesRepository.findVisible(quoteId, billingProjectWhere(user));
  if (!quote) throw new NotFoundError('Quote not found');
  return quote;
}

function assertSent(quote: QuoteRow): void {
  if (quote.status !== 'sent') {
    throw new AppError(409, 'QUOTE_NOT_OPEN', `This quote is ${quote.status}`, {
      status: quote.status,
    });
  }
}

/** Organisation details when the project has an organisation, otherwise the client's own. */
export function billingSnapshot(
  party: Awaited<ReturnType<typeof quotesRepository.billingParty>>,
  taxRatePercent: string,
): Prisma.InputJsonObject {
  const { user, organisation } = party;
  if (organisation) {
    return {
      type: 'organisation',
      name: organisation.name,
      tax_no: organisation.tax_no,
      email: organisation.billing_email ?? user?.email ?? null,
      phone: organisation.billing_phone ?? user?.phone ?? null,
      address: organisation.billing_address,
      country: organisation.country,
      contact_name: user?.full_name ?? null,
      tax_rate_percent: taxRatePercent,
    };
  }
  return {
    type: 'individual',
    name: user?.full_name ?? null,
    email: user?.email ?? null,
    phone: user?.phone ?? null,
    tax_rate_percent: taxRatePercent,
  };
}

export const quotesService = {
  async listForProject(user: AuthUser, projectId: string) {
    const project = await projectsRepository.findVisible(projectId, billingProjectWhere(user));
    if (!project) throw new NotFoundError('Project not found');
    const rows = await quotesRepository.listForProject(project.id);
    return { results: rows.map(toQuoteResponse) };
  },

  async get(user: AuthUser, quoteId: string) {
    return toQuoteResponse(await loadQuote(user, quoteId));
  },

  /**
   * Accepts a sent quote: in one transaction the quote is accepted, the terms consent
   * recorded, the invoice issued and the project and its requests move to awaiting_payment.
   */
  async accept(user: AuthUser, quoteId: string, body: AcceptQuoteBody, context: AuditContext) {
    const quote = await loadQuote(user, quoteId);
    await assertCanManageBilling(user, quote.projects);
    assertSent(quote);
    if (quote.projects.status !== 'quote_sent') {
      throw new AppError(
        409,
        'INVALID_STATUS_TRANSITION',
        `The project is "${quote.projects.status}", so this quote cannot be accepted`,
        { entity: 'project', from: quote.projects.status, to: 'awaiting_payment' },
      );
    }
    if (isPastValidity(quote)) {
      await quotesRepository.transaction(async (tx) => {
        if ((await quotesRepository.markExpired(tx, quote.id)) === 1) {
          await recordStatusHistory(
            tx,
            'quote',
            quote.id,
            'sent',
            'expired',
            null,
            'Validity passed',
          );
        }
      });
      throw new AppError(422, 'QUOTE_EXPIRED', 'This quote has expired; ask us for a new one', {
        valid_until: quote.valid_until ? formatDate(quote.valid_until) : null,
      });
    }
    const contact = await quotesRepository.findUserContact(user.id);
    if (!contact?.email_verified_at) {
      throw new AppError(
        403,
        'EMAIL_NOT_VERIFIED',
        'Verify your email address before accepting a quote',
      );
    }

    const dueDays = await settingsService.invoiceDueDays();
    const issuer = await issuerSnapshot();
    const invoice = await quotesRepository.transaction(async (tx) => {
      if ((await quotesRepository.markAccepted(tx, quote.id, user.id, body.terms_version)) === 0) {
        throw new AppError(409, 'QUOTE_NOT_OPEN', 'This quote was already answered');
      }
      await recordStatusHistory(tx, 'quote', quote.id, 'sent', 'accepted', user.id);
      await projectsRepository.insertTermsConsent(tx, {
        userId: user.id,
        projectId: quote.project_id,
        version: body.terms_version,
        ipAddress: context.ipAddress,
        userAgent: context.userAgent,
        source: 'quote_accept',
      });

      const knownRates = (await invoicesRepository.taxRates(tx)).map((r) => r.rate_percent);
      const rate = rateBehind(quote.subtotal, quote.discount_total, quote.tax_total, knownRates);
      const party = await quotesRepository.billingParty(
        quote.projects.client_user_id,
        quote.projects.organisation_id,
        tx,
      );
      const today = businessToday();
      const created = await invoicesRepository.createFromQuote(tx, {
        projectId: quote.project_id,
        quoteId: quote.id,
        organisationId: quote.projects.organisation_id,
        clientUserId: quote.projects.client_user_id,
        currency: quote.currency,
        subtotal: quote.subtotal,
        discountTotal: quote.discount_total,
        taxTotal: quote.tax_total,
        total: quote.total,
        billingSnapshot: { ...billingSnapshot(party, rate.toFixed(2)), issuer },
        issuedAt: new Date(),
        dueAt: new Date(today.getTime() + dueDays * 86_400_000),
        items: quote.quote_items.map((item) => ({
          service_request_id: item.service_request_id,
          description: item.description,
          quantity: item.quantity,
          unit_price: item.unit_price,
          line_total: item.line_total,
        })),
      });
      await recordStatusHistory(tx, 'invoice', created.id, null, 'issued', user.id);

      await changeProjectAndRequests(tx, quote.project_id, 'quote_sent', 'awaiting_payment', {
        actorId: user.id,
        actor: 'system',
        reason: `Quote ${quote.reference} accepted`,
      });
      await auditService.log({
        action: 'quote.accept',
        entityType: 'quote',
        entityId: quote.id,
        before: { status: quote.status },
        after: {
          status: 'accepted',
          terms_version: body.terms_version,
          invoice_id: created.id,
          invoice_reference: created.reference,
          total: formatMoney(created.total),
        },
        context,
        tx,
      });
      return created;
    });

    // The issued invoice's PDF is rendered and stored now (retried by a job if it fails).
    await freezeInvoicePdf(invoice.id);
    notificationService.notifyQuoteOutcome({ quoteId: quote.id, outcome: 'accepted' });
    return {
      quote: toQuoteResponse(await loadQuote(user, quote.id)),
      invoice: {
        id: invoice.id,
        reference: invoice.reference,
        status: invoice.status,
        currency: invoice.currency,
        total: formatMoney(invoice.total),
        due_at: invoice.due_at ? formatDate(invoice.due_at) : null,
      },
    };
  },

  /** Declines a sent quote; the project goes back to under_review for a new quote. */
  async decline(user: AuthUser, quoteId: string, body: DeclineQuoteBody, context: AuditContext) {
    const quote = await loadQuote(user, quoteId);
    await assertCanManageBilling(user, quote.projects);
    assertSent(quote);

    await quotesRepository.transaction(async (tx) => {
      if ((await quotesRepository.markDeclined(tx, quote.id)) === 0) {
        throw new AppError(409, 'QUOTE_NOT_OPEN', 'This quote was already answered');
      }
      await recordStatusHistory(tx, 'quote', quote.id, 'sent', 'declined', user.id, body.reason);
      if (quote.projects.status === 'quote_sent') {
        await changeProjectAndRequests(tx, quote.project_id, 'quote_sent', 'under_review', {
          actorId: user.id,
          actor: 'system',
          reason: `Quote ${quote.reference} declined: ${body.reason}`,
        });
      }
      await auditService.log({
        action: 'quote.decline',
        entityType: 'quote',
        entityId: quote.id,
        before: { status: quote.status },
        after: { status: 'declined', reason: body.reason },
        context,
        tx,
      });
    });
    notificationService.notifyQuoteOutcome({
      quoteId: quote.id,
      outcome: 'declined',
      reason: body.reason,
    });
    return toQuoteResponse(await loadQuote(user, quote.id));
  },

  /**
   * The client asks for changes to a sent quote (e.g. fewer minutes, another turnaround).
   * The quote stays "sent" (it can still be accepted or declined); the officer is told and
   * answers with a revised quote (a new version supersedes this one). Audited with the message.
   */
  async requestChanges(
    user: AuthUser,
    quoteId: string,
    body: RequestQuoteChangesBody,
    context: AuditContext,
  ) {
    const quote = await loadQuote(user, quoteId);
    await assertCanManageBilling(user, quote.projects);
    assertSent(quote);
    const requestedAt = new Date();
    await auditService.log({
      action: 'quote.request_changes',
      entityType: 'quote',
      entityId: quote.id,
      before: { status: quote.status },
      after: { status: quote.status, message: body.message },
      context,
    });
    notificationService.notifyQuoteChangesRequested({
      quoteId: quote.id,
      requestedBy: user.id,
      message: body.message,
    });
    return {
      quote: toQuoteResponse(quote),
      change_request: { message: body.message, requested_at: requestedAt.toISOString() },
    };
  },

  /** Saves a custom quote request as an enquiry (type quote) for staff. */
  async requestQuote(user: AuthUser, projectId: string, body: QuoteRequestBody) {
    const project = await projectsRepository.findVisible(projectId, billingProjectWhere(user));
    if (!project) throw new NotFoundError('Project not found');
    if (CLOSED_PROJECT.has(project.status)) {
      throw new AppError(409, 'PROJECT_LOCKED', `This project is ${project.status}`, {
        status: project.status,
      });
    }
    const contact = await quotesRepository.findUserContact(user.id);
    const enquiry = await quotesRepository.insertQuoteEnquiry({
      name: contact?.full_name ?? 'Client',
      email: contact?.email ?? null,
      phone: contact?.phone ?? null,
      subject: `Custom quote for ${project.reference}: ${project.title}`.slice(0, 200),
      message: body.message,
    });
    notificationService.notifyQuoteRequest({ enquiryId: enquiry.id, projectId: project.id });
    return { ...enquiry, project_id: project.id };
  },

  /** The quote as a PDF, generated on request (not stored). */
  async pdf(user: AuthUser, quoteId: string, context: AuditContext) {
    const quote = await loadQuote(user, quoteId);
    const businessName = await settingsService.businessName();
    const totals: [string, string][] = [['Subtotal', formatMoney(quote.subtotal)]];
    if (quote.discount_total.greaterThan(ZERO)) {
      totals.push(['Discount', `-${formatMoney(quote.discount_total)}`]);
    }
    totals.push(['Tax', formatMoney(quote.tax_total)], ['Total', formatMoney(quote.total)]);

    const buffer = await renderPdf({
      businessName,
      title: 'Quote',
      reference: quote.reference,
      details: [
        ['Date', pdfDate(quote.sent_at ?? quote.created_at)],
        ['Project', `${quote.projects.reference} - ${quote.projects.title}`],
        ['Status', quote.status],
        ['Valid until', quote.valid_until ? formatDate(quote.valid_until) : '-'],
      ],
      items: quote.quote_items.map((item) => ({
        description: item.description,
        quantity: `${formatQuantity(item.quantity)} ${item.unit.replace(/_/g, ' ')}`,
        unitPrice: formatUnitPrice(item.unit_price),
        lineTotal: formatMoney(item.line_total),
      })),
      currency: quote.currency,
      totals,
      notes: quote.notes,
    });
    await auditService.log({
      action: 'quote.pdf.download',
      entityType: 'quote',
      entityId: quote.id,
      context,
    });
    return { buffer, fileName: `${quote.reference}.pdf` };
  },
};

/**
 * Housekeeping: "sent" quotes whose valid_until has passed become "expired" (with history).
 * When the project is still waiting on that quote (quote_sent), it and its open requests go
 * back to under_review (system), and staff holding quotes:create are alerted. Safe to run
 * twice. Returns the number of quotes expired.
 */
export async function expireOverdueQuotes(now = new Date()): Promise<number> {
  let count = 0;
  for (const quote of await quotesRepository.findSentBefore(businessToday(now))) {
    const expired = await quotesRepository.transaction(async (tx) => {
      if ((await quotesRepository.markExpired(tx, quote.id)) === 0) return false;
      await recordStatusHistory(tx, 'quote', quote.id, 'sent', 'expired', null, 'Validity passed');
      if ((await quotesRepository.projectStatus(tx, quote.project_id)) === 'quote_sent') {
        await changeProjectAndRequests(tx, quote.project_id, 'quote_sent', 'under_review', {
          actorId: null,
          actor: 'system',
          reason: `Quote ${quote.reference} expired`,
        });
      }
      return true;
    });
    if (expired) {
      count += 1;
      notificationService.notifyQuoteOutcome({ quoteId: quote.id, outcome: 'expired' });
    }
  }
  return count;
}
