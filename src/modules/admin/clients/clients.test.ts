import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  adminGet,
  adminPatch,
  adminPost,
  idsOf,
  staffWith,
  submittedProject,
} from '../../../../tests/helpers/admin.js';
import { expectError, PASSWORD, uniqueEmail, uniquePhone } from '../../../../tests/helpers/auth.js';
import { invoicedProject } from '../../../../tests/helpers/billing.js';
import { newClient, pricedService, type Client } from '../../../../tests/helpers/projects.js';
import { auditCount, type SignedInUser } from '../../../../tests/helpers/staff.js';
import { app } from '../../../app.js';
import { prisma } from '../../../lib/prisma.js';
import {
  notificationService,
  notificationsSettled,
} from '../../../services/notification.service.js';

const api = request(app);

let admin: SignedInUser;
let viewer: SignedInUser;
let serviceCode: string;

beforeAll(async () => {
  [admin, viewer] = await Promise.all([
    staffWith(['clients:view', 'clients:create', 'clients:edit', 'finance:view']),
    staffWith(['clients:view']),
  ]);
  serviceCode = (await pricedService()).code;
});
afterEach(() => {
  vi.restoreAllMocks();
});
afterAll(async () => {
  await prisma.$disconnect();
});

const newOrganisation = (name = `Org ${randomUUID().slice(0, 8)}`) =>
  prisma.organisations.create({ data: { name }, select: { id: true, name: true } });

async function createClient(body: Record<string, unknown>) {
  const spy = vi.spyOn(notificationService, 'sendInvitation');
  const res = await adminPost(admin, '/clients', body);
  const token = spy.mock.calls.at(-1)?.[0].token;
  spy.mockRestore();
  return { res, token };
}

async function confirmedPayment(
  clientId: string,
  invoiceId: string,
  amount: number,
  currency: string,
) {
  await prisma.payments.create({
    data: {
      invoice_id: invoiceId,
      client_user_id: clientId,
      method: 'cash',
      idempotency_key: randomUUID(),
      amount,
      currency,
      status: 'confirmed',
    },
  });
}

