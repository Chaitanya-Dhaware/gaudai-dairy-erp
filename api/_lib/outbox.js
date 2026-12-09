import { allocateSequenceId } from './counters.js';

/**
 * Create a transactional outbox event inside an active Firestore transaction.
 * Pass `eventId` (pre-allocated via allocateCountersInTx) when other writes have already occurred.
 */
export async function writeOutboxEventInTx(
  tx,
  adminDb,
  { eventId: providedEventId, aggregateType, aggregateId, gasAction, payload, now = new Date().toISOString() }
) {
  const eventId = providedEventId || (await allocateSequenceId(tx, adminDb, 'outbox_events'));
  const event = {
    event_id: eventId,
    aggregate_type: aggregateType,
    aggregate_id: aggregateId,
    gas_action: gasAction,
    payload,
    status: 'pending',
    attempts: 0,
    next_retry_at: now,
    last_error: null,
    created_at: now,
    processed_at: null
  };
  tx.set(adminDb.collection('outbox_events').doc(eventId), event);
  return event;
}
