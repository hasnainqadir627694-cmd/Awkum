import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import vm from 'node:vm';
import express, { type Request } from 'express';
import * as webpushModule from 'web-push';

const webpush: typeof webpushModule =
  (webpushModule as unknown as { default?: typeof webpushModule }).default || webpushModule;

import { createScheduleNotificationController } from '../../server/scheduleNotificationHandler';
import {
  createPushNotificationRouter,
  resetVapidKeyBundleCache,
  type PushDbAdapter,
  type PushVerifiedCaller,
} from '../../server/pushNotificationHandler';
import {
  DEFAULT_PWA_NOTIFICATION_PREFS,
  enablePwaDeviceNotifications,
  ensureActivePushSubscription,
  inspectPushSubscriptionLifecycle,
  isPushDeviceOffline,
  replayMissedOfflineNotifications,
  resetPushClientRuntimeCachesForTesting,
  sendSelfTestPushNotification,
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
  return new Uint8Array(Buffer.from(b64, 'base64'));
}

function createFakeSubscription(
  endpoint: string,
  applicationServerKey: Uint8Array
): BrowserPushSubscriptionLike {
  return {
    endpoint,
    options: { applicationServerKey },
    unsubscribe: async () => true,
    toJSON: () => ({
      endpoint,
      expirationTime: null,
      keys: {
        p256dh: 'BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM',
        auth: 'tBHItJI5svbpez7KI4CCXg',
      },
    }),
  };
}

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

  const adapter: PushDbAdapter = {
    async getDoc(col: string, docId: string) {
      const v = getCol(col).get(docId);
      return v ? structuredClone(v) : null;
    },
    async setDoc(col: string, docId: string, data: Record<string, any>) {
      getCol(col).set(docId, structuredClone(data));
    },
    async patchDoc(col: string, docId: string, partial: Record<string, any>) {
      const existing = getCol(col).get(docId) || {};
      getCol(col).set(docId, { ...structuredClone(existing), ...structuredClone(partial) });
    },
    async listDocs(col: string, _idToken: string, maxDocs = 500) {
      return Array.from(getCol(col).entries())
        .slice(0, maxDocs)
        .map(([id, data]) => ({ id, data: structuredClone(data) }));
    },
    async queryDocs(col: string, filters: any[], _idToken: string, maxDocs = 500, options?: any) {
      let rows = Array.from(getCol(col).entries()).filter(([, data]) =>
        filters.every((f: any) => {
          const actual = data?.[f.field];
          const op = f.op || 'EQUAL';
          if (op === 'EQUAL') return actual === f.value;
          if (op === 'IN' && Array.isArray(f.value)) return f.value.includes(actual);
          if (op === 'GREATER_THAN') return actual > f.value;
          if (op === 'GREATER_THAN_OR_EQUAL') return actual >= f.value;
          if (op === 'LESS_THAN') return actual < f.value;
          if (op === 'LESS_THAN_OR_EQUAL') return actual <= f.value;
          return true;
        })
      );
      if (options?.orderBy?.field) {
        const { field, direction = 'asc' } = options.orderBy;
        rows = rows.sort((a, b) => {
          const av = String(a[1]?.[field] || '');
          const bv = String(b[1]?.[field] || '');
          return direction === 'desc' ? bv.localeCompare(av) : av.localeCompare(bv);
        });
      }
      return rows.slice(0, maxDocs).map(([id, data]) => ({ id, data: structuredClone(data) }));
    },
    async addDoc(col: string, data: Record<string, any>) {
      const id = `doc_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      getCol(col).set(id, structuredClone(data));
      return id;
    },
    async deleteDoc(col: string, docId: string) {
      getCol(col).delete(docId);
    },
    async findInvitationByCode() {
      return null;
    },
    async runTransaction(_idToken: string, fn: (tx: any) => Promise<any>) {
      const tx = {
        getDoc: async (col: string, docId: string) => adapter.getDoc(col, docId, ''),
        listDocs: async (col: string, maxDocs = 500) => adapter.listDocs(col, '', maxDocs),
        queryDocs: async (col: string, filters: any[], maxDocs = 500) =>
          adapter.queryDocs!(col, filters, '', maxDocs),
        setDoc: async (col: string, docId: string, data: Record<string, any>) =>
          adapter.setDoc(col, docId, data, ''),
        deleteDoc: async (col: string, docId: string) => adapter.deleteDoc!(col, docId, ''),
      };
      return fn(tx);
    },
  };

  return { adapter, store };
}

async function startHttpServer(app: express.Express) {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        if (typeof (server as any).closeAllConnections === 'function') {
          (server as any).closeAllConnections();
        }
      }),
  };
}

function setupBrowserGlobals(options: {
  baseUrl: string;
  onLine: boolean;
  permission?: NotificationPermission;
  subscription?: BrowserPushSubscriptionLike | null;
  swSeenIds?: string[];
  fetchInterceptor?: (url: string, init?: RequestInit) => Promise<Response> | null;
}) {
  const prevDescriptors = new Map<string, PropertyDescriptor | undefined>([
    ['window', Object.getOwnPropertyDescriptor(globalThis, 'window')],
    ['navigator', Object.getOwnPropertyDescriptor(globalThis, 'navigator')],
    ['Notification', Object.getOwnPropertyDescriptor(globalThis, 'Notification')],
    ['localStorage', Object.getOwnPropertyDescriptor(globalThis, 'localStorage')],
    ['sessionStorage', Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage')],
    ['CustomEvent', Object.getOwnPropertyDescriptor(globalThis, 'CustomEvent')],
    ['MessageChannel', Object.getOwnPropertyDescriptor(globalThis, 'MessageChannel')],
  ]);
  const prevFetch = globalThis.fetch;
  const nativeFetch = prevFetch.bind(globalThis);

  const ls = new Map<string, string>();
  const ss = new Map<string, string>();
  const shownNotifications: Array<{ title: string; options: any }> = [];
  const swSeenSet = new Set<string>(options.swSeenIds || []);
  const networkCalls: string[] = [];
  let onlineState = options.onLine;
  let currentSub = options.subscription ?? null;

  class MockCustomEvent<T = any> {
    type: string;
    detail: T;
    constructor(type: string, init?: { detail?: T }) {
      this.type = type;
      this.detail = init?.detail as T;
    }
  }

  class MockMessageChannel {
    port1: any = {};
    port2: any = {};
    constructor() {
      const p1 = this.port1;
      this.port2.postMessage = (msg: any) => {
        queueMicrotask(() => {
          p1.onmessage?.({ data: msg });
        });
      };
    }
  }

  const activeWorker = {
    state: 'activated',
    postMessage(msg: any, transfer?: any[]) {
      const replyPort = transfer?.[0];
      if (!replyPort) return;
      if (msg?.type === 'GET_SEEN_PUSH_EVENT_IDS') {
        replyPort.postMessage({ ok: true, data: Array.from(swSeenSet) });
        return;
      }
      if (msg?.type === 'MARK_SEEN_PUSH_EVENT_IDS') {
        const ids = Array.isArray(msg?.payload?.eventIds) ? msg.payload.eventIds : [];
        for (const id of ids) {
          const clean = String(id || '').trim();
          if (clean) swSeenSet.add(clean);
        }
        replyPort.postMessage({ ok: true, data: Array.from(swSeenSet) });
        return;
      }
      replyPort.postMessage({ ok: false });
    },
  };

  const registration: any = {
    active: activeWorker,
    scope: 'https://classhub.awkum.edu.pk/',
    pushManager: {
      getSubscription: async () => currentSub,
      subscribe: async () => currentSub,
    },
    showNotification: async (title: string, opts: any) => {
      shownNotifications.push({ title, options: opts });
    },
  };

  const navigatorObj: any = {
    get onLine() {
      return onlineState;
    },
    serviceWorker: {
      controller: activeWorker,
      ready: Promise.resolve(registration),
      register: async () => registration,
      getRegistration: async () => registration,
      getRegistrations: async () => [registration],
    },
  };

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
  const mockNotification = {
    permission: options.permission ?? 'granted',
    requestPermission: async () => options.permission ?? 'granted',
  };
  const mockWindow = {
    Notification: mockNotification,
    PushManager: function PushManager() {},
    localStorage: mockLocalStorage,
    sessionStorage: mockSessionStorage,
    atob: (b64: string) => Buffer.from(b64, 'base64').toString('binary'),
    matchMedia: () => ({ matches: true }),
    location: { origin: options.baseUrl },
    dispatchEvent: () => true,
    addEventListener: () => {},
    removeEventListener: () => {},
  };

  Object.defineProperty(globalThis, 'CustomEvent', { configurable: true, writable: true, value: MockCustomEvent });
  Object.defineProperty(globalThis, 'MessageChannel', { configurable: true, writable: true, value: MockMessageChannel });
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, writable: true, value: mockLocalStorage });
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, writable: true, value: mockSessionStorage });
  Object.defineProperty(globalThis, 'Notification', { configurable: true, writable: true, value: mockNotification });
  Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: mockWindow });
  Object.defineProperty(globalThis, 'navigator', { configurable: true, writable: true, value: navigatorObj });

  globalThis.fetch = (async (input: any, init?: any) => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    networkCalls.push(rawUrl);
    if (options.fetchInterceptor) {
      const intercepted = await options.fetchInterceptor(rawUrl, init);
      if (intercepted) return intercepted;
    }
    const target = rawUrl.startsWith('/') ? `${options.baseUrl}${rawUrl}` : rawUrl;
    return nativeFetch(target, init);
  }) as typeof fetch;

  setRootServiceWorkerRegistrar(async () => registration);

  return {
    networkCalls,
    shownNotifications,
    swSeenSet,
    setOnline: (v: boolean) => {
      onlineState = v;
    },
    setSubscription: (sub: BrowserPushSubscriptionLike | null) => {
      currentSub = sub;
    },
    cleanup: () => {
      setPushAuthOverrideForTesting(null);
      setRootServiceWorkerRegistrar(null);
      resetPushClientRuntimeCachesForTesting();
      for (const [key, desc] of prevDescriptors.entries()) {
        if (desc) {
          Object.defineProperty(globalThis, key, desc);
        } else {
          delete (globalThis as any)[key];
        }
      }
      globalThis.fetch = prevFetch;
    },
  };
}

// ============================================================================
// 1. Offline Pause Guarantees (Zero Errors & Zero Network Calls)
// ============================================================================

test('Offline device pauses push lifecycle, sync, enablement, and test push without VAPID/status errors', async () => {
  resetPushClientRuntimeCachesForTesting();
  const keys = webpush.generateVAPIDKeys();
  const fakeSub = createFakeSubscription(
    'https://fcm.googleapis.com/fcm/send/offline-test-device',
    decodeKeyBytes(keys.publicKey)
  );
  const env = setupBrowserGlobals({
    baseUrl: 'http://127.0.0.1:9',
    onLine: false,
    permission: 'granted',
    subscription: fakeSub,
  });

  try {
    assert.equal(isPushDeviceOffline(), true);
    setPushAuthOverrideForTesting({
      authStateReady: async () => {},
      getCurrentUser: () => ({ uid: 'stu_offline_1', getIdToken: async () => 'tok_stu_offline_1' }),
    });

    const diag = await inspectPushSubscriptionLifecycle({ verifyWithServer: true, force: true });
    assert.equal(diag.status, 'offline_paused');
    assert.equal(diag.statusLabel, 'Paused while offline');
    assert.equal(diag.error, undefined);
    assert.equal(diag.errorCode, undefined);
    assert.equal(diag.hasBrowserSubscription, true);
    assert.equal(diag.serverSynced, false);

    const ensureRes = await ensureActivePushSubscription({
      uid: 'stu_offline_1',
      role: 'student',
      preferences: { ...DEFAULT_PWA_NOTIFICATION_PREFS, enabled: true },
    });
    assert.equal(ensureRes.ok, false);
    assert.equal(ensureRes.status, 'offline_paused');
    assert.equal(ensureRes.error, undefined);
    assert.equal(ensureRes.errorCode, undefined);

    const syncRes = await syncExistingPushSubscription({
      uid: 'stu_offline_1',
      role: 'student',
    });
    assert.equal(syncRes.pushSubscribed, false);
    assert.equal(syncRes.pushStatus, 'offline_paused');
    assert.equal(syncRes.error, undefined);
    assert.equal(syncRes.errorCode, undefined);

    const enableRes = await enablePwaDeviceNotifications({
      uid: 'stu_offline_1',
      role: 'student',
      preferences: { ...DEFAULT_PWA_NOTIFICATION_PREFS, enabled: true },
    });
    assert.equal(enableRes.success, false);
    assert.equal(enableRes.pushStatus, 'offline_paused');
    assert.equal(enableRes.error, undefined);
    assert.equal(enableRes.errorCode, undefined);

    const testPushRes = await sendSelfTestPushNotification();
    assert.equal(testPushRes.success, false);
    assert.match(String(testPushRes.failureReason), /currently offline/i);

    assert.equal(
      env.networkCalls.length,
      0,
      `Expected 0 network calls while offline, saw: ${JSON.stringify(env.networkCalls)}`
    );
  } finally {
    env.cleanup();
  }
});

test('Mid-flight network drop into offline transitions cleanly to offline_paused instead of VAPID_KEY_FETCH_FAILED', async () => {
  resetPushClientRuntimeCachesForTesting();
  let envRef: ReturnType<typeof setupBrowserGlobals> | null = null;
  const env = setupBrowserGlobals({
    baseUrl: 'http://127.0.0.1:9',
    onLine: true,
    permission: 'granted',
    subscription: null,
    fetchInterceptor: async () => {
      // Simulate connectivity dropping right as fetch executes
      envRef?.setOnline(false);
      throw new TypeError('Failed to fetch');
    },
  });
  envRef = env;

  try {
    setPushAuthOverrideForTesting({
      authStateReady: async () => {},
      getCurrentUser: () => ({ uid: 'stu_drop_1', getIdToken: async () => 'tok_stu_drop_1' }),
    });

    const res = await ensureActivePushSubscription({
      uid: 'stu_drop_1',
      role: 'student',
      preferences: { ...DEFAULT_PWA_NOTIFICATION_PREFS, enabled: true },
    });
    assert.equal(res.ok, false);
    assert.equal(res.status, 'offline_paused');
    assert.equal(res.errorCode, undefined);
    assert.equal(res.error, undefined);
  } finally {
    env.cleanup();
  }
});

// ============================================================================
// 2. Backend Endpoint GET /api/notifications/missed-unread & Online Replay
// ============================================================================

test('GET /api/notifications/missed-unread returns strictly caller unread alerts from last 24h sorted chronologically', async () => {
  const fixedNow = Date.parse('2026-12-14T10:00:00.000Z');
  const h = 60 * 60 * 1000;

  const { adapter } = createInMemoryDb({
    users: {
      stu_1: { uid: 'stu_1', email: 's1@awkum.edu.pk', role: 'student', status: 'active' },
      stu_suspended: { uid: 'stu_suspended', email: 'sus@awkum.edu.pk', role: 'student', status: 'suspended' },
      stu_2: { uid: 'stu_2', email: 's2@awkum.edu.pk', role: 'student', status: 'active' },
    },
    notifications: {
      // Unread within 24h (older one first -> chronological order)
      notif_older_unread: {
        recipientUid: 'stu_1',
        read: false,
        category: 'assignment',
        eventType: 'assignment_published',
        sourceId: 'evt-asgn-1',
        title: 'New Assignment: Lab 5',
        message: 'Submit UML diagrams by Friday.',
        actionTarget: { tab: 'assignments' },
        timestamp: new Date(fixedNow - 10 * h).toISOString(),
      },
      notif_newer_unread: {
        recipientUid: 'stu_1',
        read: false,
        eventType: 'class_cancelled',
        sourceId: 'evt-cancel-2',
        title: 'Class Cancelled: SE-301',
        message: 'Morning lecture is cancelled.',
        actionTarget: { tab: 'schedule' },
        timestamp: new Date(fixedNow - 2 * h).toISOString(),
      },
      // Already read -> must be excluded
      notif_read: {
        recipientUid: 'stu_1',
        read: true,
        category: 'marks',
        sourceId: 'evt-marks-read',
        title: 'Assignment 1 Marks',
        message: 'You scored 9/10.',
        timestamp: new Date(fixedNow - 1 * h).toISOString(),
      },
      // Older than 24 hours -> must be excluded
      notif_too_old: {
        recipientUid: 'stu_1',
        read: false,
        category: 'attendance',
        sourceId: 'evt-att-old',
        title: 'Old Attendance Notice',
        message: 'From 30 hours ago.',
        timestamp: new Date(fixedNow - 30 * h).toISOString(),
      },
      // Belongs to another student -> must be excluded
      notif_other_user: {
        recipientUid: 'stu_2',
        read: false,
        category: 'marks',
        sourceId: 'evt-other-stu',
        title: 'Private Grade',
        message: 'Other student notification.',
        timestamp: new Date(fixedNow - 1 * h).toISOString(),
      },
    },
  });

  const controller = createScheduleNotificationController({
    authenticate: async (req: Request): Promise<PushVerifiedCaller | null> => {
      const auth = String(req.headers.authorization || '');
      if (auth === 'Bearer tok_stu_1') {
        return { uid: 'stu_1', email: 's1@awkum.edu.pk', emailVerified: true, idToken: 'tok_stu_1' };
      }
      if (auth === 'Bearer tok_sus') {
        return { uid: 'stu_suspended', email: 'sus@awkum.edu.pk', emailVerified: true, idToken: 'tok_sus' };
      }
      return null;
    },
    db: adapter,
    now: () => fixedNow,
    hasAdminDb: true,
    isProduction: false,
  });

  const app = express();
  app.use('/api/notifications', controller.router);
  const srv = await startHttpServer(app);

  try {
    // 1. Unauthenticated -> 401
    const unauthRes = await fetch(`${srv.baseUrl}/api/notifications/missed-unread`);
    assert.equal(unauthRes.status, 401);

    // 2. Suspended account -> 403
    const susRes = await fetch(`${srv.baseUrl}/api/notifications/missed-unread`, {
      headers: { Authorization: 'Bearer tok_sus' },
    });
    assert.equal(susRes.status, 403);

    // 3. Valid student caller -> only unread last-24h notifications for stu_1
    const okRes = await fetch(`${srv.baseUrl}/api/notifications/missed-unread`, {
      headers: { Authorization: 'Bearer tok_stu_1' },
    });
    assert.equal(okRes.status, 200);
    const body: any = await okRes.json();
    assert.equal(body.success, true);
    assert.equal(body.lookbackHours, 24);
    assert.equal(body.count, 2);
    assert.deepEqual(
      body.notifications.map((n: any) => n.notificationId),
      ['notif_older_unread', 'notif_newer_unread']
    );
    assert.equal(body.notifications[0].category, 'assignments');
    assert.equal(body.notifications[0].url, '/assignments');
    assert.equal(body.notifications[1].category, 'cancellations');
    assert.equal(body.notifications[1].url, '/schedule');
  } finally {
    await srv.close();
  }
});

test('Reconnecting online syncs push subscription and replays unseen 24h unread notifications respecting preferences & SW dedupe', async () => {
  resetPushClientRuntimeCachesForTesting();
  resetVapidKeyBundleCache();
  const keys = webpush.generateVAPIDKeys();
  process.env.VAPID_PUBLIC_KEY = keys.publicKey;
  process.env.VAPID_PRIVATE_KEY = keys.privateKey;
  process.env.VAPID_SUBJECT = 'mailto:alerts@awkum.edu.pk';

  const fixedNow = Date.parse('2026-12-14T10:00:00.000Z');
  const h = 60 * 60 * 1000;

  const { adapter } = createInMemoryDb({
    users: {
      stu_rec_1: {
        uid: 'stu_rec_1',
        email: 'reconnect@awkum.edu.pk',
        name: 'Bilal Ahmad',
        role: 'student',
        roles: ['student'],
        status: 'active',
        classId: 'BSSE 3A',
        sectionId: 'sec-3a',
      },
    },
    notifications: {
      // Already shown earlier via SW Web Push before going offline -> must NOT replay again
      notif_already_pushed: {
        recipientUid: 'stu_rec_1',
        read: false,
        category: 'scheduleReminders',
        eventType: 'morning_summary',
        sourceId: 'evt-already-seen-sw',
        title: 'Morning Schedule Summary',
        message: '3 classes scheduled today.',
        timestamp: new Date(fixedNow - 4 * h).toISOString(),
      },
      // Category disabled by student ('marks: false') -> must be skipped
      notif_disabled_cat: {
        recipientUid: 'stu_rec_1',
        read: false,
        category: 'marks',
        eventType: 'marks_published',
        sourceId: 'evt-marks-disabled',
        title: 'Midterm Grades Posted',
        message: 'Check portal for score.',
        timestamp: new Date(fixedNow - 3 * h).toISOString(),
      },
      // Genuine unseen missed unread alert -> MUST display OS notification!
      notif_missed_genuine: {
        recipientUid: 'stu_rec_1',
        read: false,
        category: 'assignment',
        eventType: 'assignment_published',
        sourceId: 'evt-missed-assignment-99',
        title: 'New Task: Distributed Systems',
        message: 'Complete Raft reading before Monday.',
        actionTarget: { tab: 'assignments' },
        timestamp: new Date(fixedNow - 30 * 60 * 1000).toISOString(),
      },
    },
  });

  const controller = createScheduleNotificationController({
    authenticate: async (req: Request): Promise<PushVerifiedCaller | null> => {
      if (req.headers.authorization === 'Bearer tok_rec_1') {
        return { uid: 'stu_rec_1', email: 'reconnect@awkum.edu.pk', emailVerified: true, idToken: 'tok_rec_1' };
      }
      return null;
    },
    db: adapter,
    now: () => fixedNow,
    hasAdminDb: true,
    isProduction: false,
  });

  const pushRouter = createPushNotificationRouter({
    authenticate: async (req: Request) => {
      if (req.headers.authorization === 'Bearer tok_rec_1') {
        return { uid: 'stu_rec_1', email: 'reconnect@awkum.edu.pk', emailVerified: true, idToken: 'tok_rec_1' };
      }
      return null;
    },
    db: adapter as any,
    now: () => fixedNow,
  });

  const app = express();
  app.use(express.json());
  app.use('/api/push', pushRouter);
  app.use('/api/notifications', controller.router);
  const srv = await startHttpServer(app);

  let env: ReturnType<typeof setupBrowserGlobals> | null = null;
  try {
    const sub = createFakeSubscription(
      'https://fcm.googleapis.com/fcm/send/reconnect-device-1',
      decodeKeyBytes(keys.publicKey)
    );
    env = setupBrowserGlobals({
      baseUrl: srv.baseUrl,
      onLine: false,
      permission: 'granted',
      subscription: sub,
      swSeenIds: ['evt-already-seen-sw'],
    });
    setPushAuthOverrideForTesting({
      authStateReady: async () => {},
      getCurrentUser: () => ({ uid: 'stu_rec_1', getIdToken: async () => 'tok_rec_1' }),
    });

    const prefs = {
      ...DEFAULT_PWA_NOTIFICATION_PREFS,
      enabled: true,
      marks: false,
      assignments: true,
    };
    writeLocalPwaNotificationPrefs('stu_rec_1', prefs, { silent: true });

    // 1. Offline boot: silently paused, zero errors, zero network traffic
    const offlineBoot = await syncExistingPushSubscription({
      uid: 'stu_rec_1',
      role: 'student',
    });
    assert.equal(offlineBoot.pushStatus, 'offline_paused');
    assert.equal(offlineBoot.error, undefined);
    assert.equal(env.networkCalls.length, 0);

    // 2. Connectivity restored -> sync succeeds AND replays missed OS notifications
    env.setOnline(true);
    const onlineSync = await syncExistingPushSubscription({
      uid: 'stu_rec_1',
      role: 'student',
      forceReplayMissed: true,
    });
    assert.equal(onlineSync.pushStatus, 'active_synced', `Expected active_synced, got: ${JSON.stringify(onlineSync)}`);
    assert.equal(onlineSync.pushSubscribed, true);

    // Wait briefly for the fire-and-forget replay started by syncExistingPushSubscription (or run explicitly)
    await new Promise((r) => setTimeout(r, 80));

    assert.equal(env.shownNotifications.length, 1, `Shown: ${JSON.stringify(env.shownNotifications)}`);
    assert.equal(env.shownNotifications[0].title, 'New Task: Distributed Systems');
    assert.equal(env.shownNotifications[0].options.body, 'Complete Raft reading before Monday.');
    assert.equal(env.shownNotifications[0].options.data.url, '/assignments');
    assert.ok(env.swSeenSet.has('evt-missed-assignment-99'));

    // 3. Running replay a second time with force: true must NOT double-notify already-delivered items
    const secondReplay = await replayMissedOfflineNotifications({
      uid: 'stu_rec_1',
      prefs,
      force: true,
    });
    assert.equal(secondReplay.displayed, 0);
    assert.equal(secondReplay.skippedDisabled, 1);
    assert.equal(secondReplay.skippedSeen, 2);
    assert.equal(env.shownNotifications.length, 1);
  } finally {
    env?.cleanup();
    await srv.close();
  }
});

// ============================================================================
// 3. Service Worker Seen-Event Tracking & Source Contracts
// ============================================================================

test('public/sw.js records seen push event IDs and supports GET/MARK_SEEN_PUSH_EVENT_IDS messages', async () => {
  const swSource = fs.readFileSync(path.resolve(process.cwd(), 'public/sw.js'), 'utf8');
  assert.match(swSource, /'seenPushEventIds'/);
  assert.match(swSource, /recordSeenNotificationEventIds/);
  assert.match(swSource, /GET_SEEN_PUSH_EVENT_IDS/);
  assert.match(swSource, /MARK_SEEN_PUSH_EVENT_IDS/);

  // Minimal IDB stub so sw.js push + message handlers execute end-to-end inside VM
  const idbMeta = new Map<string, any>();
  const listeners = new Map<string, Function>();
  const shown: Array<{ title: string; opts: any }> = [];

  const fakeIndexedDB = {
    open() {
      const req: any = {
        result: {
          objectStoreNames: { contains: () => true },
          transaction: () => {
            const tx: any = {
              objectStore: () => ({
                get(k: string) {
                  const r: any = {};
                  queueMicrotask(() => {
                    r.result = idbMeta.get(k);
                    r.onsuccess?.();
                    tx.oncomplete?.();
                  });
                  return r;
                },
                put(val: any) {
                  const r: any = {};
                  queueMicrotask(() => {
                    idbMeta.set(val.key, val);
                    r.onsuccess?.();
                    tx.oncomplete?.();
                  });
                  return r;
                },
              }),
              oncomplete: null,
              onerror: null,
            };
            return tx;
          },
        },
      };
      queueMicrotask(() => req.onsuccess?.());
      return req;
    },
  };

  const sandbox: any = {
    URL,
    console,
    self: {
      location: { origin: 'https://classhub.awkum.edu.pk' },
      indexedDB: fakeIndexedDB,
      addEventListener(type: string, cb: Function) {
        listeners.set(type, cb);
      },
      skipWaiting() {},
      clients: { claim: async () => {}, matchAll: async () => [] },
      registration: {
        showNotification: async (title: string, opts: any) => {
          shown.push({ title, opts });
        },
      },
    },
    indexedDB: fakeIndexedDB,
    caches: {
      async open() {
        return { match: async () => undefined, put: async () => {}, addAll: async () => {} };
      },
      async match() {
        return undefined;
      },
      async keys() {
        return [];
      },
      async delete() {
        return true;
      },
    },
  };

  vm.createContext(sandbox);
  vm.runInContext(swSource, sandbox);

  const pushHandler = listeners.get('push');
  const messageHandler = listeners.get('message');
  assert.ok(pushHandler);
  assert.ok(messageHandler);

  const waitPromises: Promise<any>[] = [];
  pushHandler({
    data: {
      json: () => ({
        title: 'Live Push Alert',
        body: 'Class room shifted to Room 4.',
        eventId: 'live-evt-101',
        tag: 'live-tag-101',
        url: '/schedule',
      }),
    },
    waitUntil(p: Promise<any>) {
      waitPromises.push(p);
    },
  });
  await Promise.all(waitPromises);
  assert.equal(shown.length, 1);

  const seenViaMessage: string[] = await new Promise((resolve) => {
    const waitMsg: Promise<any>[] = [];
    messageHandler({
      data: { type: 'GET_SEEN_PUSH_EVENT_IDS' },
      ports: [
        {
          postMessage(res: any) {
            resolve(res.data || []);
          },
        },
      ],
      waitUntil(p: Promise<any>) {
        waitMsg.push(p);
      },
    });
  });

  assert.ok(seenViaMessage.includes('live-evt-101'));
  assert.ok(seenViaMessage.includes('live-tag-101'));
});

test('UI components & portal layouts enforce calm offline pause and automatic online reconnect sync', () => {
  const setupCardSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/common/PwaNotificationSetupCard.tsx'),
    'utf8'
  );
  const bannerSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/common/PushPermissionBanner.tsx'),
    'utf8'
  );
  const appSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/App.tsx'), 'utf8');
  const teacherSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/teacher/TeacherLayout.tsx'),
    'utf8'
  );
  const crSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/cr/CRLayout.tsx'),
    'utf8'
  );

  // Preserve strict 1 inspectPushSubscriptionLifecycle( call invariant in PwaNotificationSetupCard
  const inspectCalls = setupCardSrc.match(/inspectPushSubscriptionLifecycle\(/g) || [];
  assert.equal(
    inspectCalls.length,
    1,
    `PwaNotificationSetupCard.tsx must invoke inspectPushSubscriptionLifecycle( exactly once, found ${inspectCalls.length}`
  );
  assert.match(setupCardSrc, /useOnlineStatus/);
  assert.match(setupCardSrc, /offline_paused/);

  assert.match(bannerSrc, /useOnlineStatus/);
  assert.match(bannerSrc, /offline_paused/);

  for (const [name, src] of [
    ['App.tsx', appSrc],
    ['TeacherLayout.tsx', teacherSrc],
    ['CRLayout.tsx', crSrc],
  ]) {
    assert.match(src, /addEventListener\('online'/, `${name} must listen for browser online reconnect`);
    assert.match(src, /forceReplayMissed/, `${name} must wire 24h replay on reconnect`);
    assert.match(src, /handleOnlineReconnect.*\(true\)/s, `${name} must pass forceReplayMissed=true on online reconnect`);
    assert.doesNotMatch(src, /dispatchClientAppNotification/, `${name} must not dispatch in-app notifications`);
  }
});
