import { z } from 'zod';
import { termsVersionField } from '../auth/auth.schema.js';

export const quoteIdParams = z.object({ quoteId: z.uuid('Not a valid quote id') });

export const acceptQuoteBody = z
  .object({
    accept_terms: z.literal(true, 'You must accept the terms to accept the quote'),
    terms_version: termsVersionField,
  })
  .strict();
export type AcceptQuoteBody = z.infer<typeof acceptQuoteBody>;

export const declineQuoteBody = z
  .object({ reason: z.string().trim().min(3, 'Tell us why you are declining').max(1000) })
  .strict();
export type DeclineQuoteBody = z.infer<typeof declineQuoteBody>;

export const requestQuoteChangesBody = z
  .object({
    message: z
      .string()
      .trim()
      .min(10, 'Tell us what should change (at least 10 characters)')
      .max(5000),
  })
  .strict();
export type RequestQuoteChangesBody = z.infer<typeof requestQuoteChangesBody>;

export const quoteRequestBody = z
  .object({
    message: z.string().trim().min(10, 'Tell us what you need (at least 10 characters)').max(5000),
  })
  .strict();
export type QuoteRequestBody = z.infer<typeof quoteRequestBody>;
