/**
 * Comprehensive Automated Verification Suite: Android OS Web Push Delivery
 *
 * Covers all 21 required scenarios:
 *  1. Active valid subscription invokes webpush.sendNotification
 *  2. Firestore-only in-app record does not count as OS push
 *  3. Push payload reaches public/sw.js push handler in expected format
 *  4. public/sw.js calls self.registration.showNotification inside event.waitUntil
 *  5. No use of `new Notification(` in src/ for Android mobile display
 *  6. Single root-scoped public/sw.js remains the only registered service worker
 *  7. Permission denied state handled correctly
 *  8. No subscription state handled correctly
 *  9. VAPID public key mismatch detected and repaired
 * 10. Existing valid subscription reused rather than duplicated
 * 11. Subscription saved against authenticated UID
 * 12. POST /api/push/test-self cannot target another UID
 * 13. Unauthorized / unauthenticated caller rejected
 * 14. Self-test rate limiting works
 * 15. Multiple device subscriptions supported per user (plus opaque deviceKeyHash targeting)
 * 16. HTTP 404/410 expired subscription cleanup works
 * 17. Transient delivery failures do not abort unrelated devices/recipients
 * 18. Targeted announcements still obey Phase 2 role and section rules
 * 19. Scheduled reminders still respect Phase 3 Academic Calendar & timetable
 * 20. Phase 4 idempotency and scheduler remain intact
 * 21. Test-push success and failure responses never expose secrets, VAPID keys, endpoint URLs, p256dh, or auth
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import express, { Request } from 'express';
import http from 'node:http';
import * as webpushModule from 'web-push';

const webpush: typeof webpushModule =
  (webpushModule as unknown as { default?: typeof webpushModule }).default || webpushModule;

import {
  createPushNotificationRouter,
  fanOutNotificationsAndPush,
  resetVapidKeyBundleCache,
  type PushDbAdapter,
  type PushVerifiedCaller,
} from '../../server/pushNotificationHandler';
import { createScheduleNotificationController } from '../../server/scheduleNotificationHandler';
import {
  computeOpaqueDeviceKeyHash,
  inspectPushSubscriptionLifecycle,
  reconcileBrowserPushSubscription,
  sendSelfTestPushNotification,
  type BrowserPushSubscriptionLike,
  type PushManagerLike,
} from '../pwaNotificationService';

const ROOT = process.cwd();

interface InMemoryDb {
  store: Map<string, Map<string, Record<string, any>>>;
  adapter: PushDbAdapter;
  getAll: (col: string) => Array<{ id: string; data: Record<string, any> }>;
}

function createInMemoryDb(seed: Record<string, Record<string, Record<string, any>>> = {}): InMemoryDb {
  const store = new Map<string, Map<string, Record<string, any>>>();
  for (const [col, docs] of Object.entries(seed)) {
    const colMap = new Map<string, Record<string, any>>();
    for (const [id, data] of Object.entries(docs)) {
      colMap.set(id, structuredClone(data));
    }
    store.set(col, colMap);
  }

  const getCol = (col: string) => {
    if (!store.has(col)) store.set(col, new Map());
    return store.get(col)!;
  };

  const adapter: PushDbAdapter = {
    async getDoc(col, docId) {
      const val = getCol(col).get(docId);
      return val ? structuredClone(val) : null;
    },
    async setDoc(col, docId, data) {
      getCol(col).set(docId, structuredClone(data));
    },
    async patchDoc(col, docId, partialData) {
      const existing = getCol(col).get(docId) || {};
      getCol(col).set(docId, { ...structuredClone(existing), ...structuredClone(partialData) });
    },
    async listDocs(col, _idToken, maxDocs = 500) {
      return Array.from(getCol(col).entries())
        .slice(0, maxDocs)
        .map(([id, data]) => ({ id, data: structuredClone(data) }));
    },
    async queryDocs(col, filters, _idToken, maxDocs = 500) {
      const rows = Array.from(getCol(col).entries())
        .filter(([, data]) =>
          filters.every((f) => {
            const actual = data?.[f.field];
            const op = f.op || 'EQUAL';
            if (op === 'EQUAL') return actual === f.value;
            if (op === 'NOT_EQUAL') return actual !== f.value;
            if (op === 'IN' && Array.isArray(f.value)) return f.value.includes(actual);
            if (op === 'GREATER_THAN') return actual > f.value;
            if (op === 'GREATER_THAN_OR_EQUAL') return actual >= f.value;
            if (op === 'LESS_THAN') return actual < f.value;
            if (op === 'LESS_THAN_OR_EQUAL') return actual <= f.value;
            return true;
          })
        )
        .slice(0, maxDocs)
        .map(([id, data]) => ({ id, data: structuredClone(data) }));
      return rows;
    },
    async addDoc(col, data) {
      const id = `doc_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      getCol(col).set(id, structuredClone(data));
      return id;
    },
    async deleteDoc(col, docId) {
      getCol(col).delete(docId);
    },
    async findInvitationByCode() {
      return null;
    },
    async runTransaction(_idToken, fn) {
      const tx = {
        getDoc: async (col: string, docId: string) => {
          const val = getCol(col).get(docId);
          return val ? structuredClone(val) : null;
        },
        listDocs: async (col: string, maxDocs = 500) =>
          Array.from(getCol(col).entries())
            .slice(0, maxDocs)
            .map(([id, data]) => ({ id, data: structuredClone(data) })),
        queryDocs: async (col: string, filters: any[], maxDocs = 500) =>
          adapter.queryDocs!(col, filters, '', maxDocs),
        setDoc: async (col: string, docId: string, data: Record<string, any>) => {
          getCol(col).set(docId, structuredClone(data));
        },
        deleteDoc: async (col: string, docId: string) => {
          getCol(col).delete(docId);
        },
      };
      return fn(tx as any);
    },
  };

  return {
    store,
    adapter,
    getAll: (col) =>
      Array.from(getCol(col).entries()).map(([id, data]) => ({ id, data: structuredClone(data) })),
  };
}

function hashEndpointServerMatch(endpoint: string): string {
  return crypto.createHash('sha256').update(endpoint).digest('hex').slice(0, 20);
}

async function startTestServer(app: express.Express): Promise<{
  baseUrl: string;
  close: () => Promise<void>;
}> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function createTokenAuth(tokens: Record<string, PushVerifiedCaller>) {
  return async (req: Request): Promise<PushVerifiedCaller | null> => {
    const authHeader = String(req.headers.authorization || '');
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    return tokens[token] || null;
  };
}

function urlBase64ToUint8ArrayTest(base64String: string): Uint8Array {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  return new Uint8Array(Buffer.from(base64, 'base64'));
}

function loadRealServiceWorkerSandbox() {
  const swSource = fs.readFileSync(path.join(ROOT, 'public/sw.js'), 'utf8');
  const listeners = new Map<string, Array<(event: any) => void>>();
  const shownNotifications: Array<{ title: string; options: any }> = [];
  const openedUrls: string[] = [];
  const focusedClients: string[] = [];

  const mockSelf: any = {
    location: { origin: 'https://awkumclass.ai.studio' },
    addEventListener(type: string, fn: (event: any) => void) {
      const list = listeners.get(type) || [];
      list.push(fn);
      listeners.set(type, list);
    },
    skipWaiting: async () => undefined,
    registration: {
      showNotification: async (title: string, options: any) => {
        shownNotifications.push({ title, options });
      },
    },
    clients: {
      claim: async () => undefined,
      matchAll: async () => [],
      openWindow: async (url: string) => {
        openedUrls.push(url);
        return { url };
      },
    },
  };

  const context = vm.createContext({
    self: mockSelf,
    URL,
    Date,
    Promise,
    Response: class {},
    caches: { open: async () => ({ addAll: async () => undefined }), keys: async () => [] },
    indexedDB: { open: () => ({}) },
    console: { log: () => {}, warn: () => {}, error: () => {} },
  });

  vm.runInContext(swSource, context, { filename: 'public/sw.js' });

  return {
    listeners,
    shownNotifications,
    openedUrls,
    focusedClients,
    mockSelf,
  };
}

// ---------------------------------------------------------------------------
// Cases 1, 2, 11, 15, 16, 17, 21: Push dispatch, Firestore-only distinction,
// multi-device, 404/410 cleanup, transient failure resilience & secret safety
// ---------------------------------------------------------------------------
test('Cases 1, 2, 16, 17: Active subscription invokes sendNotificationFn; Firestore-only does not count as OS push; 404/410 cleaned & transient errors do not abort others', async () => {
  const mem = createInMemoryDb({
    users: {
      student_active: { uid: 'student_active', role: 'student', status: 'active' },
      student_no_sub: { uid: 'student_no_sub', role: 'student', status: 'active' },
      student_expired: { uid: 'student_expired', role: 'student', status: 'active' },
      student_transient: { uid: 'student_transient', role: 'student', status: 'active' },
    },
    pushSubscriptions: {
      student_active_dev1: {
        uid: 'student_active',
        subscription: {
          endpoint: 'https://fcm.googleapis.com/fcm/send/secret-token-active-1',
          keys: { p256dh: 'p256dh-active-1', auth: 'auth-active-1' },
        },
        preferences: { enabled: true, announcements: true },
      },
      student_expired_dev1: {
        uid: 'student_expired',
        subscription: {
          endpoint: 'https://fcm.googleapis.com/fcm/send/secret-token-expired-410',
          keys: { p256dh: 'p256dh-expired', auth: 'auth-expired' },
        },
        preferences: { enabled: true, announcements: true },
      },
      student_transient_dev1: {
        uid: 'student_transient',
        subscription: {
          endpoint: 'https://fcm.googleapis.com/fcm/send/secret-token-503',
          keys: { p256dh: 'p256dh-503', auth: 'auth-503' },
        },
        preferences: { enabled: true, announcements: true },
      },
    },
  });

  // Case 2: Firestore-only recipient (no pushSubscriptions) must NOT count as OS push
  let callsForNoSub = 0;
  const noSubRes = await fanOutNotificationsAndPush({
    db: mem.adapter,
    idToken: '',
    docIdPrefix: 'evt_no_sub',
    recipients: [{ uid: 'student_no_sub', role: 'student' }],
    category: 'announcements',
    eventType: 'announcement_published',
    title: 'In-app Only Check',
    body: 'Verifying Firestore-only does not count as OS push.',
    url: '/home',
    eventId: 'evt_no_sub_1',
    sendNotificationFn: async () => {
      callsForNoSub += 1;
      return { statusCode: 201 };
    },
  });
  assert.equal(noSubRes.inAppSent, 1, 'Firestore in-app notification should be written');
  assert.equal(noSubRes.pushSent, 0, 'Firestore-only write must NOT count as OS push');
  assert.equal(noSubRes.pushAcceptedByService, 0);
  assert.equal(noSubRes.deviceAttemptedCount, 0);
  assert.equal(callsForNoSub, 0);

  // Cases 1, 16, 17: Mixed active, 410 expired, and 503 transient failure in one campaign
  const sentPayloads: Array<{ endpoint: string; payload: any }> = [];
  const mixedRes = await fanOutNotificationsAndPush({
    db: mem.adapter,
    idToken: '',
    docIdPrefix: 'evt_mixed',
    recipients: [
      { uid: 'student_transient', role: 'student' },
      { uid: 'student_expired', role: 'student' },
      { uid: 'student_active', role: 'student' },
    ],
    category: 'announcements',
    eventType: 'announcement_published',
    title: 'Department Notice',
    body: 'Room changed to Lab 4.',
    url: '/home',
    eventId: 'evt_mixed_1',
    sendNotificationFn: async (sub, payloadStr) => {
      if (sub.endpoint.includes('expired-410')) {
        const err: any = new Error('Gone');
        err.statusCode = 410;
        throw err;
      }
      if (sub.endpoint.includes('503')) {
        const err: any = new Error('Transient unavailable');
        err.statusCode = 503;
        throw err;
      }
      sentPayloads.push({ endpoint: sub.endpoint, payload: JSON.parse(payloadStr) });
      return { statusCode: 201 };
    },
  });

  assert.equal(mixedRes.pushAcceptedByService, 1, 'Active recipient must still receive push despite other failures');
  assert.equal(mixedRes.pushRemoved, 1, '410 expired subscription must be cleaned up');
  assert.equal(mixedRes.pushFailed, 1, '503 transient failure must be recorded without aborting batch');
  assert.equal(sentPayloads.length, 1);
  assert.equal(sentPayloads[0].payload.title, 'Department Notice');
  assert.equal(sentPayloads[0].payload.body, 'Room changed to Lab 4.');
  assert.equal(
    await mem.adapter.getDoc('pushSubscriptions', 'student_expired_dev1', ''),
    null,
    'Expired 410 subscription document must be deleted from pushSubscriptions'
  );
  assert.ok(
    await mem.adapter.getDoc('pushSubscriptions', 'student_transient_dev1', ''),
    'Transient 503 subscription document must NOT be deleted'
  );
});

// ---------------------------------------------------------------------------
// Cases 3 & 4: Real public/sw.js push event & registration.showNotification inside waitUntil
// ---------------------------------------------------------------------------
test('Cases 3 & 4: public/sw.js handles flat & legacy push payloads and calls registration.showNotification inside event.waitUntil', async () => {
  const sw = loadRealServiceWorkerSandbox();
  const pushHandlers = sw.listeners.get('push') || [];
  assert.equal(pushHandlers.length, 1, 'public/sw.js must register exactly one push handler');

  // 1. Canonical flat backend payload (same shape as POST /api/push/test-self)
  const waitPromises1: Promise<any>[] = [];
  pushHandlers[0]({
    data: {
      json: () => ({
        title: 'AWKUM ClassHub — Push Test',
        body: 'Your phone is successfully receiving operating-system push notifications.',
        url: '/',
        category: 'announcements',
        eventId: 'push_test_100',
        icon: '/pwa-192x192.png',
        badge: '/pwa-badge-96x96.png',
        tag: 'push_test_100',
      }),
      text: () => '',
    },
    waitUntil: (p: Promise<any>) => waitPromises1.push(p),
  });
  assert.equal(waitPromises1.length, 1, 'push handler must call event.waitUntil');
  await Promise.all(waitPromises1);
  assert.equal(sw.shownNotifications.length, 1);
  assert.equal(sw.shownNotifications[0].title, 'AWKUM ClassHub — Push Test');
  assert.equal(
    sw.shownNotifications[0].options.body,
    'Your phone is successfully receiving operating-system push notifications.'
  );
  assert.equal(sw.shownNotifications[0].options.icon, '/pwa-192x192.png');
  assert.equal(sw.shownNotifications[0].options.badge, '/pwa-badge-96x96.png');
  assert.equal(sw.shownNotifications[0].options.tag, 'push_test_100');
  assert.equal(sw.shownNotifications[0].options.data.url, '/');

  // 2. Legacy nested { notification, data } format + external URL sanitization
  const waitPromises2: Promise<any>[] = [];
  pushHandlers[0]({
    data: {
      json: () => ({
        notification: {
          title: 'Legacy Format Alert',
          body: 'Nested payload still renders cleanly.',
          icon: 'https://evil.example/icon.png',
        },
        data: {
          url: 'https://evil.example/phish',
          category: 'cancellations',
          eventId: 'legacy_evt_1',
        },
      }),
      text: () => '',
    },
    waitUntil: (p: Promise<any>) => waitPromises2.push(p),
  });
  await Promise.all(waitPromises2);
  assert.equal(sw.shownNotifications.length, 2);
  assert.equal(sw.shownNotifications[1].title, 'Legacy Format Alert');
  assert.equal(sw.shownNotifications[1].options.body, 'Nested payload still renders cleanly.');
  assert.equal(
    sw.shownNotifications[1].options.icon,
    '/pwa-192x192.png',
    'External icon URLs must fall back to safe local icon'
  );
  assert.equal(
    sw.shownNotifications[1].options.data.url,
    '/home',
    'External target URLs must be rejected back to safe same-origin /home'
  );

  // 3. Plain-text fallback when event.data.json() throws
  const waitPromises3: Promise<any>[] = [];
  pushHandlers[0]({
    data: {
      json: () => {
        throw new Error('not json');
      },
      text: () => 'Plain text push fallback',
    },
    waitUntil: (p: Promise<any>) => waitPromises3.push(p),
  });
  await Promise.all(waitPromises3);
  assert.equal(sw.shownNotifications.length, 3);
  assert.equal(sw.shownNotifications[2].title, 'AWKUM ClassHub');
  assert.equal(sw.shownNotifications[2].options.body, 'Plain text push fallback');
});

// ---------------------------------------------------------------------------
// Cases 5 & 6: No `new Notification(` in src/, single root-scoped public/sw.js
// ---------------------------------------------------------------------------
test('Cases 5 & 6: Zero `new Notification(` usage in src/ and single root-scoped public/sw.js only', () => {
  const walk = (dir: string): string[] => {
    const out: string[] = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '__tests__' || entry.name === 'node_modules') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) out.push(...walk(full));
      else if (/\.(ts|tsx|js|jsx)$/.test(entry.name)) out.push(full);
    }
    return out;
  };

  const srcFiles = walk(path.join(ROOT, 'src'));
  for (const file of srcFiles) {
    const content = fs.readFileSync(file, 'utf8');
    assert.equal(
      /\bnew\s+Notification\s*\(/.test(content),
      false,
      `Found Android-incompatible "new Notification(" in ${path.relative(ROOT, file)}`
    );
    assert.equal(
      content.includes('firebase-messaging'),
      false,
      `Found prohibited FCM reference in ${path.relative(ROOT, file)}`
    );
  }

  // Only one service worker file in public/
  const publicFiles = fs.readdirSync(path.join(ROOT, 'public'));
  const swFiles = publicFiles.filter((f) => /sw.*\.js$|service[-_]?worker/i.test(f));
  assert.deepEqual(swFiles, ['sw.js'], 'Only public/sw.js must exist');

  // Only src/main.tsx registers /sw.js
  const registerFiles = srcFiles.filter((f) =>
    fs.readFileSync(f, 'utf8').includes('serviceWorker.register(')
  );
  assert.deepEqual(
    registerFiles.map((f) => path.relative(ROOT, f)),
    ['src/main.tsx'],
    'Only src/main.tsx should register the single root-scoped /sw.js'
  );
  const mainSrc = fs.readFileSync(path.join(ROOT, 'src/main.tsx'), 'utf8');
  assert.match(
    mainSrc,
    /navigator\.serviceWorker\s*\.register\(\s*['"]\/sw\.js['"]\s*,\s*\{\s*scope:\s*['"]\/['"]\s*\}\s*\)/
  );
});

// ---------------------------------------------------------------------------
// Cases 9 & 10: VAPID key mismatch repair & reuse without duplication
// ---------------------------------------------------------------------------
test('Cases 9 & 10: VAPID public key mismatch repairs subscription; matching valid subscription is reused', async () => {
  const keyA = webpush.generateVAPIDKeys().publicKey;
  const keyB = webpush.generateVAPIDKeys().publicKey;
  const keyABytes = urlBase64ToUint8ArrayTest(keyA);

  let unsubscribeCalls = 0;
  let subscribeCalls = 0;

  const existingSub: BrowserPushSubscriptionLike = {
    endpoint: 'https://fcm.googleapis.com/fcm/send/existing-sub-1',
    options: { applicationServerKey: keyABytes },
    toJSON: () => ({
      endpoint: 'https://fcm.googleapis.com/fcm/send/existing-sub-1',
      expirationTime: null,
      keys: { p256dh: 'valid-p256dh', auth: 'valid-auth' },
    }),
    unsubscribe: async () => {
      unsubscribeCalls += 1;
      return true;
    },
  };

  const pushManager: PushManagerLike = {
    getSubscription: async () => existingSub,
    subscribe: async (opts) => {
      subscribeCalls += 1;
      return {
        endpoint: 'https://fcm.googleapis.com/fcm/send/repaired-sub-2',
        options: { applicationServerKey: opts.applicationServerKey as ArrayBufferView },
        toJSON: () => ({
          endpoint: 'https://fcm.googleapis.com/fcm/send/repaired-sub-2',
          expirationTime: null,
          keys: { p256dh: 'repaired-p256dh', auth: 'repaired-auth' },
        }),
        unsubscribe: async () => true,
      };
    },
  };

  // Case 10: Matching key -> reuse without unsubscribing or re-subscribing
  const reuseRes = await reconcileBrowserPushSubscription({
    pushManager,
    vapidPublicKey: keyA,
  });
  assert.equal(reuseRes.reused, true);
  assert.equal(reuseRes.repaired, false);
  assert.equal(reuseRes.subscription.endpoint, existingSub.endpoint);
  assert.equal(unsubscribeCalls, 0);
  assert.equal(subscribeCalls, 0);

  // Case 9: Mismatched key -> unsubscribe stale & subscribe with new VAPID key
  const repairRes = await reconcileBrowserPushSubscription({
    pushManager,
    vapidPublicKey: keyB,
  });
  assert.equal(repairRes.reused, false);
  assert.equal(repairRes.repaired, true);
  assert.equal(repairRes.subscription.endpoint, 'https://fcm.googleapis.com/fcm/send/repaired-sub-2');
  assert.equal(unsubscribeCalls, 1);
  assert.equal(subscribeCalls, 1);
});

// ---------------------------------------------------------------------------
// Cases 7, 8, 11, 12, 13, 14, 15, 16, 21: Full HTTP tests for /api/push/*
// ---------------------------------------------------------------------------
test('Cases 7, 8, 11, 12, 13, 14, 15, 16, 21: Subscribe, Status, Self-Test Push security, rate limiting, multi-device, cleanup & zero secret leakage', async () => {
  const vapidKeys = webpush.generateVAPIDKeys();
  const prevPub = process.env.VAPID_PUBLIC_KEY;
  const prevPriv = process.env.VAPID_PRIVATE_KEY;
  const prevSub = process.env.VAPID_SUBJECT;
  const prevCron = process.env.NOTIFICATION_CRON_SECRET;

  process.env.VAPID_PUBLIC_KEY = vapidKeys.publicKey;
  process.env.VAPID_PRIVATE_KEY = vapidKeys.privateKey;
  process.env.VAPID_SUBJECT = 'mailto:classhub-notifications@awkum.edu.pk';
  process.env.NOTIFICATION_CRON_SECRET = 'super_secret_cron_value_that_must_never_leak_1234567890';
  resetVapidKeyBundleCache();

  const secretEndpointDev1 = 'https://fcm.googleapis.com/fcm/send/ULTRA-SECRET-ENDPOINT-DEV-1';
  const secretEndpointDev2 = 'https://updates.push.services.mozilla.com/wpush/v2/ULTRA-SECRET-DEV-2';
  const secretP256dh = 'SUPER_SECRET_P256DH_KEY_VALUE_12345';
  const secretAuth = 'SUPER_SECRET_AUTH_KEY_VALUE_67890';

  const mem = createInMemoryDb({
    users: {
      uid_alice: { uid: 'uid_alice', email: 'alice@awkum.edu.pk', role: 'student', status: 'active' },
      uid_bob: { uid: 'uid_bob', email: 'bob@awkum.edu.pk', role: 'student', status: 'active' },
    },
  });

  let nowMs = 1_780_000_000_000;
  let failMode: 'none' | 'transient_dev1' | 'gone_dev1' = 'none';
  const dispatched: Array<{ endpoint: string; payload: any }> = [];

  const app = express();
  app.use(express.json());
  app.use(
    '/api/push',
    createPushNotificationRouter({
      authenticate: createTokenAuth({
        alice_token: { uid: 'uid_alice', email: 'alice@awkum.edu.pk', idToken: 'alice_token' },
        bob_token: { uid: 'uid_bob', email: 'bob@awkum.edu.pk', idToken: 'bob_token' },
      }),
      db: mem.adapter,
      now: () => nowMs,
      testSelfRateLimitMax: 3,
      testSelfRateLimitWindowMs: 60_000,
      sendNotificationFn: async (sub, payloadStr) => {
        if (failMode === 'transient_dev1' && sub.endpoint === secretEndpointDev1) {
          const err: any = new Error(`Upstream failure for ${sub.endpoint}`);
          err.statusCode = 502;
          throw err;
        }
        if (failMode === 'gone_dev1' && sub.endpoint === secretEndpointDev1) {
          const err: any = new Error('Subscription expired');
          err.statusCode = 410;
          throw err;
        }
        dispatched.push({ endpoint: sub.endpoint, payload: JSON.parse(payloadStr) });
        return { statusCode: 201 };
      },
    })
  );

  const srv = await startTestServer(app);
  try {
    const assertNoSecretsLeaked = (rawText: string) => {
      for (const secret of [
        vapidKeys.privateKey,
        process.env.NOTIFICATION_CRON_SECRET!,
        secretEndpointDev1,
        secretEndpointDev2,
        secretP256dh,
        secretAuth,
      ]) {
        assert.equal(rawText.includes(secret), false, `Response leaked sensitive value: ${secret.slice(0, 10)}...`);
      }
    };

    // Case 13: Unauthenticated caller rejected with 401
    const unauthStatus = await fetch(`${srv.baseUrl}/api/push/subscription-status`);
    assert.equal(unauthStatus.status, 401);
    const unauthTest = await fetch(`${srv.baseUrl}/api/push/test-self`, { method: 'POST' });
    assert.equal(unauthTest.status, 401);

    // Case 8: Authenticated user with NO subscription receives no_subscription
    const noSubStatusRes = await fetch(`${srv.baseUrl}/api/push/subscription-status`, {
      headers: { Authorization: 'Bearer alice_token' },
    });
    const noSubStatusJson: any = await noSubStatusRes.json();
    assert.equal(noSubStatusJson.subscriptionExists, false);
    assert.equal(noSubStatusJson.activeDeviceCount, 0);

    const noSubTestRes = await fetch(`${srv.baseUrl}/api/push/test-self`, {
      method: 'POST',
      headers: { Authorization: 'Bearer alice_token', 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    const noSubTestRaw = await noSubTestRes.text();
    assertNoSecretsLeaked(noSubTestRaw);
    const noSubTestJson = JSON.parse(noSubTestRaw);
    assert.equal(noSubTestJson.success, false);
    assert.equal(noSubTestJson.status, 'no_subscription');
    assert.equal(noSubTestJson.subscriptionExists, false);
    assert.equal(noSubTestJson.pushAttempted, false);

    // Case 11 & 10: Subscribe saves against authenticated UID (ignoring spoofed body uid/role) & prevents duplicates on re-subscribe
    const subPayload1 = {
      uid: 'uid_bob',
      role: 'master_admin',
      subscription: {
        endpoint: secretEndpointDev1,
        expirationTime: null,
        keys: { p256dh: secretP256dh, auth: secretAuth },
      },
      preferences: { enabled: true, announcements: true },
    };
    const sub1 = await fetch(`${srv.baseUrl}/api/push/subscribe`, {
      method: 'POST',
      headers: { Authorization: 'Bearer alice_token', 'Content-Type': 'application/json' },
      body: JSON.stringify(subPayload1),
    });
    assert.equal(sub1.status, 200);
    // Re-subscribe same endpoint -> must update single doc without duplicate
    const sub1Dup = await fetch(`${srv.baseUrl}/api/push/subscribe`, {
      method: 'POST',
      headers: { Authorization: 'Bearer alice_token', 'Content-Type': 'application/json' },
      body: JSON.stringify(subPayload1),
    });
    assert.equal(sub1Dup.status, 200);
    const aliceSubsAfter1 = mem.getAll('pushSubscriptions').filter((d) => d.data.uid === 'uid_alice');
    assert.equal(aliceSubsAfter1.length, 1, 'Same endpoint must not create duplicate pushSubscriptions doc');
    assert.equal(aliceSubsAfter1[0].data.uid, 'uid_alice', 'Must save strictly under authenticated caller UID');
    assert.equal(aliceSubsAfter1[0].data.role, 'student', 'Must derive role strictly from Firestore userDoc');

    // Case 15: Multi-device support — register second device for Alice
    const sub2 = await fetch(`${srv.baseUrl}/api/push/subscribe`, {
      method: 'POST',
      headers: { Authorization: 'Bearer alice_token', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        subscription: {
          endpoint: secretEndpointDev2,
          expirationTime: null,
          keys: { p256dh: secretP256dh, auth: secretAuth },
        },
        preferences: { enabled: true, announcements: true },
      }),
    });
    assert.equal(sub2.status, 200);
    assert.equal(mem.getAll('pushSubscriptions').length, 2);

    // Verify computeOpaqueDeviceKeyHash matches backend hashEndpoint
    const dev1Hash = await computeOpaqueDeviceKeyHash(secretEndpointDev1);
    assert.equal(dev1Hash, hashEndpointServerMatch(secretEndpointDev1));

    const statusRes = await fetch(
      `${srv.baseUrl}/api/push/subscription-status?deviceKeyHash=${dev1Hash}`,
      { headers: { Authorization: 'Bearer alice_token' } }
    );
    const statusRaw = await statusRes.text();
    assertNoSecretsLeaked(statusRaw);
    const statusJson = JSON.parse(statusRaw);
    assert.equal(statusJson.subscriptionExists, true);
    assert.equal(statusJson.activeDeviceCount, 2);
    assert.equal(statusJson.currentDeviceMatched, true);
    assert.equal(statusJson.vapidConfigured, true);

    // Case 12: POST /api/push/test-self MUST reject attempts to target another UID or raw endpoint
    for (const badBody of [
      { targetUid: 'uid_bob' },
      { uid: 'uid_bob' },
      { recipientUids: ['uid_bob'] },
      { endpoint: secretEndpointDev1 },
    ]) {
      const rejectRes = await fetch(`${srv.baseUrl}/api/push/test-self`, {
        method: 'POST',
        headers: { Authorization: 'Bearer alice_token', 'Content-Type': 'application/json' },
        body: JSON.stringify(badBody),
      });
      assert.equal(rejectRes.status, 400);
      const rejJson: any = await rejectRes.json();
      assert.equal(rejJson.code, 'SELF_TEST_TARGET_FORBIDDEN');
    }

    // Case 15 + 21: Self-test with opaque deviceKeyHash targets ONLY current device & leaks zero secrets
    nowMs += 65_000; // reset rate window cleanly
    dispatched.length = 0;
    const testCurrentRes = await fetch(`${srv.baseUrl}/api/push/test-self`, {
      method: 'POST',
      headers: { Authorization: 'Bearer alice_token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceKeyHash: dev1Hash }),
    });
    assert.equal(testCurrentRes.status, 200);
    const testCurrentRaw = await testCurrentRes.text();
    assertNoSecretsLeaked(testCurrentRaw);
    const testCurrentJson = JSON.parse(testCurrentRaw);
    assert.equal(testCurrentJson.success, true);
    assert.equal(testCurrentJson.status, 'accepted_by_push_service');
    assert.equal(testCurrentJson.targetScope, 'current_device');
    assert.equal(testCurrentJson.matchedDeviceCount, 1);
    assert.equal(testCurrentJson.pushAttempted, true);
    assert.equal(testCurrentJson.pushAcceptedByService, 1);
    assert.equal(dispatched.length, 1);
    assert.equal(dispatched[0].endpoint, secretEndpointDev1);
    assert.equal(dispatched[0].payload.title, 'AWKUM ClassHub — Push Test');
    assert.equal(
      dispatched[0].payload.body,
      'Your phone is successfully receiving operating-system push notifications.'
    );
    assert.equal(dispatched[0].payload.url, '/');

    // Case 17 + 21: Multi-device self-test with transient failure on dev1 still succeeds on dev2 and leaks zero secrets
    dispatched.length = 0;
    failMode = 'transient_dev1';
    const testAllRes = await fetch(`${srv.baseUrl}/api/push/test-self`, {
      method: 'POST',
      headers: { Authorization: 'Bearer alice_token', 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    const testAllRaw = await testAllRes.text();
    assertNoSecretsLeaked(testAllRaw);
    const testAllJson = JSON.parse(testAllRaw);
    assert.equal(testAllJson.success, true);
    assert.equal(testAllJson.status, 'accepted_by_push_service');
    assert.equal(testAllJson.targetScope, 'all_user_devices');
    assert.equal(testAllJson.pushAcceptedByService, 1);
    assert.equal(testAllJson.pushFailed, 1);
    assert.equal(dispatched.length, 1);
    assert.equal(dispatched[0].endpoint, secretEndpointDev2);

    // Case 16 + 21: Self-test 410 expired subscription cleanup & zero secret leak on failure response
    failMode = 'gone_dev1';
    const testGoneRes = await fetch(`${srv.baseUrl}/api/push/test-self`, {
      method: 'POST',
      headers: { Authorization: 'Bearer alice_token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceKeyHash: dev1Hash }),
    });
    const testGoneRaw = await testGoneRes.text();
    assertNoSecretsLeaked(testGoneRaw);
    const testGoneJson = JSON.parse(testGoneRaw);
    assert.equal(testGoneJson.success, false);
    assert.equal(testGoneJson.status, 'no_subscription');
    assert.equal(testGoneJson.pushRemoved, 1);
    assert.equal(
      mem.getAll('pushSubscriptions').length,
      1,
      'Expired 410 device subscription must be deleted while second valid device remains'
    );

    // Case 14: 4th request within same 60s window triggers 429 rate limit
    const rateLimitedRes = await fetch(`${srv.baseUrl}/api/push/test-self`, {
      method: 'POST',
      headers: { Authorization: 'Bearer alice_token', 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(rateLimitedRes.status, 429);
    const rateJson: any = await rateLimitedRes.json();
    assert.equal(rateJson.code, 'RATE_LIMITED');
    assert.ok(Number(rateLimitedRes.headers.get('retry-after')) >= 1);
  } finally {
    await srv.close();
    if (prevPub === undefined) delete process.env.VAPID_PUBLIC_KEY;
    else process.env.VAPID_PUBLIC_KEY = prevPub;
    if (prevPriv === undefined) delete process.env.VAPID_PRIVATE_KEY;
    else process.env.VAPID_PRIVATE_KEY = prevPriv;
    if (prevSub === undefined) delete process.env.VAPID_SUBJECT;
    else process.env.VAPID_SUBJECT = prevSub;
    if (prevCron === undefined) delete process.env.NOTIFICATION_CRON_SECRET;
    else process.env.NOTIFICATION_CRON_SECRET = prevCron;
    resetVapidKeyBundleCache();
  }
});

// ---------------------------------------------------------------------------
// Cases 18, 19, 20: Phase 2 targeted announcements, Phase 3 calendar/timetable,
// and Phase 4 scheduler idempotency preserved intact
// ---------------------------------------------------------------------------
test('Cases 18, 19, 20: Phase 2 targeted announcements, Phase 3 Academic Calendar suppression, and Phase 4 scheduler idempotency remain intact', async () => {
  const cronSecret = 'test_phase4_cron_secret_preserved_0123456789abcdef0123456789abcd';
  const prevCron = process.env.NOTIFICATION_CRON_SECRET;
  const prevMode = process.env.SCHEDULER_AUTH_MODE;
  process.env.NOTIFICATION_CRON_SECRET = cronSecret;
  process.env.SCHEDULER_AUTH_MODE = 'secret';

  const mem = createInMemoryDb({
    academicClasses: {
      cls_bsse: { id: 'cls_bsse', name: 'BSSE 4th', status: 'active' },
    },
    sections: {
      sec_a: { id: 'sec_a', classId: 'cls_bsse', className: 'BSSE 4th', name: 'Section A', status: 'active' },
      sec_b: { id: 'sec_b', classId: 'cls_bsse', className: 'BSSE 4th', name: 'Section B', status: 'active' },
    },
    users: {
      cr_a: {
        uid: 'cr_a',
        email: 'cr.a@awkum.edu.pk',
        role: 'student',
        roles: ['student', 'cr'],
        isCR: true,
        crStatus: 'active',
        gender: 'male',
        classId: 'cls_bsse',
        sectionId: 'sec_a',
        assignedClass: 'BSSE 4th Section A',
        status: 'active',
      },
      stu_a_boy: {
        uid: 'stu_a_boy',
        email: 'boy.a@awkum.edu.pk',
        role: 'student',
        roles: ['student'],
        gender: 'male',
        classId: 'cls_bsse',
        sectionId: 'sec_a',
        assignedClass: 'BSSE 4th Section A',
        status: 'active',
      },
      stu_b_boy: {
        uid: 'stu_b_boy',
        email: 'boy.b@awkum.edu.pk',
        role: 'student',
        roles: ['student'],
        gender: 'male',
        classId: 'cls_bsse',
        sectionId: 'sec_b',
        assignedClass: 'BSSE 4th Section B',
        status: 'active',
      },
    },
    crAssignments: {
      cra_1: {
        id: 'cra_1',
        studentUid: 'cr_a',
        classId: 'cls_bsse',
        sectionId: 'sec_a',
        assignedClass: 'BSSE 4th Section A',
        status: 'active',
      },
    },
    studentEnrollments: {
      stu_a_boy: {
        studentUid: 'stu_a_boy',
        classId: 'cls_bsse',
        sectionId: 'sec_a',
        assignedClass: 'BSSE 4th Section A',
        status: 'active',
      },
      stu_b_boy: {
        studentUid: 'stu_b_boy',
        classId: 'cls_bsse',
        sectionId: 'sec_b',
        assignedClass: 'BSSE 4th Section B',
        status: 'active',
      },
    },
    pushSubscriptions: {
      sub_a: {
        uid: 'stu_a_boy',
        subscription: {
          endpoint: 'https://fcm.googleapis.com/fcm/send/sec-a-boy',
          keys: { p256dh: 'p256dh-a', auth: 'auth-a' },
        },
        preferences: { enabled: true, announcements: true, scheduleReminders: true },
      },
      sub_b: {
        uid: 'stu_b_boy',
        subscription: {
          endpoint: 'https://fcm.googleapis.com/fcm/send/sec-b-boy',
          keys: { p256dh: 'p256dh-b', auth: 'auth-b' },
        },
        preferences: { enabled: true, announcements: true, scheduleReminders: true },
      },
    },
    schedules: {
      schedule_bsse_4th_section_a: {
        id: 'schedule_bsse_4th_section_a',
        classId: 'BSSE 4th Section A',
        sectionId: 'sec_a',
        status: 'published',
        items: [
          {
            id: 'slot_mon_1',
            day: 'Mon',
            startTime: '09:00',
            endTime: '10:00',
            subjectId: 'sub_os',
            subjectName: 'Operating Systems',
            subjectCode: 'CS-301',
            room: 'Room 101',
          },
        ],
      },
    },
    academicCalendarSettings: {
      default: {
        id: 'default',
        timezone: 'Asia/Karachi',
        weekendDays: ['Sat', 'Sun'],
        semesterStartDate: '2026-01-01',
        semesterEndDate: '2026-12-31',
      },
    },
    academicCalendar: {
      holiday_mon: {
        id: 'holiday_mon',
        title: 'Campus Holiday',
        type: 'holiday',
        scope: 'institution',
        startDate: '2026-05-04',
        endDate: '2026-05-04',
        status: 'active',
      },
    },
  });

  // Start at Monday 2026-05-04 07:30 AM PKT (02:30 UTC) — holiday!
  let currentNowMs = Date.parse('2026-05-04T02:30:00.000Z');
  const sentEndpoints: string[] = [];

  const controller = createScheduleNotificationController({
    authenticate: createTokenAuth({
      cr_a_token: { uid: 'cr_a', email: 'cr.a@awkum.edu.pk', idToken: 'cr_a_token' },
    }),
    db: mem.adapter,
    now: () => currentNowMs,
    sendNotificationFn: async (sub) => {
      sentEndpoints.push(sub.endpoint);
      return { statusCode: 201 };
    },
  });

  const app = express();
  app.use(express.json());
  app.use('/api/notifications', controller.router);
  const srv = await startTestServer(app);

  try {
    // Case 18: CR A targeting Section B is blocked (403); CR A targeting Section A pushes ONLY to Section A
    const crossSectionRes = await fetch(`${srv.baseUrl}/api/notifications/broadcast-event`, {
      method: 'POST',
      headers: { Authorization: 'Bearer cr_a_token', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        category: 'announcements',
        eventType: 'announcement_published',
        title: 'Cross Section Attempt',
        body: 'Should be rejected.',
        eventId: 'ann_cross_1',
        classId: 'cls_bsse',
        sectionId: 'sec_b',
        targetClass: 'BSSE 4th Section B',
      }),
    });
    assert.equal(crossSectionRes.status, 403);
    assert.equal(sentEndpoints.length, 0);

    const ownSectionRes = await fetch(`${srv.baseUrl}/api/notifications/broadcast-event`, {
      method: 'POST',
      headers: { Authorization: 'Bearer cr_a_token', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        category: 'announcements',
        eventType: 'announcement_published',
        title: 'Section A Update',
        body: 'Bring lab manual.',
        eventId: 'ann_sec_a_1',
        classId: 'cls_bsse',
        sectionId: 'sec_a',
        targetClass: 'BSSE 4th Section A',
      }),
    });
    assert.equal(ownSectionRes.status, 200);
    assert.deepEqual(sentEndpoints, ['https://fcm.googleapis.com/fcm/send/sec-a-boy']);

    // Case 19: Holiday (2026-05-04 07:30 AM PKT) suppresses 7:30 AM scheduled push
    sentEndpoints.length = 0;
    const holidayTick = await fetch(`${srv.baseUrl}/api/notifications/scheduler/tick`, {
      method: 'POST',
      headers: { 'X-Cron-Secret': cronSecret },
    });
    assert.equal(holidayTick.status, 200);
    assert.equal(sentEndpoints.length, 0, 'Holiday must suppress scheduled OS push');

    // Case 19 + 20: Next working Monday (2026-05-11 07:30 AM PKT = 02:30 UTC) dispatches ONCE and second tick is idempotent
    currentNowMs = Date.parse('2026-05-11T02:30:00.000Z');
    const tick1 = await fetch(`${srv.baseUrl}/api/notifications/scheduler/tick`, {
      method: 'POST',
      headers: { 'X-Cron-Secret': cronSecret },
    });
    assert.equal(tick1.status, 200);
    assert.deepEqual(sentEndpoints, ['https://fcm.googleapis.com/fcm/send/sec-a-boy']);

    // Repeat tick on same morning window -> zero duplicate OS pushes
    const tick2 = await fetch(`${srv.baseUrl}/api/notifications/scheduler/tick`, {
      method: 'POST',
      headers: { 'X-Cron-Secret': cronSecret },
    });
    assert.equal(tick2.status, 200);
    assert.equal(sentEndpoints.length, 1, 'Idempotent Phase 4 scheduler must not send duplicate push');
  } finally {
    await srv.close();
    if (prevCron === undefined) delete process.env.NOTIFICATION_CRON_SECRET;
    else process.env.NOTIFICATION_CRON_SECRET = prevCron;
    if (prevMode === undefined) delete process.env.SCHEDULER_AUTH_MODE;
    else process.env.SCHEDULER_AUTH_MODE = prevMode;
  }
});

// ---------------------------------------------------------------------------
// Case 7 (client-side runtime & UI): Permission denied / unsupported / no-subscription
// ---------------------------------------------------------------------------
test('Case 7: Permission denied state handled accurately in runtime diagnostics, self-test guard, and UI', async () => {
  const prevWindow = (globalThis as any).window;
  const prevNavigator = (globalThis as any).navigator;
  const prevNotification = (globalThis as any).Notification;

  try {
    const fakeNotification = { permission: 'denied' };
    Object.defineProperty(globalThis, 'window', {
      value: { Notification: fakeNotification, PushManager: function PushManager() {} },
      configurable: true,
    });
    Object.defineProperty(globalThis, 'navigator', {
      value: { serviceWorker: {} },
      configurable: true,
    });
    Object.defineProperty(globalThis, 'Notification', {
      value: fakeNotification,
      configurable: true,
    });

    const diag = await inspectPushSubscriptionLifecycle({ verifyWithServer: false });
    assert.equal(diag.status, 'permission_denied');
    assert.equal(diag.statusLabel, 'Permission denied');
    assert.equal(diag.permission, 'denied');

    const selfTest = await sendSelfTestPushNotification();
    assert.equal(selfTest.success, false);
    assert.equal(selfTest.status, 'permission_not_granted');
    assert.equal(selfTest.pushAttempted, false);
  } finally {
    if (prevWindow === undefined) delete (globalThis as any).window;
    else Object.defineProperty(globalThis, 'window', { value: prevWindow, configurable: true });
    if (prevNavigator === undefined) delete (globalThis as any).navigator;
    else Object.defineProperty(globalThis, 'navigator', { value: prevNavigator, configurable: true });
    if (prevNotification === undefined) delete (globalThis as any).Notification;
    else Object.defineProperty(globalThis, 'Notification', { value: prevNotification, configurable: true });
  }

  const cardSrc = fs.readFileSync(
    path.join(ROOT, 'src/components/common/PwaNotificationSetupCard.tsx'),
    'utf8'
  );
  const serviceSrc = fs.readFileSync(
    path.join(ROOT, 'src/lib/pwaNotificationService.ts'),
    'utf8'
  );

  for (const label of [
    'Unsupported browser',
    'Permission not requested',
    'Permission denied',
    'Permission granted but no subscription',
    'Subscription active and synchronized',
    'Subscription synchronization failed',
  ]) {
    assert.ok(serviceSrc.includes(label), `Missing push status label: ${label}`);
  }

  assert.ok(cardSrc.includes('Send Test Push to This Device'));
  assert.ok(cardSrc.includes('accepted_by_push_service'));
  assert.ok(cardSrc.includes('Android &amp; Browser Notification Checklist'));
  assert.equal(cardSrc.includes('delivered_to_device'), false, 'UI must never claim delivered_to_device');
});

// ---------------------------------------------------------------------------
// WebAPK Standalone PWA Notification Ownership & Monochrome Badge Verification
// ---------------------------------------------------------------------------
test('Installed PWA manifest and transparent monochrome badge are configured for Android WebAPK notification ownership', () => {
  const manifestRaw = fs.readFileSync(path.join(ROOT, 'public/manifest.json'), 'utf8');
  const manifest = JSON.parse(manifestRaw);

  assert.equal(manifest.id, '/');
  assert.equal(manifest.scope, '/');
  assert.equal(manifest.start_url, '/');
  assert.equal(manifest.display, 'standalone');
  assert.equal(manifest.prefer_related_applications, false);
  assert.equal(manifest.launch_handler?.client_mode, 'focus-existing');
  assert.ok(Array.isArray(manifest.icons));

  assert.ok(
    manifest.icons.some((i: any) => i.sizes === '192x192' && i.purpose === 'any'),
    'Manifest must declare 192x192 any icon for WebAPK'
  );
  assert.ok(
    manifest.icons.some((i: any) => i.sizes === '512x512' && i.purpose === 'any'),
    'Manifest must declare 512x512 any icon for WebAPK'
  );
  assert.ok(
    manifest.icons.some((i: any) => i.purpose === 'maskable'),
    'Manifest must declare maskable icon for Android adaptive icons'
  );
  assert.ok(
    manifest.icons.some((i: any) => i.src === '/pwa-badge-96x96.png' && i.purpose === 'monochrome'),
    'Manifest must declare monochrome notification badge icon'
  );

  // Verify public/pwa-badge-96x96.png is a valid 96x96 RGBA PNG (color type 6 = transparent alpha channel)
  const badgePath = path.join(ROOT, 'public/pwa-badge-96x96.png');
  assert.ok(fs.existsSync(badgePath), 'public/pwa-badge-96x96.png must exist');
  const buf = fs.readFileSync(badgePath);
  assert.equal(buf.slice(0, 8).toString('hex'), '89504e470d0a1a0a', 'Valid PNG signature');
  assert.equal(buf.readUInt32BE(16), 96, 'Badge width must be 96px');
  assert.equal(buf.readUInt32BE(20), 96, 'Badge height must be 96px');
  assert.equal(buf[25], 6, 'Badge PNG must be RGBA (color type 6) with transparency for Android status bar');
});
