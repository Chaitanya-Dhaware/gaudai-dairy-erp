import { allocateSequenceId } from './counters.js';

export const OUTBOX_SCHEMA_VERSION = 2;
export const DEFAULT_MAX_ATTEMPTS = 6;
export const DEFAULT_LEASE_MS = 60_000;
export const BACKOFF_MINUTES = [1, 2, 5, 15, 30, 60];

export const OUTBOX_STATUSES = Object.freeze([
  'pending',
  'processing',
  'failed',
  'processed',
  'dead_letter'
]);

export const TARGET_STATUSES = Object.freeze([
  'pending',
  'succeeded',
  'failed',
  'skipped'
]);

const WHATSAPP_TEMPLATE_BY_ACTION = Object.freeze({
  addMilkCollection: 'gaudai_milk_collection_receipt_v1',
  addSale: 'gaudai_customer_bill_v1'
});

function toEpochMs(value) {
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number') return value;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? 0 : parsed;
}

function toIsoString(value) {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'number') return new Date(value).toISOString();
  if (typeof value === 'string' && value.trim()) return value;
  return new Date().toISOString();
}

export function computeNextRetryAt(attempts, now = new Date(), overrideDelayMs = null) {
  const nowMs = toEpochMs(now);
  if (typeof overrideDelayMs === 'number' && overrideDelayMs >= 0) {
    return new Date(nowMs + overrideDelayMs).toISOString();
  }
  const idx = Math.min(Math.max(0, (Number(attempts) || 1) - 1), BACKOFF_MINUTES.length - 1);
  const delayMs = BACKOFF_MINUTES[idx] * 60_000;
  return new Date(nowMs + delayMs).toISOString();
}

export function resolveOutboxTargets({ gasAction = null, targets = {} } = {}) {
  const sheetsRequired =
    targets?.sheets?.required !== undefined ? Boolean(targets.sheets.required) : Boolean(gasAction);

  const defaultTemplate = WHATSAPP_TEMPLATE_BY_ACTION[gasAction] || null;
  const whatsappRequired =
    targets?.whatsapp?.required !== undefined
      ? Boolean(targets.whatsapp.required)
      : Boolean(defaultTemplate);

  const templateName =
    targets?.whatsapp?.template_name !== undefined
      ? targets.whatsapp.template_name
      : defaultTemplate;

  return {
    sheets: {
      required: sheetsRequired,
      status: sheetsRequired ? 'pending' : 'skipped',
      attempts: 0,
      last_error: null,
      completed_at: null,
      deduplicated: false,
      ...(targets?.sheets || {})
    },
    whatsapp: {
      required: whatsappRequired,
      template_name: templateName,
      status: whatsappRequired ? 'pending' : 'skipped',
      attempts: 0,
      message_id: null,
      delivery_status: null,
      last_error: null,
      completed_at: null,
      ...(targets?.whatsapp || {})
    }
  };
}

/**
 * Create a transactional outbox event inside an active Firestore transaction.
 * Pass `eventId` (pre-allocated via allocateCountersInTx) when other writes have already occurred.
 */
export async function writeOutboxEventInTx(
  tx,
  adminDb,
  {
    eventId: providedEventId,
    aggregateType,
    aggregateId,
    gasAction = null,
    payload,
    targets,
    maxAttempts = DEFAULT_MAX_ATTEMPTS,
    now = new Date().toISOString()
  }
) {
  const eventId = providedEventId || (await allocateSequenceId(tx, adminDb, 'outbox_events'));
  const nowIso = toIsoString(now);
  const resolvedTargets = resolveOutboxTargets({ gasAction, targets });

  const event = {
    event_id: eventId,
    schema_version: OUTBOX_SCHEMA_VERSION,
    aggregate_type: aggregateType,
    aggregate_id: aggregateId,
    gas_action: gasAction,
    payload,
    status: 'pending',
    attempts: 0,
    max_attempts: maxAttempts,
    next_retry_at: nowIso,
    last_error: null,
    lease: {
      locked_by: null,
      locked_until: null,
      fencing_token: 0
    },
    targets: resolvedTargets,
    created_at: nowIso,
    updated_at: nowIso,
    processed_at: null,
    dead_lettered_at: null
  };

  tx.set(adminDb.collection('outbox_events').doc(eventId), event);
  return event;
}

