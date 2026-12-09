import { ApiError } from '../../_lib/errors.js';
import {
  requireMethod,
  parseNonEmptyString,
  parsePositiveNumber,
  round2
} from '../../_lib/validation.js';
import { allocateSequenceId } from '../../_lib/counters.js';
import { writeAuditLogInTx } from '../../_lib/audit.js';
import { writeOutboxEventInTx } from '../../_lib/outbox.js';
import { extractPathId, runAuthorizedQuery, runIdempotentMutation } from '../../_lib/transaction.js';

const VALID_STATUSES = ['Active', 'Inactive'];

function validateUpdateProduct(body) {
  if (body.product_id !== undefined) {
    throw new ApiError(400, 'IMMUTABLE_FIELD', 'product_id cannot be modified.');
  }

  const updates = {};
  if (body.product_name !== undefined) {
    updates.product_name = parseNonEmptyString(body.product_name, 'product_name', { maxLength: 120 });
  }
  if (body.category !== undefined) {
    updates.category = parseNonEmptyString(body.category, 'category', { maxLength: 80 });
  }
  if (body.unit_price !== undefined) {
    updates.unit_price = round2(parsePositiveNumber(body.unit_price, 'unit_price'));
  }
  if (body.status !== undefined) {
    const status = String(body.status).trim();
    if (!VALID_STATUSES.includes(status)) {
      throw new ApiError(400, 'VALIDATION_ERROR', `status must be one of: ${VALID_STATUSES.join(', ')}.`);
    }
    updates.status = status;
  }

  if (Object.keys(updates).length === 0) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'At least one updatable field must be provided.');
  }

  return updates;
}

/**
 * GET /api/v1/products/:id
 * PATCH /api/v1/products/:id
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
        const productId = extractPathId(req, 'id');
        const snap = await adminDb.collection('products').doc(productId).get();
        if (!snap.exists) {
          throw new ApiError(404, 'NOT_FOUND', `Product "${productId}" not found.`);
        }
        return { data: snap.data() };
      }
    });
  }

  const productId = extractPathId(req, 'id');
  return runIdempotentMutation({
    req,
    res,
    deps,
    requiredRoles: ['superadmin', 'admin'],
    endpoint: `/api/v1/products/${productId}`,
    validateBody: validateUpdateProduct,
    execute: async ({ tx, adminDb, user, input, now }) => {
      const productRef = adminDb.collection('products').doc(productId);
      const snap = await tx.get(productRef);
      if (!snap.exists) {
        throw new ApiError(404, 'NOT_FOUND', `Product "${productId}" not found.`);
      }

      const eventId = await allocateSequenceId(tx, adminDb, 'outbox_events');
      const before = snap.data();
      const patch = {
        ...input,
        updated_at: now,
        updated_by: user.uid
      };
      const after = { ...before, ...patch };

      tx.update(productRef, patch);

      await writeOutboxEventInTx(tx, adminDb, {
        eventId,
        aggregateType: 'product',
        aggregateId: productId,
        gasAction: 'updateProduct',
        payload: after,
        now
      });

      writeAuditLogInTx(tx, adminDb, {
        actorUid: user.uid,
        actorRole: user.role,
        action: 'UPDATE_PRODUCT',
        module: 'products',
        recordId: productId,
        before,
        after,
        reason: 'Updated via /api/v1/products/:id',
        timestamp: now
      });

      return { statusCode: 200, data: after };
    }
  });
}
