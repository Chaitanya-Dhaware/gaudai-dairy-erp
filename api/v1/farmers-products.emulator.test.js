/* global process */
import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import net from 'node:net';
import { initializeApp, getApps } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import farmersHandler from './farmers/index.js';
import farmerDetailHandler from './farmers/[id].js';
import productsHandler from './products/index.js';
import productDetailHandler from './products/[id].js';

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

describe.skipIf(!emulatorAvailable)('Phase 2: Farmers & Products Emulator Integration', () => {
  let db;
  let mockAuth;

  beforeAll(() => {
    process.env.FIRESTORE_EMULATOR_HOST = '127.0.0.1:8080';
    const app = getApps().find(a => a.name === 'v1-emulator-test')
      || initializeApp({ projectId: 'gaudai-test-emulator' }, 'v1-emulator-test');
    db = getFirestore(app);

    mockAuth = {
      verifyIdToken: async (token) => {
        if (token === 'admin') return { uid: 'emu_admin', email: 'admin@gaudai.in' };
        if (token === 'staff') return { uid: 'emu_staff', email: 'staff@gaudai.in' };
        throw new Error('invalid token');
      }
    };
  });

  beforeEach(async () => {
    const cols = ['users', 'farmers', 'products', 'counters', 'idempotency_keys', 'audit_logs', 'outbox_events'];
    for (const col of cols) {
      const snap = await db.collection(col).get();
      if (!snap.empty) {
        const batch = db.batch();
        snap.docs.forEach(d => batch.delete(d.ref));
        await batch.commit();
      }
    }

    await db.collection('users').doc('emu_admin').set({ role: 'admin', active: true, name: 'Admin' });
    await db.collection('users').doc('emu_staff').set({ role: 'staff', active: true, name: 'Staff' });
  });

  it('allocates collision-free sequential farmer IDs under concurrent transactions', async () => {
    const requests = [0, 1, 2, 3, 4].map((i) => {
      const res = createMockRes();
      return farmersHandler(
        {
          method: 'POST',
          headers: {
            authorization: 'Bearer staff',
            'idempotency-key': `550e8400-e29b-41d4-a716-44665544100${i}`
          },
          body: { name: `Concurrent Farmer ${i}`, milk_type: 'Cow' }
        },
        res,
        { auth: mockAuth, db }
      ).then(() => res);
    });

    const responses = await Promise.all(requests);
    responses.forEach(r => expect(r.statusCode).toBe(201));

    const ids = responses.map(r => r.body.data.farmer_id).sort();
    expect(ids).toEqual(['F-01', 'F-02', 'F-03', 'F-04', 'F-05']);

    const farmersSnap = await db.collection('farmers').get();
    expect(farmersSnap.size).toBe(5);
  }, 20000);

  it('persists products, supports PATCH + audit_logs + outbox_events in real Firestore', async () => {
    const createRes = createMockRes();
    await productsHandler(
      {
        method: 'POST',
        headers: {
          authorization: 'Bearer admin',
          'idempotency-key': '550e8400-e29b-41d4-a716-446655442001'
        },
        body: { product_name: 'Ghee 500ml', category: 'Ghee', unit_price: 450 }
      },
      createRes,
      { auth: mockAuth, db }
    );
    expect(createRes.statusCode).toBe(201);
    expect(createRes.body.data.product_id).toBe('P007');

    const patchRes = createMockRes();
    await productDetailHandler(
      {
        method: 'PATCH',
        headers: {
          authorization: 'Bearer admin',
          'idempotency-key': '550e8400-e29b-41d4-a716-446655442002'
        },
        query: { id: 'P007' },
        body: { unit_price: 475 }
      },
      patchRes,
      { auth: mockAuth, db }
    );
    expect(patchRes.statusCode).toBe(200);
    expect(patchRes.body.data.unit_price).toBe(475);

    const auditSnap = await db.collection('audit_logs').get();
    expect(auditSnap.size).toBe(2);

    const outboxSnap = await db.collection('outbox_events').get();
    expect(outboxSnap.size).toBe(2);

    const detailRes = createMockRes();
    await farmerDetailHandler(
      { method: 'GET', headers: { authorization: 'Bearer staff' }, query: { id: 'F-99' } },
      detailRes,
      { auth: mockAuth, db }
    );
    expect(detailRes.statusCode).toBe(404);
  });
});
