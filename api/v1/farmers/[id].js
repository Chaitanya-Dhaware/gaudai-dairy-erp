import { ApiError } from '../../_lib/errors.js';
import { requireMethod, parseNonEmptyString } from '../../_lib/validation.js';
import { writeAuditLogInTx } from '../../_lib/audit.js';
import { extractPathId, runAuthorizedQuery, runIdempotentMutation } from '../../_lib/transaction.js';

const VALID_MILK_TYPES = ['Cow', 'Buffalo', 'Both'];
const MOBILE_REGEX = /^[0-9+\-\s]{7,15}$/;

function validateUpdateFarmer(body) {
  if (body.current_due !== undefined || body.farmer_id !== undefined) {
    throw new ApiError(
      400,
      'IMMUTABLE_FIELD',
      'farmer_id and current_due cannot be modified directly.'
    );
  }

  const updates = {};
  if (body.name !== undefined) {
    updates.name = parseNonEmptyString(body.name, 'name', { maxLength: 120 });
  }
  if (body.name_mr !== undefined) {
    if (typeof body.name_mr !== 'string') {
      throw new ApiError(400, 'VALIDATION_ERROR', 'name_mr must be a string.');
    }
    updates.name_mr = body.name_mr.trim().slice(0, 120);
  }
  if (body.address !== undefined) {
    if (typeof body.address !== 'string') {
      throw new ApiError(400, 'VALIDATION_ERROR', 'address must be a string.');
    }
    updates.address = body.address.trim().slice(0, 300);
  }
  if (body.mobile !== undefined) {
    const mobile = String(body.mobile).trim();
    if (mobile !== '' && !MOBILE_REGEX.test(mobile)) {
      throw new ApiError(400, 'VALIDATION_ERROR', 'mobile must be a valid phone number (7-15 digits).');
    }
    updates.mobile = mobile;
  }
  if (body.milk_type !== undefined) {
    const milkType = String(body.milk_type).trim();
    if (!VALID_MILK_TYPES.includes(milkType)) {
      throw new ApiError(400, 'VALIDATION_ERROR', `milk_type must be one of: ${VALID_MILK_TYPES.join(', ')}.`);
    }
    updates.milk_type = milkType;
  }

  if (Object.keys(updates).length === 0) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'At least one updatable field must be provided.');
  }

  return updates;
}

/**
 * GET /api/v1/farmers/:id
 * PATCH /api/v1/farmers/:id
 */
export default async function handler(req, res, deps = {}) {
  if (!requireMethod(req, res, ['GET', 'PATCH'])) return;

  if (req.method === 'GET') {
    return runAuthorizedQuery({
      req,
      res,
      deps,
      requiredRoles: ['superadmin', 'admin', 'accountant', 'staff'],
      execute: async ({ adminDb }) => {
        const farmerId = extractPathId(req, 'id');
        const farmerSnap = await adminDb.collection('farmers').doc(farmerId).get();
        if (!farmerSnap.exists) {
          throw new ApiError(404, 'NOT_FOUND', `Farmer "${farmerId}" not found.`);
        }

        const recentCollectionsSnap = await adminDb
          .collection('collections')
          .where('farmer_id', '==', farmerId)
          .orderBy('date', 'desc')
          .orderBy('timestamp', 'desc')
          .limit(10)
          .get();

        return {
          data: {
            ...farmerSnap.data(),
            recent_collections: recentCollectionsSnap.docs.map(d => d.data())
          }
        };
      }
    });
  }

  const farmerId = extractPathId(req, 'id');
  return runIdempotentMutation({
    req,
    res,
    deps,
    requiredRoles: ['superadmin', 'admin'],
    endpoint: `/api/v1/farmers/${farmerId}`,
    validateBody: validateUpdateFarmer,
    execute: async ({ tx, adminDb, user, input, now }) => {
      const farmerRef = adminDb.collection('farmers').doc(farmerId);
      const farmerSnap = await tx.get(farmerRef);
      if (!farmerSnap.exists) {
        throw new ApiError(404, 'NOT_FOUND', `Farmer "${farmerId}" not found.`);
      }

      const before = farmerSnap.data();
      const patch = {
        ...input,
        updated_at: now,
        updated_by: user.uid
      };
      const after = { ...before, ...patch };

      tx.update(farmerRef, patch);

      writeAuditLogInTx(tx, adminDb, {
        actorUid: user.uid,
        actorRole: user.role,
        action: 'UPDATE_FARMER',
        module: 'farmers',
        recordId: farmerId,
        before,
        after,
        reason: 'Updated via /api/v1/farmers/:id',
        timestamp: now
      });

      return { statusCode: 200, data: after };
    }
  });
}
