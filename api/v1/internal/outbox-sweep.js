/* global process, Buffer */
import crypto from 'node:crypto';
import { getAdminDb } from '../../_lib/firebaseAdmin.js';
import { ApiError, generateRequestId, sendError, sendSuccess } from '../../_lib/errors.js';
import { sweepPendingAndExpiredOutboxEvents } from '../../../functions/outboxWorker.js';

const MIN_SECRET_LENGTH = 32;
const MAX_DUE_LIMIT = 10;
const MAX_EXPIRED_LIMIT = 5;
const MAX_CONCURRENCY = 3;
const DEFAULT_DUE_LIMIT = 3;
const DEFAULT_EXPIRED_LIMIT = 2;
const DEFAULT_CONCURRENCY = 2;
const DEFAULT_VERCEL_SHEETS_TIMEOUT_MS = 7_000;

function timingSafeSecretEqual(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string') return false;
  if (!provided || !expected) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function extractSchedulerSecret(req) {
  const headerSecret = req.headers?.['x-scheduler-secret'];
  if (typeof headerSecret === 'string' && headerSecret.trim()) {
    return headerSecret.trim();
  }
  const authHeader = req.headers?.authorization || req.headers?.Authorization;
  if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    return authHeader.slice(7).trim();
  }
  return '';
}

function clampInt(val, fallback, min, max) {
  const n = Number.parseInt(val, 10);
  if (Number.isNaN(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function summarizeSweepResults(sweep, workerId) {
  let processed = 0;
  let deferredWhatsapp = 0;
  let retried = 0;
  let deadLettered = 0;
  let skipped = 0;

  for (const item of sweep.results || []) {
    if (!item || item.skipped || !item.processed) {
      skipped++;
      continue;
    }
    if (item.status === 'processed') {
      processed++;
      if (item.event?.has_deferred_targets) {
        deferredWhatsapp++;
      }
    } else if (item.status === 'failed') {
      retried++;
    } else if (item.status === 'dead_letter') {
      deadLettered++;
    }
  }

  return {
    worker_id: workerId,
    scanned_due: sweep.scanned_due,
    scanned_expired: sweep.scanned_expired,
    attempted: sweep.attempted,
    processed,
    deferred_whatsapp: deferredWhatsapp,
    retried,
    dead_lettered: deadLettered,
    skipped
  };
}

export default async function handler(req, res, deps = {}) {
  const requestId = generateRequestId();

  try {
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST');
      throw new ApiError(405, 'METHOD_NOT_ALLOWED', `Method ${req.method} is not allowed. Use POST.`);
    }

    const expectedSecret = (deps.schedulerSecret ?? process.env.OUTBOX_SCHEDULER_SECRET ?? '').trim();
    if (!expectedSecret || expectedSecret.length < MIN_SECRET_LENGTH) {
      throw new ApiError(
        500,
        'CONFIGURATION_ERROR',
        'Outbox scheduler secret is missing or misconfigured on server.'
      );
    }

    const providedSecret = extractSchedulerSecret(req);
    if (!providedSecret || !timingSafeSecretEqual(providedSecret, expectedSecret)) {
      throw new ApiError(401, 'UNAUTHORIZED', 'Invalid or missing scheduler credentials.');
    }

    const appsScriptUrl = (deps.appsScriptUrl ?? process.env.APPS_SCRIPT_URL ?? '').trim();
    const appsScriptSecret = (deps.appsScriptSecret ?? process.env.APPS_SCRIPT_SECRET ?? '').trim();
    if (!appsScriptUrl || !appsScriptSecret || appsScriptSecret.length < MIN_SECRET_LENGTH) {
      throw new ApiError(
        503,
        'CONFIGURATION_ERROR',
        'Apps Script synchronization credentials are not configured on server.'
      );
    }

    const body = req.body && typeof req.body === 'object' ? req.body : {};

    // Non-destructive authenticated health check: never reads/mutates Firestore or dispatches to Sheets
    if (body.mode === 'health_check' || body.healthCheck === true) {
      return sendSuccess(
        res,
        {
          mode: 'health_check',
          healthy: true,
          firebase_admin_configured: Boolean(deps.db) || Boolean(
            process.env.FIREBASE_PROJECT_ID?.trim() &&
            process.env.FIREBASE_CLIENT_EMAIL?.trim() &&
            process.env.FIREBASE_PRIVATE_KEY?.trim()
          ),
          apps_script_configured: true,
          timestamp: (deps.now || new Date()).toISOString()
        },
        200,
        { requestId }
      );
    }

    const adminDb = deps.db || getAdminDb();
    const dueLimit = clampInt(body.dueLimit, DEFAULT_DUE_LIMIT, 0, MAX_DUE_LIMIT);
    const expiredLimit = clampInt(body.expiredLimit, DEFAULT_EXPIRED_LIMIT, 0, MAX_EXPIRED_LIMIT);
    const concurrency = clampInt(body.concurrency, DEFAULT_CONCURRENCY, 1, MAX_CONCURRENCY);
    const workerId = deps.workerId || `vercel_sweep_${requestId}`;
    const now = deps.now || new Date();

    const sweep = await sweepPendingAndExpiredOutboxEvents({
      adminDb,
      workerId,
      now,
      dueLimit,
      expiredLimit,
      concurrency,
      appsScriptUrl,
      appsScriptSecret,
      sheetsTimeoutMs: deps.sheetsTimeoutMs ?? DEFAULT_VERCEL_SHEETS_TIMEOUT_MS,
      ...(deps.sheetsDispatcher ? { sheetsDispatcher: deps.sheetsDispatcher } : {})
    });

    const summary = summarizeSweepResults(sweep, workerId);
    return sendSuccess(res, summary, 200, { requestId });
  } catch (err) {
    return sendError(res, err, requestId);
  }
}
