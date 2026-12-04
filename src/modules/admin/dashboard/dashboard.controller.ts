import type { Request, RequestHandler } from 'express';
import { requireUser } from '../../../common/request.js';
import type { Scope } from '../../../config/permissions.js';
import { dashboardService } from './dashboard.service.js';

const scope = (req: Request) => req.permissionScope as Scope;

export const dashboardController = {
  summary: (async (req, res) => {
    res.json(await dashboardService.summary(requireUser(req), scope(req)));
  }) satisfies RequestHandler,

  alerts: (async (req, res) => {
    res.json(await dashboardService.alerts(requireUser(req), scope(req)));
  }) satisfies RequestHandler,

  workload: (async (req, res) => {
    res.json(await dashboardService.workload(requireUser(req), scope(req)));
  }) satisfies RequestHandler,
};
