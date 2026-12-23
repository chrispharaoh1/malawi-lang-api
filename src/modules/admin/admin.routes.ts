import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate.js';
import { requireStaff } from '../../middleware/require-staff.js';
import { adminClientsRouter } from './clients/clients.routes.js';
import { adminDashboardRouter } from './dashboard/dashboard.routes.js';
import { adminLinguistsRouter } from './linguists/linguists.routes.js';
import { adminProjectsRouter } from './projects/projects.routes.js';
import { projectOfficersRouter } from './project-officers/project-officers.routes.js';
import { adminQuotesRouter } from './quotes/quotes.routes.js';
import { adminDeliverablesRouter } from './deliverables/deliverables.routes.js';
import { adminRevisionsRouter } from './revisions/revisions.routes.js';
import { adminFilesRouter } from './files/files.routes.js';
import { adminFinanceRouter } from './finance/finance.routes.js';
import { adminPricingRouter } from './pricing/pricing.routes.js';
import { adminAuditRouter } from './audit/audit.routes.js';
import { adminCmsRouter } from './cms/cms.routes.js';
import { adminVoiceArtistsRouter } from './voice-artists/voice-artists.routes.js';
import { adminSettingsRouter } from './settings/settings.routes.js';
import { adminSupportRouter } from './support/support.routes.js';
import { adminReportsRouter } from './reports/reports.routes.js';
import { adminRequestsRouter } from './requests/requests.routes.js';
import { rolesRouter } from './roles/roles.routes.js';
import { tagsNotesRouter } from './tags-notes/tags-notes.routes.js';
import { adminTasksRouter } from './tasks/tasks.routes.js';
import { adminTemplatesRouter } from './templates/templates.routes.js';
import { usersRouter } from './users/users.routes.js';

/**
 * /api/v1/admin: staff portal. Every route needs a signed-in staff account and a permission
 * (requireStaff: clients and linguists hold no permissions here).
 * TODO: quality review and the remaining admin groups come in later steps.
 */
export const adminRouter = Router();

adminRouter.use(authenticate);
adminRouter.use(requireStaff);
adminRouter.use(adminDashboardRouter);
adminRouter.use(adminRequestsRouter);
adminRouter.use(adminDeliverablesRouter);
adminRouter.use(adminRevisionsRouter);
adminRouter.use(adminFilesRouter);
adminRouter.use(adminFinanceRouter);
adminRouter.use(adminReportsRouter);
adminRouter.use(adminPricingRouter);
adminRouter.use(adminSupportRouter);
adminRouter.use(adminAuditRouter);
adminRouter.use(adminSettingsRouter);
adminRouter.use(adminTemplatesRouter);
adminRouter.use(adminCmsRouter);
adminRouter.use(adminVoiceArtistsRouter);
adminRouter.use(adminProjectsRouter);
adminRouter.use(projectOfficersRouter);
adminRouter.use(adminQuotesRouter);
adminRouter.use(adminTasksRouter);
adminRouter.use(adminClientsRouter);
adminRouter.use(rolesRouter);
adminRouter.use(usersRouter);
adminRouter.use(adminLinguistsRouter);
// Last: /:entityType/:entityId/tags and /notes would otherwise match other paths.
adminRouter.use(tagsNotesRouter);
