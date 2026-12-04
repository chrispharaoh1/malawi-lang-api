import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { makeQuote } from '../../../scripts/lib/make-quote.js';
import { expectError } from '../../../tests/helpers/auth.js';
import { acceptQuoteApi, quotedProject, setOrgRole } from '../../../tests/helpers/billing.js';
import { createOrganisation } from '../../../tests/helpers/files.js';
import {
  newClient,
  pricedService,
  relogin,
  verifyEmail,
  type Client,
} from '../../../tests/helpers/projects.js';
import { auditCount, createUserWithRoles } from '../../../tests/helpers/staff.js';
import { app } from '../../app.js';
import { businessToday } from '../../common/dates.js';
import { prisma } from '../../lib/prisma.js';
import { settingsService } from '../../services/settings.service.js';

const api = request(app);

let owner: Client;
let member: Client;
let billing: Client;
let stranger: Client;
let serviceCode: string;

beforeAll(async () => {
  owner = await newClient();
  member = await newClient();
  billing = await newClient();
  stranger = await newClient();
  await createOrganisation([owner.id, member.id, billing.id]);
  await setOrgRole(billing.id, 'billing');
  await verifyEmail(billing.id);
  await Promise.all([relogin(owner), relogin(member), relogin(billing)]);
  serviceCode = (await pricedService()).code;
});
afterAll(async () => {
  await prisma.$disconnect();
});

describe('GET quotes', () => {
  it('shows sent quotes with items and totals, and hides drafts', async () => {
    const { projectId, quote } = await quotedProject(owner, serviceCode);
    const draft = await makeQuote(prisma, projectId, { draft: true });

    const list = await api.get(`/api/v1/projects/${projectId}/quotes`).set(owner.auth);
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    expect((list.body.results as { id: string }[]).map((q) => q.id)).toEqual([quote.id]);
    expect(list.body.results[0]).toMatchObject({
      reference: quote.reference,
      status: 'sent',
      currency: 'MWK',
      subtotal: '1000.00',
      tax_total: '165.00',
      total: '1165.00',
      valid_until: quote.validUntil,
      is_expired: false,
      items: [
        expect.objectContaining({ quantity: '10', unit_price: '100.00', line_total: '1000.00' }),
      ],
    });

    expectError(await api.get(`/api/v1/quotes/${draft.id}`).set(owner.auth), 404, 'NOT_FOUND');
    const one = await api.get(`/api/v1/quotes/${quote.id}`).set(member.auth);
    expect(one.status).toBe(200); // organisation members can see it
  });

  it('404 for a client outside the project, 403 for staff, 400 for a bad id', async () => {
    const { projectId, quote } = await quotedProject(owner, serviceCode);
    expectError(await api.get(`/api/v1/quotes/${quote.id}`).set(stranger.auth), 404, 'NOT_FOUND');
    expectError(
      await api.get(`/api/v1/projects/${projectId}/quotes`).set(stranger.auth),
      404,
      'NOT_FOUND',
    );
    const staff = await createUserWithRoles(['officer']);
    expectError(await api.get(`/api/v1/quotes/${quote.id}`).set(staff.auth), 403, 'CLIENT_ONLY');
    expectError(
      await api.get('/api/v1/quotes/not-a-uuid').set(owner.auth),
      400,
      'VALIDATION_ERROR',
    );
    expect((await api.get(`/api/v1/quotes/${quote.id}`)).status).toBe(401);
  });

  it('GET /quotes/{id}/pdf returns a PDF', async () => {
    const { quote } = await quotedProject(owner, serviceCode);
    const res = await api
      .get(`/api/v1/quotes/${quote.id}/pdf`)
      .set(owner.auth)
      .buffer(true)
      .parse((r, cb) => {
        const chunks: Buffer[] = [];
        r.on('data', (c: Buffer) => chunks.push(c));
        r.on('end', () => cb(null, Buffer.concat(chunks)));
      });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('application/pdf');
    expect(res.headers['content-disposition']).toContain(`${quote.reference}.pdf`);
    expect((res.body as Buffer).subarray(0, 5).toString()).toBe('%PDF-');
    expect(await auditCount(quote.id, 'quote.pdf.download')).toBe(1);
  });
});

