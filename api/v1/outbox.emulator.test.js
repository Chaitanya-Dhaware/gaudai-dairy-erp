/* global process */
import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import net from 'node:net';
import { initializeApp, getApps } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import collectionsHandler from './collections/index.js';
import {
  writeOutboxEventInTx,
  claimOutboxEvent,
  renewOutboxLease,
  completeOutboxEvent
} from '../_lib/outbox.js';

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

describe.skipIf(!emulatorAvailable)('Phase 4 Milestone 1: Outbox Emulator Integration & Concurrency', () => {
  let db;
  let mockAuth;

  beforeAll(() => {
    process.env.FIRESTORE_EMULATOR_HOST = '127.0.0.1:8080';
    const app = getApps().find((a) => a.name === 'v1-outbox-emu')
      || initializeApp({ projectId: 'gaudai-test-emulator' }, 'v1-outbox-emu');
    db = getFirestore(app);

    mockAuth = {
      verifyIdToken: async (token) => {
        if (token === 'staff-token') {
          return { uid: 'u-staff', email: 'staff@gaudai.com' };
        }
        throw new Error('Invalid token');
      }
    };
  });

  beforeEach(async () => {
    const cols = ['users', 'farmers', 'collections', 'settings', 'counters', 'idempotency_keys', 'audit_logs', 'outbox_events'];
    for (const col of cols) {
      const snap = await db.collection(col).get();
      if (!snap.empty) {
        const batch = db.batch();
        snap.docs.forEach((d) => batch.delete(d.ref));
        await batch.commit();
      }
    }
  });

  it('creates v2 outbox event atomically via /api/v1/collections and supports concurrent claiming with only 1 winner', async () => {
    await db.collection('users').doc('u-staff').set({ uid: 'u-staff', role: 'staff', active: true });
    await db.collection('settings').doc('general').set({ baseRate: 9 });
    await db.collection('farmers').doc('F-01').set({
      farmer_id: 'F-01',
      name: 'Ramesh',
      mobile: '9876543210',
      current_due: 0
    });

    const res = createMockRes();
    await collectionsHandler(
      {
        method: 'POST',
        headers: {
          authorization: 'Bearer staff-token',
          'idempotency-key': '550e8400-e29b-41d4-a716-446655440999'
        },
        body: {
          farmer_id: 'F-01',
          milk_type: 'Cow',
          shift: 'Morning',
          quantity: 10,
          fat: 5,
          paid_amount: 100
        }
      },
      res,
      { db, auth: mockAuth }
    );

    expect(res.statusCode).toBe(201);

    const outboxSnap = await db.collection('outbox_events').get();
    expect(outboxSnap.size).toBe(1);
    const evt = outboxSnap.docs[0].data();
    expect(evt.schema_version).toBe(2);
    expect(evt.gas_action).toBe('addMilkCollection');
    expect(evt.targets.sheets.required).toBe(true);
    expect(evt.targets.whatsapp.required).toBe(true);
    expect(evt.targets.whatsapp.template_name).toBe('gaudai_milk_collection_receipt_v1');

    // 5 concurrent workers race to claim the same event in real Firestore
    const t0 = new Date(Date.now() + 1000);
    const claims = await Promise.all(
      [1, 2, 3, 4, 5].map((i) =>
        claimOutboxEvent(db, evt.event_id, {
          workerId: `worker-${i}`,
          leaseMs: 60_000,
          now: t0
        })
      )
    );

    const winners = claims.filter((c) => c.claimed);
    const losers = claims.filter((c) => !c.claimed);
    expect(winners.length).toBe(1);
    expect(losers.length).toBe(4);
    expect(winners[0].fencingToken).toBe(1);
  }, 15000);

  it('recovers expired lease, rejects stale fencing token, and completes partial-success retries in real Firestore', async () => {
    const t0 = new Date('2026-12-13T12:00:00.000Z');

    await db.runTransaction(async (tx) =>
      writeOutboxEventInTx(tx, db, {
        eventId: 'EVT-000777',
        aggregateType: 'sale',
        aggregateId: 'B1',
        gasAction: 'addSale',
        payload: { bill_id: 'B1' },
        now: t0.toISOString()
      })
    );

    const claim1 = await claimOutboxEvent(db, 'EVT-000777', {
      workerId: 'worker-1',
      leaseMs: 30_000,
      now: t0
    });
    expect(claim1.claimed).toBe(true);
    expect(claim1.fencingToken).toBe(1);

    // Lease expires after 31s -> worker-2 recovers
    const t1 = new Date(t0.getTime() + 31_000);
    const claim2 = await claimOutboxEvent(db, 'EVT-000777', {
      workerId: 'worker-2',
      leaseMs: 30_000,
      now: t1
    });
    expect(claim2.claimed).toBe(true);
    expect(claim2.wasExpiredLease).toBe(true);
    expect(claim2.fencingToken).toBe(2);

    // Stale worker-1 is blocked from renewing or completing
    const staleRenew = await renewOutboxLease(db, 'EVT-000777', {
      workerId: 'worker-1',
      fencingToken: 1,
      now: t1
    });
    expect(staleRenew.renewed).toBe(false);
    expect(staleRenew.reason).toBe('FENCING_TOKEN_MISMATCH');

    const staleComplete = await completeOutboxEvent(db, 'EVT-000777', {
      workerId: 'worker-1',
      fencingToken: 1,
      now: t1,
      targetUpdates: {
        sheets: { status: 'succeeded' }
      }
    });
    expect(staleComplete.committed).toBe(false);
    expect(staleComplete.reason).toBe('FENCING_TOKEN_MISMATCH');

    // worker-2 records partial failure (Sheets ok, WhatsApp failed)
    const partial = await completeOutboxEvent(db, 'EVT-000777', {
      workerId: 'worker-2',
      fencingToken: 2,
      now: t1,
      targetUpdates: {
        sheets: { status: 'succeeded', attempts: 1, completed_at: t1.toISOString() },
        whatsapp: { status: 'failed', attempts: 1, last_error: 'Timeout' }
      }
    });
    expect(partial.committed).toBe(true);
    expect(partial.event.status).toBe('failed');

    // worker-3 retries after next_retry_at and completes WhatsApp
    const t2 = new Date(Date.parse(partial.event.next_retry_at) + 1000);
    const claim3 = await claimOutboxEvent(db, 'EVT-000777', {
      workerId: 'worker-3',
      now: t2
    });
    expect(claim3.claimed).toBe(true);
    expect(claim3.event.targets.sheets.status).toBe('succeeded');

    const done = await completeOutboxEvent(db, 'EVT-000777', {
      workerId: 'worker-3',
      fencingToken: claim3.fencingToken,
      now: t2,
      targetUpdates: {
        whatsapp: { status: 'succeeded', attempts: 2, message_id: 'wamid.emu.1', completed_at: t2.toISOString() }
      }
    });
    expect(done.committed).toBe(true);
    expect(done.event.status).toBe('processed');
  });
});
