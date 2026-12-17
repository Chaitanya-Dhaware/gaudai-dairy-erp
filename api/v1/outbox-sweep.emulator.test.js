/* global process */
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import net from 'node:net';
import { initializeApp, getApps } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import outboxSweepHandler from './internal/outbox-sweep.js';
import { writeOutboxEventInTx } from '../_lib/outbox.js';

const SCHEDULER_SECRET = 'emu-scheduler-secret-32-chars-minimum-1234';
const GAS_URL = 'https://script.google.com/macros/s/emu/exec';
const GAS_SECRET = 'emu-gas-secret-32-characters-minimum-5678';

function isPortOpen(host, port, timeoutMs = 400) {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let done = false;
    const finish = (ok) => {
      if (!done) {
        done = true;
        socket.destroy();
        resolve(ok);
      }
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
    socket.connect(port, host);
  });
}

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

const emulatorAvailable = await isPortOpen('127.0.0.1', 8080);

describe.skipIf(!emulatorAvailable)('Phase 4 Milestone 3: Vercel Outbox Sweep Emulator Integration', () => {
  let db;

  beforeAll(() => {
    process.env.FIRESTORE_EMULATOR_HOST = '127.0.0.1:8080';
    const app = getApps().find((a) => a.name === 'v1-outbox-sweep-emu')
      || initializeApp({ projectId: 'gaudai-test-emulator' }, 'v1-outbox-sweep-emu');
    db = getFirestore(app);
  });

  beforeEach(async () => {
    const snap = await db.collection('outbox_events').get();
    if (!snap.empty) {
      const batch = db.batch();
      snap.docs.forEach((d) => batch.delete(d.ref));
      await batch.commit();
    }
  });

  it('prevents duplicate Sheets delivery across concurrent outbox-sweep calls in real Firestore', async () => {
    const t0 = new Date('2026-12-17T02:00:00.000Z');
    await db.runTransaction(async (tx) =>
      writeOutboxEventInTx(tx, db, {
        eventId: 'EVT-SWEEP-EMU-1',
        aggregateType: 'collection',
        aggregateId: 'C1',
        gasAction: 'addMilkCollection',
        payload: { entry_id: 'C1', farmer_mobile: '9876543210' },
        now: t0.toISOString()
      })
    );

    const sheetsSpy = vi.fn(async () => ({ ok: true, deduplicated: false }));
    const reqs = [1, 2, 3].map(() => {
      const res = createMockRes();
      return outboxSweepHandler(
        { method: 'POST', headers: { authorization: `Bearer ${SCHEDULER_SECRET}` } },
        res,
        {
          db,
          now: t0,
          schedulerSecret: SCHEDULER_SECRET,
          appsScriptUrl: GAS_URL,
          appsScriptSecret: GAS_SECRET,
          sheetsDispatcher: sheetsSpy
        }
      ).then(() => res);
    });

    const responses = await Promise.all(reqs);
    responses.forEach((r) => expect(r.statusCode).toBe(200));

    const totalProcessed = responses.reduce((acc, r) => acc + r.body.data.processed, 0);
    expect(totalProcessed).toBe(1);
    expect(sheetsSpy).toHaveBeenCalledTimes(1);

    const stored = (await db.collection('outbox_events').doc('EVT-SWEEP-EMU-1').get()).data();
    expect(stored.status).toBe('processed');
    expect(stored.has_deferred_targets).toBe(true);
    expect(stored.targets.whatsapp.status).toBe('deferred');
  });

  it('recovers expired leases and failed retries via outbox-sweep in real Firestore', async () => {
    const t0 = new Date('2026-12-17T02:00:00.000Z');
    await db.runTransaction(async (tx) =>
      writeOutboxEventInTx(tx, db, {
        eventId: 'EVT-SWEEP-EMU-2',
        aggregateType: 'sale',
        aggregateId: 'B2',
        gasAction: 'addSale',
        payload: { bill_id: 'B2' },
        now: t0.toISOString()
      })
    );

    await db.collection('outbox_events').doc('EVT-SWEEP-EMU-2').update({
      status: 'processing',
      attempts: 1,
      lease: {
        locked_by: 'dead-vercel-worker',
        locked_until: new Date(t0.getTime() - 10_000).toISOString(),
        fencing_token: 1
      }
    });

    let failSheets = true;
    const sheetsSpy = vi.fn(async () =>
      failSheets ? { ok: false, retryable: true, error: 'GAS timeout' } : { ok: true, deduplicated: true }
    );

    const r1 = createMockRes();
    await outboxSweepHandler(
      { method: 'POST', headers: { authorization: `Bearer ${SCHEDULER_SECRET}` } },
      r1,
      {
        db,
        now: t0,
        schedulerSecret: SCHEDULER_SECRET,
        appsScriptUrl: GAS_URL,
        appsScriptSecret: GAS_SECRET,
        sheetsDispatcher: sheetsSpy
      }
    );
    expect(r1.body.data.scanned_expired).toBe(1);
    expect(r1.body.data.retried).toBe(1);

    const mid = (await db.collection('outbox_events').doc('EVT-SWEEP-EMU-2').get()).data();
    expect(mid.status).toBe('failed');

    failSheets = false;
    const tRetry = new Date(Date.parse(mid.next_retry_at) + 1000);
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
        sheetsDispatcher: sheetsSpy
      }
    );
    expect(r2.body.data.scanned_due).toBe(1);
    expect(r2.body.data.processed).toBe(1);

    const done = (await db.collection('outbox_events').doc('EVT-SWEEP-EMU-2').get()).data();
    expect(done.status).toBe('processed');
    expect(done.targets.sheets.deduplicated).toBe(true);
    expect(done.targets.whatsapp.status).toBe('deferred');
  });

  it('health_check mode leaves real Firestore outbox_events untouched and does not dispatch Sheets', async () => {
    const t0 = new Date('2026-12-17T02:00:00.000Z');
    await db.runTransaction(async (tx) =>
      writeOutboxEventInTx(tx, db, {
        eventId: 'EVT-SWEEP-HC-1',
        aggregateType: 'sale',
        aggregateId: 'B99',
        gasAction: 'addSale',
        payload: { bill_id: 'B99' },
        now: t0.toISOString()
      })
    );

    const sheetsSpy = vi.fn();
    const res = createMockRes();
    await outboxSweepHandler(
      { method: 'POST', headers: { authorization: `Bearer ${SCHEDULER_SECRET}` }, body: { mode: 'health_check' } },
      res,
      {
        db,
        now: t0,
        schedulerSecret: SCHEDULER_SECRET,
        appsScriptUrl: GAS_URL,
        appsScriptSecret: GAS_SECRET,
        sheetsDispatcher: sheetsSpy
      }
    );

    expect(res.statusCode).toBe(200);
    expect(res.body.data.mode).toBe('health_check');
    expect(res.body.data.healthy).toBe(true);
    expect(sheetsSpy).not.toHaveBeenCalled();

    const stored = (await db.collection('outbox_events').doc('EVT-SWEEP-HC-1').get()).data();
    expect(stored.status).toBe('pending');
    expect(stored.attempts).toBe(0);
  });
});
