import { Router } from 'express';
import { requirePermission } from '../../../middleware/require-permission.js';
import { validate } from '../../../middleware/validate.js';
import { projectIdParams } from '../projects/projects.schema.js';
import { adminQuotesController as c } from './quotes.controller.js';
import {
  createQuoteBody,
  emptyBody,
  listAdminQuotesQuery,
  patchQuoteBody,
  quoteIdParams,
} from './quotes.schema.js';

/**
 * API_Endpoints.md "Admin > Quotes" (Phase 1). Mounted under /admin, after authenticate and
 * requireStaff.
 */
export const adminQuotesRouter = Router();

adminQuotesRouter.get(
  '/quotes',
  requirePermission('quotes:view'),
  validate({ query: listAdminQuotesQuery }),
  c.list,
);
adminQuotesRouter.post(
  '/projects/:projectId/quotes',
  requirePermission('quotes:create'),
  validate({ params: projectIdParams, body: createQuoteBody }),
  c.create,
);
adminQuotesRouter.get(
  '/quotes/:quoteId',
  requirePermission('quotes:view'),
  validate({ params: quoteIdParams }),
  c.get,
);
adminQuotesRouter.patch(
  '/quotes/:quoteId',
  requirePermission('quotes:create'),
  validate({ params: quoteIdParams, body: patchQuoteBody }),
  c.update,
);
adminQuotesRouter.post(
  '/quotes/:quoteId/send',
  requirePermission('quotes:send'),
  validate({ params: quoteIdParams, body: emptyBody }),
  c.send,
);
adminQuotesRouter.post(
  '/quotes/:quoteId/revise',
  requirePermission('quotes:create'),
  validate({ params: quoteIdParams, body: emptyBody }),
  c.revise,
);
adminQuotesRouter.delete(
  '/quotes/:quoteId',
  requirePermission('quotes:create'),
  validate({ params: quoteIdParams }),
  c.remove,
);