describe('POST /quotes/{id}/accept', () => {
  it('accepts: invoice with items and totals, project and requests move, consent and audit', async () => {
    const { projectId, requestId, quote } = await quotedProject(owner, serviceCode);
    const res = await acceptQuoteApi(owner, quote.id);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.quote).toMatchObject({ status: 'accepted', terms_version: '2026-01' });
    expect(res.body.invoice).toMatchObject({ status: 'issued', total: '1165.00', currency: 'MWK' });

    const invoice = await prisma.invoices.findUniqueOrThrow({
      where: { id: res.body.invoice.id as string },
      include: { invoice_items: true },
    });
    const dueDays = await settingsService.invoiceDueDays();
    expect(invoice).toMatchObject({
      project_id: projectId,
      quote_id: quote.id,
      client_user_id: owner.id,
      status: 'issued',
    });
    expect(invoice.organisation_id).not.toBeNull();
    expect(invoice.subtotal.toFixed(2)).toBe('1000.00');
    expect(invoice.tax_total.toFixed(2)).toBe('165.00');
    expect(invoice.total.toFixed(2)).toBe('1165.00');
    expect(invoice.issued_at).not.toBeNull();
    expect(invoice.due_at?.getTime()).toBe(businessToday().getTime() + dueDays * 86_400_000);
    expect(invoice.billing_snapshot).toMatchObject({
      type: 'organisation',
      tax_rate_percent: '16.50',
    });
    expect(invoice.invoice_items).toHaveLength(1);
    expect(invoice.invoice_items[0]).toMatchObject({ service_request_id: requestId });
    expect(invoice.invoice_items[0]?.line_total.toFixed(2)).toBe('1000.00');

    const project = await prisma.projects.findUniqueOrThrow({ where: { id: projectId } });
    const req = await prisma.service_requests.findUniqueOrThrow({ where: { id: requestId } });
    expect(project.status).toBe('awaiting_payment');
    expect(req.status).toBe('awaiting_payment');
    const history = await prisma.status_history.findFirst({
      where: { entity_id: projectId, to_status: 'awaiting_payment' },
    });
    expect(history).toMatchObject({ from_status: 'quote_sent', changed_by: owner.id });

    const stored = await prisma.quotes.findUniqueOrThrow({ where: { id: quote.id } });
    expect(stored).toMatchObject({
      status: 'accepted',
      accepted_by: owner.id,
      terms_version: '2026-01',
    });
    expect(
      await prisma.consent_records.count({
        where: {
          user_id: owner.id,
          project_id: projectId,
          consent_type: 'terms',
          evidence: { path: ['source'], equals: 'quote_accept' },
        },
      }),
    ).toBe(1);
    expect(await auditCount(quote.id, 'quote.accept')).toBe(1);
  });

  it('accepting twice gives 409 and creates one invoice', async () => {
    const { quote } = await quotedProject(owner, serviceCode);
    const [a, b] = await Promise.all([
      acceptQuoteApi(owner, quote.id),
      acceptQuoteApi(owner, quote.id),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expectError(await acceptQuoteApi(owner, quote.id), 409, 'QUOTE_NOT_OPEN');
    expect(await prisma.invoices.count({ where: { quote_id: quote.id } })).toBe(1);
  });

  it('an expired quote becomes "expired" and gives 422 QUOTE_EXPIRED', async () => {
    const { quote } = await quotedProject(owner, serviceCode, { validDays: -1 });
    const got = await api.get(`/api/v1/quotes/${quote.id}`).set(owner.auth);
    expect(got.body.is_expired).toBe(true);
    expectError(await acceptQuoteApi(owner, quote.id), 422, 'QUOTE_EXPIRED');
    const stored = await prisma.quotes.findUniqueOrThrow({ where: { id: quote.id } });
    expect(stored.status).toBe('expired');
    expect(await prisma.invoices.count({ where: { quote_id: quote.id } })).toBe(0);
  });

  it('403 PROJECT_OWNER_ONLY for an organisation member without a billing role', async () => {
    const { quote } = await quotedProject(owner, serviceCode);
    expectError(await acceptQuoteApi(member, quote.id), 403, 'PROJECT_OWNER_ONLY');
    expectError(await acceptQuoteApi(stranger, quote.id), 404, 'NOT_FOUND');
    // A member with org_role billing may accept.
    const res = await acceptQuoteApi(billing, quote.id);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  });

  it('403 EMAIL_NOT_VERIFIED and 400 for invalid input', async () => {
    const { quote } = await quotedProject(owner, serviceCode);
    await prisma.users.update({ where: { id: owner.id }, data: { email_verified_at: null } });
    try {
      expectError(await acceptQuoteApi(owner, quote.id), 403, 'EMAIL_NOT_VERIFIED');
    } finally {
      await prisma.users.update({
        where: { id: owner.id },
        data: { email_verified_at: new Date() },
      });
    }
    const send = (body: object) =>
      api.post(`/api/v1/quotes/${quote.id}/accept`).set(owner.auth).send(body);
    expectError(
      await send({ accept_terms: false, terms_version: '2026-01' }),
      400,
      'VALIDATION_ERROR',
    );
    expectError(await send({ accept_terms: true }), 400, 'VALIDATION_ERROR');
    expectError(
      await send({ accept_terms: true, terms_version: '2026-01', total: '1' }),
      400,
      'VALIDATION_ERROR',
    );
  });
});

describe('POST /quotes/{id}/decline', () => {
  it('declines: quote declined, project and requests back to under_review with history', async () => {
    const { projectId, requestId, quote } = await quotedProject(owner, serviceCode);
    const decline = (client: Client, body: object) =>
      api.post(`/api/v1/quotes/${quote.id}/decline`).set(client.auth).send(body);

    expectError(await decline(owner, { reason: 'x' }), 400, 'VALIDATION_ERROR');
    expectError(await decline(member, { reason: 'Too expensive' }), 403, 'PROJECT_OWNER_ONLY');
    const res = await decline(billing, { reason: 'Too expensive for us' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.status).toBe('declined');

    const project = await prisma.projects.findUniqueOrThrow({ where: { id: projectId } });
    const req = await prisma.service_requests.findUniqueOrThrow({ where: { id: requestId } });
    expect(project.status).toBe('under_review');
    expect(req.status).toBe('under_review');
    const history = await prisma.status_history.findFirst({
      where: { entity_id: projectId, from_status: 'quote_sent', to_status: 'under_review' },
    });
    expect(history?.reason).toContain('Too expensive for us');
    expect(await auditCount(quote.id, 'quote.decline')).toBe(1);
    expectError(await decline(owner, { reason: 'Again please' }), 409, 'QUOTE_NOT_OPEN');
  });
});

describe('POST /projects/{id}/quote-requests', () => {
  it('saves a quote enquiry with the project reference and the user details', async () => {
    const { projectId } = await quotedProject(owner, serviceCode);
    const project = await prisma.projects.findUniqueOrThrow({ where: { id: projectId } });
    const send = (client: Client, body: object) =>
      api.post(`/api/v1/projects/${projectId}/quote-requests`).set(client.auth).send(body);

    const res = await send(owner, { message: 'Please quote for 20 more minutes of audio.' });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const enquiry = await prisma.enquiries.findUniqueOrThrow({
      where: { id: res.body.id as string },
    });
    expect(enquiry).toMatchObject({ enquiry_type: 'quote', email: owner.email, status: 'new' });
    expect(enquiry.subject).toContain(project.reference);
    expect(enquiry.name.length).toBeGreaterThan(0);

    expectError(await send(owner, { message: 'short' }), 400, 'VALIDATION_ERROR');
    expectError(
      await send(owner, { message: 'A long enough message', extra: 1 }),
      400,
      'VALIDATION_ERROR',
    );
    expectError(
      await send(stranger, { message: 'Please quote for this project.' }),
      404,
      'NOT_FOUND',
    );
  });
});
