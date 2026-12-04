import { z } from 'zod';
import { CURRENCIES } from '../../common/money.js';
import { pageQuerySchema } from '../../common/pagination.js';

/* CHECK constraints of service_requests (docs/schema.sql). */
export const DIFFICULTIES = ['normal', 'difficult'] as const;

const code = (max: number) =>
  z
    .string()
    .trim()
    .toLowerCase()
    .min(1)
    .max(max)
    .regex(/^[a-z0-9_]+$/, 'Use a code such as "transcription"');

/** services.code varchar(30); languages.code varchar(8); turnaround_options.code varchar(20). */
const serviceCode = code(30);
const languageCode = code(8);
const turnaroundCode = code(20);

/** service_requests.quantity numeric(12,3); we accept up to 2 decimals like the estimate. */
const quantityField = z
  .union([z.number(), z.string().trim()])
  .transform((v) => String(v))
  .pipe(
    z
      .string()
      .regex(/^\d{1,7}(\.\d{1,2})?$/, 'Quantity must be a number with at most 2 decimals')
      .refine((v) => Number(v) > 0, 'Quantity must be more than 0'),
  );

/** Checked against the service's options_schema in the service layer. */
const optionsField = z.record(z.string(), z.unknown());

export const requestIdParams = z.object({ requestId: z.uuid('Not a valid service request id') });
export const serviceCodeParams = z.object({ code: serviceCode });

export const createRequestBody = z
  .object({
    file_id: z.uuid('Not a valid file id').nullish(),
    service: serviceCode,
    source_language: languageCode,
    target_language: languageCode.nullish(),
    options: optionsField.default({}),
    turnaround: turnaroundCode.optional(),
    quantity: quantityField.optional(),
    difficulty: z.enum(DIFFICULTIES).optional(),
    client_notes: z.string().trim().max(2000).nullish(),
  })
  .strict();
export type CreateRequestBody = z.infer<typeof createRequestBody>;

export const patchRequestBody = z
  .object({
    options: optionsField.optional(),
    turnaround: turnaroundCode.optional(),
    quantity: quantityField.optional(),
    difficulty: z.enum(DIFFICULTIES).optional(),
    client_notes: z.string().trim().max(2000).nullable().optional(),
  })
  .strict()
  .refine((b) => Object.keys(b).length > 0, 'Send at least one field to change');
export type PatchRequestBody = z.infer<typeof patchRequestBody>;

/** Like POST /public/estimates, plus an optional file whose duration gives the quantity. */
export const estimateRequestBody = z
  .object({
    service: serviceCode,
    source_language: languageCode,
    target_language: languageCode.nullish(),
    file_id: z.uuid('Not a valid file id').optional(),
    quantity: quantityField.optional(),
    turnaround: turnaroundCode.optional(),
    options: optionsField.default({}),
    difficulty: z.enum(DIFFICULTIES).optional(),
    promo_code: z.string().trim().min(1).max(30).optional(),
    currency: z.enum(CURRENCIES).default('MWK'),
  })
  .strict();
export type EstimateRequestBody = z.infer<typeof estimateRequestBody>;

export const listRequestsQuery = pageQuerySchema;
export type ListRequestsQuery = z.infer<typeof listRequestsQuery>;
