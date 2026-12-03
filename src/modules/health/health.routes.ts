import { Router } from 'express';
import { healthController } from './health.controller.js';

// Public operations endpoints (API_Endpoints.md "Operations", Phase 1).
// Mounted both at the root and under /api/v1.
export const healthRouter = Router();

healthRouter.get('/health', healthController.liveness);
// TODO: API_Endpoints.md marks /health/ready "network restricted"; enforce at the proxy or here.
healthRouter.get('/health/ready', healthController.readiness);
healthRouter.get('/version', healthController.version);
