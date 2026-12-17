# Gaudai AI ERP — Phase 4 Milestone 3: Google Apps Script Scheduler + Vercel Outbox Worker

**Branch:** `backend-api-v1`  
**Status:** Implemented & Tested (Not Deployed)  
**Firebase Blaze Requirement:** **Eliminated** (runs on Firebase Spark free tier + Vercel + Consumer Google Apps Script)

---

## 1. Old vs. New Architecture

### Previous Architecture (Cloud Functions v2 + Cloud Scheduler)
- Required Firebase **Blaze** (pay-as-you-go) plan for `processOutboxEvent` (`onDocumentCreated`), `sweepOutboxRetries` (`onSchedule`), Cloud Build, Artifact Registry, and Secret Manager.

### New Free-Tier Architecture (GAS Time-Driven Trigger + Vercel Worker)
```text
  Google Apps Script Time-Driven Trigger (every 5 minutes)
    │  1. Acquires LockService.getScriptLock() (prevents overlap)
    │  2. Reads VERCEL_OUTBOX_SWEEP_URL & OUTBOX_SCHEDULER_SECRET from Script Properties
    │  3. POSTs with Authorization: Bearer <OUTBOX_SCHEDULER_SECRET>
    ▼
  Vercel Serverless Function: POST /api/v1/internal/outbox-sweep (maxDuration: 35s)
    │  1. Constant-time secret verification (crypto.timingSafeEqual, >= 32 chars)
    │  2. Queries Firestore (Admin SDK):
    │     - status in ['pending', 'failed'] AND next_retry_at <= now (limit <= 20)
    │     - status == 'processing' AND lease.locked_until <= now (limit <= 10)
    │  3. Atomically claims each event (60s lease, fencing_token++) via functions/outboxStore.js
    │  4. Dispatches Sheets operations to Apps Script (event_id preserved, 15s timeout)
    │  5. Preserves required WhatsApp targets as status: 'deferred' (never blocks Sheets)
    ▼
  Google Apps Script Web App (Code.gs -> doPost)
    │  - LockService + CacheService + Processed_Events + Financial_Operations recovery
    └─ Returns { success, deduplicated, recovered }
```

---

## 2. Endpoint & Authentication Design (`api/v1/internal/outbox-sweep.js`)

- **Method:** `POST` only (`405 METHOD_NOT_ALLOWED` otherwise).
- **Authentication:** `Authorization: Bearer <OUTBOX_SCHEDULER_SECRET>` or `X-Scheduler-Secret: <OUTBOX_SCHEDULER_SECRET>`.
  - Server fails closed (`500 CONFIGURATION_ERROR`) if `OUTBOX_SCHEDULER_SECRET` is missing or `< 32` characters.
  - Compares secrets via `crypto.timingSafeEqual` on equal-length UTF-8 buffers (`401 UNAUTHORIZED` on mismatch).
  - Never logs or returns secret values.
- **Bounded Execution (Hobby-Safe):** Defaults to `dueLimit = 3` (max `10`), `expiredLimit = 2` (max `5`), `concurrency = 2` (max `3`), and `sheetsTimeoutMs = 7000` (7s) so sweeps complete safely even under Vercel Hobby's 10-second default timeout (while `vercel.json` declares `"maxDuration": 35` for Pro/Fluid Compute).
- **Non-Destructive Health Check (`mode: 'health_check'`):** Authenticated `POST` with `mode: 'health_check'` verifies secrets and configuration without querying/mutating Firestore or dispatching to Google Sheets.
- **Response Summary:** `{ worker_id, scanned_due, scanned_expired, attempted, processed, deferred_whatsapp, retried, dead_lettered, skipped }`.

---

## 3. Google Apps Script Scheduler (`google-apps-script/Scheduler.gs`)

