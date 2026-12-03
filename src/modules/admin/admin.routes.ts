import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate.js';
import { rolesRouter } from './roles/roles.routes.js';
import { usersRouter } from './users/users.routes.js';

/** /api/v1/admin: staff portal. Every route needs a signed-in user and a permission. */
export const adminRouter = Router();

adminRouter.use(authenticate);
adminRouter.use(rolesRouter);
adminRouter.use(usersRouter);
