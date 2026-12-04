import type { Prisma } from '@prisma/client';
import { businessToday, formatDate } from '../../../common/dates.js';
import { AppError, NotFoundError, ValidationError } from '../../../common/errors.js';
import { Decimal, roundMoney, sum, ZERO, type Currency } from '../../../common/money.js';
import { buildPage, orderByArgs, pageArgs } from '../../../common/pagination.js';
import type { AuthUser } from '../../../common/types.js';
import type { Scope } from '../../../config/permissions.js';
import { staffProjectWhere } from '../../../services/admin-scope.js';
import { auditService, type AuditContext } from '../../../services/audit.service.js';
import { notificationService } from '../../../services/notification.service.js';
import { hasPermission } from '../../../services/permission.service.js';
import { settingsService } from '../../../services/settings.service.js';
import { changeProjectAndRequests, recordStatusHistory } from '../../../services/status-machine.js';
import { totalsFor } from '../../invoices/invoice-math.js';
import { toQuoteResponse } from '../../quotes/quotes.mapper.js';
import { priceRequest } from '../../service-requests/request-pricing.js';
import {
  adminQuotesRepository as repo,
  type AdminQuoteRow,
  type ItemData,
} from './quotes.repository.js';
import type {
  CreateQuoteBody,
  ListAdminQuotesQuery,
  PatchQuoteBody,
  QuoteItemInput,
} from './quotes.schema.js';

/*
 * Admin > Quotes (API_Endpoints.md, Phase 1). Staff only; quotes follow their project's
 * scope (services/admin-scope.ts). Money is Decimal throughout:
 *   line_total = quantity x unit_price (2 decimals)
 *   subtotal   = sum of line totals
 *   tax        = (subtotal - discount_total) x rate / 100, rate = the default tax rate in
 *                effect on the day the quote was created (0 when there is none)
 *   total      = subtotal - discount_total + tax
 */

/** Projects a quote can be prepared for (a submitted project moves to under_review). */
const QUOTABLE = new Set(['submitted', 'under_review']);
/** Quotes that can be revised into a new version. */
const REVISABLE = new Set(['sent', 'declined', 'expired']);
/** Projects a quote can be sent in: under_review, or quote_sent when replacing a sent quote. */
const SENDABLE_PROJECT = new Set(['under_review', 'quote_sent']);
const DAY_MS = 86_400_000;

interface Warning {
  code: string;
  message: string;
}
const NO_TAX_RATE: Warning = {
  code: 'NO_TAX_RATE',
  message: 'There is no default tax rate in effect; the quote has no tax',
};

function quoteError(status: number, code: string, message: string, details = {}) {
  return new AppError(status, code, message, Object.keys(details).length ? details : null);
}

async function loadQuote(user: AuthUser, scope: Scope, quoteId: string) {
  const row = await repo.findInScope(quoteId, staffProjectWhere(user, scope));
  if (!row) throw new NotFoundError('Quote not found');
  return row;
}

function assertDraft(row: { status: string }) {
  if (row.status !== 'draft') {
    throw quoteError(
      409,
      'QUOTE_NOT_DRAFT',
      `Only a draft can be changed; this quote is ${row.status}`,
      {
        status: row.status,
      },
    );
  }
}

/** The tax rate a quote uses: the default rate on the day it was created (0 when none). */
async function rateFor(createdAt: Date): Promise<{ rate: Decimal; warnings: Warning[] }> {
  const rate = await repo.defaultTaxRateOn(businessToday(createdAt));
  return rate ? { rate, warnings: [] } : { rate: ZERO, warnings: [NO_TAX_RATE] };
}

function totals(lineTotals: readonly Decimal[], discount: Decimal, rate: Decimal) {
  const subtotal = sum([...lineTotals]);
  if (discount.greaterThan(subtotal)) {
    throw new ValidationError('The discount is larger than the subtotal', {
      issues: [
        {
          path: 'discount_total',
          code: 'too_big',
          message: `The discount cannot exceed the subtotal (${subtotal.toFixed(2)})`,
        },
      ],
    });
  }
  return { subtotal, ...totalsFor(subtotal, discount, rate) };
}

