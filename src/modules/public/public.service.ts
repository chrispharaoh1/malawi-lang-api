import { z } from 'zod';
import { businessToday, formatDate } from '../../common/dates.js';
import { NotFoundError, ValidationError } from '../../common/errors.js';
import { localizeDeep, pickText } from '../../common/localize.js';
import { formatMoney, type Currency } from '../../common/money.js';
import { buildPage, pageArgs, type Page } from '../../common/pagination.js';
import { env } from '../../config/env.js';
import { supportedFormats } from '../../config/file-types.js';
import { businessHoursSchema, socialLinksSchema } from '../../config/settings-registry.js';
import type { Language } from '../../middleware/language.js';
import { storage, storageKeys } from '../../lib/storage.js';
import { storeSmallFile, type ReceivedFile } from '../../services/small-file.service.js';
import {
  asPageSnapshot,
  imageFileIds,
  pageImageIds,
  renderPage,
  withImageUrls,
} from '../../services/cms-render.js';
import { publicMediaUrls } from '../../services/public-media.js';
import { notificationService } from '../../services/notification.service.js';
import { offeredMethods } from '../../services/payment-methods.service.js';
import { pricingRepository } from '../../services/pricing.repository.js';
import {
  PROJECT_STATUSES,
  SERVICE_REQUEST_STATUSES,
  type StatusEntity,
} from '../../services/status-machine.js';
import { entityLabel, STATUS_LABELS, statusLabel } from '../projects/status-display.js';
import {
  currentTaxRate,
  pricingService,
  type PriceBreakdown,
  type PriceRuleData,
} from '../../services/pricing.service.js';
import { googleService } from '../auth/google.service.js';
import { publicRepository } from './public.repository.js';
import { localizeService } from './service-text.js';
import type {
  CastingRequestBody,
  ContactBody,
  EstimateBody,
  FaqsQuery,
  FormReceipt,
  ListQuery,
  PortfolioQuery,
  QuoteRequestBody,
  TurnaroundQuery,
  VoiceAuditionBody,
  VoicesQuery,
} from './public.schema.js';

/* ------------------------------------------------------------------------- */
/* Settings and defaults                                                     */
/* ------------------------------------------------------------------------- */

const stringSetting = z.string();
const numberSetting = z.coerce.number().positive();

/** A setting value parsed with `schema`, or null when missing or of the wrong shape. */
function setting<T>(settings: Map<string, unknown>, key: string, schema: z.ZodType<T>): T | null {
  if (!settings.has(key)) return null;
  const parsed = schema.safeParse(settings.get(key));
  return parsed.success ? parsed.data : null;
}

const CONFIG_KEYS = [
  'currency.default',
  'files.max_size_gb',
  'contact.email',
  'contact.phone',
  'contact.whatsapp',
  'contact.address',
  'contact.social_links',
  'contact.business_hours',
  'business.name',
] as const;

/** Business hours are in Malawi time. */
const BUSINESS_TIMEZONE = 'Africa/Blantyre';

/* ------------------------------------------------------------------------- */
/* Mapping                                                                   */
/* ------------------------------------------------------------------------- */

const codesFromJson = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];

/** Legal documents stored as files get links later. TODO(storage): legal document files. */
const NO_URL = null;

type Urls = ReadonlyMap<string, string | null>;
const urlOf = (urls: Urls, id: string | null | undefined) => (id ? (urls.get(id) ?? null) : null);

/** Links for website media (services/public-media.ts); other files get null. */
async function mediaUrls(ids: readonly (string | null | undefined)[]): Promise<Urls> {
  return publicMediaUrls(await publicRepository.filesByIds(ids));
}

type PortfolioListRow = Awaited<ReturnType<typeof publicRepository.listPortfolio>>['rows'][number];

/** The published text of a case study: its newest snapshot (CMS publish), else the row. */
interface PortfolioPublished {
  title: unknown;
  summary: unknown;
  body?: unknown;
  client_name: string | null;
  year: number | null;
  cover_file_id: string | null;
}
type Snapshots = Map<string, { snapshot: unknown; created_at: Date }>;
const publishedOf = (item: PortfolioListRow, snapshots: Snapshots): PortfolioPublished =>
  (snapshots.get(item.id)?.snapshot as PortfolioPublished | undefined) ?? item;

