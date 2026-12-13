import { describe, it, expect, vi } from 'vitest';
import {
  OUTBOX_SCHEMA_VERSION,
  DEFAULT_MAX_ATTEMPTS,
  DEFAULT_LEASE_MS,
  writeOutboxEventInTx,
  claimOutboxEvent,
  renewOutboxLease,
  completeOutboxEvent,
  resolveOutboxTargets,
  computeNextRetryAt
} from '../_lib/outbox.js';

function createInMemoryAdminDb() {
  const store = new Map();

  const makeRef = (path) => ({
    path,
    id: path.split('/').pop()
  });

  const makeTx = () => ({
    get: vi.fn(async (ref) => {
      const data = store.get(ref.path);
      return {
        exists: data !== undefined,
        data: () => (data === undefined ? undefined : structuredClone(data))
      };
    }),
    set: vi.fn((ref, data, opts) => {
      if (opts?.merge && store.has(ref.path)) {
        store.set(ref.path, { ...store.get(ref.path), ...structuredClone(data) });
      } else {
        store.set(ref.path, structuredClone(data));
      }
    }),
    update: vi.fn((ref, patch) => {
      if (!store.has(ref.path)) {
        throw new Error(`Document not found: ${ref.path}`);
      }
      store.set(ref.path, { ...store.get(ref.path), ...structuredClone(patch) });
    })
  });

  const db = {
    collection: (colName) => ({
      doc: (docId) => makeRef(`${colName}/${docId}`)
    }),
    runTransaction: vi.fn(async (fn) => {
      const tx = makeTx();
      return fn(tx);
    }),
    _store: store
  };

  return db;
}

