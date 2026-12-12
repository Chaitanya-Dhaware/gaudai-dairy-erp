import { ApiError } from '../../_lib/errors.js';
import { requireMethod } from '../../_lib/validation.js';
import { extractPathId, runAuthorizedQuery } from '../../_lib/transaction.js';

/**
 * GET /api/v1/payments/:id
 * Returns a payment record, its bill allocations, and any linked refund record.
 * Falls back to legacy `sales` payment records (`is_payment_record: true`) if present.
 */
export default async function handler(req, res, deps = {}) {
  if (!requireMethod(req, res, ['GET'])) return;

  return runAuthorizedQuery({
    req,
    res,
    deps,
    requiredRoles: ['superadmin', 'admin', 'accountant', 'staff'],
    execute: async ({ adminDb }) => {
      const paymentId = extractPathId(req, 'id');
      const paymentSnap = await adminDb.collection('payments').doc(paymentId).get();

      let paymentData = null;
      if (paymentSnap.exists) {
        paymentData = paymentSnap.data();
      } else {
        // Legacy compatibility: check `sales` for `is_payment_record: true`
        const legacySnap = await adminDb.collection('sales').doc(paymentId).get();
        if (legacySnap.exists && legacySnap.data()?.is_payment_record === true) {
          const s = legacySnap.data();
          paymentData = {
            payment_id: s.bill_id,
            customer_id: s.customer_id,
            amount: Number(s.paid_amount) || 0,
            date: s.date,
            timestamp: s.timestamp,
            is_legacy: true
          };
        }
      }

      if (!paymentData) {
        throw new ApiError(404, 'NOT_FOUND', `Payment "${paymentId}" not found.`);
      }

      const [allocSnap, refundSnap] = await Promise.all([
        adminDb
          .collection('payment_allocations')
          .where('payment_id', '==', paymentId)
          .orderBy('timestamp', 'asc')
          .get(),
        adminDb
          .collection('refunds')
          .where('payment_id', '==', paymentId)
          .get()
      ]);

      const allocations = allocSnap.docs.map(d => d.data());
      const refunds = refundSnap.docs
        .map(d => d.data())
        .sort((a, b) => (b.created_at || '').localeCompare(a.created_at || ''));

      return {
        data: {
          ...paymentData,
          allocations,
          refund_record: refunds[0] || null,
          refunds
        }
      };
    }
  });
}
