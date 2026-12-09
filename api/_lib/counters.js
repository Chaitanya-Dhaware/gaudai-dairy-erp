import { ApiError } from './errors.js';

export const COUNTER_CONFIGS = {
  farmers: { prefix: 'F-', pad: 2, initialSeq: 0 },
  customers: { prefix: 'c-', pad: 2, initialSeq: 0 },
  products: { prefix: 'P', pad: 3, initialSeq: 6 },
  collections: { prefix: 'E-', pad: 6, initialSeq: 0 },
  sales: { prefix: 'B-', pad: 6, initialSeq: 0 },
  payments: { prefix: 'PAY-', pad: 6, initialSeq: 0 },
  payment_allocations: { prefix: 'ALLOC-', pad: 6, initialSeq: 0 },
  refunds: { prefix: 'REF-', pad: 6, initialSeq: 0 },
  expenses: { prefix: 'EXP-', pad: 6, initialSeq: 0 },
  outbox_events: { prefix: 'EVT-', pad: 6, initialSeq: 0 },
  farmer_payments: { prefix: 'FPAY-', pad: 6, initialSeq: 0 },
  opening_balances: { prefix: 'OB-', pad: 4, initialSeq: 0 }
};

export function formatSequenceId(entityName, seq) {
  const cfg = COUNTER_CONFIGS[entityName];
  if (!cfg) {
    throw new ApiError(500, 'INTERNAL_SERVER_ERROR', `Unknown counter entity: ${entityName}`);
  }
  return `${cfg.prefix}${String(seq).padStart(cfg.pad, '0')}`;
}

/**
 * Allocate sequential IDs for multiple entities in a single Firestore transaction.
 * Executes ALL counter reads before ANY counter writes to satisfy Firestore's read-before-write rule.
 *
 * @param {FirebaseFirestore.Transaction} tx
 * @param {FirebaseFirestore.Firestore} adminDb
 * @param {Record<string, number>} entityCounts - e.g. { farmers: 1, outbox_events: 1 }
 * @returns {Promise<Record<string, string[]>>}
 */
export async function allocateCountersInTx(tx, adminDb, entityCounts) {
  const entries = Object.entries(entityCounts);
  for (const [entityName, count] of entries) {
    if (!COUNTER_CONFIGS[entityName]) {
      throw new ApiError(500, 'INTERNAL_SERVER_ERROR', `Unknown counter entity: ${entityName}`);
    }
    if (!Number.isInteger(count) || count < 1) {
      throw new ApiError(500, 'INTERNAL_SERVER_ERROR', `Counter count for ${entityName} must be a positive integer.`);
    }
  }

  // 1. Read all counter documents first
  const snapshots = await Promise.all(
    entries.map(async ([entityName]) => {
      const ref = adminDb.collection('counters').doc(entityName);
      const snap = await tx.get(ref);
      return { entityName, ref, snap };
    })
  );

  const now = new Date().toISOString();
  const result = {};

  // 2. Write updated counter sequences
  for (let i = 0; i < snapshots.length; i++) {
    const { entityName, ref, snap } = snapshots[i];
    const count = entries[i][1];
    const cfg = COUNTER_CONFIGS[entityName];
    const currentSeq = snap.exists && typeof snap.data()?.seq === 'number'
      ? snap.data().seq
      : cfg.initialSeq;

    const ids = [];
    for (let k = 1; k <= count; k++) {
      ids.push(formatSequenceId(entityName, currentSeq + k));
    }
    result[entityName] = ids;

    tx.set(ref, {
      seq: currentSeq + count,
      prefix: cfg.prefix,
      pad: cfg.pad,
      updated_at: now
    }, { merge: true });
  }

  return result;
}

/**
 * Allocate `count` sequential IDs for `entityName` inside an active Firestore transaction.
 */
export async function allocateSequenceBatch(tx, adminDb, entityName, count = 1) {
  const allocated = await allocateCountersInTx(tx, adminDb, { [entityName]: count });
  return allocated[entityName];
}

/**
 * Allocate a single collision-safe sequential ID inside an active Firestore transaction.
 */
export async function allocateSequenceId(tx, adminDb, entityName) {
  const [id] = await allocateSequenceBatch(tx, adminDb, entityName, 1);
  return id;
}
