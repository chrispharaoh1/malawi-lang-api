import type { RequestHandler } from 'express';
import { healthService } from './health.service.js';

const noStore = 'no-store';

export const healthController = {
  liveness: ((_req, res) => {
    res.set('Cache-Control', noStore).json(healthService.liveness());
  }) satisfies RequestHandler,

  readiness: (async (_req, res) => {
    const result = await healthService.readiness();
    res
      .status(result.status === 'ready' ? 200 : 503)
      .set('Cache-Control', noStore)
      .json(result);
  }) satisfies RequestHandler,

  version: ((_req, res) => {
    res.json(healthService.version());
  }) satisfies RequestHandler,
};
