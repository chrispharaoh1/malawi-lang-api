import type { Prisma } from '@prisma/client';
import { AppError, NotFoundError, ValidationError } from '../../common/errors.js';
import { Decimal, type Currency } from '../../common/money.js';
import { buildPage, pageArgs } from '../../common/pagination.js';
import type { AuthUser } from '../../common/types.js';
import type { Scope } from '../../config/permissions.js';
import type { Language } from '../../middleware/language.js';
import { pricingService } from '../../services/pricing.service.js';
import { requestDue } from '../../services/request-due.js';
import { publicRepository } from '../public/public.repository.js';
import { mergeTurnarounds, toEstimateResponse, toTurnaround } from '../public/public.service.js';
import {
  assertDraft,
  assertProjectOwner,
  loadVisibleProject,
  projectVisibility,
} from '../projects/projects.service.js';
import { projectsRepository } from '../projects/projects.repository.js';
import {
  localizeOptionsSchema,
  parseOptionsSchema,
  validateOptions,
  type OptionsWarning,
} from './options-schema.js';
import {
  FILE_MINUTE_UNITS,
  minutesFromDuration,
  priceOptions,
  priceRequest,
  type RequestPrice,
} from './request-pricing.js';
import { toRequestResponse } from './service-requests.mapper.js';
import { serviceRequestsRepository } from './service-requests.repository.js';
import type {
  CreateRequestBody,
  EstimateRequestBody,
  ListRequestsQuery,
  PatchRequestBody,
} from './service-requests.schema.js';

const invalid = (path: string, message: string, code = 'invalid_value') =>
  new ValidationError('The request is not valid', { issues: [{ path, code, message }] });

type ServiceRow = NonNullable<
  Awaited<ReturnType<typeof serviceRequestsRepository.findActiveService>>
>;
type FileRow = NonNullable<Awaited<ReturnType<typeof serviceRequestsRepository.findProjectFile>>>;

async function loadActiveService(code: string): Promise<ServiceRow> {
  const service = await serviceRequestsRepository.findActiveService(code);
  if (!service) {
    throw new AppError(422, 'SERVICE_NOT_AVAILABLE', `The service "${code}" is not available`, {
      service: code,
    });
  }
  return service;
}

const isDifficulty = (v: unknown): v is 'normal' | 'difficult' =>
  v === 'normal' || v === 'difficult';

function withoutDifficulty(options: unknown): Record<string, unknown> {
  const copy = { ...((options ?? {}) as Record<string, unknown>) };
  delete copy.difficulty;
  return copy;
}

/**
 * Options checked against the service's schema. Difficulty comes from the body, else from
 * the options the client sent, else `fallback` (400 when body and options disagree).
 * Schema defaults never count as a choice; options.difficulty is then set to the result so
 * the stored options and the difficulty column agree.
 */
function checkOptions(
  service: ServiceRow,
  rawOptions: unknown,
  difficulty: string | undefined,
  fallback: string,
) {
  const result = validateOptions(service.options_schema, rawOptions);
  if (!result.ok) throw new ValidationError('The request is not valid', { issues: result.issues });
  const sent =
    rawOptions && typeof rawOptions === 'object'
      ? (rawOptions as Record<string, unknown>).difficulty
      : undefined;
  const fromOptions = isDifficulty(sent) ? sent : undefined;
  if (difficulty && fromOptions && difficulty !== fromOptions) {
    throw invalid('difficulty', 'difficulty and options.difficulty must be the same');
  }
  const chosen = difficulty ?? fromOptions ?? fallback;
  const options = { ...result.options };
  if ('difficulty' in options) options.difficulty = chosen;
  return { options, warnings: result.warnings, difficulty: chosen };
}

/**
 * Quantity: for minute-based services, the file's duration in whole minutes (rounded up)
 * when known; otherwise the quantity sent. 400 when neither is there.
 */
