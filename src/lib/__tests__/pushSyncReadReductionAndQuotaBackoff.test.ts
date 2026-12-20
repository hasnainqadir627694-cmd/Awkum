import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import express from 'express';
import * as webpushModule from 'web-push';

const webpush: typeof webpushModule =
  (webpushModule as unknown as { default?: typeof webpushModule }).default || webpushModule;

import {
  createPushNotificationRouter,
  resetVapidKeyBundleCache,
  type PushDbAdapter,
  type PushVerifiedCaller,
} from '../../server/pushNotificationHandler';
import {
  computeOpaqueDeviceKeyHash,
  DEFAULT_PWA_NOTIFICATION_PREFS,
  enablePwaDeviceNotifications,
  inspectPushSubscriptionLifecycle,
  resetPushClientRuntimeCachesForTesting,
  setPushAuthOverrideForTesting,
  setRootServiceWorkerRegistrar,
  syncExistingPushSubscription,
  writeLocalPwaNotificationPrefs,
  type BrowserPushSubscriptionLike,
} from '../pwaNotificationService';

function decodeKeyBytes(vapidPublicKey: string): Uint8Array {
  const unpadded = vapidPublicKey.replace(/=+$/, '');
  const pad = '='.repeat((4 - (unpadded.length % 4)) % 4);
  const b64 = (unpadded + pad).replace(/-/g, '+').replace(/_/g, '/');
  const raw = Buffer.from(b64, 'base64');
  return new Uint8Array(raw);
}

function createFakeSubscription(params: {
  endpoint: string;
  applicationServerKey: Uint8Array;
}): BrowserPushSubscriptionLike {
  return {
    endpoint: params.endpoint,
    options: { applicationServerKey: params.applicationServerKey },
    unsubscribe: async () => true,
    toJSON: () => ({
      endpoint: params.endpoint,
      expirationTime: null,
      keys: {
        p256dh: 'BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM',
        auth: 'tBHItJI5svbpez7KI4CCXg',
      },
    }),
  };
}

function installMockBrowserEnv(params: {
  baseUrl: string;
  permission: NotificationPermission;
  subscription: BrowserPushSubscriptionLike | null;
}) {
  const prevWindow = (globalThis as any).window;
  const prevNavigator = (globalThis as any).navigator;
  const prevNotification = (globalThis as any).Notification;
  const prevFetch = globalThis.fetch;
  const prevLocalStorage = (globalThis as any).localStorage;
  const prevSessionStorage = (globalThis as any).sessionStorage;
  const prevCustomEvent = (globalThis as any).CustomEvent;

  const ls = new Map<string, string>();
  const ss = new Map<string, string>();
  const dispatchedEvents: Array<{ type: string; detail: any }> = [];

  const mockLocalStorage = {
    getItem: (k: string) => ls.get(k) ?? null,
    setItem: (k: string, v: string) => ls.set(k, String(v)),
    removeItem: (k: string) => ls.delete(k),
    clear: () => ls.clear(),
    get length() {
      return ls.size;
    },
    key: (i: number) => Array.from(ls.keys())[i] ?? null,
  };

  const mockSessionStorage = {
    getItem: (k: string) => ss.get(k) ?? null,
    setItem: (k: string, v: string) => ss.set(k, String(v)),
    removeItem: (k: string) => ss.delete(k),
    clear: () => ss.clear(),
    get length() {
      return ss.size;
    },
    key: (i: number) => Array.from(ss.keys())[i] ?? null,
  };

  const reg = {
    active: { state: 'activated' },
    pushManager: {
      getSubscription: async () => params.subscription,
      subscribe: async () => params.subscription,
    },
  };

  class MockCustomEvent<T = any> {
    type: string;
    detail: T;
    constructor(type: string, init?: { detail?: T }) {
      this.type = type;
      this.detail = init?.detail as T;
    }
  }

  (globalThis as any).CustomEvent = MockCustomEvent;
  (globalThis as any).localStorage = mockLocalStorage;
  (globalThis as any).sessionStorage = mockSessionStorage;
  (globalThis as any).Notification = {
    permission: params.permission,
    requestPermission: async () => params.permission,
  };
  (globalThis as any).window = {
    Notification: (globalThis as any).Notification,
    localStorage: mockLocalStorage,
    sessionStorage: mockSessionStorage,
    PushManager: class {},
    matchMedia: () => ({ matches: true }),
    dispatchEvent: (evt: any) => {
      dispatchedEvents.push({ type: evt?.type, detail: evt?.detail });
      return true;
    },
  };
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    writable: true,
    value: {
      serviceWorker: {
        getRegistration: async () => reg,
        ready: Promise.resolve(reg),
      },
    },
  });

  let fetchCalls: Array<{ path: string; method: string }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const rawUrl = typeof input === 'string' ? input : input.toString();
    const resolvedUrl = rawUrl.startsWith('/') ? `${params.baseUrl}${rawUrl}` : rawUrl;
    const parsed = new URL(resolvedUrl);
    fetchCalls.push({ path: parsed.pathname + parsed.search, method: init?.method || 'GET' });
    return prevFetch(resolvedUrl, init);
  }) as typeof fetch;

  return {
    getFetchCalls: () => [...fetchCalls],
    resetFetchCalls: () => {
      fetchCalls = [];
    },
    getDispatchedEvents: () => [...dispatchedEvents],
    restore: () => {
      setPushAuthOverrideForTesting(null);
      setRootServiceWorkerRegistrar(null);
      resetPushClientRuntimeCachesForTesting();
      (globalThis as any).window = prevWindow;
      if (prevNavDesc) {
        Object.defineProperty(globalThis, 'navigator', prevNavDesc);
      } else {
        Object.defineProperty(globalThis, 'navigator', {
          configurable: true,
          writable: true,
          value: prevNavigator,
        });
      }
      (globalThis as any).Notification = prevNotification;
      globalThis.fetch = prevFetch;
      (globalThis as any).localStorage = prevLocalStorage;
      (globalThis as any).sessionStorage = prevSessionStorage;
      (globalThis as any).CustomEvent = prevCustomEvent;
    },
  };
}

