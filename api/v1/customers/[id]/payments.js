import { ApiError } from '../../../_lib/errors.js';
import {
  requireMethod,
  parsePositiveNumber,
  parseDateString,
  round2
} from '../../../_lib/validation.js';
import { allocateCountersInTx } from '../../../_lib/counters.js';
import { writeAuditLogInTx } from '../../../_lib/audit.js';
import { writeOutboxEventInTx } from '../../../_lib/outbox.js';
import { extractPathId, runAuthorizedQuery, runIdempotentMutation } from '../../../_lib/transaction.js';
import { executeCursorQuery } from '../../../_lib/pagination.js';

const VALID_PAYMENT_METHODS = ['Cash', 'UPI', 'Bank', 'Other'];
const MAX_FIFO_BILLS = 100;

function extractCustomerIdForPayments(req) {
  if (typeof req.query?.id === 'string' && req.query.id.trim()) {
    return decodeURIComponent(req.query.id.trim());
  }
  if (typeof req.url === 'string') {
    const segments = req.url.split('?')[0].split('/').filter(Boolean);
    const payIdx = segments.lastIndexOf('payments');
    if (payIdx > 0) {
      return decodeURIComponent(segments[payIdx - 1]);
    }
  }
  return extractPathId(req, 'id');
}

function validateCreatePayment(body) {
  const amount = round2(parsePositiveNumber(body.amount, 'amount', { max: 1e8 }));
  const date = parseDateString(body.date, 'date');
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

  const reference = typeof body.reference === 'string' ? body.reference.trim().slice(0, 120) : '';
  const notes = typeof body.notes === 'string' ? body.notes.trim().slice(0, 300) : '';

  return { amount, date, payment_method, reference, notes };
}

/**
 * GET /api/v1/customers/:id/payments
 * POST /api/v1/customers/:id/payments (FIFO bill allocation + excess refund liability)
 */
