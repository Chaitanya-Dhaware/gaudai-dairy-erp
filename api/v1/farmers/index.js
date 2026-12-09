import { ApiError } from '../../_lib/errors.js';
import { requireMethod, parseNonEmptyString } from '../../_lib/validation.js';
import { allocateCountersInTx } from '../../_lib/counters.js';
import { writeAuditLogInTx } from '../../_lib/audit.js';
import { writeOutboxEventInTx } from '../../_lib/outbox.js';
import { runAuthorizedQuery, runIdempotentMutation } from '../../_lib/transaction.js';
import { executeCursorQuery } from '../../_lib/pagination.js';

const VALID_MILK_TYPES = ['Cow', 'Buffalo', 'Both'];
const MOBILE_REGEX = /^[0-9+\-\s]{7,15}$/;

function validateCreateFarmer(body) {
  const name = parseNonEmptyString(body.name, 'name', { maxLength: 120 });
  const name_mr = typeof body.name_mr === 'string' ? body.name_mr.trim().slice(0, 120) : '';
  const address = typeof body.address === 'string' ? body.address.trim().slice(0, 300) : '';

  let mobile = '';
  if (body.mobile !== undefined && body.mobile !== null && String(body.mobile).trim() !== '') {
    mobile = String(body.mobile).trim();
    if (!MOBILE_REGEX.test(mobile)) {
      throw new ApiError(400, 'VALIDATION_ERROR', 'mobile must be a valid phone number (7-15 digits).');
    }
  }

  const milk_type = body.milk_type !== undefined ? String(body.milk_type).trim() : 'Cow';
  if (!VALID_MILK_TYPES.includes(milk_type)) {
    throw new ApiError(400, 'VALIDATION_ERROR', `milk_type must be one of: ${VALID_MILK_TYPES.join(', ')}.`);
  }

  return { name, name_mr, mobile, address, milk_type };
}

/**
 * GET /api/v1/farmers
 * POST /api/v1/farmers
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
        if (query.milkType && VALID_MILK_TYPES.includes(String(query.milkType))) {
          whereClauses.push(['milk_type', '==', String(query.milkType)]);
        }

        const search = typeof query.search === 'string' ? query.search.trim().toLowerCase() : '';
        const filterFn = search
          ? (f) =>
              (f.name || '').toLowerCase().includes(search) ||
              (f.name_mr || '').toLowerCase().includes(search) ||
              (f.farmer_id || '').toLowerCase().includes(search) ||
              (f.mobile || '').toLowerCase().includes(search)
          : null;

        const { items, pagination } = await executeCursorQuery({
          collectionRef: adminDb.collection('farmers'),
          orderField: 'farmer_id',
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
    requiredRoles: ['superadmin', 'admin', 'staff'],
    endpoint: '/api/v1/farmers',
    validateBody: validateCreateFarmer,
    execute: async ({ tx, adminDb, user, input, now }) => {
      const { farmers: [farmerId], outbox_events: [eventId] } = await allocateCountersInTx(tx, adminDb, {
        farmers: 1,
        outbox_events: 1
      });
      const farmer = {
        farmer_id: farmerId,
        name: input.name,
        name_mr: input.name_mr,
        mobile: input.mobile,
        address: input.address,
        milk_type: input.milk_type,
        current_due: 0,
        created_at: now,
        created_by: user.uid,
        updated_at: now,
        updated_by: user.uid
      };

      tx.set(adminDb.collection('farmers').doc(farmerId), farmer);

      await writeOutboxEventInTx(tx, adminDb, {
        eventId,
        aggregateType: 'farmer',
        aggregateId: farmerId,
        gasAction: 'registerFarmer',
        payload: farmer,
        now
      });

      writeAuditLogInTx(tx, adminDb, {
        actorUid: user.uid,
        actorRole: user.role,
        action: 'CREATE_FARMER',
        module: 'farmers',
        recordId: farmerId,
        before: null,
        after: farmer,
        reason: 'Created via /api/v1/farmers',
        timestamp: now
      });

      return { statusCode: 201, data: farmer };
    }
  });
}
