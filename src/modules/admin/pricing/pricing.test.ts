import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adminGet, adminPatch, adminPost, staffWith } from '../../../../tests/helpers/admin.js';
import { expectError } from '../../../../tests/helpers/auth.js';
import { invoicedProject } from '../../../../tests/helpers/billing.js';
import { newClient, pricedService, type Client } from '../../../../tests/helpers/projects.js';
import { auditCount, type SignedInUser } from '../../../../tests/helpers/staff.js';
import { app } from '../../../app.js';
import { prisma } from '../../../lib/prisma.js';

const api = request(app);
let editor: SignedInUser;
let viewer: SignedInUser;
let client: Client;

beforeAll(async () => {
  [editor, viewer, client] = await Promise.all([
    staffWith(['pricing:view', 'pricing:edit']),
    staffWith(['pricing:view']),
    newClient(),
  ]);
});
afterAll(async () => {
  await prisma.$disconnect();
});

const adminPut = (user: SignedInUser, path: string, body: object) =>
  api.put(`/api/v1/admin${path}`).set(user.auth).send(body);
const adminDelete = (user: SignedInUser, path: string) =>
  api.delete(`/api/v1/admin${path}`).set(user.auth);
const estimate = (body: object) => api.post('/api/v1/public/estimates').send(body);

/** The service's active MWK default rule (no languages), first made by pricedService. */
async function mwkRule(serviceCode: string) {
  const res = await adminGet(
    viewer,
    `/price-rules?service=${serviceCode}&currency=MWK&active=true`,
  );
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  const rules = res.body.results as { id: string; unit_price: string; source_language: unknown }[];
  return rules.find((r) => r.source_language === null)!;
}

describe('access', () => {
  it('needs staff with pricing:view to read and pricing:edit to change', async () => {
    expectError(
      await api.get('/api/v1/admin/price-rules').set(client.auth),
      403,
      'PERMISSION_DENIED',
    );
    const nobody = await staffWith(['finance:view']);
    for (const path of [
      '/services',
      '/languages',
      '/turnaround-options',
      '/price-modifiers',
      '/exchange-rates',
    ]) {
      expectError(await adminGet(nobody, path), 403, 'PERMISSION_DENIED');
      expect((await adminGet(viewer, path)).status).toBe(200);
    }
    const service = await pricedService();
    expectError(
      await adminPost(viewer, '/price-rules', {
        service: service.code,
        currency: 'MWK',
        unit_price: '1',
      }),
      403,
      'PERMISSION_DENIED',
    );
    expectError(
      await adminPatch(viewer, `/services/${service.id}`, { name: 'X' }),
      403,
      'PERMISSION_DENIED',
    );
    expectError(
      await adminPost(viewer, '/exchange-rates', {
        base_currency: 'USD',
        quote_currency: 'MWK',
        rate: '1',
      }),
      403,
      'PERMISSION_DENIED',
    );
  });
});

