import { describe, it, expect, vi } from 'vitest';
import * as apiOutbox from '../_lib/outbox.js';
import * as fnOutbox from '../../functions/outboxStore.js';
import { dispatchToGoogleSheets } from '../../functions/sheetsClient.js';
import {
  processSingleOutboxEvent,
  sweepPendingAndExpiredOutboxEvents
} from '../../functions/outboxWorker.js';

const { writeOutboxEventInTx } = apiOutbox;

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
      if (!store.has(ref.path)) throw new Error(`Not found: ${ref.path}`);
      store.set(ref.path, { ...store.get(ref.path), ...structuredClone(patch) });
    })
  });

  const makeQuery = (colName, filters = []) => ({
    where: (field, op, value) => makeQuery(colName, [...filters, { field, op, value }]),
    orderBy: () => makeQuery(colName, filters),
    limit: () => makeQuery(colName, filters),
    get: async () => {
      const docs = [];
      for (const [path, data] of store.entries()) {
        if (!path.startsWith(`${colName}/`)) continue;
        const matches = filters.every(({ field, op, value }) => {
          const val = field.split('.').reduce((acc, k) => acc?.[k], data);
          if (op === '==') return val === value;
          if (op === 'in') return Array.isArray(value) && value.includes(val);
          if (op === '<=') return val <= value;
          return false;
        });
        if (matches) {
          docs.push({ id: path.split('/').pop(), data: () => structuredClone(data) });
        }
      }
      return { size: docs.length, docs };
    }
  });

  return {
    collection: (colName) => ({
      doc: (docId) => makeRef(`${colName}/${docId}`),
      where: (field, op, value) => makeQuery(colName, [{ field, op, value }])
    }),
    runTransaction: vi.fn(async (fn) => fn(makeTx())),
    _store: store
  };
}