function chooseQuantity(
  unit: string,
  file: { duration_seconds: Decimal | null } | null,
  quantity: string | undefined,
): { quantity: Decimal; source: 'file' | 'request' } {
  if (FILE_MINUTE_UNITS.has(unit) && file) {
    const minutes = minutesFromDuration(file.duration_seconds);
    if (minutes) return { quantity: minutes, source: 'file' };
  }
  if (!quantity) {
    throw invalid(
      'quantity',
      FILE_MINUTE_UNITS.has(unit)
        ? 'Enter the number of minutes (the file length is not known yet)'
        : `Enter the quantity (${unit.replace('_', ' ')}s)`,
      'required',
    );
  }
  return { quantity: new Decimal(quantity), source: 'request' };
}

/** The file must be a source file of this project that is not deleted. */
async function loadSourceFile(projectId: string, fileId: string): Promise<FileRow> {
  const file = await serviceRequestsRepository.findProjectFile(fileId);
  if (!file || file.project_id !== projectId || file.deleted_at || file.kind !== 'source') {
    throw invalid('file_id', 'Choose a source file uploaded to this project');
  }
  return file;
}

interface PreparedRequest {
  service: ServiceRow;
  options: Record<string, string | number | boolean>;
  difficulty: string;
  quantity: Decimal;
  price: RequestPrice;
  warnings: OptionsWarning[];
  sourceLanguageId: string;
  targetLanguageId: string | null;
  turnaroundId: string | null;
  /** Hours of the chosen turnaround (for the due date, services/request-due.ts). */
  turnaroundHours: number;
}

/** Validates a request against its service, file and options, and prices it (also used by the admin "add a service request"). */
export async function prepareRequest(input: {
  projectId: string;
  currency: Currency;
  serviceCode: string;
  sourceLanguage: string;
  targetLanguage: string | null;
  fileId: string | null;
  options: unknown;
  turnaround: string | null;
  quantity: string | undefined;
  difficulty: string | undefined;
  fallbackDifficulty: string;
}): Promise<PreparedRequest> {
  const service = await loadActiveService(input.serviceCode);
  let file: FileRow | null = null;
  if (input.fileId) {
    file = await loadSourceFile(input.projectId, input.fileId);
  } else if (FILE_MINUTE_UNITS.has(service.unit)) {
    throw invalid('file_id', `A file is required for ${service.name}`, 'required');
  }
  const checked = checkOptions(service, input.options, input.difficulty, input.fallbackDifficulty);
  const { quantity } = chooseQuantity(service.unit, file, input.quantity);

  // The pricing engine checks the language pair and turnaround (422 when not available).
  const price = await priceRequest({
    serviceCode: service.code,
    sourceLanguage: input.sourceLanguage,
    targetLanguage: input.targetLanguage,
    quantity,
    turnaround: input.turnaround,
    difficulty: checked.difficulty,
    options: checked.options,
    currency: input.currency,
  });

  const languages = await serviceRequestsRepository.languageIds(
    [input.sourceLanguage, input.targetLanguage].filter((c): c is string => !!c),
  );
  const languageId = (c: string | null) =>
    c ? (languages.find((l) => l.code === c)?.id ?? null) : null;
  const turnarounds = await serviceRequestsRepository.turnaroundRows(
    price.breakdown.turnaround.code,
    service.id,
  );
  const turnaround = turnarounds.find((t) => t.service_id === service.id) ?? turnarounds[0] ?? null;

  return {
    service,
    options: checked.options,
    difficulty: checked.difficulty,
    quantity,
    price,
    // Line totals exclude tax (it is added on the invoice), so tax warnings do not apply here.
    warnings: [
      ...checked.warnings,
      ...price.breakdown.warnings.filter((w) => w.code !== 'NO_TAX_RATE'),
    ],
    sourceLanguageId: languageId(input.sourceLanguage)!,
    targetLanguageId: languageId(input.targetLanguage),
    turnaroundId: turnaround?.id ?? null,
    turnaroundHours: price.breakdown.turnaround.hours,
  };
}

/** A request (with its project) the user can see; 404 otherwise. */
async function loadVisibleRequest(user: AuthUser, scope: Scope, requestId: string) {
  const row = await serviceRequestsRepository.findVisible(
    requestId,
    projectVisibility(user, scope),
  );
  if (!row) throw new NotFoundError('Service request not found');
  return row;
}

