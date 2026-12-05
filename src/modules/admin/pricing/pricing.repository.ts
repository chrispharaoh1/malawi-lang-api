import type { Prisma } from '@prisma/client';
import { prisma } from '../../../lib/prisma.js';

type Tx = Prisma.TransactionClient;
type Db = Tx | typeof prisma;

const languageBrief = { select: { id: true, code: true, name: true } } as const;

export const serviceSelect = {
  id: true,
  code: true,
  name: true,
  description: true,
  unit: true,
  is_active: true,
  sort_order: true,
  created_at: true,
  updated_at: true,
  service_languages: {
    select: {
      id: true,
      is_active: true,
      languages_service_languages_source_language_idTolanguages: languageBrief,
      languages_service_languages_target_language_idTolanguages: languageBrief,
    },
    orderBy: { created_at: 'asc' },
  },
} satisfies Prisma.servicesSelect;
export type ServiceRow = Prisma.servicesGetPayload<{ select: typeof serviceSelect }>;

export const languageSelect = {
  id: true,
  code: true,
  name: true,
  native_name: true,
  is_active: true,
  text_direction: true,
  sort_order: true,
  created_at: true,
  updated_at: true,
} satisfies Prisma.languagesSelect;
export type LanguageRow = Prisma.languagesGetPayload<{ select: typeof languageSelect }>;

export const turnaroundSelect = {
  id: true,
  code: true,
  name: true,
  hours: true,
  price_multiplier: true,
  is_default: true,
  is_active: true,
  service_id: true,
  created_at: true,
  updated_at: true,
  services: { select: { id: true, code: true } },
} satisfies Prisma.turnaround_optionsSelect;
export type TurnaroundRow = Prisma.turnaround_optionsGetPayload<{
  select: typeof turnaroundSelect;
}>;

export const ruleSelect = {
  id: true,
  service_id: true,
  source_language_id: true,
  target_language_id: true,
  currency: true,
  unit_price: true,
  min_charge: true,
  effective_from: true,
  effective_to: true,
  is_active: true,
  created_at: true,
  updated_at: true,
  services: { select: { id: true, code: true, unit: true } },
  languages_price_rules_source_language_idTolanguages: languageBrief,
  languages_price_rules_target_language_idTolanguages: languageBrief,
  users: { select: { id: true, full_name: true } },
} satisfies Prisma.price_rulesSelect;
export type RuleRow = Prisma.price_rulesGetPayload<{ select: typeof ruleSelect }>;

export const modifierSelect = {
  id: true,
  code: true,
  name: true,
  service_id: true,
  modifier_type: true,
  value: true,
  condition: true,
  is_active: true,
  created_at: true,
  updated_at: true,
  services: { select: { id: true, code: true } },
} satisfies Prisma.price_modifiersSelect;
export type ModifierRow = Prisma.price_modifiersGetPayload<{ select: typeof modifierSelect }>;

export const rateSelect = {
  id: true,
  base_currency: true,
  quote_currency: true,
  rate: true,
  effective_from: true,
  users: { select: { id: true, full_name: true } },
} satisfies Prisma.exchange_ratesSelect;
export type RateRow = Prisma.exchange_ratesGetPayload<{ select: typeof rateSelect }>;