function toPortfolioSummary(
  item: PortfolioListRow,
  language: Language,
  snapshots: Snapshots,
  urls: Urls,
) {
  const shown = publishedOf(item, snapshots);
  return {
    slug: item.slug,
    title: pickText(shown.title, language),
    summary: pickText(shown.summary, language),
    service: item.services ? { code: item.services.code, name: item.services.name } : null,
    sector: item.sector,
    languages: codesFromJson(item.languages),
    // Anonymised case studies never show who the client was.
    client_name: item.consent_status === 'anonymised' ? null : shown.client_name,
    year: shown.year,
    is_featured: item.is_featured,
    cover_url: urlOf(urls, shown.cover_file_id),
  };
}

/** Snapshots and cover links for a list of case studies. */
async function portfolioContext(items: readonly PortfolioListRow[]) {
  const snapshots = await publicRepository.latestSnapshots(
    'portfolio_item',
    items.map((i) => i.id),
  );
  const urls = await mediaUrls(items.map((i) => publishedOf(i, snapshots).cover_file_id));
  return { snapshots, urls };
}

function toVoiceSummary(
  voice: Awaited<ReturnType<typeof publicRepository.listVoices>>['rows'][number],
  urls: Urls,
) {
  return {
    id: voice.id,
    display_name: voice.display_name,
    gender: voice.gender,
    age_range: voice.age_range,
    accent: voice.accent,
    languages: codesFromJson(voice.languages),
    tone_tags: voice.tone_tags,
    sample_count: voice._count.voice_samples,
    photo_url: urlOf(urls, voice.photo_file_id),
  };
}

/** Engine output -> API JSON: snake_case, money as strings with 2 decimals. */
export function toEstimateResponse(p: PriceBreakdown) {
  return {
    service: p.service,
    source_language: p.sourceLanguage,
    target_language: p.targetLanguage,
    quantity: p.quantity.toString(),
    unit: p.service.unit,
    currency: p.currency,
    turnaround: {
      code: p.turnaround.code,
      name: p.turnaround.name,
      hours: p.turnaround.hours,
      price_multiplier: p.turnaround.priceMultiplier.toString(),
    },
    unit_price: p.priceRule.unitPrice.toDecimalPlaces(4).toString(),
    min_charge: formatMoney(p.priceRule.minCharge),
    price_currency: p.priceRule.currency,
    exchange_rate: p.priceRule.exchangeRate?.toSignificantDigits(10).toString() ?? null,
    base_amount: formatMoney(p.baseAmount),
    modifiers: p.modifiers.map((m) => ({
      code: m.code,
      name: m.name,
      modifier_type: m.modifierType,
      value: m.value.toString(),
      amount: formatMoney(m.amount),
    })),
    turnaround_surcharge: formatMoney(p.turnaroundSurcharge),
    minimum_charge_adjustment: formatMoney(p.minimumChargeAdjustment),
    subtotal: formatMoney(p.subtotal),
    discount: p.discount
      ? {
          code: p.discount.code,
          description: p.discount.description,
          amount: formatMoney(p.discount.amount),
        }
      : null,
    tax: {
      name: p.tax.name,
      rate_percent: p.tax.ratePercent.toFixed(2),
      amount: formatMoney(p.tax.amount),
    },
    total: formatMoney(p.total),
    warnings: p.warnings,
  };
}

/** Labelled lines for form details that have no column of their own in enquiries. */
function detailLines(details: Record<string, string | number | undefined>): string {
  return Object.entries(details)
    .filter(([, value]) => value !== undefined && value !== '')
    .map(([label, value]) => `${label}: ${value}`)
    .join('\n');
}

function joinMessage(details: string, message: string | undefined): string | null {
  return [details, message?.trim()].filter(Boolean).join('\n\n') || null;
}

/* ------------------------------------------------------------------------- */
/* Service                                                                   */
/* ------------------------------------------------------------------------- */

