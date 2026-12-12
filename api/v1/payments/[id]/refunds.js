import { ApiError } from '../../../_lib/errors.js';
import { requireMethod, parseNonEmptyString, round2 } from '../../../_lib/validation.js';
import { allocateCountersInTx } from '../../../_lib/counters.js';
import { writeAuditLogInTx } from '../../../_lib/audit.js';
import { writeOutboxEventInTx } from '../../../_lib/outbox.js';
import { extractPathId, runIdempotentMutation } from '../../../_lib/transaction.js';

const VALID_ACTIONS = [
  'initiate',
  'approve',
  'process',
  'confirm',
  'fail',
  'cancel'
];
const VALID_REFUND_METHODS = ['Cash', 'UPI', 'Bank'];
const APPROVAL_ROLES = ['superadmin', 'admin'];

function extractPaymentIdForRefund(req) {
  if (typeof req.query?.id === 'string' && req.query.id.trim()) {
    return decodeURIComponent(req.query.id.trim());
  }
  if (typeof req.url === 'string') {
    const segments = req.url.split('?')[0].split('/').filter(Boolean);
    const refIdx = segments.lastIndexOf('refunds');
    if (refIdx > 0) {
      return decodeURIComponent(segments[refIdx - 1]);
    }
  }
  return extractPathId(req, 'id');
}

function validateRefundAction(body) {
  const action = parseNonEmptyString(body.action, 'action', { maxLength: 40 });
  if (!VALID_ACTIONS.includes(action)) {
    throw new ApiError(
      400,
      'VALIDATION_ERROR',
      `action must be one of: ${VALID_ACTIONS.join(', ')}.`
    );
  }

  let refund_method = null;
  if (body.refund_method !== undefined && body.refund_method !== null && String(body.refund_method).trim() !== '') {
    refund_method = String(body.refund_method).trim();
    if (!VALID_REFUND_METHODS.includes(refund_method)) {
      throw new ApiError(
        400,
        'VALIDATION_ERROR',
        `refund_method must be one of: ${VALID_REFUND_METHODS.join(', ')}.`
      );
    }
  }

  const external_reference = typeof body.external_reference === 'string'
    ? body.external_reference.trim().slice(0, 120)
    : '';
  const failure_reason = typeof body.failure_reason === 'string'
    ? body.failure_reason.trim().slice(0, 300)
    : '';
  const notes = typeof body.notes === 'string' ? body.notes.trim().slice(0, 300) : '';
  const refund_id = typeof body.refund_id === 'string' ? body.refund_id.trim() : '';

  if (action === 'process' && !refund_method) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'refund_method is required for process action.');
  }
  if (action === 'fail' && !failure_reason) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'failure_reason is required for fail action.');
  }

  return {
    action,
    refund_id,
    refund_method,
    external_reference,
    failure_reason,
    notes
  };
}

/**
 * POST /api/v1/payments/:id/refunds
 * Manages the full refund workflow (initiate -> approve -> process -> confirm/fail/cancel).
 */
