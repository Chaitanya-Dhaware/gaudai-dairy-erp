import { ApiError } from '../../_lib/errors.js';
import { requireMethod } from '../../_lib/validation.js';
import { extractPathId, runAuthorizedQuery } from '../../_lib/transaction.js';

/**
 * GET /api/v1/collections/:id
 * Returns a single milk collection entry and its farmer payment history.
 */
export default async function handler(req, res, deps = {}) {
  if (!requireMethod(req, res, ['GET'])) return;

  return runAuthorizedQuery({
    req,
    res,
    deps,
    requiredRoles: ['superadmin', 'admin', 'accountant', 'staff'],
    execute: async ({ adminDb }) => {
      const entryId = extractPathId(req, 'id');
      const snap = await adminDb.collection('collections').doc(entryId).get();
      if (!snap.exists) {
        throw new ApiError(404, 'NOT_FOUND', `Collection entry "${entryId}" not found.`);
      }

      const paymentsSnap = await adminDb
        .collection('farmer_payments')
        .where('collection_id', '==', entryId)
        .get();

      const payments = paymentsSnap.docs
        .map(d => d.data())
        .sort((a, b) => (b.timestamp || '').localeCompare(a.timestamp || ''));

      return {
        data: {
          ...snap.data(),
          payments
        }
      };
    }
  });
}
