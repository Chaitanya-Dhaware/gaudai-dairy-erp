import { ApiError } from '../../_lib/errors.js';
import { requireMethod } from '../../_lib/validation.js';
import { extractPathId, runAuthorizedQuery } from '../../_lib/transaction.js';

/**
 * GET /api/v1/sales/:id
 * Returns a single sales bill and its payment allocations.
 */
export default async function handler(req, res, deps = {}) {
  if (!requireMethod(req, res, ['GET'])) return;

  return runAuthorizedQuery({
    req,
    res,
    deps,
    requiredRoles: ['superadmin', 'admin', 'accountant', 'staff'],
    execute: async ({ adminDb }) => {
      const billId = extractPathId(req, 'id');
      const snap = await adminDb.collection('sales').doc(billId).get();
      if (!snap.exists) {
        throw new ApiError(404, 'NOT_FOUND', `Sale bill "${billId}" not found.`);
      }

      const allocationsSnap = await adminDb
        .collection('payment_allocations')
        .where('bill_id', '==', billId)
        .get();

      const allocations = allocationsSnap.docs
        .map(d => d.data())
        .sort((a, b) => (a.timestamp || '').localeCompare(b.timestamp || ''));

      return {
        data: {
          ...snap.data(),
          allocations
        }
      };
    }
  });
}
