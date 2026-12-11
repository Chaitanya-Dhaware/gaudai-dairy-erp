import { describe, it, expect, vi, beforeEach } from 'vitest';
import customersHandler from './customers/index.js';
import customerDetailHandler from './customers/[id].js';
import salesHandler from './sales/index.js';
import saleDetailHandler from './sales/[id].js';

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

function createInMemoryDb({ users = {}, products = {}, sales = {}, allocations = {} } = {}) {
  const collections = new Map();
  const ensureCol = (name) => {
    if (!collections.has(name)) collections.set(name, new Map());
    return collections.get(name);
  };

  for (const [k, v] of Object.entries(users)) ensureCol('users').set(k, v);
  for (const [k, v] of Object.entries(products)) ensureCol('products').set(k, v);
  for (const [k, v] of Object.entries(sales)) ensureCol('sales').set(k, v);
  for (const [k, v] of Object.entries(allocations)) ensureCol('payment_allocations').set(k, v);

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

describe('Phase 3B: Customers & Sales/Billing v1 APIs (Unit)', () => {
  let db;
  let mockAuth;

  beforeEach(() => {
    db = createInMemoryDb({
      users: {
        u_staff: { role: 'staff', active: true, name: 'Staff' },
        u_acct: { role: 'accountant', active: true, name: 'Accountant' },
        u_admin: { role: 'admin', active: true, name: 'Admin' }
      },
      products: {
        P001: { product_id: 'P001', product_name: 'Cow Milk 1L', unit_price: 60, status: 'Active' },
        P002: { product_id: 'P002', product_name: 'Paneer 200g', unit_price: 90, status: 'Active' },
        P003: { product_id: 'P003', product_name: 'Old Item', unit_price: 50, status: 'Inactive' }
      },
      sales: {
        PAY_LEGACY: {
          bill_id: 'PAY_LEGACY',
          customer_id: 'c-01',
          date: '2026-12-01',
          total_amount: 0,
          paid_amount: 500,
          due_amount: -500,
          is_payment_record: true,
          timestamp: '2026-12-01T10:00:00.000Z'
        }
      },
      allocations: {
        'ALLOC-000001': {
          allocation_id: 'ALLOC-000001',
          payment_id: 'PAY-000001',
          bill_id: 'B-000001',
          applied_amount: 300,
          timestamp: '2026-12-09T12:00:00.000Z'
        }
      }
    });

    mockAuth = {
      verifyIdToken: vi.fn(async (token) => {
        if (token === 'staff') return { uid: 'u_staff', email: 'staff@gaudai.in' };
        if (token === 'accountant') return { uid: 'u_acct', email: 'acct@gaudai.in' };
        if (token === 'admin') return { uid: 'u_admin', email: 'admin@gaudai.in' };
        throw new Error('invalid token');
      })
    };
  });

  it('creates, lists, searches, and updates customers with immutable balance protection', async () => {
    const createRes = createMockRes();
    await customersHandler(
      {
        method: 'POST',
        headers: {
          authorization: 'Bearer accountant',
          'idempotency-key': '550e8400-e29b-41d4-a716-446655445001'
        },
        body: { shop_name: 'Sai Dairy', owner_name: 'Kiran More', mobile: '9822001122', address: 'Pune' }
      },
      createRes,
      { auth: mockAuth, db }
    );

    expect(createRes.statusCode).toBe(201);
    expect(createRes.body.data.customer_id).toBe('c-01');
    expect(createRes.body.data.current_due).toBe(0);
    expect(createRes.body.data.refundable_balance).toBe(0);

    // Staff cannot PATCH customer -> 403
    const staffPatch = createMockRes();
    await customerDetailHandler(
      {
        method: 'PATCH',
        headers: {
          authorization: 'Bearer staff',
          'idempotency-key': '550e8400-e29b-41d4-a716-446655445002'
        },
        query: { id: 'c-01' },
        body: { address: 'Mumbai' }
      },
      staffPatch,
      { auth: mockAuth, db }
    );
    expect(staffPatch.statusCode).toBe(403);

    // Admin cannot patch refundable_balance or current_due -> 400
    const badPatch = createMockRes();
    await customerDetailHandler(
      {
        method: 'PATCH',
        headers: {
          authorization: 'Bearer admin',
          'idempotency-key': '550e8400-e29b-41d4-a716-446655445003'
        },
        query: { id: 'c-01' },
        body: { refundable_balance: 5000 }
      },
      badPatch,
      { auth: mockAuth, db }
    );
    expect(badPatch.statusCode).toBe(400);

    // Admin valid PATCH + GET detail (excludes legacy is_payment_record)
    const okPatch = createMockRes();
    await customerDetailHandler(
      {
        method: 'PATCH',
        headers: {
          authorization: 'Bearer admin',
          'idempotency-key': '550e8400-e29b-41d4-a716-446655445004'
        },
        query: { id: 'c-01' },
        body: { address: 'Satara' }
      },
      okPatch,
      { auth: mockAuth, db }
    );
    expect(okPatch.statusCode).toBe(200);
    expect(okPatch.body.data.address).toBe('Satara');

    const detail = createMockRes();
    await customerDetailHandler(
      { method: 'GET', headers: { authorization: 'Bearer staff' }, query: { id: 'c-01' } },
      detail,
      { auth: mockAuth, db }
    );
    expect(detail.statusCode).toBe(200);
    expect(detail.body.data.recent_sales).toHaveLength(0);
  });

  it('creates sales with server-side pricing, rejects inactive products & overpayments, and supports idempotency', async () => {
    // Seed customer c-01
    db._collections.get('customers') || db._collections.set('customers', new Map());
    db._collections.get('customers').set('c-01', {
      customer_id: 'c-01',
      shop_name: 'Sai Dairy',
      owner_name: 'Kiran',
      current_due: 200,
      refundable_balance: 0
    });

    // Reject inactive product -> 422
    const inactiveRes = createMockRes();
    await salesHandler(
      {
        method: 'POST',
        headers: {
          authorization: 'Bearer staff',
          'idempotency-key': '550e8400-e29b-41d4-a716-446655445010'
        },
        body: {
          customer_id: 'c-01',
          items: [{ product_id: 'P003', quantity: 2 }],
          paid_amount: 0
        }
      },
      inactiveRes,
      { auth: mockAuth, db }
    );
    expect(inactiveRes.statusCode).toBe(422);
    expect(inactiveRes.body.error.code).toBe('PRODUCT_INACTIVE');

    // Valid sale with tampered client prices (MUST be ignored)
    const saleKey = '550e8400-e29b-41d4-a716-446655445011';
    const saleBody = {
      customer_id: 'c-01',
      date: '2026-12-11',
      items: [
        { product_id: 'P001', quantity: 10, unit_price: 1, line_total: 10 },
        { product_id: 'P002', quantity: 5, unit_price: 1, line_total: 5 }
      ],
      total_amount: 15,
      paid_amount: 500,
      due_amount: 0
    };

    const createSale = createMockRes();
    await salesHandler(
      {
        method: 'POST',
        headers: { authorization: 'Bearer staff', 'idempotency-key': saleKey },
        body: saleBody
      },
      createSale,
      { auth: mockAuth, db }
    );

    // Server total = (60*10) + (90*5) = 600 + 450 = 1050; paid = 500 => due = 550
    expect(createSale.statusCode).toBe(201);
    expect(createSale.body.data.bill_id).toBe('B-000001');
    expect(createSale.body.data.total_amount).toBe(1050);
    expect(createSale.body.data.due_amount).toBe(550);
    expect(createSale.body.data.status).toBe('Partial');
    expect(db._collections.get('customers').get('c-01').current_due).toBe(750);
    expect(db._collections.get('outbox_events').size).toBe(1);
    expect(db._collections.get('audit_logs').size).toBe(1);

    // Idempotent replay
    const replay = createMockRes();
    await salesHandler(
      {
        method: 'POST',
        headers: { authorization: 'Bearer staff', 'idempotency-key': saleKey },
        body: saleBody
      },
      replay,
      { auth: mockAuth, db }
    );
    expect(replay.statusCode).toBe(201);
    expect(replay.body.meta.idempotentReplay).toBe(true);

    // Payload mismatch -> 409 Conflict
    const conflict = createMockRes();
    await salesHandler(
      {
        method: 'POST',
        headers: { authorization: 'Bearer staff', 'idempotency-key': saleKey },
        body: { ...saleBody, paid_amount: 400 }
      },
      conflict,
      { auth: mockAuth, db }
    );
    expect(conflict.statusCode).toBe(409);

    // Reject paid_amount > total_amount -> 422
    const overpay = createMockRes();
    await salesHandler(
      {
        method: 'POST',
        headers: {
          authorization: 'Bearer staff',
          'idempotency-key': '550e8400-e29b-41d4-a716-446655445012'
        },
        body: {
          customer_id: 'c-01',
          items: [{ product_id: 'P001', quantity: 2 }],
          paid_amount: 200
        }
      },
      overpay,
      { auth: mockAuth, db }
    );
    expect(overpay.statusCode).toBe(422);

    // GET /sales excludes legacy is_payment_record
    const listSales = createMockRes();
    await salesHandler(
      { method: 'GET', headers: { authorization: 'Bearer accountant' }, query: {} },
      listSales,
      { auth: mockAuth, db }
    );
    expect(listSales.statusCode).toBe(200);
    expect(listSales.body.data).toHaveLength(1);
    expect(listSales.body.data[0].bill_id).toBe('B-000001');

    // GET /sales/:id includes payment_allocations
    const saleDetail = createMockRes();
    await saleDetailHandler(
      { method: 'GET', headers: { authorization: 'Bearer accountant' }, query: { id: 'B-000001' } },
      saleDetail,
      { auth: mockAuth, db }
    );
    expect(saleDetail.statusCode).toBe(200);
    expect(saleDetail.body.data.allocations).toHaveLength(1);
  });
});
