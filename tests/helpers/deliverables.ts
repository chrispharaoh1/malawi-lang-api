import request from 'supertest';
import { expect } from 'vitest';
import {
  makeDeliverable,
  type MakeDeliverableOptions,
} from '../../scripts/lib/make-deliverable.js';
import { makeQuote } from '../../scripts/lib/make-quote.js';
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

/**
 * A submitted, quoted project with `requests` service requests that are paid and queued (the
 * payment step is skipped by setting the statuses), ready for deliverables.
 */
export async function queuedProject(client: Client, serviceCode: string, requests = 1) {
  await verifyEmail(client.id);
  const project = await createProjectApi(client);
  expect(project.status, JSON.stringify(project.body)).toBe(201);
  const projectId = project.body.id as string;
  const requestIds: string[] = [];
  for (let i = 0; i < requests; i += 1) {
    const file = await sourceFile(projectId, client.id);
    const res = await addRequestApi(client, projectId, {
      file_id: file.id,
      service: serviceCode,
      source_language: 'ny',
      quantity: 10,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    requestIds.push(res.body.id as string);
  }
  const submitted = await api
    .post(`/api/v1/projects/${projectId}/submit`)
    .set(client.auth)
    .send({ accept_terms: true, terms_version: '2026-01' });
  expect(submitted.status, JSON.stringify(submitted.body)).toBe(200);
  await makeQuote(prisma, projectId, { taxRatePercent: '16.5' });
  // Paid: skip the payment and move everything to queued.
  await prisma.projects.update({ where: { id: projectId }, data: { status: 'queued' } });
  await prisma.service_requests.updateMany({
    where: { project_id: projectId },
    data: { status: 'queued' },
  });
  return { projectId, requestIds, requestId: requestIds[0] };
}

/** A queued project whose (first) request has a delivered deliverable. */
export async function deliveredProject(
  client: Client,
  serviceCode: string,
  options: MakeDeliverableOptions & { requests?: number } = {},
) {
  const project = await queuedProject(client, serviceCode, options.requests ?? 1);
  const deliverable = await makeDeliverable(prisma, project.requestId, options);
  return { ...project, deliverable };
}