/**
 * Atomically claim an outbox event for processing with a bounded lease and fencing token.
 * Supports claiming `pending`/`failed` events due for retry and recovering expired `processing` leases.
 */
export async function claimOutboxEvent(
  adminDb,
  eventId,
  { workerId, leaseMs = DEFAULT_LEASE_MS, now = new Date(), ignoreRetrySchedule = false }
) {
  if (!workerId || typeof workerId !== 'string') {
    throw new Error('workerId is required to claim an outbox event.');
  }

  const nowMs = toEpochMs(now);
  const nowIso = new Date(nowMs).toISOString();
  const eventRef = adminDb.collection('outbox_events').doc(eventId);

  return adminDb.runTransaction(async (tx) => {
    const snap = await tx.get(eventRef);
    if (!snap.exists) {
      return { claimed: false, reason: 'NOT_FOUND' };
    }

    const event = snap.data();
    const status = event.status;

    if (status === 'processed' || status === 'dead_letter') {
      return { claimed: false, reason: 'TERMINAL_STATUS', status };
    }

    const maxAttempts = Number(event.max_attempts) || DEFAULT_MAX_ATTEMPTS;
    const currentAttempts = Number(event.attempts) || 0;

    if (status === 'processing') {
      const lockedUntilMs = toEpochMs(event.lease?.locked_until);
      if (event.lease?.locked_until && lockedUntilMs > nowMs) {
        return {
          claimed: false,
          reason: 'ALREADY_LEASED',
          locked_by: event.lease.locked_by,
          locked_until: event.lease.locked_until
        };
      }
    } else if (status === 'pending' || status === 'failed') {
      if (!ignoreRetrySchedule && event.next_retry_at && toEpochMs(event.next_retry_at) > nowMs) {
        return {
          claimed: false,
          reason: 'NOT_DUE',
          next_retry_at: event.next_retry_at
        };
      }
    } else {
      return { claimed: false, reason: 'INVALID_STATUS', status };
    }

    if (currentAttempts >= maxAttempts) {
      return { claimed: false, reason: 'MAX_ATTEMPTS_EXCEEDED', attempts: currentAttempts };
    }

    const nextToken = (Number(event.lease?.fencing_token) || 0) + 1;
    const nextAttempts = currentAttempts + 1;
    const lockedUntilIso = new Date(nowMs + leaseMs).toISOString();
    const wasExpiredLease = status === 'processing';

    const lease = {
      locked_by: workerId,
      locked_until: lockedUntilIso,
      fencing_token: nextToken
    };

    tx.update(eventRef, {
      status: 'processing',
      attempts: nextAttempts,
      lease,
      updated_at: nowIso
    });

    return {
      claimed: true,
      fencingToken: nextToken,
      wasExpiredLease,
      event: {
        ...event,
        status: 'processing',
        attempts: nextAttempts,
        lease,
        updated_at: nowIso
      }
    };
  });
}

/**
 * Renew an active lease only if the caller still owns the current fencing token.
 */
export async function renewOutboxLease(
  adminDb,
  eventId,
  { workerId, fencingToken, leaseMs = DEFAULT_LEASE_MS, now = new Date() }
) {
  const nowMs = toEpochMs(now);
  const nowIso = new Date(nowMs).toISOString();
  const eventRef = adminDb.collection('outbox_events').doc(eventId);

  return adminDb.runTransaction(async (tx) => {
    const snap = await tx.get(eventRef);
    if (!snap.exists) {
      return { renewed: false, reason: 'NOT_FOUND' };
    }

    const event = snap.data();
    if (
      event.status !== 'processing' ||
      event.lease?.locked_by !== workerId ||
      event.lease?.fencing_token !== fencingToken
    ) {
      return {
        renewed: false,
        reason: 'FENCING_TOKEN_MISMATCH',
        current_fencing_token: event.lease?.fencing_token ?? null,
        current_locked_by: event.lease?.locked_by ?? null
      };
    }

    const lockedUntilIso = new Date(nowMs + leaseMs).toISOString();
    const updatedLease = {
      locked_by: workerId,
      locked_until: lockedUntilIso,
      fencing_token: fencingToken
    };

    tx.update(eventRef, {
      lease: updatedLease,
      updated_at: nowIso
    });

    return {
      renewed: true,
      locked_until: lockedUntilIso,
      fencing_token: fencingToken
    };
  });
}

