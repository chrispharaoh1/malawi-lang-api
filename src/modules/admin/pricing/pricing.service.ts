import type { Prisma } from '@prisma/client';
import { businessToday, formatDate } from '../../../common/dates.js';
import { AppError, NotFoundError } from '../../../common/errors.js';
import { formatMoney } from '../../../common/money.js';
import { buildPage, orderByArgs, pageArgs } from '../../../common/pagination.js';
import type { AuthUser } from '../../../common/types.js';
import { auditService, type AuditContext } from '../../../services/audit.service.js';
import type { EstimateBody } from '../../public/public.schema.js';
import { publicService } from '../../public/public.service.js';
import {
  adminPricingRepository as repo,
  type LanguageRow,
  type ModifierRow,
  type RateRow,
  type RuleRow,
  type ServiceRow,
  type TurnaroundRow,
} from './pricing.repository.js';
import type {
  CreateExchangeRateBody,
  CreateModifierBody,
  CreatePriceRuleBody,
  CreateTurnaroundBody,
  ListCatalogueQuery,
  ListExchangeRatesQuery,
  ListModifiersQuery,
  ListPriceRulesQuery,
  ListTurnaroundQuery,
  PatchLanguageBody,
  PatchModifierBody,
  PatchPriceRuleBody,
  PatchServiceBody,
  PatchTurnaroundBody,
  ReplaceServiceLanguagesBody,
} from './pricing.schema.js';

/*
 * Pricing administration. The public catalogue and estimates read the database on every
 * request (there is no server-side cache), so an edit is used by the next estimate. Public
 * GET catalogue responses carry Cache-Control max-age (services 300 s, pricing 60 s), so a
 * browser or CDN may show the old list for up to that long. Quotes and invoices store their
 * own amounts, so no edit here changes an existing quote or invoice.
 */

const dateOnly = (value: string) => new Date(`${value}T00:00:00.000Z`);
const optionalDate = (value: Date | null) => (value ? formatDate(value) : null);

