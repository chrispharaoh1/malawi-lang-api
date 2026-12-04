/**
 * DEMO DATA: PLACEHOLDERS ONLY. Never run automatically; never in production.
 *
 *   npm run db:seed:demo
 *
 * Fills empty website and pricing tables with clearly labelled sample data so the public
 * endpoints have something to show during development. Each block only runs when its table
 * is empty (or, for the landing page, when no page with slug "home" exists), so running it
 * twice changes nothing.
 *
 *   service_languages  English<->Chichewa pairs for the four starter services
 *   price_rules        MWK and USD placeholder prices (NOT real prices)
 *   tax_rates          one default row at 0% (set the real rate yourself)
 *   exchange_rates     one placeholder USD -> MWK rate
 *   faqs               three sample questions
 *   site_pages         a published "home" landing page with sections
 *   partners           two sample partners
 *   testimonials       two sample testimonials
 */
import 'dotenv/config';
import { PrismaClient } from '@prisma/client';

const LABEL = 'PLACEHOLDER';

if (process.env.NODE_ENV === 'production') {
  console.error(
    'Refusing to run: db:seed:demo inserts placeholder data and is not for production.',
  );
  process.exit(1);
}

const prisma = new PrismaClient();

/** English text with a marked placeholder for the Chichewa translation. */
const tr = (en: string) => ({ en, ny: `[${LABEL} ny] ${en}` });

type Result = { table: string; inserted: number | string };

async function serviceIds(): Promise<Map<string, string>> {
  const rows = await prisma.services.findMany({ select: { id: true, code: true } });
  return new Map(rows.map((r) => [r.code, r.id]));
}

async function languageIds(): Promise<Map<string, string>> {
  const rows = await prisma.languages.findMany({ select: { id: true, code: true } });
  return new Map(rows.map((r) => [r.code, r.id]));
}

async function seedServiceLanguages(): Promise<Result> {
  if ((await prisma.service_languages.count()) > 0)
    return { table: 'service_languages', inserted: 'skipped (not empty)' };
  const services = await serviceIds();
  const languages = await languageIds();
  const en = languages.get('en')!;
  const ny = languages.get('ny')!;
  const rows: { service: string; source: string; target: string | null }[] = [
    // Transcription and voice-over work in one language (source only).
    { service: 'transcription', source: ny, target: null },
    { service: 'transcription', source: en, target: null },
    { service: 'voice_over', source: ny, target: null },
    { service: 'voice_over', source: en, target: null },
    // Translation and subtitling between English and Chichewa; subtitling also same-language captions.
    { service: 'translation', source: en, target: ny },
    { service: 'translation', source: ny, target: en },
    { service: 'subtitling', source: en, target: ny },
    { service: 'subtitling', source: ny, target: en },
    { service: 'subtitling', source: ny, target: null },
    { service: 'subtitling', source: en, target: null },
  ];
  const data = rows
    .filter((r) => services.has(r.service))
    .map((r) => ({
      service_id: services.get(r.service)!,
      source_language_id: r.source,
      target_language_id: r.target,
    }));
  await prisma.service_languages.createMany({ data });
  return { table: 'service_languages', inserted: data.length };
}

async function seedPriceRules(): Promise<Result> {
  if ((await prisma.price_rules.count()) > 0)
    return { table: 'price_rules', inserted: 'skipped (not empty)' };
  const services = await serviceIds();
  const languages = await languageIds();
  const en = languages.get('en')!;
  const ny = languages.get('ny')!;
  // PLACEHOLDER prices, not real ones. Per unit: audio minute, word, video minute, finished minute.
  const defaults: [string, string, string, string, string][] = [
    // service,        MWK unit, MWK min,  USD unit, USD min
    ['transcription', '1500', '10000', '1.00', '6.00'],
    ['translation', '25', '15000', '0.02', '9.00'],
    ['subtitling', '2500', '15000', '1.50', '9.00'],
    ['voice_over', '20000', '40000', '12.00', '25.00'],
  ];
  const data = defaults.flatMap(([code, mwk, mwkMin, usd, usdMin]) => [
    { service_id: services.get(code)!, currency: 'MWK', unit_price: mwk, min_charge: mwkMin },
    { service_id: services.get(code)!, currency: 'USD', unit_price: usd, min_charge: usdMin },
  ]);
  // Language-pair rules for translation (English <-> Chichewa).
  for (const [source, target] of [
    [en, ny],
    [ny, en],
  ] as const) {
    data.push(
      {
        service_id: services.get('translation')!,
        currency: 'MWK',
        unit_price: '30',
        min_charge: '15000',
        ...pair(source, target),
      },
      {
        service_id: services.get('translation')!,
        currency: 'USD',
        unit_price: '0.025',
        min_charge: '9.00',
        ...pair(source, target),
      },
    );
  }
  await prisma.price_rules.createMany({ data });
  return { table: 'price_rules', inserted: data.length };
}

const pair = (source: string, target: string) => ({
  source_language_id: source,
  target_language_id: target,
});

