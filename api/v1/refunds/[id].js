import { ApiError } from '../../_lib/errors.js';
import { requireMethod } from '../../_lib/validation.js';
import { extractPathId, runAuthorizedQuery } from '../../_lib/transaction.js';

/**
 * GET /api/v1/refunds/:id
 */
export default async function handler(req, res, deps = {}) {
  if (!requireMethod(req, res, ['GET'])) return;

  return runAuthorizedQuery({
    req,
    res,
    deps,
    requiredRoles: ['superadmin', 'admin', 'accountant'],
    execute: async ({ adminDb }) => {
      const refundId = extractPathId(req, 'id');
      const snap = await adminDb.collection('refunds').doc(refundId).get();
      if (!snap.exists) {
        throw new ApiError(404, 'NOT_FOUND', `Refund "${refundId}" not found.`);
      }

      const refund = snap.data();
      const customerSnap = await adminDb.collection('customers').doc(refund.customer_id).get();
      const customer = customerSnap.exists ? customerSnap.data() : null;

      return {
        data: {
          ...refund,
          customer_summary: customer
            ? {
                customer_id: customer.customer_id,
                shop_name: customer.shop_name,
                current_due: Number(customer.current_due) || 0,
                refundable_balance: Number(customer.refundable_balance) || 0
              }
            : null
        }
      };
    }
  });
}