- **`runOutboxSweep(options)`:** Acquires `LockService.getScriptLock().tryLock(5000)` to prevent overlapping executions, validates `https://` URL and `>= 32`-char secret, invokes `/api/v1/internal/outbox-sweep`, and logs compact summary counts (no secrets or financial PII).
- **`setupScheduler(intervalMinutes = 5)`:** Deletes any existing `runOutboxSweep` triggers first (`removeScheduler()`), then installs exactly one time-driven trigger (`everyMinutes(5)`). Must be run manually when activating (never auto-installed during deploy/test).
- **`removeScheduler()`:** Deletes all `runOutboxSweep` triggers without affecting unrelated triggers (e.g., `dailyMidnightRoutine`).
- **`testSchedulerConnection()`:** Sends `mode: 'health_check'` to verify authentication and endpoint availability without claiming or mutating any outbox events or Google Sheets.

---

## 4. Required Environment Variables & Script Properties

### Vercel Environment Variables (Server-Side Only)
- `OUTBOX_SCHEDULER_SECRET` (>= 32 random characters)
- `APPS_SCRIPT_URL`
- `APPS_SCRIPT_SECRET` (>= 32 random characters)
- `FIREBASE_PROJECT_ID`, `FIREBASE_CLIENT_EMAIL`, `FIREBASE_PRIVATE_KEY`

### Google Apps Script Properties (`PropertiesService`)
- `VERCEL_OUTBOX_SWEEP_URL` (`https://<host>/api/v1/internal/outbox-sweep`)
- `OUTBOX_SCHEDULER_SECRET` (must match Vercel `OUTBOX_SCHEDULER_SECRET`)

---

## 5. Quotas, Limitations & Reliability

- **Consumer Google Apps Script Quotas:**
  - Time-driven triggers total runtime: ~90 min/day on consumer `@gmail.com` accounts (15–30 min/day `UrlFetchApp` / trigger quotas vary; at 1 call every 5 min = 288 calls/day, well within 20,000 `UrlFetchApp` calls/day, and each call takes ~1–15s = ~5–30 min/day total runtime; if runtime approaches quota, increase interval to `10` or `15` minutes via `setupScheduler(10)`).
- **Dispatch Latency:** Up to 5 minutes (trigger cadence) instead of <2s Firestore `onDocumentCreated` trigger. Acceptable while WhatsApp is postponed and Google Sheets is an async mirror.
- **Preserved Safeguards:** Atomic `writeOutboxEventInTx`, transactional `claimOutboxEvent`, 60s leases, `fencing_token` checks, exponential backoff (`1m, 2m, 5m, 15m, 30m, 60m`), `dead_letter` at `6` attempts or `retryable: false`, `Code.gs` `Processed_Events` + `Financial_Operations`, and `deferred` WhatsApp preservation.

---

## 6. Setup, Rollback & Cloud Functions Cleanup Plan

### Setup (Staging First)
1. Set `OUTBOX_SCHEDULER_SECRET` in Vercel Preview environment variables.
2. Add `google-apps-script/Scheduler.gs` to the staging Apps Script project.
3. Set `VERCEL_OUTBOX_SWEEP_URL` and `OUTBOX_SCHEDULER_SECRET` in Apps Script Script Properties.
4. Run `testSchedulerConnection()` manually in Apps Script editor to verify `HTTP 200`.
5. Run `setupScheduler(5)` manually in Apps Script editor to activate the 5-minute trigger.

### Rollback
- Run `removeScheduler()` in the Apps Script editor (stops all scheduled sweeps immediately while `outbox_events` safely queue in Firestore).

### Future Cloud Functions Removal (After Staging Review Passes)
- When ready to remove unused Cloud Functions scaffolding (`functions/` is currently kept intact for safety):
  1. Remove `"functions"` block from `firebase.json`.
  2. Inline or move `functions/outboxStore.js`, `functions/outboxWorker.js`, and `functions/sheetsClient.js` into `api/_lib/` and remove `functions/` (`functions/index.js`, `functions/package.json`, `functions/package-lock.json`).
