import { authenticateRequest } from '../../_lib/auth.js';
import { ApiError, generateRequestId, sendError, sendSuccess } from '../../_lib/errors.js';
import { requireMethod } from '../../_lib/validation.js';
import { buildAuthProfile } from '../../_lib/permissions.js';

/**
 * POST /api/v1/auth/session
 * Verifies Firebase ID token, confirms active user profile, and returns session + permissions.
 */
export default async function handler(req, res, deps = {}) {
  if (!requireMethod(req, res, ['POST'])) return;

  const requestId = generateRequestId();
  try {
    const authResult = await authenticateRequest(req, {}, deps);
    if (authResult.error) {
      throw new ApiError(authResult.error.status, 'AUTH_ERROR', authResult.error.message);
    }

    return sendSuccess(res, buildAuthProfile(authResult.user), 200, { requestId });
  } catch (err) {
    return sendError(res, err, requestId);
  }
}
