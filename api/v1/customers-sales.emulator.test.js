/* global process */
import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import net from 'node:net';
import { initializeApp, getApps } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import customersHandler from './customers/index.js';
import salesHandler from './sales/index.js';
import saleDetailHandler from './sales/[id].js';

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

describe.skipIf(!emulatorAvailable)('Phase 3B: Customers & Sales Emulator Integration', () => {
  let db;
  let mockAuth;

  beforeAll(() => {
    process.env.FIRESTORE_EMULATOR_HOST = '127.0.0.1:8080';
    const app = getApps().find(a => a.name === 'v1-sales-emu')
      || initializeApp({ projectId: 'gaudai-test-emulator' }, 'v1-sales-emu');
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
      'users', 'customers', 'products', 'sales',
      'payment_allocations', 'counters', 'idempotency_keys',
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
    await db.collection('products').doc('P001').set({
      product_id: 'P001',
      product_name: 'Cow Milk 1L',
      unit_price: 60,
      status: 'Active'
    });
  });

  it('maintains exact customer current_due and unique bill IDs under concurrent sales', async () => {
    const custRes = createMockRes();
    await customersHandler(
      {
        method: 'POST',
        headers: {
          authorization: 'Bearer staff',
          'idempotency-key': '550e8400-e29b-41d4-a716-446655446000'
        },
        body: { shop_name: 'Sai Dairy', owner_name: 'Kiran' }
      },
      custRes,
      { auth: mockAuth, db }
    );
    expect(custRes.statusCode).toBe(201);
    expect(custRes.body.data.customer_id).toBe('c-01');

    // 4 concurrent bills: each 5 * 60 = 300 total, 100 paid => 200 due each (total due = 800)
    const salesResponses = await Promise.all([1, 2, 3, 4].map((i) => {
      const res = createMockRes();
      return salesHandler(
        {
          method: 'POST',
          headers: {
            authorization: 'Bearer staff',
            'idempotency-key': `550e8400-e29b-41d4-a716-44665544600${i}`
          },
          body: {
            customer_id: 'c-01',
            date: '2026-12-11',
            items: [{ product_id: 'P001', quantity: 5 }],
            paid_amount: 100
          }
        },
        res,
        { auth: mockAuth, db }
      ).then(() => res);
    }));

    salesResponses.forEach(r => expect(r.statusCode).toBe(201));
    const billIds = salesResponses.map(r => r.body.data.bill_id).sort();
    expect(billIds).toEqual(['B-000001', 'B-000002', 'B-000003', 'B-000004']);

    const custSnap = await db.collection('customers').doc('c-01').get();
    expect(custSnap.data().current_due).toBe(800);

    const detailRes = createMockRes();
    await saleDetailHandler(
      { method: 'GET', headers: { authorization: 'Bearer accountant' }, query: { id: 'B-000001' } },
      detailRes,
      { auth: mockAuth, db }
    );
    expect(detailRes.statusCode).toBe(200);
    expect(detailRes.body.data.total_amount).toBe(300);
  }, 20000);
});
