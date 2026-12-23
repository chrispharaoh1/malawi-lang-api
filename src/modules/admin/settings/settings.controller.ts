import type { Request, RequestHandler } from 'express';
import { requireUser } from '../../../common/request.js';
import { auditContext } from '../../../middleware/audit.js';
import { adminIntegrationsService } from './integrations.service.js';
import { maintenanceModeService } from '../../../services/maintenance-mode.service.js';
import type {
  MaintenanceModeBody,
  Provider,
  PutIntegrationBody,
  PutSettingBody,
} from './settings.schema.js';
import { adminSettingsService } from './settings.service.js';

const provider = (req: Request) => (req.params as { provider: Provider }).provider;

export const adminSettingsController = {
  list: (async (_req, res) => {
    res.json(await adminSettingsService.list());
  }) satisfies RequestHandler,
  put: (async (req, res) => {
    res.json(
      await adminSettingsService.put(
        requireUser(req),
        (req.params as { key: string }).key,
        req.body as PutSettingBody,
        auditContext(req),
      ),
    );
  }) satisfies RequestHandler,

  maintenanceMode: (async (req, res) => {
    res.json(
      await maintenanceModeService.update(
        requireUser(req).id,
        req.body as MaintenanceModeBody,
        auditContext(req),
      ),
    );
  }) satisfies RequestHandler,

  listIntegrations: (async (_req, res) => {
    res.json(await adminIntegrationsService.list());
  }) satisfies RequestHandler,
  putIntegration: (async (req, res) => {
    res.json(
      await adminIntegrationsService.put(
        requireUser(req),
        provider(req),
        req.body as PutIntegrationBody,
        auditContext(req),
      ),
    );
  }) satisfies RequestHandler,
  testIntegration: (async (req, res) => {
    res.json(
      await adminIntegrationsService.test(requireUser(req), provider(req), auditContext(req)),
    );
  }) satisfies RequestHandler,
};
