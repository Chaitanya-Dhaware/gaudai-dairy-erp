import { ApiError } from '../../_lib/errors.js';
import { requireMethod, parseNonEmptyString } from '../../_lib/validation.js';
import { writeAuditLogInTx } from '../../_lib/audit.js';
import { extractPathId, runAuthorizedQuery, runIdempotentMutation } from '../../_lib/transaction.js';

const MOBILE_REGEX = /^[0-9+\-\s]{7,15}$/;

function validateUpdateCustomer(body) {
  if (
    body.customer_id !== undefined ||
    body.current_due !== undefined ||
    body.refundable_balance !== undefined
  ) {
    throw new ApiError(
      400,
      'IMMUTABLE_FIELD',
      'customer_id, current_due, and refundable_balance cannot be modified directly.'
    );
  }

  const updates = {};
  if (body.shop_name !== undefined) {
    updates.shop_name = parseNonEmptyString(body.shop_name, 'shop_name', { maxLength: 150 });
  }
  if (body.owner_name !== undefined) {
    updates.owner_name = parseNonEmptyString(body.owner_name, 'owner_name', { maxLength: 120 });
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

  if (Object.keys(updates).length === 0) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'At least one updatable field must be provided.');
  }

  return updates;
}

/**
 * GET /api/v1/customers/:id
 * PATCH /api/v1/customers/:id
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
        const customerId = extractPathId(req, 'id');
        const customerSnap = await adminDb.collection('customers').doc(customerId).get();
        if (!customerSnap.exists) {
          throw new ApiError(404, 'NOT_FOUND', `Customer "${customerId}" not found.`);
        }

        const recentSalesSnap = await adminDb
          .collection('sales')
          .where('customer_id', '==', customerId)
          .limit(20)
          .get();

        const recent_sales = recentSalesSnap.docs
          .map(d => d.data())
          .filter(s => !s.is_payment_record)
          .sort((a, b) => (b.timestamp || '').localeCompare(a.timestamp || ''))
          .slice(0, 10);

        const data = customerSnap.data();
        return {
          data: {
            ...data,
            refundable_balance: Number(data.refundable_balance) || 0,
            recent_sales
          }
        };
      }
    });
  }

  const customerId = extractPathId(req, 'id');
  return runIdempotentMutation({
    req,
    res,
    deps,
    requiredRoles: ['superadmin', 'admin'],
    endpoint: `/api/v1/customers/${customerId}`,
    validateBody: validateUpdateCustomer,
    execute: async ({ tx, adminDb, user, input, now }) => {
      const customerRef = adminDb.collection('customers').doc(customerId);
      const customerSnap = await tx.get(customerRef);
      if (!customerSnap.exists) {
        throw new ApiError(404, 'NOT_FOUND', `Customer "${customerId}" not found.`);
      }

      const before = customerSnap.data();
      const patch = {
        ...input,
        updated_at: now,
        updated_by: user.uid
      };
      const after = { ...before, ...patch };

      tx.update(customerRef, patch);

      writeAuditLogInTx(tx, adminDb, {
        actorUid: user.uid,
        actorRole: user.role,
        action: 'UPDATE_CUSTOMER',
        module: 'customers',
        recordId: customerId,
        before,
        after,
        reason: 'Updated via /api/v1/customers/:id',
        timestamp: now
      });

      return { statusCode: 200, data: after };
    }
  });
}
