import type { ErrorRequestHandler, RequestHandler } from 'express';
import { ZodError } from 'zod';
import { isDevelopment } from '../config/env.js';
import {
  AppError,
  MaintenanceModeError,
  NotFoundError,
  ValidationError,
  type ErrorDetails,
} from '../common/errors.js';
import { logger } from '../lib/logger.js';

export interface ErrorBody {
  error: {
    code: string;
    message: string;
    details: ErrorDetails;
    request_id: string;
  };
}

/** Unknown routes: answered in the same error shape as everything else. */
export const notFoundHandler: RequestHandler = (req, _res, next) => {
  next(new NotFoundError(`Route ${req.method} ${req.path} not found`));
};

/** Errors thrown by express.json() (body-parser) carry a `type` and an HTTP `status`. */
interface BodyParserError extends Error {
  type: string;
  status: number;
}

const isBodyParserError = (err: unknown): err is BodyParserError =>
  err instanceof Error &&
  typeof (err as Partial<BodyParserError>).type === 'string' &&
  typeof (err as Partial<BodyParserError>).status === 'number';

/** Converts anything thrown into an AppError. Returns null for unexpected errors. */
function toAppError(err: unknown): AppError | null {
  if (err instanceof AppError) return err;

  if (err instanceof ZodError) {
    return new ValidationError('The request is not valid', {
      issues: err.issues.map((issue) => ({
        path: issue.path.join('.'),
        code: issue.code,
        message: issue.message,
      })),
    });
  }

  if (isBodyParserError(err)) {
    if (err.type === 'entity.parse.failed') {
      return new AppError(400, 'INVALID_JSON', 'The request body is not valid JSON');
    }
    if (err.type === 'entity.too.large') {
      return new AppError(413, 'PAYLOAD_TOO_LARGE', 'The request body is too large');
    }
    if (err.type === 'encoding.unsupported' || err.type === 'charset.unsupported') {
      return new AppError(415, 'UNSUPPORTED_MEDIA_TYPE', 'The request encoding is not supported');
    }
  }

  return null;
}

export const errorHandler: ErrorRequestHandler = (err: unknown, req, res, next) => {
  if (res.headersSent) {
    next(err);
    return;
  }

  const log = req.log ?? logger;
  const known = toAppError(err);

  let status: number;
  let body: ErrorBody['error'];

  if (known) {
    status = known.statusCode;
    body = {
      code: known.code,
      message: known.message,
      details: known.details,
      request_id: req.requestId,
    };
    if (known instanceof MaintenanceModeError) {
      // Expected while maintenance is on: not an error worth logging.
      res.set('Retry-After', String(known.retryAfterSeconds));
      res.set('Cache-Control', 'no-store');
    } else if (status >= 500) {
      log.error({ err }, known.message);
    }
  } else {
    status = 500;
    log.error({ err }, 'Unhandled error');
    const error = err instanceof Error ? err : new Error(String(err));
    body = {
      code: 'INTERNAL_ERROR',
      message: 'An unexpected error occurred',
      // Internal details and stack traces are only shown in development.
      details: isDevelopment
        ? { name: error.name, message: error.message, stack: error.stack }
        : null,
      request_id: req.requestId,
    };
  }

  res.status(status).json({ error: body } satisfies ErrorBody);
};