describe('services and languages', () => {
  it('edits a service (audited) but never its code or unit', async () => {
    const service = await pricedService();
    const res = await adminPatch(editor, `/services/${service.id}`, {
      name: 'Renamed',
      sort_order: 5,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ name: 'Renamed', sort_order: 5, code: service.code });
    expect(await auditCount(service.id, 'service.update')).toBe(1);
    const audit = await prisma.audit_logs.findFirstOrThrow({
      where: { entity_id: service.id, action: 'service.update' },
      select: { before_data: true, after_data: true },
    });
    expect(audit.before_data).toMatchObject({ name: expect.stringContaining('Test service') });
    expect(audit.after_data).toMatchObject({ name: 'Renamed' });
    for (const body of [{ unit: 'word' }, { code: 'x' }, {}, { name: '' }]) {
      expectError(
        await adminPatch(editor, `/services/${service.id}`, body),
        400,
        'VALIDATION_ERROR',
      );
    }
    expectError(
      await adminPatch(editor, `/services/${randomUUID()}`, { name: 'X' }),
      404,
      'NOT_FOUND',
    );
  });

  it('replaces language pairs; a removed pair is refused by the public estimate at once', async () => {
    const service = await pricedService();
    const base = { service: service.code, quantity: 10, currency: 'MWK' };
    expect((await estimate({ ...base, source_language: 'en', target_language: 'ny' })).status).toBe(
      200,
    );
    const res = await adminPut(editor, `/services/${service.id}/languages`, {
      pairs: [
        { source: 'ny', target: null },
        { source: 'ny', target: 'en' },
      ],
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const pairs = (
      res.body.language_pairs as {
        source: { code: string };
        target: { code: string } | null;
        is_active: boolean;
      }[]
    )
      .map((p) => `${p.source.code}>${p.target?.code ?? ''}:${p.is_active}`)
      .sort();
    expect(pairs).toEqual(['en>ny:false', 'ny>:true', 'ny>en:true']);
    expect((await estimate({ ...base, source_language: 'en', target_language: 'ny' })).status).toBe(
      422,
    );
    expect((await estimate({ ...base, source_language: 'ny', target_language: 'en' })).status).toBe(
      200,
    );
    // Putting it back reactivates the same row (never deleted).
    await adminPut(editor, `/services/${service.id}/languages`, {
      pairs: [{ source: 'en', target: 'ny' }],
    });
    expect(await prisma.service_languages.count({ where: { service_id: service.id } })).toBe(3);
    expect(await auditCount(service.id, 'service.languages.replace')).toBe(2);
    expectError(
      await adminPut(editor, `/services/${service.id}/languages`, { pairs: [{ source: 'xx' }] }),
      422,
      'UNKNOWN_LANGUAGE',
    );
    expectError(
      await adminPut(editor, `/services/${service.id}/languages`, {
        pairs: [{ source: 'ny' }, { source: 'ny', target: null }],
      }),
      400,
      'VALIDATION_ERROR',
    );
  });

  it('lists and edits languages', async () => {
    const list = await adminGet(viewer, '/languages');
    const ny = (list.body.results as { id: string; code: string; sort_order: number }[]).find(
      (l) => l.code === 'ny',
    )!;
    const res = await adminPatch(editor, `/languages/${ny.id}`, { sort_order: ny.sort_order });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await auditCount(ny.id, 'language.update')).toBeGreaterThanOrEqual(1);
    for (const body of [{ code: 'zz' }, { text_direction: 'up' }, {}]) {
      expectError(await adminPatch(editor, `/languages/${ny.id}`, body), 400, 'VALIDATION_ERROR');
    }
  });
});

describe('turnaround options and modifiers', () => {
  it('creates and edits turnaround options with one default per service', async () => {
    const service = await pricedService();
    const make = (code: string, extra: object = {}) =>
      adminPost(editor, '/turnaround-options', {
        service: service.code,
        code,
        name: code,
        hours: 24,
        price_multiplier: '1.5',
        ...extra,
      });
    const a = await make('rush', { is_default: true });
    expect(a.status, JSON.stringify(a.body)).toBe(201);
    expect(a.body).toMatchObject({
      price_multiplier: '1.500',
      is_default: true,
      service: { code: service.code },
    });
    const b = await make('slow', { is_default: true, price_multiplier: 0.8 });
    expect(b.status).toBe(201);
    const list = await adminGet(viewer, `/turnaround-options?service=${service.code}`);
    expect(
      (list.body.results as { code: string; is_default: boolean }[])
        .filter((t) => t.is_default)
        .map((t) => t.code),
    ).toEqual(['slow']);
    expectError(await make('rush'), 409, 'TURNAROUND_CODE_EXISTS');
    for (const extra of [
      { price_multiplier: 0 },
      { price_multiplier: '11' },
      { hours: 0 },
      { code: 'Bad Code' },
    ]) {
      expectError(await make('x1', extra), 400, 'VALIDATION_ERROR');
    }
    const edited = await adminPatch(editor, `/turnaround-options/${a.body.id}`, {
      price_multiplier: '2',
    });
    expect(edited.body.price_multiplier).toBe('2.000');
    expect(await auditCount(a.body.id as string, 'turnaround.update')).toBe(1);
  });

  it('validates modifier values and the estimate uses a new modifier immediately', async () => {
    const service = await pricedService();
    const make = (extra: object) =>
      adminPost(editor, '/price-modifiers', {
        code: `m_${randomUUID().slice(0, 8)}`,
        name: 'Many speakers',
        service: service.code,
        modifier_type: 'percent',
        value: '10',
        condition: { speakers_gt: 2 },
        ...extra,
      });
    for (const extra of [
      { value: '150' },
      { value: '-101' },
      { modifier_type: 'fixed', value: '-5' },
      { modifier_type: 'bonus' },
      { condition: { 'Bad-Key': 1 } },
    ]) {
      expectError(await make(extra), 400, 'VALIDATION_ERROR');
    }
    expectError(await make({ service: 'no_such_service' }), 422, 'UNKNOWN_SERVICE');
    const body = {
      service: service.code,
      source_language: 'ny',
      quantity: 10,
      currency: 'MWK',
      options: { speakers: 3 },
    };
    const before = await estimate(body);
    const created = await make({ value: '20' });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    // Listed with its service (records the field's shape for the API reference).
    const listed = await adminGet(editor, '/price-modifiers');
    expect(
      (listed.body.results as { id: string; service: unknown }[]).find(
        (m) => m.id === created.body.id,
      )?.service,
    ).toMatchObject({ code: service.code });
    const after = await estimate(body);
    expect(after.status, JSON.stringify(after.body)).toBe(200);
    expect(JSON.stringify(after.body.modifiers)).toContain(created.body.code as string);
    expect(after.body.subtotal).not.toBe(before.body.subtotal);
    expectError(await make({ code: created.body.code }), 409, 'MODIFIER_CODE_EXISTS');
    expectError(
      await adminPatch(editor, `/price-modifiers/${created.body.id}`, { value: '101' }),
      422,
      'INVALID_MODIFIER_VALUE',
    );
    const off = await adminPatch(editor, `/price-modifiers/${created.body.id}`, {
      is_active: false,
    });
    expect(off.body.is_active).toBe(false);
    expect((await estimate(body)).body.subtotal).toBe(before.body.subtotal);
  });
});

describe('price rules', () => {
  it('refuses overlapping active rules for the same service, languages and currency', async () => {
    const service = await pricedService();
    const rule = (extra: object) =>
      adminPost(editor, '/price-rules', {
        service: service.code,
        currency: 'MWK',
        unit_price: '120',
        ...extra,
      });
    const clash = expectError(await rule({}), 409, 'PRICE_RULE_OVERLAP');
    expect((clash.details as { overlapping: unknown[] }).overlapping).toHaveLength(1);
    expectError(await rule({ effective_from: '2099-01-01' }), 409, 'PRICE_RULE_OVERLAP');
    // Other scopes and inactive rules do not clash.
    expect((await rule({ source_language: 'ny' })).status).toBe(201);
    expect(
      (await rule({ currency: 'USD', source_language: 'en', target_language: 'ny' })).status,
    ).toBe(201);
    const inactive = await rule({ is_active: false });
    expect(inactive.status).toBe(201);
    expectError(
      await adminPatch(editor, `/price-rules/${inactive.body.id}`, { is_active: true }),
      409,
      'PRICE_RULE_OVERLAP',
    );
    // Ending the existing rule frees the following dates.
    const current = await mwkRule(service.code);
    await adminPatch(editor, `/price-rules/${current.id}`, { effective_to: '2098-12-31' });
    expect((await rule({ effective_from: '2099-01-01' })).status).toBe(201);
  });

  it('validates values: no negative price, known currency and languages, sane dates', async () => {
    const service = await pricedService();
    const rule = (extra: object) =>
      adminPost(editor, '/price-rules', {
        service: service.code,
        currency: 'MWK',
        unit_price: '1',
        source_language: 'ny',
        ...extra,
      });
    for (const extra of [
      { unit_price: '-1' },
      { unit_price: '1.23456' },
      { min_charge: '-5' },
      { currency: 'EUR' },
      { effective_from: '2026-05-10', effective_to: '2026-05-01' },
      { source_language: null, target_language: 'en' },
      { turnaround: 'rush' },
    ]) {
      expectError(await rule(extra), 400, 'VALIDATION_ERROR');
    }
    expectError(await rule({ source_language: 'zz' }), 422, 'UNKNOWN_LANGUAGE');
    expectError(await rule({ service: 'missing_service' }), 422, 'UNKNOWN_SERVICE');
  });

  it('an edit is used by the next public estimate, and the pricing test returns exactly the same', async () => {
    const service = await pricedService();
    const body = { service: service.code, source_language: 'ny', quantity: 10, currency: 'MWK' };
    expect((await estimate(body)).body.subtotal).toBe('1000.00');
    const current = await mwkRule(service.code);
    const edited = await adminPatch(editor, `/price-rules/${current.id}`, { unit_price: '150' });
    expect(edited.status, JSON.stringify(edited.body)).toBe(200);
    expect(edited.body.unit_price).toBe('150.0000');
    expect(await auditCount(current.id, 'price_rule.update')).toBe(1);

    const publicRes = await estimate(body);
    expect(publicRes.body.subtotal).toBe('1500.00');
    const test = await adminPost(viewer, '/pricing/test', body);
    expect(test.status, JSON.stringify(test.body)).toBe(200);
    expect(test.body).toEqual(publicRes.body);
    const usd = { ...body, currency: 'USD', turnaround: undefined };
    expect((await adminPost(viewer, '/pricing/test', usd)).body).toEqual(
      (await estimate(usd)).body,
    );
    expectError(
      await adminPost(viewer, '/pricing/test', { ...body, quantity: -1 }),
      400,
      'VALIDATION_ERROR',
    );
    expectError(
      await adminPost(viewer, '/pricing/test', { ...body, extra: true }),
      400,
      'VALIDATION_ERROR',
    );
  });

  it('DELETE only deactivates a rule; existing quotes keep their amounts', async () => {
    const order = await invoicedProject(client, (await pricedService()).code);
    const quoteBefore = await prisma.quotes.findUniqueOrThrow({ where: { id: order.quote.id } });
    const service = await pricedService();
    const current = await mwkRule(service.code);
    const res = await adminDelete(editor, `/price-rules/${current.id}`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({
      deleted: false,
      deactivated: true,
      rule: { id: current.id, is_active: false },
    });
    expect(await prisma.price_rules.count({ where: { id: current.id } })).toBe(1);
    expect(await auditCount(current.id, 'price_rule.deactivate')).toBe(1);
    const again = await adminDelete(editor, `/price-rules/${current.id}`);
    expect(again.status).toBe(200);
    expect(await auditCount(current.id, 'price_rule.deactivate')).toBe(1);
    // The estimate falls back to the USD rule converted, or refuses: never the old MWK price.
    const after = await estimate({
      service: service.code,
      source_language: 'ny',
      quantity: 10,
      currency: 'MWK',
    });
    expect(after.body.subtotal).not.toBe('1000.00');
    const quoteAfter = await prisma.quotes.findUniqueOrThrow({ where: { id: order.quote.id } });
    expect(quoteAfter.total.toFixed(2)).toBe(quoteBefore.total.toFixed(2));
    expectError(await adminDelete(editor, `/price-rules/${randomUUID()}`), 404, 'NOT_FOUND');
  });
});

describe('exchange rates', () => {
  it('appends rates (never edits) and refuses bad values', async () => {
    const before = await prisma.exchange_rates.findMany({ orderBy: { id: 'asc' } });
    const first = await adminPost(editor, '/exchange-rates', {
      base_currency: 'USD',
      quote_currency: 'MWK',
      rate: '1750.5',
    });
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect(first.body).toMatchObject({ rate: '1750.500000', set_by: { id: editor.id } });
    const second = await adminPost(editor, '/exchange-rates', {
      base_currency: 'USD',
      quote_currency: 'MWK',
      rate: '1800',
    });
    expect(second.status).toBe(201);
    const after = await prisma.exchange_rates.findMany({ orderBy: { id: 'asc' } });
    expect(after).toHaveLength(before.length + 2);
    // Earlier rows are untouched.
    expect(after.slice(0, before.length).map((r) => r.rate.toString())).toEqual(
      before.map((r) => r.rate.toString()),
    );
    const list = await adminGet(viewer, '/exchange-rates?currency=USD');
    expect(list.body.results[0]).toMatchObject({ id: second.body.id, rate: '1800.000000' });
    expect(
      await prisma.audit_logs.count({
        where: { action: 'exchange_rate.create', actor_id: editor.id },
      }),
    ).toBeGreaterThanOrEqual(2);
    for (const body of [
      { base_currency: 'USD', quote_currency: 'USD', rate: '1' },
      { base_currency: 'USD', quote_currency: 'GBP', rate: '1' },
      { base_currency: 'USD', quote_currency: 'MWK', rate: '0' },
      { base_currency: 'USD', quote_currency: 'MWK', rate: '-3' },
    ]) {
      expectError(await adminPost(editor, '/exchange-rates', body), 400, 'VALIDATION_ERROR');
    }
    expectError(
      await adminPost(editor, '/exchange-rates', {
        base_currency: 'USD',
        quote_currency: 'MWK',
        rate: '1',
        effective_from: '2020-01-01T00:00:00Z',
      }),
      422,
      'RATE_IN_PAST',
    );
    expect(
      (await adminPatch(editor, `/exchange-rates/${second.body.id}`, { rate: '1' })).status,
    ).toBe(404);
  });
});