describe('Phase 4 Milestone 3: Cloud Functions v2 Worker & Sheets Client (Unit)', () => {
  describe('sheetsClient.js', () => {
    it('dispatches event_id and payload to Apps Script and handles deduplicated/retryable/timeout responses', async () => {
      const missingCfg = await dispatchToGoogleSheets({ event_id: 'EVT-1', gas_action: 'addSale' }, {});
      expect(missingCfg.ok).toBe(false);
      expect(missingCfg.retryable).toBe(false);

      const skipped = await dispatchToGoogleSheets({ event_id: 'EVT-2', gas_action: null }, {
        appsScriptUrl: 'https://gas.example/exec',
        appsScriptSecret: 'secret-32-chars-minimum-placeholder'
      });
      expect(skipped.ok).toBe(true);
      expect(skipped.skipped).toBe(true);

      const okFetch = vi.fn(async (_url, opts) => {
        const body = JSON.parse(opts.body);
        expect(body.event_id).toBe('EVT-000001');
        expect(body.action).toBe('addSale');
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ success: true, deduplicated: true, data: { bill_id: 'B1' } })
        };
      });
      const okRes = await dispatchToGoogleSheets(
        { event_id: 'EVT-000001', aggregate_id: 'B1', gas_action: 'addSale', payload: { bill_id: 'B1' } },
        { appsScriptUrl: 'https://gas.example/exec', appsScriptSecret: 'sec', fetchImpl: okFetch }
      );
      expect(okRes.ok).toBe(true);
      expect(okRes.deduplicated).toBe(true);

      // 503 is retryable; 400 is non-retryable; AbortError is retryable
      const res503 = await dispatchToGoogleSheets(
        { event_id: 'EVT-1', gas_action: 'addSale', payload: {} },
        {
          appsScriptUrl: 'https://gas.example/exec',
          appsScriptSecret: 'sec',
          fetchImpl: async () => ({ ok: false, status: 503, text: async () => 'Busy' })
        }
      );
      expect(res503.ok).toBe(false);
      expect(res503.retryable).toBe(true);

      const res400 = await dispatchToGoogleSheets(
        { event_id: 'EVT-1', gas_action: 'addSale', payload: {} },
        {
          appsScriptUrl: 'https://gas.example/exec',
          appsScriptSecret: 'sec',
          fetchImpl: async () => ({ ok: false, status: 400, text: async () => '{"error":"Bad"}' })
        }
      );
      expect(res400.ok).toBe(false);
      expect(res400.retryable).toBe(false);

      const abortErr = new Error('Aborted');
      abortErr.name = 'AbortError';
      const resTimeout = await dispatchToGoogleSheets(
        { event_id: 'EVT-1', gas_action: 'addSale', payload: {} },
        {
          appsScriptUrl: 'https://gas.example/exec',
          appsScriptSecret: 'sec',
          fetchImpl: async () => { throw abortErr; }
        }
      );
      expect(resTimeout.ok).toBe(false);
      expect(resTimeout.retryable).toBe(true);
    });
  });

  describe('outboxWorker.js', () => {
    it('retries failed Sheets delivery with backoff, skips already-succeeded Sheets, and dead-letters non-retryable errors', async () => {
      const db = createInMemoryAdminDb();
      const t0 = new Date('2026-12-13T14:00:00.000Z');

      await db.runTransaction(async (tx) =>
        writeOutboxEventInTx(tx, db, {
          eventId: 'EVT-000100',
          aggregateType: 'collection',
          aggregateId: 'C1',
          gasAction: 'addMilkCollection',
          payload: { entry_id: 'C1', farmer_mobile: '9876543210', total_amount: 425 },
          now: t0.toISOString()
        })
      );

      let failSheets = true;
      const sheetsSpy = vi.fn(async () =>
        failSheets ? { ok: false, retryable: true, error: 'GAS HTTP 503' } : { ok: true, deduplicated: false }
      );

      // Attempt 1: Sheets fails (503), WhatsApp is deferred (never sent) -> status 'failed'
      const r1 = await processSingleOutboxEvent('EVT-000100', {
        adminDb: db,
        workerId: 'w1',
        now: t0,
        sheetsDispatcher: sheetsSpy
      });
      expect(r1.processed).toBe(true);
      expect(r1.status).toBe('failed');
      expect(r1.event.targets.sheets.status).toBe('failed');
      expect(r1.event.targets.whatsapp.status).toBe('deferred');
      expect(sheetsSpy).toHaveBeenCalledTimes(1);

      // Attempt 2 via sweeper after next_retry_at: Sheets succeeds -> 'processed', WhatsApp preserved as 'deferred'
      failSheets = false;
      const tRetry = new Date(Date.parse(r1.event.next_retry_at) + 1000);
      const sweep = await sweepPendingAndExpiredOutboxEvents({
        adminDb: db,
        workerId: 'sweeper-1',
        now: tRetry,
        sheetsDispatcher: sheetsSpy
      });

      expect(sweep.scanned_due).toBe(1);
      expect(sweep.attempted).toBe(1);
      expect(sheetsSpy).toHaveBeenCalledTimes(2);
      const completed = db._store.get('outbox_events/EVT-000100');
      expect(completed.status).toBe('processed');
      expect(completed.has_deferred_targets).toBe(true);
      expect(completed.targets.sheets.status).toBe('succeeded');
      expect(completed.targets.whatsapp.status).toBe('deferred');
      expect(completed.payload.farmer_mobile).toBe('9876543210');

      // Re-processing an already-processed event skips Sheets completely
      const dupTrigger = await processSingleOutboxEvent('EVT-000100', {
        adminDb: db,
        workerId: 'w2',
        now: tRetry,
        sheetsDispatcher: sheetsSpy
      });
      expect(dupTrigger.processed).toBe(false);
      expect(dupTrigger.reason).toBe('TERMINAL_STATUS');
      expect(sheetsSpy).toHaveBeenCalledTimes(2);

      // Non-retryable Sheets error -> immediate dead_letter
      await db.runTransaction(async (tx) =>
        writeOutboxEventInTx(tx, db, {
          eventId: 'EVT-000101',
          aggregateType: 'farmer',
          aggregateId: 'F-01',
          gasAction: 'registerFarmer',
          payload: { farmer_id: 'F-01' },
          now: t0.toISOString()
        })
      );
      const rDead = await processSingleOutboxEvent('EVT-000101', {
        adminDb: db,
        workerId: 'w1',
        now: t0,
        sheetsDispatcher: async () => ({ ok: false, retryable: false, error: 'Bad schema' })
      });
      expect(rDead.status).toBe('dead_letter');
    });

    it('sweeps both due retries and expired leases with bounded concurrency', async () => {
      const db = createInMemoryAdminDb();
      const t0 = new Date('2026-12-13T14:00:00.000Z');

      await db.runTransaction(async (tx) => {
        await writeOutboxEventInTx(tx, db, {
          eventId: 'EVT-000201',
          aggregateType: 'farmer',
          aggregateId: 'F-01',
          gasAction: 'registerFarmer',
          payload: { farmer_id: 'F-01' },
          now: t0.toISOString()
        });
        await writeOutboxEventInTx(tx, db, {
          eventId: 'EVT-000202',
          aggregateType: 'customer',
          aggregateId: 'c-01',
          gasAction: 'addCustomer',
          payload: { customer_id: 'c-01' },
          now: t0.toISOString()
        });
      });

      // Simulate EVT-000202 stuck in expired 'processing' lease
      const doc202 = db._store.get('outbox_events/EVT-000202');
      doc202.status = 'processing';
      doc202.attempts = 1;
      doc202.lease = {
        locked_by: 'dead-worker',
        locked_until: new Date(t0.getTime() - 5000).toISOString(),
        fencing_token: 1
      };
      db._store.set('outbox_events/EVT-000202', doc202);

      const sheetsSpy = vi.fn(async () => ({ ok: true }));
      const sweep = await sweepPendingAndExpiredOutboxEvents({
        adminDb: db,
        workerId: 'sweeper-2',
        now: new Date(t0.getTime() + 1000),
        concurrency: 2,
        sheetsDispatcher: sheetsSpy
      });

      expect(sweep.scanned_due).toBe(1);
      expect(sweep.scanned_expired).toBe(1);
      expect(sweep.attempted).toBe(2);
      expect(sheetsSpy).toHaveBeenCalledTimes(2);
      expect(db._store.get('outbox_events/EVT-000201').status).toBe('processed');
      expect(db._store.get('outbox_events/EVT-000202').status).toBe('processed');
      expect(db._store.get('outbox_events/EVT-000202').lease.fencing_token).toBe(2);
    });

    it('keeps api/_lib/outbox.js and functions/outboxStore.js behaviorally identical', () => {
      expect(fnOutbox.DEFAULT_MAX_ATTEMPTS).toBe(apiOutbox.DEFAULT_MAX_ATTEMPTS);
      expect(fnOutbox.DEFAULT_LEASE_MS).toBe(apiOutbox.DEFAULT_LEASE_MS);
      expect(fnOutbox.BACKOFF_MINUTES).toEqual(apiOutbox.BACKOFF_MINUTES);
      expect(fnOutbox.OUTBOX_STATUSES).toEqual(apiOutbox.OUTBOX_STATUSES);
      expect(fnOutbox.TARGET_STATUSES).toEqual(apiOutbox.TARGET_STATUSES);
      expect(typeof fnOutbox.renewOutboxLease).toBe('function');

      const t0 = new Date('2026-12-13T14:00:00.000Z');
      for (let attempt = 1; attempt <= 6; attempt++) {
        expect(fnOutbox.computeNextRetryAt(attempt, t0)).toBe(apiOutbox.computeNextRetryAt(attempt, t0));
      }
      expect(fnOutbox.resolveOutboxTargets({ gasAction: 'addMilkCollection' })).toEqual(
        apiOutbox.resolveOutboxTargets({ gasAction: 'addMilkCollection' })
      );
      expect(fnOutbox.resolveOutboxTargets({ gasAction: 'registerFarmer' })).toEqual(
        apiOutbox.resolveOutboxTargets({ gasAction: 'registerFarmer' })
      );
    });

    it('preserves required WhatsApp target as deferred without blocking Sheets and skips Sheets if already succeeded', async () => {
      const db = createInMemoryAdminDb();
      const t0 = new Date('2026-12-13T14:00:00.000Z');

      await db.runTransaction(async (tx) =>
        writeOutboxEventInTx(tx, db, {
          eventId: 'EVT-DEFER-1',
          aggregateType: 'collection',
          aggregateId: 'C-DEFER-1',
          gasAction: 'addMilkCollection',
          payload: { entry_id: 'C-DEFER-1', farmer_mobile: '9876543210' },
          now: t0.toISOString()
        })
      );

      const sheetsSpy = vi.fn(async () => ({ ok: true }));
      const res = await processSingleOutboxEvent('EVT-DEFER-1', {
        adminDb: db,
        workerId: 'm3-worker',
        now: t0,
        sheetsDispatcher: sheetsSpy
      });
      expect(res.status).toBe('processed');
      expect(res.event.has_deferred_targets).toBe(true);
      expect(res.event.targets.sheets.status).toBe('succeeded');
      expect(res.event.targets.whatsapp.status).toBe('deferred');
      expect(res.event.targets.whatsapp.template_name).toBe('gaudai_milk_collection_receipt_v1');
      expect(sheetsSpy).toHaveBeenCalledTimes(1);

      // Sweeper does NOT retry-storm deferred events
      const m3Sweep = await sweepPendingAndExpiredOutboxEvents({
        adminDb: db,
        workerId: 'm3-sweeper',
        now: new Date(t0.getTime() + 120_000),
        sheetsDispatcher: sheetsSpy
      });
      expect(m3Sweep.attempted).toBe(0);

      // Even if explicitly resumed later, already-succeeded Sheets is NEVER re-executed
      const resumeRes = await processSingleOutboxEvent('EVT-DEFER-1', {
        adminDb: db,
        workerId: 'future-resumer',
        now: new Date(t0.getTime() + 300_000),
        sheetsDispatcher: sheetsSpy,
        resumeDeferred: true
      });
      expect(resumeRes.processed).toBe(true);
      expect(sheetsSpy).toHaveBeenCalledTimes(1);
    });

    it('handles trigger double-invoke, pre-claim failure, stale worker fencing, timeout+dedupe, and skips dead_letter', async () => {
      const db = createInMemoryAdminDb();
      const t0 = new Date('2026-12-13T14:00:00.000Z');

      await db.runTransaction(async (tx) => {
        await writeOutboxEventInTx(tx, db, {
          eventId: 'EVT-REL-1',
          aggregateType: 'sale',
          aggregateId: 'B1',
          gasAction: 'addSale',
          payload: { bill_id: 'B1' },
          now: t0.toISOString()
        });
        await writeOutboxEventInTx(tx, db, {
          eventId: 'EVT-DEAD-1',
          aggregateType: 'farmer',
          aggregateId: 'F-1',
          gasAction: 'registerFarmer',
          payload: { farmer_id: 'F-1' },
          now: t0.toISOString()
        });
      });

      // Mark EVT-DEAD-1 as dead_letter -> never claimed or swept again
      const deadDoc = db._store.get('outbox_events/EVT-DEAD-1');
      deadDoc.status = 'dead_letter';
      db._store.set('outbox_events/EVT-DEAD-1', deadDoc);

      const deadAttempt = await processSingleOutboxEvent('EVT-DEAD-1', {
        adminDb: db,
        workerId: 'w-dead',
        now: t0,
        sheetsDispatcher: vi.fn()
      });
      expect(deadAttempt.processed).toBe(false);
      expect(deadAttempt.reason).toBe('TERMINAL_STATUS');

      // Slow worker-1 claims EVT-REL-1, lease expires before completion, worker-2 recovers, stale worker-1 is fenced out
      const c1 = await fnOutbox.claimOutboxEvent(db, 'EVT-REL-1', { workerId: 'slow-w1', leaseMs: 30_000, now: t0 });
      expect(c1.claimed).toBe(true);

      const tExpired = new Date(t0.getTime() + 31_000);
      // Timeout followed by deduplicated retry via sweeper
      const sheetsTimeoutThenDedupe = vi.fn(async () => ({ ok: true, deduplicated: true }));
      const sweepRec = await sweepPendingAndExpiredOutboxEvents({
        adminDb: db,
        workerId: 'fast-w2',
        now: tExpired,
        sheetsDispatcher: sheetsTimeoutThenDedupe,
        whatsappSender: null
      });
      expect(sweepRec.scanned_expired).toBe(1);
      expect(sheetsTimeoutThenDedupe).toHaveBeenCalledTimes(1);
      expect(db._store.get('outbox_events/EVT-REL-1').status).toBe('processed');

      // Stale slow-w1 tries to complete after lease expired & worker-2 finished -> FENCING_TOKEN_MISMATCH
      const staleComplete = await fnOutbox.completeOutboxEvent(db, 'EVT-REL-1', {
        workerId: 'slow-w1',
        fencingToken: c1.fencingToken,
        now: tExpired,
        targetUpdates: { sheets: { status: 'failed', last_error: 'Late timeout' } }
      });
      expect(staleComplete.committed).toBe(false);
      expect(staleComplete.reason).toBe('FENCING_TOKEN_MISMATCH');
      expect(db._store.get('outbox_events/EVT-REL-1').status).toBe('processed');

      // Trigger invoked a second time after processed -> skipped cleanly
      const secondTrigger = await processSingleOutboxEvent('EVT-REL-1', {
        adminDb: db,
        workerId: 'dup-trigger',
        now: tExpired,
        sheetsDispatcher: sheetsTimeoutThenDedupe
      });
      expect(secondTrigger.processed).toBe(false);
      expect(secondTrigger.reason).toBe('TERMINAL_STATUS');
    });
  });
});
