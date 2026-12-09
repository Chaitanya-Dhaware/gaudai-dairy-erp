import { ApiError } from './errors.js';

const UUID_V4_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DATE_YYYY_MM_DD_REGEX = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Enforce HTTP method allowlist on a handler.
 * Returns true if allowed, or sends 405 and returns false.
 */
export function requireMethod(req, res, allowedMethods) {
  if (!allowedMethods.includes(req.method)) {
    res.setHeader('Allow', allowedMethods.join(', '));
    res.status(405).json({
      success: false,
      error: {
        code: 'METHOD_NOT_ALLOWED',
        message: `Method ${req.method} Not Allowed. Expected: ${allowedMethods.join(', ')}`
      }
    });
    return false;
  }
  return true;
}

/**
 * Extract and validate required Idempotency-Key (UUID v4) header.
 */
export function requireIdempotencyKey(req) {
  const raw = req.headers?.['idempotency-key'] || req.headers?.['Idempotency-Key'];
  if (!raw || typeof raw !== 'string') {
    throw new ApiError(
      400,
      'MISSING_IDEMPOTENCY_KEY',
      'Idempotency-Key header (UUID v4) is required for mutating requests.'
    );
  }
  const trimmed = raw.trim();
  if (!UUID_V4_REGEX.test(trimmed)) {
    throw new ApiError(
      400,
      'INVALID_IDEMPOTENCY_KEY',
      'Idempotency-Key must be a valid UUID v4.'
    );
  }
  return trimmed.toLowerCase();
}

/**
 * Round currency/quantity values consistently to 2 decimal places.
 */
export function round2(val) {
  return Math.round((Number(val) + Number.EPSILON) * 100) / 100;
}

/**
 * Parse and validate a finite numeric field.
 */
export function parsePositiveNumber(val, fieldName, { allowZero = false, max = 1e9 } = {}) {
  if (val === undefined || val === null || val === '') {
    throw new ApiError(400, 'VALIDATION_ERROR', `${fieldName} is required.`);
  }
  const num = typeof val === 'number' ? val : Number(val);
  if (!Number.isFinite(num)) {
    throw new ApiError(400, 'VALIDATION_ERROR', `${fieldName} must be a valid number.`);
  }
  if (allowZero ? num < 0 : num <= 0) {
    throw new ApiError(
      400,
      'VALIDATION_ERROR',
      `${fieldName} must be ${allowZero ? 'greater than or equal to 0' : 'greater than 0'}.`
    );
  }
  if (num > max) {
    throw new ApiError(400, 'VALIDATION_ERROR', `${fieldName} exceeds maximum allowed value.`);
  }
  return num;
}

/**
 * Parse and validate a required non-empty string.
 */
export function parseNonEmptyString(val, fieldName, { maxLength = 500 } = {}) {
  if (typeof val !== 'string' || !val.trim()) {
    throw new ApiError(400, 'VALIDATION_ERROR', `${fieldName} is required and must be a non-empty string.`);
  }
  const trimmed = val.trim();
  if (trimmed.length > maxLength) {
    throw new ApiError(400, 'VALIDATION_ERROR', `${fieldName} must be at most ${maxLength} characters.`);
  }
  return trimmed;
}

/**
 * Parse an optional YYYY-MM-DD date string, defaulting to today's UTC/local ISO date.
 */
export function parseDateString(val, fieldName = 'date') {
  if (val === undefined || val === null || val === '') {
    return new Date().toISOString().split('T')[0];
  }
  if (typeof val !== 'string' || !DATE_YYYY_MM_DD_REGEX.test(val.trim())) {
    throw new ApiError(400, 'VALIDATION_ERROR', `${fieldName} must be in YYYY-MM-DD format.`);
  }
  const trimmed = val.trim();
  const parsed = new Date(`${trimmed}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().split('T')[0] !== trimmed) {
    throw new ApiError(400, 'VALIDATION_ERROR', `${fieldName} is not a valid calendar date.`);
  }
  return trimmed;
}

/**
 * Parse pagination parameters (?limit=25&cursor=...).
 */
export function parsePagination(query = {}) {
  let limit = 25;
  if (query.limit !== undefined && query.limit !== '') {
    const parsed = parseInt(String(query.limit), 10);
    if (Number.isNaN(parsed) || parsed < 1 || parsed > 100) {
      throw new ApiError(400, 'VALIDATION_ERROR', 'limit must be an integer between 1 and 100.');
    }
    limit = parsed;
  }
  const cursor = typeof query.cursor === 'string' && query.cursor.trim() ? query.cursor.trim() : null;
  return { limit, cursor };
}