function toService(row: ServiceRow) {
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    description: row.description,
    unit: row.unit,
    is_active: row.is_active,
    sort_order: row.sort_order,
    language_pairs: row.service_languages.map((p) => ({
      id: p.id,
      source: p.languages_service_languages_source_language_idTolanguages,
      target: p.languages_service_languages_target_language_idTolanguages,
      is_active: p.is_active,
    })),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

const toLanguage = (row: LanguageRow) => row;

function toTurnaround(row: TurnaroundRow) {
  return {
    id: row.id,
    service: row.services,
    code: row.code,
    name: row.name,
    hours: row.hours,
    price_multiplier: row.price_multiplier.toFixed(3),
    is_default: row.is_default,
    is_active: row.is_active,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function toRule(row: RuleRow) {
  return {
    id: row.id,
    service: row.services,
    source_language: row.languages_price_rules_source_language_idTolanguages,
    target_language: row.languages_price_rules_target_language_idTolanguages,
    currency: row.currency,
    unit_price: row.unit_price.toFixed(4),
    min_charge: formatMoney(row.min_charge),
    effective_from: formatDate(row.effective_from),
    effective_to: optionalDate(row.effective_to),
    is_active: row.is_active,
    created_by: row.users,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function toModifier(row: ModifierRow) {
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    service: row.services,
    modifier_type: row.modifier_type,
    value: row.value.toFixed(4),
    /** fixed and fixed_per_unit values are in MWK (converted for other currencies). */
    value_currency: row.modifier_type === 'percent' ? null : 'MWK',
    condition: row.condition,
    is_active: row.is_active,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function toRate(row: RateRow) {
  return {
    id: row.id.toString(),
    base_currency: row.base_currency,
    quote_currency: row.quote_currency,
    rate: row.rate.toFixed(6),
    effective_from: row.effective_from,
    set_by: row.users,
  };
}

/** Audit-safe copy of a response object (dates and decimals already strings). */
const snapshot = (value: unknown) => JSON.parse(JSON.stringify(value)) as Prisma.InputJsonObject;

async function serviceIdOf(code: string | null | undefined): Promise<string | null> {
  if (!code) return null;
  const service = await repo.findServiceByCode(code);
  if (!service) {
    throw new AppError(422, 'UNKNOWN_SERVICE', `There is no service "${code}"`, { service: code });
  }
  return service.id;
}

async function languageIds(codes: string[]): Promise<Map<string, string>> {
  const unique = [...new Set(codes)];
  const rows = await repo.languagesByCode(unique);
  const map = new Map(rows.map((r) => [r.code, r.id]));
  const missing = unique.filter((c) => !map.has(c));
  if (missing.length) {
    throw new AppError(422, 'UNKNOWN_LANGUAGE', `Unknown language: ${missing.join(', ')}`, {
      languages: missing,
    });
  }
  return map;
}

function overlapError(rows: { id: string; effective_from: Date; effective_to: Date | null }[]) {
  return new AppError(
    409,
    'PRICE_RULE_OVERLAP',
    'An active rule for the same service, languages and currency covers these dates',
    {
      overlapping: rows.map((r) => ({
        id: r.id,
        effective_from: formatDate(r.effective_from),
        effective_to: optionalDate(r.effective_to),
      })),
    },
  );
}

async function audit(
  tx: Prisma.TransactionClient,
  action: string,
  entityType: string,
  entityId: string | null,
  before: unknown,
  after: unknown,
  context: AuditContext,
) {
  await auditService.log({
    action,
    entityType,
    entityId,
    before: before === null ? null : snapshot(before),
    after: after === null ? null : snapshot(after),
    context,
    tx,
  });
}

async function loadRule(ruleId: string) {
  const row = await repo.findRule(ruleId);
  if (!row) throw new NotFoundError('Price rule not found');
  return row;
}

export const adminPricingService = {
  /* Services --------------------------------------------------------------- */

  async listServices(query: ListCatalogueQuery) {
    const rows = await repo.listServices(
      query.active === undefined ? {} : { is_active: query.active },
    );
    return { results: rows.map(toService) };
  },

  async updateService(serviceId: string, body: PatchServiceBody, context: AuditContext) {
    const before = await repo.findService(serviceId);
    if (!before) throw new NotFoundError('Service not found');
    await repo.transaction(async (tx) => {
      await repo.updateService(tx, serviceId, body);
      const after = (await repo.findService(serviceId, tx))!;
      await audit(
        tx,
        'service.update',
        'service',
        serviceId,
        toService(before),
        toService(after),
        context,
      );
    });
    return toService((await repo.findService(serviceId))!);
  },

  /**
   * Replaces the service's language pairs: listed pairs are active (created if new), every
   * other pair is deactivated (kept, because requests and rules refer to languages).
   */
  async replaceServiceLanguages(
    serviceId: string,
    body: ReplaceServiceLanguagesBody,
    context: AuditContext,
  ) {
    const before = await repo.findService(serviceId);
    if (!before) throw new NotFoundError('Service not found');
    const ids = await languageIds(
      body.pairs.flatMap((p) => [p.source, ...(p.target ? [p.target] : [])]),
    );
    const wanted = body.pairs.map((p) => ({
      sourceId: ids.get(p.source)!,
      targetId: p.target ? ids.get(p.target)! : null,
    }));
    const key = (s: string, t: string | null) => `${s}>${t ?? ''}`;
    await repo.transaction(async (tx) => {
      await repo.lockService(tx, serviceId);
      const existing = await repo.servicePairs(tx, serviceId);
      const byKey = new Map(
        existing.map((p) => [key(p.source_language_id, p.target_language_id), p]),
      );
      const wantedKeys = new Set(wanted.map((w) => key(w.sourceId, w.targetId)));
      await repo.setPairsActive(
        tx,
        wanted
          .map((w) => byKey.get(key(w.sourceId, w.targetId))?.id)
          .filter((id): id is string => !!id),
        true,
      );
      await repo.setPairsActive(
        tx,
        existing
          .filter((p) => !wantedKeys.has(key(p.source_language_id, p.target_language_id)))
          .map((p) => p.id),
        false,
      );
      await repo.createPairs(
        tx,
        serviceId,
        wanted.filter((w) => !byKey.has(key(w.sourceId, w.targetId))),
      );
      const after = (await repo.findService(serviceId, tx))!;
      await audit(
        tx,
        'service.languages.replace',
        'service',
        serviceId,
        { language_pairs: toService(before).language_pairs },
        { language_pairs: toService(after).language_pairs },
        context,
      );
    });
    return toService((await repo.findService(serviceId))!);
  },

  /* Languages ------------------------------------------------------------------ */

  async listLanguages(query: ListCatalogueQuery) {
    const rows = await repo.listLanguages(
      query.active === undefined ? {} : { is_active: query.active },
    );
    return { results: rows.map(toLanguage) };
  },

  async updateLanguage(languageId: string, body: PatchLanguageBody, context: AuditContext) {
    const before = await repo.findLanguage(languageId);
    if (!before) throw new NotFoundError('Language not found');
    const after = await repo.transaction(async (tx) => {
      const row = await repo.updateLanguage(tx, languageId, body);
      await audit(tx, 'language.update', 'language', languageId, before, row, context);
      return row;
    });
    return toLanguage(after);
  },

  /* Turnaround options ------------------------------------------------------------ */

  async listTurnarounds(query: ListTurnaroundQuery) {
    const serviceId = query.service ? await serviceIdOf(query.service) : undefined;
    const rows = await repo.listTurnarounds({
      ...(serviceId && { service_id: serviceId }),
      ...(query.active !== undefined && { is_active: query.active }),
    });
    return { results: rows.map(toTurnaround) };
  },

  async createTurnaround(body: CreateTurnaroundBody, context: AuditContext) {
    const serviceId = await serviceIdOf(body.service);
    const id = await repo.transaction(async (tx) => {
      if (await repo.findTurnaroundByCode(tx, serviceId, body.code)) {
        throw new AppError(409, 'TURNAROUND_CODE_EXISTS', `"${body.code}" already exists here`, {
          code: body.code,
        });
      }
      const created = await repo.createTurnaround(tx, {
        service_id: serviceId,
        code: body.code,
        name: body.name,
        hours: body.hours,
        price_multiplier: body.price_multiplier,
        is_default: body.is_default,
        is_active: body.is_active,
      });
      if (body.is_default) await repo.clearDefault(tx, serviceId, created.id);
      const row = (await repo.findTurnaround(created.id, tx))!;
      await audit(
        tx,
        'turnaround.create',
        'turnaround_option',
        created.id,
        null,
        toTurnaround(row),
        context,
      );
      return created.id;
    });
    return toTurnaround((await repo.findTurnaround(id))!);
  },

  async updateTurnaround(id: string, body: PatchTurnaroundBody, context: AuditContext) {
    const before = await repo.findTurnaround(id);
    if (!before) throw new NotFoundError('Turnaround option not found');
    await repo.transaction(async (tx) => {
      await repo.updateTurnaround(tx, id, body);
      if (body.is_default) await repo.clearDefault(tx, before.service_id, id);
      const after = (await repo.findTurnaround(id, tx))!;
      await audit(
        tx,
        'turnaround.update',
        'turnaround_option',
        id,
        toTurnaround(before),
        toTurnaround(after),
        context,
      );
    });
    return toTurnaround((await repo.findTurnaround(id))!);
  },

  /* Price rules ----------------------------------------------------------------------- */

  async listRules(query: ListPriceRulesQuery, url: string) {
    const serviceId = query.service ? await serviceIdOf(query.service) : undefined;
    const where: Prisma.price_rulesWhereInput = {
      ...(serviceId && { service_id: serviceId }),
      ...(query.currency && { currency: query.currency }),
      ...(query.active !== undefined && { is_active: query.active }),
    };
    const { rows, total } = await repo.listRules({
      where,
      orderBy: orderByArgs(query.sort),
      ...pageArgs(query),
    });
    return buildPage(rows.map(toRule), total, query, url);
  },

  /** A new rule; an active rule may not overlap another active rule of the same scope. */
  async createRule(user: AuthUser, body: CreatePriceRuleBody, context: AuditContext) {
    const serviceId = (await serviceIdOf(body.service))!;
    const ids = await languageIds(
      [body.source_language, body.target_language].filter((c): c is string => !!c),
    );
    const sourceId = body.source_language ? ids.get(body.source_language)! : null;
    const targetId = body.target_language ? ids.get(body.target_language)! : null;
    const from = body.effective_from ? dateOnly(body.effective_from) : businessToday();
    const to = body.effective_to ? dateOnly(body.effective_to) : null;
    if (to && to < from) {
      throw new AppError(
        422,
        'INVALID_DATE_RANGE',
        'effective_to must be on or after effective_from',
      );
    }
    const id = await repo.transaction(async (tx) => {
      await repo.lockService(tx, serviceId);
      if (body.is_active) {
        const clash = await repo.overlapping(tx, {
          serviceId,
          sourceId,
          targetId,
          currency: body.currency,
          from,
          to,
        });
        if (clash.length) throw overlapError(clash);
      }
      const created = await repo.createRule(tx, {
        service_id: serviceId,
        source_language_id: sourceId,
        target_language_id: targetId,
        currency: body.currency,
        unit_price: body.unit_price,
        min_charge: body.min_charge,
        effective_from: from,
        effective_to: to,
        is_active: body.is_active,
        created_by: user.id,
      });
      const row = (await repo.findRule(created.id, tx))!;
      await audit(tx, 'price_rule.create', 'price_rule', created.id, null, toRule(row), context);
      return created.id;
    });
    return toRule((await repo.findRule(id))!);
  },

  async updateRule(ruleId: string, body: PatchPriceRuleBody, context: AuditContext) {
    const before = await loadRule(ruleId);
    const from = body.effective_from ? dateOnly(body.effective_from) : before.effective_from;
    const to =
      body.effective_to === undefined
        ? before.effective_to
        : body.effective_to
          ? dateOnly(body.effective_to)
          : null;
    if (to && to < from) {
      throw new AppError(
        422,
        'INVALID_DATE_RANGE',
        'effective_to must be on or after effective_from',
        {
          effective_from: formatDate(from),
          effective_to: formatDate(to),
        },
      );
    }
    const active = body.is_active ?? before.is_active;
    await repo.transaction(async (tx) => {
      await repo.lockService(tx, before.service_id);
      if (active) {
        const clash = await repo.overlapping(tx, {
          serviceId: before.service_id,
          sourceId: before.source_language_id,
          targetId: before.target_language_id,
          currency: before.currency,
          from,
          to,
          exceptId: ruleId,
        });
        if (clash.length) throw overlapError(clash);
      }
      await repo.updateRule(tx, ruleId, {
        ...(body.unit_price !== undefined && { unit_price: body.unit_price }),
        ...(body.min_charge !== undefined && { min_charge: body.min_charge }),
        effective_from: from,
        effective_to: to,
        is_active: active,
      });
      const after = (await repo.findRule(ruleId, tx))!;
      await audit(
        tx,
        'price_rule.update',
        'price_rule',
        ruleId,
        toRule(before),
        toRule(after),
        context,
      );
    });
    return toRule((await repo.findRule(ruleId))!);
  },

  /**
   * DELETE never removes a rule (quotes and invoices may have used it): it is deactivated and,
   * when it is running, ended today. Calling it again changes nothing.
   */
  async deactivateRule(ruleId: string, context: AuditContext) {
    const before = await loadRule(ruleId);
    const today = businessToday();
    if (before.is_active) {
      const endToday =
        before.effective_from <= today && (!before.effective_to || before.effective_to > today);
      await repo.transaction(async (tx) => {
        await repo.updateRule(tx, ruleId, {
          is_active: false,
          ...(endToday && { effective_to: today }),
        });
        const after = (await repo.findRule(ruleId, tx))!;
        await audit(
          tx,
          'price_rule.deactivate',
          'price_rule',
          ruleId,
          toRule(before),
          toRule(after),
          context,
        );
      });
    }
    return {
      deleted: false,
      deactivated: true,
      message:
        'Price rules are never deleted; this rule is now inactive and no longer used for new prices.',
      rule: toRule((await repo.findRule(ruleId))!),
    };
  },

  /* Modifiers -------------------------------------------------------------------------- */

  async listModifiers(query: ListModifiersQuery) {
    const serviceId = query.service ? await serviceIdOf(query.service) : undefined;
    const rows = await repo.listModifiers({
      ...(serviceId && { service_id: serviceId }),
      ...(query.active !== undefined && { is_active: query.active }),
    });
    return { results: rows.map(toModifier) };
  },

  async createModifier(body: CreateModifierBody, context: AuditContext) {
    const serviceId = await serviceIdOf(body.service);
    const id = await repo.transaction(async (tx) => {
      if (await repo.modifierCodeTaken(tx, body.code)) {
        throw new AppError(
          409,
          'MODIFIER_CODE_EXISTS',
          `A modifier "${body.code}" already exists`,
          {
            code: body.code,
          },
        );
      }
      const created = await repo.createModifier(tx, {
        code: body.code,
        name: body.name,
        service_id: serviceId,
        modifier_type: body.modifier_type,
        value: body.value,
        condition: body.condition,
        is_active: body.is_active,
      });
      const row = (await repo.findModifier(created.id, tx))!;
      await audit(
        tx,
        'price_modifier.create',
        'price_modifier',
        created.id,
        null,
        toModifier(row),
        context,
      );
      return created.id;
    });
    return toModifier((await repo.findModifier(id))!);
  },

  async updateModifier(id: string, body: PatchModifierBody, context: AuditContext) {
    const before = await repo.findModifier(id);
    if (!before) throw new NotFoundError('Price modifier not found');
    if (body.value !== undefined) {
      const v = Number(body.value);
      if (before.modifier_type === 'percent' ? v < -100 || v > 100 : v < 0) {
        throw new AppError(
          422,
          'INVALID_MODIFIER_VALUE',
          before.modifier_type === 'percent'
            ? 'A percentage must be between -100 and 100'
            : 'A fixed amount cannot be negative',
          { modifier_type: before.modifier_type },
        );
      }
    }
    await repo.transaction(async (tx) => {
      await repo.updateModifier(tx, id, {
        ...(body.name !== undefined && { name: body.name }),
        ...(body.value !== undefined && { value: body.value }),
        ...(body.condition !== undefined && {
          condition: body.condition,
        }),
        ...(body.is_active !== undefined && { is_active: body.is_active }),
      });
      const after = (await repo.findModifier(id, tx))!;
      await audit(
        tx,
        'price_modifier.update',
        'price_modifier',
        id,
        toModifier(before),
        toModifier(after),
        context,
      );
    });
    return toModifier((await repo.findModifier(id))!);
  },

  /* Pricing test ------------------------------------------------------------------------ */

  /**
   * The public estimate, run for staff: same schema (estimateBody) and the same function
   * (publicService.estimate -> pricingService.estimate). Reads only; writes nothing.
   */
  async test(body: EstimateBody) {
    return publicService.estimate(body);
  },

  /* Exchange rates ------------------------------------------------------------------------- */

  async listRates(query: ListExchangeRatesQuery, url: string) {
    const where: Prisma.exchange_ratesWhereInput = query.currency
      ? { OR: [{ base_currency: query.currency }, { quote_currency: query.currency }] }
      : {};
    const { rows, total } = await repo.listRates({
      where,
      orderBy: orderByArgs(query.sort),
      ...pageArgs(query),
    });
    return buildPage(rows.map(toRate), total, query, url);
  },

  /**
   * Appends a rate (never edits one). New prices use the latest row; existing quotes and
   * invoices keep the amounts they were issued with.
   */
  async createRate(user: AuthUser, body: CreateExchangeRateBody, context: AuditContext) {
    const effectiveFrom = body.effective_from ? new Date(body.effective_from) : new Date();
    if (effectiveFrom.getTime() < Date.now() - 60_000) {
      throw new AppError(
        422,
        'RATE_IN_PAST',
        'A new rate cannot start in the past (history is kept as it was)',
      );
    }
    const row = await repo.transaction(async (tx) => {
      const created = await repo.createRate(tx, {
        base_currency: body.base_currency,
        quote_currency: body.quote_currency,
        rate: body.rate,
        effective_from: effectiveFrom,
        set_by: user.id,
      });
      // audit_logs.entity_id is a uuid; exchange rate ids are numbers, so the id is in "after".
      await audit(
        tx,
        'exchange_rate.create',
        'exchange_rate',
        null,
        null,
        toRate(created),
        context,
      );
      return created;
    });
    return toRate(row);
  },
};
