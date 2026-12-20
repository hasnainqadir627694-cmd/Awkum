import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import express, { type NextFunction, type Request, type Response } from 'express';
import * as webpushModule from 'web-push';

const webpush: typeof webpushModule =
  (webpushModule as unknown as { default?: typeof webpushModule }).default || webpushModule;

import {
  evaluateMasterAdminAuthorization,
  redactSensitiveErrorText,
  sendSanitizedApiError,
} from '../../server/masterAdminAuth';
import {
  createTeacherInvitationRouter,
  type TeacherInvitationDbAdapter,
  type TeacherInvitationTxContext,
} from '../../server/teacherInvitationHandler';
import { createAcademicCalendarRouter } from '../../server/academicCalendarHandler';
import {
  createPushNotificationRouter,
  resetVapidKeyBundleCache,
  type PushDbAdapter,
  type PushVerifiedCaller,
} from '../../server/pushNotificationHandler';
import {
  DEFAULT_PWA_NOTIFICATION_PREFS,
  resetPushClientRuntimeCachesForTesting,
  resetPushClientSessionState,
  setPushAuthOverrideForTesting,
  setRootServiceWorkerRegistrar,
  syncExistingPushSubscription,
  type BrowserPushSubscriptionLike,
} from '../pwaNotificationService';
import { persistOnlineAssignmentSubmission } from '../assignmentSubmissionPolicy';
import { changeAuthenticatedUserPassword } from '../authService';
import { createTeacherAssignment, uploadTeacherDocument } from '../teacherService';

function decodeKeyBytes(vapidPublicKey: string): Uint8Array {
  const unpadded = vapidPublicKey.replace(/=+$/, '');
  const pad = '='.repeat((4 - (unpadded.length % 4)) % 4);
  const b64 = (unpadded + pad).replace(/-/g, '+').replace(/_/g, '/');
  return new Uint8Array(Buffer.from(b64, 'base64'));
}

function createFakeBrowserSubscription(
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
        p256dh:
          'BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM',
        auth: 'tBHItJI5svbpez7KI4CCXg',
      },
    }),
  };
}

function createMemoryDb(seed: Record<string, Record<string, Record<string, any>>> = {}) {
  const store = new Map<string, Map<string, Record<string, any>>>();
  for (const [col, docs] of Object.entries(seed)) {
    const map = new Map<string, Record<string, any>>();
    for (const [id, data] of Object.entries(docs)) {
      map.set(id, structuredClone(data));
    }
    store.set(col, map);
  }
  const colMap = (col: string) => {
    let m = store.get(col);
    if (!m) {
      m = new Map();
      store.set(col, m);
    }
    return m;
  };
  let seq = 0;

  const adapter: TeacherInvitationDbAdapter & PushDbAdapter = {
    async getDoc(col, docId) {
      const val = colMap(col).get(docId);
      return val ? structuredClone(val) : null;
    },
    async setDoc(col, docId, data) {
      colMap(col).set(docId, structuredClone(data));
    },
    async patchDoc(col, docId, partialData) {
      const existing = colMap(col).get(docId) || {};
      colMap(col).set(docId, { ...existing, ...structuredClone(partialData) });
    },
    async deleteDoc(col, docId) {
      colMap(col).delete(docId);
    },
    async addDoc(col, data) {
      seq += 1;
      const id = `doc_${seq}`;
      colMap(col).set(id, structuredClone(data));
      return id;
    },
    async listDocs(col, _idToken, maxDocs = 500) {
      return Array.from(colMap(col).entries())
        .slice(0, maxDocs)
        .map(([id, data]) => ({ id, data: structuredClone(data) }));
    },
    async findInvitationByCode(code) {
      for (const [id, data] of colMap('subjectInvitations').entries()) {
        if (data.invitationCode === code) return { id, data: structuredClone(data) };
      }
      return null;
    },
    async runTransaction<T>(_idToken: string, fn: (tx: TeacherInvitationTxContext) => Promise<T>): Promise<T> {
      const tx: TeacherInvitationTxContext = {
        getDoc: (col, docId) => adapter.getDoc(col, docId, ''),
        setDoc: (col, docId, data) => adapter.setDoc(col, docId, data, ''),
        patchDoc: (col, docId, partial) => adapter.patchDoc!(col, docId, partial, ''),
        listDocs: (col, maxDocs) => adapter.listDocs(col, '', maxDocs),
        addDoc: (col, data) => adapter.addDoc(col, data, ''),
        findInvitationByCode: (code) => adapter.findInvitationByCode(code, ''),
      };
      return fn(tx);
    },
  };

  return { store, adapter };
}