export const publicService = {
  /* ---- Catalogue and pricing ---- */

  /** Names and descriptions follow Accept-Language (ny, English fallback). */
  async listServices(query: ListQuery, url: string, language: Language) {
    const { rows, count } = await publicRepository.listServices({ q: query.q, ...pageArgs(query) });
    return buildPage(
      rows.map((r) => localizeService(r, language)),
      count,
      query,
      url,
    );
  },

  async getService(code: string, language: Language) {
    const service = await publicRepository.findService(code);
    if (!service) throw new NotFoundError('Service not found');
    const turnarounds = await publicRepository.listTurnarounds(service.id);
    const text = localizeService(service, language);
    return {
      code: service.code,
      name: text.name,
      description: text.description,
      unit: service.unit,
      options: localizeDeep(service.options_schema, language),
      language_pairs: service.service_languages.map((pair) => ({
        source_language: pair.languages_service_languages_source_language_idTolanguages.code,
        target_language:
          pair.languages_service_languages_target_language_idTolanguages?.code ?? null,
      })),
      turnaround_options: mergeTurnarounds(turnarounds).map(toTurnaround),
      // The same list the upload checks use (config/file-types.ts).
      supported_formats: supportedFormats(),
      // TODO: sample output (no column yet; would come from the CMS).
      sample_output: null,
    };
  },

  async listLanguages(query: ListQuery, url: string) {
    const { rows, count } = await publicRepository.listLanguages({
      q: query.q,
      ...pageArgs(query),
    });
    return buildPage(rows, count, query, url);
  },

  async listTurnarounds(query: TurnaroundQuery, url: string) {
    let serviceId: string | null = null;
    if (query.service) {
      const service = await publicRepository.findActiveServiceId(query.service);
      if (!service) throw new NotFoundError('Service not found');
      serviceId = service.id;
    }
    const all = mergeTurnarounds(await publicRepository.listTurnarounds(serviceId)).map(
      toTurnaround,
    );
    const { skip, take } = pageArgs(query);
    return buildPage(all.slice(skip, skip + take), all.length, query, url);
  },

  /** Rate cards: for each active service and language pair, the current price in `currency`. */
  async pricing(currency: Currency) {
    const now = new Date();
    const today = businessToday(now);
    const [[services, languages], rules, rates] = await Promise.all([
      publicRepository.activeServicesWithLanguages(),
      pricingRepository.findLivePriceRules(today),
      pricingRepository.latestExchangeRates(now),
    ]);
    const languageById = new Map(languages.map((l) => [l.id, l]));
    let converted = false;

    const results = services.map((service) => {
      const serviceRules = rules.filter((r) => r.serviceId === service.id);
      // One card line per language pair (null = default for all languages).
      const pairs = new Map<string, { source: string | null; target: string | null }>();
      for (const r of serviceRules) {
        pairs.set(`${r.sourceLanguageId}|${r.targetLanguageId}`, {
          source: r.sourceLanguageId,
          target: r.targetLanguageId,
        });
      }
      const rates_ = [...pairs.values()].flatMap(({ source, target }) => {
        const sourceLanguage = source ? languageById.get(source) : null;
        const targetLanguage = target ? languageById.get(target) : null;
        // Hide pairs for inactive languages.
        if (sourceLanguage?.is_active === false || targetLanguage?.is_active === false) return [];
        const pairRules = serviceRules.filter(
          (r) => r.sourceLanguageId === source && r.targetLanguageId === target,
        );
        const rule = pickRateRule(pairRules, currency);
        if (!rule) return [];
        const rate = pricingService.conversionRate(rates, rule.currency, currency, now);
        if (!rate) return [];
        if (rule.currency !== currency) converted = true;
        return [
          {
            source_language: sourceLanguage?.code ?? null,
            target_language: targetLanguage?.code ?? null,
            unit_price: rule.unitPrice.times(rate).toDecimalPlaces(4).toString(),
            min_charge: formatMoney(rule.minCharge.times(rate)),
            converted_from: rule.currency === currency ? null : rule.currency,
          },
        ];
      });
      return {
        service: { code: service.code, name: service.name, unit: service.unit },
        rates: rates_,
      };
    });

    return {
      currency,
      results,
      warnings: converted
        ? [
            {
              code: 'CURRENCY_CONVERTED',
              message: `Some ${currency} prices are converted from another currency at the latest exchange rate.`,
            },
          ]
        : [],
    };
  },

  async estimate(body: EstimateBody) {
    const breakdown = await pricingService.estimate({
      service: body.service,
      sourceLanguage: body.source_language,
      targetLanguage: body.target_language ?? null,
      quantity: body.quantity,
      turnaround: body.turnaround,
      options: body.options,
      promoCode: body.promo_code,
      currency: body.currency,
    });
    return toEstimateResponse(breakdown);
  },

  /**
   * Methods offered now (payment-methods.service.ts): name, flow, currencies, fields and
   * logo. With ?currency, only those taking that currency. PayPal (USD) appears only when it
   * is configured and listed in settings "payments.methods".
   */
  async paymentMethods(language: Language, currency?: Currency) {
    return { results: await offeredMethods({ language, currency }) };
  },

  /** Every status label (en and ny with English fallback) for projects and service requests. */
  statusLabels(language: Language, entityType?: StatusEntity) {
    const entities: StatusEntity[] = entityType ? [entityType] : ['project', 'service_request'];
    return {
      results: entities.map((entity) => ({
        entity_type: entity,
        entity_label: entityLabel(entity, language),
        statuses: (entity === 'project' ? PROJECT_STATUSES : SERVICE_REQUEST_STATUSES).map(
          (status) => {
            const labels = STATUS_LABELS[status];
            return {
              status,
              label: statusLabel(status, language),
              label_en: labels?.en ?? status,
              // null until a Chichewa label exists; label then falls back to English.
              label_ny: labels?.ny ?? null,
            };
          },
        ),
      })),
    };
  },

  async config() {
    const today = businessToday();
    const [settings, taxRates, terms] = await Promise.all([
      publicRepository.settings(CONFIG_KEYS),
      pricingRepository.defaultTaxRates(),
      publicRepository.findCurrentLegal('terms', today),
    ]);
    const maxSizeGb = setting(settings, 'files.max_size_gb', numberSetting) ?? 5;
    const text = (key: string) => setting(settings, key, stringSetting);
    const socialLinks = setting(settings, 'contact.social_links', socialLinksSchema) ?? {};
    const hours = setting(settings, 'contact.business_hours', businessHoursSchema) ?? [];
    const tax = currentTaxRate(taxRates, today);
    return {
      business_name: text('business.name'),
      currencies: ['MWK', 'USD'],
      default_currency: text('currency.default') ?? 'MWK',
      languages: ['en', 'ny'],
      files: {
        max_size_gb: maxSizeGb,
        max_size_bytes: Math.round(maxSizeGb * 1024 ** 3),
        supported_formats: supportedFormats(),
        public_upload_max_bytes: env.PUBLIC_UPLOAD_MAX_MB * 1024 * 1024,
      },
      contact: {
        email: text('contact.email'),
        phone: text('contact.phone'),
        whatsapp: text('contact.whatsapp'),
        address: text('contact.address'),
      },
      // Only the networks that are set, e.g. { "facebook": "https://..." }.
      social_links: Object.fromEntries(
        Object.entries(socialLinks).filter((entry): entry is [string, string] => Boolean(entry[1])),
      ),
      // Days not listed are closed; times are in business_hours.timezone.
      business_hours: { timezone: BUSINESS_TIMEZONE, periods: hours },
      // The default tax applied to quotes and invoices today (e.g. "VAT"); null when none.
      tax_name: tax?.name ?? null,
      tax_rate_percent: tax ? tax.ratePercent.toFixed(2) : null,
      // Send this as terms_version when registering; null until terms are published.
      terms_version: terms?.version ?? null,
      // Sign-in methods this server accepts, so the login screen can hide the others.
      auth_methods: { password: true, google: googleService.isConfigured() },
    };
  },

  /* ---- Content ---- */

  /**
   * The published version: the newest snapshot taken by POST /admin/cms/pages/{id}/publish,
   * so draft edits never show. Pages published before snapshots existed use their rows.
   */
  async getPage(slug: string, language: Language) {
    const page = await publicRepository.findPublishedPage(slug);
    if (!page) throw new NotFoundError('Page not found');
    const version = (await publicRepository.latestSnapshots('page', [page.id])).get(page.id);
    const snapshot = version ? asPageSnapshot(version.snapshot) : null;
    const source = snapshot
      ? {
          slug: page.slug,
          page_type: snapshot.page_type,
          title: snapshot.title,
          seo: snapshot.seo,
          sections: snapshot.sections,
          published_at: page.published_at,
          updated_at: version!.created_at,
        }
      : {
          slug: page.slug,
          page_type: page.page_type,
          title: page.title,
          seo: page.seo,
          sections: page.page_sections,
          published_at: page.published_at,
          updated_at: page.updated_at,
        };
    return renderPage(source, language, await mediaUrls(pageImageIds(source)));
  },

  async listPortfolio(query: PortfolioQuery, url: string, language: Language) {
    const { rows, count } = await publicRepository.listPortfolio({
      service: query.service,
      sector: query.sector,
      language: query.language,
      q: query.q,
      ...pageArgs(query),
    });
    const { snapshots, urls } = await portfolioContext(rows);
    return buildPage(
      rows.map((r) => toPortfolioSummary(r, language, snapshots, urls)),
      count,
      query,
      url,
    );
  },

  async getPortfolioItem(slug: string, language: Language) {
    const item = await publicRepository.findPortfolioItem(slug);
    if (!item) throw new NotFoundError('Case study not found');
    const related = await publicRepository.relatedPortfolio(item);
    const { snapshots, urls } = await portfolioContext([item, ...related]);
    const shown = publishedOf(item, snapshots);
    const body = shown.body ?? item.body;
    const media = await publicMediaUrls(item.portfolio_item_media.map((m) => m.files));
    const bodyImages = await mediaUrls(imageFileIds(body));
    return {
      ...toPortfolioSummary(item, language, snapshots, urls),
      body: localizeDeep(withImageUrls(body, bodyImages), language),
      media: item.portfolio_item_media.map((m) => ({
        id: m.id,
        caption: pickText(m.caption, language),
        mime_type: m.files.mime_type,
        sort_order: m.sort_order,
        url: media.get(m.files.id) ?? null,
      })),
      related: related.map((r) => toPortfolioSummary(r, language, snapshots, urls)),
    };
  },

  async listVoices(query: VoicesQuery, url: string) {
    const { rows, count } = await publicRepository.listVoices({
      language: query.language,
      gender: query.gender,
      age: query.age,
      tone: query.tone,
      use: query.use,
      q: query.q,
      ...pageArgs(query),
    });
    const urls = await mediaUrls(rows.map((r) => r.photo_file_id));
    return buildPage(
      rows.map((r) => toVoiceSummary(r, urls)),
      count,
      query,
      url,
    );
  },

  async getVoice(id: string) {
    const voice = await publicRepository.findVoice(id);
    if (!voice) throw new NotFoundError('Voice artist not found');
    const urls = await mediaUrls([voice.photo_file_id]);
    const audio = await publicMediaUrls(voice.voice_samples.map((s) => s.files));
    return {
      ...toVoiceSummary(voice, urls),
      bio: voice.bio,
      samples: voice.voice_samples.map((s) => ({
        id: s.id,
        title: s.title,
        language: s.languages?.code ?? null,
        tone: s.tone,
        use_case: s.use_case,
        duration_seconds: s.duration_seconds?.toNumber() ?? null,
        url: audio.get(s.files.id) ?? null,
      })),
    };
  },

  async listPartners(query: ListQuery, url: string) {
    const { rows, count } = await publicRepository.listPartners(pageArgs(query));
    const urls = await mediaUrls(rows.map((p) => p.logo_file_id));
    return buildPage(
      rows.map(({ logo_file_id: logo, ...p }) => ({ ...p, logo_url: urlOf(urls, logo) })),
      count,
      query,
      url,
    );
  },

  async listTestimonials(query: ListQuery, url: string, language: Language) {
    const { rows, count } = await publicRepository.listTestimonials(pageArgs(query));
    const urls = await mediaUrls(rows.map((t) => t.avatar_file_id));
    const results = rows.map((t) => ({
      id: t.id,
      author_name: t.author_name,
      author_role: t.author_role,
      organisation_name: t.organisation_name,
      quote: pickText(t.quote, language),
      rating: t.rating,
      avatar_url: urlOf(urls, t.avatar_file_id),
    }));
    return buildPage(results, count, query, url);
  },

  async listTeam(query: ListQuery, url: string, language: Language) {
    const { rows, count } = await publicRepository.listTeam(pageArgs(query));
    const urls = await mediaUrls(rows.map((m) => m.photo_file_id));
    const results = rows.map((m) => ({
      id: m.id,
      name: m.name,
      role_title: pickText(m.role_title, language),
      bio: pickText(m.bio, language),
      photo_url: urlOf(urls, m.photo_file_id),
    }));
    return buildPage(results, count, query, url);
  },

  async listStats(language: Language) {
    // TODO: is_automatic stats should be computed from live data (projects, minutes, clients).
    const rows = await publicRepository.listStats();
    return {
      results: rows.map((s) => ({
        key: s.stat_key,
        label: pickText(s.label, language),
        value: s.value_number.toNumber(),
        updated_at: s.updated_at.toISOString(),
      })),
    };
  },

  async listFaqs(query: FaqsQuery, url: string, language: Language): Promise<Page<unknown>> {
    const { rows, count } = await publicRepository.listFaqs({
      category: query.category,
      ...pageArgs(query),
    });
    const results = rows.map((f) => ({
      id: f.id,
      category: f.category,
      question: pickText(f.question, language),
      answer: pickText(f.answer, language),
    }));
    return buildPage(results, count, query, url);
  },

  async getLegal(type: string) {
    const doc = await publicRepository.findCurrentLegal(type, businessToday());
    if (!doc) throw new NotFoundError('This document is not published yet');
    return {
      type: doc.doc_type,
      version: doc.version,
      effective_from: formatDate(doc.effective_from),
      body: doc.body,
      // TODO(storage): signed link when the document is a file (content_file_id).
      document_url: NO_URL,
    };
  },

  /* ---- Forms: each saves one enquiries row and notifies staff ---- */

  async submitContact(body: ContactBody): Promise<FormReceipt> {
    if (body.service_interest) await assertServiceExists(body.service_interest);
    return saveEnquiry('contact', body, {
      subject: body.subject ?? null,
      message: body.message,
      serviceInterest: body.service_interest ?? null,
    });
  },

  async submitQuoteRequest(body: QuoteRequestBody): Promise<FormReceipt> {
    await assertServiceExists(body.service_interest);
    const details = detailLines({
      'Source language': body.source_language,
      'Target language': body.target_language,
      Quantity: body.quantity,
      Turnaround: body.turnaround,
      Deadline: body.deadline,
    });
    const attachments = await claimableAttachments(body.attachment_ids ?? []);
    return saveEnquiry(
      'quote',
      body,
      {
        subject: `Quote request: ${body.service_interest}`,
        message: joinMessage(details, body.message),
        serviceInterest: body.service_interest,
      },
      attachments,
    );
  },

  /**
   * A small attachment for a public form (documents and images only). Stored under
   * public/, no project and no uploader; a form claims it with attachment_ids within an hour.
   */
  async uploadPublicAttachment(file: ReceivedFile): Promise<{ id: string; name: string }> {
    return storeSmallFile({
      file,
      allowed: PUBLIC_UPLOAD_CATEGORIES,
      maxBytes: env.PUBLIC_UPLOAD_MAX_MB * 1024 * 1024,
      kind: 'attachment',
      projectId: null,
      uploadedBy: null,
      keyFor: storageKeys.public,
    });
  },

  async submitVoiceAudition(body: VoiceAuditionBody): Promise<FormReceipt> {
    const voice = await publicRepository.findPublicVoiceName(body.voice_artist_id);
    if (!voice) {
      throw new ValidationError('The request is not valid', {
        issues: [
          {
            path: 'voice_artist_id',
            code: 'invalid_value',
            message: 'This voice artist is not available',
          },
        ],
      });
    }
    const details = detailLines({
      'Voice artist': `${voice.display_name} (${body.voice_artist_id})`,
      Language: body.language,
      Use: body.use,
      Deadline: body.deadline,
    });
    return saveEnquiry('voice_audition', body, {
      subject: `Voice audition: ${voice.display_name}`.slice(0, 200),
      message: joinMessage(details, body.message),
      serviceInterest: 'voice_over',
    });
  },

  async submitCastingRequest(body: CastingRequestBody): Promise<FormReceipt> {
    const details = detailLines({
      Language: body.language,
      Gender: body.gender,
      Age: body.age,
      Tone: body.tone,
      Use: body.use,
      'Voices needed': body.voices_needed,
      Deadline: body.deadline,
    });
    return saveEnquiry('casting', body, {
      subject: 'Voice casting request',
      message: joinMessage(details, body.message),
      serviceInterest: 'voice_over',
    });
  },
};

