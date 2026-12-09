import { authenticateRequest } from './auth.js';
import { getAdminDb } from './firebaseAdmin.js';
import { ApiError, generateRequestId, sendError, sendSuccess } from './errors.js';
import { requireIdempotencyKey } from './validation.js';
import {
  computeRequestHash,
  getIdempotencyDocRef,
  checkIdempotencyInTx,
  saveIdempotencyInTx
} from './idempotency.js';

/**
 * Resolve Firestore Admin DB instance (supporting dependency injection in tests).
 */
export function resolveAdminDb(deps = {}) {
  try {
    return deps.db || getAdminDb();
  } catch {
    throw new ApiError(
      503,
      'SERVICE_UNAVAILABLE',
      'Missing server configuration: Firebase Admin SDK credentials are not configured.'
    );
  }
}

/**
 * Execute an authenticated, role-checked, idempotent Firestore transaction.
 * Handles idempotency replay, 409 payload-mismatch rejection, and atomic commit.
 */
export async function runIdempotentMutation({
  req,
  res,
  deps = {},
  requiredRoles = [],
  endpoint,
  validateBody,
  execute
}) {
  const requestId = generateRequestId();
  try {
    const authResult = await authenticateRequest(req, { requiredRoles }, deps);
    if (authResult.error) {
      throw new ApiError(authResult.error.status, 'AUTH_ERROR', authResult.error.message);
    }

    const idempotencyKey = requireIdempotencyKey(req);
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const validated = validateBody ? validateBody(body) : body;
    const requestHash = computeRequestHash(req.method, endpoint, body);
    const adminDb = resolveAdminDb(deps);
    const idempRef = getIdempotencyDocRef(adminDb, authResult.user.uid, idempotencyKey);

    const txResult = await adminDb.runTransaction(async (tx) => {
      const existing = await checkIdempotencyInTx(tx, idempRef, requestHash);
      if (existing.hit) {
        return {
          replayed: true,
          statusCode: existing.statusCode,
          responseBody: existing.responseBody
        };
      }

      const { statusCode = 200, data } = await execute({
        tx,
        adminDb,
        user: authResult.user,
        input: validated,
        now: new Date().toISOString()
      });

      const responseBody = {
        success: true,
        data,
        meta: { requestId }
      };

      saveIdempotencyInTx(tx, idempRef, {
        key: idempotencyKey,
        uid: authResult.user.uid,
        endpoint,
        requestHash,
        statusCode,
        responseBody
      });

      return {
        replayed: false,
        statusCode,
        responseBody
      };
    });

    if (txResult.replayed) {
      return res.status(txResult.statusCode).json({
        ...txResult.responseBody,
        meta: {
          ...(txResult.responseBody?.meta || {}),
          requestId,
          idempotentReplay: true
        }
      });
    }

    return res.status(txResult.statusCode).json(txResult.responseBody);
  } catch (err) {
    return sendError(res, err, requestId);
  }
}

/**
 * Execute an authenticated, role-checked read handler with unified error envelope.
 */
export async function runAuthorizedQuery({ req, res, deps = {}, requiredRoles = [], execute }) {
  const requestId = generateRequestId();
  try {
    const authResult = await authenticateRequest(req, { requiredRoles }, deps);
    if (authResult.error) {
      throw new ApiError(authResult.error.status, 'AUTH_ERROR', authResult.error.message);
    }

    const adminDb = resolveAdminDb(deps);
    const { data, meta = {}, statusCode = 200 } = await execute({
      adminDb,
      user: authResult.user
    });

    return sendSuccess(res, data, statusCode, { requestId, ...meta });
  } catch (err) {
    return sendError(res, err, requestId);
  }
}

/**
 * Extract dynamic :id parameter from Vercel req.query or fallback URL path.
 */
export function extractPathId(req, paramName = 'id') {
  const fromQuery = req.query?.[paramName];
  if (typeof fromQuery === 'string' && fromQuery.trim()) {
    return decodeURIComponent(fromQuery.trim());
  }
  if (typeof req.url === 'string') {
    const cleanPath = req.url.split('?')[0];
    const lastSeg = cleanPath.split('/').filter(Boolean).pop();
    if (lastSeg) return decodeURIComponent(lastSeg);
  }
  throw new ApiError(400, 'VALIDATION_ERROR', `Missing required path parameter: ${paramName}.`);
}
