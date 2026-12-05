import { Router } from 'express';
import { noStore } from '../../middleware/cache-control.js';
import { webhookLimiter } from '../../middleware/rate-limit.js';
import { validate } from '../../middleware/validate.js';
import { webhooksController as c } from './webhooks.controller.js';
import { providerParams } from './webhooks.schema.js';

/**
 * API_Endpoints.md, Webhooks and Operations > Inbound webhooks. Public routes, no sign-in:
 * the provider's signature is the security (checked on the raw body in the service).
 * app.ts reads /api/v1/webhooks bodies as raw bytes (at most 64 KB) BEFORE the JSON parser.
 * The body is not validated here: it is read by the provider's adapter only after the
 * signature is checked (a schema per provider, in src/lib/payments).
 * TODO(phase-2): /webhooks/sms/{provider}, /webhooks/whatsapp, /webhooks/email/{provider}.
 */
export const webhooksRouter = Router();

webhooksRouter.post(
  '/payments/:provider',
  webhookLimiter,
  noStore,
  validate({ params: providerParams }),
  c.payment,
);