export const serviceRequestsService = {
  /** The wizard fields for a service, its language pairs, turnarounds and unit. */
  async optionsSchema(code: string, language: Language) {
    const service = await publicRepository.findService(code);
    if (!service) throw new NotFoundError('Service not found');
    const turnarounds = await publicRepository.listTurnarounds(service.id);
    const hasSchema = parseOptionsSchema(service.options_schema) !== null;
    return {
      service: { code: service.code, name: service.name, unit: service.unit },
      unit: service.unit,
      options_schema: localizeOptionsSchema(service.options_schema, language),
      language_pairs: service.service_languages.map((pair) => ({
        source_language: pair.languages_service_languages_source_language_idTolanguages.code,
        target_language:
          pair.languages_service_languages_target_language_idTolanguages?.code ?? null,
      })),
      turnaround_options: mergeTurnarounds(turnarounds).map(toTurnaround),
      file_required: FILE_MINUTE_UNITS.has(service.unit),
      warnings: hasSchema
        ? []
        : [
            {
              code: 'OPTIONS_NOT_VALIDATED',
              message: 'This service has no options schema yet; any options are accepted',
            },
          ],
    };
  },

  /** Price for the chosen options without saving anything. */
  async estimate(user: AuthUser, scope: Scope, body: EstimateRequestBody) {
    const service = await loadActiveService(body.service);
    let file: FileRow | null = null;
    if (body.file_id) {
      const found = await serviceRequestsRepository.findProjectFile(body.file_id);
      const visible =
        found?.project_id && !found.deleted_at
          ? await projectsRepository.findVisible(found.project_id, projectVisibility(user, scope))
          : null;
      if (!found || !visible) throw new NotFoundError('File not found');
      file = found;
    }
    const checked = checkOptions(service, body.options, body.difficulty, 'normal');
    const { quantity, source } = chooseQuantity(service.unit, file, body.quantity);
    const breakdown = await pricingService.estimate({
      service: service.code,
      sourceLanguage: body.source_language,
      targetLanguage: body.target_language ?? null,
      quantity,
      turnaround: body.turnaround,
      options: priceOptions(checked.difficulty, checked.options),
      promoCode: body.promo_code,
      currency: body.currency,
    });
    const response = toEstimateResponse(breakdown);
    return {
      ...response,
      quantity_source: source,
      warnings: [...checked.warnings, ...response.warnings],
    };
  },

  async listForProject(
    user: AuthUser,
    scope: Scope,
    projectId: string,
    query: ListRequestsQuery,
    language: Language,
    url: string,
  ) {
    const project = await loadVisibleProject(user, scope, projectId);
    const { rows, count } = await serviceRequestsRepository.listPage(
      project.id,
      pageArgs(query).skip,
      pageArgs(query).take,
    );
    const before = await projectsRepository.statusBeforeHold(
      rows.filter((r) => r.status === 'on_hold').map((r) => r.id),
    );
    return buildPage(
      rows.map((r) => toRequestResponse(r, project.status, language, before.get(r.id))),
      count,
      query,
      url,
    );
  },

  /** Adds a service to a file of a draft project, priced by the pricing engine. */
  async create(
    user: AuthUser,
    scope: Scope,
    projectId: string,
    body: CreateRequestBody,
    language: Language,
  ) {
    const project = await loadVisibleProject(user, scope, projectId);
    assertProjectOwner(user, project);
    assertDraft(project);

    const prepared = await prepareRequest({
      projectId: project.id,
      currency: project.currency as Currency,
      serviceCode: body.service,
      sourceLanguage: body.source_language,
      targetLanguage: body.target_language ?? null,
      fileId: body.file_id ?? null,
      options: body.options,
      turnaround: body.turnaround ?? null,
      quantity: body.quantity,
      difficulty: body.difficulty,
      fallbackDifficulty: 'normal',
    });

    const createdAt = new Date();
    const due = requestDue({
      createdAt,
      turnaroundHours: prepared.turnaroundHours,
      deadline: project.deadline_at,
    });
    const row = await serviceRequestsRepository.transaction(async (tx) => {
      const created = await serviceRequestsRepository.create(
        {
          project_id: project.id,
          service_id: prepared.service.id,
          file_id: body.file_id ?? null,
          source_language_id: prepared.sourceLanguageId,
          target_language_id: prepared.targetLanguageId,
          options: prepared.options,
          turnaround_id: prepared.turnaroundId,
          status: 'submitted',
          difficulty: prepared.difficulty,
          quantity: prepared.quantity,
          unit: prepared.service.unit,
          unit_price: prepared.price.unitPrice,
          line_total: prepared.price.lineTotal,
          currency: project.currency,
          client_notes: body.client_notes ?? null,
          estimated_by_system: true,
          due_at: due.dueAt,
          deadline_shorter_than_turnaround: due.deadlineShorterThanTurnaround,
          created_at: createdAt,
          updated_at: createdAt,
        },
        tx,
      );
      await serviceRequestsRepository.refreshProjectTotal(project.id, tx);
      return created;
    });
    return { ...toRequestResponse(row, project.status, language), warnings: prepared.warnings };
  },

  async get(user: AuthUser, scope: Scope, requestId: string, language: Language) {
    const row = await loadVisibleRequest(user, scope, requestId);
    const before =
      row.status === 'on_hold'
        ? (await projectsRepository.statusBeforeHold([row.id])).get(row.id)
        : undefined;
    return toRequestResponse(row, row.projects.status, language, before);
  },

  /** Changes options, turnaround, quantity, difficulty or notes; re-prices. Draft only. */
  async update(
    user: AuthUser,
    scope: Scope,
    requestId: string,
    body: PatchRequestBody,
    language: Language,
  ) {
    const row = await loadVisibleRequest(user, scope, requestId);
    assertProjectOwner(user, row.projects);
    assertDraft(row.projects);

    const prepared = await prepareRequest({
      projectId: row.project_id,
      currency: row.projects.currency as Currency,
      serviceCode: row.services.code,
      sourceLanguage: row.languages_service_requests_source_language_idTolanguages?.code ?? '',
      targetLanguage: row.languages_service_requests_target_language_idTolanguages?.code ?? null,
      fileId: row.file_id,
      // A new difficulty replaces the stored options.difficulty instead of clashing with it.
      options: body.options ?? (body.difficulty ? withoutDifficulty(row.options) : row.options),
      turnaround: body.turnaround ?? row.turnaround_options?.code ?? null,
      quantity: body.quantity ?? row.quantity.toString(),
      difficulty: body.difficulty,
      fallbackDifficulty: row.difficulty,
    });

    // A new turnaround moves the due date (same rule as on create).
    const due = requestDue({
      createdAt: row.created_at,
      turnaroundHours: prepared.turnaroundHours,
      deadline: row.projects.deadline_at,
    });
    const data: Prisma.service_requestsUncheckedUpdateInput = {
      options: prepared.options,
      turnaround_id: prepared.turnaroundId,
      due_at: due.dueAt,
      deadline_shorter_than_turnaround: due.deadlineShorterThanTurnaround,
      difficulty: prepared.difficulty,
      quantity: prepared.quantity,
      unit_price: prepared.price.unitPrice,
      line_total: prepared.price.lineTotal,
      currency: row.projects.currency,
      estimated_by_system: true,
      updated_at: new Date(),
      ...(body.client_notes !== undefined && { client_notes: body.client_notes }),
    };
    const updated = await serviceRequestsRepository.transaction(async (tx) => {
      const saved = await serviceRequestsRepository.update(row.id, data, tx);
      await serviceRequestsRepository.refreshProjectTotal(row.project_id, tx);
      return saved;
    });
    return {
      ...toRequestResponse(updated, row.projects.status, language),
      warnings: prepared.warnings,
    };
  },

  /** Removes a request from a draft project. */
  async remove(user: AuthUser, scope: Scope, requestId: string): Promise<void> {
    const row = await loadVisibleRequest(user, scope, requestId);
    assertProjectOwner(user, row.projects);
    assertDraft(row.projects);
    await serviceRequestsRepository.transaction(async (tx) => {
      await serviceRequestsRepository.delete(row.id, tx);
      await serviceRequestsRepository.refreshProjectTotal(row.project_id, tx);
    });
  },
};