function toAdminQuote(row: AdminQuoteRow, rate: Decimal, warnings: Warning[] = []) {
  return {
    ...toQuoteResponse(row),
    project: {
      id: row.projects.id,
      reference: row.projects.reference,
      title: row.projects.title,
      status: row.projects.status,
    },
    client: row.projects.users_projects_client_user_idTousers,
    prepared_by: row.users_quotes_prepared_byTousers,
    tax_rate_percent: rate.toFixed(2),
    updated_at: row.updated_at,
    ...(warnings.length ? { warnings } : {}),
  };
}

async function respond(row: AdminQuoteRow, warnings: Warning[] = []) {
  const { rate } = await rateFor(row.created_at);
  return toAdminQuote(row, rate, warnings);
}

type RequestForQuote = Awaited<ReturnType<typeof repo.requestsForQuote>>[number];

/**
 * The modifiers that made up the request's price, from the pricing engine. A price set by
 * staff (estimated_by_system false) is a manual override; a request the engine can no longer
 * price keeps an empty list.
 */
async function modifiersFor(
  request: RequestForQuote,
  currency: Currency,
): Promise<Prisma.InputJsonValue> {
  if (!request.estimated_by_system) return [{ type: 'manual_override' }];
  try {
    const { breakdown } = await priceRequest({
      serviceCode: request.services.code,
      sourceLanguage: request.languages_service_requests_source_language_idTolanguages?.code ?? '',
      targetLanguage:
        request.languages_service_requests_target_language_idTolanguages?.code ?? null,
      quantity: request.quantity,
      turnaround: request.turnaround_options?.code ?? null,
      difficulty: request.difficulty,
      options: (request.options ?? {}) as Record<string, unknown>,
      currency,
    });
    return [
      ...breakdown.modifiers.map((m) => ({
        type: 'modifier',
        code: m.code,
        name: m.name,
        modifier_type: m.modifierType,
        value: m.value.toString(),
        amount: roundMoney(m.amount).toFixed(2),
      })),
      ...(breakdown.turnaroundSurcharge.isZero()
        ? []
        : [
            {
              type: 'turnaround',
              code: breakdown.turnaround.code,
              name: breakdown.turnaround.name,
              multiplier: breakdown.turnaround.priceMultiplier.toString(),
              amount: roundMoney(breakdown.turnaroundSurcharge).toFixed(2),
            },
          ]),
      ...(breakdown.minimumChargeAdjustment.isZero()
        ? []
        : [
            {
              type: 'minimum_charge',
              amount: roundMoney(breakdown.minimumChargeAdjustment).toFixed(2),
            },
          ]),
    ];
  } catch {
    return [];
  }
}

function requestDescription(request: RequestForQuote): string {
  const source = request.languages_service_requests_source_language_idTolanguages?.code;
  const target = request.languages_service_requests_target_language_idTolanguages?.code;
  const pair = source ? ` (${source}${target ? ` to ${target}` : ''})` : '';
  const file = request.files ? `: ${request.files.original_name}` : '';
  return `${request.services.name}${pair}${file}`.slice(0, 255);
}

const auditTotals = (q: {
  subtotal: Decimal;
  discount_total: Decimal;
  tax_total: Decimal;
  total: Decimal;
}) => ({
  subtotal: q.subtotal.toFixed(2),
  discount_total: q.discount_total.toFixed(2),
  tax_total: q.tax_total.toFixed(2),
  total: q.total.toFixed(2),
});

const auditQuote = (row: AdminQuoteRow) => ({
  status: row.status,
  version: row.version,
  ...auditTotals(row),
  valid_until: row.valid_until ? formatDate(row.valid_until) : null,
  notes: row.notes,
  items: row.quote_items.map((i) => ({
    id: i.id,
    service_request_id: i.service_request_id,
    description: i.description,
    quantity: i.quantity.toString(),
    unit: i.unit,
    unit_price: i.unit_price.toString(),
    line_total: i.line_total.toFixed(2),
  })),
});

