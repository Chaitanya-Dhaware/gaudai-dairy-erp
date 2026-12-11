import { describe, it, expect, vi, beforeEach } from 'vitest';
import collectionsHandler from './collections/index.js';
import collectionDetailHandler from './collections/[id].js';
import payCollectionHandler from './collections/[id]/pay.js';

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

function createInMemoryDb({ users = {}, farmers = {}, settings = {} } = {}) {
  const collections = new Map();
  const ensureCol = (name) => {
    if (!collections.has(name)) collections.set(name, new Map());
    return collections.get(name);
  };

  for (const [k, v] of Object.entries(users)) ensureCol('users').set(k, v);
  for (const [k, v] of Object.entries(farmers)) ensureCol('farmers').set(k, v);
  for (const [k, v] of Object.entries(settings)) ensureCol('settings').set(k, v);

  const makeQuery = (colName, filters = [], orderBys = [], startAfterId = null, limitN = null) => ({
    where(field, op, value) {
      return makeQuery(colName, [...filters, { field, op, value }], orderBys, startAfterId, limitN);
    },
    orderBy(field, dir = 'asc') {
      return makeQuery(colName, filters, [...orderBys, { field, dir }], startAfterId, limitN);
    },
    startAfter(docSnap) {
      return makeQuery(colName, filters, orderBys, docSnap.id, limitN);
    },
    limit(n) {
      return makeQuery(colName, filters, orderBys, startAfterId, n);
    },
    async get() {
      const col = ensureCol(colName);
      let rows = Array.from(col.entries()).map(([id, data]) => ({ id, data }));

      for (const f of filters) {
        if (f.op === '==') rows = rows.filter(r => r.data[f.field] === f.value);
      }

      if (orderBys.length > 0) {
        rows.sort((a, b) => {
          for (const o of orderBys) {
            const va = a.data[o.field] ?? '';
            const vb = b.data[o.field] ?? '';
            if (va < vb) return o.dir === 'desc' ? 1 : -1;
            if (va > vb) return o.dir === 'desc' ? -1 : 1;
          }
          return 0;
        });
      }

      if (startAfterId) {
        const idx = rows.findIndex(r => r.id === startAfterId);
        rows = idx >= 0 ? rows.slice(idx + 1) : [];
      }

      if (typeof limitN === 'number') {
        rows = rows.slice(0, limitN);
      }

      return {
        docs: rows.map(r => ({
          id: r.id,
          exists: true,
          data: () => ({ ...r.data })
        }))
      };
    }
  });

  return {
    _collections: collections,
    collection: (colName) => {
      const base = makeQuery(colName);
      return {
        ...base,
        doc: (docId) => ({
          colName,
          id: docId,
          get: async () => {
            const data = ensureCol(colName).get(docId);
            return {
              id: docId,
              exists: data !== undefined,
              data: () => (data !== undefined ? { ...data } : undefined)
            };
          }
        })
      };
    },
    runTransaction: async (fn) => {
      const staged = new Map();
      const readDoc = (colName, id) => {
        const key = `${colName}/${id}`;
        if (staged.has(key)) return staged.get(key);
        return ensureCol(colName).get(id);
      };

      const tx = {
        get: async (ref) => {
          const data = readDoc(ref.colName, ref.id);
          return {
            id: ref.id,
            exists: data !== undefined,
            data: () => (data !== undefined ? { ...data } : undefined)
          };
        },
        set: (ref, data, opts) => {
          const key = `${ref.colName}/${ref.id}`;
          const prev = readDoc(ref.colName, ref.id);
          staged.set(key, opts?.merge && prev ? { ...prev, ...data } : { ...data });
        },
        update: (ref, patch) => {
          const key = `${ref.colName}/${ref.id}`;
          const prev = readDoc(ref.colName, ref.id) || {};
          staged.set(key, { ...prev, ...patch });
        }
      };

      const result = await fn(tx);
      for (const [key, val] of staged.entries()) {
        const [colName, docId] = key.split('/');
        ensureCol(colName).set(docId, val);
      }
      return result;
    }
  };
}

