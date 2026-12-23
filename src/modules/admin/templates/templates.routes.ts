import { Router } from 'express';
import { noStore } from '../../../middleware/cache-control.js';
import { templateTestLimiter } from '../../../middleware/rate-limit.js';
import { requirePermission } from '../../../middleware/require-permission.js';
import { validate } from '../../../middleware/validate.js';
import { adminTemplatesController as c } from './templates.controller.js';
import {
  createTemplateBody,
  emptyBody,
  listTemplatesQuery,
  patchTemplateBody,
  previewTemplateBody,
  resetTemplateBody,
  templateIdParams,
  versionsQuery,
} from './templates.schema.js';

/**
 * API_Endpoints.md "Admin > Notifications and templates": notification templates (Phase 2,
 * built ahead in Prompt B10). Mounted under /admin, after authenticate and requireStaff.
 * TODO(phase-2): GET /admin/notification-deliveries and POST
 * /admin/notification-deliveries/{id}/retry.
 */
export const adminTemplatesRouter = Router();

const VIEW = requirePermission('settings:view');
const EDIT = requirePermission('settings:edit');
const BASE = '/notification-templates';

adminTemplatesRouter.use(BASE, noStore);

// Fixed paths before /:id.
adminTemplatesRouter.get(BASE, VIEW, validate({ query: listTemplatesQuery }), c.list);
adminTemplatesRouter.get(`${BASE}/events`, VIEW, c.events);
adminTemplatesRouter.post(
  `${BASE}/preview`,
  VIEW,
  validate({ body: previewTemplateBody }),
  c.preview,
);
adminTemplatesRouter.post(BASE, EDIT, validate({ body: createTemplateBody }), c.create);

adminTemplatesRouter.get(`${BASE}/:id`, VIEW, validate({ params: templateIdParams }), c.get);
adminTemplatesRouter.patch(
  `${BASE}/:id`,
  EDIT,
  validate({ params: templateIdParams, body: patchTemplateBody }),
  c.update,
);
adminTemplatesRouter.post(
  `${BASE}/:id/test`,
  EDIT,
  templateTestLimiter,
  validate({ params: templateIdParams, body: emptyBody }),
  c.test,
);
adminTemplatesRouter.post(
  `${BASE}/:id/reset`,
  EDIT,
  validate({ params: templateIdParams, body: resetTemplateBody }),
  c.reset,
);
adminTemplatesRouter.get(
  `${BASE}/:id/versions`,
  VIEW,
  validate({ params: templateIdParams, query: versionsQuery }),
  c.versions,
);