/** Today + settings "quotes.valid_days" (default 14), as a date column value. */
async function defaultValidUntil(): Promise<Date> {
  return new Date(businessToday().getTime() + (await settingsService.quoteValidDays()) * DAY_MS);
}

export const adminQuotesService = {
  async list(user: AuthUser, scope: Scope, query: ListAdminQuotesQuery, url: string) {
    const contains = query.q ? { contains: query.q, mode: 'insensitive' as const } : undefined;
    const where: Prisma.quotesWhereInput = {
      AND: [
        ...(query.status ? [{ status: query.status }] : []),
        ...(query.project ? [{ project_id: query.project }] : []),
        ...(query.client ? [{ projects: { client_user_id: query.client } }] : []),
        ...(query.currency ? [{ currency: query.currency }] : []),
        ...(contains
          ? [
              {
                OR: [
                  { reference: contains },
                  { projects: { reference: contains } },
                  { projects: { title: contains } },
                  {
                    projects: {
                      users_projects_client_user_idTousers: {
                        OR: [{ full_name: contains }, { email: contains }],
                      },
                    },
                  },
                ],
              },
            ]
          : []),
      ],
    };
    const { rows, count } = await repo.list({
      projectScope: staffProjectWhere(user, scope),
      where,
      orderBy: orderByArgs(query.sort),
      ...pageArgs(query),
    });
    const results = await Promise.all(rows.map((row) => respond(row)));
    return buildPage(results, count, query, url);
  },

  async get(user: AuthUser, scope: Scope, quoteId: string) {
    return respond(await loadQuote(user, scope, quoteId));
  },

  /**
   * A draft from the project's requests (one line each, cancelled ones left out). Only for
   * submitted or under_review projects; a submitted project moves to under_review. One draft
   * per project at a time (409 QUOTE_DRAFT_EXISTS).
   */
  async create(
    user: AuthUser,
    scope: Scope,
    projectId: string,
    body: CreateQuoteBody,
    context: AuditContext,
  ) {
    const project = await repo.findProject(projectId, staffProjectWhere(user, scope));
    if (!project) throw new NotFoundError('Project not found');
    if (!QUOTABLE.has(project.status)) {
      throw quoteError(
        409,
        'PROJECT_NOT_QUOTABLE',
        `A quote can be prepared only while the project is submitted or under review; it is "${project.status}"`,
        { project_status: project.status },
      );
    }
    const draft = await repo.hasDraft(project.id);
    if (draft) {
      throw quoteError(
        409,
        'QUOTE_DRAFT_EXISTS',
        `Quote ${draft.reference} is already a draft; edit it instead`,
        {
          quote_id: draft.id,
        },
      );
    }
    const requests = await repo.requestsForQuote(project.id);
    if (!requests.length) {
      throw quoteError(422, 'NO_SERVICE_REQUESTS', 'The project has no service requests to quote');
    }
    const currency = project.currency as Currency;
    const items: ItemData[] = await Promise.all(
      requests.map(async (r, i) => ({
        service_request_id: r.id,
        description: requestDescription(r),
        quantity: r.quantity,
        unit: r.unit,
        unit_price: r.unit_price,
        modifiers: await modifiersFor(r, currency),
        line_total: r.line_total,
        sort_order: i,
      })),
    );
    const now = new Date();
    const { rate, warnings } = await rateFor(now);
    const sums = totals(
      items.map((i) => i.line_total),
      ZERO,
      rate,
    );
    const validUntil = await defaultValidUntil();

    const quoteId = await repo.transaction(async (tx) => {
      if ((await repo.projectStatus(tx, project.id)).status === 'submitted') {
        await changeProjectAndRequests(tx, project.id, 'submitted', 'under_review', {
          actorId: user.id,
          actor: 'staff',
          reason: 'Quote being prepared',
        });
      }
      if (await repo.hasDraft(project.id, tx)) {
        throw quoteError(
          409,
          'QUOTE_DRAFT_EXISTS',
          'Another draft was just created; edit it instead',
        );
      }
      const created = await repo.createQuote(
        tx,
        {
          project_id: project.id,
          version: await repo.nextVersion(tx, project.id),
          status: 'draft',
          currency,
          subtotal: sums.subtotal,
          discount_total: ZERO,
          tax_total: sums.taxTotal,
          total: sums.total,
          valid_until: validUntil,
          prepared_by: user.id,
          notes: body.notes ?? null,
          created_at: now,
        },
        items,
      );
      await recordStatusHistory(tx, 'quote', created.id, null, 'draft', user.id);
      await auditService.log({
        action: 'quote.create',
        entityType: 'quote',
        entityId: created.id,
        after: {
          project_id: project.id,
          currency,
          ...auditTotals({ ...sums, discount_total: ZERO, tax_total: sums.taxTotal }),
          item_count: items.length,
        },
        context,
        tx,
      });
      return created.id;
    });
    return respond(await loadQuote(user, scope, quoteId), warnings);
  },

  /**
   * Edits a draft: items (full list in the new order; lines left out are removed), notes,
   * valid_until and discount_total. Totals and tax are recomputed with the quote's rate.
   */
  async update(
    user: AuthUser,
    scope: Scope,
    quoteId: string,
    body: PatchQuoteBody,
    context: AuditContext,
  ) {
    const row = await loadQuote(user, scope, quoteId);
    assertDraft(row);
    if (body.valid_until && new Date(`${body.valid_until}T00:00:00.000Z`) < businessToday()) {
      throw new ValidationError('The request is not valid', {
        issues: [{ path: 'valid_until', code: 'too_small', message: 'Use today or a later date' }],
      });
    }

    const existing = new Map(row.quote_items.map((i) => [i.id, i]));
    let planned: { id?: string; data: ItemData }[] | null = null;
    if (body.items) {
      const requestIds = await repo.openRequestIds(row.project_id);
      planned = body.items.map((input: QuoteItemInput, index) => {
        const issue = (path: string, message: string) =>
          new ValidationError('The request is not valid', {
            issues: [{ path: `items.${index}.${path}`, code: 'invalid_value', message }],
          });
        const old = input.id ? existing.get(input.id) : undefined;
        if (input.id && !old) throw issue('id', 'This item is not on the quote');
        const requestId =
          input.service_request_id !== undefined
            ? input.service_request_id
            : (old?.service_request_id ?? null);
        if (input.service_request_id && !requestIds.has(input.service_request_id)) {
          throw issue('service_request_id', 'Use an open service request of this project');
        }
        const quantity = new Decimal(input.quantity ?? old!.quantity);
        const unitPrice = new Decimal(input.unit_price ?? old!.unit_price);
        const priceChanged =
          old && (!quantity.equals(old.quantity) || !unitPrice.equals(old.unit_price));
        return {
          id: input.id,
          data: {
            service_request_id: requestId,
            description: input.description ?? old!.description,
            quantity,
            unit: input.unit ?? old!.unit,
            unit_price: unitPrice,
            // A changed price is the officer's own, not the engine's modifiers.
            modifiers: old
              ? priceChanged
                ? [{ type: 'manual_override' }]
                : (old.modifiers as Prisma.InputJsonValue)
              : [],
            line_total: roundMoney(quantity.times(unitPrice)),
            sort_order: index,
          },
        };
      });
    }

    const lineTotals = planned
      ? planned.map((p) => p.data.line_total)
      : row.quote_items.map((i) => i.line_total);
    const discount = body.discount_total ? new Decimal(body.discount_total) : row.discount_total;
    const { rate } = await rateFor(row.created_at);
    const sums = totals(lineTotals, discount, rate);

    await repo.transaction(async (tx) => {
      if (planned) {
        await repo.deleteItemsExcept(
          tx,
          row.id,
          planned.flatMap((p) => (p.id ? [p.id] : [])),
        );
        for (const item of planned) {
          if (item.id) await repo.updateItem(tx, item.id, item.data);
          else await repo.createItem(tx, row.id, item.data);
        }
      }
      await repo.updateQuote(tx, row.id, {
        subtotal: sums.subtotal,
        discount_total: sums.discountTotal,
        tax_total: sums.taxTotal,
        total: sums.total,
        ...(body.notes !== undefined && { notes: body.notes }),
        ...(body.valid_until && { valid_until: new Date(`${body.valid_until}T00:00:00.000Z`) }),
      });
      const after = await repo.findInScope(row.id, {}, tx);
      await auditService.log({
        action: 'quote.update',
        entityType: 'quote',
        entityId: row.id,
        before: auditQuote(row),
        after: after ? auditQuote(after) : null,
        context,
        tx,
      });
    });
    return respond(await loadQuote(user, scope, quoteId));
  },

  /**
   * Sends a draft to the client. Checks: draft, at least one item, total above zero,
   * valid_until not past, project under review (or quote_sent when replacing a sent quote),
   * and quotes:approve at or above settings "quotes.approval_threshold". In one transaction
   * the quote is sent, earlier sent quotes superseded and the project with its requests moves
   * to quote_sent; then the client is told (quote_sent).
   */
  async send(user: AuthUser, scope: Scope, quoteId: string, context: AuditContext) {
    const row = await loadQuote(user, scope, quoteId);
    assertDraft(row);
    if (!row.quote_items.length) {
      throw quoteError(422, 'QUOTE_EMPTY', 'Add at least one item before sending');
    }
    if (row.total.lessThanOrEqualTo(0)) {
      throw quoteError(422, 'QUOTE_TOTAL_ZERO', 'The quote total must be more than zero');
    }
    if (!row.valid_until || row.valid_until < businessToday()) {
      throw quoteError(422, 'QUOTE_VALIDITY_PAST', 'Set valid_until to today or a later date', {
        valid_until: row.valid_until ? formatDate(row.valid_until) : null,
      });
    }
    if (!SENDABLE_PROJECT.has(row.projects.status)) {
      throw quoteError(
        409,
        'PROJECT_NOT_IN_REVIEW',
        `The project is "${row.projects.status}"; a quote is sent while it is under review`,
        { project_status: row.projects.status },
      );
    }
    const threshold = await settingsService.quoteApprovalThreshold();
    if (
      threshold !== null &&
      row.total.greaterThanOrEqualTo(threshold) &&
      !hasPermission(user, 'quotes:approve')
    ) {
      throw quoteError(
        403,
        'APPROVAL_REQUIRED',
        `Quotes of ${threshold} ${row.currency} or more must be sent by someone with quotes:approve`,
        { threshold, currency: row.currency, total: row.total.toFixed(2) },
      );
    }

    await repo.transaction(async (tx) => {
      if ((await repo.markSent(tx, row.id, user.id)) !== 1) {
        throw quoteError(409, 'QUOTE_NOT_DRAFT', 'This quote was changed meanwhile; reload it');
      }
      await recordStatusHistory(tx, 'quote', row.id, 'draft', 'sent', user.id);
      for (const old of await repo.openSentQuotes(tx, row.project_id, row.id)) {
        if ((await repo.markSuperseded(tx, old.id)) === 1) {
          await recordStatusHistory(
            tx,
            'quote',
            old.id,
            'sent',
            'superseded',
            user.id,
            `Replaced by ${row.reference}`,
          );
        }
      }
      const projectStatus = (await repo.projectStatus(tx, row.project_id)).status;
      if (projectStatus === 'under_review') {
        await changeProjectAndRequests(tx, row.project_id, 'under_review', 'quote_sent', {
          actorId: user.id,
          actor: 'staff',
          reason: `Quote ${row.reference} sent`,
        });
      } else if (projectStatus !== 'quote_sent') {
        throw quoteError(409, 'PROJECT_NOT_IN_REVIEW', 'The project status changed meanwhile');
      }
      await auditService.log({
        action: 'quote.send',
        entityType: 'quote',
        entityId: row.id,
        before: { status: 'draft' },
        after: { status: 'sent', ...auditTotals(row) },
        context,
        tx,
      });
    });
    notificationService.notifyQuoteSent({ quoteId: row.id });
    return respond(await loadQuote(user, scope, quoteId));
  },

  /**
   * A new draft (version + 1) copying the items of a sent, declined or expired quote. The old
   * quote stays as it is until the new one is sent (then a sent one is superseded).
   */
  async revise(user: AuthUser, scope: Scope, quoteId: string, context: AuditContext) {
    const row = await loadQuote(user, scope, quoteId);
    if (!REVISABLE.has(row.status)) {
      throw quoteError(
        409,
        'QUOTE_NOT_REVISABLE',
        `Only a sent, declined or expired quote can be revised; this one is ${row.status}`,
        { status: row.status },
      );
    }
    const draft = await repo.hasDraft(row.project_id);
    if (draft) {
      throw quoteError(
        409,
        'QUOTE_DRAFT_EXISTS',
        `Quote ${draft.reference} is already a draft; edit it instead`,
        {
          quote_id: draft.id,
        },
      );
    }
    const items: ItemData[] = row.quote_items.map((i, index) => ({
      service_request_id: i.service_request_id,
      description: i.description,
      quantity: i.quantity,
      unit: i.unit,
      unit_price: i.unit_price,
      modifiers: i.modifiers as Prisma.InputJsonValue,
      line_total: i.line_total,
      sort_order: index,
    }));
    const now = new Date();
    const { rate, warnings } = await rateFor(now);
    const sums = totals(
      items.map((i) => i.line_total),
      row.discount_total,
      rate,
    );
    const validUntil = await defaultValidUntil();
    const newId = await repo.transaction(async (tx) => {
      if (await repo.hasDraft(row.project_id, tx)) {
        throw quoteError(
          409,
          'QUOTE_DRAFT_EXISTS',
          'Another draft was just created; edit it instead',
        );
      }
      const created = await repo.createQuote(
        tx,
        {
          project_id: row.project_id,
          version: await repo.nextVersion(tx, row.project_id),
          status: 'draft',
          currency: row.currency,
          subtotal: sums.subtotal,
          discount_total: sums.discountTotal,
          tax_total: sums.taxTotal,
          total: sums.total,
          valid_until: validUntil,
          prepared_by: user.id,
          notes: row.notes,
          created_at: now,
        },
        items,
      );
      await recordStatusHistory(
        tx,
        'quote',
        created.id,
        null,
        'draft',
        user.id,
        `Revision of ${row.reference}`,
      );
      await auditService.log({
        action: 'quote.revise',
        entityType: 'quote',
        entityId: created.id,
        before: { revised_quote_id: row.id, version: row.version },
        after: {
          version: row.version + 1,
          ...auditTotals({ ...sums, discount_total: sums.discountTotal, tax_total: sums.taxTotal }),
        },
        context,
        tx,
      });
      return created.id;
    });
    return respond(await loadQuote(user, scope, newId), warnings);
  },

  /** Deletes a draft (with its items). */
  async remove(user: AuthUser, scope: Scope, quoteId: string, context: AuditContext) {
    const row = await loadQuote(user, scope, quoteId);
    assertDraft(row);
    await repo.transaction(async (tx) => {
      if ((await repo.deleteDraft(tx, row.id)) !== 1) {
        throw quoteError(409, 'QUOTE_NOT_DRAFT', 'This quote was changed meanwhile; reload it');
      }
      await auditService.log({
        action: 'quote.delete',
        entityType: 'quote',
        entityId: row.id,
        before: auditQuote(row),
        context,
        tx,
      });
    });
  },
};
