import { allocateSequenceId } from './counters.js';
import {
  OUTBOX_SCHEMA_VERSION,
  DEFAULT_MAX_ATTEMPTS,
  DEFAULT_LEASE_MS,
  BACKOFF_MINUTES,
  OUTBOX_STATUSES,
  TARGET_STATUSES,
  computeNextRetryAt,
  resolveOutboxTargets,
  claimOutboxEvent,
  renewOutboxLease,
  completeOutboxEvent
} from '../../functions/outboxStore.js';

export {
  OUTBOX_SCHEMA_VERSION,
  DEFAULT_MAX_ATTEMPTS,
  DEFAULT_LEASE_MS,
  BACKOFF_MINUTES,
  OUTBOX_STATUSES,
  TARGET_STATUSES,
  computeNextRetryAt,
  resolveOutboxTargets,
  claimOutboxEvent,
  renewOutboxLease,
  completeOutboxEvent
};

function toIsoString(value) {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'number') return new Date(value).toISOString();
  if (typeof value === 'string' && value.trim()) return value;
  return new Date().toISOString();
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
