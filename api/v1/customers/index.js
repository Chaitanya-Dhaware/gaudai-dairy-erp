import { ApiError } from '../../_lib/errors.js';
import { requireMethod, parseNonEmptyString } from '../../_lib/validation.js';
import { allocateCountersInTx } from '../../_lib/counters.js';
import { writeAuditLogInTx } from '../../_lib/audit.js';
import { writeOutboxEventInTx } from '../../_lib/outbox.js';
import { runAuthorizedQuery, runIdempotentMutation } from '../../_lib/transaction.js';
import { executeCursorQuery } from '../../_lib/pagination.js';

const MOBILE_REGEX = /^[0-9+\-\s]{7,15}$/;

function validateCreateCustomer(body) {
  const shop_name = parseNonEmptyString(body.shop_name, 'shop_name', { maxLength: 150 });
  const owner_name = parseNonEmptyString(body.owner_name, 'owner_name', { maxLength: 120 });
  const address = typeof body.address === 'string' ? body.address.trim().slice(0, 300) : '';

  let mobile = '';
  if (body.mobile !== undefined && body.mobile !== null && String(body.mobile).trim() !== '') {
    mobile = String(body.mobile).trim();
    if (!MOBILE_REGEX.test(mobile)) {
      throw new ApiError(400, 'VALIDATION_ERROR', 'mobile must be a valid phone number (7-15 digits).');
    }
  }

  return { shop_name, owner_name, mobile, address };
}

/**
 * GET /api/v1/customers
 * POST /api/v1/customers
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
        const search = typeof query.search === 'string' ? query.search.trim().toLowerCase() : '';
        const hasDueOnly = query.hasDue === 'true' || query.hasDue === '1';

        const filterFn = (search || hasDueOnly)
          ? (c) => {
              if (hasDueOnly && !(Number(c.current_due) > 0)) return false;
              if (!search) return true;
              return (
                (c.shop_name || '').toLowerCase().includes(search) ||
                (c.owner_name || '').toLowerCase().includes(search) ||
                (c.customer_id || '').toLowerCase().includes(search) ||
                (c.mobile || '').toLowerCase().includes(search)
              );
            }
          : null;

        const { items, pagination } = await executeCursorQuery({
          collectionRef: adminDb.collection('customers'),
          orderField: 'customer_id',
          orderDirection: 'asc',
          queryParams: query,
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
    requiredRoles: ['superadmin', 'admin', 'accountant', 'staff'],
    endpoint: '/api/v1/customers',
    validateBody: validateCreateCustomer,
    execute: async ({ tx, adminDb, user, input, now }) => {
      const { customers: [customerId], outbox_events: [eventId] } = await allocateCountersInTx(tx, adminDb, {
        customers: 1,
        outbox_events: 1
      });

      const customer = {
        customer_id: customerId,
        shop_name: input.shop_name,
        owner_name: input.owner_name,
        mobile: input.mobile,
        address: input.address,
        current_due: 0,
        refundable_balance: 0,
        created_at: now,
        created_by: user.uid,
        updated_at: now,
        updated_by: user.uid
      };

      tx.set(adminDb.collection('customers').doc(customerId), customer);

      await writeOutboxEventInTx(tx, adminDb, {
        eventId,
        aggregateType: 'customer',
        aggregateId: customerId,
        gasAction: 'addCustomer',
        payload: customer,
        now
      });

      writeAuditLogInTx(tx, adminDb, {
        actorUid: user.uid,
        actorRole: user.role,
        action: 'CREATE_CUSTOMER',
        module: 'customers',
        recordId: customerId,
        before: null,
        after: customer,
        reason: 'Created via /api/v1/customers',
        timestamp: now
      });

      return { statusCode: 201, data: customer };
    }
  });
}