/* ------------------------------------------------------------------------- */
/* Internals                                                                 */
/* ------------------------------------------------------------------------- */

type TurnaroundRow = Awaited<ReturnType<typeof publicRepository.listTurnarounds>>[number];

/** A service's own option replaces the general option with the same code. */
export function mergeTurnarounds(rows: TurnaroundRow[]): TurnaroundRow[] {
  const byCode = new Map<string, TurnaroundRow>();
  for (const row of rows) {
    const existing = byCode.get(row.code);
    if (!existing || (existing.service_id === null && row.service_id !== null))
      byCode.set(row.code, row);
  }
  return [...byCode.values()];
}

export function toTurnaround(t: TurnaroundRow) {
  return {
    code: t.code,
    name: t.name,
    hours: t.hours,
    price_multiplier: t.price_multiplier.toString(),
    is_default: t.is_default,
    service: t.services?.code ?? null,
  };
}

/** Requested currency first, then MWK, then any; newest first (rows come sorted). */
function pickRateRule(rules: PriceRuleData[], currency: string): PriceRuleData | null {
  return (
    rules.find((r) => r.currency === currency) ??
    rules.find((r) => r.currency === 'MWK') ??
    rules[0] ??
    null
  );
}

async function assertServiceExists(code: string): Promise<void> {
  if (!(await publicRepository.findActiveServiceId(code))) {
    throw new ValidationError('The request is not valid', {
      issues: [{ path: 'service_interest', code: 'invalid_value', message: 'Unknown service' }],
    });
  }
}

