import type { RequestHandler } from 'express';
import { requireUser } from '../../common/request.js';
import { dashboardService } from './dashboard.service.js';

export const dashboardController = {
  client: (async (req, res) => {
    res.json(await dashboardService.client(requireUser(req), req.permissionScope!, req.language));
  }) satisfies RequestHandler,
};
