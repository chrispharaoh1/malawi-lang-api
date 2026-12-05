import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { expectError } from '../../../tests/helpers/auth.js';
import {
  addLanguagePair,
  addPriceRule,
  createService,
  nonce,
} from '../../../tests/helpers/public.js';
import { app } from '../../app.js';
import { prisma } from '../../lib/prisma.js';

const api = request(app);

let service: { id: string; code: string };
let inactive: { id: string; code: string };
let unpriced: { id: string; code: string };

beforeAll(async () => {
  service = await createService({
    optionsSchema: { difficulty: { label: { en: 'Audio quality', ny: 'Ubwino wa mawu' } } },
  });
  await addLanguagePair(service.id, 'ny', null);
  await addLanguagePair(service.id, 'en', 'ny');
  await addPriceRule({
    serviceId: service.id,
    currency: 'MWK',
    unitPrice: '1000',
    minCharge: '5000',
  });
  await addPriceRule({
    serviceId: service.id,
    currency: 'MWK',
    unitPrice: '1500',
    source: 'en',
    target: 'ny',
  });
  // A service-specific rush option that replaces the general one.
  await prisma.turnaround_options.create({
    data: {
      service_id: service.id,
      code: 'rush',
      name: 'Rush (test)',
      hours: 24,
      price_multiplier: '1.250',
    },
  });

  inactive = await createService({ isActive: false });
  unpriced = await createService();
  await addLanguagePair(unpriced.id, 'ny', null);

  // USD -> MWK rate, newest, so USD estimates convert from MWK.
  await prisma.exchange_rates.create({
    data: { base_currency: 'USD', quote_currency: 'MWK', rate: '2000', effective_from: new Date() },
  });
});
afterAll(async () => {
  await prisma.$disconnect();
});

describe('catalogue', () => {
  it('GET /public/services lists only active services, cached for 5 minutes', async () => {
    // Look the test services up by code: test services pile up past one page of "t_".
    const res = await api.get(`/api/v1/public/services?q=${service.code}`);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('public, max-age=300');
    const codes = (res.body.results as { code: string }[]).map((s) => s.code);
    expect(codes).toContain(service.code);
    const hidden = await api.get(`/api/v1/public/services?q=${inactive.code}`);
    expect((hidden.body.results as { code: string }[]).map((s) => s.code)).not.toContain(
      inactive.code,
    );

    // Look each core service up by q: test services pile up and can push them off page 1.
    for (const code of ['transcription', 'translation', 'subtitling', 'voice_over']) {
      const one = await api.get(`/api/v1/public/services?q=${code}`);
      expect((one.body.results as { code: string }[]).map((s) => s.code)).toContain(code);
    }
  });

  it('GET /public/services/{code} has pairs, turnarounds and localised options', async () => {
    const en = await api.get(`/api/v1/public/services/${service.code}`);
    expect(en.status).toBe(200);
    expect(en.body.language_pairs).toEqual(
      expect.arrayContaining([
        { source_language: 'ny', target_language: null },
        { source_language: 'en', target_language: 'ny' },
      ]),
    );
    const rush = (en.body.turnaround_options as { code: string; name: string }[]).find(
      (t) => t.code === 'rush',
    );
    expect(rush).toMatchObject({ name: 'Rush (test)', price_multiplier: '1.25' });
    expect(en.body.options.difficulty.label).toBe('Audio quality');

    const ny = await api
      .get(`/api/v1/public/services/${service.code}`)
      .set('Accept-Language', 'ny');
    expect(ny.headers['content-language']).toBe('ny');
    expect(ny.body.options.difficulty.label).toBe('Ubwino wa mawu');

    expectError(await api.get(`/api/v1/public/services/${inactive.code}`), 404, 'NOT_FOUND');
    const missing = await api.get(`/api/v1/public/services/${inactive.code}`);
    expect(missing.headers['cache-control']).toBe('no-store');
  });

  it('GET /public/languages lists only active languages', async () => {
    const res = await api.get('/api/v1/public/languages?page_size=100');
    expect(res.status).toBe(200);
    const codes = (res.body.results as { code: string }[]).map((l) => l.code);
    expect(codes).toEqual(expect.arrayContaining(['en', 'ny']));
    expect(codes).not.toContain('tum');
  });

  it('GET /public/turnaround-options: general, or merged with a service filter', async () => {
    const general = await api.get('/api/v1/public/turnaround-options');
    expect(general.status).toBe(200);
    expect(general.headers['cache-control']).toBe('public, max-age=60');
    expect((general.body.results as { code: string }[]).map((t) => t.code)).toEqual(
      expect.arrayContaining(['standard', 'rush', 'urgent']),
    );

    const forService = await api.get(`/api/v1/public/turnaround-options?service=${service.code}`);
    const rush = (forService.body.results as { code: string; service: string | null }[]).filter(
      (t) => t.code === 'rush',
    );
    expect(rush).toEqual([expect.objectContaining({ service: service.code })]);

    expectError(
      await api.get(`/api/v1/public/turnaround-options?service=${inactive.code}`),
      404,
      'NOT_FOUND',
    );
  });

  it('GET /public/pricing returns rate cards, converting when needed', async () => {
    const mwk = await api.get('/api/v1/public/pricing');
    expect(mwk.status).toBe(200);
    expect(mwk.body.currency).toBe('MWK');
    const card = (mwk.body.results as { service: { code: string }; rates: unknown[] }[]).find(
      (r) => r.service.code === service.code,
    );
    expect(card?.rates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          source_language: null,
          unit_price: '1000',
          min_charge: '5000.00',
        }),
        expect.objectContaining({
          source_language: 'en',
          target_language: 'ny',
          unit_price: '1500',
        }),
      ]),
    );
    expect(
      (mwk.body.results as { service: { code: string } }[]).some(
        (r) => r.service.code === inactive.code,
      ),
    ).toBe(false);

    const usd = await api.get('/api/v1/public/pricing?currency=usd');
    const usdCard = (
      usd.body.results as {
        service: { code: string };
        rates: { converted_from: string | null; unit_price: string }[];
      }[]
    ).find((r) => r.service.code === service.code);
    expect(usdCard?.rates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ unit_price: '0.5', converted_from: 'MWK' }),
      ]),
    );
    expect(usd.body.warnings[0].code).toBe('CURRENCY_CONVERTED');

    const bad = expectError(
      await api.get('/api/v1/public/pricing?currency=EUR'),
      400,
      'VALIDATION_ERROR',
    );
    expect(JSON.stringify(bad.details)).toContain('currency');
  });

  it('GET /public/payment-methods falls back to the default methods', async () => {
    const res = await api.get('/api/v1/public/payment-methods');
    expect(res.status).toBe(200);
    expect((res.body.results as { code: string }[]).map((m) => m.code)).toEqual([
      'airtel_money',
      'tnm_mpamba',
      'card',
      'bank_transfer',
    ]);
  });

  it('GET /public/config returns currencies, file limits and contact details', async () => {
    const res = await api.get('/api/v1/public/config');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      currencies: ['MWK', 'USD'],
      default_currency: 'MWK',
      files: { max_size_gb: 5, max_size_bytes: 5 * 1024 ** 3 },
      contact: expect.objectContaining({ email: null }),
    });
    expect(res.body.files.supported_formats.audio).toContain('mp3');
  });
});

