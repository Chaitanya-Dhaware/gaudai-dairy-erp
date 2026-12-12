/* global process */
import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import net from 'node:net';
import { initializeApp, getApps } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import customerPaymentsHandler from './customers/[id]/payments.js';
import paymentRefundsHandler from './payments/[id]/refunds.js';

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

describe.skipIf(!emulatorAvailable)('Phase 3C: FIFO Payments & Refunds Emulator Integration', () => {
  let db;
  let mockAuth;

  beforeAll(() => {
    process.env.FIRESTORE_EMULATOR_HOST = '127.0.0.1:8080';
    const app = getApps().find(a => a.name === 'v1-payments-emu')
      || initializeApp({ projectId: 'gaudai-test-emulator' }, 'v1-payments-emu');
    db = getFirestore(app);

    mockAuth = {
      verifyIdToken: async (token) => {
        if (token === 'staff') return { uid: 'emu_staff', email: 'staff@gaudai.in' };
        if (token === 'accountant') return { uid: 'emu_acct', email: 'acct@gaudai.in' };
        if (token === 'admin') return { uid: 'emu_admin', email: 'admin@gaudai.in' };
        throw new Error('invalid token');
      }
    };
  });

  beforeEach(async () => {
    const cols = [
      'users', 'customers', 'sales', 'payments', 'payment_allocations',
      'refunds', 'counters', 'idempotency_keys', 'audit_logs', 'outbox_events'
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
    await db.collection('users').doc('emu_acct').set({ role: 'accountant', active: true, name: 'Accountant' });
    await db.collection('users').doc('emu_admin').set({ role: 'admin', active: true, name: 'Admin' });
    await db.collection('customers').doc('c-01').set({
      customer_id: 'c-01',
      shop_name: 'Sai Dairy',
      owner_name: 'Kiran',
      current_due: 8000,
      refundable_balance: 0
    });
    await db.collection('sales').doc('B-000001').set({
      bill_id: 'B-000001',
      customer_id: 'c-01',
      date: '2026-12-01',
      timestamp: '2026-12-01T10:00:00.000Z',
      total_amount: 5000,
      paid_amount: 0,
      due_amount: 5000,
      status: 'Pending'
    });
    await db.collection('sales').doc('B-000002').set({
      bill_id: 'B-000002',
      customer_id: 'c-01',
      date: '2026-12-02',
      timestamp: '2026-12-02T10:00:00.000Z',
      total_amount: 3000,
      paid_amount: 0,
      due_amount: 3000,
      status: 'Pending'
    });
  });

  it('reconciles concurrent FIFO payments and refund confirmation in real Firestore', async () => {
    // Two concurrent ₹6,000 payments against ₹8,000 total due => ₹8,000 applied, ₹4,000 excess
    const payResults = await Promise.all([1, 2].map((i) => {
      const res = createMockRes();
      return customerPaymentsHandler(
        {
          method: 'POST',
          headers: {
            authorization: 'Bearer staff',
            'idempotency-key': `550e8400-e29b-41d4-a716-44665544800${i}`
          },
          query: { id: 'c-01' },
          body: { amount: 6000, payment_method: 'Cash', date: '2026-12-12' }
        },
        res,
        { auth: mockAuth, db }
      ).then(() => res);
    }));

    payResults.forEach(r => expect(r.statusCode).toBe(201));

    const totalApplied = payResults.reduce((s, r) => s + r.body.data.applied_amount, 0);
    const totalExcess = payResults.reduce((s, r) => s + r.body.data.excess_amount, 0);
    expect(totalApplied).toBe(8000);
    expect(totalExcess).toBe(4000);

    const custSnap = await db.collection('customers').doc('c-01').get();
    expect(custSnap.data().current_due).toBe(0);
    expect(custSnap.data().refundable_balance).toBe(4000);

    // Find the payment that produced the excess and enforce separation-of-duties refund workflow
    const excessPayment = payResults.find(r => r.body.data.excess_amount > 0).body.data;

    // 1. Accountant cannot approve -> 403
    const acctApprove = createMockRes();
    await paymentRefundsHandler(
      {
        method: 'POST',
        headers: {
          authorization: 'Bearer accountant',
          'idempotency-key': '550e8400-e29b-41d4-a716-446655448096'
        },
        query: { id: excessPayment.payment_id },
        body: { action: 'approve' }
      },
      acctApprove,
      { auth: mockAuth, db }
    );
    expect(acctApprove.statusCode).toBe(403);
    expect((await db.collection('customers').doc('c-01').get()).data().refundable_balance).toBe(4000);

    // 2. Admin approves -> Approved (refundable_balance unchanged)
    const approveRes = createMockRes();
    await paymentRefundsHandler(
      {
        method: 'POST',
        headers: {
          authorization: 'Bearer admin',
          'idempotency-key': '550e8400-e29b-41d4-a716-446655448097'
        },
        query: { id: excessPayment.payment_id },
        body: { action: 'approve' }
      },
      approveRes,
      { auth: mockAuth, db }
    );
    expect(approveRes.statusCode).toBe(200);
    expect(approveRes.body.data.status).toBe('Approved');
    expect((await db.collection('customers').doc('c-01').get()).data().refundable_balance).toBe(4000);

    // 3. Approving admin cannot self-confirm -> 403 SELF_CONFIRMATION_FORBIDDEN
    const selfConfirmRes = createMockRes();
    await paymentRefundsHandler(
      {
        method: 'POST',
        headers: {
          authorization: 'Bearer admin',
          'idempotency-key': '550e8400-e29b-41d4-a716-446655448098'
        },
        query: { id: excessPayment.payment_id },
        body: { action: 'confirm', refund_method: 'Cash' }
      },
      selfConfirmRes,
      { auth: mockAuth, db }
    );
    expect(selfConfirmRes.statusCode).toBe(403);
    expect(selfConfirmRes.body.error.code).toBe('SELF_CONFIRMATION_FORBIDDEN');
    expect((await db.collection('customers').doc('c-01').get()).data().refundable_balance).toBe(4000);

    // 4. Different authorized user (accountant) confirms -> Refunded & refundable_balance = 0
    const refundRes = createMockRes();
    await paymentRefundsHandler(
      {
        method: 'POST',
        headers: {
          authorization: 'Bearer accountant',
          'idempotency-key': '550e8400-e29b-41d4-a716-446655448099'
        },
        query: { id: excessPayment.payment_id },
        body: { action: 'confirm', refund_method: 'Cash', notes: 'Cash returned' }
      },
      refundRes,
      { auth: mockAuth, db }
    );

    expect(refundRes.statusCode).toBe(200);
    expect(refundRes.body.data.status).toBe('Refunded');

    const custAfterRefund = await db.collection('customers').doc('c-01').get();
    expect(custAfterRefund.data().refundable_balance).toBe(0);

    // 5. Duplicate confirmation -> 409 INVALID_STATE_TRANSITION
    const dupConfirm = createMockRes();
    await paymentRefundsHandler(
      {
        method: 'POST',
        headers: {
          authorization: 'Bearer accountant',
          'idempotency-key': '550e8400-e29b-41d4-a716-446655448100'
        },
        query: { id: excessPayment.payment_id },
        body: { action: 'confirm', refund_method: 'Cash' }
      },
      dupConfirm,
      { auth: mockAuth, db }
    );
    expect(dupConfirm.statusCode).toBe(409);

    // Verify legacy payment query in real Firestore without a composite index
    await db.collection('sales').doc('PAY_LEGACY_1').set({
      bill_id: 'PAY_LEGACY_1',
      customer_id: 'c-01',
      date: '2026-11-15',
      timestamp: '2026-11-15T10:00:00.000Z',
      total_amount: 0,
      paid_amount: 500,
      due_amount: -500,
      status: 'Paid',
      is_payment_record: true
    });
    const listRes = createMockRes();
    await customerPaymentsHandler(
      { method: 'GET', headers: { authorization: 'Bearer staff' }, query: { id: 'c-01' } },
      listRes,
      { auth: mockAuth, db }
    );
    expect(listRes.statusCode).toBe(200);
    expect(listRes.body.meta.legacy_payments).toHaveLength(1);
    expect(listRes.body.meta.legacy_payments[0].payment_id).toBe('PAY_LEGACY_1');
  }, 20000);
});
