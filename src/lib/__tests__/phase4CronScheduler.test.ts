/**
 * Phase 4: Production Automated Notification Scheduler (Free cron-job.org) — Comprehensive Test Suite
 *
 * Covers all 38 required verification cases:
 * - Auth, Security & No-Billing Architecture (Cases 1–9)
 * - Reminder Policies, Academic Calendar & CR Schedule Ownership (Cases 10–24)
 * - Reliability, Bounded Batching, Leases, Retries, Pagination & Health (Cases 25–38)
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  createServerApp,
  parseFirebaseServiceAccountFromEnv,
  resolveFirebaseAdminRuntimeConfig,
  shouldStartLocalBackgroundTicker,
} from '../../../server';
import { sanitizeSchedulerError } from '../../server/scheduleNotificationHandler';
import type { PushDbAdapter, PushSendFn } from '../../server/pushNotificationHandler';
import type {
  FirestoreFieldFilter,
  InvitationVerifiedCaller,
  TeacherInvitationTxContext,
} from '../../server/teacherInvitationHandler';

function clone<T>(val: T): T {
  return JSON.parse(JSON.stringify(val));
}

function pktMs(date: string, hhmm: string): number {
  return Date.parse(`${date}T${hhmm}:00+05:00`);
}

// 2026-11-23 is Monday, 2026-11-24 is Tuesday, 2026-11-25 is Wednesday
const MON = '2026-11-23';
const TUE = '2026-11-24';
const WED = '2026-11-25';

const TEST_CRON_SECRET = 'p4-super-secret-cron-token-9f8e7d6c5b4a3210';

function createAtomicMemoryDb(seed: Record<string, Record<string, Record<string, any>>> = {}) {
  const store = new Map<string, Map<string, Record<string, any>>>();
  let txQueue: Promise<any> = Promise.resolve();
  let autoId = 1;
  let failListCols = new Set<string>();

  const ensureCol = (col: string) => {
    let m = store.get(col);
    if (!m) {
      m = new Map();
      store.set(col, m);
    }
    return m;
  };

  for (const [col, docs] of Object.entries(seed)) {
    const m = ensureCol(col);
    for (const [id, data] of Object.entries(docs)) {
      m.set(id, clone({ ...data, id: data.id || id }));
    }
  }

  const filterList = (
    source: Map<string, Map<string, Record<string, any>>>,
    col: string,
    filters: FirestoreFieldFilter[],
    maxDocs = 1000
  ) => {
    const m = source.get(col);
    if (!m) return [];
    const out: Array<{ id: string; data: Record<string, any> }> = [];
    for (const [id, data] of m.entries()) {
      const ok = filters.every((f) => {
        const actual = data[f.field];
        const op = f.op || 'EQUAL';
        if (op === 'EQUAL') return actual === f.value;
        if (op === 'NOT_EQUAL') return actual !== f.value;
        if (op === 'IN' && Array.isArray(f.value)) return f.value.includes(actual);
        return true;
      });
      if (ok) {
        out.push({ id, data: clone(data) });
        if (out.length >= maxDocs) break;
      }
    }
    return out;
  };

  const db: PushDbAdapter = {
    getDoc: async (col, docId) => {
      const val = ensureCol(col).get(docId);
      return val ? clone(val) : null;
    },
    setDoc: async (col, docId, data) => {
      ensureCol(col).set(docId, clone({ ...data, id: data.id || docId }));
    },
    patchDoc: async (col, docId, data) => {
      const m = ensureCol(col);
      const cur = m.get(docId) || {};
      m.set(docId, clone({ ...cur, ...data, id: docId }));
    },
    listDocs: async (col, _token, maxDocs = 1000) => {
      if (failListCols.has(col)) {
        throw new Error(`Simulated Firestore outage on collection ${col}`);
      }
      const m = ensureCol(col);
      const out: Array<{ id: string; data: Record<string, any> }> = [];
      for (const [id, data] of m.entries()) {
        out.push({ id, data: clone(data) });
        if (out.length >= maxDocs) break;
      }
      return out;
    },
    queryDocs: async (col, filters, _token, maxDocs = 1000) => filterList(store, col, filters, maxDocs),
    addDoc: async (col, data) => {
      const id = `doc_${autoId++}`;
      ensureCol(col).set(id, clone({ ...data, id }));
      return id;
    },
    deleteDoc: async (col, docId) => {
      ensureCol(col).delete(docId);
    },
    findInvitationByCode: async () => null,
    runTransaction: async (_token, fn) => {
      const next = txQueue.then(async () => {
        const staged = new Map<string, Map<string, Record<string, any>>>();

        const getEffective = (col: string, docId: string): Record<string, any> | null => {
          const s = staged.get(col)?.get(docId);
          if (s !== undefined) return clone(s);
          const cur = ensureCol(col).get(docId);
          return cur ? clone(cur) : null;
        };

        const tx: TeacherInvitationTxContext = {
          getDoc: async (col, docId) => getEffective(col, docId),
          setDoc: async (col, docId, data) => {
            let m = staged.get(col);
            if (!m) {
              m = new Map();
              staged.set(col, m);
            }
            m.set(docId, clone({ ...data, id: data.id || docId }));
          },
          patchDoc: async (col, docId, data) => {
            const cur = getEffective(col, docId) || {};
            await tx.setDoc(col, docId, { ...cur, ...data, id: docId });
          },
          queryDocs: async (col, filters, maxDocs = 1000) => filterList(store, col, filters, maxDocs),
          listDocs: async (col, maxDocs = 1000) => {
            const m = ensureCol(col);
            const out: Array<{ id: string; data: Record<string, any> }> = [];
            for (const [id, data] of m.entries()) {
              out.push({ id, data: clone(data) });
              if (out.length >= maxDocs) break;
            }
            return out;
          },
          addDoc: async (col, data) => {
            const id = `tx_doc_${autoId++}`;
            await tx.setDoc(col, id, data);
            return id;
          },
          findInvitationByCode: async () => null,
        };

        const result = await fn(tx);

        for (const [col, docs] of staged.entries()) {
          const target = ensureCol(col);
          for (const [id, data] of docs.entries()) target.set(id, clone(data));
        }

        return result;
      });

      txQueue = next.catch(() => undefined);
      return next;
    },
  };

  return {
    db,
    store,
    setFailListCols: (cols: string[]) => {
      failListCols = new Set(cols);
    },
  };
}

function makeSub(
  id: string,
  uid: string,
  opts: {
    endpoint?: string;
    role?: string;
    assignedClass?: string;
    sectionId?: string;
    scheduleReminders?: boolean;
  } = {}
) {
  const endpoint = opts.endpoint || `https://fcm.googleapis.com/fcm/send/secret_ep_${id}`;
  return {
    id,
    uid,
    role: opts.role || 'student',
    assignedClass: opts.assignedClass || 'BSCS - Section A',
    sectionId: opts.sectionId || 'sec_a',
    subscription: {
      endpoint,
      expirationTime: null,
      keys: {
        p256dh: `secret_p256dh_${id}`,
        auth: `secret_auth_${id}`,
      },
    },
    isActive: true,
    permission: 'granted',
    preferences: {
      announcements: true,
      cancellations: true,
      assignments: true,
      marks: true,
      scheduleReminders: opts.scheduleReminders ?? true,
      attendance: true,
    },
  };
}

function buildBaselineSeed() {
  return {
    academicCalendarSettings: {
      default: {
        id: 'default',
        activeAcademicSession: 'Fall 2026',
        semesterStartDate: '2026-09-01',
        semesterEndDate: '2026-12-31',
        timezone: 'Asia/Karachi',
      },
    },
    sections: {
      sec_a: {
        id: 'sec_a',
        classId: 'cls_bscs',
        className: 'BSCS',
        sectionName: 'Section A',
        name: 'BSCS - Section A',
      },
      sec_b: {
        id: 'sec_b',
        classId: 'cls_bscs',
        className: 'BSCS',
        sectionName: 'Section B',
        name: 'BSCS - Section B',
      },
    },
    schedules: {
      schedule_bscs_section_a: {
        id: 'schedule_bscs_section_a',
        classId: 'BSCS - Section A',
        status: 'published',
        semester: 'Fall 2026',
        startDate: '2026-09-01',
        endDate: '2026-12-31',
        activeDays: ['Monday', 'Wednesday'],
        items: [
          {
            id: 'a_mon_1',
            day: 'Monday',
            startTime: '09:00',
            endTime: '10:30',
            subjectId: 'sub_os',
            subjectName: 'Operating Systems',
            subjectCode: 'CS-301',
            room: 'Room 101',
            teacherUid: 'teacher-1',
            teacherName: 'Dr. Tariq',
            teacherEmail: 'tariq@awkum.edu.pk',
          },
          {
            id: 'a_mon_2',
            day: 'Monday',
            startTime: '10:30',
            endTime: '12:00',
            subjectId: 'sub_db',
            subjectName: 'Database Systems',
            subjectCode: 'CS-302',
            room: 'Room 102',
            teacherUid: 'teacher-1',
            teacherName: 'Dr. Tariq',
            teacherEmail: 'tariq@awkum.edu.pk',
          },
          {
            id: 'a_mon_3',
            day: 'Monday',
            startTime: '12:00',
            endTime: '13:30',
            subjectId: 'sub_ai',
            subjectName: 'Artificial Intelligence',
            subjectCode: 'CS-303',
            room: 'Room 103',
            teacherUid: 'teacher-1',
            teacherName: 'Dr. Tariq',
            teacherEmail: 'tariq@awkum.edu.pk',
          },
        ],
      },
    },
    users: {
      'student-1': {
        uid: 'student-1',
        name: 'Ali Khan',
        email: 'ali@awkum.edu.pk',
        role: 'student',
        roles: ['student'],
        assignedClass: 'BSCS - Section A',
        sectionId: 'sec_a',
        status: 'active',
      },
      'cr-1': {
        uid: 'cr-1',
        name: 'Bilal CR',
        email: 'bilal@awkum.edu.pk',
        role: 'student',
        roles: ['student', 'cr'],
        isCR: true,
        crStatus: 'active',
        assignedClass: 'BSCS - Section A',
        sectionId: 'sec_a',
        status: 'active',
      },
      'gr-1': {
        uid: 'gr-1',
        name: 'Sana GR',
        email: 'sana@awkum.edu.pk',
        role: 'student',
        roles: ['student', 'gr'],
        isGR: true,
        grStatus: 'active',
        assignedClass: 'BSCS - Section A',
        sectionId: 'sec_a',
        status: 'active',
      },
      'teacher-1': {
        uid: 'teacher-1',
        name: 'Dr. Tariq',
        email: 'tariq@awkum.edu.pk',
        role: 'teacher',
        roles: ['teacher'],
        teacherStatus: 'active',
        status: 'active',
      },
      'admin-1': {
        uid: 'admin-1',
        name: 'Master Admin',
        email: 'awku.mardan101@gmail.com',
        role: 'admin',
        roles: ['admin'],
        isMasterAdmin: true,
        status: 'active',
      },
    },
    studentEnrollments: {
      enr_1: { id: 'enr_1', uid: 'student-1', sectionId: 'sec_a', assignedClass: 'BSCS - Section A', status: 'active' },
      enr_2: { id: 'enr_2', uid: 'cr-1', sectionId: 'sec_a', assignedClass: 'BSCS - Section A', status: 'active' },
      enr_3: { id: 'enr_3', uid: 'gr-1', sectionId: 'sec_a', assignedClass: 'BSCS - Section A', status: 'active' },
    },
    crAssignments: {
      cra_1: { id: 'cra_1', uid: 'cr-1', sectionId: 'sec_a', assignedClass: 'BSCS - Section A', status: 'active' },
    },
    grAssignments: {
      gra_1: { id: 'gra_1', uid: 'gr-1', sectionId: 'sec_a', assignedClass: 'BSCS - Section A', status: 'active' },
    },
    subjectTeacherAssignments: {
      sta_1: {
        id: 'sta_1',
        teacherUid: 'teacher-1',
        teacherEmail: 'tariq@awkum.edu.pk',
        subjectId: 'sub_os',
        subjectName: 'Operating Systems',
        sectionId: 'sec_a',
        assignedClass: 'BSCS - Section A',
        status: 'active',
      },
      sta_2: {
        id: 'sta_2',
        teacherUid: 'teacher-1',
        teacherEmail: 'tariq@awkum.edu.pk',
        subjectId: 'sub_db',
        subjectName: 'Database Systems',
        sectionId: 'sec_a',
        assignedClass: 'BSCS - Section A',
        status: 'active',
      },
      sta_3: {
        id: 'sta_3',
        teacherUid: 'teacher-1',
        teacherEmail: 'tariq@awkum.edu.pk',
        subjectId: 'sub_ai',
        subjectName: 'Artificial Intelligence',
        sectionId: 'sec_a',
        assignedClass: 'BSCS - Section A',
        status: 'active',
      },
    },
    pushSubscriptions: {
      sub_student_1: makeSub('sub_student_1', 'student-1', { role: 'student' }),
      sub_cr_1: makeSub('sub_cr_1', 'cr-1', { role: 'cr' }),
      sub_gr_1: makeSub('sub_gr_1', 'gr-1', { role: 'gr' }),
      sub_teacher_1: makeSub('sub_teacher_1', 'teacher-1', { role: 'teacher' }),
    },
  };
}

async function startTestServer(opts: {
  seed?: Record<string, Record<string, Record<string, any>>>;
  dbHarness?: ReturnType<typeof createAtomicMemoryDb>;
  nowMs?: () => number;
  cronSecret?: string;
  schedulerAuthMode?: string;
  isProduction?: boolean;
  requireHttps?: boolean;
  hasAdminDb?: boolean;
  maxProcessingMs?: number;
  maxJobsPerTick?: number;
  maxDevicesPerTick?: number;
  pushConcurrency?: number;
  leaseDurationMs?: number;
  maxRetryAttempts?: number;
  retryBaseDelayMs?: number;
  rateLimitMaxPerMinute?: number;
  rateLimitWindowMs?: number;
  caller?: () => InvitationVerifiedCaller | null;
  pushSendOverride?: PushSendFn;
  onLog?: (entry: Record<string, any>) => void;
}) {
  const harness = opts.dbHarness || createAtomicMemoryDb(opts.seed || buildBaselineSeed());
  const sentPushes: Array<{ endpoint: string; payload: any }> = [];
  const logs: Array<Record<string, any>> = [];

  const pushFn: PushSendFn =
    opts.pushSendOverride ||
    (async (sub, payloadStr) => {
      sentPushes.push({ endpoint: sub.endpoint, payload: JSON.parse(payloadStr) });
    });

  const app = await createServerApp({
    skipVite: true,
    skipBackgroundScheduler: true,
    notificationDbOverride: harness.db,
    notificationHasAdminDbOverride: opts.hasAdminDb ?? true,
    notificationNowOverride: opts.nowMs || (() => pktMs(MON, '07:30')),
    notificationCronSecret: opts.cronSecret !== undefined ? opts.cronSecret : TEST_CRON_SECRET,
    notificationSchedulerAuthMode: opts.schedulerAuthMode ?? 'secret',
    notificationIsProduction: opts.isProduction ?? false,
    notificationRequireHttps: opts.requireHttps ?? false,
    notificationMaxProcessingMs: opts.maxProcessingMs,
    notificationMaxJobsPerTick: opts.maxJobsPerTick,
    notificationMaxDevicesPerTick: opts.maxDevicesPerTick,
    notificationPushConcurrency: opts.pushConcurrency,
    notificationLeaseDurationMs: opts.leaseDurationMs,
    notificationMaxRetryAttempts: opts.maxRetryAttempts,
    notificationRetryBaseDelayMs: opts.retryBaseDelayMs,
    notificationRateLimitMaxPerMinute: opts.rateLimitMaxPerMinute,
    notificationRateLimitWindowMs: opts.rateLimitWindowMs,
    notificationOnLog: (entry) => {
      logs.push(entry);
      opts.onLog?.(entry);
    },
    verifyCallerOverride: async () => (opts.caller ? opts.caller() : null),
    pushSendOverride: pushFn,
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  return {
    baseUrl,
    harness,
    sentPushes,
    logs,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

// ============================================================================
// PART A: AUTHENTICATION, SECURITY & NO-BILLING ARCHITECTURE (CASES 1–9)
// ============================================================================

test('Phase 4 Case 1: Missing X-Cron-Secret header is rejected with 401 UNAUTHORIZED', async () => {
  const srv = await startTestServer({});
  try {
    const res = await fetch(`${srv.baseUrl}/api/notifications/scheduler/tick`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 401);
    const body = await res.json();
    assert.equal(body.code, 'UNAUTHORIZED');
    assert.equal(srv.sentPushes.length, 0);
  } finally {
    await srv.close();
  }
});

test('Phase 4 Case 2: Wrong X-Cron-Secret header is rejected with 401 UNAUTHORIZED', async () => {
  const srv = await startTestServer({});
  try {
    const res = await fetch(`${srv.baseUrl}/api/notifications/scheduler/tick`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Cron-Secret': 'wrong-secret-value',
      },
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 401);
    const body = await res.json();
    assert.equal(body.code, 'UNAUTHORIZED');
    assert.equal(srv.sentPushes.length, 0);
  } finally {
    await srv.close();
  }
});

test('Phase 4 Case 3: Secret passed in URL query string is strictly rejected with 401 QUERY_SECRET_FORBIDDEN', async () => {
  const srv = await startTestServer({});
  try {
    for (const q of [`?secret=${TEST_CRON_SECRET}`, `?cron_secret=${TEST_CRON_SECRET}`, `?token=${TEST_CRON_SECRET}`]) {
      const res = await fetch(`${srv.baseUrl}/api/notifications/scheduler/tick${q}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Cron-Secret': TEST_CRON_SECRET,
        },
        body: JSON.stringify({}),
      });
      assert.equal(res.status, 401);
      const body = await res.json();
      assert.equal(body.code, 'QUERY_SECRET_FORBIDDEN');
    }
    assert.equal(srv.sentPushes.length, 0);
  } finally {
    await srv.close();
  }
});

test('Phase 4 Case 4: Firebase ID token alone (student or Master Admin) or Authorization Bearer secret is rejected with 401', async () => {
  let activeCaller: InvitationVerifiedCaller | null = {
    uid: 'admin-1',
    email: 'awku.mardan101@gmail.com',
    idToken: 'firebase-admin-jwt',
  };
  const srv = await startTestServer({ caller: () => activeCaller });
  try {
    // Master Admin Firebase ID token alone
    const resAdmin = await fetch(`${srv.baseUrl}/api/notifications/scheduler/tick`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer firebase-admin-jwt',
      },
      body: JSON.stringify({}),
    });
    assert.equal(resAdmin.status, 401);

    // Student Firebase ID token alone
    activeCaller = { uid: 'student-1', email: 'ali@awkum.edu.pk', idToken: 'firebase-student-jwt' };
    const resStudent = await fetch(`${srv.baseUrl}/api/notifications/scheduler/tick`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer firebase-student-jwt',
      },
      body: JSON.stringify({}),
    });
    assert.equal(resStudent.status, 401);

    // Authorization: Bearer <cron-secret> instead of X-Cron-Secret header
    const resBearerSecret = await fetch(`${srv.baseUrl}/api/notifications/scheduler/tick`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${TEST_CRON_SECRET}`,
      },
      body: JSON.stringify({}),
    });
    assert.equal(resBearerSecret.status, 401);
    assert.equal(srv.sentPushes.length, 0);
  } finally {
    await srv.close();
  }
});

test('Phase 4 Case 5: Missing, empty, or placeholder NOTIFICATION_CRON_SECRET fails closed with 503', async () => {
  for (const badSecret of ['', 'replace_with_32_byte_random_hex_secret', 'YOUR_RANDOM_SECRET']) {
    const srv = await startTestServer({ cronSecret: badSecret, isProduction: true, requireHttps: false });
    try {
      const res = await fetch(`${srv.baseUrl}/api/notifications/scheduler/tick`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Cron-Secret': badSecret || 'anything',
        },
        body: JSON.stringify({}),
      });
      assert.equal(res.status, 503);
      const body = await res.json();
      assert.equal(body.code, 'SCHEDULER_SECRET_NOT_CONFIGURED');
    } finally {
      await srv.close();
    }
  }

  // Unsupported SCHEDULER_AUTH_MODE also fails closed
  const srvBadMode = await startTestServer({ schedulerAuthMode: 'oidc' });
  try {
    const res = await fetch(`${srvBadMode.baseUrl}/api/notifications/scheduler/tick`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Cron-Secret': TEST_CRON_SECRET },
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 503);
    const body = await res.json();
    assert.equal(body.code, 'SCHEDULER_AUTH_MISCONFIGURED');
  } finally {
    await srvBadMode.close();
  }
});

test('Phase 4 Case 6: HTTPS enforcement rejects plain HTTP with 403 HTTPS_REQUIRED and accepts X-Forwarded-Proto: https', async () => {
  const srv = await startTestServer({ isProduction: true, requireHttps: true });
  try {
    const resHttp = await fetch(`${srv.baseUrl}/api/notifications/scheduler/tick`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Cron-Secret': TEST_CRON_SECRET,
      },
      body: JSON.stringify({}),
    });
    assert.equal(resHttp.status, 403);
    const bodyHttp = await resHttp.json();
    assert.equal(bodyHttp.code, 'HTTPS_REQUIRED');

    const resHttps = await fetch(`${srv.baseUrl}/api/notifications/scheduler/tick`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-Proto': 'https',
        'X-Cron-Secret': TEST_CRON_SECRET,
      },
      body: JSON.stringify({}),
    });
    assert.equal(resHttps.status, 200);
    const bodyHttps = await resHttps.json();
    assert.equal(bodyHttps.success, true);
  } finally {
    await srv.close();
  }
});

test('Phase 4 Case 7: Valid X-Cron-Secret succeeds with 200 and executes scheduler', async () => {
  const srv = await startTestServer({ nowMs: () => pktMs(MON, '07:30') });
  try {
    const res = await fetch(`${srv.baseUrl}/api/notifications/scheduler/tick`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Cron-Secret': TEST_CRON_SECRET,
      },
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.success, true);
    assert.equal(body.morningAlertsTriggered, 1);
    assert.equal(body.teacherMorningAlertsTriggered, 1);
    assert.ok(srv.sentPushes.length === 4);
  } finally {
    await srv.close();
  }
});

test('Phase 4 Case 8: Route-specific rate limiter blocks brute-force floods with 429 RATE_LIMITED', async () => {
  const srv = await startTestServer({ rateLimitMaxPerMinute: 3, rateLimitWindowMs: 60_000 });
  try {
    for (let i = 0; i < 3; i += 1) {
      const r = await fetch(`${srv.baseUrl}/api/notifications/scheduler/tick`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Cron-Secret': 'wrong-guess' },
        body: JSON.stringify({}),
      });
      assert.equal(r.status, 401);
    }
    const rBlocked = await fetch(`${srv.baseUrl}/api/notifications/scheduler/tick`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Cron-Secret': TEST_CRON_SECRET },
      body: JSON.stringify({}),
    });
    assert.equal(rBlocked.status, 429);
    const body = await rBlocked.json();
    assert.equal(body.code, 'RATE_LIMITED');
  } finally {
    await srv.close();
  }
});

test('Phase 4 Case 9: Zero secrets, VAPID keys, push endpoints, or p256dh/auth keys leak in responses, health, or logs', async () => {
  const srv = await startTestServer({ nowMs: () => pktMs(MON, '07:30') });
  try {
    const tickRes = await fetch(`${srv.baseUrl}/api/notifications/scheduler/tick`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Cron-Secret': TEST_CRON_SECRET },
      body: JSON.stringify({}),
    });
    const tickText = await tickRes.text();

    const healthRes = await fetch(`${srv.baseUrl}/api/health`);
    const healthText = await healthRes.text();

    const logsText = JSON.stringify(srv.logs);
    const combined = `${tickText}\n${healthText}\n${logsText}`;

    assert.ok(!combined.includes(TEST_CRON_SECRET), 'Must never leak NOTIFICATION_CRON_SECRET');
    assert.ok(!combined.includes('secret_ep_'), 'Must never leak push subscription endpoints');
    assert.ok(!combined.includes('secret_p256dh_'), 'Must never leak p256dh key');
    assert.ok(!combined.includes('secret_auth_'), 'Must never leak auth key');
    assert.ok(!combined.includes('VAPID_PRIVATE_KEY'), 'Must never leak VAPID_PRIVATE_KEY');
    assert.ok(srv.logs.some((l) => l.event === 'scheduler_tick_start'));
    assert.ok(srv.logs.some((l) => l.event === 'scheduler_tick_complete'));
  } finally {
    await srv.close();
  }
});

// ============================================================================
// PART B: REMINDER POLICIES, ACADEMIC CALENDAR & CR SCHEDULES (CASES 10–24)
// ============================================================================

test('Phase 4 Case 10: 7:30 AM Asia/Karachi morning notification fires for students, CR, GR, and teacher on scheduled day', async () => {
  const srv = await startTestServer({ nowMs: () => pktMs(MON, '07:30') });
  try {
    const res = await fetch(`${srv.baseUrl}/api/notifications/scheduler/tick`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Cron-Secret': TEST_CRON_SECRET },
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.morningAlertsTriggered, 1);
    assert.equal(body.teacherMorningAlertsTriggered, 1);

    const endpoints = srv.sentPushes.map((p) => p.endpoint).sort();
    assert.deepEqual(endpoints, [
      'https://fcm.googleapis.com/fcm/send/secret_ep_sub_cr_1',
      'https://fcm.googleapis.com/fcm/send/secret_ep_sub_gr_1',
      'https://fcm.googleapis.com/fcm/send/secret_ep_sub_student_1',
      'https://fcm.googleapis.com/fcm/send/secret_ep_sub_teacher_1',
    ]);
  } finally {
    await srv.close();
  }
});

test('Phase 4 Case 11: Free day in CR timetable produces zero morning and zero T-30m notifications', async () => {
  let now = pktMs(TUE, '07:30'); // Tuesday has no classes in BSCS - Section A
  const srv = await startTestServer({ nowMs: () => now });
  try {
    const resMorning = await fetch(`${srv.baseUrl}/api/notifications/scheduler/tick`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Cron-Secret': TEST_CRON_SECRET },
      body: JSON.stringify({}),
    });
    const b1 = await resMorning.json();
    assert.equal(b1.morningAlertsTriggered, 0);
    assert.equal(b1.teacherMorningAlertsTriggered, 0);

    now = pktMs(TUE, '08:30');
    const resPre30 = await fetch(`${srv.baseUrl}/api/notifications/scheduler/tick`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Cron-Secret': TEST_CRON_SECRET },
      body: JSON.stringify({}),
    });
    const b2 = await resPre30.json();
    assert.equal(b2.pre30AlertsTriggered, 0);
    assert.equal(b2.teacherPre30AlertsTriggered, 0);
    assert.equal(srv.sentPushes.length, 0);
  } finally {
    await srv.close();
  }
});

test('Phase 4 Case 12: Institutional holiday in Academic Calendar suppresses all class notifications', async () => {
  const seed = buildBaselineSeed() as any;
  seed.academicCalendar = {
    hol_mon: {
      id: 'hol_mon',
      title: 'Iqbal Day Holiday',
      type: 'holiday',
      startDate: MON,
      endDate: MON,
      scope: 'institution',
      status: 'active',
    },
  };
  let now = pktMs(MON, '07:30');
  const srv = await startTestServer({ seed, nowMs: () => now });
  try {
    const r1 = await fetch(`${srv.baseUrl}/api/notifications/scheduler/tick`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Cron-Secret': TEST_CRON_SECRET },
      body: JSON.stringify({}),
    });
    const b1 = await r1.json();
    assert.equal(b1.morningAlertsTriggered, 0);
    assert.equal(b1.teacherMorningAlertsTriggered, 0);
    assert.equal(b1.details[0]?.suppressedByCalendar, true);

    now = pktMs(MON, '08:30');
    const r2 = await fetch(`${srv.baseUrl}/api/notifications/scheduler/tick`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Cron-Secret': TEST_CRON_SECRET },
      body: JSON.stringify({}),
    });
    const b2 = await r2.json();
    assert.equal(b2.pre30AlertsTriggered, 0);
    assert.equal(b2.teacherPre30AlertsTriggered, 0);
    assert.equal(srv.sentPushes.length, 0);
  } finally {
    await srv.close();
  }
});

test('Phase 4 Case 13: Section-specific closure suppresses only targeted section while other section still receives alerts', async () => {
  const seed = buildBaselineSeed() as any;
  seed.schedules.schedule_bscs_section_b = {
    id: 'schedule_bscs_section_b',
    classId: 'BSCS - Section B',
    status: 'published',
    semester: 'Fall 2026',
    startDate: '2026-09-01',
    endDate: '2026-12-31',
    activeDays: ['Monday'],
    items: [
      {
        id: 'b_mon_1',
        day: 'Monday',
        startTime: '09:00',
        endTime: '10:30',
        subjectId: 'sub_net',
        subjectName: 'Computer Networks',
        subjectCode: 'CS-310',
        room: 'Room 201',
      },
    ],
  };
  seed.users['student-b'] = {
    uid: 'student-b',
    name: 'Zain SecB',
    email: 'zain@awkum.edu.pk',
    role: 'student',
    roles: ['student'],
    assignedClass: 'BSCS - Section B',
    sectionId: 'sec_b',
    status: 'active',
  };
  seed.studentEnrollments.enr_b = {
    id: 'enr_b',
    uid: 'student-b',
    sectionId: 'sec_b',
    assignedClass: 'BSCS - Section B',
    status: 'active',
  };
  seed.pushSubscriptions.sub_student_b = makeSub('sub_student_b', 'student-b', {
    assignedClass: 'BSCS - Section B',
    sectionId: 'sec_b',
  });
  seed.academicCalendar = {
    closure_sec_a: {
      id: 'closure_sec_a',
      title: 'Section A Lab Maintenance',
      type: 'closure',
      startDate: MON,
      endDate: MON,
      scope: 'section',
      sectionId: 'sec_a',
      assignedClass: 'BSCS - Section A',
      status: 'active',
    },
  };

  const srv = await startTestServer({ seed, nowMs: () => pktMs(MON, '07:30') });
  try {
    const res = await fetch(`${srv.baseUrl}/api/notifications/scheduler/tick`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Cron-Secret': TEST_CRON_SECRET },
      body: JSON.stringify({}),
    });
    const body = await res.json();
    assert.equal(body.morningAlertsTriggered, 1);
    assert.equal(srv.sentPushes.length, 1);
    assert.equal(srv.sentPushes[0].endpoint, 'https://fcm.googleapis.com/fcm/send/secret_ep_sub_student_b');
  } finally {
    await srv.close();
  }
});

test('Phase 4 Case 14: Dates outside Academic Calendar semester boundaries produce zero alerts', async () => {
  // Semester is 2026-09-01 to 2026-12-31; test 2027-01-04 (Monday after semester end)
  const srv = await startTestServer({ nowMs: () => pktMs('2027-01-04', '07:30') });
  try {
    const res = await fetch(`${srv.baseUrl}/api/notifications/scheduler/tick`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Cron-Secret': TEST_CRON_SECRET },
      body: JSON.stringify({}),
    });
    const body = await res.json();
    assert.equal(body.morningAlertsTriggered, 0);
    assert.equal(body.teacherMorningAlertsTriggered, 0);
    assert.equal(srv.sentPushes.length, 0);
  } finally {
    await srv.close();
  }
});

test('Phase 4 Case 15: First valid class at 09:00 AM triggers T-30m reminder at 08:30 AM PKT', async () => {
  let now = pktMs(MON, '07:30');
  const srv = await startTestServer({ nowMs: () => now });
  try {
    // 07:30 morning alert runs first
    await fetch(`${srv.baseUrl}/api/notifications/scheduler/tick`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Cron-Secret': TEST_CRON_SECRET },
      body: JSON.stringify({}),
    });
    srv.sentPushes.length = 0;

    // 08:30 triggers T-30m for 09:00 first valid class
    now = pktMs(MON, '08:30');
    const res = await fetch(`${srv.baseUrl}/api/notifications/scheduler/tick`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Cron-Secret': TEST_CRON_SECRET },
      body: JSON.stringify({}),
    });
    const body = await res.json();
    assert.equal(body.pre30AlertsTriggered, 1);
    assert.equal(body.teacherPre30AlertsTriggered, 1);
    assert.equal(srv.sentPushes.length, 4);
    assert.ok(srv.sentPushes.every((p) => JSON.stringify(p.payload).includes('Operating Systems')));
  } finally {
    await srv.close();
  }
});

test('Phase 4 Case 16: Second and third classes (10:30 AM, 12:00 PM) do NOT trigger T-30m reminders for students or teachers', async () => {
  let now = pktMs(MON, '07:30');
  const srv = await startTestServer({ nowMs: () => now });
  try {
    // Morning already sent at 07:30
    await fetch(`${srv.baseUrl}/api/notifications/scheduler/tick`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Cron-Secret': TEST_CRON_SECRET },
      body: JSON.stringify({}),
    });
    srv.sentPushes.length = 0;

    now = pktMs(MON, '10:00'); // T-30m for 2nd class (10:30)
    const r2 = await fetch(`${srv.baseUrl}/api/notifications/scheduler/tick`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Cron-Secret': TEST_CRON_SECRET },
      body: JSON.stringify({}),
    });
    const b2 = await r2.json();
    assert.equal(b2.pre30AlertsTriggered, 0);
    assert.equal(b2.teacherPre30AlertsTriggered, 0);

    now = pktMs(MON, '11:30'); // T-30m for 3rd class (12:00)
    const r3 = await fetch(`${srv.baseUrl}/api/notifications/scheduler/tick`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Cron-Secret': TEST_CRON_SECRET },
      body: JSON.stringify({}),
    });
    const b3 = await r3.json();
    assert.equal(b3.pre30AlertsTriggered, 0);
    assert.equal(b3.teacherPre30AlertsTriggered, 0);
    assert.equal(srv.sentPushes.length, 0);
  } finally {
    await srv.close();
  }
});

test('Phase 4 Case 17: If first class (09:00) is cancelled, next valid class (10:30) becomes first valid class and triggers T-30m at 10:00', async () => {
  const seed = buildBaselineSeed() as any;
  seed.classScheduleExceptions = {
    exc_1: {
      id: 'exc_1',
      entryId: 'a_mon_1',
      occurrenceDate: MON,
      assignedClass: 'BSCS - Section A',
      status: 'cancelled',
      reason: 'Teacher on leave',
    },
  };
  let now = pktMs(MON, '08:30');
  const srv = await startTestServer({ seed, nowMs: () => now });
  try {
    const r1 = await fetch(`${srv.baseUrl}/api/notifications/scheduler/tick`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Cron-Secret': TEST_CRON_SECRET },
      body: JSON.stringify({}),
    });
    const b1 = await r1.json();
    assert.equal(b1.pre30AlertsTriggered, 0);
    assert.equal(b1.teacherPre30AlertsTriggered, 0);

    now = pktMs(MON, '10:00');
    const r2 = await fetch(`${srv.baseUrl}/api/notifications/scheduler/tick`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Cron-Secret': TEST_CRON_SECRET },
      body: JSON.stringify({}),
    });
    const b2 = await r2.json();
    assert.equal(b2.pre30AlertsTriggered, 1);
    assert.equal(b2.teacherPre30AlertsTriggered, 1);
    assert.ok(srv.sentPushes.every((p) => JSON.stringify(p.payload).includes('Database Systems')));
  } finally {
    await srv.close();
  }
});

test('Phase 4 Case 18: If all classes on a day are cancelled, zero morning and zero T-30m notifications fire', async () => {
  const seed = buildBaselineSeed() as any;
  seed.classScheduleExceptions = {
    exc_1: { id: 'exc_1', entryId: 'a_mon_1', occurrenceDate: MON, assignedClass: 'BSCS - Section A', status: 'cancelled' },
    exc_2: { id: 'exc_2', entryId: 'a_mon_2', occurrenceDate: MON, assignedClass: 'BSCS - Section A', status: 'cancelled' },
    exc_3: { id: 'exc_3', entryId: 'a_mon_3', occurrenceDate: MON, assignedClass: 'BSCS - Section A', status: 'cancelled' },
  };
  let now = pktMs(MON, '07:30');
  const srv = await startTestServer({ seed, nowMs: () => now });
  try {
    const r1 = await fetch(`${srv.baseUrl}/api/notifications/scheduler/tick`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Cron-Secret': TEST_CRON_SECRET },
      body: JSON.stringify({}),
    });
    const b1 = await r1.json();
    assert.equal(b1.morningAlertsTriggered, 0);
    assert.equal(b1.teacherMorningAlertsTriggered, 0);

    now = pktMs(MON, '08:30');
    const r2 = await fetch(`${srv.baseUrl}/api/notifications/scheduler/tick`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Cron-Secret': TEST_CRON_SECRET },
      body: JSON.stringify({}),
    });
    const b2 = await r2.json();
    assert.equal(b2.pre30AlertsTriggered, 0);
    assert.equal(b2.teacherPre30AlertsTriggered, 0);
    assert.equal(srv.sentPushes.length, 0);
  } finally {
    await srv.close();
  }
});

test('Phase 4 Case 19: First valid class at 08:00 AM fires ONE combined alert at 07:30 AM PKT and suppresses duplicate separate alerts', async () => {
  const seed = buildBaselineSeed() as any;
  seed.schedules.schedule_bscs_section_a.items[0].startTime = '08:00';
  seed.schedules.schedule_bscs_section_a.items[0].endTime = '09:30';

  const srv = await startTestServer({ seed, nowMs: () => pktMs(MON, '07:30') });
  try {
    const res = await fetch(`${srv.baseUrl}/api/notifications/scheduler/tick`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Cron-Secret': TEST_CRON_SECRET },
      body: JSON.stringify({}),
    });
    const body = await res.json();
    assert.equal(body.combinedAlertsTriggered, 1);
    assert.equal(body.morningAlertsTriggered, 0);
    assert.equal(body.pre30AlertsTriggered, 0);
    assert.equal(body.teacherCombinedAlertsTriggered, 1);
    assert.equal(body.teacherMorningAlertsTriggered, 0);
    assert.equal(body.teacherPre30AlertsTriggered, 0);
    assert.equal(srv.sentPushes.length, 4); // 1 combined push per recipient (student, cr, gr, teacher)
  } finally {
    await srv.close();
  }
});

test('Phase 4 Case 20: Dual-role CR+Student account receives exactly ONE notification per event (UID deduplication)', async () => {
  const srv = await startTestServer({ nowMs: () => pktMs(MON, '07:30') });
  try {
    const res = await fetch(`${srv.baseUrl}/api/notifications/scheduler/tick`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Cron-Secret': TEST_CRON_SECRET },
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 200);
    const crPushes = srv.sentPushes.filter((p) => p.endpoint.includes('sub_cr_1'));
    assert.equal(crPushes.length, 1);

    const notifs = Array.from(srv.harness.store.get('notifications')?.values() || []).filter(
      (n) => n.recipientUid === 'cr-1'
    );
    assert.equal(notifs.length, 1);
  } finally {
    await srv.close();
  }
});

test('Phase 4 Case 21: Revoked/suspended/transferred student and revoked teacher are excluded even with stale pushSubscriptions metadata', async () => {
  const seed = buildBaselineSeed() as any;
  // Suspended student with stale active pushSubscription
  seed.users['student-suspended'] = {
    uid: 'student-suspended',
    name: 'Suspended User',
    email: 'susp@awkum.edu.pk',
    role: 'student',
    roles: ['student'],
    assignedClass: 'BSCS - Section A',
    sectionId: 'sec_a',
    status: 'suspended',
  };
  seed.studentEnrollments.enr_susp = {
    id: 'enr_susp',
    uid: 'student-suspended',
    sectionId: 'sec_a',
    assignedClass: 'BSCS - Section A',
    status: 'active',
  };
  seed.pushSubscriptions.sub_susp = makeSub('sub_susp', 'student-suspended');

  // Transferred student whose user profile moved to Section B while enrollment/subscription still mentions Section A
  seed.users['student-transferred'] = {
    uid: 'student-transferred',
    name: 'Transferred User',
    email: 'trans@awkum.edu.pk',
    role: 'student',
    roles: ['student'],
    assignedClass: 'BSCS - Section B',
    sectionId: 'sec_b',
    status: 'active',
  };
  seed.studentEnrollments.enr_trans = {
    id: 'enr_trans',
    uid: 'student-transferred',
    sectionId: 'sec_a',
    assignedClass: 'BSCS - Section A',
    status: 'active',
  };
  seed.pushSubscriptions.sub_trans = makeSub('sub_trans', 'student-transferred');

  // Revoked teacher
  seed.users['teacher-1'].teacherStatus = 'revoked';

  const srv = await startTestServer({ seed, nowMs: () => pktMs(MON, '07:30') });
  try {
    const res = await fetch(`${srv.baseUrl}/api/notifications/scheduler/tick`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Cron-Secret': TEST_CRON_SECRET },
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 200);
    const eps = srv.sentPushes.map((p) => p.endpoint);
    assert.ok(!eps.some((e) => e.includes('sub_susp')));
    assert.ok(!eps.some((e) => e.includes('sub_trans')));
    assert.ok(!eps.some((e) => e.includes('sub_teacher_1')));
    assert.equal(eps.length, 3); // student-1, cr-1, gr-1
  } finally {
    await srv.close();
  }
});

test('Phase 4 Case 22: Opted-out user (scheduleReminders: false) is excluded from Web Push delivery', async () => {
  const seed = buildBaselineSeed() as any;
  seed.pushSubscriptions.sub_student_1 = makeSub('sub_student_1', 'student-1', {
    scheduleReminders: false,
  });
  const srv = await startTestServer({ seed, nowMs: () => pktMs(MON, '07:30') });
  try {
    const res = await fetch(`${srv.baseUrl}/api/notifications/scheduler/tick`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Cron-Secret': TEST_CRON_SECRET },
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 200);
    const eps = srv.sentPushes.map((p) => p.endpoint);
    assert.ok(!eps.some((e) => e.includes('sub_student_1')));
    assert.equal(eps.length, 3); // cr-1, gr-1, teacher-1
  } finally {
    await srv.close();
  }
});

test('Phase 4 Case 23: Draft CR schedule does NOT trigger reminders while published independent section schedule DOES', async () => {
  const seed = buildBaselineSeed() as any;
  // Section A is draft; Section B is published on Tuesday (different weekly pattern!)
  seed.schedules.schedule_bscs_section_a.status = 'draft';
  seed.schedules.schedule_bscs_section_b = {
    id: 'schedule_bscs_section_b',
    classId: 'BSCS - Section B',
    status: 'published',
    semester: 'Fall 2026',
    startDate: '2026-09-01',
    endDate: '2026-12-31',
    activeDays: ['Tuesday'],
    items: [
      {
        id: 'b_tue_1',
        day: 'Tuesday',
        startTime: '09:00',
        endTime: '10:30',
        subjectId: 'sub_se',
        subjectName: 'Software Engineering',
        subjectCode: 'SE-201',
        room: 'Room 205',
      },
    ],
  };
  seed.users['student-b'] = {
    uid: 'student-b',
    name: 'Hira SecB',
    email: 'hira@awkum.edu.pk',
    role: 'student',
    roles: ['student'],
    assignedClass: 'BSCS - Section B',
    sectionId: 'sec_b',
    status: 'active',
  };
  seed.studentEnrollments.enr_b = {
    id: 'enr_b',
    uid: 'student-b',
    sectionId: 'sec_b',
    assignedClass: 'BSCS - Section B',
    status: 'active',
  };
  seed.pushSubscriptions.sub_student_b = makeSub('sub_student_b', 'student-b', {
    assignedClass: 'BSCS - Section B',
    sectionId: 'sec_b',
  });

  let now = pktMs(MON, '07:30');
  const srv = await startTestServer({ seed, nowMs: () => now });
  try {
    // Monday: Section A is draft -> zero notifications
    const rMon = await fetch(`${srv.baseUrl}/api/notifications/scheduler/tick`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Cron-Secret': TEST_CRON_SECRET },
      body: JSON.stringify({}),
    });
    const bMon = await rMon.json();
    assert.equal(bMon.morningAlertsTriggered, 0);
    assert.equal(srv.sentPushes.length, 0);

    // Tuesday: Section B is published -> Section B receives morning notification
    now = pktMs(TUE, '07:30');
    const rTue = await fetch(`${srv.baseUrl}/api/notifications/scheduler/tick`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Cron-Secret': TEST_CRON_SECRET },
      body: JSON.stringify({}),
    });
    const bTue = await rTue.json();
    assert.equal(bTue.morningAlertsTriggered, 1);
    assert.equal(srv.sentPushes.length, 1);
    assert.equal(srv.sentPushes[0].endpoint, 'https://fcm.googleapis.com/fcm/send/secret_ep_sub_student_b');
  } finally {
    await srv.close();
  }
});

test('Phase 4 Case 24: Admin Academic Calendar and CR weekly timetable work together without overwriting each other', async () => {
  const seed = buildBaselineSeed() as any;
  // Holiday on Monday only; Wednesday remains active in CR's published schedule
  seed.schedules.schedule_bscs_section_a.items.push({
    id: 'a_wed_1',
    day: 'Wednesday',
    startTime: '09:00',
    endTime: '10:30',
    subjectId: 'sub_os',
    subjectName: 'Operating Systems',
    subjectCode: 'CS-301',
    room: 'Room 101',
    teacherUid: 'teacher-1',
    teacherName: 'Dr. Tariq',
    teacherEmail: 'tariq@awkum.edu.pk',
  });
  seed.academicCalendar = {
    hol_mon: {
      id: 'hol_mon',
      title: 'Public Holiday',
      type: 'holiday',
      startDate: MON,
      endDate: MON,
      scope: 'institution',
      status: 'active',
    },
  };
  let now = pktMs(MON, '07:30');
  const srv = await startTestServer({ seed, nowMs: () => now });
  try {
    const rMon = await fetch(`${srv.baseUrl}/api/notifications/scheduler/tick`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Cron-Secret': TEST_CRON_SECRET },
      body: JSON.stringify({}),
    });
    const bMon = await rMon.json();
    assert.equal(bMon.morningAlertsTriggered, 0);

    now = pktMs(WED, '07:30');
    const rWed = await fetch(`${srv.baseUrl}/api/notifications/scheduler/tick`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Cron-Secret': TEST_CRON_SECRET },
      body: JSON.stringify({}),
    });
    const bWed = await rWed.json();
    assert.equal(bWed.morningAlertsTriggered, 1);
    assert.equal(bWed.teacherMorningAlertsTriggered, 1);
  } finally {
    await srv.close();
  }
});

// ============================================================================
// PART C: RELIABILITY, BATCHING, LEASES, RETRIES, PAGINATION & HEALTH (25–38)
// ============================================================================

test('Phase 4 Case 25: Closed-tab server-only delivery; /student-sync & /teacher-sync never dispatch push; client polling removed', async () => {
  let caller: InvitationVerifiedCaller | null = {
    uid: 'student-1',
    email: 'ali@awkum.edu.pk',
    idToken: 'tok-stu',
  };
  const srv = await startTestServer({ nowMs: () => pktMs(MON, '07:30'), caller: () => caller });
  try {
    // Student sync is read-only: 0 pushes sent
    const resStu = await fetch(`${srv.baseUrl}/api/notifications/student-sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ assignedClass: 'BSCS - Section A' }),
    });
    assert.equal(resStu.status, 200);
    const bStu = await resStu.json();
    assert.equal(bStu.pushDispatchedBySync, false);
    assert.equal(bStu.authoritativeScheduler, 'external_cron_job');
    assert.equal(srv.sentPushes.length, 0);

    // Teacher sync is read-only: 0 pushes sent
    caller = { uid: 'teacher-1', email: 'tariq@awkum.edu.pk', idToken: 'tok-tch' };
    const resTch = await fetch(`${srv.baseUrl}/api/notifications/teacher-sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(resTch.status, 200);
    const bTch = await resTch.json();
    assert.equal(bTch.pushDispatchedBySync, false);
    assert.equal(bTch.authoritativeScheduler, 'external_cron_job');
    assert.equal(srv.sentPushes.length, 0);

    // Verify client source files removed polling timers for schedule alert sync
    const appSrc = fs.readFileSync(path.resolve('src/App.tsx'), 'utf8');
    const teacherLayoutSrc = fs.readFileSync(path.resolve('src/components/teacher/TeacherLayout.tsx'), 'utf8');
    assert.ok(!appSrc.includes('syncStudentScheduleAlerts'), 'App.tsx must not poll syncStudentScheduleAlerts');
    assert.ok(!teacherLayoutSrc.includes('syncTeacherScheduleAlerts'), 'TeacherLayout.tsx must not poll syncTeacherScheduleAlerts');

    // Verify production background ticker is disabled
    assert.equal(shouldStartLocalBackgroundTicker({ NODE_ENV: 'production' }), false);
    assert.equal(shouldStartLocalBackgroundTicker({ K_SERVICE: 'awkum-classhub', NODE_ENV: 'production' }), false);

    // External cron tick succeeds with zero logged-in callers (closed tabs)
    caller = null;
    const resTick = await fetch(`${srv.baseUrl}/api/notifications/scheduler/tick`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Cron-Secret': TEST_CRON_SECRET },
      body: JSON.stringify({}),
    });
    assert.equal(resTick.status, 200);
    assert.equal(srv.sentPushes.length, 4);
  } finally {
    await srv.close();
  }
});

test('Phase 4 Case 26: Repeated ticks across separate server instances (cold restart) never duplicate notifications', async () => {
  const sharedHarness = createAtomicMemoryDb(buildBaselineSeed());
  const srv1 = await startTestServer({ dbHarness: sharedHarness, nowMs: () => pktMs(MON, '07:30') });
  try {
    const r1 = await fetch(`${srv1.baseUrl}/api/notifications/scheduler/tick`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Cron-Secret': TEST_CRON_SECRET },
      body: JSON.stringify({}),
    });
    assert.equal(r1.status, 200);
    assert.equal(srv1.sentPushes.length, 4);
  } finally {
    await srv1.close();
  }

  // Brand-new server instance (zero in-memory state) sharing the same Firestore
  const srv2 = await startTestServer({ dbHarness: sharedHarness, nowMs: () => pktMs(MON, '07:31') });
  try {
    const r2 = await fetch(`${srv2.baseUrl}/api/notifications/scheduler/tick`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Cron-Secret': TEST_CRON_SECRET },
      body: JSON.stringify({}),
    });
    assert.equal(r2.status, 200);
    const b2 = await r2.json();
    assert.equal(b2.morningAlertsTriggered, 0);
    assert.equal(b2.teacherMorningAlertsTriggered, 0);
    assert.equal(srv2.sentPushes.length, 0);
  } finally {
    await srv2.close();
  }
});

test('Phase 4 Case 27: Concurrent scheduler ticks never duplicate notification dispatch (atomic Firestore lease)', async () => {
  const srv = await startTestServer({
    nowMs: () => pktMs(MON, '07:30'),
    pushSendOverride: async (sub, payloadStr) => {
      // Simulate realistic network latency during push dispatch
      await new Promise((r) => setTimeout(r, 20));
      void sub;
      void payloadStr;
    },
  });
  try {
    const [r1, r2, r3] = await Promise.all([
      fetch(`${srv.baseUrl}/api/notifications/scheduler/tick`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Cron-Secret': TEST_CRON_SECRET },
        body: JSON.stringify({}),
      }),
      fetch(`${srv.baseUrl}/api/notifications/scheduler/tick`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Cron-Secret': TEST_CRON_SECRET },
        body: JSON.stringify({}),
      }),
      fetch(`${srv.baseUrl}/api/notifications/scheduler/tick`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Cron-Secret': TEST_CRON_SECRET },
        body: JSON.stringify({}),
      }),
    ]);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    assert.equal(r3.status, 200);
    const bodies = await Promise.all([r1.json(), r2.json(), r3.json()]);
    const totalMorning = bodies.reduce((acc, b) => acc + b.morningAlertsTriggered, 0);
    const totalTeacherMorning = bodies.reduce((acc, b) => acc + b.teacherMorningAlertsTriggered, 0);
    assert.equal(totalMorning, 1);
    assert.equal(totalTeacherMorning, 1);
  } finally {
    await srv.close();
  }
});

test('Phase 4 Case 28: Bounded batching (maxJobsPerTick=1) defers remaining work to next tick with zero drops and zero duplicates', async () => {
  let now = pktMs(MON, '07:30');
  const srv = await startTestServer({
    nowMs: () => now,
    maxJobsPerTick: 1, // Baseline has 2 due jobs: section morning + teacher morning
  });
  try {
    // Tick 1 processes 1 job and persists 2nd job as pending
    const r1 = await fetch(`${srv.baseUrl}/api/notifications/scheduler/tick`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Cron-Secret': TEST_CRON_SECRET },
      body: JSON.stringify({}),
    });
    assert.equal(r1.status, 200);
    const b1 = await r1.json();
    assert.equal(b1.jobsClaimed, 1);
    assert.equal(b1.jobsDeferred, 1);
    assert.equal(b1.hasMoreWork, true);
    assert.equal(b1.pendingCount, 1);
    assert.equal(b1.batchStoppedByBudget, true);

    // Even if tick 2 runs AFTER the 15-minute morning window (e.g. 07:50), pending same-day job resumes!
    now = pktMs(MON, '07:50');
    const r2 = await fetch(`${srv.baseUrl}/api/notifications/scheduler/tick`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Cron-Secret': TEST_CRON_SECRET },
      body: JSON.stringify({}),
    });
    assert.equal(r2.status, 200);
    const b2 = await r2.json();
    assert.equal(b2.jobsClaimed, 1);
    assert.equal(b2.hasMoreWork, false);
    assert.equal(b2.pendingCount, 0);
    assert.equal(srv.sentPushes.length, 4); // All 4 recipients received exactly 1 push total
  } finally {
    await srv.close();
  }
});

test('Phase 4 Case 29: Compact HTTP response remains well under 64 KB even with 65 sections (details capped & truncated)', async () => {
  const seed = buildBaselineSeed() as any;
  for (let i = 1; i <= 65; i += 1) {
    const key = `schedule_dept_sec_${i}`;
    seed.schedules[key] = {
      id: key,
      classId: `Dept - Section ${i}`,
      status: 'published',
      semester: 'Fall 2026',
      startDate: '2026-09-01',
      endDate: '2026-12-31',
      activeDays: ['Tuesday'],
      items: [
        {
          id: `item_${i}`,
          day: 'Tuesday',
          startTime: '09:00',
          endTime: '10:30',
          subjectId: `sub_${i}`,
          subjectName: `Subject ${i}`,
          room: `Room ${i}`,
        },
      ],
    };
  }
  const srv = await startTestServer({ seed, nowMs: () => pktMs(MON, '07:30') });
  try {
    const res = await fetch(`${srv.baseUrl}/api/notifications/scheduler/tick`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Cron-Secret': TEST_CRON_SECRET },
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.ok(Buffer.byteLength(text, 'utf8') < 65_536, 'Response must remain compact (< 64 KB)');
    const body = JSON.parse(text);
    assert.equal(body.details.length, 50);
    assert.equal(body.detailsTruncated, true);
  } finally {
    await srv.close();
  }
});

test('Phase 4 Case 30: Abandoned/crashed processing job with expired lease is safely reclaimed and completed on next tick', async () => {
  const now = pktMs(MON, '07:35');
  const seed = buildBaselineSeed() as any;
  const morningKey = `morning_bscs___section_a_${MON}`;
  seed.notificationSchedulerLog = {
    [morningKey]: {
      id: morningKey,
      jobType: 'morning_summary',
      classId: 'BSCS - Section A',
      dateString: MON,
      status: 'processing',
      leaseOwnerId: 'crashed_worker_xyz',
      leaseAcquiredAtMs: now - 180_000,
      leaseExpiresAtMs: now - 30_000, // expired 30s ago!
      retryCount: 0,
    },
  };
  const srv = await startTestServer({ seed, nowMs: () => now });
  try {
    const res = await fetch(`${srv.baseUrl}/api/notifications/scheduler/tick`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Cron-Secret': TEST_CRON_SECRET },
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.morningAlertsTriggered, 1);
    assert.ok(body.jobsRetried >= 1);
    const logDoc = srv.harness.store.get('notificationSchedulerLog')?.get(morningKey);
    assert.equal(logDoc?.status, 'accepted_by_push_service');
  } finally {
    await srv.close();
  }
});

test('Phase 4 Case 31: Active unexpired processing lease is NOT reclaimed prematurely', async () => {
  const now = pktMs(MON, '07:31');
  const seed = buildBaselineSeed() as any;
  const morningKey = `morning_bscs___section_a_${MON}`;
  seed.notificationSchedulerLog = {
    [morningKey]: {
      id: morningKey,
      jobType: 'morning_summary',
      classId: 'BSCS - Section A',
      dateString: MON,
      status: 'processing',
      leaseOwnerId: 'active_worker_123',
      leaseAcquiredAtMs: now - 10_000,
      leaseExpiresAtMs: now + 80_000, // still active!
      retryCount: 0,
    },
  };
  const srv = await startTestServer({ seed, nowMs: () => now });
  try {
    const res = await fetch(`${srv.baseUrl}/api/notifications/scheduler/tick`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Cron-Secret': TEST_CRON_SECRET },
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.morningAlertsTriggered, 0);
    // Only teacher push should have fired; section students must NOT be sent while lease is active
    assert.equal(srv.sentPushes.length, 1);
    assert.ok(srv.sentPushes[0].endpoint.includes('sub_teacher_1'));
  } finally {
    await srv.close();
  }
});

test('Phase 4 Case 32: Transient push failure enters failed+backoff, skips during backoff, and retries ONLY failed device without duplicating accepted devices', async () => {
  let now = pktMs(MON, '07:30');
  let failStudentOnce = true;
  const deliveredEndpoints: string[] = [];

  const srv = await startTestServer({
    nowMs: () => now,
    retryBaseDelayMs: 60_000,
    maxRetryAttempts: 3,
    pushSendOverride: async (sub) => {
      if (sub.endpoint.includes('sub_student_1') && failStudentOnce) {
        failStudentOnce = false;
        const err: any = new Error('503 Push gateway temporarily unavailable');
        err.statusCode = 503;
        throw err;
      }
      deliveredEndpoints.push(sub.endpoint);
    },
  });

  try {
    // Tick 1 at 07:30: cr-1, gr-1, teacher-1 succeed; student-1 fails transiently
    const r1 = await fetch(`${srv.baseUrl}/api/notifications/scheduler/tick`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Cron-Secret': TEST_CRON_SECRET },
      body: JSON.stringify({}),
    });
    const b1 = await r1.json();
    assert.equal(b1.pushFailed, 1);
    assert.equal(b1.hasMoreWork, true);
    const morningKey = `morning_bscs___section_a_${MON}`;
    const docAfter1 = srv.harness.store.get('notificationSchedulerLog')?.get(morningKey);
    assert.equal(docAfter1?.status, 'failed');
    assert.equal(docAfter1?.retryCount, 1);
    assert.ok(Number(docAfter1?.nextRetryAtMs) === now + 60_000);

    // Tick 2 at 07:30:30 (still inside 60s backoff) -> skipped
    now += 30_000;
    const r2 = await fetch(`${srv.baseUrl}/api/notifications/scheduler/tick`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Cron-Secret': TEST_CRON_SECRET },
      body: JSON.stringify({}),
    });
    const b2 = await r2.json();
    assert.equal(b2.pendingCount, 1);
    assert.equal(deliveredEndpoints.length, 3); // unchanged!

    // Tick 3 at 07:31:35 (after backoff) -> retries ONLY student-1; cr-1 and gr-1 are NOT resent!
    now += 65_000;
    const r3 = await fetch(`${srv.baseUrl}/api/notifications/scheduler/tick`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Cron-Secret': TEST_CRON_SECRET },
      body: JSON.stringify({}),
    });
    const b3 = await r3.json();
    assert.equal(b3.hasMoreWork, false);
    assert.equal(b3.pushFailed, 0);
    assert.equal(deliveredEndpoints.length, 4);
    assert.equal(deliveredEndpoints.filter((e) => e.includes('sub_student_1')).length, 1);
    assert.equal(deliveredEndpoints.filter((e) => e.includes('sub_cr_1')).length, 1);
    assert.equal(deliveredEndpoints.filter((e) => e.includes('sub_gr_1')).length, 1);
    const docAfter3 = srv.harness.store.get('notificationSchedulerLog')?.get(morningKey);
    assert.equal(docAfter3?.status, 'accepted_by_push_service');
  } finally {
    await srv.close();
  }
});

test('Phase 4 Case 33: Exceeding maxRetryAttempts or stale past-date unfinished job transitions cleanly to expired', async () => {
  let now = pktMs(MON, '07:30');
  const seed = buildBaselineSeed() as any;
  seed.notificationSchedulerLog = {
    stale_yesterday_job: {
      id: 'stale_yesterday_job',
      jobType: 'morning_summary',
      classId: 'BSCS - Section A',
      dateString: '2026-11-22', // yesterday
      status: 'pending',
      retryCount: 0,
    },
  };
  const srv = await startTestServer({
    seed,
    nowMs: () => now,
    maxRetryAttempts: 2,
    retryBaseDelayMs: 1000,
    pushSendOverride: async (sub) => {
      if (sub.endpoint.includes('sub_student_1')) {
        const err: any = new Error('Persistent gateway failure');
        err.statusCode = 500;
        throw err;
      }
    },
  });
  try {
    // Attempt 1: yesterday job expires immediately; today's section job moves to failed (retryCount=1)
    const r1 = await fetch(`${srv.baseUrl}/api/notifications/scheduler/tick`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Cron-Secret': TEST_CRON_SECRET },
      body: JSON.stringify({}),
    });
    const b1 = await r1.json();
    assert.ok(b1.jobsExpired >= 1);
    assert.equal(
      srv.harness.store.get('notificationSchedulerLog')?.get('stale_yesterday_job')?.status,
      'expired'
    );

    // Attempt 2 (hits maxRetryAttempts=2) -> transitions to expired
    now += 5000;
    const r2 = await fetch(`${srv.baseUrl}/api/notifications/scheduler/tick`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Cron-Secret': TEST_CRON_SECRET },
      body: JSON.stringify({}),
    });
    const b2 = await r2.json();
    assert.ok(b2.jobsExpired >= 1);
    const morningKey = `morning_bscs___section_a_${MON}`;
    assert.equal(
      srv.harness.store.get('notificationSchedulerLog')?.get(morningKey)?.status,
      'expired'
    );
  } finally {
    await srv.close();
  }
});

test('Phase 4 Case 34: Multi-device user receives push on both devices; single-device failure does not block other devices', async () => {
  const seed = buildBaselineSeed() as any;
  seed.pushSubscriptions.sub_student_1_tablet = makeSub('sub_student_1_tablet', 'student-1', {
    role: 'student',
  });
  const succeeded: string[] = [];
  const srv = await startTestServer({
    seed,
    nowMs: () => pktMs(MON, '07:30'),
    pushSendOverride: async (sub) => {
      if (sub.endpoint.includes('sub_student_1_tablet')) {
        const err: any = new Error('Tablet network timeout');
        err.statusCode = 502;
        throw err;
      }
      succeeded.push(sub.endpoint);
    },
  });
  try {
    const res = await fetch(`${srv.baseUrl}/api/notifications/scheduler/tick`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Cron-Secret': TEST_CRON_SECRET },
      body: JSON.stringify({}),
    });
    const body = await res.json();
    assert.equal(body.pushFailed, 1);
    assert.equal(body.pushAcceptedByService, 4); // student phone + cr + gr + teacher all succeeded!
    assert.ok(succeeded.some((e) => e.includes('sub_student_1')));
    assert.ok(succeeded.some((e) => e.includes('sub_cr_1')));
    assert.ok(succeeded.some((e) => e.includes('sub_gr_1')));
  } finally {
    await srv.close();
  }
});

test('Phase 4 Case 35: HTTP 404/410 expired push subscription is deleted and logged as expired_subscription_removed without failing job', async () => {
  const srv = await startTestServer({
    nowMs: () => pktMs(MON, '07:30'),
    pushSendOverride: async (sub) => {
      if (sub.endpoint.includes('sub_student_1')) {
        const err: any = new Error('Gone');
        err.statusCode = 410;
        throw err;
      }
    },
  });
  try {
    const res = await fetch(`${srv.baseUrl}/api/notifications/scheduler/tick`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Cron-Secret': TEST_CRON_SECRET },
      body: JSON.stringify({}),
    });
    const body = await res.json();
    assert.equal(body.pushRemoved, 1);
    assert.equal(body.pushFailed, 0);
    assert.equal(srv.harness.store.get('pushSubscriptions')?.has('sub_student_1'), false);

    const logs = Array.from(srv.harness.store.get('notificationLogs')?.values() || []);
    assert.ok(
      logs.some((l) => l.recipientUid === 'student-1' && l.status === 'expired_subscription_removed'),
      'Expired subscription removal must be logged as expired_subscription_removed'
    );
  } finally {
    await srv.close();
  }
});

test('Phase 4 Case 36: Temporary Firestore DB failure returns HTTP 503 and hasAdminDb=false fails closed with 503', async () => {
  // A. Temporary Firestore outage on core collection
  const srvDbOutage = await startTestServer({ nowMs: () => pktMs(MON, '07:30') });
  try {
    srvDbOutage.harness.setFailListCols(['schedules']);
    const res = await fetch(`${srvDbOutage.baseUrl}/api/notifications/scheduler/tick`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Cron-Secret': TEST_CRON_SECRET },
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 503);
    const body = await res.json();
    assert.equal(body.code, 'SCHEDULER_TEMPORARY_UNAVAILABLE');
  } finally {
    await srvDbOutage.close();
  }

  // B. hasAdminDb: false fails closed
  const srvNoAdmin = await startTestServer({ hasAdminDb: false });
  try {
    const res = await fetch(`${srvNoAdmin.baseUrl}/api/notifications/scheduler/tick`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Cron-Secret': TEST_CRON_SECRET },
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 503);
    const body = await res.json();
    assert.equal(body.code, 'ADMIN_DB_UNAVAILABLE');
  } finally {
    await srvNoAdmin.close();
  }
});

test('Phase 4 Case 37: Large dataset (> 65 recipients spanning multiple 30-UID IN chunks & device batches) delivers completely without truncation', async () => {
  const seed = buildBaselineSeed() as any;
  for (let i = 1; i <= 65; i += 1) {
    const uid = `bulk-stu-${i}`;
    seed.users[uid] = {
      uid,
      name: `Bulk Student ${i}`,
      email: `bulk${i}@awkum.edu.pk`,
      role: 'student',
      roles: ['student'],
      assignedClass: 'BSCS - Section A',
      sectionId: 'sec_a',
      status: 'active',
    };
    seed.studentEnrollments[`enr_bulk_${i}`] = {
      id: `enr_bulk_${i}`,
      uid,
      sectionId: 'sec_a',
      assignedClass: 'BSCS - Section A',
      status: 'active',
    };
    seed.pushSubscriptions[`sub_bulk_${i}`] = makeSub(`sub_bulk_${i}`, uid, { role: 'student' });
  }

  // Total section A devices = 65 + 3 (student-1, cr-1, gr-1) = 68; teacher = 1 => 69 devices total.
  // Use maxDevicesPerTick=40 to test cross-tick device resumption too!
  const srv = await startTestServer({
    seed,
    nowMs: () => pktMs(MON, '07:30'),
    maxDevicesPerTick: 40,
  });
  try {
    const r1 = await fetch(`${srv.baseUrl}/api/notifications/scheduler/tick`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Cron-Secret': TEST_CRON_SECRET },
      body: JSON.stringify({}),
    });
    const b1 = await r1.json();
    assert.equal(b1.hasMoreWork, true);
    assert.equal(b1.batchStoppedByBudget, true);

    const r2 = await fetch(`${srv.baseUrl}/api/notifications/scheduler/tick`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Cron-Secret': TEST_CRON_SECRET },
      body: JSON.stringify({}),
    });
    const b2 = await r2.json();
    assert.equal(b2.hasMoreWork, false);

    // Every single one of the 69 unique devices received exactly 1 push!
    const uniqueEndpoints = new Set(srv.sentPushes.map((p) => p.endpoint));
    assert.equal(srv.sentPushes.length, 69);
    assert.equal(uniqueEndpoints.size, 69);
  } finally {
    await srv.close();
  }
});

test('Phase 4 Case 38: GET /api/health reports non-sensitive scheduler diagnostics, hydrates on cold start, and docs reflect cron-job.org (no Cloud Scheduler)', async () => {
  const sharedHarness = createAtomicMemoryDb(buildBaselineSeed());
  const srv1 = await startTestServer({ dbHarness: sharedHarness, nowMs: () => pktMs(MON, '07:30') });
  try {
    const tickRes = await fetch(`${srv1.baseUrl}/api/notifications/scheduler/tick`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Cron-Secret': TEST_CRON_SECRET },
      body: JSON.stringify({}),
    });
    assert.equal(tickRes.status, 200);
  } finally {
    await srv1.close();
  }

  // Cold-start instance reads persisted notificationSchedulerState/runtime on /api/health
  const srv2 = await startTestServer({ dbHarness: sharedHarness, nowMs: () => pktMs(MON, '07:31') });
  try {
    const healthRes = await fetch(`${srv2.baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    const n = health.notifications;
    assert.equal(n.schedulerMode, 'external_cron_job');
    assert.equal(n.schedulerAuthMode, 'secret');
    assert.equal(n.schedulerAuthConfigured, true);
    assert.equal(n.backgroundTickerEnabled, false);
    assert.equal(n.clientPollingAuthoritative, false);
    assert.equal(n.firebaseAdminFirestoreMode, 'admin_sdk');
    assert.equal(typeof n.lastSuccessfulSchedulerTickAt, 'string');
    assert.equal(n.lastSchedulerTickStatus, 'ok');
    assert.equal(n.pendingSchedulerWorkCount, 0);
    assert.equal(typeof n.lastSchedulerProcessingDurationMs, 'number');
  } finally {
    await srv2.close();
  }

  // Verify documentation and firestore.rules integrity
  const deploymentMd = fs.readFileSync(path.resolve('DEPLOYMENT.md'), 'utf8');
  const envExample = fs.readFileSync(path.resolve('.env.example'), 'utf8');
  const rulesSrc = fs.readFileSync(path.resolve('firestore.rules'), 'utf8');
  const pkgJson = fs.readFileSync(path.resolve('package.json'), 'utf8');

  assert.ok(deploymentMd.includes('cron-job.org'), 'DEPLOYMENT.md must document cron-job.org');
  assert.ok(deploymentMd.includes('X-Cron-Secret'), 'DEPLOYMENT.md must document X-Cron-Secret');
  assert.ok(!deploymentMd.includes('gcloud scheduler jobs create'), 'DEPLOYMENT.md must not instruct Google Cloud Scheduler creation');
  assert.ok(envExample.includes('SCHEDULER_AUTH_MODE="secret"'), '.env.example must define SCHEDULER_AUTH_MODE');
  assert.ok(envExample.includes('NOTIFICATION_CRON_SECRET='), '.env.example must define NOTIFICATION_CRON_SECRET');
  assert.ok(rulesSrc.includes('match /notificationSchedulerState/{stateId}'), 'firestore.rules must guard notificationSchedulerState');
  assert.ok(rulesSrc.includes("'expired_subscription_removed'"), 'firestore.rules must allow expired_subscription_removed status');
  assert.ok(!pkgJson.includes('google-auth-library'), 'package.json must not include google-auth-library');
});

test('Phase 4 Case 39: Rescheduled first class shifts T-30m alert to the rescheduled time and room without firing at the original slot', async () => {
  const seed = buildBaselineSeed() as any;
  // Reschedule first class (a_mon_1: originally 09:00 in Room 101) -> 09:30 in Room 305
  seed.scheduleOverrides = {
    ov_resched_1: {
      id: 'ov_resched_1',
      classId: 'BSCS - Section A',
      date: MON,
      entryId: 'a_mon_1',
      type: 'rescheduled',
      rescheduledStartTime: '09:30',
      rescheduledEndTime: '11:00',
      rescheduledRoom: 'Room 305',
      reason: 'Room moved to 305',
    },
  };

  let now = pktMs(MON, '07:30');
  const srv = await startTestServer({ seed, nowMs: () => now });
  try {
    // 07:30 morning alert fires once
    const rMorning = await fetch(`${srv.baseUrl}/api/notifications/scheduler/tick`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Cron-Secret': TEST_CRON_SECRET },
      body: JSON.stringify({}),
    });
    assert.equal(rMorning.status, 200);
    srv.sentPushes.length = 0;

    // 08:30 (old T-30m for 09:00) -> MUST NOT trigger T-30m
    now = pktMs(MON, '08:30');
    const rOld = await fetch(`${srv.baseUrl}/api/notifications/scheduler/tick`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Cron-Secret': TEST_CRON_SECRET },
      body: JSON.stringify({}),
    });
    const bOld = await rOld.json();
    assert.equal(bOld.pre30AlertsTriggered, 0);
    assert.equal(bOld.teacherPre30AlertsTriggered, 0);
    assert.equal(srv.sentPushes.length, 0);

    // 09:00 (new T-30m for rescheduled 09:30 class) -> triggers T-30m with Room 305 and 09:30 AM
    now = pktMs(MON, '09:00');
    const rNew = await fetch(`${srv.baseUrl}/api/notifications/scheduler/tick`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Cron-Secret': TEST_CRON_SECRET },
      body: JSON.stringify({}),
    });
    const bNew = await rNew.json();
    assert.equal(bNew.pre30AlertsTriggered, 1);
    assert.equal(bNew.teacherPre30AlertsTriggered, 1);
    assert.equal(srv.sentPushes.length, 4);
    assert.ok(srv.sentPushes.every((p) => JSON.stringify(p.payload).includes('Room 305')));
    assert.ok(srv.sentPushes.every((p) => JSON.stringify(p.payload).includes('09:30 AM')));
  } finally {
    await srv.close();
  }
});

test('Phase 4 Case 40: sanitizeSchedulerError classifies gRPC codes and redacts secrets, PEM keys, push endpoints, and subscription keys', () => {
  const permErr = Object.assign(new Error('7 PERMISSION_DENIED: Missing or insufficient permissions.'), {
    code: 7,
  });
  const safePerm = sanitizeSchedulerError(permErr);
  assert.equal(safePerm.code, 'PERMISSION_DENIED');
  assert.equal(safePerm.isPermissionOrAuthError, true);
  assert.equal(safePerm.isMissingIndexError, false);
  assert.ok(safePerm.message.includes('PERMISSION_DENIED'));

  const indexErr = Object.assign(
    new Error(
      '9 FAILED_PRECONDITION: The query requires an index. Create it here: https://console.firebase.google.com/v1/r/project/awku-mardan/firestore/indexes?create_composite=abc123'
    ),
    { code: 9 }
  );
  const safeIndex = sanitizeSchedulerError(indexErr);
  assert.equal(safeIndex.code, 'FAILED_PRECONDITION');
  assert.equal(safeIndex.isMissingIndexError, true);
  assert.ok(!safeIndex.message.includes('https://'), 'URLs must be redacted from sanitized error messages');
  assert.ok(safeIndex.message.includes('[REDACTED_URL]'));

  const leakyErr = new Error(
    `Push failed for endpoint=https://fcm.googleapis.com/fcm/send/secret_device_token p256dh=BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQ auth=tBHItJI5svbpez7KI4CCXg X-Cron-Secret=${TEST_CRON_SECRET} -----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC\n-----END PRIVATE KEY-----`
  );
  const safeLeaky = sanitizeSchedulerError(leakyErr, [TEST_CRON_SECRET]);
  assert.ok(!safeLeaky.message.includes('fcm.googleapis.com'), 'Push endpoint must never appear in logs');
  assert.ok(!safeLeaky.message.includes('BNcRdreALRFX'), 'p256dh key must never appear in logs');
  assert.ok(!safeLeaky.message.includes('tBHItJI5svbpez7KI4CCXg'), 'auth key must never appear in logs');
  assert.ok(!safeLeaky.message.includes(TEST_CRON_SECRET), 'Cron secret must never appear in logs');
  assert.ok(!safeLeaky.message.includes('MIIEvQIBADAN'), 'PEM private key must never appear in logs');
});

test('Phase 4 Case 41: Firestore PERMISSION_DENIED on initial load returns HTTP 503 with correlationId, stage diagnostics, and updates /api/health until recovered', async () => {
  const logs: Record<string, any>[] = [];
  let shouldThrowPermDenied = true;
  const baseHarness = createAtomicMemoryDb(buildBaselineSeed());
  const wrappedDb: PushDbAdapter = {
    ...baseHarness.db,
    listDocs: async (col, idToken, maxDocs) => {
      if (shouldThrowPermDenied && col === 'schedules') {
        const err: any = new Error('7 PERMISSION_DENIED: Missing or insufficient permissions.');
        err.code = 7;
        throw err;
      }
      return baseHarness.db.listDocs(col, idToken, maxDocs);
    },
  };

  const srv = await startTestServer({
    dbHarness: { ...baseHarness, db: wrappedDb },
    nowMs: () => pktMs(MON, '07:30'),
    onLog: (entry) => logs.push(entry),
  });
  try {
    const failRes = await fetch(`${srv.baseUrl}/api/notifications/scheduler/tick`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Cron-Secret': TEST_CRON_SECRET },
      body: JSON.stringify({}),
    });
    assert.equal(failRes.status, 503);
    const headerCorrId = failRes.headers.get('x-correlation-id');
    assert.ok(headerCorrId && headerCorrId.startsWith('corr_'), 'X-Correlation-Id header must be set');

    const failBody = await failRes.json();
    assert.equal(failBody.code, 'SCHEDULER_TEMPORARY_UNAVAILABLE');
    assert.equal(failBody.stage, 'firestore_initial_load');
    assert.equal(failBody.correlationId, headerCorrId);

    const errLog = logs.find((l) => l.event === 'scheduler_tick_error');
    assert.ok(errLog, 'Structured scheduler_tick_error log must be emitted');
    assert.equal(errLog.severity, 'ERROR');
    assert.equal(errLog.correlationId, headerCorrId);
    assert.equal(errLog.stage, 'firestore_initial_load');
    assert.equal(errLog.collection, 'schedules');
    assert.equal(errLog.errorCode, 'PERMISSION_DENIED');
    assert.equal(errLog.isPermissionOrAuthError, true);
    assert.ok(!JSON.stringify(errLog).includes(TEST_CRON_SECRET), 'Logs must never contain cron secret');

    const healthErrRes = await fetch(`${srv.baseUrl}/api/health`);
    const healthErr = await healthErrRes.json();
    assert.equal(healthErr.notifications.lastSchedulerTickStatus, 'error');
    assert.equal(healthErr.notifications.lastSchedulerErrorStage, 'firestore_initial_load');
    assert.equal(healthErr.notifications.lastSchedulerErrorCode, 'PERMISSION_DENIED');
    assert.equal(healthErr.notifications.lastSchedulerCorrelationId, headerCorrId);

    // Recover Firestore access and confirm next tick succeeds and clears error diagnostics
    shouldThrowPermDenied = false;
    const okRes = await fetch(`${srv.baseUrl}/api/notifications/scheduler/tick`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Cron-Secret': TEST_CRON_SECRET },
      body: JSON.stringify({}),
    });
    assert.equal(okRes.status, 200);
    const healthOkRes = await fetch(`${srv.baseUrl}/api/health`);
    const healthOk = await healthOkRes.json();
    assert.equal(healthOk.notifications.lastSchedulerTickStatus, 'ok');
    assert.equal(healthOk.notifications.lastSchedulerErrorStage, null);
    assert.equal(healthOk.notifications.lastSchedulerErrorCode, null);
  } finally {
    await srv.close();
  }
});

test('Phase 4 Case 42: Firestore transaction failure during job claim logs firestore_claim_transaction stage and returns HTTP 503', async () => {
  const logs: Record<string, any>[] = [];
  const baseHarness = createAtomicMemoryDb(buildBaselineSeed());
  const wrappedDb: PushDbAdapter = {
    ...baseHarness.db,
    runTransaction: async () => {
      const err: any = new Error('10 ABORTED: Transaction lock contention on notificationSchedulerLog.');
      err.code = 10;
      throw err;
    },
  };

  const srv = await startTestServer({
    dbHarness: { ...baseHarness, db: wrappedDb },
    nowMs: () => pktMs(MON, '07:30'),
    onLog: (entry) => logs.push(entry),
  });
  try {
    const res = await fetch(`${srv.baseUrl}/api/notifications/scheduler/tick`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Cron-Secret': TEST_CRON_SECRET },
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 503);
    const body = await res.json();
    assert.equal(body.code, 'SCHEDULER_TEMPORARY_UNAVAILABLE');
    assert.equal(body.stage, 'firestore_claim_transaction');
    assert.ok(typeof body.correlationId === 'string' && body.correlationId.startsWith('corr_'));

    const errLog = logs.find((l) => l.event === 'scheduler_tick_error');
    assert.ok(errLog);
    assert.equal(errLog.stage, 'firestore_claim_transaction');
    assert.equal(errLog.collection, 'notificationSchedulerLog');
    assert.equal(errLog.errorCode, 'ABORTED');
  } finally {
    await srv.close();
  }
});

test('Phase 4 Case 43: Firebase Admin runtime config preserves Cloud Run ADC by default and supports optional FIREBASE_SERVICE_ACCOUNT_JSON (raw or base64)', () => {
  // 1. Default Cloud Run production still resolves cloud_run_adc untouched
  const defaultCloudRun = resolveFirebaseAdminRuntimeConfig({
    K_SERVICE: 'awkum-classhub',
    NODE_ENV: 'production',
    FIREBASE_PROJECT_ID: 'awku-mardan',
  });
  assert.equal(defaultCloudRun.credentialSource, 'cloud_run_adc');
  assert.equal(defaultCloudRun.useAdminFirestore, true);
  assert.equal(defaultCloudRun.projectId, 'awku-mardan');

  // 2. Valid raw JSON FIREBASE_SERVICE_ACCOUNT_JSON resolves service_account_env
  const sampleSaJson = JSON.stringify({
    project_id: 'awku-mardan',
    client_email: 'firebase-adminsdk-test@awku-mardan.iam.gserviceaccount.com',
    private_key: '-----BEGIN PRIVATE KEY-----\\nTEST_FAKE_KEY_BODY\\n-----END PRIVATE KEY-----\\n',
  });
  const parsedRaw = parseFirebaseServiceAccountFromEnv({
    FIREBASE_SERVICE_ACCOUNT_JSON: sampleSaJson,
  });
  assert.equal(parsedRaw.configured, true);
  assert.equal(parsedRaw.ok, true);
  if (parsedRaw.configured && parsedRaw.ok) {
    assert.equal(parsedRaw.serviceAccount.projectId, 'awku-mardan');
    assert.ok(parsedRaw.serviceAccount.privateKey.includes('\nTEST_FAKE_KEY_BODY\n'));
  }

  const envCfgRaw = resolveFirebaseAdminRuntimeConfig({
    K_SERVICE: 'awkum-classhub',
    NODE_ENV: 'production',
    FIREBASE_SERVICE_ACCOUNT_JSON: sampleSaJson,
  });
  assert.equal(envCfgRaw.credentialSource, 'service_account_env');
  assert.equal(envCfgRaw.useAdminFirestore, true);
  assert.equal(envCfgRaw.projectId, 'awku-mardan');
  assert.equal(envCfgRaw.serviceAccountConfigError, null);

  // 3. Valid base64-encoded FIREBASE_SERVICE_ACCOUNT_JSON also works
  const b64Sa = Buffer.from(sampleSaJson, 'utf8').toString('base64');
  const parsedB64 = parseFirebaseServiceAccountFromEnv({
    FIREBASE_SERVICE_ACCOUNT_JSON: b64Sa,
  });
  assert.equal(parsedB64.configured, true);
  assert.equal(parsedB64.ok, true);

  // 4. Placeholder value is ignored so Cloud Run ADC fallback stays intact
  const placeholderCfg = resolveFirebaseAdminRuntimeConfig({
    K_SERVICE: 'awkum-classhub',
    NODE_ENV: 'production',
    FIREBASE_SERVICE_ACCOUNT_JSON: 'REPLACE_WITH_JSON',
  });
  assert.equal(placeholderCfg.credentialSource, 'cloud_run_adc');

  // 5. Malformed JSON fails safely without echoing raw value
  const badSecret = '{"private_key":"SUPER_SECRET_SHOULD_NOT_ECHO"';
  const parsedBad = parseFirebaseServiceAccountFromEnv({
    FIREBASE_SERVICE_ACCOUNT_JSON: badSecret,
  });
  assert.equal(parsedBad.configured, true);
  assert.equal(parsedBad.ok, false);
  if (parsedBad.configured && !parsedBad.ok) {
    assert.ok(!parsedBad.error.includes('SUPER_SECRET_SHOULD_NOT_ECHO'));
  }
});

test('Phase 4 Case 44: RESOURCE_EXHAUSTED at firestore_initial_load logs structured safe diagnostics (operationName, firebaseErrorCode, retryable, runtime) while returning generic HTTP 503', async () => {
  const quotaErr = Object.assign(
    new Error('8 RESOURCE_EXHAUSTED: Quota exceeded for project awku-mardan user student@awkum.edu.pk'),
    { code: 8 }
  );
  const safeQuota = sanitizeSchedulerError(quotaErr, [TEST_CRON_SECRET]);
  assert.equal(safeQuota.code, 'RESOURCE_EXHAUSTED');
  assert.equal(safeQuota.firebaseErrorCode, 'RESOURCE_EXHAUSTED');
  assert.equal(safeQuota.rawErrorCode, 8);
  assert.equal(safeQuota.isQuotaOrRateLimitError, true);
  assert.equal(safeQuota.isPermissionOrAuthError, false);
  assert.equal(safeQuota.retryable, true);
  assert.ok(!safeQuota.message.includes('student@awkum.edu.pk'), 'Email PII must be redacted from error logs');
  assert.ok(safeQuota.message.includes('[REDACTED_EMAIL]'));

  const permErr = Object.assign(new Error('7 PERMISSION_DENIED: Missing or insufficient permissions.'), { code: 7 });
  const safePerm = sanitizeSchedulerError(permErr);
  assert.equal(safePerm.retryable, false);
  assert.equal(safePerm.isPermissionOrAuthError, true);

  const logs: Record<string, any>[] = [];
  const baseHarness = createAtomicMemoryDb(buildBaselineSeed());
  const wrappedDb: PushDbAdapter = {
    ...baseHarness.db,
    queryDocs: async (col, filters, idToken, maxDocs) => {
      if (col === 'notificationSchedulerLog') {
        throw quotaErr;
      }
      return baseHarness.db.queryDocs!(col, filters, idToken, maxDocs);
    },
  };

  const srv = await startTestServer({
    dbHarness: { ...baseHarness, db: wrappedDb },
    nowMs: () => pktMs(MON, '17:07'),
    onLog: (entry) => logs.push(entry),
  });
  try {
    const res = await fetch(`${srv.baseUrl}/api/notifications/scheduler/tick`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Cron-Secret': TEST_CRON_SECRET },
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 503);
    const body = await res.json();
    assert.equal(body.code, 'SCHEDULER_TEMPORARY_UNAVAILABLE');
    assert.equal(body.stage, 'firestore_initial_load');
    assert.ok(typeof body.correlationId === 'string' && body.correlationId.startsWith('corr_'));
    assert.ok(!JSON.stringify(body).includes('student@awkum.edu.pk'));
    assert.ok(!JSON.stringify(body).includes(TEST_CRON_SECRET));

    const errLog = logs.find((l) => l.event === 'scheduler_tick_error');
    assert.ok(errLog, 'Expected structured scheduler_tick_error log');
    assert.equal(errLog.stage, 'firestore_initial_load');
    assert.equal(errLog.operationName, 'queryDocs');
    assert.equal(errLog.collection, 'notificationSchedulerLog');
    assert.equal(errLog.errorCode, 'RESOURCE_EXHAUSTED');
    assert.equal(errLog.firebaseErrorCode, 'RESOURCE_EXHAUSTED');
    assert.equal(errLog.rawErrorCode, 8);
    assert.equal(errLog.retryable, true);
    assert.equal(errLog.isQuotaOrRateLimitError, true);
    assert.equal(errLog.isPermissionOrAuthError, false);
    assert.ok(errLog.runtime && errLog.runtime.projectId, 'Safe runtime metadata must be logged');
    assert.equal(errLog.runtime.databaseId, '(default)');
    assert.ok(!JSON.stringify(errLog).includes('student@awkum.edu.pk'));
    assert.ok(!JSON.stringify(errLog).includes(TEST_CRON_SECRET));

    const healthRes = await fetch(`${srv.baseUrl}/api/health`);
    const health = await healthRes.json();
    assert.equal(health.notifications.lastSchedulerErrorStage, 'firestore_initial_load');
    assert.equal(health.notifications.lastSchedulerErrorCode, 'RESOURCE_EXHAUSTED');
  } finally {
    await srv.close();
  }
});

test('Phase 4 Case 45: Quota-hardened scheduler skips heavy collections on idle/weekend/already-sent ticks and scopes notificationSchedulerLog queries', async () => {
  const seed = buildBaselineSeed() as any;
  // Seed historical completed scheduler logs from previous days to confirm they are never scanned
  seed.notificationSchedulerLog = {
    morning_bscs_section_a_2026_11_01: {
      id: 'morning_bscs_section_a_2026_11_01',
      dateString: '2026-11-01',
      status: 'accepted_by_push_service',
    },
    morning_bscs_section_a_2026_11_02: {
      id: 'morning_bscs_section_a_2026_11_02',
      dateString: '2026-11-02',
      status: 'accepted_by_push_service',
    },
  };

  const baseHarness = createAtomicMemoryDb(seed);
  const opCounts = {
    listDocs: {} as Record<string, number>,
    queryDocs: {} as Record<string, number>,
    transactions: 0,
  };
  const resetCounts = () => {
    opCounts.listDocs = {};
    opCounts.queryDocs = {};
    opCounts.transactions = 0;
  };

  const instrumentedDb: PushDbAdapter = {
    ...baseHarness.db,
    listDocs: async (col, idToken, maxDocs) => {
      opCounts.listDocs[col] = (opCounts.listDocs[col] || 0) + 1;
      return baseHarness.db.listDocs(col, idToken, maxDocs);
    },
    queryDocs: async (col, filters, idToken, maxDocs) => {
      opCounts.queryDocs[col] = (opCounts.queryDocs[col] || 0) + 1;
      return baseHarness.db.queryDocs!(col, filters, idToken, maxDocs);
    },
    runTransaction: async (idToken, fn) => {
      opCounts.transactions += 1;
      return baseHarness.db.runTransaction!(idToken, fn);
    },
  };

  // Sunday 5:07 PM PKT (exact incident window: zero classes today)
  let now = pktMs('2026-11-29', '17:07');
  const srv = await startTestServer({
    dbHarness: { ...baseHarness, db: instrumentedDb },
    nowMs: () => now,
  });

  try {
    // 1. Sunday 5:07 PM PKT idle tick -> 0 full scans of heavy collections, 0 transactions, scoped log queries
    resetCounts();
    const sunRes = await fetch(`${srv.baseUrl}/api/notifications/scheduler/tick`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Cron-Secret': TEST_CRON_SECRET },
      body: JSON.stringify({}),
    });
    assert.equal(sunRes.status, 200);
    assert.equal(opCounts.listDocs.users || 0, 0, 'Idle tick must not full-scan users');
    assert.equal(opCounts.listDocs.studentEnrollments || 0, 0, 'Idle tick must not scan studentEnrollments');
    assert.equal(opCounts.listDocs.crAssignments || 0, 0, 'Idle tick must not scan crAssignments');
    assert.equal(opCounts.listDocs.grAssignments || 0, 0, 'Idle tick must not scan grAssignments');
    assert.equal(opCounts.listDocs.subjectTeacherAssignments || 0, 0, 'Idle tick must not scan subjectTeacherAssignments');
    assert.equal(opCounts.listDocs.teacherAssignments || 0, 0, 'Idle tick must not scan teacherAssignments');
    assert.equal(opCounts.listDocs.notificationSchedulerLog || 0, 0, 'Must use scoped queryDocs instead of full-scanning notificationSchedulerLog');
    assert.equal(opCounts.listDocs.scheduleOverrides || 0, 0, 'Must use date-scoped queryDocs for scheduleOverrides');
    assert.equal(opCounts.listDocs.classScheduleExceptions || 0, 0, 'Must use date-scoped queryDocs for classScheduleExceptions');
    assert.equal(opCounts.queryDocs.notificationSchedulerLog, 2, 'Expected today + unfinished scoped queries on notificationSchedulerLog');
    assert.equal(opCounts.transactions, 0, 'Idle tick must not open any claim transaction');

    // 2. Monday 07:30 AM PKT active morning tick -> lazily loads recipients & dispatches both section and teacher morning alerts
    now = pktMs(MON, '07:30');
    resetCounts();
    const monMorningRes = await fetch(`${srv.baseUrl}/api/notifications/scheduler/tick`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Cron-Secret': TEST_CRON_SECRET },
      body: JSON.stringify({}),
    });
    assert.equal(monMorningRes.status, 200);
    const monMorningBody = await monMorningRes.json();
    assert.equal(monMorningBody.morningAlertsTriggered, 1);
    assert.equal(monMorningBody.teacherMorningAlertsTriggered, 1);
    assert.equal(opCounts.listDocs.users, 1, 'Active morning tick loads authoritative users once');
    assert.equal(opCounts.listDocs.studentEnrollments, 1, 'Active morning tick loads studentEnrollments once');

    // 3. Monday 07:31 AM PKT (morning already sent, T-30m not yet due) -> fast-skips terminal jobs with 0 heavy reads & 0 transactions!
    now = pktMs(MON, '07:31');
    resetCounts();
    const monIdleRes = await fetch(`${srv.baseUrl}/api/notifications/scheduler/tick`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Cron-Secret': TEST_CRON_SECRET },
      body: JSON.stringify({}),
    });
    assert.equal(monIdleRes.status, 200);
    const monIdleBody = await monIdleRes.json();
    assert.equal(monIdleBody.morningAlertsTriggered, 0);
    assert.equal(monIdleBody.teacherMorningAlertsTriggered, 0);
    assert.ok(monIdleBody.skippedAlreadySent >= 2, 'Terminal morning jobs must be counted as skippedAlreadySent');
    assert.equal(opCounts.listDocs.users || 0, 0, 'Post-morning idle tick must skip users scan');
    assert.equal(opCounts.listDocs.studentEnrollments || 0, 0, 'Post-morning idle tick must skip studentEnrollments scan');
    assert.equal(opCounts.listDocs.crAssignments || 0, 0, 'Post-morning idle tick must skip crAssignments scan');
    assert.equal(opCounts.listDocs.grAssignments || 0, 0, 'Post-morning idle tick must skip grAssignments scan');
    assert.equal(opCounts.transactions, 0, 'Already-sent terminal jobs must not open redundant Firestore claim transactions');

    // 4. Monday 08:30 AM PKT (T-30m due for 09:00 AM first class) -> lazily loads recipients and dispatches T-30m
    now = pktMs(MON, '08:30');
    resetCounts();
    const monPre30Res = await fetch(`${srv.baseUrl}/api/notifications/scheduler/tick`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Cron-Secret': TEST_CRON_SECRET },
      body: JSON.stringify({}),
    });
    assert.equal(monPre30Res.status, 200);
    const monPre30Body = await monPre30Res.json();
    assert.equal(monPre30Body.pre30AlertsTriggered, 1);
    assert.equal(monPre30Body.teacherPre30AlertsTriggered, 1);
  } finally {
    await srv.close();
  }
});

test('Phase 4 Case 46: Production metadata caching and runtime-state write throttling cut repeated idle reads and writes', async () => {
  const baseHarness = createAtomicMemoryDb(buildBaselineSeed());
  let sectionsReads = 0;
  let configsReads = 0;
  let calendarReads = 0;
  let schedulesReads = 0;
  let runtimeStateWrites = 0;

  const instrumentedDb: PushDbAdapter = {
    ...baseHarness.db,
    listDocs: async (col, idToken, maxDocs) => {
      if (col === 'sections') sectionsReads += 1;
      if (col === 'scheduleNotificationConfigs') configsReads += 1;
      if (col === 'academicCalendar') calendarReads += 1;
      if (col === 'schedules') schedulesReads += 1;
      return baseHarness.db.listDocs(col, idToken, maxDocs);
    },
    setDoc: async (col, docId, data, idToken) => {
      if (col === 'notificationSchedulerState' && docId === 'runtime') {
        runtimeStateWrites += 1;
      }
      return baseHarness.db.setDoc(col, docId, data, idToken);
    },
  };

  const srv = await startTestServer({
    dbHarness: { ...baseHarness, db: instrumentedDb },
    nowMs: () => pktMs('2026-11-29', '17:07'),
    isProduction: true,
    requireHttps: false,
  });

  try {
    // First tick warms metadata cache and persists initial runtime state
    const r1 = await fetch(`${srv.baseUrl}/api/notifications/scheduler/tick`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Cron-Secret': TEST_CRON_SECRET },
      body: JSON.stringify({}),
    });
    assert.equal(r1.status, 200);
    assert.equal(schedulesReads, 1);
    assert.equal(sectionsReads, 1);
    assert.equal(configsReads, 1);
    assert.equal(calendarReads, 1);
    assert.equal(runtimeStateWrites, 1);

    // Second quiet idle tick immediately after -> schedules stay live, static metadata cached, runtime state write throttled
    const r2 = await fetch(`${srv.baseUrl}/api/notifications/scheduler/tick`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Cron-Secret': TEST_CRON_SECRET },
      body: JSON.stringify({}),
    });
    assert.equal(r2.status, 200);
    assert.equal(schedulesReads, 2, 'schedules must still be read fresh on every tick');
    assert.equal(sectionsReads, 1, 'sections should be served from 5-min production metadata cache');
    assert.equal(configsReads, 1, 'scheduleNotificationConfigs should be served from 5-min production metadata cache');
    assert.equal(calendarReads, 1, 'academicCalendar should be served from 5-min production metadata cache');
    assert.equal(runtimeStateWrites, 1, 'Quiet idle tick within 5 minutes should throttle redundant runtime state write');
  } finally {
    await srv.close();
  }
});



