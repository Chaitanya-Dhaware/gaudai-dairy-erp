import { ApiError } from '../../_lib/errors.js';
import {
  requireMethod,
  parsePositiveNumber,
  parseDateString,
  round2
} from '../../_lib/validation.js';
import { allocateCountersInTx } from '../../_lib/counters.js';
import { writeAuditLogInTx } from '../../_lib/audit.js';
import { writeOutboxEventInTx } from '../../_lib/outbox.js';
import { runAuthorizedQuery, runIdempotentMutation } from '../../_lib/transaction.js';
import { executeCursorQuery } from '../../_lib/pagination.js';

const VALID_MILK_TYPES = ['Cow', 'Buffalo'];
const VALID_STATUSES = ['Paid', 'Partial', 'Pending'];
const DEFAULT_BASE_RATE = 8.5;
const DEFAULT_SNF = 8.5;

function validateCreateCollection(body) {
  const farmer_id = typeof body.farmer_id === 'string' ? body.farmer_id.trim() : '';
  if (!farmer_id) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'farmer_id is required.');
  }

  const date = parseDateString(body.date, 'date');
  const quantity = round2(parsePositiveNumber(body.quantity, 'quantity', { max: 100000 }));
  const fat = round2(parsePositiveNumber(body.fat, 'fat', { max: 20 }));

  let snf = DEFAULT_SNF;
  if (body.snf !== undefined && body.snf !== null && body.snf !== '') {
    snf = round2(parsePositiveNumber(body.snf, 'snf', { max: 20 }));
  }

  let milk_type = null;
  if (body.milk_type !== undefined && body.milk_type !== null && String(body.milk_type).trim() !== '') {
    milk_type = String(body.milk_type).trim();
    if (!VALID_MILK_TYPES.includes(milk_type)) {
      throw new ApiError(400, 'VALIDATION_ERROR', `milk_type must be one of: ${VALID_MILK_TYPES.join(', ')}.`);
    }
  }

  const rawPaid = body.paid_amount !== undefined ? body.paid_amount : 0;
  const paid_amount = round2(parsePositiveNumber(rawPaid, 'paid_amount', { allowZero: true, max: 1e8 }));

  return { farmer_id, date, milk_type, quantity, fat, snf, paid_amount };
}

/**
 * GET /api/v1/collections
 * POST /api/v1/collections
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
        const farmerId = typeof query.farmerId === 'string' && query.farmerId.trim()
          ? query.farmerId.trim()
          : (typeof query.farmer_id === 'string' && query.farmer_id.trim() ? query.farmer_id.trim() : '');
        const status = typeof query.status === 'string' && VALID_STATUSES.includes(query.status.trim())
          ? query.status.trim()
          : '';
        const date = typeof query.date === 'string' && query.date.trim()
          ? parseDateString(query.date.trim(), 'date')
          : '';

        const whereClauses = [];
        let orderField = 'timestamp';
        if (farmerId) {
          whereClauses.push(['farmer_id', '==', farmerId]);
          orderField = 'date';
        } else if (status) {
          whereClauses.push(['status', '==', status]);
          orderField = 'date';
        } else if (date) {
          whereClauses.push(['date', '==', date]);
        }

        const needsInMemoryFilter = Boolean(
          (farmerId && (status || date)) || (!farmerId && status && date)
        );
        const filterFn = needsInMemoryFilter
          ? (c) => (!status || c.status === status) && (!date || c.date === date)
          : null;

        const { items, pagination } = await executeCursorQuery({
          collectionRef: adminDb.collection('collections'),
          orderField,
          orderDirection: 'desc',
          queryParams: query,
          whereClauses,
          filterFn
        });

        // Ensure cursor uses document ID (entry_id) for collections
        if (pagination.nextCursor && items.length > 0) {
          pagination.nextCursor = items[items.length - 1].entry_id || pagination.nextCursor;
        }

        return { data: items, meta: { pagination } };
      }
    });
  }

  return runIdempotentMutation({
    req,
    res,
    deps,
    requiredRoles: ['superadmin', 'admin', 'staff'],
    endpoint: '/api/v1/collections',
    validateBody: validateCreateCollection,
    execute: async ({ tx, adminDb, user, input, now }) => {
      // 1. All Firestore reads MUST happen before any writes
      const farmerRef = adminDb.collection('farmers').doc(input.farmer_id);
      const settingsRef = adminDb.collection('settings').doc('general');
      const [farmerSnap, settingsSnap] = await Promise.all([
        tx.get(farmerRef),
        tx.get(settingsRef)
      ]);

      if (!farmerSnap.exists) {
        throw new ApiError(404, 'NOT_FOUND', `Farmer "${input.farmer_id}" not found.`);
      }

      const farmer = farmerSnap.data();
      const settings = settingsSnap.exists ? settingsSnap.data() : {};
      const baseRate = Number(settings?.baseRate) > 0 ? Number(settings.baseRate) : DEFAULT_BASE_RATE;

      // 2. Server-side authoritative financial calculation
      const calculatedRate = round2(input.fat * baseRate);
      const totalAmount = round2(calculatedRate * input.quantity);

      if (input.paid_amount > totalAmount) {
        throw new ApiError(
          422,
          'INVALID_PAYMENT_AMOUNT',
          `paid_amount (${input.paid_amount}) cannot exceed total_amount (${totalAmount}).`
        );
      }

      const dueAmount = round2(Math.max(0, totalAmount - input.paid_amount));
      const status = dueAmount <= 0 ? 'Paid' : (input.paid_amount > 0 ? 'Partial' : 'Pending');
      const resolvedMilkType = input.milk_type
        || (VALID_MILK_TYPES.includes(farmer.milk_type) ? farmer.milk_type : 'Cow');

      // 3. Allocate sequential IDs (reads counters before writing counters)
      const { collections: [entryId], outbox_events: [eventId] } = await allocateCountersInTx(tx, adminDb, {
        collections: 1,
        outbox_events: 1
      });

      const entry = {
        entry_id: entryId,
        farmer_id: input.farmer_id,
        date: input.date,
        milk_type: resolvedMilkType,
        quantity: input.quantity,
        fat: input.fat,
        snf: input.snf,
        base_rate_applied: baseRate,
        calculated_rate: calculatedRate,
        total_amount: totalAmount,
        paid_amount: input.paid_amount,
        due_amount: dueAmount,
        status,
        timestamp: now,
        created_by: user.uid,
        updated_at: now
      };

      const newFarmerDue = round2((Number(farmer.current_due) || 0) + dueAmount);

      // 4. Atomic writes
      tx.set(adminDb.collection('collections').doc(entryId), entry);
      tx.update(farmerRef, {
        current_due: newFarmerDue,
        updated_at: now,
        updated_by: user.uid
      });

      await writeOutboxEventInTx(tx, adminDb, {
        eventId,
        aggregateType: 'collection',
        aggregateId: entryId,
        gasAction: 'addMilkCollection',
        payload: {
          ...entry,
          farmer_name: farmer.name || '',
          farmer_mobile: farmer.mobile || ''
        },
        now
      });

      writeAuditLogInTx(tx, adminDb, {
        actorUid: user.uid,
        actorRole: user.role,
        action: 'CREATE_COLLECTION',
        module: 'collections',
        recordId: entryId,
        before: null,
        after: entry,
        reason: 'Created via /api/v1/collections',
        timestamp: now
      });

      return { statusCode: 201, data: entry };
    }
  });
}
