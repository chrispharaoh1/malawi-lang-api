import { z } from 'zod';
import { pageQuerySchema } from '../../common/pagination.js';
import { CURRENCIES } from '../../common/money.js';
import { emailField, phoneField } from '../auth/auth.schema.js';

const emptyToUndefined = (value: unknown) =>
  typeof value === 'string' && value.trim() === '' ? undefined : value;
const optionalQuery = <T extends z.ZodType>(schema: T) =>
  z.preprocess(emptyToUndefined, schema.optional());

/** Codes such as service and language codes: lowercase letters, digits, underscores. */
const codeField = (max: number) =>
  z
    .string()
    .trim()
    .toLowerCase()
    .max(max)
    .regex(/^[a-z0-9_]+$/, 'Use a code such as "transcription"');

/** Most files one form may attach. */
export const MAX_FORM_ATTACHMENTS = 5;

const languageCode = codeField(8);
const serviceCode = codeField(30);
const text = (max: number) => z.string().trim().max(max);

/* ---- Params and queries ---- */

export const codeParams = z.object({ code: serviceCode });
export const slugParams = z.object({
  slug: z
    .string()
    .max(120)
    .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/i, 'Not a valid slug'),
});
export const idParams = z.object({ id: z.uuid('Not a valid id') });

/** legal_documents.doc_type; "cookie" is accepted for "cookies". */
export const LEGAL_TYPES = [
  'terms',
  'privacy',
  'refund',
  'nda',
  'cookies',
  'voice_licence',
] as const;
export const legalParams = z.object({
  type: z.preprocess(
    (v) => (v === 'cookie' ? 'cookies' : v),
    z.enum(LEGAL_TYPES, { message: `Use one of: ${LEGAL_TYPES.join(', ')}` }),
  ),
});

export const listQuery = pageQuerySchema;
export type ListQuery = z.infer<typeof listQuery>;

export const turnaroundQuery = pageQuerySchema.extend({ service: optionalQuery(serviceCode) });
export type TurnaroundQuery = z.infer<typeof turnaroundQuery>;

export const pricingQuery = z.object({
  currency: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() ? v.trim().toUpperCase() : undefined),
    z.enum(CURRENCIES).default('MWK'),
  ),
});
export type PricingQuery = z.infer<typeof pricingQuery>;

export const paymentMethodsQuery = z
  .object({
    /** Only methods that take this currency (PayPal: USD). */
    currency: z.preprocess(
      (v) => (typeof v === 'string' && v.trim() ? v.trim().toUpperCase() : undefined),
      z.enum(CURRENCIES).optional(),
    ),
  })
  .strict();
export type PaymentMethodsQuery = z.infer<typeof paymentMethodsQuery>;

export const statusLabelsQuery = z
  .object({
    entity_type: z.preprocess(
      emptyToUndefined,
      z.enum(['project', 'service_request']).optional(),
    ),
  })
  .strict();
export type StatusLabelsQuery = z.infer<typeof statusLabelsQuery>;

export const portfolioQuery = pageQuerySchema.extend({
  service: optionalQuery(serviceCode),
  sector: optionalQuery(text(40)),
  language: optionalQuery(languageCode),
});
export type PortfolioQuery = z.infer<typeof portfolioQuery>;

export const voicesQuery = pageQuerySchema.extend({
  language: optionalQuery(languageCode),
  gender: optionalQuery(text(10)),
  age: optionalQuery(text(12)),
  tone: optionalQuery(text(40)),
  use: optionalQuery(text(40)),
});
export type VoicesQuery = z.infer<typeof voicesQuery>;

export const faqsQuery = pageQuerySchema.extend({ category: optionalQuery(text(30)) });
export type FaqsQuery = z.infer<typeof faqsQuery>;

/* ---- POST /public/estimates ---- */

const quantityField = z
  .union([z.number(), z.string().trim()])
  .transform((v) => String(v))
  .pipe(
    z
      .string()
      .regex(/^\d{1,7}(\.\d{1,2})?$/, 'Quantity must be a number with at most 2 decimals')
      .refine((v) => Number(v) > 0, 'Quantity must be more than 0'),
  );

export const estimateOptions = z
  .object({
    // "normal" matches service_requests.difficulty; the older "standard" means the same.
    difficulty: z
      .enum(['normal', 'standard', 'difficult'])
      .transform((v) => (v === 'standard' ? 'normal' : v))
      .optional(),
    speakers: z.number().int().min(1).max(50).optional(),
    timestamps: text(10).optional(),
    usage: text(30).optional(),
  })
  .strict();

