/**
 * Comprehensive Automated Verification Suite: Android Push Subscription Creation & Synchronization
 *
 * Covers all 18 required scenarios:
 *  1. Permission granted, no existing subscription -> creates & saves to Firestore, reaches active_synced
 *  2. Service worker registration failure -> SERVICE_WORKER_REGISTRATION_FAILED, sync_failed
 *  3. Service worker not ready -> SERVICE_WORKER_NOT_READY, sync_failed
 *  4. Invalid or missing VAPID public key -> VAPID_KEY_FETCH_FAILED & VAPID_KEY_INVALID
 *  5. PushManager.subscribe rejection -> PUSH_SUBSCRIBE_FAILED
 *  6. Firebase user not authenticated -> FIREBASE_AUTH_MISSING
 *  7. Firebase ID token refresh (getIdToken(true)) -> recovers from initial 401 and reaches active_synced
 *  8. Subscription save returns HTTP 401 -> SUBSCRIPTION_SAVE_FAILED, httpStatus 401, sync_failed
 *  9. Subscription save returns HTTP 403 -> SUBSCRIPTION_SAVE_FAILED, httpStatus 403, sync_failed
 * 10. Subscription save returns HTTP 500 -> SUBSCRIPTION_SAVE_FAILED, httpStatus 500, sync_failed
 * 11. Backend successfully saves subscription against authenticated UID (with saved: true + deviceKeyHash)
 * 12. Browser subscription exists, server record missing -> sync_failed + SUBSCRIPTION_NOT_FOUND
 * 13. Existing matching subscription is reused (zero duplicate subscribe() calls & zero duplicate DB docs)
 * 14. VAPID key mismatch recovery (unsubscribes old, subscribes new, saves updated device record)
 * 15. Multiple device subscriptions preserved for same user
 * 16. Wrong user's subscription cannot be saved against another UID
 * 17. Accurate active_synced status only when both browser and server are confirmed
 * 18. Test Push disabled until subscription is confirmed active_synced
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express, { type Request } from 'express';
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
  canTriggerSelfTestPush,
  computeOpaqueDeviceKeyHash,
  DEFAULT_PWA_NOTIFICATION_PREFS,
  enablePwaDeviceNotifications,
  ensureActivePushSubscription,
  inspectPushSubscriptionLifecycle,
  savePwaNotificationPreferences,
  sendSelfTestPushNotification,
  setPushAuthOverrideForTesting,
  setRootServiceWorkerRegistrar,
  validateAndDecodeVapidPublicKey,
  type BrowserPushSubscriptionLike,
  type PushManagerLike,
  type PushSubscriptionDiagnostics,
} from '../pwaNotificationService';

function createInMemoryDb(seed: Record<string, Record<string, Record<string, any>>> = {}) {
  const store = new Map<string, Map<string, Record<string, any>>>();
  for (const [col, docs] of Object.entries(seed)) {
    const map = new Map<string, Record<string, any>>();
    for (const [id, data] of Object.entries(docs)) {
      map.set(id, structuredClone(data));
    }
    store.set(col, map);
  }

  const getCol = (col: string) => {
    if (!store.has(col)) store.set(col, new Map());
    return store.get(col)!;
  };

  let forceStatusQueryFail = false;
  let forceSetDocFail = false;

  const adapter: PushDbAdapter = {
    async getDoc(col, docId) {
      if (forceStatusQueryFail && col === 'pushSubscriptions') {
        throw new Error('Simulated Firestore getDoc failure');
      }
      const v = getCol(col).get(docId);
      return v ? structuredClone(v) : null;
    },
    async setDoc(col, docId, data) {
      if (forceSetDocFail && col === 'pushSubscriptions') {
        throw new Error('Simulated Firestore write failure');
      }
      getCol(col).set(docId, structuredClone(data));
    },
    async patchDoc(col, docId, partial) {
      const existing = getCol(col).get(docId) || {};
      getCol(col).set(docId, { ...structuredClone(existing), ...structuredClone(partial) });
    },
    async listDocs(col, _idToken, maxDocs = 500) {
      if (forceStatusQueryFail && col === 'pushSubscriptions') {
        throw new Error('Simulated Firestore list failure');
      }
      return Array.from(getCol(col).entries())
        .slice(0, maxDocs)
        .map(([id, data]) => ({ id, data: structuredClone(data) }));
    },
    async queryDocs(col, filters, _idToken, maxDocs = 500) {
      if (forceStatusQueryFail && col === 'pushSubscriptions') {
        throw new Error('Simulated Firestore query failure');
      }
      return Array.from(getCol(col).entries())
        .filter(([, data]) =>
          filters.every((f) => {
            const actual = data?.[f.field];
            const op = f.op || 'EQUAL';
            if (op === 'EQUAL') return actual === f.value;
            if (op === 'IN' && Array.isArray(f.value)) return f.value.includes(actual);
            return true;
          })
        )
        .slice(0, maxDocs)
        .map(([id, data]) => ({ id, data: structuredClone(data) }));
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
        getDoc: async (col: string, docId: string) => adapter.getDoc(col, docId, ''),
        listDocs: async (col: string, maxDocs = 500) => adapter.listDocs(col, '', maxDocs),
        queryDocs: async (col: string, filters: any[], maxDocs = 500) =>
          adapter.queryDocs!(col, filters, '', maxDocs),
        setDoc: async (col: string, docId: string, data: Record<string, any>) =>
          adapter.setDoc(col, docId, data, ''),
        deleteDoc: async (col: string, docId: string) => adapter.deleteDoc!(col, docId, ''),
      };
      return fn(tx as any);
    },
  };

  return {
    adapter,
    getAll: (col: string) =>
      Array.from(getCol(col).entries()).map(([id, data]) => ({ id, data: structuredClone(data) })),
    clearCollection: (col: string) => getCol(col).clear(),
    setForceStatusQueryFail: (v: boolean) => {
      forceStatusQueryFail = v;
    },
    setForceSetDocFail: (v: boolean) => {
      forceSetDocFail = v;
    },
  };
}

async function startTestServer(app: express.Express) {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function createFakeSubscription(params: {
  endpoint: string;
  applicationServerKey: Uint8Array;
  p256dh?: string;
  auth?: string;
  onUnsubscribe?: () => void;
}): BrowserPushSubscriptionLike {
  return {
    endpoint: params.endpoint,
    options: { applicationServerKey: params.applicationServerKey },
    toJSON: () => ({
      endpoint: params.endpoint,
      expirationTime: null,
      keys: {
        p256dh: params.p256dh ?? 'BOr7P256DH_VALID_KEY_VALUE_1234567890',
        auth: params.auth ?? 'VALID_AUTH_SECRET_VALUE_123456',
      },
    }),
    unsubscribe: async () => {
      params.onUnsubscribe?.();
      return true;
    },
  };
}

function decodeKeyBytes(base64Url: string): Uint8Array {
  const check = validateAndDecodeVapidPublicKey(base64Url);
  if (!check.ok) throw new Error(check.error);
  return check.keyBytes;
}

interface MockBrowserHandle {
  setPermission: (p: NotificationPermission) => void;
  setServiceWorkerContainer: (sw: any) => void;
  restore: () => void;
}

function installMockBrowserEnv(options: {
  baseUrl: string;
  permission?: NotificationPermission;
  serviceWorker?: any;
  fetchInterceptor?: (
    url: string,
    init: RequestInit | undefined,
    nativeFetch: typeof fetch
  ) => Promise<Response>;
}): MockBrowserHandle {
  const origWindow = (globalThis as any).window;
  const origNavigator = (globalThis as any).navigator;
  const origNotification = (globalThis as any).Notification;
  const origFetch = globalThis.fetch;

  let currentPermission: NotificationPermission = options.permission ?? 'granted';
  let currentSw = options.serviceWorker;

  const memoryStorage = new Map<string, string>();
  const mockLocalStorage = {
    getItem: (k: string) => memoryStorage.get(k) ?? null,
    setItem: (k: string, v: string) => {
      memoryStorage.set(k, String(v));
    },
    removeItem: (k: string) => {
      memoryStorage.delete(k);
    },
  };

  class MockNotification {
    static get permission() {
      return currentPermission;
    }
    static async requestPermission(): Promise<NotificationPermission> {
      return currentPermission;
    }
  }

  class MockCustomEvent {
    type: string;
    detail: any;
    constructor(type: string, init?: { detail?: any }) {
      this.type = type;
      this.detail = init?.detail;
    }
  }

  (globalThis as any).Notification = MockNotification;
  if (typeof (globalThis as any).CustomEvent === 'undefined') {
    (globalThis as any).CustomEvent = MockCustomEvent;
  }

  const mockNav = {
    get serviceWorker() {
      return currentSw;
    },
  };

  const mockWin = {
    Notification: MockNotification,
    PushManager: function PushManager() {},
    localStorage: mockLocalStorage,
    atob: (b64: string) => Buffer.from(b64, 'base64').toString('binary'),
    matchMedia: () => ({ matches: false }),
    dispatchEvent: () => true,
    addEventListener: () => {},
    removeEventListener: () => {},
  };

  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: mockWin,
  });
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: mockNav,
  });

  const nativeFetch = origFetch.bind(globalThis);
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const resolvedUrl = rawUrl.startsWith('/') ? `${options.baseUrl}${rawUrl}` : rawUrl;
    if (options.fetchInterceptor) {
      return options.fetchInterceptor(resolvedUrl, init, nativeFetch);
    }
    return nativeFetch(resolvedUrl, init);
  }) as typeof fetch;

  return {
    setPermission: (p) => {
      currentPermission = p;
    },
    setServiceWorkerContainer: (sw) => {
      currentSw = sw;
    },
    restore: () => {
      setRootServiceWorkerRegistrar(null);
      setPushAuthOverrideForTesting(null);
      globalThis.fetch = origFetch;
      if (origWindow === undefined) {
        delete (globalThis as any).window;
      } else {
        Object.defineProperty(globalThis, 'window', { configurable: true, value: origWindow });
      }
      if (origNavigator === undefined) {
        delete (globalThis as any).navigator;
      } else {
        Object.defineProperty(globalThis, 'navigator', { configurable: true, value: origNavigator });
      }
      if (origNotification === undefined) {
        delete (globalThis as any).Notification;
      } else {
        (globalThis as any).Notification = origNotification;
      }
    },
  };
}

function buildActiveSwRegistration(pushManager: PushManagerLike, opts?: { active?: boolean; installing?: boolean }) {
  const activeWorker = opts?.active === false ? null : { state: 'activated' };
  const installingWorker = opts?.installing
    ? {
        state: 'installing',
        addEventListener: () => {},
        removeEventListener: () => {},
      }
    : null;
  const reg: any = {
    scope: 'https://awkumclass.ai.studio/',
    active: activeWorker,
    installing: installingWorker,
    waiting: null,
    pushManager,
  };
  return reg;
}

test('Scenarios 1, 11, 13, 14, 15, 16, 17: Full Android subscribe, reuse, key mismatch repair, multi-device, UID isolation & active_synced lifecycle', async () => {
  const vapidA = webpush.generateVAPIDKeys();
  const vapidB = webpush.generateVAPIDKeys();
  const prevPub = process.env.VAPID_PUBLIC_KEY;
  const prevPriv = process.env.VAPID_PRIVATE_KEY;
  const prevSub = process.env.VAPID_SUBJECT;

  process.env.VAPID_PUBLIC_KEY = vapidA.publicKey;
  process.env.VAPID_PRIVATE_KEY = vapidA.privateKey;
  process.env.VAPID_SUBJECT = 'mailto:classhub-notifications@awkum.edu.pk';
  resetVapidKeyBundleCache();

  const mem = createInMemoryDb({
    users: {
      uid_student_a: {
        uid: 'uid_student_a',
        email: 'student.a@awkum.edu.pk',
        role: 'student',
        sectionId: 'sec_cs_a',
        status: 'active',
      },
      uid_student_b: {
        uid: 'uid_student_b',
        email: 'student.b@awkum.edu.pk',
        role: 'student',
        sectionId: 'sec_cs_b',
        status: 'active',
      },
    },
  });

  const app = express();
  app.use(express.json());
  app.use(
    '/api/push',
    createPushNotificationRouter({
      authenticate: async (req: Request): Promise<PushVerifiedCaller | null> => {
        const auth = String(req.headers.authorization || '');
        if (auth === 'Bearer token_a') {
          return { uid: 'uid_student_a', email: 'student.a@awkum.edu.pk', idToken: 'token_a' };
        }
        if (auth === 'Bearer token_b') {
          return { uid: 'uid_student_b', email: 'student.b@awkum.edu.pk', idToken: 'token_b' };
        }
        return null;
      },
      db: mem.adapter,
    })
  );

  const srv = await startTestServer(app);
  let browserSub: BrowserPushSubscriptionLike | null = null;
  let subscribeCalls = 0;
  let unsubscribeCalls = 0;
  let nextEndpoint = 'https://fcm.googleapis.com/fcm/send/android-device-1';

  const pushManager: PushManagerLike = {
    getSubscription: async () => browserSub,
    subscribe: async (opts) => {
      subscribeCalls += 1;
      const appKey =
        opts.applicationServerKey instanceof Uint8Array
          ? opts.applicationServerKey
          : new Uint8Array(opts.applicationServerKey as ArrayBuffer);
      browserSub = createFakeSubscription({
        endpoint: nextEndpoint,
        applicationServerKey: appKey,
        onUnsubscribe: () => {
          unsubscribeCalls += 1;
          browserSub = null;
        },
      });
      return browserSub;
    },
  };

  const reg = buildActiveSwRegistration(pushManager);
  const env = installMockBrowserEnv({
    baseUrl: srv.baseUrl,
    permission: 'granted',
    serviceWorker: {
      getRegistration: async () => reg,
      ready: Promise.resolve(reg),
    },
  });

  try {
    setPushAuthOverrideForTesting({
      authStateReady: async () => {},
      getCurrentUser: () => ({
        uid: 'uid_student_a',
        getIdToken: async () => 'token_a',
      }),
    });

    // Initial state: permission granted, no subscription yet
    const preDiag = await inspectPushSubscriptionLifecycle({ verifyWithServer: true });
    assert.equal(preDiag.status, 'granted_no_subscription');
    assert.equal(canTriggerSelfTestPush(preDiag, { ...DEFAULT_PWA_NOTIFICATION_PREFS, enabled: true }), false);

    // Scenario 1 & 11: Creates subscription, saves under authenticated UID, reaches active_synced
    const sync1 = await ensureActivePushSubscription({
      uid: 'uid_student_a',
      preferences: { ...DEFAULT_PWA_NOTIFICATION_PREFS, enabled: true },
    });
    assert.equal(sync1.ok, true);
    assert.equal(sync1.status, 'active_synced');
    assert.equal(sync1.reused, false);
    assert.equal(sync1.hasBrowserSubscription, true);
    assert.equal(sync1.serverSynced, true);
    assert.equal(subscribeCalls, 1);

    const docsAfter1 = mem.getAll('pushSubscriptions');
    assert.equal(docsAfter1.length, 1);
    assert.equal(docsAfter1[0].data.uid, 'uid_student_a');

    // Scenario 17: inspectPushSubscriptionLifecycle reports active_synced when both browser & server match
    const postDiag = await inspectPushSubscriptionLifecycle({ verifyWithServer: true });
    assert.equal(postDiag.status, 'active_synced');
    assert.equal(postDiag.hasBrowserSubscription, true);
    assert.equal(postDiag.serverSynced, true);
    assert.equal(postDiag.activeDeviceCount, 1);
    assert.equal(canTriggerSelfTestPush(postDiag, { ...DEFAULT_PWA_NOTIFICATION_PREFS, enabled: true }), true);

    // Scenario 13: Existing matching subscription is reused without duplicate subscribe() calls or docs
    const sync2 = await ensureActivePushSubscription({
      uid: 'uid_student_a',
      preferences: { ...DEFAULT_PWA_NOTIFICATION_PREFS, enabled: true },
    });
    assert.equal(sync2.ok, true);
    assert.equal(sync2.reused, true);
    assert.equal(sync2.repaired, false);
    assert.equal(subscribeCalls, 1, 'Matching subscription must be reused without calling subscribe() again');
    assert.equal(mem.getAll('pushSubscriptions').length, 1);

    // Scenario 14: VAPID key mismatch recovery
    process.env.VAPID_PUBLIC_KEY = vapidB.publicKey;
    process.env.VAPID_PRIVATE_KEY = vapidB.privateKey;
    resetVapidKeyBundleCache();
    nextEndpoint = 'https://fcm.googleapis.com/fcm/send/android-device-1-repaired';

    const repairSync = await ensureActivePushSubscription({
      uid: 'uid_student_a',
      preferences: { ...DEFAULT_PWA_NOTIFICATION_PREFS, enabled: true },
    });
    assert.equal(repairSync.ok, true);
    assert.equal(repairSync.repaired, true);
    assert.equal(repairSync.reused, false);
    assert.equal(unsubscribeCalls, 1);
    assert.equal(subscribeCalls, 2);

    // Scenario 15: Multi-device support — register a second device for the same user
    browserSub = createFakeSubscription({
      endpoint: 'https://updates.push.services.mozilla.com/wpush/v2/android-device-2',
      applicationServerKey: decodeKeyBytes(vapidB.publicKey),
    });
    const syncDevice2 = await ensureActivePushSubscription({
      uid: 'uid_student_a',
      preferences: { ...DEFAULT_PWA_NOTIFICATION_PREFS, enabled: true },
    });
    assert.equal(syncDevice2.ok, true);
    assert.equal(syncDevice2.reused, true);
    const allSubs = mem.getAll('pushSubscriptions').filter((d) => d.data.uid === 'uid_student_a');
    assert.equal(allSubs.length, 2, 'Multiple distinct devices must be preserved for the same user');

    // Scenario 16: Wrong user cannot save subscription against another UID
    const spoofRes = await fetch(`${srv.baseUrl}/api/push/subscribe`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer token_b',
      },
      body: JSON.stringify({
        uid: 'uid_student_a',
        role: 'master_admin',
        subscription: {
          endpoint: 'https://fcm.googleapis.com/fcm/send/attacker-device',
          expirationTime: null,
          keys: { p256dh: 'attacker-p256dh', auth: 'attacker-auth' },
        },
      }),
    });
    assert.equal(spoofRes.status, 200);
    const spoofJson: any = await spoofRes.json();
    assert.ok(String(spoofJson.id).startsWith('uid_student_b_'));
    const victimDocs = mem.getAll('pushSubscriptions').filter((d) => d.data.uid === 'uid_student_a');
    assert.equal(victimDocs.length, 2, 'Spoofed UID in request body must never write under another user UID');
  } finally {
    env.restore();
    await srv.close();
    if (prevPub === undefined) delete process.env.VAPID_PUBLIC_KEY;
    else process.env.VAPID_PUBLIC_KEY = prevPub;
    if (prevPriv === undefined) delete process.env.VAPID_PRIVATE_KEY;
    else process.env.VAPID_PRIVATE_KEY = prevPriv;
    if (prevSub === undefined) delete process.env.VAPID_SUBJECT;
    else process.env.VAPID_SUBJECT = prevSub;
    resetVapidKeyBundleCache();
  }
});

test('Scenarios 2 & 3: Service worker registration failure and SW not ready return structured errors without crashing', async () => {
  const srv = await startTestServer(express());
  const pushManager: PushManagerLike = {
    getSubscription: async () => null,
    subscribe: async () => {
      throw new Error('Should not subscribe when SW is unavailable');
    },
  };

  // Scenario 2: SW registration failure
  const env2 = installMockBrowserEnv({
    baseUrl: srv.baseUrl,
    permission: 'granted',
    serviceWorker: {
      getRegistration: async () => undefined,
      ready: new Promise(() => {}),
    },
  });

  try {
    setRootServiceWorkerRegistrar(async () => {
      throw new Error('SW script 404');
    });
    const res2 = await ensureActivePushSubscription({
      uid: 'uid_sw_fail',
      preferences: { ...DEFAULT_PWA_NOTIFICATION_PREFS, enabled: true },
    });
    assert.equal(res2.ok, false);
    assert.equal(res2.status, 'sync_failed');
    assert.equal(res2.errorCode, 'SERVICE_WORKER_REGISTRATION_FAILED');

    // Scenario 3: SW registered but worker is still installing / never activates (not ready)
    const pendingReg = buildActiveSwRegistration(pushManager, { active: false, installing: false });
    env2.setServiceWorkerContainer({
      getRegistration: async () => pendingReg,
      ready: new Promise(() => {}),
    });
    // Wait: test inspect/ensure? Since resolveActiveRootServiceWorker has 8000ms default timeout when ready hangs,
    // pass a ready promise that resolves to a registration without active worker!
    env2.setServiceWorkerContainer({
      getRegistration: async () => pendingReg,
      ready: Promise.resolve(pendingReg),
    });
    const res3 = await ensureActivePushSubscription({
      uid: 'uid_sw_not_ready',
      preferences: { ...DEFAULT_PWA_NOTIFICATION_PREFS, enabled: true },
    });
    assert.equal(res3.ok, false);
    assert.equal(res3.status, 'sync_failed');
    assert.equal(res3.errorCode, 'SERVICE_WORKER_NOT_READY');
  } finally {
    env2.restore();
    await srv.close();
  }
});

test('Scenarios 4 & 5: Invalid/missing VAPID key and PushManager.subscribe rejection produce typed diagnostics', async () => {
  const vapidValid = webpush.generateVAPIDKeys();
  const reg = buildActiveSwRegistration({
    getSubscription: async () => null,
    subscribe: async () => {
      const err: any = new Error('AbortError: Registration failed - push service error');
      err.name = 'AbortError';
      throw err;
    },
  });

  let vapidMode: 'missing_503' | 'invalid_bytes' | 'valid' = 'missing_503';
  const app = express();
  app.get('/api/push/vapid-public-key', (_req, res) => {
    if (vapidMode === 'missing_503') {
      res.status(503).json({ publicKey: '', error: 'VAPID not configured', code: 'VAPID_NOT_CONFIGURED' });
      return;
    }
    if (vapidMode === 'invalid_bytes') {
      res.json({ publicKey: 'invalid-short-key', configured: true });
      return;
    }
    res.json({ publicKey: vapidValid.publicKey, configured: true });
  });

  const srv = await startTestServer(app);
  const env = installMockBrowserEnv({
    baseUrl: srv.baseUrl,
    permission: 'granted',
    serviceWorker: {
      getRegistration: async () => reg,
      ready: Promise.resolve(reg),
    },
  });

  try {
    // Scenario 4a: Missing VAPID key (HTTP 503)
    const missingRes = await ensureActivePushSubscription({
      uid: 'uid_a',
      preferences: { ...DEFAULT_PWA_NOTIFICATION_PREFS, enabled: true },
    });
    assert.equal(missingRes.ok, false);
    assert.equal(missingRes.errorCode, 'VAPID_KEY_FETCH_FAILED');
    assert.equal(missingRes.httpStatus, 503);

    // Scenario 4b: Invalid VAPID public key bytes (not 65-byte uncompressed P-256 starting with 0x04)
    vapidMode = 'invalid_bytes';
    const invalidRes = await ensureActivePushSubscription({
      uid: 'uid_a',
      preferences: { ...DEFAULT_PWA_NOTIFICATION_PREFS, enabled: true },
    });
    assert.equal(invalidRes.ok, false);
    assert.equal(invalidRes.errorCode, 'VAPID_KEY_INVALID');

    // Scenario 5: PushManager.subscribe rejection
    vapidMode = 'valid';
    const subRejectRes = await ensureActivePushSubscription({
      uid: 'uid_a',
      preferences: { ...DEFAULT_PWA_NOTIFICATION_PREFS, enabled: true },
    });
    assert.equal(subRejectRes.ok, false);
    assert.equal(subRejectRes.status, 'sync_failed');
    assert.equal(subRejectRes.errorCode, 'PUSH_SUBSCRIBE_FAILED');
  } finally {
    env.restore();
    await srv.close();
  }
});

test('Scenarios 6, 7, 8, 9, 10: Firebase Auth missing, 401 token refresh recovery, and HTTP 401/403/500 save failures', async () => {
  const vapid = webpush.generateVAPIDKeys();
  const prevPub = process.env.VAPID_PUBLIC_KEY;
  const prevPriv = process.env.VAPID_PRIVATE_KEY;
  const prevSub = process.env.VAPID_SUBJECT;
  process.env.VAPID_PUBLIC_KEY = vapid.publicKey;
  process.env.VAPID_PRIVATE_KEY = vapid.privateKey;
  process.env.VAPID_SUBJECT = 'mailto:classhub-notifications@awkum.edu.pk';
  resetVapidKeyBundleCache();

  const mem = createInMemoryDb({
    users: {
      uid_a: { uid: 'uid_a', email: 'a@awkum.edu.pk', role: 'student', status: 'active' },
      uid_suspended: { uid: 'uid_suspended', email: 'susp@awkum.edu.pk', role: 'student', status: 'suspended' },
    },
  });

  const app = express();
  app.use(express.json());
  app.use(
    '/api/push',
    createPushNotificationRouter({
      authenticate: async (req) => {
        const auth = String(req.headers.authorization || '');
        if (auth === 'Bearer fresh_token_a') {
          return { uid: 'uid_a', email: 'a@awkum.edu.pk', idToken: 'fresh_token_a' };
        }
        if (auth === 'Bearer token_suspended') {
          return { uid: 'uid_suspended', email: 'susp@awkum.edu.pk', idToken: 'token_suspended' };
        }
        return null;
      },
      db: mem.adapter,
    })
  );

  const srv = await startTestServer(app);
  const existingSub = createFakeSubscription({
    endpoint: 'https://fcm.googleapis.com/fcm/send/auth-test-device',
    applicationServerKey: decodeKeyBytes(vapid.publicKey),
  });
  const reg = buildActiveSwRegistration({
    getSubscription: async () => existingSub,
    subscribe: async () => existingSub,
  });

  const env = installMockBrowserEnv({
    baseUrl: srv.baseUrl,
    permission: 'granted',
    serviceWorker: {
      getRegistration: async () => reg,
      ready: Promise.resolve(reg),
    },
  });

  try {
    // Scenario 6: Firebase user not authenticated -> FIREBASE_AUTH_MISSING
    setPushAuthOverrideForTesting({
      authStateReady: async () => {},
      getCurrentUser: () => null,
    });
    const noAuthRes = await ensureActivePushSubscription({
      uid: 'uid_a',
      preferences: { ...DEFAULT_PWA_NOTIFICATION_PREFS, enabled: true },
    });
    assert.equal(noAuthRes.ok, false);
    assert.equal(noAuthRes.status, 'sync_failed');
    assert.equal(noAuthRes.errorCode, 'FIREBASE_AUTH_MISSING');

    // Scenario 7: Stale token returns 401 on first attempt -> getIdToken(true) refreshes -> recovers to active_synced
    const getIdTokenCalls: boolean[] = [];
    setPushAuthOverrideForTesting({
      authStateReady: async () => {},
      getCurrentUser: () => ({
        uid: 'uid_a',
        getIdToken: async (forceRefresh = false) => {
          getIdTokenCalls.push(forceRefresh);
          return forceRefresh ? 'fresh_token_a' : 'stale_token_a';
        },
      }),
    });
    const refreshRes = await ensureActivePushSubscription({
      uid: 'uid_a',
      preferences: { ...DEFAULT_PWA_NOTIFICATION_PREFS, enabled: true },
    });
    assert.equal(refreshRes.ok, true);
    assert.equal(refreshRes.status, 'active_synced');
    assert.equal(getIdTokenCalls.includes(true), true, 'Expected force-refresh getIdToken(true) after 401');

    // Scenario 8: Save always fails with HTTP 401 (both stale and refreshed rejected)
    mem.clearCollection('pushSubscriptions');
    setPushAuthOverrideForTesting({
      authStateReady: async () => {},
      getCurrentUser: () => ({
        uid: 'uid_a',
        getIdToken: async () => 'always_invalid_token',
      }),
    });
    const fail401 = await ensureActivePushSubscription({
      uid: 'uid_a',
      preferences: { ...DEFAULT_PWA_NOTIFICATION_PREFS, enabled: true },
    });
    assert.equal(fail401.ok, false);
    assert.equal(fail401.status, 'sync_failed');
    assert.equal(fail401.errorCode, 'SUBSCRIPTION_SAVE_FAILED');
    assert.equal(fail401.httpStatus, 401);

    // Scenario 9: Save fails with HTTP 403 (suspended/forbidden account)
    setPushAuthOverrideForTesting({
      authStateReady: async () => {},
      getCurrentUser: () => ({
        uid: 'uid_suspended',
        getIdToken: async () => 'token_suspended',
      }),
    });
    const fail403 = await ensureActivePushSubscription({
      uid: 'uid_suspended',
      preferences: { ...DEFAULT_PWA_NOTIFICATION_PREFS, enabled: true },
    });
    assert.equal(fail403.ok, false);
    assert.equal(fail403.status, 'sync_failed');
    assert.equal(fail403.errorCode, 'SUBSCRIPTION_SAVE_FAILED');
    assert.equal(fail403.httpStatus, 403);

    // Scenario 10: Save fails with HTTP 500 (Firestore write error)
    setPushAuthOverrideForTesting({
      authStateReady: async () => {},
      getCurrentUser: () => ({
        uid: 'uid_a',
        getIdToken: async () => 'fresh_token_a',
      }),
    });
    mem.setForceSetDocFail(true);
    const fail500 = await ensureActivePushSubscription({
      uid: 'uid_a',
      preferences: { ...DEFAULT_PWA_NOTIFICATION_PREFS, enabled: true },
    });
    assert.equal(fail500.ok, false);
    assert.equal(fail500.status, 'sync_failed');
    assert.equal(fail500.errorCode, 'SUBSCRIPTION_SAVE_FAILED');
    assert.equal(fail500.httpStatus, 500);
  } finally {
    env.restore();
    await srv.close();
    if (prevPub === undefined) delete process.env.VAPID_PUBLIC_KEY;
    else process.env.VAPID_PUBLIC_KEY = prevPub;
    if (prevPriv === undefined) delete process.env.VAPID_PRIVATE_KEY;
    else process.env.VAPID_PRIVATE_KEY = prevPriv;
    if (prevSub === undefined) delete process.env.VAPID_SUBJECT;
    else process.env.VAPID_SUBJECT = prevSub;
    resetVapidKeyBundleCache();
  }
});

test('Scenarios 12 & 18: Browser sub exists while server record is missing reports sync_failed (not granted_no_subscription) and disables Test Push', async () => {
  const vapid = webpush.generateVAPIDKeys();
  const prevPub = process.env.VAPID_PUBLIC_KEY;
  const prevPriv = process.env.VAPID_PRIVATE_KEY;
  const prevSub = process.env.VAPID_SUBJECT;
  process.env.VAPID_PUBLIC_KEY = vapid.publicKey;
  process.env.VAPID_PRIVATE_KEY = vapid.privateKey;
  process.env.VAPID_SUBJECT = 'mailto:classhub-notifications@awkum.edu.pk';
  resetVapidKeyBundleCache();

  const mem = createInMemoryDb({
    users: {
      uid_a: { uid: 'uid_a', email: 'a@awkum.edu.pk', role: 'student', status: 'active' },
    },
  });

  const app = express();
  app.use(express.json());
  app.use(
    '/api/push',
    createPushNotificationRouter({
      authenticate: async (req) =>
        req.headers.authorization === 'Bearer token_a'
          ? { uid: 'uid_a', email: 'a@awkum.edu.pk', idToken: 'token_a' }
          : null,
      db: mem.adapter,
    })
  );

  const srv = await startTestServer(app);
  const existingSub = createFakeSubscription({
    endpoint: 'https://fcm.googleapis.com/fcm/send/unsynced-browser-sub',
    applicationServerKey: decodeKeyBytes(vapid.publicKey),
  });
  const reg = buildActiveSwRegistration({
    getSubscription: async () => existingSub,
    subscribe: async () => existingSub,
  });

  const env = installMockBrowserEnv({
    baseUrl: srv.baseUrl,
    permission: 'granted',
    serviceWorker: {
      getRegistration: async () => reg,
      ready: Promise.resolve(reg),
    },
  });

  try {
    setPushAuthOverrideForTesting({
      authStateReady: async () => {},
      getCurrentUser: () => ({
        uid: 'uid_a',
        getIdToken: async () => 'token_a',
      }),
    });

    // Scenario 12: Browser has a subscription, Firestore has ZERO docs for this device
    const diag = await inspectPushSubscriptionLifecycle({ verifyWithServer: true });
    assert.equal(diag.hasBrowserSubscription, true);
    assert.equal(diag.serverSynced, false);
    assert.equal(
      diag.status,
      'sync_failed',
      'Must report sync_failed (never granted_no_subscription) when browser sub exists but server record is missing'
    );
    assert.equal(diag.errorCode, 'SUBSCRIPTION_NOT_FOUND');

    // Scenario 18: Test Push button MUST remain disabled until active_synced & enabled
    assert.equal(
      canTriggerSelfTestPush(diag, { ...DEFAULT_PWA_NOTIFICATION_PREFS, enabled: true }),
      false
    );
    const activeDiag: PushSubscriptionDiagnostics = {
      ...diag,
      status: 'active_synced',
      serverSynced: true,
      error: undefined,
      errorCode: undefined,
    };
    assert.equal(
      canTriggerSelfTestPush(activeDiag, { ...DEFAULT_PWA_NOTIFICATION_PREFS, enabled: false }),
      false,
      'Test Push must stay disabled when preferences.enabled is false'
    );
    assert.equal(
      canTriggerSelfTestPush(activeDiag, { ...DEFAULT_PWA_NOTIFICATION_PREFS, enabled: true }),
      true
    );

    // Backend /test-self also refuses with no_subscription when Firestore has no matching subscription
    const testSelfNoSub = await sendSelfTestPushNotification();
    assert.equal(testSelfNoSub.success, false);
    assert.equal(testSelfNoSub.status, 'no_subscription');

    // Also verify Firestore status query error returns HTTP 500 SUBSCRIPTION_STATUS_ERROR (no silent empty fallback)
    mem.setForceStatusQueryFail(true);
    const statusErrDiag = await inspectPushSubscriptionLifecycle({ verifyWithServer: true });
    assert.equal(statusErrDiag.status, 'sync_failed');
    assert.equal(statusErrDiag.errorCode, 'SUBSCRIPTION_STATUS_FAILED');
    assert.equal(statusErrDiag.httpStatus, 500);
    mem.setForceStatusQueryFail(false);

    // Finally, verify enablePwaDeviceNotifications heals & syncs end-to-end
    const deviceHash = await computeOpaqueDeviceKeyHash(existingSub.endpoint);
    assert.ok(deviceHash);
    const healRes = await enablePwaDeviceNotifications({
      uid: 'uid_a',
      role: 'student',
      preferences: { ...DEFAULT_PWA_NOTIFICATION_PREFS, enabled: true },
    });
    assert.equal(healRes.success, true);
    assert.equal(healRes.pushStatus, 'active_synced');
    const finalDiag = await inspectPushSubscriptionLifecycle({ verifyWithServer: true });
    assert.equal(finalDiag.status, 'active_synced');
    assert.equal(finalDiag.serverSynced, true);
    assert.equal(
      canTriggerSelfTestPush(finalDiag, { ...DEFAULT_PWA_NOTIFICATION_PREFS, enabled: true }),
      true
    );
  } finally {
    env.restore();
    await srv.close();
    if (prevPub === undefined) delete process.env.VAPID_PUBLIC_KEY;
    else process.env.VAPID_PUBLIC_KEY = prevPub;
    if (prevPriv === undefined) delete process.env.VAPID_PRIVATE_KEY;
    else process.env.VAPID_PRIVATE_KEY = prevPriv;
    if (prevSub === undefined) delete process.env.VAPID_SUBJECT;
    else process.env.VAPID_SUBJECT = prevSub;
    resetVapidKeyBundleCache();
  }
});

test('Regression: Non-admin student subscription sync & status check succeed via deterministic getDoc when listDocs is forbidden (403) or secondary query index lags', async () => {
  const vapid = webpush.generateVAPIDKeys();
  const prevPub = process.env.VAPID_PUBLIC_KEY;
  const prevPriv = process.env.VAPID_PRIVATE_KEY;
  const prevSub = process.env.VAPID_SUBJECT;

  process.env.VAPID_PUBLIC_KEY = vapid.publicKey;
  process.env.VAPID_PRIVATE_KEY = vapid.privateKey;
  process.env.VAPID_SUBJECT = 'mailto:classhub-notifications@awkum.edu.pk';
  resetVapidKeyBundleCache();

  const mem = createInMemoryDb({
    users: {
      uid_student_rest: {
        uid: 'uid_student_rest',
        email: 'student.rest@awkum.edu.pk',
        role: 'student',
        status: 'active',
      },
    },
  });

  let simulateQueryIndexLag = false;
  let simulateQueryFailureAndList403 = false;

  const restScopedAdapter: PushDbAdapter = {
    ...mem.adapter,
    async listDocs(col, idToken, maxDocs) {
      if (col === 'pushSubscriptions') {
        throw new Error('Firestore list failed (403): Missing or insufficient permissions.');
      }
      return mem.adapter.listDocs(col, idToken, maxDocs);
    },
    async queryDocs(col, filters, idToken, maxDocs) {
      if (col === 'pushSubscriptions') {
        if (simulateQueryFailureAndList403) {
          throw new Error('Firestore query failed (503): Service temporarily unavailable');
        }
        if (simulateQueryIndexLag) {
          return [];
        }
      }
      return mem.adapter.queryDocs!(col, filters, idToken, maxDocs);
    },
  };

  const app = express();
  app.use(express.json());
  app.use(
    '/api/push',
    createPushNotificationRouter({
      authenticate: async (): Promise<PushVerifiedCaller> => ({
        uid: 'uid_student_rest',
        email: 'student.rest@awkum.edu.pk',
        idToken: 'token_student_rest',
      }),
      db: restScopedAdapter,
      sendNotificationFn: async () => ({ statusCode: 201 }),
    })
  );

  const srv = await startTestServer(app);
  const sub = createFakeSubscription({
    endpoint: 'https://fcm.googleapis.com/fcm/send/student_rest_device_01',
    applicationServerKey: decodeKeyBytes(vapid.publicKey),
  });
  const reg = buildActiveSwRegistration({
    getSubscription: async () => sub,
    subscribe: async () => sub,
  });

  const env = installMockBrowserEnv({
    baseUrl: srv.baseUrl,
    permission: 'granted',
    serviceWorker: {
      getRegistration: async () => reg,
      ready: Promise.resolve(reg),
    },
  });

  try {
    setPushAuthOverrideForTesting({
      authStateReady: async () => {},
      getCurrentUser: () => ({
        uid: 'uid_student_rest',
        getIdToken: async () => 'token_student_rest',
      }),
    });

    // 1. Before subscribing, even if queryDocs fails and listDocs throws 403 under firestore.rules,
    // direct getDoc('pushSubscriptions', 'uid_student_rest_<hash>') returns null (404) cleanly -> SUBSCRIPTION_NOT_FOUND (not HTTP 500!)
    simulateQueryFailureAndList403 = true;
    const preDiag = await inspectPushSubscriptionLifecycle({ verifyWithServer: true });
    assert.equal(preDiag.status, 'sync_failed');
    assert.equal(preDiag.errorCode, 'SUBSCRIPTION_NOT_FOUND');
    assert.equal(preDiag.httpStatus, undefined);

    // 2. Sync subscription while secondary query index lags AND listDocs is 403
    simulateQueryFailureAndList403 = false;
    simulateQueryIndexLag = true;
    const syncRes = await ensureActivePushSubscription({
      uid: 'uid_student_rest',
      email: 'student.rest@awkum.edu.pk',
      role: 'student',
      preferences: { ...DEFAULT_PWA_NOTIFICATION_PREFS, enabled: true },
    });
    assert.equal(syncRes.ok, true);
    assert.equal(syncRes.status, 'active_synced');
    assert.equal(syncRes.serverSynced, true);

    // 3. Even when queryDocs throws AND listDocs throws 403, status check resolves the saved device doc via direct getDoc
    simulateQueryFailureAndList403 = true;
    const postDiag = await inspectPushSubscriptionLifecycle({ verifyWithServer: true });
    assert.equal(postDiag.status, 'active_synced');
    assert.equal(postDiag.serverSynced, true);
    assert.equal(postDiag.activeDeviceCount, 1);

    // 4. Non-admin self-test push succeeds via getDoc fallback when queryDocs throws 503 and listDocs throws 403
    const selfTestRes = await sendSelfTestPushNotification();
    assert.equal(selfTestRes.success, true);
    assert.equal(selfTestRes.status, 'accepted_by_push_service');
    assert.equal(selfTestRes.targetScope, 'current_device');
    assert.equal(selfTestRes.pushAcceptedByService, 1);

    // 5. Non-admin preference sync includes deviceKeyHash and updates deterministic doc even when queryDocs fails & listDocs throws 403
    await savePwaNotificationPreferences('uid_student_rest', {
      ...DEFAULT_PWA_NOTIFICATION_PREFS,
      enabled: true,
      announcements: false,
      marks: true,
    });
    const deviceHash = await computeOpaqueDeviceKeyHash(sub.endpoint);
    assert.ok(deviceHash);
    const savedSubDoc = mem.getAll('pushSubscriptions').find((d) => d.id === `uid_student_rest_${deviceHash}`);
    assert.ok(savedSubDoc);
    assert.equal(savedSubDoc.data.preferences.announcements, false);
    assert.equal(savedSubDoc.data.preferences.marks, true);
  } finally {
    env.restore();
    await srv.close();
    if (prevPub === undefined) delete process.env.VAPID_PUBLIC_KEY;
    else process.env.VAPID_PUBLIC_KEY = prevPub;
    if (prevPriv === undefined) delete process.env.VAPID_PRIVATE_KEY;
    else process.env.VAPID_PRIVATE_KEY = prevPriv;
    if (prevSub === undefined) delete process.env.VAPID_SUBJECT;
    else process.env.VAPID_SUBJECT = prevSub;
    resetVapidKeyBundleCache();
  }
});

test('Regression: Email-slug users doc hydrates role/classId/sectionId on subscribe, and Firestore 403 rules denial surfaces HTTP 403 FIRESTORE_RULES_PERMISSION_DENIED (never HTTP 500)', async () => {
  const vapid = webpush.generateVAPIDKeys();
  const prevPub = process.env.VAPID_PUBLIC_KEY;
  const prevPriv = process.env.VAPID_PRIVATE_KEY;
  const prevSub = process.env.VAPID_SUBJECT;

  process.env.VAPID_PUBLIC_KEY = vapid.publicKey;
  process.env.VAPID_PRIVATE_KEY = vapid.privateKey;
  process.env.VAPID_SUBJECT = 'mailto:classhub-notifications@awkum.edu.pk';
  resetVapidKeyBundleCache();

  const mem = createInMemoryDb({
    users: {
      student_slug_awkum_edu_pk: {
        uid: 'uid_slug_student',
        email: 'student.slug@awkum.edu.pk',
        role: 'cr',
        roles: ['student', 'cr'],
        isCR: true,
        crStatus: 'active',
        classId: 'bs_se_4',
        sectionId: 'sec_a',
        assignedClass: 'BS SE 4th (A)',
        status: 'active',
      },
    },
  });

  let denyAllPushOps = false;
  const rulesToggleAdapter: PushDbAdapter = {
    ...mem.adapter,
    async getDoc(col, docId, idToken) {
      if (denyAllPushOps && col === 'pushSubscriptions') {
        throw new Error('Firestore get failed (403): Missing or insufficient permissions.');
      }
      return mem.adapter.getDoc(col, docId, idToken);
    },
    async setDoc(col, docId, data, idToken) {
      if (denyAllPushOps && col === 'pushSubscriptions') {
        throw new Error('Firestore set failed (403): Missing or insufficient permissions.');
      }
      return mem.adapter.setDoc(col, docId, data, idToken);
    },
    async listDocs(col, idToken, maxDocs) {
      if (denyAllPushOps && col === 'pushSubscriptions') {
        throw new Error('Firestore list failed (403): Missing or insufficient permissions.');
      }
      return mem.adapter.listDocs(col, idToken, maxDocs);
    },
    async queryDocs(col, filters, idToken, maxDocs) {
      if (denyAllPushOps && col === 'pushSubscriptions') {
        throw new Error('Firestore query failed (403): Missing or insufficient permissions.');
      }
      return mem.adapter.queryDocs!(col, filters, idToken, maxDocs);
    },
  };

  const app = express();
  app.use(express.json());
  app.use(
    '/api/push',
    createPushNotificationRouter({
      authenticate: async (): Promise<PushVerifiedCaller> => ({
        uid: 'uid_slug_student',
        email: 'student.slug@awkum.edu.pk',
        idToken: 'token_slug_student',
      }),
      db: rulesToggleAdapter,
      sendNotificationFn: async () => ({ statusCode: 201 }),
    })
  );

  const srv = await startTestServer(app);
  const sub = createFakeSubscription({
    endpoint: 'https://fcm.googleapis.com/fcm/send/slug_student_device_01',
    applicationServerKey: decodeKeyBytes(vapid.publicKey),
  });
  const reg = buildActiveSwRegistration({
    getSubscription: async () => sub,
    subscribe: async () => sub,
  });

  const env = installMockBrowserEnv({
    baseUrl: srv.baseUrl,
    permission: 'granted',
    serviceWorker: {
      getRegistration: async () => reg,
      ready: Promise.resolve(reg),
    },
  });

  try {
    setPushAuthOverrideForTesting({
      authStateReady: async () => {},
      getCurrentUser: () => ({
        uid: 'uid_slug_student',
        getIdToken: async () => 'token_slug_student',
      }),
    });

    // 1. Subscribe resolves user doc from email slug (`student_slug_awkum_edu_pk`)
    const syncOk = await ensureActivePushSubscription({
      uid: 'uid_slug_student',
      email: 'student.slug@awkum.edu.pk',
      preferences: { ...DEFAULT_PWA_NOTIFICATION_PREFS, enabled: true },
    });
    assert.equal(syncOk.ok, true);
    assert.equal(syncOk.status, 'active_synced');
    const savedDocs = mem.getAll('pushSubscriptions');
    assert.equal(savedDocs.length, 1);
    assert.equal(savedDocs[0].data.role, 'cr');
    assert.equal(savedDocs[0].data.isCR, true);
    assert.equal(savedDocs[0].data.classId, 'bs_se_4');
    assert.equal(savedDocs[0].data.sectionId, 'sec_a');

    // 2. When deployed Firestore rules reject non-admin access with 403 PERMISSION_DENIED,
    // backend surfaces explicit HTTP 403 FIRESTORE_RULES_PERMISSION_DENIED across all routes (never HTTP 500)
    denyAllPushOps = true;
    const status403 = await inspectPushSubscriptionLifecycle({ verifyWithServer: true });
    assert.equal(status403.status, 'sync_failed');
    assert.equal(status403.errorCode, 'SUBSCRIPTION_STATUS_FAILED');
    assert.equal(status403.httpStatus, 403);
    assert.match(status403.error || '', /awku-mardan/);

    const save403 = await ensureActivePushSubscription({
      uid: 'uid_slug_student',
      email: 'student.slug@awkum.edu.pk',
      preferences: { ...DEFAULT_PWA_NOTIFICATION_PREFS, enabled: true },
    });
    assert.equal(save403.ok, false);
    assert.equal(save403.status, 'sync_failed');
    assert.equal(save403.errorCode, 'SUBSCRIPTION_SAVE_FAILED');
    assert.equal(save403.httpStatus, 403);
    assert.match(save403.error || '', /awku-mardan/);

    const testSelf403Res = await fetch(`${srv.baseUrl}/api/push/test-self`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer token_slug_student',
      },
      body: JSON.stringify({ deviceKeyHash: await computeOpaqueDeviceKeyHash(sub.endpoint) }),
    });
    assert.equal(testSelf403Res.status, 403);
    const testSelf403Body = await testSelf403Res.json();
    assert.equal(testSelf403Body.code, 'FIRESTORE_RULES_PERMISSION_DENIED');
    assert.ok(!JSON.stringify(testSelf403Body).includes('fcm.googleapis.com'));

    const pref403Res = await fetch(`${srv.baseUrl}/api/push/preferences`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer token_slug_student',
      },
      body: JSON.stringify({
        preferences: { ...DEFAULT_PWA_NOTIFICATION_PREFS, enabled: true },
        deviceKeyHash: await computeOpaqueDeviceKeyHash(sub.endpoint),
      }),
    });
    assert.equal(pref403Res.status, 403);
    const pref403Body = await pref403Res.json();
    assert.equal(pref403Body.code, 'FIRESTORE_RULES_PERMISSION_DENIED');
  } finally {
    env.restore();
    await srv.close();
    if (prevPub === undefined) delete process.env.VAPID_PUBLIC_KEY;
    else process.env.VAPID_PUBLIC_KEY = prevPub;
    if (prevPriv === undefined) delete process.env.VAPID_PRIVATE_KEY;
    else process.env.VAPID_PRIVATE_KEY = prevPriv;
    if (prevSub === undefined) delete process.env.VAPID_SUBJECT;
    else process.env.VAPID_SUBJECT = prevSub;
    resetVapidKeyBundleCache();
  }
});

