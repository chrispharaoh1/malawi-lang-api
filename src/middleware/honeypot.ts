import { randomUUID } from 'node:crypto';
import type { RequestHandler } from 'express';
import { logger } from '../lib/logger.js';

/**
 * Honeypot for public forms: a hidden field (default "website") that people leave empty and
 * bots fill in. When it is filled, the request gets the same 201 a real submission gets, but
 * nothing is saved and nobody is notified. Put it after validate.
 */
export function honeypot(options: { field?: string; enquiryType: string }): RequestHandler {
  const field = options.field ?? 'website';
  return (req, res, next) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const value = body[field];
    delete body[field];
    if (typeof value === 'string' && value.trim() !== '') {
      logger.info({ event: 'form.honeypot', path: req.path }, 'Honeypot filled; nothing saved');
      res.status(201).json({
        id: randomUUID(),
        enquiry_type: options.enquiryType,
        status: 'received',
        created_at: new Date().toISOString(),
      });
      return;
    }
    next();
  };
}
