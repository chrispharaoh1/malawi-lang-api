export type ErrorDetails = Record<string, unknown> | null;

/**
 * Base class for every error the API returns on purpose. The error handler turns it into
 * { error: { code, message, details, request_id } } with `statusCode` as the HTTP status.
 */
export class AppError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly details: ErrorDetails;

  constructor(
    statusCode: number,
    code: string,
    message: string,
    details: ErrorDetails = null,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = new.target.name;
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export class ValidationError extends AppError {
  constructor(message = 'The request is not valid', details: ErrorDetails = null) {
    super(400, 'VALIDATION_ERROR', message, details);
  }
}

export class UnauthorizedError extends AppError {
  constructor(message = 'Authentication is required', details: ErrorDetails = null) {
    super(401, 'UNAUTHORIZED', message, details);
  }
}

export class ForbiddenError extends AppError {
  constructor(message = 'You do not have permission to do this', details: ErrorDetails = null) {
    super(403, 'FORBIDDEN', message, details);
  }
}

export class NotFoundError extends AppError {
  constructor(message = 'The resource was not found', details: ErrorDetails = null) {
    super(404, 'NOT_FOUND', message, details);
  }
}

export class ConflictError extends AppError {
  constructor(
    message = 'The request conflicts with the current state',
    details: ErrorDetails = null,
  ) {
    super(409, 'CONFLICT', message, details);
  }
}

export class NotImplementedError extends AppError {
  constructor(message = 'This feature is not available yet', details: ErrorDetails = null) {
    super(501, 'NOT_IMPLEMENTED', message, details);
  }
}

export class RateLimitError extends AppError {
  constructor(message = 'Too many requests, please try again later', details: ErrorDetails = null) {
    super(429, 'RATE_LIMITED', message, details);
  }
}

/**
 * 503 MAINTENANCE_MODE: the API is closed for maintenance. The error handler adds
 * "Retry-After: <retryAfterSeconds>" and "Cache-Control: no-store".
 */
export class MaintenanceModeError extends AppError {
  readonly retryAfterSeconds: number;

  constructor(retryAfterSeconds: number, details: ErrorDetails = null) {
    super(503, 'MAINTENANCE_MODE', 'The service is closed for maintenance. Please try again later.', details);
    this.retryAfterSeconds = retryAfterSeconds;
  }
}