describe('POST /public/estimates', () => {
  const estimate = (body: object) => api.post('/api/v1/public/estimates').send(body);

  it('prices a request with the pair rule, a service turnaround and a modifier', async () => {
    const res = await estimate({
      service: service.code,
      source_language: 'en',
      target_language: 'ny',
      quantity: 10,
      turnaround: 'rush',
      options: { difficulty: 'difficult' },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    // 10 x 1500 = 15000; difficult audio +20% (seeded modifier) = 3000; rush x1.25 = 4500
    expect(res.body).toMatchObject({
      currency: 'MWK',
      unit_price: '1500',
      base_amount: '15000.00',
      modifiers: [expect.objectContaining({ code: 'difficult_audio', amount: '3000.00' })],
      turnaround: expect.objectContaining({ code: 'rush', price_multiplier: '1.25' }),
      turnaround_surcharge: '4500.00',
      subtotal: '22500.00',
    });
    const total = Number(res.body.subtotal) + Number(res.body.tax.amount);
    expect(res.body.total).toBe(total.toFixed(2));
    expect(Array.isArray(res.body.warnings)).toBe(true);
  });

  it('accepts difficulty "standard" as "normal" (no difficult surcharge)', async () => {
    const base = {
      service: service.code,
      source_language: 'en',
      target_language: 'ny',
      quantity: 10,
    };
    const standard = await estimate({ ...base, options: { difficulty: 'standard' } });
    const normal = await estimate({ ...base, options: { difficulty: 'normal' } });
    expect(standard.status, JSON.stringify(standard.body)).toBe(200);
    expect(normal.status, JSON.stringify(normal.body)).toBe(200);
    expect(standard.body.subtotal).toBe('15000.00');
    expect(standard.body.modifiers).toEqual([]);
    expect(normal.body.subtotal).toBe(standard.body.subtotal);
    expectError(
      await estimate({ ...base, options: { difficulty: 'hard' } }),
      400,
      'VALIDATION_ERROR',
    );
  });

  it('applies the minimum charge and converts to USD with a warning', async () => {
    const res = await estimate({
      service: service.code,
      source_language: 'ny',
      quantity: '1',
      currency: 'USD',
      promo_code: `NOPE${nonce()}`,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ currency: 'USD', price_currency: 'MWK', subtotal: '2.50' });
    const codes = (res.body.warnings as { code: string }[]).map((w) => w.code);
    expect(codes).toEqual(
      expect.arrayContaining(['CURRENCY_CONVERTED', 'MINIMUM_CHARGE_APPLIED', 'PROMO_NOT_APPLIED']),
    );
  });

  it('422 LANGUAGE_PAIR_NOT_SUPPORTED and PRICE_NOT_AVAILABLE', async () => {
    expectError(
      await estimate({
        service: service.code,
        source_language: 'ny',
        target_language: 'en',
        quantity: 5,
      }),
      422,
      'LANGUAGE_PAIR_NOT_SUPPORTED',
    );
    expectError(
      await estimate({ service: unpriced.code, source_language: 'ny', quantity: 5 }),
      422,
      'PRICE_NOT_AVAILABLE',
    );
    expectError(
      await estimate({ service: inactive.code, source_language: 'ny', quantity: 5 }),
      422,
      'SERVICE_NOT_AVAILABLE',
    );
  });

  it('400 with field details for invalid input or unknown fields', async () => {
    const bad = expectError(
      await estimate({ service: service.code, source_language: 'ny', quantity: -3 }),
      400,
      'VALIDATION_ERROR',
    );
    expect(JSON.stringify(bad.details)).toContain('quantity');

    const extra = expectError(
      await estimate({ service: service.code, source_language: 'ny', quantity: 1, discount: 50 }),
      400,
      'VALIDATION_ERROR',
    );
    expect(JSON.stringify(extra.details)).toContain('discount');

    expectError(
      await estimate({
        service: service.code,
        source_language: 'ny',
        quantity: 1,
        currency: 'EUR',
      }),
      400,
      'VALIDATION_ERROR',
    );
  });
});
