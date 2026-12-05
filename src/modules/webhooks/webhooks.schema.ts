import { z } from 'zod';

/** {provider}: a short lowercase name; unknown names answer 404 in the service. */
export const providerParams = z.object({ provider: z.string().regex(/^[a-z_]{2,40}$/) }).strict();
export type ProviderParams = z.infer<typeof providerParams>;

/** Raw webhook bodies are read by express.raw at most this size (app.ts). */
export const WEBHOOK_MAX_BYTES = 64 * 1024;
