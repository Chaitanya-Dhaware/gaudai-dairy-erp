import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ApiError } from '../_lib/errors.js';
import {
  requireIdempotencyKey,
  round2,
  parsePositiveNumber,
  parseNonEmptyString,
  parseDateString,
  parsePagination
} from '../_lib/validation.js';
import {
  canonicalJson,
  computeRequestHash,
  checkIdempotencyInTx,
  saveIdempotencyInTx
} from '../_lib/idempotency.js';
import { allocateSequenceId, allocateSequenceBatch } from '../_lib/counters.js';
import { writeAuditLogInTx } from '../_lib/audit.js';
import sessionHandler from './auth/session.js';
import meHandler from './auth/me.js';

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

function createInMemoryFirestore() {
  const store = new Map();
  const makeDocRef = (path) => ({
    path,
    id: path.split('/').pop()
  });

  const db = {
    collection: (colName) => ({
      doc: (docId) => makeDocRef(`${colName}/${docId}`)
    }),
    _store: store
  };

  const tx = {
    get: vi.fn(async (ref) => {
      const data = store.get(ref.path);
      return {
        exists: data !== undefined,
        data: () => data
      };
    }),
    set: vi.fn((ref, data, opts) => {
      if (opts?.merge && store.has(ref.path)) {
        store.set(ref.path, { ...store.get(ref.path), ...data });
      } else {
        store.set(ref.path, data);
      }
    })
  };

  return { db, tx, store };
}

