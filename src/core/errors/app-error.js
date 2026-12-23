/**
 * Base class for expected (operational) errors.
 * Throw these from services/controllers; the global error handler turns them into HTTP responses.
 */
export class AppError extends Error {
  /**
   * @param {string} message   Human-readable message sent to the client
   * @param {number} statusCode HTTP status code
   * @param {string} code      Machine-readable error code, e.g. NOT_FOUND
   * @param {unknown} [details] Extra data, e.g. validation issues
   */
  constructor(message, statusCode = 500, code = 'INTERNAL_ERROR', details = undefined) {
    super(message);
    this.name = new.target.name;
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export class BadRequestError extends AppError {
  constructor(message = 'Bad request', details = undefined) {
    super(message, 400, 'BAD_REQUEST', details);
  }
}

export class ValidationError extends AppError {
  constructor(message = 'Validation failed', details = undefined) {
    super(message, 400, 'VALIDATION_ERROR', details);
  }
}

export class UnauthorizedError extends AppError {
  constructor(message = 'Authentication required') {
    super(message, 401, 'UNAUTHORIZED');
  }
}

/**
 * The account was deactivated (e.g. an admin processed its deletion request). 401 so the apps
 * sign out; the code lets them show "this account has been deactivated" instead of a retry.
 */
export class AccountDeactivatedError extends AppError {
  constructor(message = 'This account has been deactivated. Contact support for help.') {
    super(message, 401, 'ACCOUNT_DEACTIVATED');
  }
}

export class ForbiddenError extends AppError {
  constructor(message = 'You do not have permission to perform this action') {
    super(message, 403, 'FORBIDDEN');
  }
}

export class NotFoundError extends AppError {
  constructor(message = 'Resource not found') {
    super(message, 404, 'NOT_FOUND');
  }
}

/** The resource existed but is no longer available (e.g. an expired split-payment group). */
export class GoneError extends AppError {
  constructor(message = 'This is no longer available') {
    super(message, 410, 'GONE');
  }
}

export class TooManyRequestsError extends AppError {
  /** @param {number} retryAfterSeconds sent as `retryAfterSeconds` and the Retry-After header */
  constructor(message = 'Too many requests. Please try again shortly.', retryAfterSeconds = 60) {
    super(message, 429, 'RATE_LIMITED', { retryAfterSeconds });
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/** An upstream service (e.g. WhatsApp delivery) failed. The message is shown to the client. */
export class BadGatewayError extends AppError {
  constructor(message = 'An upstream service failed. Please try again.') {
    super(message, 502, 'BAD_GATEWAY');
  }
}

export class ConflictError extends AppError {
  constructor(message = 'Resource already exists', details = undefined) {
    super(message, 409, 'CONFLICT', details);
  }
}
