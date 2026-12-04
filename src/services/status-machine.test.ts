import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { newClient } from '../../tests/helpers/projects.js';
import { prisma } from '../lib/prisma.js';
import {
  PROJECT_STATUSES,
  SERVICE_REQUEST_STATUSES,
  TRANSITIONS,
  canTransition,
  changeStatus,
  type StatusActor,
} from './status-machine.js';

const ACTORS: StatusActor[] = ['client', 'staff', 'system'];
let clientId: string;

beforeAll(async () => {
  clientId = (await newClient()).id;
});
afterAll(async () => {
  await prisma.$disconnect();
});

const newProject = (status = 'draft') =>
  prisma.projects.create({
    data: { client_user_id: clientId, title: 'Status machine test', status },
    select: { id: true },
  });

describe('transition rules', () => {
  it('every listed transition is allowed for its actors and only for them', () => {
    for (const entity of ['project', 'service_request'] as const) {
      const statuses: readonly string[] =
        entity === 'project' ? PROJECT_STATUSES : SERVICE_REQUEST_STATUSES;
      for (const t of TRANSITIONS[entity]) {
        expect(statuses).toContain(t.from);
        expect(statuses).toContain(t.to);
        for (const actor of ACTORS) {
          expect(
            canTransition(entity, t.from, t.to, actor),
            `${entity} ${t.from}->${t.to} ${actor}`,
          ).toBe(t.actors.includes(actor));
        }
      }
    }
  });

  it('clients may only submit a draft and cancel before work starts', () => {
    const clientMoves = (entity: 'project' | 'service_request') =>
      TRANSITIONS[entity]
        .filter((t) => t.actors.includes('client'))
        .map((t) => `${t.from}->${t.to}`)
        .sort();
    expect(clientMoves('project')).toEqual(
      [
        'draft->cancelled',
        'draft->submitted',
        'submitted->cancelled',
        'under_review->cancelled',
      ].sort(),
    );
    expect(clientMoves('service_request')).toEqual(
      [
        'submitted->cancelled',
        'under_review->cancelled',
        // Deliverable approval and revision requests (deliverables module).
        'delivered->completed',
        'delivered->revision_requested',
      ].sort(),
    );
  });

  it('rejects illegal transitions', () => {
    expect(canTransition('project', 'draft', 'completed', 'staff')).toBe(false);
    expect(canTransition('project', 'quote_sent', 'cancelled', 'client')).toBe(false);
    expect(canTransition('project', 'completed', 'draft', 'staff')).toBe(false);
    expect(canTransition('project', 'cancelled', 'submitted', 'client')).toBe(false);
    expect(canTransition('project', 'submitted', 'submitted', 'client')).toBe(false);
    expect(canTransition('project', 'delivered', 'revision_requested', 'staff')).toBe(false);
    expect(canTransition('service_request', 'draft', 'submitted', 'client')).toBe(false);
    expect(canTransition('service_request', 'completed', 'refunded', 'staff')).toBe(false);
    expect(canTransition('project', 'in_progress', 'quality_review', 'client')).toBe(false);
  });
});

describe('changeStatus', () => {
  it('updates the row and writes a status_history entry', async () => {
    const project = await newProject();
    const updated = await prisma.$transaction((tx) =>
      changeStatus(tx, 'project', project.id, 'submitted', {
        actorId: clientId,
        actor: 'client',
        reason: 'Ready',
        data: { submitted_at: new Date() },
      }),
    );
    expect(updated.status).toBe('submitted');
    expect(updated.submitted_at).not.toBeNull();
    const history = await prisma.status_history.findMany({ where: { entity_id: project.id } });
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({
      entity_type: 'project',
      from_status: 'draft',
      to_status: 'submitted',
      changed_by: clientId,
      reason: 'Ready',
    });
  });

  it('409 INVALID_STATUS_TRANSITION for a move the actor may not make; nothing written', async () => {
    const project = await newProject('submitted');
    await expect(
      prisma.$transaction((tx) =>
        changeStatus(tx, 'project', project.id, 'quote_sent', {
          actorId: clientId,
          actor: 'client',
        }),
      ),
    ).rejects.toMatchObject({ statusCode: 409, code: 'INVALID_STATUS_TRANSITION' });
    expect(await prisma.status_history.count({ where: { entity_id: project.id } })).toBe(0);
    expect((await prisma.projects.findUniqueOrThrow({ where: { id: project.id } })).status).toBe(
      'submitted',
    );
  });

  it('409 CONFLICT when the status changed since it was read (optimistic check)', async () => {
    const project = await newProject('submitted');
    await prisma.projects.update({ where: { id: project.id }, data: { status: 'under_review' } });
    await expect(
      prisma.$transaction((tx) =>
        changeStatus(tx, 'project', project.id, 'cancelled', {
          actorId: clientId,
          actor: 'client',
          expectedFrom: 'submitted',
        }),
      ),
    ).rejects.toMatchObject({ statusCode: 409, code: 'CONFLICT' });
    expect(await prisma.status_history.count({ where: { entity_id: project.id } })).toBe(0);
  });

  it('works for service requests and rolls back with the caller transaction', async () => {
    const project = await newProject();
    const service = await prisma.services.findUniqueOrThrow({ where: { code: 'transcription' } });
    const req = await prisma.service_requests.create({
      data: { project_id: project.id, service_id: service.id, unit: 'audio_minute' },
    });
    await expect(
      prisma.$transaction(async (tx) => {
        await changeStatus(tx, 'service_request', req.id, 'under_review', {
          actorId: null,
          actor: 'system',
        });
        throw new Error('rollback');
      }),
    ).rejects.toThrow('rollback');
    expect(
      (await prisma.service_requests.findUniqueOrThrow({ where: { id: req.id } })).status,
    ).toBe('submitted');
    expect(await prisma.status_history.count({ where: { entity_id: req.id } })).toBe(0);

    const moved = await prisma.$transaction((tx) =>
      changeStatus(tx, 'service_request', req.id, 'under_review', {
        actorId: null,
        actor: 'system',
      }),
    );
    expect(moved.status).toBe('under_review');
    const [row] = await prisma.status_history.findMany({ where: { entity_id: req.id } });
    expect(row).toMatchObject({ entity_type: 'service_request', changed_by: null });
  });

  it('404 for an unknown or deleted project', async () => {
    const project = await newProject();
    await prisma.projects.update({ where: { id: project.id }, data: { deleted_at: new Date() } });
    await expect(
      prisma.$transaction((tx) =>
        changeStatus(tx, 'project', project.id, 'submitted', {
          actorId: clientId,
          actor: 'client',
        }),
      ),
    ).rejects.toMatchObject({ statusCode: 404 });
  });
});
