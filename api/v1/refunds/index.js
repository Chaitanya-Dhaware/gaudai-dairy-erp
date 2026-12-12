import { requireMethod } from '../../_lib/validation.js';
import { runAuthorizedQuery } from '../../_lib/transaction.js';
import { executeCursorQuery } from '../../_lib/pagination.js';

const VALID_STATUSES = ['Pending', 'Approved', 'Processing', 'Refunded', 'Failed', 'Cancelled'];

/**
 * GET /api/v1/refunds?customerId=&status=&limit=25&cursor=
 */
export default async function handler(req, res, deps = {}) {
  if (!requireMethod(req, res, ['GET'])) return;

  return runAuthorizedQuery({
    req,
    res,
    deps,
    requiredRoles: ['superadmin', 'admin', 'accountant'],
    execute: async ({ adminDb }) => {
      const query = req.query || {};
      const customerId = typeof query.customerId === 'string' && query.customerId.trim()
        ? query.customerId.trim()
        : (typeof query.customer_id === 'string' && query.customer_id.trim() ? query.customer_id.trim() : '');
      const status = typeof query.status === 'string' && VALID_STATUSES.includes(query.status.trim())
        ? query.status.trim()
        : '';

      const whereClauses = [];
      if (customerId) whereClauses.push(['customer_id', '==', customerId]);
      if (status) whereClauses.push(['status', '==', status]);

      const { items, pagination } = await executeCursorQuery({
        collectionRef: adminDb.collection('refunds'),
        orderField: 'created_at',
        orderDirection: 'desc',
        queryParams: query,
        whereClauses
      });

      if (pagination.nextCursor && items.length > 0) {
        pagination.nextCursor = items[items.length - 1].refund_id || pagination.nextCursor;
      }

      return { data: items, meta: { pagination } };
    }
  });
}
