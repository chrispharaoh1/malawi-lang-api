import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate.js';
import { noStore } from '../../middleware/cache-control.js';
import { quoteRequestLimiter } from '../../middleware/rate-limit.js';
import { requireClient } from '../../middleware/require-client.js';
import { validate } from '../../middleware/validate.js';
import { projectIdParams } from '../projects/projects.schema.js';
import { quotesController as c } from './quotes.controller.js';
import {
  acceptQuoteBody,
  declineQuoteBody,
  quoteIdParams,
  quoteRequestBody,
} from './quotes.schema.js';

/**
 * API_Endpoints.md, Client Portal > Quotes (Phase 1). Clients only (requireClient, no
 * permission code): their own projects' quotes and their organisation's. Draft quotes are
 * never shown. Mounted at the API root because the paths start with /projects and /quotes.
 */
export const quotesRouter = Router();

const client = [authenticate, requireClient, noStore];
const byQuote = validate({ params: quoteIdParams });

quotesRouter.get(
  '/projects/:projectId/quotes',
  ...client,
  validate({ params: projectIdParams }),
  c.listForProject,
);
quotesRouter.post(
  '/projects/:projectId/quote-requests',
  ...client,
  quoteRequestLimiter,
  validate({ params: projectIdParams, body: quoteRequestBody }),
  c.requestQuote,
);
quotesRouter.get('/quotes/:quoteId', ...client, byQuote, c.get);
quotesRouter.post(
  '/quotes/:quoteId/accept',
  ...client,
  validate({ params: quoteIdParams, body: acceptQuoteBody }),
  c.accept,
);
quotesRouter.post(
  '/quotes/:quoteId/decline',
  ...client,
  validate({ params: quoteIdParams, body: declineQuoteBody }),
  c.decline,
);
quotesRouter.get('/quotes/:quoteId/pdf', ...client, byQuote, c.pdf);
