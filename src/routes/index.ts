import { Router } from 'express';
import { healthRouter } from '../modules/health/health.routes.js';

/** Every module is mounted here; app.ts mounts this router under /api/v1. */
export const apiRouter = Router();

apiRouter.use(healthRouter);
