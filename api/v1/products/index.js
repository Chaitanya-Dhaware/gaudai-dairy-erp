import { ApiError } from '../../_lib/errors.js';
import {
  requireMethod,
  parseNonEmptyString,
  parsePositiveNumber,
  round2
} from '../../_lib/validation.js';
import { allocateCountersInTx } from '../../_lib/counters.js';
import { writeAuditLogInTx } from '../../_lib/audit.js';
import { writeOutboxEventInTx } from '../../_lib/outbox.js';
import { runAuthorizedQuery, runIdempotentMutation } from '../../_lib/transaction.js';
import { executeCursorQuery } from '../../_lib/pagination.js';

const VALID_STATUSES = ['Active', 'Inactive'];

function validateCreateProduct(body) {
  const product_name = parseNonEmptyString(body.product_name, 'product_name', { maxLength: 120 });
  const category = body.category !== undefined && String(body.category).trim()
    ? String(body.category).trim().slice(0, 80)
    : 'Other';
  const unit_price = round2(parsePositiveNumber(body.unit_price, 'unit_price'));
  const status = body.status !== undefined ? String(body.status).trim() : 'Active';
  if (!VALID_STATUSES.includes(status)) {
    throw new ApiError(400, 'VALIDATION_ERROR', `status must be one of: ${VALID_STATUSES.join(', ')}.`);
  }

  return { product_name, category, unit_price, status };
}

/**
 * GET /api/v1/products
 * POST /api/v1/products
 */
export default async function handler(req, res, deps = {}) {
  if (!requireMethod(req, res, ['GET', 'POST'])) return;

  if (req.method === 'GET') {
    return runAuthorizedQuery({
      req,
      res,
      deps,
      requiredRoles: ['superadmin', 'admin', 'accountant', 'staff'],
      execute: async ({ adminDb }) => {
        const query = req.query || {};
        const whereClauses = [];
        if (query.status && VALID_STATUSES.includes(String(query.status))) {
          whereClauses.push(['status', '==', String(query.status)]);
        }

        const categoryFilter = typeof query.category === 'string' ? query.category.trim().toLowerCase() : '';
        const filterFn = categoryFilter
          ? (p) => (p.category || '').toLowerCase() === categoryFilter
          : null;

        const { items, pagination } = await executeCursorQuery({
          collectionRef: adminDb.collection('products'),
          orderField: 'product_id',
          orderDirection: 'asc',
          queryParams: query,
          whereClauses,
          filterFn
        });

        return { data: items, meta: { pagination } };
      }
    });
  }

  return runIdempotentMutation({
    req,
    res,
    deps,
    requiredRoles: ['superadmin', 'admin'],
    endpoint: '/api/v1/products',
    validateBody: validateCreateProduct,
    execute: async ({ tx, adminDb, user, input, now }) => {
      const { products: [productId], outbox_events: [eventId] } = await allocateCountersInTx(tx, adminDb, {
        products: 1,
        outbox_events: 1
      });
      const product = {
        product_id: productId,
        product_name: input.product_name,
        category: input.category,
        unit_price: input.unit_price,
        status: input.status,
        created_at: now,
        created_by: user.uid,
        updated_at: now,
        updated_by: user.uid
      };

      tx.set(adminDb.collection('products').doc(productId), product);

      await writeOutboxEventInTx(tx, adminDb, {
        eventId,
        aggregateType: 'product',
        aggregateId: productId,
        gasAction: 'addProduct',
        payload: product,
        now
      });

      writeAuditLogInTx(tx, adminDb, {
        actorUid: user.uid,
        actorRole: user.role,
        action: 'CREATE_PRODUCT',
        module: 'products',
        recordId: productId,
        before: null,
        after: product,
        reason: 'Created via /api/v1/products',
        timestamp: now
      });

      return { statusCode: 201, data: product };
    }
  });
}
