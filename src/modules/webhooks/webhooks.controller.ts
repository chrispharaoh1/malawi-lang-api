import type { RequestHandler } from 'express';
import { webhooksService } from './webhooks.service.js';

export const webhooksController = {
  /** The body is the raw Buffer from express.raw (app.ts): the signature covers those bytes. */
  payment: (async (req, res) => {
    const rawBody: Buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const result = await webhooksService.receivePayment({
      provider: (req.params as { provider: string }).provider,
      headers: req.headers,
      rawBody,
      ip: req.ip ?? null,
    });
    res.status(200).json(result);
  }) satisfies RequestHandler,
};