describe('Phase 3A: Milk Collections & Farmer Payments v1 APIs (Unit)', () => {
  let db;
  let mockAuth;

  beforeEach(() => {
    db = createInMemoryDb({
      users: {
        u_staff: { role: 'staff', active: true, name: 'Staff' },
        u_acct: { role: 'accountant', active: true, name: 'Accountant' },
        u_admin: { role: 'admin', active: true, name: 'Admin' },
        u_inactive: { role: 'staff', active: false, name: 'Inactive' }
      },
      farmers: {
        'F-01': { farmer_id: 'F-01', name: 'Ramesh', milk_type: 'Cow', current_due: 100 }
      },
      settings: {
        general: { baseRate: 9.0 }
      }
    });

    mockAuth = {
      verifyIdToken: vi.fn(async (token) => {
        if (token === 'staff') return { uid: 'u_staff', email: 'staff@gaudai.in' };
        if (token === 'accountant') return { uid: 'u_acct', email: 'acct@gaudai.in' };
        if (token === 'admin') return { uid: 'u_admin', email: 'admin@gaudai.in' };
        if (token === 'inactive') return { uid: 'u_inactive', email: 'old@gaudai.in' };
        throw new Error('invalid token');
      })
    };
  });

  it('calculates rates/totals server-side, updates farmer due atomically, and supports idempotency', async () => {
    const key = '550e8400-e29b-41d4-a716-446655443001';
    const payload = {
      farmer_id: 'F-01',
      date: '2026-12-09',
      milk_type: 'Cow',
      quantity: 20,
      fat: 4.5,
      paid_amount: 310,
      // Client-supplied tampering values MUST be ignored
      calculated_rate: 1,
      total_amount: 10,
      due_amount: 0
    };

    const res = createMockRes();
    await collectionsHandler(
      {
        method: 'POST',
        headers: { authorization: 'Bearer staff', 'idempotency-key': key },
        body: payload
      },
      res,
      { auth: mockAuth, db }
    );

    // Rate = 4.5 * 9.0 = 40.5, Total = 40.5 * 20 = 810, Due = 810 - 310 = 500
    expect(res.statusCode).toBe(201);
    expect(res.body.data.entry_id).toBe('E-000001');
    expect(res.body.data.base_rate_applied).toBe(9.0);
    expect(res.body.data.calculated_rate).toBe(40.5);
    expect(res.body.data.total_amount).toBe(810);
    expect(res.body.data.due_amount).toBe(500);
    expect(res.body.data.status).toBe('Partial');

    // Farmer current_due: 100 + 500 = 600
    expect(db._collections.get('farmers').get('F-01').current_due).toBe(600);
    expect(db._collections.get('outbox_events').size).toBe(1);
    expect(db._collections.get('audit_logs').size).toBe(1);

    // Idempotent replay returns exact same response
    const replay = createMockRes();
    await collectionsHandler(
      {
        method: 'POST',
        headers: { authorization: 'Bearer staff', 'idempotency-key': key },
        body: payload
      },
      replay,
      { auth: mockAuth, db }
    );
    expect(replay.statusCode).toBe(201);
    expect(replay.body.meta.idempotentReplay).toBe(true);
    expect(db._collections.get('collections').size).toBe(1);

    // Payload mismatch -> 409 Conflict
    const conflict = createMockRes();
    await collectionsHandler(
      {
        method: 'POST',
        headers: { authorization: 'Bearer staff', 'idempotency-key': key },
        body: { ...payload, quantity: 25 }
      },
      conflict,
      { auth: mockAuth, db }
    );
    expect(conflict.statusCode).toBe(409);
  });

  it('records partial and full farmer payments and blocks overpayment', async () => {
    const createRes = createMockRes();
    await collectionsHandler(
      {
        method: 'POST',
        headers: {
          authorization: 'Bearer staff',
          'idempotency-key': '550e8400-e29b-41d4-a716-446655443010'
        },
        body: { farmer_id: 'F-01', date: '2026-12-09', quantity: 10, fat: 4.0, paid_amount: 0 }
      },
      createRes,
      { auth: mockAuth, db }
    );
    // Total = 4.0 * 9.0 * 10 = 360; Farmer due = 100 + 360 = 460
    expect(createRes.body.data.total_amount).toBe(360);

    // Partial pay 200
    const pay1 = createMockRes();
    await payCollectionHandler(
      {
        method: 'POST',
        headers: {
          authorization: 'Bearer staff',
          'idempotency-key': '550e8400-e29b-41d4-a716-446655443011'
        },
        query: { id: 'E-000001' },
        body: { amount: 200, payment_method: 'Cash', notes: 'Advance' }
      },
      pay1,
      { auth: mockAuth, db }
    );
    expect(pay1.statusCode).toBe(200);
    expect(pay1.body.data.collection.due_amount).toBe(160);
    expect(pay1.body.data.collection.status).toBe('Partial');
    expect(pay1.body.data.farmer_current_due).toBe(260);

    // Attempt overpayment 200 > 160 -> 422
    const overpay = createMockRes();
    await payCollectionHandler(
      {
        method: 'POST',
        headers: {
          authorization: 'Bearer staff',
          'idempotency-key': '550e8400-e29b-41d4-a716-446655443012'
        },
        query: { id: 'E-000001' },
        body: { amount: 200 }
      },
      overpay,
      { auth: mockAuth, db }
    );
    expect(overpay.statusCode).toBe(422);
    expect(overpay.body.error.code).toBe('OVERPAYMENT_NOT_ALLOWED');

    // Final pay 160 -> Paid
    const pay2 = createMockRes();
    await payCollectionHandler(
      {
        method: 'POST',
        headers: {
          authorization: 'Bearer admin',
          'idempotency-key': '550e8400-e29b-41d4-a716-446655443013'
        },
        query: { id: 'E-000001' },
        body: { amount: 160, payment_method: 'UPI' }
      },
      pay2,
      { auth: mockAuth, db }
    );
    expect(pay2.statusCode).toBe(200);
    expect(pay2.body.data.collection.due_amount).toBe(0);
    expect(pay2.body.data.collection.status).toBe('Paid');
    expect(pay2.body.data.farmer_current_due).toBe(100);

    // Detail endpoint includes both payments
    const detail = createMockRes();
    await collectionDetailHandler(
      { method: 'GET', headers: { authorization: 'Bearer accountant' }, query: { id: 'E-000001' } },
      detail,
      { auth: mockAuth, db }
    );
    expect(detail.statusCode).toBe(200);
    expect(detail.body.data.payments).toHaveLength(2);
  });

  it('enforces role permissions, validation, filtering, and pagination', async () => {
    // Unauthenticated -> 401
    const res401 = createMockRes();
    await collectionsHandler({ method: 'GET', headers: {} }, res401, { auth: mockAuth, db });
    expect(res401.statusCode).toBe(401);

    // Inactive user -> 403
    const resInactive = createMockRes();
    await collectionsHandler(
      { method: 'GET', headers: { authorization: 'Bearer inactive' } },
      resInactive,
      { auth: mockAuth, db }
    );
    expect(resInactive.statusCode).toBe(403);

    // Accountant cannot POST collection or pay -> 403
    const acctCreate = createMockRes();
    await collectionsHandler(
      {
        method: 'POST',
        headers: {
          authorization: 'Bearer accountant',
          'idempotency-key': '550e8400-e29b-41d4-a716-446655443020'
        },
        body: { farmer_id: 'F-01', quantity: 5, fat: 4 }
      },
      acctCreate,
      { auth: mockAuth, db }
    );
    expect(acctCreate.statusCode).toBe(403);

    const acctPay = createMockRes();
    await payCollectionHandler(
      {
        method: 'POST',
        headers: {
          authorization: 'Bearer accountant',
          'idempotency-key': '550e8400-e29b-41d4-a716-446655443021'
        },
        query: { id: 'E-000001' },
        body: { amount: 10 }
      },
      acctPay,
      { auth: mockAuth, db }
    );
    expect(acctPay.statusCode).toBe(403);

    // Create 2 collections on different dates and test pagination + filters
    for (const [idx, date] of ['2026-12-08', '2026-12-09'].entries()) {
      const r = createMockRes();
      await collectionsHandler(
        {
          method: 'POST',
          headers: {
            authorization: 'Bearer staff',
            'idempotency-key': `550e8400-e29b-41d4-a716-44665544303${idx}`
          },
          body: { farmer_id: 'F-01', date, quantity: 10, fat: 4 }
        },
        r,
        { auth: mockAuth, db }
      );
      expect(r.statusCode).toBe(201);
    }

    const page1 = createMockRes();
    await collectionsHandler(
      {
        method: 'GET',
        headers: { authorization: 'Bearer accountant' },
        query: { farmerId: 'F-01', limit: '1' }
      },
      page1,
      { auth: mockAuth, db }
    );
    expect(page1.statusCode).toBe(200);
    expect(page1.body.data).toHaveLength(1);
    expect(page1.body.data[0].date).toBe('2026-12-09');
    expect(page1.body.meta.pagination.hasMore).toBe(true);

    const page2 = createMockRes();
    await collectionsHandler(
      {
        method: 'GET',
        headers: { authorization: 'Bearer accountant' },
        query: { farmerId: 'F-01', limit: '1', cursor: page1.body.meta.pagination.nextCursor }
      },
      page2,
      { auth: mockAuth, db }
    );
    expect(page2.statusCode).toBe(200);
    expect(page2.body.data).toHaveLength(1);
    expect(page2.body.data[0].date).toBe('2026-12-08');
    expect(page2.body.meta.pagination.hasMore).toBe(false);
  });
});
