import { initializeApp, getApps } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { onDocumentCreated } from 'firebase-functions/v2/firestore';
import { onSchedule } from 'firebase-functions/v2/scheduler';
import { defineSecret } from 'firebase-functions/params';
import {
  processSingleOutboxEvent,
  sweepPendingAndExpiredOutboxEvents
} from './outboxWorker.js';

const appsScriptUrlSecret = defineSecret('APPS_SCRIPT_URL');
const appsScriptKeySecret = defineSecret('APPS_SCRIPT_SECRET');

function getDb() {
  const app = getApps()[0] || initializeApp();
  return getFirestore(app);
}

export const processOutboxEvent = onDocumentCreated(
  {
    document: 'outbox_events/{eventId}',
    region: 'asia-south1',
    memory: '256MiB',
    timeoutSeconds: 60,
    maxInstances: 10,
    retry: false,
    secrets: [appsScriptUrlSecret, appsScriptKeySecret]
  },
  async (event) => {
    const eventId = event.params.eventId;
    const workerId = `cf_trigger_${event.id || eventId}`;

    const result = await processSingleOutboxEvent(eventId, {
      adminDb: getDb(),
      workerId,
      appsScriptUrl: appsScriptUrlSecret.value(),
      appsScriptSecret: appsScriptKeySecret.value()
    });

    console.log(JSON.stringify({
      fn: 'processOutboxEvent',
      event_id: eventId,
      worker_id: workerId,
      processed: result.processed,
      status: result.status || null,
      reason: result.reason || null
    }));
  }
);

export const sweepOutboxRetries = onSchedule(
  {
    schedule: 'every 2 minutes',
    region: 'asia-south1',
    memory: '256MiB',
    timeoutSeconds: 120,
    maxInstances: 1,
    secrets: [appsScriptUrlSecret, appsScriptKeySecret]
  },
  async () => {
    const workerId = `cf_sweeper_${Date.now()}`;
    const summary = await sweepPendingAndExpiredOutboxEvents({
      adminDb: getDb(),
      workerId,
      appsScriptUrl: appsScriptUrlSecret.value(),
      appsScriptSecret: appsScriptKeySecret.value()
    });

    console.log(JSON.stringify({
      fn: 'sweepOutboxRetries',
      worker_id: workerId,
      scanned_due: summary.scanned_due,
      scanned_expired: summary.scanned_expired,
      attempted: summary.attempted
    }));
  }
);