describe('v1 Core Utilities & Auth Endpoints', () => {
  describe('validation.js', () => {
    it('requires valid UUID v4 Idempotency-Key', () => {
      expect(() => requireIdempotencyKey({ headers: {} })).toThrow(ApiError);
      expect(() => requireIdempotencyKey({ headers: { 'idempotency-key': 'not-a-uuid' } })).toThrow(ApiError);

      const validUuid = '550e8400-e29b-41d4-a716-446655440000';
      expect(requireIdempotencyKey({ headers: { 'Idempotency-Key': validUuid } })).toBe(validUuid);
    });

    it('rounds currency accurately and validates numbers/strings/dates/pagination', () => {
      expect(round2(10.005)).toBe(10.01);
      expect(round2(35.7 * 25.5)).toBe(910.35);

      expect(parsePositiveNumber('42.5', 'quantity')).toBe(42.5);
      expect(() => parsePositiveNumber(0, 'quantity')).toThrow(ApiError);
      expect(parsePositiveNumber(0, 'paid_amount', { allowZero: true })).toBe(0);

      expect(parseNonEmptyString('  Cow Milk  ', 'name')).toBe('Cow Milk');
      expect(() => parseNonEmptyString('   ', 'name')).toThrow(ApiError);

      expect(parseDateString('2026-12-09')).toBe('2026-12-09');
      expect(() => parseDateString('2026-02-30')).toThrow(ApiError);

      expect(parsePagination({ limit: '50', cursor: 'abc' })).toEqual({ limit: 50, cursor: 'abc' });
      expect(() => parsePagination({ limit: '200' })).toThrow(ApiError);
    });
  });

  describe('idempotency.js', () => {
    it('computes identical hashes regardless of object key order', () => {
      const h1 = computeRequestHash('POST', '/api/v1/sales', { a: 1, b: { x: 2, y: 3 } });
      const h2 = computeRequestHash('POST', '/api/v1/sales', { b: { y: 3, x: 2 }, a: 1 });
      expect(h1).toBe(h2);
      expect(canonicalJson({ b: 2, a: 1 })).toBe('{"a":1,"b":2}');
    });

    it('replays matching request and rejects payload mismatch with 409', async () => {
      const { db, tx } = createInMemoryFirestore();
      const ref = db.collection('idempotency_keys').doc('u1_key1');

      const firstCheck = await checkIdempotencyInTx(tx, ref, 'hash_A');
      expect(firstCheck).toEqual({ hit: false });

      saveIdempotencyInTx(tx, ref, {
        key: 'key1',
        uid: 'u1',
        endpoint: '/api/v1/sales',
        requestHash: 'hash_A',
        statusCode: 201,
        responseBody: { success: true, data: { bill_id: 'B-000001' } }
      });

      const replay = await checkIdempotencyInTx(tx, ref, 'hash_A');
      expect(replay.hit).toBe(true);
      expect(replay.statusCode).toBe(201);
      expect(replay.responseBody.data.bill_id).toBe('B-000001');

      await expect(checkIdempotencyInTx(tx, ref, 'hash_B')).rejects.toMatchObject({
        status: 409,
        code: 'IDEMPOTENCY_KEY_REUSED'
      });
    });
  });

  describe('counters.js & audit.js', () => {
    it('allocates sequential collision-safe IDs', async () => {
      const { db, tx } = createInMemoryFirestore();
      const id1 = await allocateSequenceId(tx, db, 'collections');
      const id2 = await allocateSequenceId(tx, db, 'collections');
      const batch = await allocateSequenceBatch(tx, db, 'payment_allocations', 3);

      expect(id1).toBe('E-000001');
      expect(id2).toBe('E-000002');
      expect(batch).toEqual(['ALLOC-000001', 'ALLOC-000002', 'ALLOC-000003']);
    });

    it('writes immutable audit log entries inside transaction', () => {
      const { db, tx, store } = createInMemoryFirestore();
      const entry = writeAuditLogInTx(tx, db, {
        actorUid: 'u1',
        actorRole: 'admin',
        action: 'CREATE_COLLECTION',
        module: 'collections',
        recordId: 'E-000001',
        after: { total_amount: 910.35 }
      });

      expect(entry.log_id).toMatch(/^AL_/);
      expect(store.get(`audit_logs/${entry.log_id}`)).toEqual(entry);
    });
  });

  describe('Auth v1 Endpoints', () => {
    let mockAuth;
    let mockDb;

    beforeEach(() => {
      mockAuth = {
        verifyIdToken: vi.fn(async (token) => {
          if (token === 'valid-staff-token') {
            return { uid: 'staff_1', email: 'staff@gaudai.in' };
          }
          if (token === 'inactive-token') {
            return { uid: 'inactive_1', email: 'old@gaudai.in' };
          }
          throw new Error('invalid token');
        })
      };
      mockDb = {
        collection: () => ({
          doc: (uid) => ({
            get: vi.fn(async () => {
              if (uid === 'staff_1') {
                return { exists: true, data: () => ({ role: 'staff', active: true, name: 'Ramesh' }) };
              }
              if (uid === 'inactive_1') {
                return { exists: true, data: () => ({ role: 'staff', active: false, name: 'Old' }) };
              }
              return { exists: false };
            })
          })
        })
      };
    });

    it('POST /api/v1/auth/session returns user profile and permissions', async () => {
      const req = { method: 'POST', headers: { authorization: 'Bearer valid-staff-token' } };
      const res = createMockRes();
      await sessionHandler(req, res, { auth: mockAuth, db: mockDb });

      expect(res.statusCode).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data.role).toBe('staff');
      expect(res.body.data.permissions).toContain('collections:create');
      expect(res.body.data.permissions).not.toContain('refunds:manage');
    });

    it('GET /api/v1/auth/me rejects inactive user with 403 and wrong method with 405', async () => {
      const res405 = createMockRes();
      await meHandler({ method: 'POST', headers: {} }, res405, { auth: mockAuth, db: mockDb });
      expect(res405.statusCode).toBe(405);

      const res403 = createMockRes();
      await meHandler(
        { method: 'GET', headers: { authorization: 'Bearer inactive-token' } },
        res403,
        { auth: mockAuth, db: mockDb }
      );
      expect(res403.statusCode).toBe(403);
      expect(res403.body.success).toBe(false);
    });
  });
});