test('1. Teacher invitation /by-subject strips all PII and /list enforces Master Admin auth', async () => {
  const { adapter } = createMemoryDb({
    subjectInvitations: {
      inv_1: {
        id: 'inv_1',
        subjectId: 'subj_se101',
        subjectName: 'Software Engineering',
        subjectCode: 'SE-101',
        classId: 'cls_bsse',
        sectionId: 'sec_a',
        assignedClass: 'BSSE 3A',
        academicSession: 'Fall 2026',
        status: 'claimed',
        invitationCode: 'AWK-SECRET-1234',
        invitationPasswordHash: 'hash_abc',
        teacherName: 'Dr. Test Teacher',
        teacherEmail: 'teacher@awkum.edu.pk',
        boundTeacherEmail: 'teacher@awkum.edu.pk',
        claimedByUid: 'uid_teacher_1',
        claimedByName: 'Dr. Test Teacher',
        claimedByEmail: 'teacher@awkum.edu.pk',
        claimedByWhatsApp: '+923001112233',
        createdBy: 'hasnainbuilds724656@gmail.com',
        createdAt: '2026-10-01T10:00:00.000Z',
        expiresAt: '2026-12-31T00:00:00.000Z',
        usedCount: 1,
        maxUses: 1,
      },
    },
    users: {
      uid_student: { uid: 'uid_student', role: 'student', roles: ['student'], status: 'active' },
      uid_admin: {
        uid: 'uid_admin',
        email: 'hasnainbuilds724656@gmail.com',
        role: 'master_admin',
        roles: ['master_admin'],
        status: 'active',
      },
    },
    admins: {
      uid_admin: {
        uid: 'uid_admin',
        email: 'hasnainbuilds724656@gmail.com',
        role: 'master_admin',
        status: 'active',
      },
    },
  });

  const callers: Record<string, PushVerifiedCaller> = {
    student: { uid: 'uid_student', email: 'student@awkum.edu.pk', emailVerified: true, idToken: 't-student' },
    admin: { uid: 'uid_admin', email: 'hasnainbuilds724656@gmail.com', emailVerified: true, idToken: 't-admin' },
  };

  const app = express();
  app.use(express.json());
  app.use(
    '/api/teacher-invitations',
    createTeacherInvitationRouter({
      authenticate: async (req) => {
        const key = String(req.headers['x-caller'] || '');
        return callers[key] || null;
      },
      db: adapter,
    })
  );

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const baseUrl = `http://127.0.0.1:${(server.address() as any).port}`;

  try {
    // Public /by-subject omits all PII/credentials
    const pubRes = await fetch(`${baseUrl}/api/teacher-invitations/by-subject?subjectId=subj_se101`);
    assert.equal(pubRes.status, 200);
    const pubJson = await pubRes.json();
    const rawStr = JSON.stringify(pubJson);
    assert.equal(pubJson.invitation.status, 'claimed');
    assert.equal(rawStr.includes('teacher@awkum.edu.pk'), false);
    assert.equal(rawStr.includes('+923001112233'), false);
    assert.equal(rawStr.includes('AWK-SECRET-1234'), false);
    assert.equal(rawStr.includes('hash_abc'), false);
    assert.equal(rawStr.includes('uid_teacher_1'), false);
    assert.equal(rawStr.includes('hasnainbuilds724656@gmail.com'), false);

    // /list rejects unauthenticated & student callers, accepts verified Master Admin
    const unauthList = await fetch(`${baseUrl}/api/teacher-invitations/list`);
    assert.equal(unauthList.status, 401);

    const studentList = await fetch(`${baseUrl}/api/teacher-invitations/list`, {
      headers: { 'x-caller': 'student' },
    });
    assert.equal(studentList.status, 403);

    const adminList = await fetch(`${baseUrl}/api/teacher-invitations/list`, {
      headers: { 'x-caller': 'admin' },
    });
    assert.equal(adminList.status, 200);
    const adminJson = await adminList.json();
    assert.equal(adminJson.invitations.length, 1);
    assert.equal(adminJson.invitations[0].invitationCode, 'AWK-SECRET-1234');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('2. Canonical Master Admin authorization blocks spoofed/revoked/suspended accounts and preserves student calendar read access + sanitized errors', async () => {
  const { adapter } = createMemoryDb({
    admins: {
      uid_revoked_admin: {
        uid: 'uid_revoked_admin',
        email: 'hasnainbuilds724656@gmail.com',
        role: 'master_admin',
        status: 'revoked',
      },
      uid_active_admin: {
        uid: 'uid_active_admin',
        email: 'hasnainbuilds724656@gmail.com',
        role: 'master_admin',
        status: 'active',
      },
    },
    users: {
      uid_spoof: {
        uid: 'uid_spoof',
        email: 'attacker@awkum.edu.pk',
        role: 'master_admin',
        roles: ['master_admin'],
        status: 'active',
      },
      uid_suspended_admin: {
        uid: 'uid_suspended_admin',
        email: 'hasnainbuilds724656@gmail.com',
        role: 'master_admin',
        status: 'suspended',
      },
      uid_active_admin: {
        uid: 'uid_active_admin',
        email: 'hasnainbuilds724656@gmail.com',
        role: 'master_admin',
        roles: ['master_admin'],
        status: 'active',
      },
      uid_student: {
        uid: 'uid_student',
        email: 'student@awkum.edu.pk',
        role: 'student',
        roles: ['student'],
        status: 'active',
      },
    },
  });

  // Spoofed role on non-admin email
  const spoofVerdict = await evaluateMasterAdminAuthorization({
    caller: { uid: 'uid_spoof', email: 'attacker@awkum.edu.pk', emailVerified: true, idToken: 't1' },
    getDoc: adapter.getDoc,
  });
  assert.equal(spoofVerdict.allowed, false);
  assert.equal(spoofVerdict.statusCode, 403);

  // Revoked admins/{uid}
  const revokedVerdict = await evaluateMasterAdminAuthorization({
    caller: {
      uid: 'uid_revoked_admin',
      email: 'hasnainbuilds724656@gmail.com',
      emailVerified: true,
      idToken: 't2',
    },
    getDoc: adapter.getDoc,
  });
  assert.equal(revokedVerdict.allowed, false);
  assert.equal(revokedVerdict.code, 'AUTHORIZATION_REVOKED');

  // Suspended users/{uid}
  const suspendedVerdict = await evaluateMasterAdminAuthorization({
    caller: {
      uid: 'uid_suspended_admin',
      email: 'hasnainbuilds724656@gmail.com',
      emailVerified: true,
      idToken: 't3',
    },
    getDoc: adapter.getDoc,
  });
  assert.equal(suspendedVerdict.allowed, false);
  assert.equal(suspendedVerdict.code, 'ACCOUNT_SUSPENDED');

  // Unverified email in strict and reject_false modes
  const unverifiedStrict = await evaluateMasterAdminAuthorization({
    caller: {
      uid: 'uid_active_admin',
      email: 'hasnainbuilds724656@gmail.com',
      emailVerified: false,
      idToken: 't4',
    },
    getDoc: adapter.getDoc,
    options: { emailVerificationMode: 'strict' },
  });
  assert.equal(unverifiedStrict.allowed, false);
  assert.equal(unverifiedStrict.code, 'EMAIL_NOT_VERIFIED');

  // Legitimate verified Master Admin succeeds
  const validAdmin = await evaluateMasterAdminAuthorization({
    caller: {
      uid: 'uid_active_admin',
      email: 'hasnainbuilds724656@gmail.com',
      emailVerified: true,
      idToken: 't5',
    },
    getDoc: adapter.getDoc,
    options: { emailVerificationMode: 'strict' },
  });
  assert.equal(validAdmin.allowed, true);

  // Error text redaction & Express API sanitization never leak stack/paths/tokens
  const dirtyErr = new Error(
    'Failed at Object.run (/app/applet/src/server/db.ts:44) reading projects/awku-mardan/databases/(default)/documents/users/123 with Bearer secret.jwt.token AIzaSyFakePublicApiKeyValue1234567890'
  );
  const redacted = redactSensitiveErrorText(dirtyErr.message);
  assert.equal(redacted.includes('/app/applet'), false);
  assert.equal(redacted.includes('projects/awku-mardan'), false);
  assert.equal(redacted.includes('secret.jwt.token'), false);
  assert.equal(redacted.includes('AIzaSyFake'), false);

  const mockApp = express();
  mockApp.get('/err', (_req, res) => {
    sendSanitizedApiError({
      res,
      err: dirtyErr,
      scope: 'test.redaction',
      fallbackCode: 'INTERNAL_FAILURE',
      fallbackMessage: 'Safe generic server failure.',
    });
  });

  // Legitimate student access to GET /api/academic-calendar preserved; PUT /settings denied
  mockApp.use(
    '/api/academic-calendar',
    createAcademicCalendarRouter({
      authenticate: async (req) =>
        req.headers['x-caller'] === 'student'
          ? { uid: 'uid_student', email: 'student@awkum.edu.pk', emailVerified: true, idToken: 'ts' }
          : null,
      db: adapter,
    })
  );

  const server = http.createServer(mockApp);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const baseUrl = `http://127.0.0.1:${(server.address() as any).port}`;

  try {
    const errRes = await fetch(`${baseUrl}/err`);
    assert.equal(errRes.status, 500);
    const errBody = await errRes.json();
    assert.equal(errBody.error, 'Safe generic server failure.');
    assert.equal(errBody.code, 'INTERNAL_FAILURE');
    assert.ok(errBody.correlationId);
    assert.equal(JSON.stringify(errBody).includes('secret.jwt.token'), false);

    const studentCalRes = await fetch(`${baseUrl}/api/academic-calendar`, {
      headers: { 'x-caller': 'student' },
    });
    assert.equal(studentCalRes.status, 200);

    const studentWriteRes = await fetch(`${baseUrl}/api/academic-calendar/settings`, {
      method: 'PUT',
      headers: { 'x-caller': 'student', 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(studentWriteRes.status, 403);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('3. Push RESOURCE_EXHAUSTED retry classification retries only confirmed transient bursts and emits Retry-After', async () => {
  resetVapidKeyBundleCache();
  const vapidKeys = webpush.generateVAPIDKeys();
  const prevPub = process.env.VAPID_PUBLIC_KEY;
  const prevPriv = process.env.VAPID_PRIVATE_KEY;
  const prevSubj = process.env.VAPID_SUBJECT;
  process.env.VAPID_PUBLIC_KEY = vapidKeys.publicKey;
  process.env.VAPID_PRIVATE_KEY = vapidKeys.privateKey;
  process.env.VAPID_SUBJECT = 'mailto:alerts@awkum.edu.pk';

  let mode: 'generic_quota' | 'spark_monthly' | 'permission_denied' | 'transient_burst_then_ok' =
    'generic_quota';
  let getUserAttempts = 0;

  const { adapter } = createMemoryDb();
  const wrappedDb: PushDbAdapter = {
    ...adapter,
    async getDoc(col, docId, idToken) {
      if (col === 'users' && docId === 'uid_student') {
        getUserAttempts += 1;
        if (mode === 'generic_quota') {
          const err: any = new Error('8 RESOURCE_EXHAUSTED: Quota exceeded.');
          err.code = 8;
          throw err;
        }
        if (mode === 'spark_monthly') {
          const err: any = new Error('8 RESOURCE_EXHAUSTED: Monthly Spark spending limit exceeded.');
          err.code = 8;
          throw err;
        }
        if (mode === 'permission_denied') {
          const err: any = new Error('7 PERMISSION_DENIED: Missing or insufficient permissions.');
          err.code = 7;
          throw err;
        }
        if (mode === 'transient_burst_then_ok' && getUserAttempts === 1) {
          const err: any = new Error('8 RESOURCE_EXHAUSTED: Rate limit exceeded, please retry.');
          err.code = 8;
          throw err;
        }
        return { uid: 'uid_student', email: 's@awkum.edu.pk', role: 'student', status: 'active' };
      }
      return adapter.getDoc(col, docId, idToken);
    },
  };

  const app = express();
  app.use(express.json());
  app.use(
    '/api/push',
    createPushNotificationRouter({
      authenticate: async () => ({
        uid: 'uid_student',
        email: 's@awkum.edu.pk',
        emailVerified: true,
        idToken: 'tok-student',
      }),
      db: wrappedDb,
    })
  );

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const baseUrl = `http://127.0.0.1:${(server.address() as any).port}`;

  const postSub = () =>
    fetch(`${baseUrl}/api/push/subscribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        subscription: {
          endpoint: 'https://fcm.googleapis.com/fcm/send/remediation-test-ep',
          keys: {
            p256dh:
              'BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM',
            auth: 'tBHItJI5svbpez7KI4CCXg',
          },
        },
        prefs: DEFAULT_PWA_NOTIFICATION_PREFS,
      }),
    });

  try {
    // Generic RESOURCE_EXHAUSTED fails fast with 1 attempt (0 retries) and emits Retry-After
    mode = 'generic_quota';
    getUserAttempts = 0;
    const genericRes = await postSub();
    assert.equal(getUserAttempts, 1);
    assert.equal(genericRes.status, 503);
    const genericJson = await genericRes.json();
    assert.equal(genericJson.code, 'FIRESTORE_QUOTA_EXHAUSTED');
    assert.ok(Number(genericRes.headers.get('retry-after')) > 0);
    assert.ok(Number(genericJson.retryAfterSeconds) > 0);

    // Spark monthly quota fails fast with 1 attempt (0 retries)
    mode = 'spark_monthly';
    getUserAttempts = 0;
    const sparkRes = await postSub();
    assert.equal(getUserAttempts, 1);
    assert.equal(sparkRes.status, 503);
    assert.ok(Number((await sparkRes.json()).retryAfterSeconds) > 0);

    // PERMISSION_DENIED fails fast with 1 attempt (0 retries)
    mode = 'permission_denied';
    getUserAttempts = 0;
    const permRes = await postSub();
    assert.equal(getUserAttempts, 1);
    assert.equal(permRes.status, 403);

    // Confirmed transient rate-limit retries cleanly once and succeeds on attempt 2
    mode = 'transient_burst_then_ok';
    getUserAttempts = 0;
    const okRes = await postSub();
    assert.equal(getUserAttempts, 2);
    assert.equal(okRes.status, 200);
    const okJson = await okRes.json();
    assert.equal(okJson.saved, true);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    process.env.VAPID_PUBLIC_KEY = prevPub;
    process.env.VAPID_PRIVATE_KEY = prevPriv;
    process.env.VAPID_SUBJECT = prevSubj;
    resetVapidKeyBundleCache();
  }
});

test('4. Client push deduplication: exact HTTP call counts, session reset, and unconfirmed subscribe guard', async () => {
  const prevWindow = (globalThis as any).window;
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const prevNavigator = (globalThis as any).navigator;
  const prevNotification = (globalThis as any).Notification;
  const prevFetch = globalThis.fetch;
  const prevLocalStorage = (globalThis as any).localStorage;
  const prevSessionStorage = (globalThis as any).sessionStorage;
  const prevCustomEvent = (globalThis as any).CustomEvent;

  resetVapidKeyBundleCache();
  const vapidKeys = webpush.generateVAPIDKeys();
  const appServerKey = decodeKeyBytes(vapidKeys.publicKey);
  const sub = createFakeBrowserSubscription('https://fcm.googleapis.com/fcm/send/client-dedup-ep', appServerKey);

  const ls = new Map<string, string>();
  const ss = new Map<string, string>();
  let subscribeCalls = 0;
  let statusCalls = 0;
  let returnSavedFalse = false;
  let currentAuthUid = 'uid_alpha';

  try {
    (globalThis as any).CustomEvent = class<T = any> {
      type: string;
      detail: T;
      constructor(type: string, init?: { detail?: T }) {
        this.type = type;
        this.detail = init?.detail as T;
      }
    };
    (globalThis as any).localStorage = {
      getItem: (k: string) => ls.get(k) ?? null,
      setItem: (k: string, v: string) => ls.set(k, String(v)),
      removeItem: (k: string) => ls.delete(k),
      clear: () => ls.clear(),
      get length() {
        return ls.size;
      },
      key: (i: number) => Array.from(ls.keys())[i] ?? null,
    };
    (globalThis as any).sessionStorage = {
      getItem: (k: string) => ss.get(k) ?? null,
      setItem: (k: string, v: string) => ss.set(k, String(v)),
      removeItem: (k: string) => ss.delete(k),
      clear: () => ss.clear(),
      get length() {
        return ss.size;
      },
      key: (i: number) => Array.from(ss.keys())[i] ?? null,
    };
    (globalThis as any).Notification = {
      permission: 'granted',
      requestPermission: async () => 'granted',
    };
    const reg = {
      active: { state: 'activated' },
      pushManager: {
        getSubscription: async () => sub,
        subscribe: async () => sub,
      },
    };
    (globalThis as any).window = {
      location: { origin: 'http://127.0.0.1' },
      matchMedia: () => ({ matches: false }),
      dispatchEvent: () => true,
      PushManager: class MockPushManager {},
      Notification: (globalThis as any).Notification,
      localStorage: (globalThis as any).localStorage,
      sessionStorage: (globalThis as any).sessionStorage,
    };
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      writable: true,
      value: {
        userAgent: 'Mozilla/5.0 (Linux; Android 14)',
        serviceWorker: {
          ready: Promise.resolve(reg),
          getRegistration: async () => reg,
          register: async () => reg,
        },
      },
    });

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/api/push/vapid-public-key')) {
        return new Response(
          JSON.stringify({ configured: true, publicKey: vapidKeys.publicKey }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/api/push/subscription-status')) {
        statusCalls += 1;
        return new Response(
          JSON.stringify({ subscribed: true, activeDeviceCount: 1 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.endsWith('/api/push/subscribe')) {
        subscribeCalls += 1;
        await new Promise((r) => setTimeout(r, 15));
        if (returnSavedFalse) {
          return new Response(
            JSON.stringify({ success: true, saved: false }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(
          JSON.stringify({
            success: true,
            saved: true,
            id: `sub_${subscribeCalls}`,
            serverDeviceKeyHash: 'hash_dev_1',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ error: 'unexpected url ' + url }), { status: 404 });
    }) as typeof fetch;

    setRootServiceWorkerRegistrar(async () => reg as any);
    setPushAuthOverrideForTesting({
      authStateReady: async () => {},
      getCurrentUser: () => ({
        uid: currentAuthUid,
        getIdToken: async () => `tok-${currentAuthUid}`,
      }),
    });
    resetPushClientRuntimeCachesForTesting();

    // (a) 10 concurrent same-UID syncExistingPushSubscription calls -> 1 POST /subscribe, 0 GET /subscription-status
    const batch = await Promise.all(
      Array.from({ length: 10 }, () =>
        syncExistingPushSubscription({ uid: 'uid_alpha', role: 'student', classId: null, sectionId: null })
      )
    );
    assert.equal(subscribeCalls, 1);
    assert.equal(statusCalls, 0);
    assert.ok(batch.every((r) => r.pushSubscribed === true && r.pushStatus === 'active_synced'));

    // (b) Hydration with enrollment classId/sectionId -> 0 additional POST /subscribe
    const hydratedRes = await syncExistingPushSubscription({
      uid: 'uid_alpha',
      role: 'student',
      classId: 'cls_se',
      sectionId: 'sec_a',
      assignedClass: 'BSSE 3A',
    });
    assert.equal(subscribeCalls, 1);
    assert.equal(statusCalls, 0);
    assert.equal(hydratedRes.pushSubscribed, true);

    // (c) Different UID triggers its own sync (now subscribeCalls === 2)
    currentAuthUid = 'uid_beta';
    const betaRes = await syncExistingPushSubscription({
      uid: 'uid_beta',
      role: 'teacher',
    });
    assert.equal(subscribeCalls, 2);
    assert.equal(betaRes.pushSubscribed, true);

    // (d) Logout / session reset clears completed sync signatures so re-login syncs cleanly
    resetPushClientSessionState();
    currentAuthUid = 'uid_alpha';
    await syncExistingPushSubscription({ uid: 'uid_alpha', role: 'student' });
    assert.equal(subscribeCalls, 3);

    // (e) Unconfirmed server response (saved !== true) must NOT return active_synced
    resetPushClientSessionState();
    returnSavedFalse = true;
    const unconfirmed = await syncExistingPushSubscription({ uid: 'uid_alpha', role: 'student' });
    assert.equal(unconfirmed.pushSubscribed, false);
    assert.equal(unconfirmed.pushStatus, 'sync_failed');
  } finally {
    setPushAuthOverrideForTesting(null);
    setRootServiceWorkerRegistrar(null);
    resetPushClientRuntimeCachesForTesting();
    resetVapidKeyBundleCache();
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
  }
});

test('5. Assignment online submission awaits Firestore persistence and never returns success when write fails', async () => {
  const failWrite = await persistOnlineAssignmentSubmission({
    assignment: { submissionMode: 'online', allowOnlineSubmission: true },
    subDocId: 'asg1_st1',
    uid: 'uid_student_1',
    payload: { submittedContent: 'Answer' },
    writeSubmissionDoc: async () => {
      throw new Error('PERMISSION_DENIED: Firestore write rejected.');
    },
  });
  assert.equal(failWrite.ok, false);
  assert.match(failWrite.error || '', /PERMISSION_DENIED/);

  const noUser = await persistOnlineAssignmentSubmission({
    assignment: { submissionMode: 'online' },
    subDocId: 'asg1_st1',
    uid: '',
    payload: { submittedContent: 'Answer' },
    writeSubmissionDoc: async () => {},
  });
  assert.equal(noUser.ok, false);

  const physicalBlocked = await persistOnlineAssignmentSubmission({
    assignment: { submissionMode: 'physical', allowOnlineSubmission: false },
    subDocId: 'asg1_st1',
    uid: 'uid_student_1',
    payload: { submittedContent: 'Answer' },
    writeSubmissionDoc: async () => {},
  });
  assert.equal(physicalBlocked.ok, false);

  let persistedDocId = '';
  const okWrite = await persistOnlineAssignmentSubmission({
    assignment: { submissionMode: 'online' },
    subDocId: 'asg1_st1',
    uid: 'uid_student_1',
    payload: { submittedContent: 'Verified Answer' },
    writeSubmissionDoc: async (id) => {
      persistedDocId = id;
    },
  });
  assert.equal(okWrite.ok, true);
  assert.equal(persistedDocId, 'asg1_st1');
});

test('6. Password update uses Firebase Auth reauthentication + updatePassword and ProfileScreen contains zero fake help contacts', async () => {
  const calls: string[] = [];
  const ok = await changeAuthenticatedUserPassword(
    { currentPassword: 'old-password', newPassword: 'new-strong-password' },
    {
      currentUserOverride: {
        email: 'student@awkum.edu.pk',
        providerData: [{ providerId: 'password' }],
      },
      credentialBuilderFn: (email, pass) => {
        calls.push(`cred:${email}:${pass}`);
        return { email, pass };
      },
      reauthenticateFn: async () => {
        calls.push('reauth');
      },
      updatePasswordFn: async (_u, newP) => {
        calls.push(`update:${newP}`);
      },
    }
  );
  assert.equal(ok.success, true);
  assert.deepEqual(calls, ['cred:student@awkum.edu.pk:old-password', 'reauth', 'update:new-strong-password']);

  const wrongPass = await changeAuthenticatedUserPassword(
    { currentPassword: 'bad-password', newPassword: 'new-strong-password' },
    {
      currentUserOverride: { email: 'student@awkum.edu.pk', providerData: [{ providerId: 'password' }] },
      credentialBuilderFn: () => ({}),
      reauthenticateFn: async () => {
        const err: any = new Error('auth/wrong-password');
        err.code = 'auth/wrong-password';
        throw err;
      },
      updatePasswordFn: async () => {},
    }
  );
  assert.equal(wrongPass.success, false);
  assert.equal(wrongPass.code, 'WRONG_PASSWORD');

  const googleOnly = await changeAuthenticatedUserPassword(
    { currentPassword: 'old-password', newPassword: 'new-strong-password' },
    {
      currentUserOverride: { email: 'student@awkum.edu.pk', providerData: [{ providerId: 'google.com' }] },
    }
  );
  assert.equal(googleOnly.success, false);
  assert.equal(googleOnly.code, 'PASSWORD_PROVIDER_NOT_LINKED');

  const profileSource = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/screens/ProfileScreen.tsx'),
    'utf8'
  );
  assert.equal(profileSource.includes('Prof. Dr. Tariq Shah'), false);
  assert.equal(profileSource.includes('Usman Khan'), false);
  assert.equal(profileSource.includes('cs.coordinator@awkum.edu.pk'), false);
  assert.equal(profileSource.includes('support.classhub@awkum.edu.pk'), false);
  assert.equal(profileSource.includes('+92 333 5556677'), false);
  assert.equal(profileSource.includes('changeAuthenticatedUserPassword'), true);
});

test('7. Cloudinary upload failure in teacherService and TeacherAssignmentsView aborts cleanly with zero base64 fallback or Firestore write', async () => {
  let assignmentAddCalls = 0;
  const fakeAttachment = { name: 'notes.pdf', size: 2048 } as unknown as File;
  const asgRes = await createTeacherAssignment(
    {
      subjectId: 'subj_1',
      subjectName: 'Algorithms',
      title: 'Lab 1',
      description: 'Solve graphs',
      dueDate: '2026-12-20',
      totalMarks: 10,
      allowLate: false,
      attachedFile: fakeAttachment,
      teacherEmail: 'teacher@awkum.edu.pk',
      teacherName: 'Instructor',
    },
    {
      uploadFileFn: async () => {
        throw new Error('Cloudinary 502 error');
      },
      addDocFn: async () => {
        assignmentAddCalls += 1;
        return { id: 'asg_should_not_exist' };
      },
    }
  );
  assert.equal(asgRes.success, false);
  assert.match(asgRes.error || '', /Cloudinary 502 error/);
  assert.equal(assignmentAddCalls, 0);

  let documentAddCalls = 0;
  const docRes = await uploadTeacherDocument(
    {
      subjectId: 'subj_1',
      subjectName: 'Algorithms',
      title: 'Slides Week 1',
      category: 'Lectures',
      file: fakeAttachment,
      teacherEmail: 'teacher@awkum.edu.pk',
      teacherName: 'Instructor',
    },
    {
      uploadFileFn: async () => {
        throw new Error('Upload service offline');
      },
      addDocFn: async () => {
        documentAddCalls += 1;
        return { id: 'doc_should_not_exist' };
      },
    }
  );
  assert.equal(docRes.success, false);
  assert.match(docRes.error || '', /Upload service offline/);
  assert.equal(documentAddCalls, 0);

  const teacherServiceSource = fs.readFileSync(
    path.resolve(process.cwd(), 'src/lib/teacherService.ts'),
    'utf8'
  );
  const teacherAssignmentsViewSource = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/teacher/TeacherAssignmentsView.tsx'),
    'utf8'
  );
  assert.equal(teacherServiceSource.includes('fileToDataUrl'), false);
  assert.equal(teacherAssignmentsViewSource.includes('fileToDataUrl'), false);
});
