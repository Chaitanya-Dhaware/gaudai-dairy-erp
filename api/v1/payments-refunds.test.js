import { describe, it, expect, vi, beforeEach } from 'vitest';
import customerPaymentsHandler from './customers/[id]/payments.js';
import paymentDetailHandler from './payments/[id].js';
import paymentRefundsHandler from './payments/[id]/refunds.js';
import refundsHandler from './refunds/index.js';
import refundDetailHandler from './refunds/[id].js';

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

function createInMemoryDb({ users = {}, customers = {}, sales = {} } = {}) {
  const collections = new Map();
  const ensureCol = (name) => {
    if (!collections.has(name)) collections.set(name, new Map());
    return collections.get(name);
  };

  for (const [k, v] of Object.entries(users)) ensureCol('users').set(k, v);
  for (const [k, v] of Object.entries(customers)) ensureCol('customers').set(k, v);
  for (const [k, v] of Object.entries(sales)) ensureCol('sales').set(k, v);

  const makeQuery = (colName, filters = [], orderBys = [], startAfterId = null, limitN = null) => ({
    _colName: colName,
    _filters: filters,
    _orderBys: orderBys,
    _startAfterId: startAfterId,
    _limitN: limitN,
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
        if (f.op === 'in') rows = rows.filter(r => Array.isArray(f.value) && f.value.includes(r.data[f.field]));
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
        get: async (refOrQuery) => {
          if (refOrQuery._colName) {
            return await refOrQuery.get();
          }
          const data = readDoc(refOrQuery.colName, refOrQuery.id);
          return {
            id: refOrQuery.id,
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

describe('Phase 3C: Customer FIFO Payments & Refunds v1 APIs (Unit)', () => {
  let db;
  let mockAuth;

  beforeEach(() => {
    db = createInMemoryDb({
      users: {
        u_staff: { role: 'staff', active: true, name: 'Staff' },
        u_acct: { role: 'accountant', active: true, name: 'Accountant' },
        u_admin: { role: 'admin', active: true, name: 'Admin' },
        u_super: { role: 'superadmin', active: true, name: 'Super Admin' }
      },
      customers: {
        'c-01': {
          customer_id: 'c-01',
          shop_name: 'Sai Dairy',
          owner_name: 'Kiran',
          current_due: 8000,
          refundable_balance: 0
        }
      },
      sales: {
        'B-000001': {
          bill_id: 'B-000001',
          customer_id: 'c-01',
          date: '2026-12-01',
          timestamp: '2026-12-01T09:00:00.000Z',
          total_amount: 5000,
          paid_amount: 0,
          due_amount: 5000,
          status: 'Pending'
        },
        'B-000002': {
          bill_id: 'B-000002',
          customer_id: 'c-01',
          date: '2026-12-02',
          timestamp: '2026-12-02T09:00:00.000Z',
          total_amount: 3000,
          paid_amount: 0,
          due_amount: 3000,
          status: 'Pending'
        },
        PAY_OLD: {
          bill_id: 'PAY_OLD',
          customer_id: 'c-01',
          date: '2026-11-20',
          timestamp: '2026-11-20T09:00:00.000Z',
          total_amount: 0,
          paid_amount: 1000,
          due_amount: -1000,
          status: 'Paid',
          is_payment_record: true
        }
      }
    });

    mockAuth = {
      verifyIdToken: vi.fn(async (token) => {
        if (token === 'staff') return { uid: 'u_staff', email: 'staff@gaudai.in' };
        if (token === 'accountant') return { uid: 'u_acct', email: 'acct@gaudai.in' };
        if (token === 'admin') return { uid: 'u_admin', email: 'admin@gaudai.in' };
        if (token === 'superadmin') return { uid: 'u_super', email: 'super@gaudai.in' };
        throw new Error('invalid token');
      })
    };
  });

  it('allocates FIFO across oldest bills and creates Pending refund for excess (never advance credit)', async () => {
    const payKey = '550e8400-e29b-41d4-a716-446655447001';
    const res = createMockRes();
    await customerPaymentsHandler(
      {
        method: 'POST',
        headers: { authorization: 'Bearer staff', 'idempotency-key': payKey },
        query: { id: 'c-01' },
        body: { amount: 10000, payment_method: 'UPI', reference: 'UTR12345', date: '2026-12-12' }
      },
      res,
      { auth: mockAuth, db }
    );

    expect(res.statusCode).toBe(201);
    expect(res.body.data.payment_id).toBe('PAY-000001');
    expect(res.body.data.applied_amount).toBe(8000);
    expect(res.body.data.excess_amount).toBe(2000);
    expect(res.body.data.allocations).toHaveLength(2);
    expect(res.body.data.allocations[0].bill_id).toBe('B-000001');
    expect(res.body.data.allocations[0].applied_amount).toBe(5000);
    expect(res.body.data.allocations[1].bill_id).toBe('B-000002');
    expect(res.body.data.allocations[1].applied_amount).toBe(3000);

    expect(res.body.data.refund_record.refund_id).toBe('REF-000001');
    expect(res.body.data.refund_record.status).toBe('Pending');
    expect(res.body.data.refund_record.amount).toBe(2000);
    expect(res.body.data.customer_summary.current_due).toBe(0);
    expect(res.body.data.customer_summary.refundable_balance).toBe(2000);

    // Idempotent replay
    const replay = createMockRes();
    await customerPaymentsHandler(
      {
        method: 'POST',
        headers: { authorization: 'Bearer staff', 'idempotency-key': payKey },
        query: { id: 'c-01' },
        body: { amount: 10000, payment_method: 'UPI', reference: 'UTR12345', date: '2026-12-12' }
      },
      replay,
      { auth: mockAuth, db }
    );
    expect(replay.statusCode).toBe(201);
    expect(replay.body.meta.idempotentReplay).toBe(true);

    // Payload mismatch -> 409 Conflict
    const conflict = createMockRes();
    await customerPaymentsHandler(
      {
        method: 'POST',
        headers: { authorization: 'Bearer staff', 'idempotency-key': payKey },
        query: { id: 'c-01' },
        body: { amount: 9000, payment_method: 'UPI', reference: 'UTR12345', date: '2026-12-12' }
      },
      conflict,
      { auth: mockAuth, db }
    );
    expect(conflict.statusCode).toBe(409);

    // GET payment detail & legacy compatibility
    const detail = createMockRes();
    await paymentDetailHandler(
      { method: 'GET', headers: { authorization: 'Bearer staff' }, query: { id: 'PAY-000001' } },
      detail,
      { auth: mockAuth, db }
    );
    expect(detail.statusCode).toBe(200);
    expect(detail.body.data.allocations).toHaveLength(2);
    expect(detail.body.data.refund_record.refund_id).toBe('REF-000001');

    const legacyDetail = createMockRes();
    await paymentDetailHandler(
      { method: 'GET', headers: { authorization: 'Bearer staff' }, query: { id: 'PAY_OLD' } },
      legacyDetail,
      { auth: mockAuth, db }
    );
    expect(legacyDetail.statusCode).toBe(200);
    expect(legacyDetail.body.data.is_legacy).toBe(true);
  });

  it('enforces refund state machine, UPI reference requirement, balance reconciliation, and role permissions', async () => {
    // Create overpayment first
    await customerPaymentsHandler(
      {
        method: 'POST',
        headers: {
          authorization: 'Bearer staff',
          'idempotency-key': '550e8400-e29b-41d4-a716-446655447010'
        },
        query: { id: 'c-01' },
        body: { amount: 9500, payment_method: 'Cash' }
      },
      createMockRes(),
      { auth: mockAuth, db }
    );

    // Staff cannot manage or list refunds -> 403
    const staffRefund = createMockRes();
    await paymentRefundsHandler(
      {
        method: 'POST',
        headers: {
          authorization: 'Bearer staff',
          'idempotency-key': '550e8400-e29b-41d4-a716-446655447011'
        },
        query: { id: 'PAY-000001' },
        body: { action: 'approve' }
      },
      staffRefund,
      { auth: mockAuth, db }
    );
    expect(staffRefund.statusCode).toBe(403);

    const staffList = createMockRes();
    await refundsHandler(
      { method: 'GET', headers: { authorization: 'Bearer staff' } },
      staffList,
      { auth: mockAuth, db }
    );
    expect(staffList.statusCode).toBe(403);

    // approve_and_confirm is removed -> 400 VALIDATION_ERROR
    const removedAction = createMockRes();
    await paymentRefundsHandler(
      {
        method: 'POST',
        headers: {
          authorization: 'Bearer admin',
          'idempotency-key': '550e8400-e29b-41d4-a716-446655447090'
        },
        query: { id: 'PAY-000001' },
        body: { action: 'approve_and_confirm', refund_method: 'Cash' }
      },
      removedAction,
      { auth: mockAuth, db }
    );
    expect(removedAction.statusCode).toBe(400);

    // Accountant cannot approve -> 403 FORBIDDEN_APPROVAL
    const acctApprove = createMockRes();
    await paymentRefundsHandler(
      {
        method: 'POST',
        headers: {
          authorization: 'Bearer accountant',
          'idempotency-key': '550e8400-e29b-41d4-a716-446655447091'
        },
        query: { id: 'PAY-000001' },
        body: { action: 'approve' }
      },
      acctApprove,
      { auth: mockAuth, db }
    );
    expect(acctApprove.statusCode).toBe(403);
    expect(acctApprove.body.error.code).toBe('FORBIDDEN_APPROVAL');
    expect(db._collections.get('customers').get('c-01').refundable_balance).toBe(1500);

    // Admin approves: Pending -> Approved (refundable_balance stays 1500)
    const approveRes = createMockRes();
    await paymentRefundsHandler(
      {
        method: 'POST',
        headers: {
          authorization: 'Bearer admin',
          'idempotency-key': '550e8400-e29b-41d4-a716-446655447012'
        },
        query: { id: 'PAY-000001' },
        body: { action: 'approve' }
      },
      approveRes,
      { auth: mockAuth, db }
    );
    expect(approveRes.statusCode).toBe(200);
    expect(approveRes.body.data.status).toBe('Approved');
    expect(approveRes.body.data.approved_by).toBe('u_admin');
    expect(db._collections.get('customers').get('c-01').refundable_balance).toBe(1500);

    // Approving user (admin) cannot self-confirm -> 403 SELF_CONFIRMATION_FORBIDDEN
    const selfConfirm = createMockRes();
    await paymentRefundsHandler(
      {
        method: 'POST',
        headers: {
          authorization: 'Bearer admin',
          'idempotency-key': '550e8400-e29b-41d4-a716-446655447092'
        },
        query: { id: 'PAY-000001' },
        body: { action: 'confirm', refund_method: 'Cash' }
      },
      selfConfirm,
      { auth: mockAuth, db }
    );
    expect(selfConfirm.statusCode).toBe(403);
    expect(selfConfirm.body.error.code).toBe('SELF_CONFIRMATION_FORBIDDEN');
    expect(db._collections.get('customers').get('c-01').refundable_balance).toBe(1500);

    // Process: Approved -> Processing
    const processRes = createMockRes();
    await paymentRefundsHandler(
      {
        method: 'POST',
        headers: {
          authorization: 'Bearer accountant',
          'idempotency-key': '550e8400-e29b-41d4-a716-446655447013'
        },
        query: { id: 'PAY-000001' },
        body: { action: 'process', refund_method: 'UPI' }
      },
      processRes,
      { auth: mockAuth, db }
    );
    expect(processRes.statusCode).toBe(200);
    expect(processRes.body.data.status).toBe('Processing');

    // Fail: Processing -> Failed
    const failRes = createMockRes();
    await paymentRefundsHandler(
      {
        method: 'POST',
        headers: {
          authorization: 'Bearer accountant',
          'idempotency-key': '550e8400-e29b-41d4-a716-446655447014'
        },
        query: { id: 'PAY-000001' },
        body: { action: 'fail', failure_reason: 'UPI timeout' }
      },
      failRes,
      { auth: mockAuth, db }
    );
    expect(failRes.statusCode).toBe(200);
    expect(failRes.body.data.status).toBe('Failed');
    expect(db._collections.get('customers').get('c-01').refundable_balance).toBe(1500);

    // Retry process: Failed -> Processing
    const retryRes = createMockRes();
    await paymentRefundsHandler(
      {
        method: 'POST',
        headers: {
          authorization: 'Bearer superadmin',
          'idempotency-key': '550e8400-e29b-41d4-a716-446655447015'
        },
        query: { id: 'PAY-000001' },
        body: { action: 'process', refund_method: 'UPI' }
      },
      retryRes,
      { auth: mockAuth, db }
    );
    expect(retryRes.statusCode).toBe(200);

    // Confirm UPI without external_reference (by different authorized user: superadmin) -> 400
    const badConfirm = createMockRes();
    await paymentRefundsHandler(
      {
        method: 'POST',
        headers: {
          authorization: 'Bearer superadmin',
          'idempotency-key': '550e8400-e29b-41d4-a716-446655447016'
        },
        query: { id: 'PAY-000001' },
        body: { action: 'confirm', refund_method: 'UPI' }
      },
      badConfirm,
      { auth: mockAuth, db }
    );
    expect(badConfirm.statusCode).toBe(400);

    // Different authorized user (superadmin != u_admin) confirms UPI with external_reference -> Refunded & balance = 0
    const confirmRes = createMockRes();
    await paymentRefundsHandler(
      {
        method: 'POST',
        headers: {
          authorization: 'Bearer superadmin',
          'idempotency-key': '550e8400-e29b-41d4-a716-446655447017'
        },
        query: { id: 'PAY-000001' },
        body: { action: 'confirm', refund_method: 'UPI', external_reference: 'UTR998877' }
      },
      confirmRes,
      { auth: mockAuth, db }
    );
    expect(confirmRes.statusCode).toBe(200);
    expect(confirmRes.body.data.status).toBe('Refunded');
    expect(confirmRes.body.data.confirmed_by).toBe('u_super');
    expect(db._collections.get('customers').get('c-01').refundable_balance).toBe(0);

    // Duplicate confirmation with new idempotency key -> 409 INVALID_STATE_TRANSITION
    const dupConfirm = createMockRes();
    await paymentRefundsHandler(
      {
        method: 'POST',
        headers: {
          authorization: 'Bearer accountant',
          'idempotency-key': '550e8400-e29b-41d4-a716-446655447093'
        },
        query: { id: 'PAY-000001' },
        body: { action: 'confirm', refund_method: 'UPI', external_reference: 'UTR998877' }
      },
      dupConfirm,
      { auth: mockAuth, db }
    );
    expect(dupConfirm.statusCode).toBe(409);
    expect(dupConfirm.body.error.code).toBe('INVALID_STATE_TRANSITION');

    // List & detail refunds
    const listRes = createMockRes();
    await refundsHandler(
      { method: 'GET', headers: { authorization: 'Bearer accountant' }, query: { status: 'Refunded' } },
      listRes,
      { auth: mockAuth, db }
    );
    expect(listRes.statusCode).toBe(200);
    expect(listRes.body.data).toHaveLength(1);

    const refDetail = createMockRes();
    await refundDetailHandler(
      { method: 'GET', headers: { authorization: 'Bearer accountant' }, query: { id: 'REF-000001' } },
      refDetail,
      { auth: mockAuth, db }
    );
    expect(refDetail.statusCode).toBe(200);
    expect(refDetail.body.data.customer_summary.refundable_balance).toBe(0);
  });

  it('prevents normal sales bills (>50) from crowding out legacy payment records and preserves pagination', async () => {
    // Seed 55 normal sales bills on top of existing PAY_OLD
    const salesCol = db._collections.get('sales');
    for (let i = 10; i < 65; i++) {
      const id = `B-0000${i}`;
      salesCol.set(id, {
        bill_id: id,
        customer_id: 'c-01',
        date: '2026-12-10',
        timestamp: `2026-12-10T00:${String(i).padStart(2, '0')}:00.000Z`,
        total_amount: 100,
        paid_amount: 100,
        due_amount: 0,
        status: 'Paid'
      });
    }

    // Create 2 new payments so we can also verify cursor pagination on `payments`
    for (const i of [1, 2]) {
      const res = createMockRes();
      await customerPaymentsHandler(
        {
          method: 'POST',
          headers: {
            authorization: 'Bearer staff',
            'idempotency-key': `550e8400-e29b-41d4-a716-44665544720${i}`
          },
          query: { id: 'c-01' },
          body: { amount: 100, payment_method: 'Cash' }
        },
        res,
        { auth: mockAuth, db }
      );
      expect(res.statusCode).toBe(201);
    }

    const page1 = createMockRes();
    await customerPaymentsHandler(
      { method: 'GET', headers: { authorization: 'Bearer staff' }, query: { id: 'c-01', limit: '1' } },
      page1,
      { auth: mockAuth, db }
    );
    expect(page1.statusCode).toBe(200);
    expect(page1.body.data).toHaveLength(1);
    expect(page1.body.meta.pagination.hasMore).toBe(true);
    expect(page1.body.meta.legacy_payments).toHaveLength(1);
    expect(page1.body.meta.legacy_payments[0].payment_id).toBe('PAY_OLD');
  });
});
