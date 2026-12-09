import crypto from 'node:crypto';
import { ApiError } from './errors.js';

const DEFAULT_TTL_DAYS = 7;

/**
 * Recursively serialize values with sorted object keys for deterministic hashing.
 */
export function canonicalJson(value) {
  if (value === null || value === undefined) {
    return 'null';
  }
  if (typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(item => canonicalJson(item)).join(',')}]`;
  }
  const keys = Object.keys(value).sort();
  const entries = keys
    .filter(k => value[k] !== undefined)
    .map(k => `${JSON.stringify(k)}:${canonicalJson(value[k])}`);
  return `{${entries.join(',')}}`;
}

/**
 * Compute deterministic SHA-256 fingerprint for a mutating request.
 */
export function computeRequestHash(method, path, body = {}) {
  const canonical = `${String(method).toUpperCase()}:${path}:${canonicalJson(body || {})}`;
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

export function getIdempotencyDocRef(adminDb, uid, key) {
  return adminDb.collection('idempotency_keys').doc(`${uid}_${key}`);
}

/**
 * Check an idempotency record inside an active Firestore transaction.
 * - If not found: returns { hit: false }
 * - If found and request_hash differs: throws 409 Conflict
 * - If found and request_hash matches: returns { hit: true, statusCode, responseBody }
 */
export async function checkIdempotencyInTx(tx, ref, requestHash) {
  const snap = await tx.get(ref);
  if (!snap.exists) {
    return { hit: false };
  }
  const record = snap.data() || {};
  if (record.request_hash !== requestHash) {
    throw new ApiError(
      409,
      'IDEMPOTENCY_KEY_REUSED',
      'Idempotency-Key was already used with a different request payload.'
    );
  }
  return {
    hit: true,
    statusCode: record.status_code || 200,
    responseBody: record.response_body
  };
}

/**
 * Persist the idempotency record atomically in the same Firestore transaction.
 */
export function saveIdempotencyInTx(
  tx,
  ref,
  { key, uid, endpoint, requestHash, statusCode, responseBody, ttlDays = DEFAULT_TTL_DAYS }
) {
  const now = new Date();
  const expiresAt = new Date(now.getTime() + ttlDays * 24 * 60 * 60 * 1000);
  tx.set(ref, {
    key,
    uid,
    endpoint,
    request_hash: requestHash,
    status: 'completed',
    status_code: statusCode,
    response_body: responseBody,
    created_at: now.toISOString(),
    expires_at: expiresAt.toISOString()
  });
}