export default async function handler(req, res, deps = {}) {
  if (!requireMethod(req, res, ['POST'])) return;

  const paymentId = extractPaymentIdForRefund(req);

  return runIdempotentMutation({
    req,
    res,
    deps,
    requiredRoles: ['superadmin', 'admin', 'accountant'],
    endpoint: `/api/v1/payments/${paymentId}/refunds`,
    validateBody: validateRefundAction,
    execute: async ({ tx, adminDb, user, input, now }) => {
      // 1. Read payment + existing refunds for this payment first
      const paymentRef = adminDb.collection('payments').doc(paymentId);
      const refundsQuery = adminDb.collection('refunds').where('payment_id', '==', paymentId);
      const [paymentSnap, refundsSnap] = await Promise.all([
        tx.get(paymentRef),
        tx.get(refundsQuery)
      ]);

      if (!paymentSnap.exists) {
        throw new ApiError(404, 'NOT_FOUND', `Payment "${paymentId}" not found.`);
      }
      const payment = paymentSnap.data();
      const excessAmount = round2(Number(payment.excess_amount) || 0);
      if (excessAmount <= 0) {
        throw new ApiError(422, 'NO_REFUNDABLE_EXCESS', `Payment "${paymentId}" has no excess amount to refund.`);
      }

      const customerRef = adminDb.collection('customers').doc(payment.customer_id);
      const customerSnap = await tx.get(customerRef);
      if (!customerSnap.exists) {
        throw new ApiError(404, 'NOT_FOUND', `Customer "${payment.customer_id}" not found.`);
      }
      const customer = customerSnap.data();

      const existingRefunds = refundsSnap.docs.map(d => d.data());
      const activeRefund = input.refund_id
        ? existingRefunds.find(r => r.refund_id === input.refund_id)
        : existingRefunds.find(r => r.status !== 'Cancelled');

      // 2. Handle `initiate` (creates a new Pending refund if none is active/completed)
      if (input.action === 'initiate') {
        if (activeRefund) {
          throw new ApiError(
            409,
            'REFUND_ALREADY_EXISTS',
            `Payment "${paymentId}" already has refund "${activeRefund.refund_id}" in status "${activeRefund.status}".`
          );
        }

        const currentRefundable = round2(Number(customer.refundable_balance) || 0);
        if (currentRefundable < excessAmount) {
          throw new ApiError(
            422,
            'INSUFFICIENT_REFUNDABLE_BALANCE',
            `Customer refundable_balance (${currentRefundable}) is less than excess (${excessAmount}).`
          );
        }

        const { refunds: [refundId] } = await allocateCountersInTx(tx, adminDb, { refunds: 1 });
        const refund = {
          refund_id: refundId,
          payment_id: paymentId,
          customer_id: payment.customer_id,
          amount: excessAmount,
          status: 'Pending',
          refund_method: input.refund_method || null,
          external_reference: input.external_reference || null,
          notes: input.notes || 'Initiated refund request',
          initiated_by: user.uid,
          approved_by: null,
          confirmed_by: null,
          failure_reason: null,
          created_at: now,
          updated_at: now
        };

        tx.set(adminDb.collection('refunds').doc(refundId), refund);
        writeAuditLogInTx(tx, adminDb, {
          actorUid: user.uid,
          actorRole: user.role,
          action: 'INITIATE_REFUND',
          module: 'refunds',
          recordId: refundId,
          before: null,
          after: refund,
          reason: `Initiated refund for payment ${paymentId}`,
          timestamp: now
        });

        return { statusCode: 201, data: refund };
      }

      // 3. Advance existing refund state machine
      if (!activeRefund) {
        throw new ApiError(
          404,
          'NOT_FOUND',
          `No active refund found for payment "${paymentId}". Use action "initiate" first.`
        );
      }

      const refundRef = adminDb.collection('refunds').doc(activeRefund.refund_id);
      const before = activeRefund;
      const patch = { updated_at: now };

      if (input.action === 'approve') {
        if (!APPROVAL_ROLES.includes(user.role)) {
          throw new ApiError(
            403,
            'FORBIDDEN_APPROVAL',
            'Only admin or superadmin can approve refunds.'
          );
        }
        if (before.status !== 'Pending') {
          throw new ApiError(409, 'INVALID_STATE_TRANSITION', `Cannot approve refund in status "${before.status}".`);
        }
        patch.status = 'Approved';
        patch.approved_by = user.uid;
        patch.approved_at = now;
        if (input.notes) patch.notes = input.notes;
      } else if (input.action === 'process') {
        if (!['Approved', 'Failed'].includes(before.status)) {
          throw new ApiError(409, 'INVALID_STATE_TRANSITION', `Cannot process refund in status "${before.status}".`);
        }
        patch.status = 'Processing';
        patch.refund_method = input.refund_method;
        if (input.external_reference) patch.external_reference = input.external_reference;
        patch.failure_reason = null;
        if (input.notes) patch.notes = input.notes;
      } else if (input.action === 'confirm') {
        if (!['Approved', 'Processing'].includes(before.status)) {
          throw new ApiError(
            409,
            'INVALID_STATE_TRANSITION',
            `Cannot confirm refund in status "${before.status}".`
          );
        }

        if (!before.approved_by) {
          throw new ApiError(
            403,
            'APPROVAL_REQUIRED',
            'Refund must be approved before it can be confirmed.'
          );
        }

        if (before.approved_by === user.uid) {
          throw new ApiError(
            403,
            'SELF_CONFIRMATION_FORBIDDEN',
            'Separation of duties: the user who approved a refund cannot confirm it.'
          );
        }

        const resolvedMethod = input.refund_method || before.refund_method;
        if (!resolvedMethod) {
          throw new ApiError(400, 'VALIDATION_ERROR', 'refund_method is required to confirm a refund.');
        }

        const resolvedRef = input.external_reference || before.external_reference || '';
        if (['UPI', 'Bank'].includes(resolvedMethod) && !resolvedRef) {
          throw new ApiError(
            400,
            'VALIDATION_ERROR',
            `external_reference is required for ${resolvedMethod} refunds.`
          );
        }

        const currentRefundable = round2(Number(customer.refundable_balance) || 0);
        const refundAmt = round2(Number(before.amount) || 0);
        if (currentRefundable < refundAmt) {
          throw new ApiError(
            422,
            'INSUFFICIENT_REFUNDABLE_BALANCE',
            `Customer refundable_balance (${currentRefundable}) is less than refund amount (${refundAmt}).`
          );
        }

        const { outbox_events: [eventId] } = await allocateCountersInTx(tx, adminDb, { outbox_events: 1 });

        patch.status = 'Refunded';
        patch.refund_method = resolvedMethod;
        patch.external_reference = resolvedRef || null;
        patch.confirmed_by = user.uid;
        patch.confirmed_at = now;
        if (input.notes) patch.notes = input.notes;

        const newRefundableBalance = round2(Math.max(0, currentRefundable - refundAmt));
        tx.update(customerRef, {
          refundable_balance: newRefundableBalance,
          updated_at: now,
          updated_by: user.uid
        });

        await writeOutboxEventInTx(tx, adminDb, {
          eventId,
          aggregateType: 'refund',
          aggregateId: before.refund_id,
          gasAction: 'recordRefund',
          payload: {
            ...before,
            ...patch,
            customer_refundable_balance: newRefundableBalance
          },
          now
        });
      } else if (input.action === 'fail') {
        if (before.status !== 'Processing') {
          throw new ApiError(409, 'INVALID_STATE_TRANSITION', `Cannot mark refund as Failed from status "${before.status}".`);
        }
        patch.status = 'Failed';
        patch.failure_reason = input.failure_reason;
        if (input.notes) patch.notes = input.notes;
      } else if (input.action === 'cancel') {
        if (!['Pending', 'Approved', 'Failed'].includes(before.status)) {
          throw new ApiError(409, 'INVALID_STATE_TRANSITION', `Cannot cancel refund in status "${before.status}".`);
        }
        patch.status = 'Cancelled';
        patch.cancelled_by = user.uid;
        patch.cancelled_at = now;
        if (input.notes) patch.notes = input.notes;
      }

      const after = { ...before, ...patch };
      tx.update(refundRef, patch);

      writeAuditLogInTx(tx, adminDb, {
        actorUid: user.uid,
        actorRole: user.role,
        action: `REFUND_${input.action.toUpperCase()}`,
        module: 'refunds',
        recordId: before.refund_id,
        before,
        after,
        reason: input.notes || `Refund transitioned ${before.status} -> ${after.status}`,
        timestamp: now
      });

      return { statusCode: 200, data: after };
    }
  });
}
