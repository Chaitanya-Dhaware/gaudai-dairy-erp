/* global process */
import {
  claimOutboxEvent,
  completeOutboxEvent,
  DEFAULT_LEASE_MS
} from './outboxStore.js';
import { dispatchToGoogleSheets } from './sheetsClient.js';

export const DEFAULT_SWEEP_BATCH_LIMIT = 20;
export const DEFAULT_EXPIRED_BATCH_LIMIT = 10;
export const DEFAULT_SWEEP_CONCURRENCY = 3;

export async function processSingleOutboxEvent(
  eventId,
  {
    adminDb,
    workerId = `worker_${process.pid}`,
    leaseMs = DEFAULT_LEASE_MS,
    now = new Date(),
    appsScriptUrl = process.env.APPS_SCRIPT_URL,
    appsScriptSecret = process.env.APPS_SCRIPT_SECRET,
    sheetsTimeoutMs = null,
    sheetsDispatcher = dispatchToGoogleSheets,
    ignoreRetrySchedule = false,
    resumeDeferred = false,
    retryDelayMs = null
  }
) {
  const claim = await claimOutboxEvent(adminDb, eventId, {
    workerId,
    leaseMs,
    now,
    ignoreRetrySchedule,
    resumeDeferred
  });

  if (!claim.claimed) {
    return {
      processed: false,
      skipped: true,
      reason: claim.reason
    };
  }

  const event = claim.event;
  const nowIso = (now instanceof Date ? now : new Date(now)).toISOString();
  const targetUpdates = {};

  // 1. Google Sheets target (skip if already succeeded on an earlier attempt)
  const sheetsTarget = event.targets?.sheets;
  if (sheetsTarget?.required && !['succeeded', 'skipped'].includes(sheetsTarget.status)) {
    const nextSheetsAttempts = (Number(sheetsTarget.attempts) || 0) + 1;
    const sheetsRes = await sheetsDispatcher(event, {
      appsScriptUrl,
      appsScriptSecret,
      ...(typeof sheetsTimeoutMs === 'number' && sheetsTimeoutMs > 0 ? { timeoutMs: sheetsTimeoutMs } : {})
    });

    if (sheetsRes.ok) {
      targetUpdates.sheets = {
        status: 'succeeded',
        attempts: nextSheetsAttempts,
        deduplicated: Boolean(sheetsRes.deduplicated),
        last_error: null,
        completed_at: nowIso
      };
    } else {
      targetUpdates.sheets = {
        status: 'failed',
        attempts: nextSheetsAttempts,
        last_error: sheetsRes.error || 'Google Sheets dispatch failed.',
        retryable: sheetsRes.retryable !== false
      };
    }
  }

  // 2. WhatsApp target (WhatsApp automation is postponed: never dispatch, preserve as 'deferred' without blocking Sheets)
  const waTarget = event.targets?.whatsapp;
  if (waTarget?.required && !['succeeded', 'skipped', 'deferred'].includes(waTarget.status)) {
    targetUpdates.whatsapp = {
      status: 'deferred',
      last_error: 'WhatsApp automation postponed (delivery disabled; payload preserved).',
      deferred_at: nowIso
    };
  }

  const completion = await completeOutboxEvent(adminDb, eventId, {
    workerId,
    fencingToken: claim.fencingToken,
    targetUpdates,
    now,
    retryDelayMs
  });

  if (!completion.committed) {
    return {
      processed: false,
      skipped: true,
      reason: completion.reason
    };
  }

  return {
    processed: true,
    event_id: eventId,
    status: completion.event.status,
    event: completion.event
  };
}

export async function runWithConcurrency(items, concurrency, workerFn) {
  const results = new Array(items.length);
  let cursor = 0;

  async function next() {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await workerFn(items[idx], idx);
    }
  }

  const runners = Array.from({ length: Math.min(concurrency, items.length) }, () => next());
  await Promise.all(runners);
  return results;
}

export async function sweepPendingAndExpiredOutboxEvents({
  adminDb,
  workerId = `sweeper_${process.pid}`,
  now = new Date(),
  dueLimit = DEFAULT_SWEEP_BATCH_LIMIT,
  expiredLimit = DEFAULT_EXPIRED_BATCH_LIMIT,
  concurrency = DEFAULT_SWEEP_CONCURRENCY,
  ...workerOptions
}) {
  const nowIso = (now instanceof Date ? now : new Date(now)).toISOString();

  const dueSnap = await adminDb
    .collection('outbox_events')
    .where('status', 'in', ['pending', 'failed'])
    .where('next_retry_at', '<=', nowIso)
    .orderBy('next_retry_at', 'asc')
    .limit(dueLimit)
    .get();

  const expiredSnap = await adminDb
    .collection('outbox_events')
    .where('status', '==', 'processing')
    .where('lease.locked_until', '<=', nowIso)
    .orderBy('lease.locked_until', 'asc')
    .limit(expiredLimit)
    .get();

  const seenIds = new Set();
  const eventIds = [];
  for (const doc of [...dueSnap.docs, ...expiredSnap.docs]) {
    if (!seenIds.has(doc.id)) {
      seenIds.add(doc.id);
      eventIds.push(doc.id);
    }
  }

  const results = await runWithConcurrency(eventIds, concurrency, (id) =>
    processSingleOutboxEvent(id, {
      adminDb,
      workerId,
      now,
      ...workerOptions
    })
  );

  return {
    scanned_due: dueSnap.size,
    scanned_expired: expiredSnap.size,
    attempted: eventIds.length,
    results
  };
}