/** Public form uploads: documents and images only. */
const PUBLIC_UPLOAD_CATEGORIES = ['documents', 'images'] as const;
/** A public attachment must be claimed by a form within this time. */
const ATTACHMENT_CLAIM_WINDOW_MS = 60 * 60 * 1000;

/**
 * Checks that every id is a public attachment from POST /public/uploads, less than an hour
 * old and not already used by another enquiry. Returns the ids to store.
 */
async function claimableAttachments(ids: readonly string[]): Promise<string[]> {
  if (!ids.length) return [];
  const since = new Date(Date.now() - ATTACHMENT_CLAIM_WINDOW_MS);
  const [files, claimed] = await Promise.all([
    publicRepository.findPublicAttachments(ids, since),
    publicRepository.findClaimedAttachmentIds(ids),
  ]);
  const usable = new Set(files.map((f) => f.id));
  const bad = ids.filter((id) => !usable.has(id) || claimed.has(id));
  if (bad.length) {
    throw new ValidationError('The request is not valid', {
      issues: bad.map((id) => ({
        path: 'attachment_ids',
        code: 'invalid_value',
        message: `Attachment ${id} is unknown, expired or already used`,
      })),
    });
  }
  return [...ids];
}

async function saveEnquiry(
  enquiryType: string,
  body: {
    name: string;
    email?: string;
    phone?: string;
    source?: string;
    utm?: Record<string, string | undefined>;
  },
  fields: { subject: string | null; message: string | null; serviceInterest: string | null },
  attachments: string[] = [],
): Promise<FormReceipt> {
  const utm = Object.fromEntries(
    Object.entries(body.utm ?? {}).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );
  const row = await publicRepository.createEnquiry({
    enquiryType,
    name: body.name,
    email: body.email ?? null,
    phone: body.phone ?? null,
    subject: fields.subject,
    message: fields.message,
    serviceInterest: fields.serviceInterest,
    source: body.source ?? null,
    utm,
    attachments,
  });
  notificationService.notifyNewEnquiry({ enquiryId: row.id, enquiryType });
  return {
    id: row.id,
    enquiry_type: row.enquiry_type,
    status: 'received',
    created_at: row.created_at.toISOString(),
  };
}

/** Public attachments not used by any enquiry after this long are removed. */
export const UNUSED_ATTACHMENT_MS = 24 * 60 * 60 * 1000;

/**
 * Housekeeping: public form attachments (kind attachment, no project) older than 24 hours
 * that no enquiry lists are deleted from storage and soft deleted. Returns the count.
 */
export async function cleanupUnusedAttachments(now = Date.now()): Promise<number> {
  const files = await publicRepository.findPublicAttachmentsBefore(
    new Date(now - UNUSED_ATTACHMENT_MS),
  );
  if (!files.length) return 0;
  const claimed = await publicRepository.findClaimedAttachmentIds(files.map((f) => f.id));
  let count = 0;
  for (const file of files) {
    if (claimed.has(file.id)) continue;
    await storage().deleteObject(file.storage_key);
    count += (await publicRepository.softDeleteFile(file.id)).count;
  }
  return count;
}