export const adminPricingRepository = {
  transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    return prisma.$transaction(fn, { timeout: 15_000 });
  },

  /** Serialises writes of one service's rules and pairs (overlap checks). */
  async lockService(tx: Tx, serviceId: string): Promise<void> {
    await tx.$queryRaw`SELECT id FROM services WHERE id = ${serviceId}::uuid FOR UPDATE`;
  },

  /* Services and languages ------------------------------------------------- */

  listServices(where: Prisma.servicesWhereInput) {
    return prisma.services.findMany({
      where,
      select: serviceSelect,
      orderBy: [{ sort_order: 'asc' }, { name: 'asc' }],
    });
  },

  findService(serviceId: string, db: Db = prisma) {
    return db.services.findUnique({ where: { id: serviceId }, select: serviceSelect });
  },

  findServiceByCode(code: string) {
    return prisma.services.findUnique({ where: { code }, select: { id: true, code: true } });
  },

  updateService(tx: Tx, serviceId: string, data: Prisma.servicesUpdateInput) {
    return tx.services.update({
      where: { id: serviceId },
      data: { ...data, updated_at: new Date() },
      select: { id: true },
    });
  },

  languagesByCode(codes: string[]) {
    return prisma.languages.findMany({
      where: { code: { in: codes } },
      select: { id: true, code: true },
    });
  },

  servicePairs(tx: Tx, serviceId: string) {
    return tx.service_languages.findMany({
      where: { service_id: serviceId },
      select: { id: true, source_language_id: true, target_language_id: true, is_active: true },
    });
  },

  async setPairsActive(tx: Tx, ids: string[], isActive: boolean): Promise<void> {
    if (!ids.length) return;
    await tx.service_languages.updateMany({
      where: { id: { in: ids }, is_active: !isActive },
      data: { is_active: isActive, updated_at: new Date() },
    });
  },

  async createPairs(
    tx: Tx,
    serviceId: string,
    pairs: { sourceId: string; targetId: string | null }[],
  ): Promise<void> {
    if (!pairs.length) return;
    await tx.service_languages.createMany({
      data: pairs.map((p) => ({
        service_id: serviceId,
        source_language_id: p.sourceId,
        target_language_id: p.targetId,
      })),
    });
  },

  listLanguages(where: Prisma.languagesWhereInput) {
    return prisma.languages.findMany({
      where,
      select: languageSelect,
      orderBy: [{ sort_order: 'asc' }, { name: 'asc' }],
    });
  },

  findLanguage(languageId: string, db: Db = prisma) {
    return db.languages.findUnique({ where: { id: languageId }, select: languageSelect });
  },

  updateLanguage(tx: Tx, languageId: string, data: Prisma.languagesUpdateInput) {
    return tx.languages.update({
      where: { id: languageId },
      data: { ...data, updated_at: new Date() },
      select: languageSelect,
    });
  },

  /* Turnaround options ------------------------------------------------------ */

  listTurnarounds(where: Prisma.turnaround_optionsWhereInput) {
    return prisma.turnaround_options.findMany({
      where,
      select: turnaroundSelect,
      orderBy: [{ service_id: 'asc' }, { hours: 'desc' }],
    });
  },

  findTurnaround(id: string, db: Db = prisma) {
    return db.turnaround_options.findUnique({ where: { id }, select: turnaroundSelect });
  },

  findTurnaroundByCode(tx: Tx, serviceId: string | null, code: string) {
    return tx.turnaround_options.findFirst({
      where: { service_id: serviceId, code },
      select: { id: true },
    });
  },

  createTurnaround(tx: Tx, data: Prisma.turnaround_optionsUncheckedCreateInput) {
    return tx.turnaround_options.create({ data, select: { id: true } });
  },

  updateTurnaround(tx: Tx, id: string, data: Prisma.turnaround_optionsUncheckedUpdateInput) {
    return tx.turnaround_options.update({
      where: { id },
      data: { ...data, updated_at: new Date() },
      select: { id: true },
    });
  },

  /** One default per scope (a service, or the general options). */
  async clearDefault(tx: Tx, serviceId: string | null, exceptId: string): Promise<void> {
    await tx.turnaround_options.updateMany({
      where: { service_id: serviceId, is_default: true, id: { not: exceptId } },
      data: { is_default: false, updated_at: new Date() },
    });
  },

  /* Price rules --------------------------------------------------------------- */

  async listRules(input: {
    where: Prisma.price_rulesWhereInput;
    orderBy: Prisma.price_rulesOrderByWithRelationInput[];
    skip: number;
    take: number;
  }) {
    const [rows, total] = await prisma.$transaction([
      prisma.price_rules.findMany({ ...input, select: ruleSelect }),
      prisma.price_rules.count({ where: input.where }),
    ]);
    return { rows, total };
  },

  findRule(ruleId: string, db: Db = prisma) {
    return db.price_rules.findUnique({ where: { id: ruleId }, select: ruleSelect });
  },

  /**
   * Active rules for the same service, language pair and currency whose effective range
   * meets [from, to] (to null = open-ended), other than `exceptId`.
   */
  overlapping(
    tx: Tx,
    rule: {
      serviceId: string;
      sourceId: string | null;
      targetId: string | null;
      currency: string;
      from: Date;
      to: Date | null;
      exceptId?: string;
    },
  ) {
    return tx.price_rules.findMany({
      where: {
        service_id: rule.serviceId,
        source_language_id: rule.sourceId,
        target_language_id: rule.targetId,
        currency: rule.currency,
        is_active: true,
        ...(rule.exceptId && { id: { not: rule.exceptId } }),
        ...(rule.to && { effective_from: { lte: rule.to } }),
        OR: [{ effective_to: null }, { effective_to: { gte: rule.from } }],
      },
      select: { id: true, effective_from: true, effective_to: true, unit_price: true },
    });
  },

  createRule(tx: Tx, data: Prisma.price_rulesUncheckedCreateInput) {
    return tx.price_rules.create({ data, select: { id: true } });
  },

  updateRule(tx: Tx, ruleId: string, data: Prisma.price_rulesUncheckedUpdateInput) {
    return tx.price_rules.update({
      where: { id: ruleId },
      data: { ...data, updated_at: new Date() },
      select: { id: true },
    });
  },

  /* Modifiers ------------------------------------------------------------------- */

  listModifiers(where: Prisma.price_modifiersWhereInput) {
    return prisma.price_modifiers.findMany({
      where,
      select: modifierSelect,
      orderBy: [{ code: 'asc' }],
    });
  },

  findModifier(id: string, db: Db = prisma) {
    return db.price_modifiers.findUnique({ where: { id }, select: modifierSelect });
  },

  modifierCodeTaken(tx: Tx, code: string) {
    return tx.price_modifiers.findUnique({ where: { code }, select: { id: true } });
  },

  createModifier(tx: Tx, data: Prisma.price_modifiersUncheckedCreateInput) {
    return tx.price_modifiers.create({ data, select: { id: true } });
  },

  updateModifier(tx: Tx, id: string, data: Prisma.price_modifiersUncheckedUpdateInput) {
    return tx.price_modifiers.update({
      where: { id },
      data: { ...data, updated_at: new Date() },
      select: { id: true },
    });
  },

  /* Exchange rates ------------------------------------------------------------------ */

  async listRates(input: {
    where: Prisma.exchange_ratesWhereInput;
    orderBy: Prisma.exchange_ratesOrderByWithRelationInput[];
    skip: number;
    take: number;
  }) {
    const [rows, total] = await prisma.$transaction([
      prisma.exchange_rates.findMany({ ...input, select: rateSelect }),
      prisma.exchange_rates.count({ where: input.where }),
    ]);
    return { rows, total };
  },

  /** Rows are only ever inserted (no update or delete exists). */
  createRate(tx: Tx, data: Prisma.exchange_ratesUncheckedCreateInput) {
    return tx.exchange_rates.create({ data, select: rateSelect });
  },
};