export default async function handler(req, res, deps = {}) {
  if (!requireMethod(req, res, ['GET', 'POST'])) return;

  const customerId = extractCustomerIdForPayments(req);

  if (req.method === 'GET') {
    return runAuthorizedQuery({
      req,
      res,
      deps,
      requiredRoles: ['superadmin', 'admin', 'accountant', 'staff'],
      execute: async ({ adminDb }) => {
        const custSnap = await adminDb.collection('customers').doc(customerId).get();
        if (!custSnap.exists) {
          throw new ApiError(404, 'NOT_FOUND', `Customer "${customerId}" not found.`);
        }

        const query = req.query || {};
        const { items, pagination } = await executeCursorQuery({
          collectionRef: adminDb.collection('payments'),
          orderField: 'timestamp',
          orderDirection: 'desc',
          queryParams: query,
          whereClauses: [['customer_id', '==', customerId]]
        });

        if (pagination.nextCursor && items.length > 0) {
          pagination.nextCursor = items[items.length - 1].payment_id || pagination.nextCursor;
        }

        // Preserve compatibility with legacy payment records stored in `sales`
        let legacyPayments = [];
        if (query.includeLegacy === 'true' || !query.cursor) {
          const legacySnap = await adminDb
            .collection('sales')
            .where('customer_id', '==', customerId)
            .where('is_payment_record', '==', true)
            .limit(50)
            .get();
          legacyPayments = legacySnap.docs
            .map(d => d.data())
            .map(s => ({
              payment_id: s.bill_id,
              customer_id: s.customer_id,
              amount: Number(s.paid_amount) || 0,
              date: s.date,
              timestamp: s.timestamp,
              is_legacy: true
            }))
            .sort((a, b) => (b.timestamp || '').localeCompare(a.timestamp || ''));
        }

        return {
          data: items,
          meta: {
            pagination,
            legacy_payments: legacyPayments
          }
        };
      }
    });
  }

  return runIdempotentMutation({
    req,
    res,
    deps,
    requiredRoles: ['superadmin', 'admin', 'accountant', 'staff'],
    endpoint: `/api/v1/customers/${customerId}/payments`,
    validateBody: validateCreatePayment,
    execute: async ({ tx, adminDb, user, input, now }) => {
      // 1. All reads MUST happen before any writes
      const customerRef = adminDb.collection('customers').doc(customerId);
      const outstandingQuery = adminDb
        .collection('sales')
        .where('customer_id', '==', customerId)
        .where('status', 'in', ['Pending', 'Partial'])
        .orderBy('date', 'asc')
        .orderBy('timestamp', 'asc')
        .limit(MAX_FIFO_BILLS);

      const [customerSnap, billsSnap] = await Promise.all([
        tx.get(customerRef),
        tx.get(outstandingQuery)
      ]);

      if (!customerSnap.exists) {
        throw new ApiError(404, 'NOT_FOUND', `Customer "${customerId}" not found.`);
      }

      const customer = customerSnap.data();

      // 2. Plan FIFO allocation in memory (oldest date, then oldest timestamp)
      const pendingBills = billsSnap.docs
        .map(d => ({ ref: adminDb.collection('sales').doc(d.id), data: d.data() }))
        .filter(b => !b.data.is_payment_record && round2(Number(b.data.due_amount) || 0) > 0)
        .sort((a, b) => {
          const dateCmp = (a.data.date || '').localeCompare(b.data.date || '');
          if (dateCmp !== 0) return dateCmp;
          return (a.data.timestamp || '').localeCompare(b.data.timestamp || '');
        });

      let remainingPayment = input.amount;
      const allocationPlans = [];

      for (const bill of pendingBills) {
        if (remainingPayment <= 0) break;
        const dueBefore = round2(Number(bill.data.due_amount) || 0);
        const applied = round2(Math.min(dueBefore, remainingPayment));
        if (applied <= 0) continue;

        const newPaid = round2((Number(bill.data.paid_amount) || 0) + applied);
        const dueAfter = round2(Math.max(0, dueBefore - applied));
        const newStatus = dueAfter <= 0 ? 'Paid' : 'Partial';

        allocationPlans.push({
          billRef: bill.ref,
          billId: bill.data.bill_id,
          appliedAmount: applied,
          dueBefore,
          dueAfter,
          newPaid,
          newStatus
        });

        remainingPayment = round2(remainingPayment - applied);
      }

      if (billsSnap.docs.length === MAX_FIFO_BILLS && remainingPayment > 0) {
        throw new ApiError(
          422,
          'TOO_MANY_OUTSTANDING_BILLS',
          `Customer has ${MAX_FIFO_BILLS}+ outstanding bills. Please split the payment into smaller batches.`
        );
      }

      const appliedAmount = round2(input.amount - remainingPayment);
      const excessAmount = round2(remainingPayment);

      // 3. Allocate all required sequential IDs in one counter pass
      const counterRequests = {
        payments: 1,
        outbox_events: 1
      };
      if (allocationPlans.length > 0) {
        counterRequests.payment_allocations = allocationPlans.length;
      }
      if (excessAmount > 0) {
        counterRequests.refunds = 1;
      }

      const allocatedIds = await allocateCountersInTx(tx, adminDb, counterRequests);
      const paymentId = allocatedIds.payments[0];
      const eventId = allocatedIds.outbox_events[0];
      const allocIds = allocatedIds.payment_allocations || [];
      const refundId = excessAmount > 0 ? allocatedIds.refunds[0] : null;

      // 4. Atomic writes
      const allocations = [];
      for (let i = 0; i < allocationPlans.length; i++) {
        const plan = allocationPlans[i];
        const allocId = allocIds[i];

        tx.update(plan.billRef, {
          paid_amount: plan.newPaid,
          due_amount: plan.dueAfter,
          status: plan.newStatus,
          updated_at: now,
          updated_by: user.uid
        });

        const allocRecord = {
          allocation_id: allocId,
          payment_id: paymentId,
          customer_id: customerId,
          bill_id: plan.billId,
          applied_amount: plan.appliedAmount,
          bill_due_before: plan.dueBefore,
          bill_due_after: plan.dueAfter,
          new_bill_status: plan.newStatus,
          timestamp: now
        };
        tx.set(adminDb.collection('payment_allocations').doc(allocId), allocRecord);
        allocations.push(allocRecord);
      }

      const paymentRecord = {
        payment_id: paymentId,
        customer_id: customerId,
        amount: input.amount,
        applied_amount: appliedAmount,
        excess_amount: excessAmount,
        payment_method: input.payment_method,
        reference: input.reference,
        notes: input.notes,
        date: input.date,
        created_by: user.uid,
        timestamp: now
      };
      tx.set(adminDb.collection('payments').doc(paymentId), paymentRecord);

      let refundRecord = null;
      if (excessAmount > 0 && refundId) {
        refundRecord = {
          refund_id: refundId,
          payment_id: paymentId,
          customer_id: customerId,
          amount: excessAmount,
          status: 'Pending',
          refund_method: null,
          external_reference: null,
          notes: 'Excess customer payment awaiting refund',
          initiated_by: user.uid,
          approved_by: null,
          confirmed_by: null,
          failure_reason: null,
          created_at: now,
          updated_at: now
        };
        tx.set(adminDb.collection('refunds').doc(refundId), refundRecord);
      }

      const newCustomerDue = round2(Math.max(0, (Number(customer.current_due) || 0) - appliedAmount));
      const newRefundableBalance = round2((Number(customer.refundable_balance) || 0) + excessAmount);

      tx.update(customerRef, {
        current_due: newCustomerDue,
        refundable_balance: newRefundableBalance,
        updated_at: now,
        updated_by: user.uid
      });

      await writeOutboxEventInTx(tx, adminDb, {
        eventId,
        aggregateType: 'customer_payment',
        aggregateId: paymentId,
        gasAction: 'recordPayment',
        payload: {
          ...paymentRecord,
          shop_name: customer.shop_name || '',
          customer_mobile: customer.mobile || '',
          allocations,
          refund_id: refundId
        },
        now
      });

      writeAuditLogInTx(tx, adminDb, {
        actorUid: user.uid,
        actorRole: user.role,
        action: 'CREATE_CUSTOMER_PAYMENT',
        module: 'payments',
        recordId: paymentId,
        before: {
          current_due: Number(customer.current_due) || 0,
          refundable_balance: Number(customer.refundable_balance) || 0
        },
        after: {
          payment: paymentRecord,
          current_due: newCustomerDue,
          refundable_balance: newRefundableBalance,
          refund_id: refundId
        },
        reason: excessAmount > 0
          ? `FIFO payment ${paymentId} with ${excessAmount} excess recorded as Pending refund ${refundId}`
          : `FIFO payment ${paymentId} allocated across ${allocations.length} bill(s)`,
        timestamp: now
      });

      return {
        statusCode: 201,
        data: {
          ...paymentRecord,
          allocations,
          refund_record: refundRecord,
          customer_summary: {
            current_due: newCustomerDue,
            refundable_balance: newRefundableBalance
          }
        }
      };
    }
  });
}
