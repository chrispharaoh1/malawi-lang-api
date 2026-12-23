import { Router } from 'express';
import { noStore } from '../../../middleware/cache-control.js';
import { requirePermission } from '../../../middleware/require-permission.js';
import { requireReauth } from '../../../middleware/require-reauth.js';
import { validate } from '../../../middleware/validate.js';
import { integrationNeedsReauth } from './integrations.service.js';
import { adminSettingsController as c } from './settings.controller.js';
import {
  emptyBody,
  maintenanceModeBody,
  providerParams,
  putIntegrationBody,
  putSettingBody,
  settingKeyParams,
} from './settings.schema.js';
import { settingNeedsReauth } from './settings.service.js';

/**
 * API_Endpoints.md "Admin > Audit, settings, compliance and utilities": settings and
 * integrations (Phase 1). Mounted under /admin, after authenticate and requireStaff.
 * POST /admin/maintenance-mode (built ahead of Phase 2, Prompt B10).
 * TODO(phase-2): legal documents, data requests.
 */
export const adminSettingsRouter = Router();

const VIEW = requirePermission('settings:view');
const EDIT = requirePermission('settings:edit');

adminSettingsRouter.use(['/settings', '/integrations', '/maintenance-mode'], noStore);

adminSettingsRouter.get('/settings', VIEW, c.list);
adminSettingsRouter.put(
  '/settings/:key',
  EDIT,
  validate({ params: settingKeyParams, body: putSettingBody }),
  requireReauth({ when: settingNeedsReauth }),
  c.put,
);

adminSettingsRouter.post(
  '/maintenance-mode',
  EDIT,
  validate({ body: maintenanceModeBody }),
  c.maintenanceMode,
);

adminSettingsRouter.get('/integrations', VIEW, c.listIntegrations);
adminSettingsRouter.put(
  '/integrations/:provider',
  EDIT,
  validate({ params: providerParams, body: putIntegrationBody }),
  requireReauth({ when: integrationNeedsReauth }),
  c.putIntegration,
);
adminSettingsRouter.post(
  '/integrations/:provider/test',
  EDIT,
  validate({ params: providerParams, body: emptyBody }),
  c.testIntegration,
);
