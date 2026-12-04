import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate.js';
import { requireStaff } from '../../middleware/require-staff.js';
import { adminDashboardRouter } from './dashboard/dashboard.routes.js';
import { adminProjectsRouter } from './projects/projects.routes.js';
import { adminQuotesRouter } from './quotes/quotes.routes.js';
import { adminRequestsRouter } from './requests/requests.routes.js';
import { rolesRouter } from './roles/roles.routes.js';
import { tagsNotesRouter } from './tags-notes/tags-notes.routes.js';
import { usersRouter } from './users/users.routes.js';

/**
 * /api/v1/admin: staff portal. Every route needs a signed-in staff account and a permission
 * (requireStaff: clients and linguists hold no permissions here).
 * TODO: tasks and assignment, clients and organisations, staff users, linguists and voice
 * artists, and POST /admin/requests/{id}/generate-tasks come in the next step.
 */
export const adminRouter = Router();

adminRouter.use(authenticate);
adminRouter.use(requireStaff);
adminRouter.use(adminDashboardRouter);
adminRouter.use(adminRequestsRouter);
adminRouter.use(adminProjectsRouter);
adminRouter.use(adminQuotesRouter);
adminRouter.use(rolesRouter);
adminRouter.use(usersRouter);
// Last: /:entityType/:entityId/tags and /notes would otherwise match other paths.
adminRouter.use(tagsNotesRouter);
