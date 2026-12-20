import request from 'supertest';
import { expect } from 'vitest';
import { app } from '../../src/app.js';
import { businessToday } from '../../src/common/dates.js';
import type { Scope } from '../../src/config/permissions.js';
import { prisma } from '../../src/lib/prisma.js';
import {
  addRequestApi,
  createProjectApi,
  sourceFile,
  verifyEmail,
  type Client,
} from './projects.js';
import { createCustomRole, createUserWithRoles, type SignedInUser } from './staff.js';

const api = request(app);

type Caller = { auth: { Authorization: string } };

/**
 * A staff member with a custom role holding these permissions. With scope "all" the role also
 * holds projects:view_all (Prompt B8: without it staff see only projects assigned to them), so
 * "all" still means every project; any narrower scope leaves it out (assigned projects only:
 * see assignOfficer).
 */
export async function staffWith(
  codes: readonly string[],
  scope: Scope = 'all',
): Promise<SignedInUser> {
  const all = scope === 'all' && !codes.includes('projects:view_all');
  const role = await createCustomRole([
    ...codes.map((code) => ({ code, scope })),
    ...(all ? [{ code: 'projects:view_all', scope: 'all' as const }] : []),
  ]);
  return createUserWithRoles([role.id]);
}

/** Makes a staff member one of the project's officers (project_officers), as an admin would. */
export async function assignOfficer(projectId: string, userId: string): Promise<void> {
  await prisma.project_officers.createMany({
    data: [{ project_id: projectId, user_id: userId }],
    skipDuplicates: true,
  });
}

export const adminGet = (user: Caller, path: string) =>
  api.get(`/api/v1/admin${path}`).set(user.auth);
export const adminPost = (user: Caller, path: string, body: object = {}) =>
  api.post(`/api/v1/admin${path}`).set(user.auth).send(body);
export const adminPatch = (user: Caller, path: string, body: object) =>
  api.patch(`/api/v1/admin${path}`).set(user.auth).send(body);
export const adminDelete = (user: Caller, path: string) =>
  api.delete(`/api/v1/admin${path}`).set(user.auth);

/**
 * A project the client submitted, with `requests` service requests (each 10 minutes x 100
 * MWK = 1000.00, on its own source file).
 */
export async function submittedProject(
  client: Client,
  serviceCode: string,
  options: { requests?: number; title?: string } = {},
) {
  await verifyEmail(client.id);
  const project = await createProjectApi(client, options.title ? { title: options.title } : {});
  expect(project.status, JSON.stringify(project.body)).toBe(201);
  const projectId = project.body.id as string;
  const requestIds: string[] = [];
  const fileIds: string[] = [];
  for (let i = 0; i < (options.requests ?? 1); i += 1) {
    const file = await sourceFile(projectId, client.id);
    const res = await addRequestApi(client, projectId, {
      file_id: file.id,
      service: serviceCode,
      source_language: 'ny',
      quantity: 10,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    requestIds.push(res.body.id as string);
    fileIds.push(file.id);
  }
  const submitted = await api
    .post(`/api/v1/projects/${projectId}/submit`)
    .set(client.auth)
    .send({ accept_terms: true, terms_version: '2026-01' });
  expect(submitted.status, JSON.stringify(submitted.body)).toBe(200);
  return { projectId, requestIds, requestId: requestIds[0], fileIds };
}

/** A JSON array of a response, typed for the test. */
export const rowsOf = <T = { id: string }>(value: unknown) => value as T[];
/** The ids of a JSON array of records. */
export const idsOf = (value: unknown) => rowsOf(value).map((r) => r.id);

export const statusOf = async (entity: 'project' | 'request', id: string) =>
  entity === 'project'
    ? (await prisma.projects.findUniqueOrThrow({ where: { id } })).status
    : (await prisma.service_requests.findUniqueOrThrow({ where: { id } })).status;

/** The default tax rate in effect today in the test database ("0.00" when none). */
export async function todaysTaxRate(): Promise<string> {
  const today = businessToday();
  const rate = await prisma.tax_rates.findFirst({
    where: {
      is_default: true,
      effective_from: { lte: today },
      OR: [{ effective_to: null }, { effective_to: { gte: today } }],
    },
    orderBy: { effective_from: 'desc' },
  });
  return rate ? rate.rate_percent.toFixed(2) : '0.00';
}
