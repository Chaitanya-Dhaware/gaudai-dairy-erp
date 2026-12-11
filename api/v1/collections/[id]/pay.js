import { ApiError } from '../../../_lib/errors.js';
import {
  requireMethod,
  parsePositiveNumber,
  round2
} from '../../../_lib/validation.js';
import { allocateCountersInTx } from '../../../_lib/counters.js';
import { writeAuditLogInTx } from '../../../_lib/audit.js';
import { writeOutboxEventInTx } from '../../../_lib/outbox.js';
import { extractPathId, runIdempotentMutation } from '../../../_lib/transaction.js';

const VALID_PAYMENT_METHODS = ['Cash', 'UPI', 'Bank', 'Other'];

function validatePayCollection(body) {
  const amount = round2(parsePositiveNumber(body.amount, 'amount', { max: 1e8 }));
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

  const notes = typeof body.notes === 'string' ? body.notes.trim().slice(0, 300) : '';
  return { amount, payment_method, notes };
}

/**
 * Extract collection :id for /api/v1/collections/:id/pay
 */
function extractCollectionIdForPay(req) {
  if (typeof req.query?.id === 'string' && req.query.id.trim()) {
    return decodeURIComponent(req.query.id.trim());
  }
  if (typeof req.url === 'string') {
    const segments = req.url.split('?')[0].split('/').filter(Boolean);
    const payIdx = segments.lastIndexOf('pay');
    if (payIdx > 0) {
      return decodeURIComponent(segments[payIdx - 1]);
    }
  }
  return extractPathId(req, 'id');
}

/**
 * POST /api/v1/collections/:id/pay
 * Records a farmer payment against an outstanding milk collection entry atomically.
 */
export default async function handler(req, res, deps = {}) {
  if (!requireMethod(req, res, ['POST'])) return;

  const entryId = extractCollectionIdForPay(req);

  return runIdempotentMutation({
    req,
    res,
    deps,
    requiredRoles: ['superadmin', 'admin', 'staff'],
    endpoint: `/api/v1/collections/${entryId}/pay`,
    validateBody: validatePayCollection,
    execute: async ({ tx, adminDb, user, input, now }) => {
      // 1. Read collection first
      const collectionRef = adminDb.collection('collections').doc(entryId);
      const collectionSnap = await tx.get(collectionRef);
      if (!collectionSnap.exists) {
        throw new ApiError(404, 'NOT_FOUND', `Collection entry "${entryId}" not found.`);
      }

      const beforeCollection = collectionSnap.data();
      const currentDue = round2(Number(beforeCollection.due_amount) || 0);

      if (currentDue <= 0) {
        throw new ApiError(422, 'ALREADY_PAID', `Collection entry "${entryId}" has no outstanding due.`);
      }
      if (input.amount > currentDue) {
        throw new ApiError(
          422,
          'OVERPAYMENT_NOT_ALLOWED',
          `Payment amount (${input.amount}) exceeds collection due (${currentDue}).`
        );
      }

      // 2. Read farmer before any writes
      const farmerRef = adminDb.collection('farmers').doc(beforeCollection.farmer_id);
      const farmerSnap = await tx.get(farmerRef);
      if (!farmerSnap.exists) {
        throw new ApiError(404, 'NOT_FOUND', `Farmer "${beforeCollection.farmer_id}" not found.`);
      }
      const farmer = farmerSnap.data();

      // 3. Allocate sequential IDs (reads counters before writing counters)
      const { farmer_payments: [fpayId], outbox_events: [eventId] } = await allocateCountersInTx(tx, adminDb, {
        farmer_payments: 1,
        outbox_events: 1
      });

      const newPaid = round2((Number(beforeCollection.paid_amount) || 0) + input.amount);
      const newDue = round2(Math.max(0, currentDue - input.amount));
      const newStatus = newDue <= 0 ? 'Paid' : 'Partial';
      const newFarmerDue = round2(Math.max(0, (Number(farmer.current_due) || 0) - input.amount));

      const collectionPatch = {
        paid_amount: newPaid,
        due_amount: newDue,
        status: newStatus,
        updated_at: now,
        updated_by: user.uid
      };
      const afterCollection = { ...beforeCollection, ...collectionPatch };

      const paymentRecord = {
        payment_id: fpayId,
        collection_id: entryId,
        farmer_id: beforeCollection.farmer_id,
        amount: input.amount,
        payment_method: input.payment_method,
        notes: input.notes,
        created_by: user.uid,
        timestamp: now
      };

      // 4. Atomic writes
      tx.update(collectionRef, collectionPatch);
      tx.update(farmerRef, {
        current_due: newFarmerDue,
        updated_at: now,
        updated_by: user.uid
      });
      tx.set(adminDb.collection('farmer_payments').doc(fpayId), paymentRecord);

      await writeOutboxEventInTx(tx, adminDb, {
        eventId,
        aggregateType: 'farmer_payment',
        aggregateId: fpayId,
        gasAction: 'markFarmerPaid',
        payload: {
          entry_id: entryId,
          farmer_id: beforeCollection.farmer_id,
          amount: input.amount,
          paid_amount: newPaid,
          due_amount: newDue,
          status: newStatus,
          payment_id: fpayId,
          payment_method: input.payment_method
        },
        now
      });

      writeAuditLogInTx(tx, adminDb, {
        actorUid: user.uid,
        actorRole: user.role,
        action: 'PAY_COLLECTION',
        module: 'collections',
        recordId: entryId,
        before: beforeCollection,
        after: afterCollection,
        reason: `Farmer payment ${fpayId} (${input.amount} via ${input.payment_method})`,
        timestamp: now
      });

      return {
        statusCode: 200,
        data: {
          collection: afterCollection,
          payment: paymentRecord,
          farmer_current_due: newFarmerDue
        }
      };
    }
  });
}
