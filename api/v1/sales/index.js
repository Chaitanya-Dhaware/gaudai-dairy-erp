import { ApiError } from '../../_lib/errors.js';
import {
  requireMethod,
  parsePositiveNumber,
  parseDateString,
  parseNonEmptyString,
  round2
} from '../../_lib/validation.js';
import { allocateCountersInTx } from '../../_lib/counters.js';
import { writeAuditLogInTx } from '../../_lib/audit.js';
import { writeOutboxEventInTx } from '../../_lib/outbox.js';
import { runAuthorizedQuery, runIdempotentMutation } from '../../_lib/transaction.js';
import { executeCursorQuery } from '../../_lib/pagination.js';

const VALID_STATUSES = ['Paid', 'Partial', 'Pending'];
const VALID_PAYMENT_METHODS = ['Cash', 'UPI', 'Bank', 'Other'];
const MAX_LINE_ITEMS = 50;

function validateCreateSale(body) {
  const customer_id = parseNonEmptyString(body.customer_id, 'customer_id', { maxLength: 64 });
  const date = parseDateString(body.date, 'date');

  if (!Array.isArray(body.items) || body.items.length === 0) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'items must be a non-empty array.');
  }
  if (body.items.length > MAX_LINE_ITEMS) {
    throw new ApiError(400, 'VALIDATION_ERROR', `items cannot exceed ${MAX_LINE_ITEMS} line items per bill.`);
  }

  const items = body.items.map((item, idx) => {
    if (!item || typeof item !== 'object') {
      throw new ApiError(400, 'VALIDATION_ERROR', `items[${idx}] must be an object.`);
    }
    const product_id = parseNonEmptyString(item.product_id, `items[${idx}].product_id`, { maxLength: 64 });
    const quantity = round2(parsePositiveNumber(item.quantity, `items[${idx}].quantity`, { max: 100000 }));
    return { product_id, quantity };
  });

  const rawPaid = body.paid_amount !== undefined ? body.paid_amount : 0;
  const paid_amount = round2(parsePositiveNumber(rawPaid, 'paid_amount', { allowZero: true, max: 1e8 }));

  const payment_method = body.payment_method !== undefined
    ? String(body.payment_method).trim()
    : 'Cash';
  if (!VALID_PAYMENT_METHODS.includes(payment_method)) {
    throw new ApiError(
      400,
      'VALIDATION_ERROR',
      `payment_method must be one of: ${VALID_PAYMENT_METHODS.join(', ')}.`
    );
  }

  return { customer_id, date, items, paid_amount, payment_method };
}

