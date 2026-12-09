import crypto from 'node:crypto';

/**
 * Build a server-authored audit log record.
 */
export function buildAuditLog({
  actorUid,
  actorRole,
  action,
  module,
  recordId,
  before = null,
  after = null,
  reason = '',
  timestamp = new Date().toISOString()
}) {
  const logId = `AL_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
  return {
    log_id: logId,
    userId: actorUid,
    actor: actorUid,
    actorRole,
    action,
    module,
    recordId,
    before,
    after,
    reason,
    timestamp
  };
}

/**
 * Write an immutable audit log entry inside an active Firestore transaction.
 */
export function writeAuditLogInTx(tx, adminDb, params) {
  const entry = buildAuditLog(params);
  const ref = adminDb.collection('audit_logs').doc(entry.log_id);
  tx.set(ref, entry);
  return entry;
}
