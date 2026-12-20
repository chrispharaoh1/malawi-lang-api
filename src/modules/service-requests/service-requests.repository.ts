import type { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma.js';

type Db = Prisma.TransactionClient | typeof prisma;

export const requestSelect = {
  id: true,
  reference: true,
  project_id: true,
  file_id: true,
  status: true,
  options: true,
  difficulty: true,
  quantity: true,
  unit: true,
  unit_price: true,
  line_total: true,
  currency: true,
  due_at: true,
  deadline_shorter_than_turnaround: true,
  client_notes: true,
  estimated_by_system: true,
  created_at: true,
  updated_at: true,
  services: { select: { id: true, code: true, name: true, unit: true, options_schema: true } },
  languages_service_requests_source_language_idTolanguages: { select: { code: true } },
  languages_service_requests_target_language_idTolanguages: { select: { code: true } },
  turnaround_options: { select: { code: true, name: true, hours: true } },
  files: {
    select: {
      id: true,
      original_name: true,
      size_bytes: true,
      duration_seconds: true,
      upload_status: true,
      scan_status: true,
      deleted_at: true,
    },
  },
} satisfies Prisma.service_requestsSelect;

export type RequestRow = Prisma.service_requestsGetPayload<{ select: typeof requestSelect }>;

const projectForRequest = {
  id: true,
  client_user_id: true,
  organisation_id: true,
  status: true,
  currency: true,
  deadline_at: true,
  deleted_at: true,
} satisfies Prisma.projectsSelect;

export const serviceRequestsRepository = {
  transaction<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    return prisma.$transaction(fn, { timeout: 15_000 });
  },

  /** A request whose project is visible under `projectWhere` (and not deleted). */
  findVisible(requestId: string, projectWhere: Prisma.projectsWhereInput) {
    return prisma.service_requests.findFirst({
      where: { id: requestId, projects: { AND: [{ deleted_at: null }, projectWhere] } },
      select: { ...requestSelect, projects: { select: projectForRequest } },
    });
  },

  listForProject(projectId: string, db: Db = prisma): Promise<RequestRow[]> {
    return db.service_requests.findMany({
      where: { project_id: projectId },
      select: requestSelect,
      orderBy: [{ created_at: 'asc' }, { id: 'asc' }],
    });
  },

  async listPage(projectId: string, skip: number, take: number) {
    const where = { project_id: projectId };
    const [rows, count] = await Promise.all([
      prisma.service_requests.findMany({
        where,
        select: requestSelect,
        orderBy: [{ created_at: 'asc' }, { id: 'asc' }],
        skip,
        take,
      }),
      prisma.service_requests.count({ where }),
    ]);
    return { rows, count };
  },

  findActiveService(code: string) {
    return prisma.services.findFirst({
      where: { code, is_active: true },
      select: { id: true, code: true, name: true, unit: true, options_schema: true },
    });
  },

  /** A file of the project that can be used as a request source. */
  findProjectFile(fileId: string) {
    return prisma.files.findUnique({
      where: { id: fileId },
      select: {
        id: true,
        project_id: true,
        kind: true,
        deleted_at: true,
        duration_seconds: true,
        upload_status: true,
        scan_status: true,
      },
    });
  },

  languageIds(codes: readonly string[]) {
    return prisma.languages.findMany({
      where: { code: { in: [...codes] } },
      select: { id: true, code: true },
    });
  },

  /** Active turnaround rows with this code for the service or for all services. */
  turnaroundRows(code: string, serviceId: string) {
    return prisma.turnaround_options.findMany({
      where: { code, is_active: true, OR: [{ service_id: serviceId }, { service_id: null }] },
      select: { id: true, service_id: true },
    });
  },

  create(data: Prisma.service_requestsUncheckedCreateInput, db: Db = prisma): Promise<RequestRow> {
    return db.service_requests.create({ data, select: requestSelect });
  },

  update(
    requestId: string,
    data: Prisma.service_requestsUncheckedUpdateInput,
    db: Db = prisma,
  ): Promise<RequestRow> {
    return db.service_requests.update({ where: { id: requestId }, data, select: requestSelect });
  },

  delete(requestId: string, db: Db = prisma) {
    return db.service_requests.delete({ where: { id: requestId }, select: { id: true } });
  },

  /** Sets projects.total_amount to the sum of its requests that are not cancelled. */
  async refreshProjectTotal(projectId: string, db: Db = prisma) {
    const sum = await db.service_requests.aggregate({
      where: { project_id: projectId, status: { not: 'cancelled' } },
      _sum: { line_total: true },
    });
    return db.projects.update({
      where: { id: projectId },
      data: { total_amount: sum._sum.line_total ?? 0, updated_at: new Date() },
      select: { total_amount: true },
    });
  },
};
