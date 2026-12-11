/* global process */
import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import net from 'node:net';
import { initializeApp, getApps } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import collectionsHandler from './collections/index.js';
import collectionDetailHandler from './collections/[id].js';
import payCollectionHandler from './collections/[id]/pay.js';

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

describe.skipIf(!emulatorAvailable)('Phase 3A: Collections Emulator Integration & Concurrency', () => {
  let db;
  let mockAuth;

  beforeAll(() => {
    process.env.FIRESTORE_EMULATOR_HOST = '127.0.0.1:8080';
    const app = getApps().find(a => a.name === 'v1-collections-emu')
      || initializeApp({ projectId: 'gaudai-test-emulator' }, 'v1-collections-emu');
    db = getFirestore(app);

    mockAuth = {
      verifyIdToken: async (token) => {
        if (token === 'staff') return { uid: 'emu_staff', email: 'staff@gaudai.in' };
        if (token === 'accountant') return { uid: 'emu_acct', email: 'acct@gaudai.in' };
        throw new Error('invalid token');
      }
    };
  });

  beforeEach(async () => {
    const cols = [
      'users', 'farmers', 'settings', 'collections',
      'farmer_payments', 'counters', 'idempotency_keys',
      'audit_logs', 'outbox_events'
    ];
    for (const col of cols) {
      const snap = await db.collection(col).get();
      if (!snap.empty) {
        const batch = db.batch();
        snap.docs.forEach(d => batch.delete(d.ref));
        await batch.commit();
      }
    }

    await db.collection('users').doc('emu_staff').set({ role: 'staff', active: true, name: 'Staff' });
    await db.collection('users').doc('emu_acct').set({ role: 'accountant', active: true, name: 'Acct' });
    await db.collection('farmers').doc('F-01').set({
      farmer_id: 'F-01',
      name: 'Suresh',
      milk_type: 'Cow',
      current_due: 0
    });
    await db.collection('settings').doc('general').set({ baseRate: 10.0 });
  });

  it('maintains exact farmer current_due and unique IDs under concurrent collection writes', async () => {
    // 4 concurrent collections: each 10L * 4.0 fat * 10.0 baseRate = 400, paid 100 => due 300 each (total due = 1200)
    const requests = [0, 1, 2, 3].map((i) => {
      const res = createMockRes();
      return collectionsHandler(
        {
          method: 'POST',
          headers: {
            authorization: 'Bearer staff',
            'idempotency-key': `550e8400-e29b-41d4-a716-44665544400${i}`
          },
          body: { farmer_id: 'F-01', date: '2026-12-09', quantity: 10, fat: 4.0, paid_amount: 100 }
        },
        res,
        { auth: mockAuth, db }
      ).then(() => res);
    });

    const responses = await Promise.all(requests);
    responses.forEach(r => expect(r.statusCode).toBe(201));

    const ids = responses.map(r => r.body.data.entry_id).sort();
    expect(ids).toEqual(['E-000001', 'E-000002', 'E-000003', 'E-000004']);

    const farmerSnap = await db.collection('farmers').doc('F-01').get();
    expect(farmerSnap.data().current_due).toBe(1200);
  }, 20000);

  it('prevents double-payment race condition on the same collection entry', async () => {
    // Create 1 collection with due = 600 (20L * 3.0 fat * 10.0 = 600, paid = 0)
    const createRes = createMockRes();
    await collectionsHandler(
      {
        method: 'POST',
        headers: {
          authorization: 'Bearer staff',
          'idempotency-key': '550e8400-e29b-41d4-a716-446655444010'
        },
        body: { farmer_id: 'F-01', date: '2026-12-09', quantity: 20, fat: 3.0, paid_amount: 0 }
      },
      createRes,
      { auth: mockAuth, db }
    );
    expect(createRes.statusCode).toBe(201);

    // Two concurrent payments of 500 each against 600 due -> only ONE can succeed
    const payResults = await Promise.all([1, 2].map((n) => {
      const res = createMockRes();
      return payCollectionHandler(
        {
          method: 'POST',
          headers: {
            authorization: 'Bearer staff',
            'idempotency-key': `550e8400-e29b-41d4-a716-44665544402${n}`
          },
          query: { id: 'E-000001' },
          body: { amount: 500, payment_method: 'Cash' }
        },
        res,
        { auth: mockAuth, db }
      ).then(() => res);
    }));

    const statuses = payResults.map(r => r.statusCode).sort();
    expect(statuses).toEqual([200, 422]);

    const colSnap = await db.collection('collections').doc('E-000001').get();
    expect(colSnap.data().due_amount).toBe(100);
    expect(colSnap.data().paid_amount).toBe(500);

    const farmerSnap = await db.collection('farmers').doc('F-01').get();
    expect(farmerSnap.data().current_due).toBe(100);

    // Verify GET /collections and GET /collections/:id
    const listRes = createMockRes();
    await collectionsHandler(
      { method: 'GET', headers: { authorization: 'Bearer accountant' }, query: { farmerId: 'F-01' } },
      listRes,
      { auth: mockAuth, db }
    );
    expect(listRes.statusCode).toBe(200);
    expect(listRes.body.data).toHaveLength(1);

    const detailRes = createMockRes();
    await collectionDetailHandler(
      { method: 'GET', headers: { authorization: 'Bearer accountant' }, query: { id: 'E-000001' } },
      detailRes,
      { auth: mockAuth, db }
    );
    expect(detailRes.statusCode).toBe(200);
    expect(detailRes.body.data.payments).toHaveLength(1);
  }, 20000);
});