async function startServer(app: express.Express) {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test('Server push routes eliminate double reads on empty passive status checks and avoid listDocs scans in PUT /preferences', async () => {
  const vapid = webpush.generateVAPIDKeys();
  process.env.VAPID_PUBLIC_KEY = vapid.publicKey;
  process.env.VAPID_PRIVATE_KEY = vapid.privateKey;
  process.env.VAPID_SUBJECT = 'mailto:classhub-notifications@awkum.edu.pk';
  resetVapidKeyBundleCache();

  const store = new Map<string, Map<string, Record<string, any>>>([
    [
      'users',
      new Map([
        [
          'uid_opt_1',
          {
            uid: 'uid_opt_1',
            email: 'opt1@awkum.edu.pk',
            role: 'student',
            status: 'active',
          },
        ],
      ]),
    ],
    ['pushSubscriptions', new Map()],
  ]);

  let opLog: string[] = [];
  let onSubChangedCalls = 0;

  const instrumentedDb: PushDbAdapter = {
    async getDoc(col, docId) {
      opLog.push(`getDoc:${col}:${docId}`);
      return store.get(col)?.get(docId) ?? null;
    },
    async setDoc(col, docId, data) {
      opLog.push(`setDoc:${col}:${docId}`);
      if (!store.has(col)) store.set(col, new Map());
      store.get(col)!.set(docId, structuredClone(data));
    },
    async listDocs(col) {
      opLog.push(`listDocs:${col}`);
      return Array.from(store.get(col)?.entries() || []).map(([id, data]) => ({ id, data }));
    },
    async queryDocs(col, filters) {
      opLog.push(`queryDocs:${col}`);
      return Array.from(store.get(col)?.entries() || [])
        .filter(([, data]) =>
          filters.every((f) => (f.op === 'IN' && Array.isArray(f.value) ? f.value.includes(data?.[f.field]) : data?.[f.field] === f.value))
        )
        .map(([id, data]) => ({ id, data }));
    },
    async addDoc() {
      return 'unused';
    },
    async findInvitationByCode() {
      return null;
    },
    async runTransaction(_idToken, fn) {
      const tx = {
        getDoc: (col: string, id: string) => instrumentedDb.getDoc(col, id, ''),
        listDocs: (col: string, maxDocs = 500) => instrumentedDb.listDocs(col, '', maxDocs),
        queryDocs: (col: string, filters: any[], maxDocs = 500) =>
          instrumentedDb.queryDocs!(col, filters, '', maxDocs),
        setDoc: (col: string, id: string, data: Record<string, any>) =>
          instrumentedDb.setDoc(col, id, data, ''),
        deleteDoc: async () => {},
      };
      return fn(tx as any);
    },
  };

  const app = express();
  app.use(express.json());
  app.use(
    '/api/push',
    createPushNotificationRouter({
      authenticate: async (): Promise<PushVerifiedCaller> => ({
        uid: 'uid_opt_1',
        email: 'opt1@awkum.edu.pk',
        idToken: 'tok_opt_1',
      }),
      db: instrumentedDb,
      sendNotificationFn: async () => ({ statusCode: 201 }),
      onSubscriptionChanged: async () => {
        onSubChangedCalls += 1;
      },
    })
  );

  const srv = await startServer(app);
  try {
    const endpoint = 'https://fcm.googleapis.com/fcm/send/opt_device_1';
    const hash = await computeOpaqueDeviceKeyHash(endpoint);
    assert.ok(hash);

    // 1. Passive GET /subscription-status with 0 saved subscriptions: queryDocs ONLY (zero redundant getDoc!)
    opLog = [];
    const passiveRes = await fetch(`${srv.baseUrl}/api/push/subscription-status?deviceKeyHash=${hash}`);
    assert.equal(passiveRes.status, 200);
    assert.deepEqual(opLog, ['queryDocs:pushSubscriptions']);

    // 2. PUT /preferences with 0 matching subscriptions must NOT scan listDocs(100) and must NOT trigger onSubscriptionChanged
    opLog = [];
    onSubChangedCalls = 0;
    const prefEmptyRes = await fetch(`${srv.baseUrl}/api/push/preferences`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ preferences: { ...DEFAULT_PWA_NOTIFICATION_PREFS, enabled: true }, deviceKeyHash: hash }),
    });
    assert.equal(prefEmptyRes.status, 200);
    assert.equal(opLog.some((o) => o.startsWith('listDocs:')), false, 'PUT /preferences must never scan listDocs when queryDocs succeeded');
    assert.equal(onSubChangedCalls, 0, 'Must not trigger index rebuild when 0 subscriptions updated');

    // 3. afterWrite=1 STILL checks deterministic getDoc when queryDocs returns 0 docs (read-after-write consistency)
    opLog = [];
    const afterWriteRes = await fetch(`${srv.baseUrl}/api/push/subscription-status?deviceKeyHash=${hash}&afterWrite=1`);
    assert.equal(afterWriteRes.status, 200);
    assert.deepEqual(opLog, ['queryDocs:pushSubscriptions', `getDoc:pushSubscriptions:uid_opt_1_${hash}`]);

    // 4. Subscribe once, then PUT /preferences with IDENTICAL prefs skips redundant setDoc & onSubscriptionChanged
    await fetch(`${srv.baseUrl}/api/push/subscribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        subscription: createFakeSubscription({ endpoint, applicationServerKey: decodeKeyBytes(vapid.publicKey) }).toJSON(),
        preferences: { ...DEFAULT_PWA_NOTIFICATION_PREFS, enabled: true },
      }),
    });
    opLog = [];
    onSubChangedCalls = 0;
    const noopPrefRes = await fetch(`${srv.baseUrl}/api/push/preferences`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ preferences: { ...DEFAULT_PWA_NOTIFICATION_PREFS, enabled: true }, deviceKeyHash: hash }),
    });
    assert.equal(noopPrefRes.status, 200);
    assert.equal(opLog.some((o) => o.startsWith('setDoc:')), false, 'Identical preferences must not issue redundant Firestore setDoc writes');
    assert.equal(onSubChangedCalls, 0);

    // 5. PUT /preferences with CHANGED prefs writes setDoc and triggers onSubscriptionChanged
    opLog = [];
    const changedPrefRes = await fetch(`${srv.baseUrl}/api/push/preferences`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ preferences: { ...DEFAULT_PWA_NOTIFICATION_PREFS, enabled: true, marks: false }, deviceKeyHash: hash }),
    });
    assert.equal(changedPrefRes.status, 200);
    assert.equal(opLog.some((o) => o === `setDoc:pushSubscriptions:uid_opt_1_${hash}`), true);
    assert.equal(onSubChangedCalls, 1);
  } finally {
    await srv.close();
    resetVapidKeyBundleCache();
  }
});

test('Client push lifecycle coalesces concurrent checks, enforces HTTP 503 quota cooldown unless forced, and deduplicates syncExistingPushSubscription', async () => {
  const vapid = webpush.generateVAPIDKeys();
  process.env.VAPID_PUBLIC_KEY = vapid.publicKey;
  process.env.VAPID_PRIVATE_KEY = vapid.privateKey;
  process.env.VAPID_SUBJECT = 'mailto:classhub-notifications@awkum.edu.pk';
  resetVapidKeyBundleCache();

  let simulateQuota503 = false;
  let statusHits = 0;
  let subscribeHits = 0;

  const store = new Map<string, Map<string, Record<string, any>>>([
    [
      'users',
      new Map([
        [
          'uid_client_opt',
          { uid: 'uid_client_opt', email: 'client@awkum.edu.pk', role: 'student', status: 'active' },
        ],
      ]),
    ],
    ['pushSubscriptions', new Map()],
  ]);

  const dbAdapter: PushDbAdapter = {
    async getDoc(col, docId) {
      if (simulateQuota503 && col === 'pushSubscriptions') {
        const err: any = new Error('8 RESOURCE_EXHAUSTED: Firestore quota exceeded');
        err.isAdminFirestoreError = true;
        err.rawErrorCode = 8;
        err.firebaseErrorCode = 'RESOURCE_EXHAUSTED';
        throw err;
      }
      return store.get(col)?.get(docId) ?? null;
    },
    async setDoc(col, docId, data) {
      if (!store.has(col)) store.set(col, new Map());
      store.get(col)!.set(docId, structuredClone(data));
    },
    async listDocs(col) {
      return Array.from(store.get(col)?.entries() || []).map(([id, data]) => ({ id, data }));
    },
    async queryDocs(col, filters) {
      if (simulateQuota503 && col === 'pushSubscriptions') {
        const err: any = new Error('8 RESOURCE_EXHAUSTED: Firestore quota exceeded');
        err.isAdminFirestoreError = true;
        err.rawErrorCode = 8;
        err.firebaseErrorCode = 'RESOURCE_EXHAUSTED';
        throw err;
      }
      return Array.from(store.get(col)?.entries() || [])
        .filter(([, data]) => filters.every((f) => data?.[f.field] === f.value))
        .map(([id, data]) => ({ id, data }));
    },
    async addDoc() {
      return 'unused';
    },
    async findInvitationByCode() {
      return null;
    },
    async runTransaction(_idToken, fn) {
      const tx = {
        getDoc: (col: string, id: string) => dbAdapter.getDoc(col, id, ''),
        listDocs: (col: string, maxDocs = 500) => dbAdapter.listDocs(col, '', maxDocs),
        queryDocs: (col: string, filters: any[], maxDocs = 500) =>
          dbAdapter.queryDocs!(col, filters, '', maxDocs),
        setDoc: (col: string, id: string, data: Record<string, any>) =>
          dbAdapter.setDoc(col, id, data, ''),
        deleteDoc: async () => {},
      };
      return fn(tx as any);
    },
  };

  const app = express();
  app.use(express.json());
  const pushRouter = createPushNotificationRouter({
    authenticate: async (): Promise<PushVerifiedCaller> => ({
      uid: 'uid_client_opt',
      email: 'client@awkum.edu.pk',
      idToken: 'tok_client_opt',
    }),
    db: dbAdapter,
    sendNotificationFn: async () => ({ statusCode: 201 }),
  });
  app.use('/api/push', (req, res, next) => {
    if (req.path === '/subscription-status') statusHits += 1;
    if (req.path === '/subscribe') subscribeHits += 1;
    return pushRouter(req, res, next);
  });

  const srv = await startServer(app);
  const sub = createFakeSubscription({
    endpoint: 'https://fcm.googleapis.com/fcm/send/client_opt_sub_1',
    applicationServerKey: decodeKeyBytes(vapid.publicKey),
  });
  let env: ReturnType<typeof installMockBrowserEnv> | null = null;
  try {
    env = installMockBrowserEnv({
      baseUrl: srv.baseUrl,
      permission: 'granted',
      subscription: sub,
    });
    setPushAuthOverrideForTesting({
      authStateReady: async () => {},
      getCurrentUser: () => ({ uid: 'uid_client_opt', getIdToken: async () => 'tok_client_opt' }),
    });
    writeLocalPwaNotificationPrefs('uid_client_opt', { ...DEFAULT_PWA_NOTIFICATION_PREFS, enabled: true }, { silent: true });

    // 1. Concurrent inspectPushSubscriptionLifecycle calls coalesce into a single HTTP request
    statusHits = 0;
    const [d1, d2] = await Promise.all([
      inspectPushSubscriptionLifecycle({ verifyWithServer: true }),
      inspectPushSubscriptionLifecycle({ verifyWithServer: true }),
    ]);
    assert.equal(statusHits, 1, 'Concurrent banner + card mounts must coalesce into 1 /subscription-status request');
    assert.equal(d1.errorCode, 'SUBSCRIPTION_NOT_FOUND');
    assert.equal(d2.errorCode, 'SUBSCRIPTION_NOT_FOUND');

    // 2. Repeated syncExistingPushSubscription calls with same scope & endpoint sync ONCE and skip redundant calls
    subscribeHits = 0;
    statusHits = 0;
    const firstSync = await syncExistingPushSubscription({
      uid: 'uid_client_opt',
      email: 'client@awkum.edu.pk',
      role: 'student',
      classId: 'c1',
      sectionId: 's1',
      assignedClass: 'BSSE 1A',
    });
    assert.equal(firstSync.pushSubscribed, true);
    assert.equal(subscribeHits, 1);
    assert.equal(statusHits, 0); // Post-subscribe GET /subscription-status removed; POST /subscribe saved confirmation is authoritative

    const secondSync = await syncExistingPushSubscription({
      uid: 'uid_client_opt',
      email: 'client@awkum.edu.pk',
      role: 'student',
      classId: 'c1',
      sectionId: 's1',
      assignedClass: 'BSSE 1A',
    });
    assert.equal(secondSync.pushSubscribed, true);
    assert.equal(subscribeHits, 1, 'Second hydration call with identical scope must make 0 /subscribe requests');
    assert.equal(statusHits, 0, 'Second hydration call with identical scope must make 0 /subscription-status requests');

    // 3. HTTP 503 FIRESTORE_QUOTA_EXHAUSTED sets cooldown, stopping background polling until forced/manual retry
    simulateQuota503 = true;
    statusHits = 0;
    const quotaFail = await inspectPushSubscriptionLifecycle({ verifyWithServer: true });
    assert.equal(quotaFail.status, 'sync_failed');
    assert.equal(quotaFail.httpStatus, 503);
    assert.equal(quotaFail.serverErrorCode, 'FIRESTORE_QUOTA_EXHAUSTED');
    assert.equal(statusHits, 1);

    // Passive retry & background syncExistingPushSubscription must NOT hit server during cooldown
    const blockedPassive = await inspectPushSubscriptionLifecycle({ verifyWithServer: true });
    assert.equal(blockedPassive.httpStatus, 503);
    assert.equal(statusHits, 1, 'Passive check must respect 503 quota cooldown');

    const blockedBgSync = await syncExistingPushSubscription({
      uid: 'uid_client_opt',
      email: 'client@awkum.edu.pk',
      role: 'student',
      classId: 'c1',
      sectionId: 's2', // even changed scope backs off during quota outage
      assignedClass: 'BSSE 1B',
    });
    assert.equal(blockedBgSync.httpStatus, 503);
    assert.equal(subscribeHits, 1);

    // Manual force retry or user-triggered enable clears cooldown and reaches server once quota recovers
    simulateQuota503 = false;
    const forcedOk = await inspectPushSubscriptionLifecycle({ verifyWithServer: true, force: true });
    assert.equal(forcedOk.status, 'active_synced');
    assert.equal(statusHits, 2);

    const manualRes = await enablePwaDeviceNotifications({
      uid: 'uid_client_opt',
      email: 'client@awkum.edu.pk',
      role: 'student',
      preferences: { ...DEFAULT_PWA_NOTIFICATION_PREFS, enabled: true },
    });
    assert.equal(manualRes.success, true);
  } finally {
    env?.restore();
    await srv.close();
    resetVapidKeyBundleCache();
  }
});

test('UI components avoid redundant post-enable /subscription-status checks and support manual force refresh', () => {
  const root = process.cwd();
  const bannerSrc = fs.readFileSync(path.join(root, 'src/components/common/PushPermissionBanner.tsx'), 'utf8');
  const setupCardSrc = fs.readFileSync(path.join(root, 'src/components/common/PwaNotificationSetupCard.tsx'), 'utf8');

  assert.ok(
    bannerSrc.includes('detail?.pushSubscribed === true'),
    'PushPermissionBanner must handle pushSubscribed: true events directly without re-querying server'
  );
  assert.ok(
    setupCardSrc.includes('detail?.pushSubscribed === true'),
    'PwaNotificationSetupCard must handle pushSubscribed: true events directly without re-querying server'
  );
  assert.ok(
    setupCardSrc.includes('refreshDiagnostics(true)'),
    'PwaNotificationSetupCard Refresh Status button must force-bypass quota cooldown on explicit user click'
  );
  // Ensure PwaNotificationSetupCard only calls inspectPushSubscriptionLifecycle inside refreshDiagnostics (1 occurrence)
  const matches = setupCardSrc.match(/inspectPushSubscriptionLifecycle\(/g) || [];
  assert.equal(
    matches.length,
    1,
    'PwaNotificationSetupCard must not duplicate inspectPushSubscriptionLifecycle after enablePwaDeviceNotifications'
  );
});