async function seedTax(): Promise<Result> {
  if ((await prisma.tax_rates.count()) > 0)
    return { table: 'tax_rates', inserted: 'skipped (not empty)' };
  await prisma.tax_rates.create({
    data: { name: `${LABEL} tax (set the real rate)`, rate_percent: '0', is_default: true },
  });
  return { table: 'tax_rates', inserted: 1 };
}

async function seedExchangeRate(): Promise<Result> {
  if ((await prisma.exchange_rates.count()) > 0)
    return { table: 'exchange_rates', inserted: 'skipped (not empty)' };
  // PLACEHOLDER rate: 1 USD = 1750 MWK. Replace with the real rate.
  await prisma.exchange_rates.create({
    data: { base_currency: 'USD', quote_currency: 'MWK', rate: '1750' },
  });
  return { table: 'exchange_rates', inserted: 1 };
}

async function seedFaqs(): Promise<Result> {
  if ((await prisma.faqs.count()) > 0) return { table: 'faqs', inserted: 'skipped (not empty)' };
  const data = [
    [
      'general',
      'What services do you offer?',
      'Transcription, Chichewa/English translation, subtitles and voice-over.',
    ],
    [
      'pricing',
      'How is the price worked out?',
      'By service, language pair, length and turnaround. Use the estimate tool for a quick price.',
    ],
    [
      'files',
      'Which files can I upload?',
      'Common audio, video and document formats. See the upload page for the full list.',
    ],
  ].map(([category, question, answer], i) => ({
    category: category,
    question: tr(`${LABEL}: ${question}`),
    answer: tr(`${LABEL}: ${answer}`),
    sort_order: i + 1,
  }));
  await prisma.faqs.createMany({ data });
  return { table: 'faqs', inserted: data.length };
}

async function seedLandingPage(): Promise<Result> {
  if (await prisma.site_pages.findUnique({ where: { slug: 'home' } })) {
    return { table: 'site_pages', inserted: 'skipped ("home" exists)' };
  }
  await prisma.site_pages.create({
    data: {
      slug: 'home',
      page_type: 'landing',
      title: tr(`${LABEL} Home`),
      seo: { title: tr(`${LABEL} Language and media services in Malawi`) },
      status: 'published',
      published_at: new Date(),
      page_sections: {
        create: [
          {
            section_type: 'hero',
            sort_order: 1,
            content: {
              heading: tr(`${LABEL} Your words, in every language`),
              cta: tr('Get a quote'),
            },
          },
          { section_type: 'services', sort_order: 2, content: { heading: tr('Our services') } },
          { section_type: 'stats', sort_order: 3, content: { heading: tr('In numbers') } },
          { section_type: 'faq', sort_order: 4, content: { heading: tr('Questions') } },
        ],
      },
    },
  });
  return { table: 'site_pages', inserted: '1 page, 4 sections' };
}

async function seedPartners(): Promise<Result> {
  if ((await prisma.partners.count()) > 0)
    return { table: 'partners', inserted: 'skipped (not empty)' };
  await prisma.partners.createMany({
    data: [
      {
        name: `${LABEL} Partner A`,
        partner_type: 'partner',
        is_visible: true,
        consent_at: new Date(),
        sort_order: 1,
      },
      {
        name: `${LABEL} Client B`,
        partner_type: 'client',
        is_visible: true,
        consent_at: new Date(),
        sort_order: 2,
      },
    ],
  });
  return { table: 'partners', inserted: 2 };
}

async function seedTestimonials(): Promise<Result> {
  if ((await prisma.testimonials.count()) > 0)
    return { table: 'testimonials', inserted: 'skipped (not empty)' };
  await prisma.testimonials.createMany({
    data: [
      {
        author_name: `${LABEL} Reviewer 1`,
        organisation_name: 'Sample Organisation',
        quote: tr(`${LABEL}: Fast and accurate transcripts.`),
        rating: 5,
        is_visible: true,
        sort_order: 1,
      },
      {
        author_name: `${LABEL} Reviewer 2`,
        organisation_name: 'Sample Radio',
        quote: tr(`${LABEL}: Great Chichewa voice-over.`),
        rating: 5,
        is_visible: true,
        sort_order: 2,
      },
    ],
  });
  return { table: 'testimonials', inserted: 2 };
}

async function main() {
  console.warn('');
  console.warn('==================================================================');
  console.warn(' WARNING: inserting DEMO PLACEHOLDER data (not real prices or text)');
  console.warn(' Prices, tax (0%), exchange rate and texts are samples. Replace them');
  console.warn(' before going live. Tables that already have data are skipped.');
  console.warn('==================================================================');
  console.warn('');

  const results: Result[] = [];
  for (const step of [
    seedServiceLanguages,
    seedPriceRules,
    seedTax,
    seedExchangeRate,
    seedFaqs,
    seedLandingPage,
    seedPartners,
    seedTestimonials,
  ]) {
    results.push(await step());
  }
  console.table(results);
}

main()
  .catch((err: unknown) => {
    console.error('Demo seed failed:', err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
