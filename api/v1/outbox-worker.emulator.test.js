/* global process */
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import net from 'node:net';
import { initializeApp, getApps } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { writeOutboxEventInTx } from '../_lib/outbox.js';
import {
  processSingleOutboxEvent,
  sweepPendingAndExpiredOutboxEvents
} from '../../functions/outboxWorker.js';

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

const emulatorAvailable = await isPortOpen('127.0.0.1', 8080);

describe.skipIf(!emulatorAvailable)('Phase 4 Milestone 3: Cloud Functions Worker Emulator Integration', () => {
  let db;

  beforeAll(() => {
    process.env.FIRESTORE_EMULATOR_HOST = '127.0.0.1:8080';
    const app = getApps().find((a) => a.name === 'v1-outbox-worker-emu')
      || initializeApp({ projectId: 'gaudai-test-emulator' }, 'v1-outbox-worker-emu');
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

  it('prevents duplicate Sheets dispatch across 3 concurrent worker invocations and completes event', async () => {
    const t0 = new Date('2026-12-13T14:30:00.000Z');
    await db.runTransaction(async (tx) =>
      writeOutboxEventInTx(tx, db, {
        eventId: 'EVT-EMU-W1',
        aggregateType: 'sale',
        aggregateId: 'B1',
        gasAction: 'addSale',
        payload: { bill_id: 'B1' },
        now: t0.toISOString()
      })
    );

    const sheetsSpy = vi.fn(async () => ({ ok: true, deduplicated: false }));
    const results = await Promise.all(
      ['w-1', 'w-2', 'w-3'].map((workerId) =>
        processSingleOutboxEvent('EVT-EMU-W1', {
          adminDb: db,
          workerId,
          now: t0,
          sheetsDispatcher: sheetsSpy
        })
      )
    );

    const processed = results.filter((r) => r.processed);
    const skipped = results.filter((r) => r.skipped);
    expect(processed.length).toBe(1);
    expect(skipped.length).toBe(2);
    expect(sheetsSpy).toHaveBeenCalledTimes(1);

    const stored = (await db.collection('outbox_events').doc('EVT-EMU-W1').get()).data();
    expect(stored.status).toBe('processed');
    expect(stored.has_deferred_targets).toBe(true);
    expect(stored.targets.sheets.status).toBe('succeeded');
    expect(stored.targets.whatsapp.status).toBe('deferred');
  });

  it('recovers expired lease and failed Sheets retry via sweepPendingAndExpiredOutboxEvents in real Firestore', async () => {
    const t0 = new Date('2026-12-13T14:30:00.000Z');
    await db.runTransaction(async (tx) =>
      writeOutboxEventInTx(tx, db, {
        eventId: 'EVT-EMU-W2',
        aggregateType: 'collection',
        aggregateId: 'C1',
        gasAction: 'addMilkCollection',
        payload: { entry_id: 'C1', farmer_mobile: '9876543210' },
        now: t0.toISOString()
      })
    );

    // Simulate expired processing lease
    await db.collection('outbox_events').doc('EVT-EMU-W2').update({
      status: 'processing',
      attempts: 1,
      lease: {
        locked_by: 'crashed-worker',
        locked_until: new Date(t0.getTime() - 10_000).toISOString(),
        fencing_token: 1
      }
    });

    let failSheets = true;
    const sheetsSpy = vi.fn(async () =>
      failSheets ? { ok: false, retryable: true, error: 'Temporary 503' } : { ok: true, deduplicated: true }
    );

    // Sweep 1: recovers expired lease, Sheets fails -> 'failed', WhatsApp preserved as 'deferred'
    const s1 = await sweepPendingAndExpiredOutboxEvents({
      adminDb: db,
      workerId: 'emu-sweeper-1',
      now: t0,
      sheetsDispatcher: sheetsSpy
    });
    expect(s1.scanned_expired).toBe(1);
    expect(sheetsSpy).toHaveBeenCalledTimes(1);

    const midState = (await db.collection('outbox_events').doc('EVT-EMU-W2').get()).data();
    expect(midState.status).toBe('failed');
    expect(midState.targets.sheets.status).toBe('failed');
    expect(midState.targets.whatsapp.status).toBe('deferred');

    // Sweep 2 after next_retry_at: Sheets succeeds (deduplicated) -> 'processed', WhatsApp remains 'deferred'
    failSheets = false;
    const tRetry = new Date(Date.parse(midState.next_retry_at) + 1000);
    const s2 = await sweepPendingAndExpiredOutboxEvents({
      adminDb: db,
      workerId: 'emu-sweeper-2',
      now: tRetry,
      sheetsDispatcher: sheetsSpy
    });
    expect(s2.scanned_due).toBe(1);
    expect(sheetsSpy).toHaveBeenCalledTimes(2);

    const finalState = (await db.collection('outbox_events').doc('EVT-EMU-W2').get()).data();
    expect(finalState.status).toBe('processed');
    expect(finalState.has_deferred_targets).toBe(true);
    expect(finalState.targets.sheets.status).toBe('succeeded');
    expect(finalState.targets.sheets.deduplicated).toBe(true);
    expect(finalState.targets.whatsapp.status).toBe('deferred');
    expect(finalState.payload.farmer_mobile).toBe('9876543210');
  });
});
