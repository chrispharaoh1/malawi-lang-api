import type { RequestHandler } from 'express';
import type { ZodType } from 'zod';

interface Schemas {
  body?: ZodType;
  params?: ZodType;
  query?: ZodType;
}

/**
 * Validates and replaces req.body, req.params and req.query with the parsed values.
 * A ZodError goes to the error handler, which returns 400 VALIDATION_ERROR.
 * Body schemas should be .strict() so undocumented fields are rejected.
 */
/** The schemas a validate() middleware checks (read by the route coverage test). */
export const VALIDATES = Symbol.for('validate.schemas');

export function validate(schemas: Schemas): RequestHandler {
  const handler: RequestHandler = (req, _res, next) => {
    if (schemas.params) req.params = schemas.params.parse(req.params) as typeof req.params;
    if (schemas.query) {
      // Express 5 exposes req.query as a getter; redefine it with the parsed value.
      Object.defineProperty(req, 'query', {
        value: schemas.query.parse(req.query),
        writable: true,
        configurable: true,
        enumerable: true,
      });
    }
    // A request without a JSON body has req.body undefined; validate it as {}.
    if (schemas.body) req.body = schemas.body.parse(req.body ?? {});
    next();
  };
  Object.defineProperty(handler, VALIDATES, { value: schemas });
  return handler;
}