/**
 * Finalize an outbox processing attempt with fencing-token verification and per-target state.
 */
export async function completeOutboxEvent(
  adminDb,
  eventId,
  { workerId, fencingToken, targetUpdates = {}, now = new Date(), retryDelayMs = null }
) {
  const nowMs = toEpochMs(now);
  const nowIso = new Date(nowMs).toISOString();
  const eventRef = adminDb.collection('outbox_events').doc(eventId);

  return adminDb.runTransaction(async (tx) => {
    const snap = await tx.get(eventRef);
    if (!snap.exists) {
      return { committed: false, reason: 'NOT_FOUND' };
    }

    const event = snap.data();
    if (
      event.status !== 'processing' ||
      event.lease?.locked_by !== workerId ||
      event.lease?.fencing_token !== fencingToken
    ) {
      return {
        committed: false,
        reason: 'FENCING_TOKEN_MISMATCH',
        current_status: event.status,
        current_fencing_token: event.lease?.fencing_token ?? null,
        current_locked_by: event.lease?.locked_by ?? null
      };
    }

    const prevTargets = event.targets || resolveOutboxTargets({ gasAction: event.gas_action });
    const { retryable: sheetsRetryable, ...sheetsPatch } = targetUpdates.sheets || {};
    const { retryable: whatsappRetryable, ...whatsappPatch } = targetUpdates.whatsapp || {};

    const mergedTargets = {
      sheets: {
        ...prevTargets.sheets,
        ...sheetsPatch
      },
      whatsapp: {
        ...prevTargets.whatsapp,
        ...whatsappPatch
      }
    };

    const requiredTargets = ['sheets', 'whatsapp'].filter((key) => mergedTargets[key]?.required);
    const allTargetsComplete = requiredTargets.every((key) =>
      ['succeeded', 'skipped'].includes(mergedTargets[key]?.status)
    );

    const nonRetryableFailure =
      (mergedTargets.sheets?.required &&
        mergedTargets.sheets?.status === 'failed' &&
        sheetsRetryable === false) ||
      (mergedTargets.whatsapp?.required &&
        mergedTargets.whatsapp?.status === 'failed' &&
        whatsappRetryable === false);

    const firstError =
      requiredTargets
        .map((key) => (mergedTargets[key]?.status === 'failed' ? mergedTargets[key]?.last_error : null))
        .find(Boolean) || null;

    const maxAttempts = Number(event.max_attempts) || DEFAULT_MAX_ATTEMPTS;
    const attempts = Number(event.attempts) || 1;
    const clearedLease = {
      locked_by: null,
      locked_until: null,
      fencing_token: fencingToken
    };

    let patch;
    if (allTargetsComplete) {
      patch = {
        status: 'processed',
        targets: mergedTargets,
        lease: clearedLease,
        last_error: null,
        processed_at: nowIso,
        updated_at: nowIso
      };
    } else if (nonRetryableFailure || attempts >= maxAttempts) {
      patch = {
        status: 'dead_letter',
        targets: mergedTargets,
        lease: clearedLease,
        last_error: firstError,
        dead_lettered_at: nowIso,
        updated_at: nowIso
      };
    } else {
      patch = {
        status: 'failed',
        targets: mergedTargets,
        lease: clearedLease,
        last_error: firstError,
        next_retry_at: computeNextRetryAt(attempts, nowMs, retryDelayMs),
        updated_at: nowIso
      };
    }

    tx.update(eventRef, patch);

    return {
      committed: true,
      event: {
        ...event,
        ...patch
      }
    };
  });
}
