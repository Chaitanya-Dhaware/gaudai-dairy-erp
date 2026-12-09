import crypto from 'node:crypto';

/**
 * Structured API error for /api/v1/* endpoints.
 */
export class ApiError extends Error {
  constructor(status, code, message, details = undefined) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function generateRequestId() {
  return `req_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
}

/**
 * Send a standardized v1 success envelope.
 */
export function sendSuccess(res, data, status = 200, meta = {}) {
  const requestId = meta.requestId || generateRequestId();
  const payload = {
    success: true,
    data,
    meta: {
      requestId,
      ...meta
    }
  };
  return res.status(status).json(payload);
}

/**
 * Send a standardized v1 error envelope.
 */
export function sendError(res, err, requestId = generateRequestId()) {
  if (err instanceof ApiError) {
    const errorObj = {
      code: err.code,
      message: err.message
    };
    if (err.details !== undefined) {
      errorObj.details = err.details;
    }
    return res.status(err.status).json({
      success: false,
      error: errorObj,
      meta: { requestId }
    });
  }

  console.error(`[${requestId}] Unhandled API error:`, err?.message || err);
  return res.status(500).json({
    success: false,
    error: {
      code: 'INTERNAL_SERVER_ERROR',
      message: 'An unexpected internal server error occurred.'
    },
    meta: { requestId }
  });
}
