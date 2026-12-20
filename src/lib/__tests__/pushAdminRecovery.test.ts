/**
 * Regression & Recovery Suite: Firebase Admin ADC, Structured Fallback Telemetry,
 * Push Subscription Recovery, HTTP Diagnostics & Recoverable Non-Blocking Index Maintenance.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import * as webpushModule from 'web-push';
import {
  createServerApp,
  type AdminFirestoreStructuredLog,
} from '../../../server';
import { resetVapidKeyBundleCache } from '../../server/pushNotificationHandler';
import { computeOpaqueDeviceKeyHash } from '../pwaNotificationService';

const webpush: typeof webpushModule =
  (webpushModule as unknown as { default?: typeof webpushModule }).default || webpushModule;

type MockAdminFailureMode =
  | 'ok'
  | 'permission_denied'
  | 'unavailable'
  | 'resource_exhausted'
  | 'hang_timeout';

function createMockAdminFirestore(initialSeed: Record<string, Record<string, Record<string, any>>> = {}) {
  const store = new Map<string, Map<string, Record<string, any>>>();
  for (const [col, docs] of Object.entries(initialSeed)) {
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

  let failureModeByCollection = new Map<string, MockAdminFailureMode>();
  let globalFailureMode: MockAdminFailureMode = 'ok';
  let writeDelayByCollection = new Map<string, number>();
  let failWriteOnceForCollection = new Map<string, boolean>();
  const opLog: Array<{ op: string; col: string; id?: string }> = [];

  const maybeFail = async (op: string, col: string) => {
    const mode = failureModeByCollection.get(col) || globalFailureMode;
    if (mode === 'permission_denied') {
      throw Object.assign(
        new Error(`7 PERMISSION_DENIED: Missing or insufficient permissions for student@awkum.edu.pk`),
        { code: 7 }
      );
    }
    if (mode === 'unavailable') {
      throw Object.assign(new Error('14 UNAVAILABLE: Firestore backend temporarily unavailable'), {
        code: 14,
      });
    }
    if (mode === 'resource_exhausted') {
      throw Object.assign(new Error('8 RESOURCE_EXHAUSTED: Firestore quota exceeded'), {
        code: 8,
      });
    }
    if (mode === 'hang_timeout') {
      await new Promise(() => {});
    }
    if (op === 'write' && failWriteOnceForCollection.get(col)) {
      failWriteOnceForCollection.set(col, false);
      throw Object.assign(new Error('14 UNAVAILABLE: Transient write error'), { code: 14 });
    }
    const delayMs = writeDelayByCollection.get(col) || 0;
    if (delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  };

  const makeSnap = (id: string, data: Record<string, any> | undefined) => ({
    id,
    exists: Boolean(data),
    data: () => (data ? structuredClone(data) : undefined),
  });

  const makeQuery = (
    col: string,
    filters: Array<{ field: string; op: string; value: any }> = [],
    orderField: string | null = null,
    orderDir: 'asc' | 'desc' = 'asc',
    limitCount: number | null = null,
    afterId: string | null = null
  ): any => ({
    where(field: string, op: string, value: any) {
      return makeQuery(col, [...filters, { field, op, value }], orderField, orderDir, limitCount, afterId);
    },
    orderBy(field: string, dir: 'asc' | 'desc' = 'asc') {
      return makeQuery(col, filters, field, dir, limitCount, afterId);
    },
    limit(n: number) {
      return makeQuery(col, filters, orderField, orderDir, n, afterId);
    },
    startAfter(docSnap: { id: string }) {
      return makeQuery(col, filters, orderField, orderDir, limitCount, docSnap?.id || null);
    },
    async get() {
      opLog.push({ op: 'query', col });
      await maybeFail('read', col);
      let rows = Array.from(getCol(col).entries()).filter(([, data]) =>
        filters.every((f) => {
          const val = data?.[f.field];
          if (f.op === '==') return val === f.value;
          if (f.op === '!=') return val !== f.value;
          if (f.op === 'in') return Array.isArray(f.value) && f.value.includes(val);
          if (f.op === '>') return val > f.value;
          if (f.op === '>=') return val >= f.value;
          if (f.op === '<') return val < f.value;
          if (f.op === '<=') return val <= f.value;
          return true;
        })
      );
      if (orderField) {
        rows.sort(([idA, dataA], [idB, dataB]) => {
          const a = typeof orderField === 'string' ? dataA?.[orderField] : idA;
          const b = typeof orderField === 'string' ? dataB?.[orderField] : idB;
          const cmp = a < b ? -1 : a > b ? 1 : 0;
          return orderDir === 'desc' ? -cmp : cmp;
        });
      } else {
        rows.sort(([idA], [idB]) => (idA < idB ? -1 : idA > idB ? 1 : 0));
      }
      if (afterId) {
        const idx = rows.findIndex(([id]) => id === afterId);
        if (idx >= 0) rows = rows.slice(idx + 1);
      }
      if (typeof limitCount === 'number') {
        rows = rows.slice(0, limitCount);
      }
      const docs = rows.map(([id, data]) => makeSnap(id, data));
      return {
        empty: docs.length === 0,
        docs,
        forEach(cb: (d: any) => void) {
          docs.forEach(cb);
        },
      };
    },
  });

  const firestore: any = {
    collection(col: string) {
      const baseQuery = makeQuery(col);
      return {
        ...baseQuery,
        doc(docId?: string) {
          const resolvedId =
            docId || `auto_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
          return {
            id: resolvedId,
            __col: col,
            __id: resolvedId,
            async get() {
              opLog.push({ op: 'get', col, id: resolvedId });
              await maybeFail('read', col);
              return makeSnap(resolvedId, getCol(col).get(resolvedId));
            },
            async set(data: Record<string, any>, setOpts?: { merge?: boolean }) {
              opLog.push({ op: 'set', col, id: resolvedId });
              await maybeFail('write', col);
              if (setOpts?.merge) {
                const prev = getCol(col).get(resolvedId) || {};
                getCol(col).set(resolvedId, {
                  ...structuredClone(prev),
                  ...structuredClone(data),
                });
              } else {
                getCol(col).set(resolvedId, structuredClone(data));
              }
            },
            async delete() {
              opLog.push({ op: 'delete', col, id: resolvedId });
              await maybeFail('write', col);
              getCol(col).delete(resolvedId);
            },
          };
        },
        async add(data: Record<string, any>) {
          opLog.push({ op: 'add', col });
          await maybeFail('write', col);
          const id = `auto_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
          getCol(col).set(id, structuredClone(data));
          return { id };
        },
      };
    },
    async runTransaction(fn: (tx: any) => Promise<any>) {
      const tx = {
        get: (target: any) => target.get(),
        set: (target: any, data: Record<string, any>, setOpts?: { merge?: boolean }) =>
          target.set(data, setOpts),
      };
      return fn(tx);
    },
  };

  return {
    firestore,
    getAll: (col: string) =>
      Array.from(getCol(col).entries()).map(([id, data]) => ({ id, data: structuredClone(data) })),
    getDocData: (col: string, id: string) => {
      const row = getCol(col).get(id);
      return row ? structuredClone(row) : null;
    },
    setFailureMode: (mode: MockAdminFailureMode, col?: string) => {
      if (col) {
        if (mode === 'ok') failureModeByCollection.delete(col);
        else failureModeByCollection.set(col, mode);
      } else {
        globalFailureMode = mode;
      }
    },
    setWriteDelay: (col: string, ms: number) => {
      if (ms <= 0) writeDelayByCollection.delete(col);
      else writeDelayByCollection.set(col, ms);
    },
    setFailWriteOnce: (col: string) => {
      failWriteOnceForCollection.set(col, true);
    },
    getOpLog: () => [...opLog],
    clearOpLog: () => {
      opLog.length = 0;
    },
  };
}

async function startServer(options: Parameters<typeof createServerApp>[0]) {
  const app = await createServerApp({ skipVite: true, skipBackgroundScheduler: true, ...options });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  return {
    app,
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test('Admin SDK ADC flow: Student & Master Admin push save/status, idempotency, multi-device, and cross-user isolation', async () => {
  const vapid = webpush.generateVAPIDKeys();
  const prevPub = process.env.VAPID_PUBLIC_KEY;
  const prevPriv = process.env.VAPID_PRIVATE_KEY;
  const prevSub = process.env.VAPID_SUBJECT;
  process.env.VAPID_PUBLIC_KEY = vapid.publicKey;
  process.env.VAPID_PRIVATE_KEY = vapid.privateKey;
  process.env.VAPID_SUBJECT = 'mailto:classhub-notifications@awkum.edu.pk';
  resetVapidKeyBundleCache();

  const mockDb = createMockAdminFirestore({
    users: {
      uid_student_a: {
        uid: 'uid_student_a',
        email: 'student.a@awkum.edu.pk',
        role: 'student',
        classId: 'bs_se_2',
        sectionId: 'sec_a',
        assignedClass: 'BS SE 2nd (A)',
        status: 'active',
      },
      uid_student_b: {
        uid: 'uid_student_b',
        email: 'student.b@awkum.edu.pk',
        role: 'student',
        classId: 'bs_se_2',
        sectionId: 'sec_b',
        assignedClass: 'BS SE 2nd (B)',
        status: 'active',
      },
      uid_master_admin: {
        uid: 'uid_master_admin',
        email: 'hasnainbuilds724656@gmail.com',
        role: 'master_admin',
        roles: ['master_admin'],
        status: 'active',
      },
    },
    notificationSchedulerState: {
      runtime: {
        lastSuccessfulSchedulerTickAt: '2026-11-30T08:00:00.000Z',
        lastSchedulerTickStatus: 'ok',
        pendingSchedulerWorkCount: 0,
        lastSchedulerProcessingDurationMs: 18,
      },
    },
  });

  const srv = await startServer({
    adminDbOverride: mockDb.firestore,
    isProductionOverride: true,
    verifyCallerOverride: async (req) => {
      const auth = String(req.headers.authorization || '');
      if (auth === 'Bearer tok_student_a') {
        return { uid: 'uid_student_a', email: 'student.a@awkum.edu.pk', idToken: 'tok_student_a' };
      }
      if (auth === 'Bearer tok_student_b') {
        return { uid: 'uid_student_b', email: 'student.b@awkum.edu.pk', idToken: 'tok_student_b' };
      }
      if (auth === 'Bearer tok_master_admin') {
        return {
          uid: 'uid_master_admin',
          email: 'hasnainbuilds724656@gmail.com',
          idToken: 'tok_master_admin',
        };
      }
      return null;
    },
  });

  try {
    // 1. /api/health reports verified Admin SDK Firestore connectivity with zero secret/PII leakage
    const healthRes = await fetch(`${srv.baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    const healthText = await healthRes.text();
    assert.equal(healthText.includes('student.a@awkum.edu.pk'), false);
    assert.equal(healthText.includes(vapid.privateKey), false);
    const health = JSON.parse(healthText);
    assert.equal(health.status, 'healthy');
    assert.equal(health.firebaseAdmin.firestoreMode, 'admin_sdk');
    assert.equal(health.firebaseAdmin.firestoreConnected, true);
    assert.equal(health.firebaseAdmin.firestoreHealthy, true);
    assert.equal(health.firebaseAdmin.firestoreStatus, 'verified');
    assert.equal(health.firebaseAdmin.fallbackActive, false);

    // 2. Student A saves Device 1 and confirms idempotency + multi-device preservation
    const ep1 = 'https://fcm.googleapis.com/fcm/send/student_a_android_1';
    const ep2 = 'https://updates.push.services.mozilla.com/wpush/v2/student_a_desktop_2';
    const hash1 = await computeOpaqueDeviceKeyHash(ep1);
    const hash2 = await computeOpaqueDeviceKeyHash(ep2);

    const save1 = await fetch(`${srv.baseUrl}/api/push/subscribe`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer tok_student_a',
      },
      body: JSON.stringify({
        subscription: {
          endpoint: ep1,
          expirationTime: null,
          keys: { p256dh: 'key_p256dh_1', auth: 'key_auth_1' },
        },
        preferences: { enabled: true, announcements: true },
      }),
    });
    assert.equal(save1.status, 200);
    const save1Json: any = await save1.json();
    assert.equal(save1Json.saved, true);
    assert.equal(save1Json.id, `uid_student_a_${hash1}`);

    // Idempotent duplicate subscribe
    const save1Repeat = await fetch(`${srv.baseUrl}/api/push/subscribe`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer tok_student_a',
      },
      body: JSON.stringify({
        subscription: {
          endpoint: ep1,
          expirationTime: null,
          keys: { p256dh: 'key_p256dh_1', auth: 'key_auth_1' },
        },
      }),
    });
    assert.equal(save1Repeat.status, 200);
    assert.equal(
      mockDb.getAll('pushSubscriptions').filter((d) => d.data.uid === 'uid_student_a').length,
      1
    );

    // Second device added cleanly
    const save2 = await fetch(`${srv.baseUrl}/api/push/subscribe`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer tok_student_a',
      },
      body: JSON.stringify({
        subscription: {
          endpoint: ep2,
          expirationTime: null,
          keys: { p256dh: 'key_p256dh_2', auth: 'key_auth_2' },
        },
      }),
    });
    assert.equal(save2.status, 200);
    assert.equal(
      mockDb.getAll('pushSubscriptions').filter((d) => d.data.uid === 'uid_student_a').length,
      2
    );

    const statusA = await fetch(
      `${srv.baseUrl}/api/push/subscription-status?deviceKeyHash=${encodeURIComponent(hash2!)}`,
      { headers: { Authorization: 'Bearer tok_student_a' } }
    );
    assert.equal(statusA.status, 200);
    const statusAJson: any = await statusA.json();
    assert.equal(statusAJson.subscriptionExists, true);
    assert.equal(statusAJson.activeDeviceCount, 2);
    assert.equal(statusAJson.currentDeviceMatched, true);

    // 3. Master Admin push subscription save & status check
    const epAdmin = 'https://fcm.googleapis.com/fcm/send/master_admin_device';
    const hashAdmin = await computeOpaqueDeviceKeyHash(epAdmin);
    const saveAdmin = await fetch(`${srv.baseUrl}/api/push/subscribe`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer tok_master_admin',
      },
      body: JSON.stringify({
        subscription: {
          endpoint: epAdmin,
          expirationTime: null,
          keys: { p256dh: 'admin_p256dh', auth: 'admin_auth' },
        },
      }),
    });
    assert.equal(saveAdmin.status, 200);
    const statusAdmin = await fetch(
      `${srv.baseUrl}/api/push/subscription-status?deviceKeyHash=${encodeURIComponent(hashAdmin!)}`,
      { headers: { Authorization: 'Bearer tok_master_admin' } }
    );
    assert.equal(statusAdmin.status, 200);
    const statusAdminJson: any = await statusAdmin.json();
    assert.equal(statusAdminJson.subscriptionExists, true);
    assert.equal(statusAdminJson.currentDeviceMatched, true);

    // 4. Cross-user ownership rejection: Student B cannot spoof uid, read A's status, or unsubscribe A
    const spoofSaveB = await fetch(`${srv.baseUrl}/api/push/subscribe`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer tok_student_b',
      },
      body: JSON.stringify({
        uid: 'uid_student_a',
        role: 'master_admin',
        subscription: {
          endpoint: 'https://fcm.googleapis.com/fcm/send/student_b_device',
          expirationTime: null,
          keys: { p256dh: 'b_p256dh', auth: 'b_auth' },
        },
      }),
    });
    assert.equal(spoofSaveB.status, 200);
    const spoofSaveBJson: any = await spoofSaveB.json();
    assert.ok(String(spoofSaveBJson.id).startsWith('uid_student_b_'));

    const crossStatus = await fetch(
      `${srv.baseUrl}/api/push/subscription-status?deviceKeyHash=${encodeURIComponent(hash1!)}`,
      { headers: { Authorization: 'Bearer tok_student_b' } }
    );
    assert.equal(crossStatus.status, 200);
    const crossStatusJson: any = await crossStatus.json();
    assert.equal(crossStatusJson.currentDeviceMatched, false);

    // Unsubscribe attempt by B using A's endpoint only deletes `${uid_student_b}_${hash1}`, leaving A's doc intact
    const crossUnsub = await fetch(`${srv.baseUrl}/api/push/unsubscribe`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer tok_student_b',
      },
      body: JSON.stringify({ endpoint: ep1 }),
    });
    assert.equal(crossUnsub.status, 200);
    assert.ok(mockDb.getDocData('pushSubscriptions', `uid_student_a_${hash1}`));
  } finally {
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

test('Admin SDK errors (PERMISSION_DENIED, UNAVAILABLE, RESOURCE_EXHAUSTED, DEADLINE_EXCEEDED) fail cleanly with sanitized logs and degrade /api/health', async () => {
  const vapid = webpush.generateVAPIDKeys();
  const prevPub = process.env.VAPID_PUBLIC_KEY;
  const prevPriv = process.env.VAPID_PRIVATE_KEY;
  const prevSub = process.env.VAPID_SUBJECT;
  process.env.VAPID_PUBLIC_KEY = vapid.publicKey;
  process.env.VAPID_PRIVATE_KEY = vapid.privateKey;
  process.env.VAPID_SUBJECT = 'mailto:classhub-notifications@awkum.edu.pk';
  resetVapidKeyBundleCache();

  const mockDb = createMockAdminFirestore({
    users: {
      uid_student_a: {
        uid: 'uid_student_a',
        email: 'student.a@awkum.edu.pk',
        role: 'student',
        status: 'active',
      },
    },
  });

  const adminLogs: AdminFirestoreStructuredLog[] = [];
  let restFetchCalls = 0;

  const srv = await startServer({
    adminDbOverride: mockDb.firestore,
    adminFirestoreOpTimeoutMs: 100,
    adminFirestoreHealthTimeoutMs: 200,
    isProductionOverride: true,
    onAdminFirestoreLogOverride: (entry) => adminLogs.push(entry),
    restFetchOverride: (async () => {
      restFetchCalls += 1;
      throw new Error('REST fallback must NOT be invoked silently when allowCallerRestFallbackOnAdminError is false');
    }) as typeof fetch,
    verifyCallerOverride: async (req) =>
      req.headers.authorization === 'Bearer super_secret_user_id_token_abc'
        ? {
            uid: 'uid_student_a',
            email: 'student.a@awkum.edu.pk',
            idToken: 'super_secret_user_id_token_abc',
          }
        : null,
  });

  try {
    const ep = 'https://fcm.googleapis.com/fcm/send/secret_device_endpoint_xyz';
    const hash = await computeOpaqueDeviceKeyHash(ep);

    // 1. Admin IAM PERMISSION_DENIED -> HTTP 503 ADMIN_FIRESTORE_PERMISSION_DENIED (no silent REST fallback)
    mockDb.setFailureMode('permission_denied', 'pushSubscriptions');
    const permStatusRes = await fetch(
      `${srv.baseUrl}/api/push/subscription-status?deviceKeyHash=${hash}`,
      { headers: { Authorization: 'Bearer super_secret_user_id_token_abc' } }
    );
    assert.equal(permStatusRes.status, 503);
    const permStatusJson: any = await permStatusRes.json();
    assert.equal(permStatusJson.code, 'ADMIN_FIRESTORE_PERMISSION_DENIED');
    assert.ok(permStatusJson.correlationId);
    assert.equal(restFetchCalls, 0, 'Must never silently fall back to caller REST in strict admin_sdk mode');

    const permSaveRes = await fetch(`${srv.baseUrl}/api/push/subscribe`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer super_secret_user_id_token_abc',
      },
      body: JSON.stringify({
        subscription: {
          endpoint: ep,
          expirationTime: null,
          keys: { p256dh: 'secret_p256dh_123', auth: 'secret_auth_123' },
        },
      }),
    });
    assert.equal(permSaveRes.status, 503);
    const permSaveJson: any = await permSaveRes.json();
    assert.equal(permSaveJson.code, 'ADMIN_FIRESTORE_PERMISSION_DENIED');
    assert.ok(permSaveJson.correlationId);

    // Also fail health probe with PERMISSION_DENIED -> /api/health reports degraded
    mockDb.setFailureMode('permission_denied', 'notificationSchedulerState');
    const degradedHealthRes = await fetch(`${srv.baseUrl}/api/health`);
    assert.equal(degradedHealthRes.status, 200);
    const degradedHealthJson: any = await degradedHealthRes.json();
    assert.equal(degradedHealthJson.status, 'degraded');
    assert.equal(degradedHealthJson.firebaseAdmin.firestoreHealthy, false);
    assert.equal(degradedHealthJson.firebaseAdmin.firestoreStatus, 'permission_denied');
    assert.equal(degradedHealthJson.firebaseAdmin.firestoreErrorCode, 'PERMISSION_DENIED');

    // 2. UNAVAILABLE -> HTTP 503 FIRESTORE_UNAVAILABLE
    mockDb.setFailureMode('unavailable', 'pushSubscriptions');
    const unavailRes = await fetch(`${srv.baseUrl}/api/push/subscription-status`, {
      headers: { Authorization: 'Bearer super_secret_user_id_token_abc' },
    });
    assert.equal(unavailRes.status, 503);
    assert.equal(((await unavailRes.json()) as any).code, 'FIRESTORE_UNAVAILABLE');

    // 3. RESOURCE_EXHAUSTED -> HTTP 503 FIRESTORE_QUOTA_EXHAUSTED
    mockDb.setFailureMode('resource_exhausted', 'pushSubscriptions');
    const quotaRes = await fetch(`${srv.baseUrl}/api/push/subscribe`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer super_secret_user_id_token_abc',
      },
      body: JSON.stringify({
        subscription: {
          endpoint: ep,
          expirationTime: null,
          keys: { p256dh: 'secret_p256dh_123', auth: 'secret_auth_123' },
        },
      }),
    });
    assert.equal(quotaRes.status, 503);
    assert.equal(((await quotaRes.json()) as any).code, 'FIRESTORE_QUOTA_EXHAUSTED');

    // 4. Hung Firestore call -> bounded timeout -> HTTP 504 FIRESTORE_TIMEOUT + /health deadline_exceeded
    mockDb.setFailureMode('hang_timeout', 'pushSubscriptions');
    mockDb.setFailureMode('hang_timeout', 'notificationSchedulerState');
    const timeoutRes = await fetch(`${srv.baseUrl}/api/push/subscription-status`, {
      headers: { Authorization: 'Bearer super_secret_user_id_token_abc' },
    });
    assert.equal(timeoutRes.status, 504);
    assert.equal(((await timeoutRes.json()) as any).code, 'FIRESTORE_TIMEOUT');

    const timeoutHealthRes = await fetch(`${srv.baseUrl}/api/health`);
    const timeoutHealthJson: any = await timeoutHealthRes.json();
    assert.equal(timeoutHealthJson.status, 'degraded');
    assert.equal(timeoutHealthJson.firebaseAdmin.firestoreStatus, 'deadline_exceeded');
    assert.equal(timeoutHealthJson.firebaseAdmin.firestoreErrorCode, 'DEADLINE_EXCEEDED');

    // 5. Verify structured logs contain correlationId, durationMs, projectId, fallbackUsed:'none', zero PII/secrets
    assert.ok(adminLogs.length >= 4);
    const serializedLogs = JSON.stringify(adminLogs);
    assert.equal(serializedLogs.includes('super_secret_user_id_token_abc'), false);
    assert.equal(serializedLogs.includes('secret_device_endpoint_xyz'), false);
    assert.equal(serializedLogs.includes('secret_p256dh_123'), false);
    assert.equal(serializedLogs.includes('secret_auth_123'), false);
    assert.equal(serializedLogs.includes('student@awkum.edu.pk'), false);
    for (const log of adminLogs) {
      assert.ok(log.correlationId);
      assert.equal(typeof log.durationMs, 'number');
      assert.equal(log.fallbackUsed, 'none');
      assert.ok(log.projectId);
    }
  } finally {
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

test('Explicit caller REST fallback mode logs fallbackUsed: caller_rest and forces /api/health degraded honesty', async () => {
  const mockDb = createMockAdminFirestore({
    users: {
      uid_student_a: { uid: 'uid_student_a', email: 'student.a@awkum.edu.pk', role: 'student', status: 'active' },
    },
    notificationSchedulerState: {
      runtime: { lastSchedulerTickStatus: 'ok' },
    },
  });

  // Admin read works on notificationSchedulerState, fails with PERMISSION_DENIED on pushSubscriptions
  mockDb.setFailureMode('permission_denied', 'pushSubscriptions');

  const adminLogs: AdminFirestoreStructuredLog[] = [];
  const srv = await startServer({
    adminDbOverride: mockDb.firestore,
    isProductionOverride: true,
    allowCallerRestFallbackOnAdminError: true,
    onAdminFirestoreLogOverride: (entry) => adminLogs.push(entry),
    restFetchOverride: (async () => {
      return new Response(
        JSON.stringify({
          error: { code: 403, message: 'Missing or insufficient permissions.' },
        }),
        { status: 403, headers: { 'Content-Type': 'application/json' } }
      );
    }) as typeof fetch,
    verifyCallerOverride: async () => ({
      uid: 'uid_student_a',
      email: 'student.a@awkum.edu.pk',
      idToken: 'tok_a',
    }),
  });

  try {
    const ep = 'https://fcm.googleapis.com/fcm/send/rest_fb_device';
    const hash = await computeOpaqueDeviceKeyHash(ep);
    const statusRes = await fetch(
      `${srv.baseUrl}/api/push/subscription-status?deviceKeyHash=${hash}`
    );
    assert.equal(statusRes.status, 403);
    const statusJson: any = await statusRes.json();
    assert.equal(statusJson.code, 'FIRESTORE_RULES_PERMISSION_DENIED');

    // Structured log explicitly marks caller_rest fallback
    const fbLog = adminLogs.find((l) => l.fallbackUsed === 'caller_rest');
    assert.ok(fbLog, 'Expected structured log with fallbackUsed=caller_rest');
    assert.equal(fbLog!.event, 'admin_firestore_fallback_activated');
    assert.equal(fbLog!.firebaseErrorCode, 'PERMISSION_DENIED');

    // Even though health probe on notificationSchedulerState succeeds, /api/health reports degraded because fallback occurred
    const healthRes = await fetch(`${srv.baseUrl}/api/health`);
    const healthJson: any = await healthRes.json();
    assert.equal(healthJson.firebaseAdmin.fallbackActive, true);
    assert.ok(healthJson.firebaseAdmin.lastFallbackAt);
    assert.equal(healthJson.firebaseAdmin.firestoreHealthy, false);
    assert.equal(healthJson.status, 'degraded');
  } finally {
    await srv.close();
  }
});

test('Non-blocking recoverable push index maintenance: subscribe responds immediately, coalesces duplicates, retries failures, and recovers across restart', async () => {
  const vapid = webpush.generateVAPIDKeys();
  const prevPub = process.env.VAPID_PUBLIC_KEY;
  const prevPriv = process.env.VAPID_PRIVATE_KEY;
  const prevSub = process.env.VAPID_SUBJECT;
  process.env.VAPID_PUBLIC_KEY = vapid.publicKey;
  process.env.VAPID_PRIVATE_KEY = vapid.privateKey;
  process.env.VAPID_SUBJECT = 'mailto:classhub-notifications@awkum.edu.pk';
  resetVapidKeyBundleCache();

  const mockDb = createMockAdminFirestore({
    users: {
      uid_student_fast: {
        uid: 'uid_student_fast',
        email: 'fast@awkum.edu.pk',
        role: 'student',
        classId: 'bs_cs_4',
        sectionId: 'sec_a',
        assignedClass: 'BS CS 4th (A)',
        status: 'active',
      },
    },
    sectionNotificationIndexes: {
      sec_bs_cs_4__sec_a: {
        id: 'sec_bs_cs_4__sec_a',
        classKey: 'sec_bs_cs_4__sec_a',
        sectionLabel: 'BS CS 4th (A)',
        academicClassId: 'bs_cs_4',
        sectionId: 'sec_a',
        members: [
          {
            uid: 'uid_student_fast',
            role: 'student',
            hasPushSubscription: false,
          },
        ],
        eligibleUids: ['uid_student_fast'],
        subscribedUids: [],
        eligibleCount: 1,
        subscribedCount: 0,
        version: 'initial',
        updatedAt: '2026-11-30T00:00:00.000Z',
      },
    },
  });

  // Delay sectionNotificationIndexes writes by 350ms to prove POST /subscribe does NOT block on index maintenance!
  mockDb.setWriteDelay('sectionNotificationIndexes', 350);
  // Force first write to sectionNotificationIndexes to fail transiently once so retry backoff is exercised
  mockDb.setFailWriteOnce('sectionNotificationIndexes');

  const srv1 = await startServer({
    adminDbOverride: mockDb.firestore,
    pushIndexSyncRetryBaseDelayMs: 20,
    pushIndexSyncMaxRetries: 3,
    verifyCallerOverride: async () => ({
      uid: 'uid_student_fast',
      email: 'fast@awkum.edu.pk',
      idToken: 'tok_fast',
    }),
  });

  const ep = 'https://fcm.googleapis.com/fcm/send/fast_nonblocking_device';

  try {
    const t0 = Date.now();
    const res = await fetch(`${srv1.baseUrl}/api/push/subscribe`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer tok_fast',
      },
      body: JSON.stringify({
        subscription: {
          endpoint: ep,
          expirationTime: null,
          keys: { p256dh: 'fast_p256dh', auth: 'fast_auth' },
        },
        preferences: { enabled: true, scheduleReminders: true },
      }),
    });
    const elapsedMs = Date.now() - t0;
    assert.equal(res.status, 200);
    assert.ok(
      elapsedMs < 250,
      `POST /api/push/subscribe must respond immediately without waiting for 350ms section index maintenance (took ${elapsedMs}ms)`
    );

    const controller1 = srv1.app.locals.scheduleNotificationController;
    // Trigger rapid duplicate enqueues for same UID while first is running
    controller1.enqueueUserPushIndexSync('uid_student_fast', '');
    controller1.enqueueUserPushIndexSync('uid_student_fast', '');
    controller1.enqueueUserPushIndexSync('uid_student_fast', '');

    const flushRes1 = await controller1.flushPendingPushIndexSyncs(3000);
    assert.equal(flushRes1.remaining, 0);
    assert.equal(flushRes1.checkpointed, 0);
    const stats1 = controller1.getPushIndexMaintainerStats();
    assert.ok(stats1.coalescedCount >= 1, 'Expected duplicate enqueues for same UID to coalesce');

    const updatedIndex = mockDb.getDocData('sectionNotificationIndexes', 'sec_bs_cs_4__sec_a');
    assert.ok(updatedIndex);
    assert.equal(updatedIndex.members[0].hasPushSubscription, true);
    assert.deepEqual(updatedIndex.subscribedUids, ['uid_student_fast']);
  } finally {
    await srv1.close();
  }

  // Test durable checkpoint & cross-restart recovery when process shuts down before slow index sync finishes
  const resetDoc = mockDb.getDocData('sectionNotificationIndexes', 'sec_bs_cs_4__sec_a');
  assert.ok(resetDoc);
  resetDoc.members[0].hasPushSubscription = false;
  resetDoc.subscribedUids = [];
  resetDoc.subscribedCount = 0;
  resetDoc.version = 'reset';
  await mockDb.firestore
    .collection('sectionNotificationIndexes')
    .doc('sec_bs_cs_4__sec_a')
    .set(resetDoc);

  mockDb.setWriteDelay('sectionNotificationIndexes', 300);
  const srv2 = await startServer({
    adminDbOverride: mockDb.firestore,
    pushIndexSyncRetryBaseDelayMs: 20,
    pushIndexSyncMaxRetries: 1,
  });
  try {
    const controller2 = srv2.app.locals.scheduleNotificationController;
    controller2.enqueueUserPushIndexSync('uid_student_fast', '');
    // Simulate quick shutdown timeout (50ms) before 300ms index write completes -> durable checkpoint written!
    const flushShutdown = await controller2.flushPendingPushIndexSyncs(10);
    assert.equal(flushShutdown.checkpointed, 1);

    const checkpointDoc = mockDb.getDocData('notificationSchedulerState', 'pendingPushIndexSyncs');
    assert.ok(checkpointDoc);
    assert.deepEqual(checkpointDoc.pendingUids, ['uid_student_fast']);
    const checkpointStr = JSON.stringify(checkpointDoc);
    assert.equal(checkpointStr.includes('fcm.googleapis.com'), false);
    assert.equal(checkpointStr.includes('fast_p256dh'), false);
    assert.equal(checkpointStr.includes('fast@awkum.edu.pk'), false);
  } finally {
    await srv2.close();
  }

  // Wait briefly for slow mock promise timer on srv2 to settle, then clear delay and simulate process restart
  await new Promise((r) => setTimeout(r, 350));
  mockDb.setWriteDelay('sectionNotificationIndexes', 0);

  const srv3 = await startServer({
    adminDbOverride: mockDb.firestore,
  });
  try {
    const controller3 = srv3.app.locals.scheduleNotificationController;
    const drained = await controller3.drainPendingPushIndexSyncs('');
    assert.equal(drained.processed, 1);
    assert.equal(drained.remaining, 0);

    const recoveredIndex = mockDb.getDocData('sectionNotificationIndexes', 'sec_bs_cs_4__sec_a');
    assert.ok(recoveredIndex);
    assert.equal(recoveredIndex.members[0].hasPushSubscription, true);
    assert.deepEqual(recoveredIndex.subscribedUids, ['uid_student_fast']);
    const clearedCheckpoint = mockDb.getDocData(
      'notificationSchedulerState',
      'pendingPushIndexSyncs'
    );
    assert.ok(clearedCheckpoint);
    assert.deepEqual(clearedCheckpoint.pendingUids, []);
  } finally {
    await srv3.close();
    if (prevPub === undefined) delete process.env.VAPID_PUBLIC_KEY;
    else process.env.VAPID_PUBLIC_KEY = prevPub;
    if (prevPriv === undefined) delete process.env.VAPID_PRIVATE_KEY;
    else process.env.VAPID_PRIVATE_KEY = prevPriv;
    if (prevSub === undefined) delete process.env.VAPID_SUBJECT;
    else process.env.VAPID_SUBJECT = prevSub;
    resetVapidKeyBundleCache();
  }
});