describe('creating a client', () => {
  it('invites the client, who accepts and signs in (end to end)', async () => {
    const org = await newOrganisation();
    const email = uniqueEmail();
    const { res, token } = await createClient({
      full_name: 'Phone Order Client',
      email,
      language: 'ny',
      organisation_id: org.id,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toMatchObject({
      full_name: 'Phone Order Client',
      email,
      status: 'invited',
      language: 'ny',
      organisation: { id: org.id, org_role: 'member', membership_status: 'invited' },
      project_count: 0,
      invitation: { sent_by: 'email' },
    });
    const clientId = res.body.id as string;
    const roles = await prisma.user_roles.findMany({
      where: { user_id: clientId },
      select: { roles: { select: { slug: true } } },
    });
    expect(roles.map((r) => r.roles.slug)).toEqual(['client']);
    expect(await auditCount(clientId, 'client.create')).toBe(1);

    const accepted = await api
      .post('/api/v1/auth/invitations/accept')
      .send({ token, password: PASSWORD });
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
    const me = await api
      .get('/api/v1/me')
      .set({ Authorization: `Bearer ${accepted.body.access_token as string}` });
    expect(me.status, JSON.stringify(me.body)).toBe(200);
    expect(JSON.stringify(me.body)).toContain('client');
    const member = await prisma.organisation_members.findFirstOrThrow({
      where: { user_id: clientId },
    });
    expect(member.status).toBe('active');
  });

  it('accepts a phone number only, and refuses duplicates and bad bodies', async () => {
    const { res } = await createClient({ full_name: 'SMS Client', phone: uniquePhone() });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.invitation).toMatchObject({ sent_by: 'sms' });

    const existing = await newClient();
    expectError(
      (await createClient({ full_name: 'Dup', email: existing.email })).res,
      409,
      'ACCOUNT_EXISTS',
    );
    expectError(
      (await createClient({ full_name: 'X', email: uniqueEmail(), organisation_id: randomUUID() }))
        .res,
      422,
      'ORGANISATION_NOT_FOUND',
    );
    for (const body of [
      { full_name: 'No contact' },
      { full_name: 'X', email: 'not-an-email' },
      { full_name: 'X', email: uniqueEmail(), status: 'active' },
      { email: uniqueEmail() },
    ]) {
      expectError((await createClient(body)).res, 400, 'VALIDATION_ERROR');
    }
    expectError(
      await adminPost(viewer, '/clients', { full_name: 'X', email: uniqueEmail() }),
      403,
      'PERMISSION_DENIED',
    );
  });
});

describe('listing clients', () => {
  it('filters, searches and totals confirmed payments by currency', async () => {
    const org = await newOrganisation(`Listing ${randomUUID().slice(0, 8)}`);
    const payer = await newClient();
    await prisma.organisation_members.create({
      data: { organisation_id: org.id, user_id: payer.id, status: 'active' },
    });
    const { invoiceId } = await invoicedProject(payer, serviceCode);
    await confirmedPayment(payer.id, invoiceId, 1000, 'MWK');
    await confirmedPayment(payer.id, invoiceId, 165, 'MWK');
    await confirmedPayment(payer.id, invoiceId, 20, 'USD');

    const res = await adminGet(viewer, `/clients?organisation_id=${org.id}`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.results).toEqual([
      expect.objectContaining({
        id: payer.id,
        organisation: expect.objectContaining({ id: org.id, name: org.name }),
        project_count: 1,
        confirmed_payments: [
          { currency: 'MWK', amount: '1165.00' },
          { currency: 'USD', amount: '20.00' },
        ],
      }),
    ]);
    expect(
      idsOf((await adminGet(viewer, `/clients?q=${encodeURIComponent(org.name)}`)).body.results),
    ).toEqual([payer.id]);
    expect(
      idsOf(
        (
          await adminGet(
            viewer,
            `/clients?q=${encodeURIComponent(payer.email)}&has_active_projects=true`,
          )
        ).body.results,
      ),
    ).toEqual([payer.id]);
    expect(
      (
        await adminGet(
          viewer,
          `/clients?q=${encodeURIComponent(payer.email)}&has_active_projects=false`,
        )
      ).body.count,
    ).toBe(0);
    // Staff accounts are never listed as clients.
    expect(
      (await adminGet(viewer, `/clients?q=${encodeURIComponent(admin.email)}`)).body.count,
    ).toBe(0);
    for (const q of ['status=deleted', 'has_active_projects=yes', 'sort=email']) {
      expectError(await adminGet(viewer, `/clients?${q}`), 400, 'VALIDATION_ERROR');
    }
  });

  it('uses the same number of queries for 2 or 6 rows (grouped, not per row)', async () => {
    const org = await newOrganisation();
    for (let i = 0; i < 6; i += 1) {
      const c = await newClient();
      await prisma.organisation_members.create({
        data: { organisation_id: org.id, user_id: c.id, status: 'active' },
      });
    }
    const models = [prisma.users, prisma.payments, prisma.projects, prisma.organisation_members];
    const methods = [
      'findMany',
      'findFirst',
      'findUnique',
      'count',
      'groupBy',
      'aggregate',
    ] as const;
    async function callsFor(pageSize: number) {
      // Sign-up emails of the clients above run in the background: let them finish first.
      await notificationsSettled();
      const spies = models.flatMap((model) =>
        methods.map((m) => vi.spyOn(model as unknown as Record<string, () => unknown>, m)),
      );
      const res = await adminGet(
        viewer,
        `/clients?organisation_id=${org.id}&page_size=${pageSize}`,
      );
      expect(res.body.results).toHaveLength(pageSize);
      const calls = spies.reduce((n, s) => n + s.mock.calls.length, 0);
      spies.forEach((s) => s.mockRestore());
      return calls;
    }
    const small = await callsFor(2);
    const large = await callsFor(6);
    expect(large).toBe(small);
    // 2 by the authenticate middleware (user, organisation) + clients, total, grouped payments.
    expect(small).toBe(5);
  });
});

describe('client detail, projects and invoices', () => {
  it('shows profile, projects by status, spend, tickets and notes', async () => {
    const client = await newClient();
    const { invoiceId, projectId } = await invoicedProject(client, serviceCode);
    await confirmedPayment(client.id, invoiceId, 500, 'MWK');
    await prisma.support_tickets.create({
      data: {
        user_id: client.id,
        subject: 'Help',
        description: 'Please',
        first_response_due_at: new Date(),
      },
    });
    await adminPost(
      await staffWith(['clients:view', 'clients:edit']),
      `/clients/${client.id}/notes`,
      { body: 'Prefers WhatsApp' },
    );
    const res = await adminGet(viewer, `/clients/${client.id}`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({
      id: client.id,
      status: 'active',
      projects_by_status: { awaiting_payment: 1 },
      recent_projects: [expect.objectContaining({ id: projectId })],
      confirmed_payments: [{ currency: 'MWK', amount: '500.00' }],
      open_support_tickets: 1,
      notes_count: 1,
    });
    const text = JSON.stringify(res.body);
    for (const secret of ['password_hash', 'two_factor_secret_enc', 'google_sub']) {
      expect(text).not.toContain(secret);
    }

    const projects = await adminGet(
      viewer,
      `/clients/${client.id}/projects?status=awaiting_payment`,
    );
    expect(idsOf(projects.body.results)).toEqual([projectId]);
    const invoices = await adminGet(admin, `/clients/${client.id}/invoices`);
    expect(invoices.status, JSON.stringify(invoices.body)).toBe(200);
    expect(idsOf(invoices.body.results)).toEqual([invoiceId]);
    expect(invoices.body.results[0]).toMatchObject({ total: '1165.00', currency: 'MWK' });
    expectError(await adminGet(viewer, `/clients/${client.id}/invoices`), 403, 'PERMISSION_DENIED');
    expectError(await adminGet(viewer, `/clients/${admin.id}`), 404, 'NOT_FOUND');
  });
});

describe('editing a client', () => {
  let client: Client;
  beforeAll(async () => {
    client = await newClient();
  });

  it('edits name, phone, language, marketing and organisation', async () => {
    const org = await newOrganisation();
    const phone = uniquePhone();
    const res = await adminPatch(admin, `/clients/${client.id}`, {
      full_name: 'Edited Client',
      phone,
      language: 'ny',
      marketing_opt_in: true,
      organisation_id: org.id,
      org_role: 'billing',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({
      full_name: 'Edited Client',
      phone,
      language: 'ny',
      marketing_opt_in: true,
      organisation: { id: org.id, org_role: 'billing', membership_status: 'active' },
    });
    const audit = await prisma.audit_logs.findFirstOrThrow({
      where: { entity_id: client.id, action: 'client.update' },
    });
    expect(audit.after_data).toMatchObject({ full_name: 'Edited Client', organisation_id: org.id });

    expect(
      (await adminPatch(admin, `/clients/${client.id}`, { org_role: 'manager' })).body.organisation,
    ).toMatchObject({ org_role: 'manager' });
    const left = await adminPatch(admin, `/clients/${client.id}`, { organisation_id: null });
    expect(left.body.organisation).toBeNull();
  });

  it('refuses email, status and other fields', async () => {
    for (const body of [
      { email: uniqueEmail() },
      { status: 'suspended' },
      { user_type: 'staff' },
      {},
      { organisation_id: null, org_role: 'owner' },
    ]) {
      expectError(await adminPatch(admin, `/clients/${client.id}`, body), 400, 'VALIDATION_ERROR');
    }
    const other = await newClient();
    const phone = uniquePhone();
    await adminPatch(admin, `/clients/${other.id}`, { phone });
    expectError(await adminPatch(admin, `/clients/${client.id}`, { phone }), 409, 'ACCOUNT_EXISTS');
    expectError(
      await adminPatch(viewer, `/clients/${client.id}`, { full_name: 'x' }),
      403,
      'PERMISSION_DENIED',
    );
  });
});

describe('scope own', () => {
  it('shows an officer only clients with a project assigned to them', async () => {
    const own = await staffWith(['clients:view', 'requests:view'], 'own');
    const client = await newClient();
    const { projectId } = await submittedProject(client, serviceCode);
    const search = () => adminGet(own, `/clients?q=${encodeURIComponent(client.email)}`);
    expect((await search()).body.count).toBe(0);
    expectError(await adminGet(own, `/clients/${client.id}`), 404, 'NOT_FOUND');
    await prisma.projects.update({
      where: { id: projectId },
      data: { assigned_officer_id: own.id },
    });
    expect(idsOf((await search()).body.results)).toEqual([client.id]);
    expect((await adminGet(own, `/clients/${client.id}`)).body.recent_projects).toHaveLength(1);
  });
});
