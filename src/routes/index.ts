import { Router } from 'express';
import { adminRouter } from '../modules/admin/admin.routes.js';
import { authRouter } from '../modules/auth/auth.routes.js';
import { healthRouter } from '../modules/health/health.routes.js';
import { meRouter } from '../modules/me/me.routes.js';
import { publicRouter } from '../modules/public/public.routes.js';

/** Every module is mounted here; app.ts mounts this router under /api/v1. */
export const apiRouter = Router();

apiRouter.use(healthRouter);
apiRouter.use('/auth', authRouter);
apiRouter.use('/me', meRouter);
apiRouter.use('/admin', adminRouter);
apiRouter.use('/public', publicRouter);
