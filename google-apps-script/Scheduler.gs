/**
 * Gaudai AI Dairy ERP — Google Apps Script Outbox Scheduler (Scheduler.gs)
 *
 * Replaces Firebase Cloud Functions v2 + Cloud Scheduler with a free-tier
 * Google Apps Script installable time-driven trigger (every 5 minutes) that
 * invokes Vercel's /api/v1/internal/outbox-sweep endpoint.
 *
 * REQUIRED SCRIPT PROPERTIES (Project Settings -> Script Properties):
 *   - VERCEL_OUTBOX_SWEEP_URL  : https://<your-app>.vercel.app/api/v1/internal/outbox-sweep
 *   - OUTBOX_SCHEDULER_SECRET  : >= 32-char shared secret matching Vercel OUTBOX_SCHEDULER_SECRET
 *
 * IMPORTANT: Do NOT run setupScheduler() automatically during deployment or testing.
 * Run setupScheduler() manually once from the Apps Script editor when ready to activate.
 */

var SCHEDULER_HANDLER_FN = 'runOutboxSweep';
var ALLOWED_MINUTE_INTERVALS = [1, 5, 10, 15, 30];

function getSchedulerConfig_() {
  var props = PropertiesService.getScriptProperties();
  var url = props ? String(props.getProperty('VERCEL_OUTBOX_SWEEP_URL') || '').trim() : '';
  var secret = props ? String(props.getProperty('OUTBOX_SCHEDULER_SECRET') || '').trim() : '';
  return { url: url, secret: secret };
}

function validateSchedulerConfig_(cfg) {
  if (!cfg.url || cfg.url.indexOf('https://') !== 0) {
    return { ok: false, error: 'VERCEL_OUTBOX_SWEEP_URL must be configured as an https:// URL in Script Properties.' };
  }
  if (!cfg.secret || cfg.secret.length < 32) {
    return { ok: false, error: 'OUTBOX_SCHEDULER_SECRET must be at least 32 characters in Script Properties.' };
  }
  return { ok: true };
}

/**
 * Time-driven trigger handler: acquires LockService to prevent overlapping runs
 * and invokes Vercel /api/v1/internal/outbox-sweep.
 */
function runOutboxSweep(options) {
  var opts = options || {};
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) {
    Logger.log('[OutboxScheduler] Skipped: previous sweep execution still holds lock.');
    return { success: true, skipped: true, reason: 'LOCK_CONTENTION' };
  }

  try {
    var cfg = getSchedulerConfig_();
    var validation = validateSchedulerConfig_(cfg);
    if (!validation.ok) {
      Logger.log('[OutboxScheduler] Configuration error: ' + validation.error);
      return { success: false, error: validation.error };
    }

    var payloadObj = {
      source: opts.source || 'gas_scheduler',
      dueLimit: opts.dueLimit !== undefined ? opts.dueLimit : 3,
      expiredLimit: opts.expiredLimit !== undefined ? opts.expiredLimit : 2,
      concurrency: opts.concurrency !== undefined ? opts.concurrency : 2
    };
    if (opts.mode) {
      payloadObj.mode = opts.mode;
    }

    var response = UrlFetchApp.fetch(cfg.url, {
      method: 'post',
      contentType: 'application/json',
      headers: {
        Authorization: 'Bearer ' + cfg.secret
      },
      payload: JSON.stringify(payloadObj),
      muteHttpExceptions: true
    });

    var statusCode = response.getResponseCode();
    var rawBody = response.getContentText() || '';
    var parsed = null;
    try {
      parsed = rawBody ? JSON.parse(rawBody) : null;
    } catch (parseErr) {
      parsed = null;
    }

    if (statusCode >= 200 && statusCode < 300 && parsed && parsed.success === true) {
      var d = parsed.data || {};
      if (d.mode === 'health_check') {
        Logger.log('[OutboxScheduler] Health check OK (HTTP ' + statusCode + ').');
        return { success: true, httpStatus: statusCode, mode: 'health_check', summary: d };
      }
      Logger.log(
        '[OutboxScheduler] HTTP ' + statusCode +
        ' attempted=' + (d.attempted || 0) +
        ' processed=' + (d.processed || 0) +
        ' deferred_wa=' + (d.deferred_whatsapp || 0) +
        ' retried=' + (d.retried || 0) +
        ' dead_lettered=' + (d.dead_lettered || 0)
      );
      return { success: true, httpStatus: statusCode, summary: d };
    }

    var errMsg = (parsed && parsed.error && parsed.error.message) ? parsed.error.message : ('HTTP ' + statusCode);
    Logger.log('[OutboxScheduler] Sweep failed: ' + errMsg);
    return { success: false, httpStatus: statusCode, error: errMsg };
  } catch (err) {
    Logger.log('[OutboxScheduler] Request exception: ' + (err && err.message ? err.message : String(err)));
    return { success: false, error: err && err.message ? err.message : String(err) };
  } finally {
    try {
      lock.releaseLock();
    } catch (unlockErr) {}
  }
}

/**
 * Install exactly one time-driven trigger (default: every 5 minutes).
 * Removes any existing runOutboxSweep triggers first to prevent duplicates.
 */
function setupScheduler(intervalMinutes) {
  var minutes = intervalMinutes !== undefined && intervalMinutes !== null ? Number(intervalMinutes) : 5;
  if (ALLOWED_MINUTE_INTERVALS.indexOf(minutes) === -1) {
    throw new Error('intervalMinutes must be one of: ' + ALLOWED_MINUTE_INTERVALS.join(', '));
  }

  var removed = removeScheduler();
  ScriptApp.newTrigger(SCHEDULER_HANDLER_FN)
    .timeBased()
    .everyMinutes(minutes)
    .create();

  Logger.log('[OutboxScheduler] Installed trigger every ' + minutes + ' minute(s). Removed ' + removed.removed + ' old trigger(s).');
  return { success: true, intervalMinutes: minutes, removedOldTriggers: removed.removed };
}

/**
 * Remove all installed runOutboxSweep time-driven triggers.
 */
function removeScheduler() {
  var triggers = ScriptApp.getProjectTriggers();
  var removed = 0;
  for (var i = 0; i < triggers.length; i++) {
    if (triggers[i].getHandlerFunction() === SCHEDULER_HANDLER_FN) {
      ScriptApp.deleteTrigger(triggers[i]);
      removed++;
    }
  }
  Logger.log('[OutboxScheduler] Removed ' + removed + ' trigger(s).');
  return { success: true, removed: removed };
}

/**
 * Safe non-destructive connectivity check: authenticates with Vercel using mode='health_check'
 * without claiming, mutating, or dispatching any real outbox events.
 */
function testSchedulerConnection() {
  return runOutboxSweep({
    source: 'gas_scheduler_connection_test',
    mode: 'health_check'
  });
}
