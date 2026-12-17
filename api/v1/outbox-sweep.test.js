/* global process */
import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import outboxSweepHandler from './internal/outbox-sweep.js';
import { writeOutboxEventInTx, claimOutboxEvent, completeOutboxEvent } from '../_lib/outbox.js';

const SCHEDULER_SECRET = 'scheduler-secret-32-characters-min-1234';
const GAS_URL = 'https://script.google.com/macros/s/test/exec';
const GAS_SECRET = 'apps-script-secret-32-characters-min-5678';

function createMockRes() {
  return {
    statusCode: 200,
    headers: {},
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    setHeader(k, v) {
      this.headers[k] = v;
      return this;
    },
    json(data) {
      this.body = data;
      return this;
    }
  };
}

function createInMemoryAdminDb() {
  const store = new Map();

  const makeRef = (docPath) => ({
    path: docPath,
    id: docPath.split('/').pop()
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

  const makeQuery = (colName, filters = [], limitVal = 100) => ({
    where: (field, op, value) => makeQuery(colName, [...filters, { field, op, value }], limitVal),
    orderBy: () => makeQuery(colName, filters, limitVal),
    limit: (n) => makeQuery(colName, filters, n),
    get: async () => {
      const docs = [];
      for (const [docPath, data] of store.entries()) {
        if (!docPath.startsWith(`${colName}/`)) continue;
        const matches = filters.every(({ field, op, value }) => {
          const val = field.split('.').reduce((acc, k) => acc?.[k], data);
          if (op === '==') return val === value;
          if (op === 'in') return Array.isArray(value) && value.includes(val);
          if (op === '<=') return val <= value;
          return false;
        });
        if (matches) {
          docs.push({ id: docPath.split('/').pop(), data: () => structuredClone(data) });
          if (docs.length >= limitVal) break;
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

function createSchedulerSandbox({
  url = 'https://example.vercel.app/api/v1/internal/outbox-sweep',
  secret = SCHEDULER_SECRET,
  failLock = false,
  fetchImpl = null
} = {}) {
  const source = fs.readFileSync(path.resolve(process.cwd(), 'google-apps-script/Scheduler.gs'), 'utf8');
  const props = new Map();
  if (url !== null) props.set('VERCEL_OUTBOX_SWEEP_URL', url);
  if (secret !== null) props.set('OUTBOX_SCHEDULER_SECRET', secret);

  const triggers = [
    { getHandlerFunction: () => 'dailyMidnightRoutine', id: 'unrelated-1' }
  ];
  const logs = [];
  let lockHeld = false;

  const sandbox = {
    JSON,
    Object,
    String,
    Number,
    Boolean,
    Logger: { log: (msg) => logs.push(String(msg)) },
    PropertiesService: {
      getScriptProperties: () => ({
        getProperty: (k) => (props.has(k) ? props.get(k) : null)
      })
    },
    LockService: {
      getScriptLock: () => ({
        tryLock: () => {
          if (failLock || lockHeld) return false;
          lockHeld = true;
          return true;
        },
        releaseLock: () => {
          lockHeld = false;
        }
      })
    },
    ScriptApp: {
      getProjectTriggers: () => [...triggers],
      deleteTrigger: (t) => {
        const idx = triggers.indexOf(t);
        if (idx !== -1) triggers.splice(idx, 1);
      },
      newTrigger: (fnName) => ({
        timeBased: () => ({
          everyMinutes: (mins) => ({
            create: () => {
              triggers.push({ getHandlerFunction: () => fnName, intervalMinutes: mins });
            }
          })
        })
      })
    },
    UrlFetchApp: {
      fetch: fetchImpl || (() => ({
        getResponseCode: () => 200,
        getContentText: () => JSON.stringify({
          success: true,
          data: { attempted: 1, processed: 1, deferred_whatsapp: 1, retried: 0, dead_lettered: 0 }
        })
      }))
    }
  };

  vm.createContext(sandbox);
  vm.runInContext(source, sandbox);
  return { sandbox, triggers, logs };
}

describe('Phase 4 Milestone 3: Vercel /api/v1/internal/outbox-sweep & Scheduler.gs', () => {
  describe('Endpoint authentication & input validation', () => {
    it('rejects non-POST methods, missing/short server secrets, and invalid caller secrets', async () => {
      const db = createInMemoryAdminDb();

      const getRes = createMockRes();
      await outboxSweepHandler({ method: 'GET', headers: {} }, getRes, { db });
      expect(getRes.statusCode).toBe(405);

      const missingCfgRes = createMockRes();
      await outboxSweepHandler(
        { method: 'POST', headers: { authorization: `Bearer ${SCHEDULER_SECRET}` } },
        missingCfgRes,
        { db, schedulerSecret: 'too-short' }
      );
      expect(missingCfgRes.statusCode).toBe(500);

      const missingAuthRes = createMockRes();
      await outboxSweepHandler(
        { method: 'POST', headers: {} },
        missingAuthRes,
        { db, schedulerSecret: SCHEDULER_SECRET, appsScriptUrl: GAS_URL, appsScriptSecret: GAS_SECRET }
      );
      expect(missingAuthRes.statusCode).toBe(401);

      const wrongAuthRes = createMockRes();
      await outboxSweepHandler(
        { method: 'POST', headers: { authorization: 'Bearer wrong-secret-that-is-32-chars-long!' } },
        wrongAuthRes,
        { db, schedulerSecret: SCHEDULER_SECRET, appsScriptUrl: GAS_URL, appsScriptSecret: GAS_SECRET }
      );
      expect(wrongAuthRes.statusCode).toBe(401);
      expect(JSON.stringify(wrongAuthRes.body)).not.toContain(SCHEDULER_SECRET);
    });

    it('accepts valid Bearer or X-Scheduler-Secret and handles empty outbox cleanly', async () => {
      const db = createInMemoryAdminDb();
      const res = createMockRes();

      await outboxSweepHandler(
        { method: 'POST', headers: { 'x-scheduler-secret': SCHEDULER_SECRET } },
        res,
        { db, schedulerSecret: SCHEDULER_SECRET, appsScriptUrl: GAS_URL, appsScriptSecret: GAS_SECRET }
      );

      expect(res.statusCode).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data).toMatchObject({
        scanned_due: 0,
        scanned_expired: 0,
        attempted: 0,
        processed: 0,
        deferred_whatsapp: 0,
        retried: 0,
        dead_lettered: 0
      });
    });
  });

  describe('Outbox sweep reliability, bounded batches & partial failures', () => {
    it('processes Sheets delivery, preserves deferred WhatsApp, and ignores duplicate scheduler calls', async () => {
      const db = createInMemoryAdminDb();
      const t0 = new Date('2026-12-17T01:00:00.000Z');

      await db.runTransaction(async (tx) =>
        writeOutboxEventInTx(tx, db, {
          eventId: 'EVT-S1',
          aggregateType: 'collection',
          aggregateId: 'C1',
          gasAction: 'addMilkCollection',
          payload: { entry_id: 'C1', farmer_mobile: '9876543210' },
          now: t0.toISOString()
        })
      );

      const sheetsSpy = vi.fn(async () => ({ ok: true, deduplicated: false }));

      const res1 = createMockRes();
      await outboxSweepHandler(
        { method: 'POST', headers: { authorization: `Bearer ${SCHEDULER_SECRET}` } },
        res1,
        {
          db,
          now: t0,
          schedulerSecret: SCHEDULER_SECRET,
          appsScriptUrl: GAS_URL,
          appsScriptSecret: GAS_SECRET,
          sheetsDispatcher: sheetsSpy
        }
      );

      expect(res1.statusCode).toBe(200);
      expect(res1.body.data).toMatchObject({
        attempted: 1,
        processed: 1,
        deferred_whatsapp: 1,
        retried: 0,
        dead_lettered: 0
      });
      expect(sheetsSpy).toHaveBeenCalledTimes(1);

      const stored = db._store.get('outbox_events/EVT-S1');
      expect(stored.status).toBe('processed');
      expect(stored.has_deferred_targets).toBe(true);
      expect(stored.targets.whatsapp.status).toBe('deferred');
      expect(stored.payload.farmer_mobile).toBe('9876543210');

      // Duplicate scheduler request does not re-dispatch
      const res2 = createMockRes();
      await outboxSweepHandler(
        { method: 'POST', headers: { authorization: `Bearer ${SCHEDULER_SECRET}` } },
        res2,
        {
          db,
          now: new Date(t0.getTime() + 1000),
          schedulerSecret: SCHEDULER_SECRET,
          appsScriptUrl: GAS_URL,
          appsScriptSecret: GAS_SECRET,
          sheetsDispatcher: sheetsSpy
        }
      );
      expect(res2.body.data.attempted).toBe(0);
      expect(sheetsSpy).toHaveBeenCalledTimes(1);
    });

    it('recovers ambiguous timeout, retryable 503, non-retryable dead-letter, and partial batch failure', async () => {
      const db = createInMemoryAdminDb();
      const t0 = new Date('2026-12-17T01:00:00.000Z');

      await db.runTransaction(async (tx) => {
        await writeOutboxEventInTx(tx, db, {
          eventId: 'EVT-B1',
          aggregateType: 'sale',
          aggregateId: 'B1',
          gasAction: 'addSale',
          payload: { bill_id: 'B1' },
          now: t0.toISOString()
        });
        await writeOutboxEventInTx(tx, db, {
          eventId: 'EVT-B2',
          aggregateType: 'farmer',
          aggregateId: 'F-01',
          gasAction: 'registerFarmer',
          payload: { farmer_id: 'F-01' },
          now: t0.toISOString()
        });
        await writeOutboxEventInTx(tx, db, {
          eventId: 'EVT-B3',
          aggregateType: 'customer',
          aggregateId: 'c-01',
          gasAction: 'addCustomer',
          payload: { customer_id: 'c-01' },
          now: t0.toISOString()
        });
      });

      // Bounded batch: dueLimit=2 processes only 2 of 3; B1 times out (retryable), B2 non-retryable (dead_letter)
      const dispatcher1 = vi.fn(async (evt) => {
        if (evt.event_id === 'EVT-B1') return { ok: false, retryable: true, error: 'Timed out' };
        if (evt.event_id === 'EVT-B2') return { ok: false, retryable: false, error: 'Invalid payload' };
        return { ok: true };
      });

      const r1 = createMockRes();
      await outboxSweepHandler(
        { method: 'POST', headers: { authorization: `Bearer ${SCHEDULER_SECRET}` }, body: { dueLimit: 2 } },
        r1,
        {
          db,
          now: t0,
          schedulerSecret: SCHEDULER_SECRET,
          appsScriptUrl: GAS_URL,
          appsScriptSecret: GAS_SECRET,
          sheetsDispatcher: dispatcher1
        }
      );

      expect(r1.body.data.attempted).toBe(2);
      expect(r1.body.data.retried).toBe(1);
      expect(r1.body.data.dead_lettered).toBe(1);
      expect(db._store.get('outbox_events/EVT-B1').status).toBe('failed');
      expect(db._store.get('outbox_events/EVT-B2').status).toBe('dead_letter');
      expect(db._store.get('outbox_events/EVT-B3').status).toBe('pending');

      // Second sweep after backoff: B1 recovers via deduplicated=true, B3 succeeds, B2 remains dead_letter
      const tRetry = new Date(Date.parse(db._store.get('outbox_events/EVT-B1').next_retry_at) + 1000);
      const dispatcher2 = vi.fn(async () => ({ ok: true, deduplicated: true }));
      const r2 = createMockRes();
      await outboxSweepHandler(
        { method: 'POST', headers: { authorization: `Bearer ${SCHEDULER_SECRET}` } },
        r2,
        {
          db,
          now: tRetry,
          schedulerSecret: SCHEDULER_SECRET,
          appsScriptUrl: GAS_URL,
          appsScriptSecret: GAS_SECRET,
          sheetsDispatcher: dispatcher2
        }
      );

      expect(r2.body.data.attempted).toBe(2); // B1 + B3 (B2 dead_letter skipped)
      expect(r2.body.data.processed).toBe(2);
      expect(db._store.get('outbox_events/EVT-B1').status).toBe('processed');
      expect(db._store.get('outbox_events/EVT-B3').status).toBe('processed');
      expect(db._store.get('outbox_events/EVT-B2').status).toBe('dead_letter');
    });

    it('recovers expired leases and blocks stale worker fencing tokens across concurrent sweeps', async () => {
      const db = createInMemoryAdminDb();
      const t0 = new Date('2026-12-17T01:00:00.000Z');

      await db.runTransaction(async (tx) =>
        writeOutboxEventInTx(tx, db, {
          eventId: 'EVT-LEASE-1',
          aggregateType: 'sale',
          aggregateId: 'B9',
          gasAction: 'addSale',
          payload: { bill_id: 'B9' },
          now: t0.toISOString()
        })
      );

      const staleClaim = await claimOutboxEvent(db, 'EVT-LEASE-1', {
        workerId: 'old-worker',
        leaseMs: 30_000,
        now: t0
      });
      expect(staleClaim.claimed).toBe(true);

      const tExpired = new Date(t0.getTime() + 31_000);
      const sheetsSpy = vi.fn(async () => ({ ok: true }));

      const res = createMockRes();
      await outboxSweepHandler(
        { method: 'POST', headers: { authorization: `Bearer ${SCHEDULER_SECRET}` } },
        res,
        {
          db,
          now: tExpired,
          schedulerSecret: SCHEDULER_SECRET,
          appsScriptUrl: GAS_URL,
          appsScriptSecret: GAS_SECRET,
          sheetsDispatcher: sheetsSpy
        }
      );

      expect(res.body.data.scanned_expired).toBe(1);
      expect(res.body.data.processed).toBe(1);

      const staleDone = await completeOutboxEvent(db, 'EVT-LEASE-1', {
        workerId: 'old-worker',
        fencingToken: staleClaim.fencingToken,
        now: tExpired,
        targetUpdates: { sheets: { status: 'failed', last_error: 'Stale' } }
      });
      expect(staleDone.committed).toBe(false);
      expect(staleDone.reason).toBe('FENCING_TOKEN_MISMATCH');
      expect(db._store.get('outbox_events/EVT-LEASE-1').status).toBe('processed');
    });
  });

  describe('Google Apps Script Scheduler.gs (VM Sandbox)', () => {
    it('prevents duplicate trigger installation, removes only scheduler triggers, and preserves unrelated triggers', () => {
      const { sandbox, triggers } = createSchedulerSandbox();

      const s1 = sandbox.setupScheduler(5);
      expect(s1.success).toBe(true);
      expect(s1.intervalMinutes).toBe(5);
      expect(triggers.filter((t) => t.getHandlerFunction() === 'runOutboxSweep').length).toBe(1);

      // Calling setupScheduler again replaces instead of duplicating
      const s2 = sandbox.setupScheduler(10);
      expect(s2.removedOldTriggers).toBe(1);
      expect(triggers.filter((t) => t.getHandlerFunction() === 'runOutboxSweep').length).toBe(1);
      expect(triggers.some((t) => t.getHandlerFunction() === 'dailyMidnightRoutine')).toBe(true);

      const rem = sandbox.removeScheduler();
      expect(rem.removed).toBe(1);
      expect(triggers.filter((t) => t.getHandlerFunction() === 'runOutboxSweep').length).toBe(0);
      expect(triggers.some((t) => t.getHandlerFunction() === 'dailyMidnightRoutine')).toBe(true);
    });

    it('prevents overlapping sweeps via LockService, validates config, and never logs secrets', () => {
      const busy = createSchedulerSandbox({ failLock: true });
      const skipped = busy.sandbox.runOutboxSweep();
      expect(skipped.skipped).toBe(true);
      expect(skipped.reason).toBe('LOCK_CONTENTION');

      const badCfg = createSchedulerSandbox({ url: 'http://insecure.example.com', secret: 'short' });
      const errRes = badCfg.sandbox.runOutboxSweep();
      expect(errRes.success).toBe(false);

      const okCtx = createSchedulerSandbox({
        fetchImpl: (_url, opts) => {
          const sent = JSON.parse(opts.payload);
          expect(sent.mode).toBe('health_check');
          return {
            getResponseCode: () => 200,
            getContentText: () => JSON.stringify({
              success: true,
              data: { mode: 'health_check', healthy: true }
            })
          };
        }
      });
      const testConn = okCtx.sandbox.testSchedulerConnection();
      expect(testConn.success).toBe(true);
      expect(testConn.httpStatus).toBe(200);
      expect(testConn.mode).toBe('health_check');
      expect(okCtx.logs.join('\n')).not.toContain(SCHEDULER_SECRET);
    });

    it('health_check mode authenticates without reading/mutating Firestore or dispatching to Sheets', async () => {
      const db = createInMemoryAdminDb();
      const t0 = new Date('2026-12-17T01:00:00.000Z');
      await db.runTransaction(async (tx) =>
        writeOutboxEventInTx(tx, db, {
          eventId: 'EVT-HC-1',
          aggregateType: 'collection',
          aggregateId: 'C1',
          gasAction: 'addMilkCollection',
          payload: { entry_id: 'C1' },
          now: t0.toISOString()
        })
      );

      const sheetsSpy = vi.fn();
      // Unauthenticated health_check is rejected with 401
      const unauthRes = createMockRes();
      await outboxSweepHandler(
        { method: 'POST', headers: {}, body: { mode: 'health_check' } },
        unauthRes,
        { db, schedulerSecret: SCHEDULER_SECRET, appsScriptUrl: GAS_URL, appsScriptSecret: GAS_SECRET, sheetsDispatcher: sheetsSpy }
      );
      expect(unauthRes.statusCode).toBe(401);

      // Authenticated health_check succeeds without touching EVT-HC-1 or calling Sheets
      const okRes = createMockRes();
      await outboxSweepHandler(
        { method: 'POST', headers: { authorization: `Bearer ${SCHEDULER_SECRET}` }, body: { mode: 'health_check' } },
        okRes,
        { db, now: t0, schedulerSecret: SCHEDULER_SECRET, appsScriptUrl: GAS_URL, appsScriptSecret: GAS_SECRET, sheetsDispatcher: sheetsSpy }
      );
      expect(okRes.statusCode).toBe(200);
      expect(okRes.body.data.mode).toBe('health_check');
      expect(okRes.body.data.healthy).toBe(true);
      expect(sheetsSpy).not.toHaveBeenCalled();
      expect(db._store.get('outbox_events/EVT-HC-1').status).toBe('pending');
      expect(db._store.get('outbox_events/EVT-HC-1').attempts).toBe(0);
    });
  });
});
