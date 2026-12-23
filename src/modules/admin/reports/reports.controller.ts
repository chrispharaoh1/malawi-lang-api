import { once } from 'node:events';
import type { Request, RequestHandler } from 'express';
import { CSV_CONTENT_TYPE, csvFileName } from '../../../common/csv.js';
import { requireUser } from '../../../common/request.js';
import type { Scope } from '../../../config/permissions.js';
import { logger } from '../../../lib/logger.js';
import { auditContext } from '../../../middleware/audit.js';
import { reportsService } from './reports.service.js';
import type { ReportQuery } from './reports.schema.js';

const scope = (req: Request) => req.permissionScope as Scope;

export const reportsController = {
  catalogue: ((req, res) => {
    res.set('Cache-Control', 'no-store').json(reportsService.catalogue(scope(req)));
  }) satisfies RequestHandler,

  report: (async (req, res) => {
    const user = requireUser(req);
    const key = req.params.key as string;
    const query = req.query as unknown as ReportQuery;
    if (query.format !== 'csv') {
      res
        .set('Cache-Control', 'no-store')
        .json(await reportsService.report(scope(req), key, query, req.originalUrl));
      return;
    }

    const csv = await reportsService.exportCsv(user, scope(req), key, query, auditContext(req));
    res.status(200);
    res.setHeader('Content-Type', CSV_CONTENT_TYPE);
    res.setHeader('Content-Disposition', `attachment; filename="${csvFileName(csv.fileName)}"`);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Report-Rows', String(csv.rows));
    try {
      for await (const chunk of csv.lines) {
        // Back-pressure: wait for the client to take what was sent before reading more rows.
        if (!res.write(chunk)) await once(res, 'drain');
      }
      res.end();
    } catch (err) {
      // Headers are gone: the download can only be cut off (the client sees it incomplete).
      logger.error(
        { event: 'report.export_failed', report: key, error: (err as Error).message.slice(0, 300) },
        'Report export failed',
      );
      res.destroy(err as Error);
    }
  }) satisfies RequestHandler,
};