describe('Phase 4 Milestone 1: Outbox Schema & Safe Claiming (Unit)', () => {
  it('writes v2 outbox event atomically with stable ID and default targets', async () => {
    const db = createInMemoryAdminDb();
    const now = '2026-12-13T10:00:00.000Z';

    const event = await db.runTransaction(async (tx) =>
      writeOutboxEventInTx(tx, db, {
        aggregateType: 'collection',
        aggregateId: 'C1765540000001',
        gasAction: 'addMilkCollection',
        payload: { entry_id: 'C1765540000001', farmer_id: 'F-01', total_amount: 425 },
        now
      })
    );

    expect(event.event_id).toBe('EVT-000001');
    expect(event.schema_version).toBe(OUTBOX_SCHEMA_VERSION);
    expect(event.status).toBe('pending');
    expect(event.attempts).toBe(0);
    expect(event.max_attempts).toBe(DEFAULT_MAX_ATTEMPTS);
    expect(event.next_retry_at).toBe(now);
    expect(event.lease).toEqual({
      locked_by: null,
      locked_until: null,
      fencing_token: 0
    });
    expect(event.targets.sheets).toMatchObject({
      required: true,
      status: 'pending',
      attempts: 0,
      deduplicated: false
    });
    expect(event.targets.whatsapp).toMatchObject({
      required: true,
      template_name: 'gaudai_milk_collection_receipt_v1',
      status: 'pending',
      attempts: 0,
      message_id: null
    });

    const stored = db._store.get('outbox_events/EVT-000001');
    expect(stored).toEqual(event);
  });

  it('resolves skipped whatsapp target for non-notification actions and supports explicit overrides', () => {
    const farmerTargets = resolveOutboxTargets({ gasAction: 'registerFarmer' });
    expect(farmerTargets.sheets.required).toBe(true);
    expect(farmerTargets.sheets.status).toBe('pending');
    expect(farmerTargets.whatsapp.required).toBe(false);
    expect(farmerTargets.whatsapp.status).toBe('skipped');
    expect(farmerTargets.whatsapp.template_name).toBeNull();

    const reminderTargets = resolveOutboxTargets({
      gasAction: null,
      targets: {
        whatsapp: {
          required: true,
          template_name: 'gaudai_payment_reminder_v1'
        }
      }
    });
    expect(reminderTargets.sheets.required).toBe(false);
    expect(reminderTargets.sheets.status).toBe('skipped');
    expect(reminderTargets.whatsapp.required).toBe(true);
    expect(reminderTargets.whatsapp.status).toBe('pending');
    expect(reminderTargets.whatsapp.template_name).toBe('gaudai_payment_reminder_v1');
  });

  it('claims pending event, blocks concurrent worker, and recovers expired lease with incremented fencing token', async () => {
    const db = createInMemoryAdminDb();
    const t0 = new Date('2026-12-13T10:00:00.000Z');

    await db.runTransaction(async (tx) =>
      writeOutboxEventInTx(tx, db, {
        eventId: 'EVT-000010',
        aggregateType: 'sale',
        aggregateId: 'B1765540000010',
        gasAction: 'addSale',
        payload: { bill_id: 'B1765540000010' },
        now: t0.toISOString()
      })
    );

    const claim1 = await claimOutboxEvent(db, 'EVT-000010', {
      workerId: 'worker-a',
      leaseMs: DEFAULT_LEASE_MS,
      now: t0
    });
    expect(claim1.claimed).toBe(true);
    expect(claim1.fencingToken).toBe(1);
    expect(claim1.wasExpiredLease).toBe(false);
    expect(claim1.event.attempts).toBe(1);
    expect(claim1.event.lease.locked_by).toBe('worker-a');

    // Concurrent worker while lease is active
    const claim2 = await claimOutboxEvent(db, 'EVT-000010', {
      workerId: 'worker-b',
      leaseMs: DEFAULT_LEASE_MS,
      now: new Date(t0.getTime() + 10_000)
    });
    expect(claim2.claimed).toBe(false);
    expect(claim2.reason).toBe('ALREADY_LEASED');
    expect(claim2.locked_by).toBe('worker-a');

    // Expired lease recovery at t0 + 61s
    const tExpired = new Date(t0.getTime() + 61_000);
    const claim3 = await claimOutboxEvent(db, 'EVT-000010', {
      workerId: 'worker-b',
      leaseMs: DEFAULT_LEASE_MS,
      now: tExpired
    });
    expect(claim3.claimed).toBe(true);
    expect(claim3.fencingToken).toBe(2);
    expect(claim3.wasExpiredLease).toBe(true);
    expect(claim3.event.attempts).toBe(2);
    expect(claim3.event.lease.locked_by).toBe('worker-b');

    // Stale worker-a with fencingToken=1 cannot renew or complete
    const staleRenew = await renewOutboxLease(db, 'EVT-000010', {
      workerId: 'worker-a',
      fencingToken: 1,
      now: tExpired
    });
    expect(staleRenew.renewed).toBe(false);
    expect(staleRenew.reason).toBe('FENCING_TOKEN_MISMATCH');

    const staleComplete = await completeOutboxEvent(db, 'EVT-000010', {
      workerId: 'worker-a',
      fencingToken: 1,
      targetUpdates: {
        sheets: { status: 'succeeded', completed_at: tExpired.toISOString() }
      },
      now: tExpired
    });
    expect(staleComplete.committed).toBe(false);
    expect(staleComplete.reason).toBe('FENCING_TOKEN_MISMATCH');

    // Active worker-b with fencingToken=2 can renew
    const validRenew = await renewOutboxLease(db, 'EVT-000010', {
      workerId: 'worker-b',
      fencingToken: 2,
      leaseMs: 90_000,
      now: tExpired
    });
    expect(validRenew.renewed).toBe(true);
    expect(validRenew.locked_until).toBe(new Date(tExpired.getTime() + 90_000).toISOString());
  });

  it('handles partial success (Sheets ok, WhatsApp fail -> retry -> processed) and dead-lettering', async () => {
    const db = createInMemoryAdminDb();
    const t0 = new Date('2026-12-13T10:00:00.000Z');

    await db.runTransaction(async (tx) =>
      writeOutboxEventInTx(tx, db, {
        eventId: 'EVT-000020',
        aggregateType: 'collection',
        aggregateId: 'C1',
        gasAction: 'addMilkCollection',
        payload: { entry_id: 'C1' },
        maxAttempts: 3,
        now: t0.toISOString()
      })
    );

    // Attempt 1: Sheets succeeds, WhatsApp fails
    const c1 = await claimOutboxEvent(db, 'EVT-000020', { workerId: 'w1', now: t0 });
    const res1 = await completeOutboxEvent(db, 'EVT-000020', {
      workerId: 'w1',
      fencingToken: c1.fencingToken,
      now: t0,
      targetUpdates: {
        sheets: { status: 'succeeded', attempts: 1, completed_at: t0.toISOString() },
        whatsapp: { status: 'failed', attempts: 1, last_error: 'Meta 503' }
      }
    });
    expect(res1.committed).toBe(true);
    expect(res1.event.status).toBe('failed');
    expect(res1.event.targets.sheets.status).toBe('succeeded');
    expect(res1.event.targets.whatsapp.status).toBe('failed');
    expect(res1.event.next_retry_at).toBe(computeNextRetryAt(1, t0));

    // Too early to claim before next_retry_at
    const earlyClaim = await claimOutboxEvent(db, 'EVT-000020', {
      workerId: 'w2',
      now: new Date(t0.getTime() + 5_000)
    });
    expect(earlyClaim.claimed).toBe(false);
    expect(earlyClaim.reason).toBe('NOT_DUE');

    // Attempt 2: after next_retry_at, WhatsApp succeeds -> processed
    const tRetry = new Date(Date.parse(res1.event.next_retry_at) + 1000);
    const c2 = await claimOutboxEvent(db, 'EVT-000020', { workerId: 'w2', now: tRetry });
    expect(c2.claimed).toBe(true);
    expect(c2.event.targets.sheets.status).toBe('succeeded');

    const res2 = await completeOutboxEvent(db, 'EVT-000020', {
      workerId: 'w2',
      fencingToken: c2.fencingToken,
      now: tRetry,
      targetUpdates: {
        whatsapp: {
          status: 'succeeded',
          attempts: 2,
          message_id: 'wamid.12345',
          delivery_status: 'sent',
          last_error: null,
          completed_at: tRetry.toISOString()
        }
      }
    });
    expect(res2.committed).toBe(true);
    expect(res2.event.status).toBe('processed');
    expect(res2.event.processed_at).toBe(tRetry.toISOString());
    expect(res2.event.targets.whatsapp.message_id).toBe('wamid.12345');

    // Non-retryable error immediately dead-letters
    await db.runTransaction(async (tx) =>
      writeOutboxEventInTx(tx, db, {
        eventId: 'EVT-000021',
        aggregateType: 'farmer',
        aggregateId: 'F-01',
        gasAction: 'registerFarmer',
        payload: { farmer_id: 'F-01' },
        now: t0.toISOString()
      })
    );
    const cDead = await claimOutboxEvent(db, 'EVT-000021', { workerId: 'w1', now: t0 });
    const resDead = await completeOutboxEvent(db, 'EVT-000021', {
      workerId: 'w1',
      fencingToken: cDead.fencingToken,
      now: t0,
      targetUpdates: {
        sheets: { status: 'failed', attempts: 1, last_error: 'Bad payload', retryable: false }
      }
    });
    expect(resDead.event.status).toBe('dead_letter');
    expect(resDead.event.dead_lettered_at).toBe(t0.toISOString());
    expect(resDead.event.targets.sheets.retryable).toBeUndefined();
  });
});
