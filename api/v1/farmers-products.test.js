import { describe, it, expect, vi, beforeEach } from 'vitest';
import farmersHandler from './farmers/index.js';
import farmerDetailHandler from './farmers/[id].js';
import productsHandler from './products/index.js';
import productDetailHandler from './products/[id].js';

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

function createInMemoryDb(initialUsers = {}) {
  const collections = new Map();
  const ensureCol = (name) => {
    if (!collections.has(name)) collections.set(name, new Map());
    return collections.get(name);
  };

  const usersCol = ensureCol('users');
  for (const [uid, data] of Object.entries(initialUsers)) {
    usersCol.set(uid, data);
  }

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
        if (f.op === '==') {
          rows = rows.filter(r => r.data[f.field] === f.value);
        }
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

  const db = {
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
          if (opts?.merge && prev) {
            staged.set(key, { ...prev, ...data });
          } else {
            staged.set(key, { ...data });
          }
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

  return db;
}

describe('Phase 2: Farmers & Products v1 APIs (Unit)', () => {
  let mockAuth;
  let db;

  beforeEach(() => {
    db = createInMemoryDb({
      u_staff: { role: 'staff', active: true, name: 'Staff User' },
      u_acct: { role: 'accountant', active: true, name: 'Accountant User' },
      u_admin: { role: 'admin', active: true, name: 'Admin User' }
    });

    mockAuth = {
      verifyIdToken: vi.fn(async (token) => {
        if (token === 'staff') return { uid: 'u_staff', email: 'staff@gaudai.in' };
        if (token === 'accountant') return { uid: 'u_acct', email: 'acct@gaudai.in' };
        if (token === 'admin') return { uid: 'u_admin', email: 'admin@gaudai.in' };
        throw new Error('invalid');
      })
    };
  });

  describe('Farmers API', () => {
    it('creates farmer with sequential ID, audit log, outbox event, and idempotency replay', async () => {
      const key = '550e8400-e29b-41d4-a716-446655440001';
      const payload = {
        name: 'Suresh Shinde',
        name_mr: 'सुरेश शिंदे',
        mobile: '9876543210',
        address: 'Shirur',
        milk_type: 'Cow'
      };

      const res1 = createMockRes();
      await farmersHandler(
        {
          method: 'POST',
          headers: { authorization: 'Bearer staff', 'idempotency-key': key },
          body: payload
        },
        res1,
        { auth: mockAuth, db }
      );

      expect(res1.statusCode).toBe(201);
      expect(res1.body.data.farmer_id).toBe('F-01');
      expect(res1.body.data.current_due).toBe(0);
      expect(db._collections.get('audit_logs').size).toBe(1);
      expect(db._collections.get('outbox_events').size).toBe(1);

      // Replay with same key & payload -> returns same F-01 without incrementing counter
      const res2 = createMockRes();
      await farmersHandler(
        {
          method: 'POST',
          headers: { authorization: 'Bearer staff', 'idempotency-key': key },
          body: payload
        },
        res2,
        { auth: mockAuth, db }
      );

      expect(res2.statusCode).toBe(201);
      expect(res2.body.data.farmer_id).toBe('F-01');
      expect(res2.body.meta.idempotentReplay).toBe(true);
      expect(db._collections.get('farmers').size).toBe(1);

      // Reuse same key with different payload -> 409 Conflict
      const res409 = createMockRes();
      await farmersHandler(
        {
          method: 'POST',
          headers: { authorization: 'Bearer staff', 'idempotency-key': key },
          body: { ...payload, name: 'Different Name' }
        },
        res409,
        { auth: mockAuth, db }
      );
      expect(res409.statusCode).toBe(409);
      expect(res409.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    });

    it('enforces role permissions and supports pagination & detail/patch', async () => {
      // Accountant cannot create farmer
      const res403 = createMockRes();
      await farmersHandler(
        {
          method: 'POST',
          headers: {
            authorization: 'Bearer accountant',
            'idempotency-key': '550e8400-e29b-41d4-a716-446655440002'
          },
          body: { name: 'Blocked' }
        },
        res403,
        { auth: mockAuth, db }
      );
      expect(res403.statusCode).toBe(403);

      // Create 2 farmers as staff
      for (const [idx, name] of ['Farmer A', 'Farmer B'].entries()) {
        const r = createMockRes();
        await farmersHandler(
          {
            method: 'POST',
            headers: {
              authorization: 'Bearer staff',
              'idempotency-key': `550e8400-e29b-41d4-a716-44665544001${idx}`
            },
            body: { name, milk_type: idx === 0 ? 'Cow' : 'Buffalo' }
          },
          r,
          { auth: mockAuth, db }
        );
        expect(r.statusCode).toBe(201);
      }

      // Paginated list (limit=1)
      const list1 = createMockRes();
      await farmersHandler(
        { method: 'GET', headers: { authorization: 'Bearer accountant' }, query: { limit: '1' } },
        list1,
        { auth: mockAuth, db }
      );
      expect(list1.statusCode).toBe(200);
      expect(list1.body.data).toHaveLength(1);
      expect(list1.body.data[0].farmer_id).toBe('F-01');
      expect(list1.body.meta.pagination.hasMore).toBe(true);
      expect(list1.body.meta.pagination.nextCursor).toBe('F-01');

      // Second page
      const list2 = createMockRes();
      await farmersHandler(
        { method: 'GET', headers: { authorization: 'Bearer accountant' }, query: { limit: '1', cursor: 'F-01' } },
        list2,
        { auth: mockAuth, db }
      );
      expect(list2.body.data[0].farmer_id).toBe('F-02');
      expect(list2.body.meta.pagination.hasMore).toBe(false);

      // Staff cannot PATCH farmer
      const patch403 = createMockRes();
      await farmerDetailHandler(
        {
          method: 'PATCH',
          headers: {
            authorization: 'Bearer staff',
            'idempotency-key': '550e8400-e29b-41d4-a716-446655440020'
          },
          query: { id: 'F-01' },
          body: { address: 'New Address' }
        },
        patch403,
        { auth: mockAuth, db }
      );
      expect(patch403.statusCode).toBe(403);

      // Admin cannot patch current_due directly
      const patchImmutable = createMockRes();
      await farmerDetailHandler(
        {
          method: 'PATCH',
          headers: {
            authorization: 'Bearer admin',
            'idempotency-key': '550e8400-e29b-41d4-a716-446655440021'
          },
          query: { id: 'F-01' },
          body: { current_due: 9999 }
        },
        patchImmutable,
        { auth: mockAuth, db }
      );
      expect(patchImmutable.statusCode).toBe(400);

      // Admin valid PATCH + GET detail
      const patchOk = createMockRes();
      await farmerDetailHandler(
        {
          method: 'PATCH',
          headers: {
            authorization: 'Bearer admin',
            'idempotency-key': '550e8400-e29b-41d4-a716-446655440022'
          },
          query: { id: 'F-01' },
          body: { address: 'Baramati' }
        },
        patchOk,
        { auth: mockAuth, db }
      );
      expect(patchOk.statusCode).toBe(200);
      expect(patchOk.body.data.address).toBe('Baramati');

      const detailRes = createMockRes();
      await farmerDetailHandler(
        { method: 'GET', headers: { authorization: 'Bearer staff' }, query: { id: 'F-01' } },
        detailRes,
        { auth: mockAuth, db }
      );
      expect(detailRes.statusCode).toBe(200);
      expect(detailRes.body.data.address).toBe('Baramati');
    });
  });

  describe('Products API', () => {
    it('creates, lists, and updates products with admin-only mutations', async () => {
      // Staff cannot create product
      const staffRes = createMockRes();
      await productsHandler(
        {
          method: 'POST',
          headers: {
            authorization: 'Bearer staff',
            'idempotency-key': '550e8400-e29b-41d4-a716-446655440030'
          },
          body: { product_name: 'Cow Milk 1L', unit_price: 60 }
        },
        staffRes,
        { auth: mockAuth, db }
      );
      expect(staffRes.statusCode).toBe(403);

      // Admin creates product -> P007 (initialSeq: 6)
      const createRes = createMockRes();
      await productsHandler(
        {
          method: 'POST',
          headers: {
            authorization: 'Bearer admin',
            'idempotency-key': '550e8400-e29b-41d4-a716-446655440031'
          },
          body: { product_name: 'Paneer 200g', category: 'Dairy', unit_price: 90.5 }
        },
        createRes,
        { auth: mockAuth, db }
      );
      expect(createRes.statusCode).toBe(201);
      expect(createRes.body.data.product_id).toBe('P007');
      expect(createRes.body.data.unit_price).toBe(90.5);
      expect(createRes.body.data.status).toBe('Active');

      // Staff can read product list & detail
      const listRes = createMockRes();
      await productsHandler(
        { method: 'GET', headers: { authorization: 'Bearer staff' }, query: { status: 'Active' } },
        listRes,
        { auth: mockAuth, db }
      );
      expect(listRes.statusCode).toBe(200);
      expect(listRes.body.data).toHaveLength(1);

      // Admin updates price & status
      const patchRes = createMockRes();
      await productDetailHandler(
        {
          method: 'PATCH',
          headers: {
            authorization: 'Bearer admin',
            'idempotency-key': '550e8400-e29b-41d4-a716-446655440032'
          },
          query: { id: 'P007' },
          body: { unit_price: 95, status: 'Inactive' }
        },
        patchRes,
        { auth: mockAuth, db }
      );
      expect(patchRes.statusCode).toBe(200);
      expect(patchRes.body.data.unit_price).toBe(95);
      expect(patchRes.body.data.status).toBe('Inactive');

      const getRes = createMockRes();
      await productDetailHandler(
        { method: 'GET', headers: { authorization: 'Bearer accountant' }, query: { id: 'P007' } },
        getRes,
        { auth: mockAuth, db }
      );
      expect(getRes.statusCode).toBe(200);
      expect(getRes.body.data.unit_price).toBe(95);
    });
  });
});