/**
 * GET /api/v1/sales
 * POST /api/v1/sales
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
        const customerId = typeof query.customerId === 'string' && query.customerId.trim()
          ? query.customerId.trim()
          : (typeof query.customer_id === 'string' && query.customer_id.trim() ? query.customer_id.trim() : '');
        const status = typeof query.status === 'string' && VALID_STATUSES.includes(query.status.trim())
          ? query.status.trim()
          : '';
        const date = typeof query.date === 'string' && query.date.trim()
          ? parseDateString(query.date.trim(), 'date')
          : '';

        const whereClauses = [];
        let orderField = 'timestamp';
        if (customerId) {
          whereClauses.push(['customer_id', '==', customerId]);
          orderField = 'date';
        } else if (status) {
          whereClauses.push(['status', '==', status]);
          orderField = 'date';
        } else if (date) {
          whereClauses.push(['date', '==', date]);
        }

        // Exclude legacy synthetic payment records from bills listing
        const filterFn = (s) => {
          if (s.is_payment_record) return false;
          if (status && s.status !== status) return false;
          if (date && s.date !== date) return false;
          return true;
        };

        const { items, pagination } = await executeCursorQuery({
          collectionRef: adminDb.collection('sales'),
          orderField,
          orderDirection: 'desc',
          queryParams: query,
          whereClauses,
          filterFn
        });

        if (pagination.nextCursor && items.length > 0) {
          pagination.nextCursor = items[items.length - 1].bill_id || pagination.nextCursor;
        }

        return { data: items, meta: { pagination } };
      }
    });
  }

  return runIdempotentMutation({
    req,
    res,
    deps,
    requiredRoles: ['superadmin', 'admin', 'accountant', 'staff'],
    endpoint: '/api/v1/sales',
    validateBody: validateCreateSale,
    execute: async ({ tx, adminDb, user, input, now }) => {
      // 1. All reads MUST happen before any writes
      const customerRef = adminDb.collection('customers').doc(input.customer_id);
      const uniqueProductIds = [...new Set(input.items.map(i => i.product_id))];
      const productRefs = uniqueProductIds.map(pid => adminDb.collection('products').doc(pid));

      const [customerSnap, ...productSnaps] = await Promise.all([
        tx.get(customerRef),
        ...productRefs.map(ref => tx.get(ref))
      ]);

      if (!customerSnap.exists) {
        throw new ApiError(404, 'NOT_FOUND', `Customer "${input.customer_id}" not found.`);
      }

      const productMap = new Map();
      for (let i = 0; i < uniqueProductIds.length; i++) {
        const pid = uniqueProductIds[i];
        const snap = productSnaps[i];
        if (!snap.exists) {
          throw new ApiError(404, 'NOT_FOUND', `Product "${pid}" not found.`);
        }
        const product = snap.data();
        if (product.status !== 'Active') {
          throw new ApiError(
            422,
            'PRODUCT_INACTIVE',
            `Product "${pid}" (${product.product_name || ''}) is not active.`
          );
        }
        productMap.set(pid, product);
      }

      // 2. Server-authoritative line item & bill total calculations
      let totalAmount = 0;
      const pricedItems = input.items.map((item) => {
        const product = productMap.get(item.product_id);
        const unitPrice = round2(Number(product.unit_price) || 0);
        const lineTotal = round2(unitPrice * item.quantity);
        totalAmount = round2(totalAmount + lineTotal);
        return {
          product_id: item.product_id,
          product_name: product.product_name || '',
          unit_price: unitPrice,
          quantity: item.quantity,
          line_total: lineTotal
        };
      });

      if (input.paid_amount > totalAmount) {
        throw new ApiError(
          422,
          'INVALID_PAYMENT_AMOUNT',
          `paid_amount (${input.paid_amount}) cannot exceed total_amount (${totalAmount}). Use /api/v1/customers/:id/payments for excess payments.`
        );
      }

      const dueAmount = round2(Math.max(0, totalAmount - input.paid_amount));
      const status = dueAmount <= 0 ? 'Paid' : (input.paid_amount > 0 ? 'Partial' : 'Pending');
      const customer = customerSnap.data();

      // 3. Allocate sequential IDs (reads counters before writing counters)
      const { sales: [billId], outbox_events: [eventId] } = await allocateCountersInTx(tx, adminDb, {
        sales: 1,
        outbox_events: 1
      });

      const sale = {
        bill_id: billId,
        customer_id: input.customer_id,
        date: input.date,
        items: pricedItems,
        total_amount: totalAmount,
        paid_amount: input.paid_amount,
        due_amount: dueAmount,
        status,
        payment_method: input.payment_method,
        timestamp: now,
        created_by: user.uid,
        updated_at: now
      };

      const newCustomerDue = round2((Number(customer.current_due) || 0) + dueAmount);

      // 4. Atomic writes
      tx.set(adminDb.collection('sales').doc(billId), sale);
      tx.update(customerRef, {
        current_due: newCustomerDue,
        updated_at: now,
        updated_by: user.uid
      });

      await writeOutboxEventInTx(tx, adminDb, {
        eventId,
        aggregateType: 'sale',
        aggregateId: billId,
        gasAction: 'addSale',
        payload: {
          ...sale,
          shop_name: customer.shop_name || '',
          owner_name: customer.owner_name || '',
          customer_mobile: customer.mobile || ''
        },
        now
      });

      writeAuditLogInTx(tx, adminDb, {
        actorUid: user.uid,
        actorRole: user.role,
        action: 'CREATE_SALE',
        module: 'sales',
        recordId: billId,
        before: null,
        after: sale,
        reason: 'Created via /api/v1/sales',
        timestamp: now
      });

      return { statusCode: 201, data: sale };
    }
  });
}
