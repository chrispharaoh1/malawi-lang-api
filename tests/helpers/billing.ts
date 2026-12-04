import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { expect } from 'vitest';
import { makeQuote, type MakeQuoteOptions } from '../../scripts/lib/make-quote.js';
import { app } from '../../src/app.js';
import { prisma } from '../../src/lib/prisma.js';
import {
  addRequestApi,
  createProjectApi,
  sourceFile,
  verifyEmail,
  type Client,
} from './projects.js';

const api = request(app);

/** Tax used by billing tests: 1000.00 + 16.5% = 1165.00. */
export const TEST_TAX_RATE = '16.5';

/**
 * A submitted project (one request: 10 minutes x 100 MWK = 1000.00) with a sent quote made
 * by the dev helper. The client's email is verified.
 */
export async function quotedProject(
  client: Client,
  serviceCode: string,
  quoteOptions: MakeQuoteOptions = {},
) {
  await verifyEmail(client.id);
  const project = await createProjectApi(client);
  expect(project.status, JSON.stringify(project.body)).toBe(201);
  const projectId = project.body.id as string;
  const file = await sourceFile(projectId, client.id);
  const req = await addRequestApi(client, projectId, {
    file_id: file.id,
    service: serviceCode,
    source_language: 'ny',
    quantity: 10,
  });
  expect(req.status, JSON.stringify(req.body)).toBe(201);
  const submitted = await api
    .post(`/api/v1/projects/${projectId}/submit`)
    .set(client.auth)
    .send({ accept_terms: true, terms_version: '2026-01' });
  expect(submitted.status, JSON.stringify(submitted.body)).toBe(200);
  const quote = await makeQuote(prisma, projectId, {
    taxRatePercent: TEST_TAX_RATE,
    ...quoteOptions,
  });
  return { projectId, requestId: req.body.id as string, quote };
}

export const acceptQuoteApi = (client: Client, quoteId: string) =>
  api
    .post(`/api/v1/quotes/${quoteId}/accept`)
    .set(client.auth)
    .send({ accept_terms: true, terms_version: '2026-01' });

/** A project with an accepted quote and its issued invoice (total 1165.00 MWK). */
export async function invoicedProject(client: Client, serviceCode: string) {
  const quoted = await quotedProject(client, serviceCode);
  const accepted = await acceptQuoteApi(client, quoted.quote.id);
  expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
  return { ...quoted, invoiceId: accepted.body.invoice.id as string };
}

export async function createPromo(
  overrides: Partial<{
    discount_type: string;
    discount_value: string;
    currency: string | null;
    min_order: string;
    max_uses: number | null;
    used_count: number;
    valid_from: Date | null;
    valid_to: Date | null;
    applies_to: object;
    is_active: boolean;
  }> = {},
) {
  return prisma.promo_codes.create({
    data: {
      code: `T${randomUUID().replace(/-/g, '').slice(0, 12).toUpperCase()}`,
      description: 'Test promo',
      discount_type: 'percent',
      discount_value: '10',
      ...overrides,
    },
    select: { id: true, code: true },
  });
}

/** Sets a member's org_role in every organisation they belong to. */
export async function setOrgRole(userId: string, orgRole: string): Promise<void> {
  await prisma.organisation_members.updateMany({
    where: { user_id: userId },
    data: { org_role: orgRole },
  });
}

export const payApi = (client: Client, invoiceId: string, body: object, key?: string) => {
  const req = api.post(`/api/v1/invoices/${invoiceId}/payments`).set(client.auth);
  if (key !== undefined) req.set('Idempotency-Key', key);
  return req.send(body);
};

export const newKey = () => randomUUID();

type BinaryParser = Extract<
  Parameters<request.Test['parse']>[0],
  (res: never, callback: never) => void
>;

/** Supertest parser that collects a binary body (PDFs) into a Buffer. */
export const binaryParser: BinaryParser = (res, callback) => {
  const chunks: Buffer[] = [];
  res.on('data', (chunk: Buffer) => chunks.push(chunk));
  res.on('end', () => callback(null, Buffer.concat(chunks)));
};