export const estimateBody = z
  .object({
    service: serviceCode,
    source_language: languageCode,
    target_language: languageCode.nullish(),
    quantity: quantityField,
    turnaround: codeField(20).optional(),
    options: estimateOptions.default({}),
    promo_code: text(30).min(1).optional(),
    currency: z.enum(CURRENCIES).default('MWK'),
  })
  .strict();
export type EstimateBody = z.infer<typeof estimateBody>;

/* ---- Forms (enquiries table) ---- */

const utmField = z
  .object({
    utm_source: text(100).optional(),
    utm_medium: text(100).optional(),
    utm_campaign: text(100).optional(),
    utm_term: text(100).optional(),
    utm_content: text(100).optional(),
  })
  .strict();

/** Fields every form shares; matches the enquiries columns and CHECK constraints. */
const contactFields = {
  name: z.string().trim().min(1, 'Name is required').max(150),
  email: emailField.optional(),
  phone: phoneField.optional(),
  consent_privacy: z.literal(true, 'You must accept the privacy policy'),
  source: text(40).min(1).optional(),
  utm: utmField.optional(),
  /** Honeypot: must stay empty. Real people never see this field. */
  website: z.string().max(500).optional(),
  /** CAPTCHA token; checked (when CAPTCHA_SECRET is set) and removed by verifyCaptcha. */
  captcha_token: z.string().max(4096).optional(),
};

const needsContact = <T extends { email?: string; phone?: string }>(body: T) =>
  Boolean(body.email || body.phone);
const contactRequired = { message: 'Give an email address or a phone number', path: ['email'] };

export const contactBody = z
  .object({
    ...contactFields,
    subject: text(200).optional(),
    message: z.string().trim().min(1, 'Message is required').max(5000),
    service_interest: serviceCode.optional(),
  })
  .strict()
  .refine(needsContact, contactRequired);
export type ContactBody = z.infer<typeof contactBody>;

export const quoteRequestBody = z
  .object({
    ...contactFields,
    service_interest: serviceCode,
    source_language: languageCode.optional(),
    target_language: languageCode.optional(),
    quantity: quantityField.optional(),
    turnaround: codeField(20).optional(),
    deadline: z.iso.date('Use YYYY-MM-DD').optional(),
    message: z.string().trim().max(5000).optional(),
    /** Files from POST /public/uploads (unclaimed, less than an hour old). */
    attachment_ids: z
      .array(z.uuid('Not a valid attachment id'))
      .max(MAX_FORM_ATTACHMENTS, `At most ${MAX_FORM_ATTACHMENTS} attachments`)
      .refine((ids) => new Set(ids).size === ids.length, 'Each attachment may appear only once')
      .optional(),
  })
  .strict()
  .refine(needsContact, contactRequired);
export type QuoteRequestBody = z.infer<typeof quoteRequestBody>;

export const voiceAuditionBody = z
  .object({
    ...contactFields,
    voice_artist_id: z.uuid('Not a valid voice artist id'),
    language: languageCode.optional(),
    use: text(40).optional(),
    deadline: z.iso.date('Use YYYY-MM-DD').optional(),
    message: z.string().trim().max(5000).optional(),
  })
  .strict()
  .refine(needsContact, contactRequired);
export type VoiceAuditionBody = z.infer<typeof voiceAuditionBody>;

export const castingRequestBody = z
  .object({
    ...contactFields,
    message: z.string().trim().min(1, 'Describe the project').max(5000),
    language: languageCode.optional(),
    gender: text(10).optional(),
    age: text(12).optional(),
    tone: text(40).optional(),
    use: text(40).optional(),
    voices_needed: z.number().int().min(1).max(50).optional(),
    deadline: z.iso.date('Use YYYY-MM-DD').optional(),
  })
  .strict()
  .refine(needsContact, contactRequired);
export type CastingRequestBody = z.infer<typeof castingRequestBody>;

/** Text fields allowed next to the file in POST /public/uploads. */
export const publicUploadFields = z
  .object({ captcha_token: z.string().max(4096).optional() })
  .strict();

export interface FormReceipt {
  id: string;
  enquiry_type: string;
  status: 'received';
  created_at: string;
}
