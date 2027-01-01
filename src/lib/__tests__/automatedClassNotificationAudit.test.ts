/**
 * Automated Class Notification System — Production Audit & Readiness Tests
 *
 * Covers:
 * 1. Final Acceptance Criterion: Independent Section A (9:00 AM -> T-30 8:30 AM) vs
 *    Section B (10:00 AM -> T-30 9:30 AM) on the same Asia/Karachi day.
 * 2. Same-day timetable update edge case (morning sent at 7:30 AM -> first class moved to 8:00 AM ->
 *    standalone T-30 alert still triggers cleanly without duplicating morning summary).
 * 3. CR cross-section sync authorization enforcement on POST /api/notifications/sync-schedule.
 * 4. Multi-day CR timetable & UTC-vs-Asia/Karachi midnight boundary behavior.
 * 5. Admin-only Scheduler Dry-Run Simulation (POST /api/notifications/scheduler/simulate):
 *    strict zero-push / zero-write guarantee, RBAC (401/403), and zero secret/endpoint leakage.
 * 6. Admin-only Scheduler Diagnostics (GET /api/notifications/scheduler/diagnostics):
 *    RBAC, today's counts, upcoming reminder schedule, and zero secret/endpoint leakage.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as webpushModule from 'web-push';
import { createServerApp } from '../../../server';
import {
  resetVapidKeyBundleCache,
  type PushDbAdapter,
  type PushSendFn,
} from '../../server/pushNotificationHandler';
import type {
  FirestoreFieldFilter,
  InvitationVerifiedCaller,
  TeacherInvitationTxContext,
} from '../../server/teacherInvitationHandler';

const webpush = (webpushModule as unknown as { default?: typeof webpushModule }).default || webpushModule;

function clone<T>(val: T): T {
  return JSON.parse(JSON.stringify(val));
}

function pktMs(date: string, hhmm: string): number {
  return Date.parse(`${date}T${hhmm}:00+05:00`);
}

// 2026-11-23 is Monday; 2026-11-24 is Tuesday
const MON = '2026-11-23';
const TUE = '2026-11-24';
const TEST_CRON_SECRET = 'audit-cron-secret-0123456789abcdef';
const TEST_VAPID_KEYS = webpush.generateVAPIDKeys();
const TEST_VAPID_PUBLIC = TEST_VAPID_KEYS.publicKey;
const TEST_VAPID_PRIVATE = TEST_VAPID_KEYS.privateKey;

function createAuditMemoryDb(seed: Record<string, Record<string, Record<string, any>>> = {}) {
  const store = new Map<string, Map<string, Record<string, any>>>();
  let txQueue: Promise<any> = Promise.resolve();
  let autoId = 1;
  const writes: Array<{ op: 'set' | 'patch' | 'add' | 'delete'; col: string; docId?: string }> = [];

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
      writes.push({ op: 'set', col, docId });
      ensureCol(col).set(docId, clone({ ...data, id: data.id || docId }));
    },
    patchDoc: async (col, docId, data) => {
      writes.push({ op: 'patch', col, docId });
      const m = ensureCol(col);
      const cur = m.get(docId) || {};
      m.set(docId, clone({ ...cur, ...data, id: docId }));
    },
    listDocs: async (col, _token, maxDocs = 1000) => {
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
      writes.push({ op: 'add', col, docId: id });
      ensureCol(col).set(id, clone({ ...data, id }));
      return id;
    },
    deleteDoc: async (col, docId) => {
      writes.push({ op: 'delete', col, docId });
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
            const id = `doc_${autoId++}`;
            await tx.setDoc(col, id, { ...data, id });
            return id;
          },
          findInvitationByCode: async () => null,
        };

        const result = await fn(tx);
        for (const [col, stagedCol] of staged.entries()) {
          const targetCol = ensureCol(col);
          for (const [docId, docData] of stagedCol.entries()) {
            writes.push({ op: 'set', col, docId });
            targetCol.set(docId, clone(docData));
          }
        }
        return result;
      });
      txQueue = next.catch(() => {});
      return next;
    },
  };

  return { db, store, writes };
}

async function withServer(
  opts: Parameters<typeof createServerApp>[0],
  fn: (baseUrl: string) => Promise<void>
) {
  const app = await createServerApp({
    skipVite: true,
    skipBackgroundScheduler: true,
    notificationIsProduction: false,
    notificationRequireHttps: false,
    notificationCronSecret: TEST_CRON_SECRET,
    notificationSchedulerAuthMode: 'secret',
    ...opts,
  });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    await fn(baseUrl);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function httpReq(
  url: string,
  init: { method?: string; headers?: Record<string, string>; body?: any } = {}
) {
  const res = await fetch(url, {
    method: init.method || 'GET',
    headers: {
      ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(init.headers || {}),
    },
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = text;
  }
  return { status: res.status, headers: res.headers, json, rawText: text };
}

function buildIndependentSectionsSeed() {
  return {
    academicCalendarSettings: {
      default: {
        id: 'default',
        semesterStartDate: '2026-09-01',
        semesterEndDate: '2027-01-31',
        workingDays: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'],
      },
    },
    sections: {
      sec_a: {
        id: 'sec_a',
        classId: 'cls_bscs5',
        className: 'BSCS 5th Semester',
        sectionName: 'Section A',
        label: 'BSCS 5th Semester — Section A',
      },
      sec_b: {
        id: 'sec_b',
        classId: 'cls_bscs5',
        className: 'BSCS 5th Semester',
        sectionName: 'Section B',
        label: 'BSCS 5th Semester — Section B',
      },
    },
    schedules: {
      schedule_bscs_5th_semester_section_a: {
        id: 'schedule_bscs_5th_semester_section_a',
        classId: 'BSCS 5th Semester — Section A',
        status: 'published',
        startDate: '2026-09-01',
        endDate: '2027-01-31',
        items: [
          {
            id: 'mon_a1',
            day: 'Mon',
            startTime: '09:00',
            endTime: '10:30',
            subjectId: 'sub_ai',
            subjectName: 'Artificial Intelligence',
            subjectCode: 'CS-301',
            room: 'Room 101',
            teacherUid: 'teacher-1',
            teacherName: 'Dr. Khan',
          },
          {
            id: 'mon_a2',
            day: 'Mon',
            startTime: '11:00',
            endTime: '12:30',
            subjectId: 'sub_os',
            subjectName: 'Operating Systems',
            subjectCode: 'CS-302',
            room: 'Room 102',
          },
        ],
      },
      schedule_bscs_5th_semester_section_b: {
        id: 'schedule_bscs_5th_semester_section_b',
        classId: 'BSCS 5th Semester — Section B',
        status: 'published',
        startDate: '2026-09-01',
        endDate: '2027-01-31',
        items: [
          {
            id: 'mon_b1',
            day: 'Mon',
            startTime: '10:00',
            endTime: '11:30',
            subjectId: 'sub_db',
            subjectName: 'Database Systems',
            subjectCode: 'CS-305',
            room: 'Room 204',
          },
          {
            id: 'tue_b1',
            day: 'Tue',
            startTime: '08:30',
            endTime: '10:00',
            subjectId: 'sub_db',
            subjectName: 'Database Systems',
            subjectCode: 'CS-305',
            room: 'Room 204',
          },
        ],
      },
    },
    admins: { 'admin-1': { uid: 'admin-1', role: 'master_admin', status: 'active' } },
    users: {
      'admin-1': {
        uid: 'admin-1',
        email: 'hasnainbuilds724656@gmail.com',
        role: 'master_admin',
        roles: ['master_admin'],
        status: 'active',
      },
      'student-a': {
        uid: 'student-a',
        email: 'student.a@awkum.edu.pk',
        role: 'student',
        roles: ['student'],
        status: 'active',
        sectionId: 'sec_a',
        assignedClass: 'BSCS 5th Semester — Section A',
        notificationPreferences: { enabled: true, scheduleReminders: true },
      },
      'cr-a': {
        uid: 'cr-a',
        email: 'cr.a@awkum.edu.pk',
        role: 'student',
        roles: ['student', 'cr'],
        isCR: true,
        crStatus: 'active',
        status: 'active',
        sectionId: 'sec_a',
        assignedClass: 'BSCS 5th Semester — Section A',
        notificationPreferences: { enabled: true, scheduleReminders: true },
      },
      'student-b': {
        uid: 'student-b',
        email: 'student.b@awkum.edu.pk',
        role: 'student',
        roles: ['student'],
        status: 'active',
        sectionId: 'sec_b',
        assignedClass: 'BSCS 5th Semester — Section B',
        notificationPreferences: { enabled: true, scheduleReminders: true },
      },
      'teacher-1': {
        uid: 'teacher-1',
        email: 'teacher1@awkum.edu.pk',
        role: 'teacher',
        roles: ['teacher'],
        teacherStatus: 'active',
        status: 'active',
        notificationPreferences: { enabled: true, scheduleReminders: true },
      },
    },
    studentEnrollments: {
      enr_a: {
        id: 'enr_a',
        studentUid: 'student-a',
        studentEmail: 'student.a@awkum.edu.pk',
        sectionId: 'sec_a',
        assignedClass: 'BSCS 5th Semester — Section A',
        status: 'active',
      },
      enr_cra: {
        id: 'enr_cra',
        studentUid: 'cr-a',
        studentEmail: 'cr.a@awkum.edu.pk',
        sectionId: 'sec_a',
        assignedClass: 'BSCS 5th Semester — Section A',
        status: 'active',
      },
      enr_b: {
        id: 'enr_b',
        studentUid: 'student-b',
        studentEmail: 'student.b@awkum.edu.pk',
        sectionId: 'sec_b',
        assignedClass: 'BSCS 5th Semester — Section B',
        status: 'active',
      },
    },
    crAssignments: {
      cr_a: {
        id: 'cr_a',
        studentUid: 'cr-a',
        studentEmail: 'cr.a@awkum.edu.pk',
        sectionId: 'sec_a',
        assignedClass: 'BSCS 5th Semester — Section A',
        status: 'active',
      },
    },
    subjectTeacherAssignments: {
      sta_1: {
        id: 'sta_1',
        teacherUid: 'teacher-1',
        teacherEmail: 'teacher1@awkum.edu.pk',
        subjectId: 'sub_ai',
        subjectName: 'Artificial Intelligence',
        subjectCode: 'CS-301',
        sectionId: 'sec_a',
        assignedClass: 'BSCS 5th Semester — Section A',
        status: 'active',
      },
    },
    pushSubscriptions: {
      sub_student_a: {
        id: 'sub_student_a',
        uid: 'student-a',
        isActive: true,
        subscription: {
          endpoint: 'https://fcm.googleapis.com/fcm/send/secret-token-section-a',
          expirationTime: null,
          keys: { p256dh: 'p256dh-secret-a', auth: 'auth-secret-a' },
        },
        preferences: { enabled: true, scheduleReminders: true },
      },
      sub_student_b: {
        id: 'sub_student_b',
        uid: 'student-b',
        isActive: true,
        subscription: {
          endpoint: 'https://fcm.googleapis.com/fcm/send/secret-token-section-b',
          expirationTime: null,
          keys: { p256dh: 'p256dh-secret-b', auth: 'auth-secret-b' },
        },
        preferences: { enabled: true, scheduleReminders: true },
      },
      sub_teacher_1: {
        id: 'sub_teacher_1',
        uid: 'teacher-1',
        isActive: true,
        subscription: {
          endpoint: 'https://fcm.googleapis.com/fcm/send/secret-token-teacher-1',
          expirationTime: null,
          keys: { p256dh: 'p256dh-secret-t1', auth: 'auth-secret-t1' },
        },
        preferences: { enabled: true, scheduleReminders: true },
      },
    },
  };
}

test('Audit Criterion 1: Section A (9:00 AM -> T-30 at 8:30 AM) and Section B (10:00 AM -> T-30 at 9:30 AM) trigger independently on the same PKT day', async () => {
  const { db } = createAuditMemoryDb(buildIndependentSectionsSeed());
  let currentNowMs = pktMs(MON, '07:30');
  const sentPushes: Array<{ endpoint: string; title: string; body: string }> = [];

  const sendFn: PushSendFn = async (sub, payload) => {
    const parsed = JSON.parse(payload);
    sentPushes.push({ endpoint: sub.endpoint, title: parsed.title, body: parsed.body });
    return { statusCode: 201 };
  };

  await withServer(
    {
      notificationDbOverride: db,
      notificationNowOverride: () => currentNowMs,
      pushSendOverride: sendFn,
    },
    async (baseUrl) => {
      // 1) 7:30 AM PKT: Morning summaries fire independently for Section A, Section B, and Teacher
      const tick730 = await httpReq(`${baseUrl}/api/notifications/scheduler/tick`, {
        method: 'POST',
        headers: { 'X-Cron-Secret': TEST_CRON_SECRET },
      });
      assert.equal(tick730.status, 200);
      assert.equal(tick730.json.morningAlertsTriggered, 2);
      assert.equal(tick730.json.pre30AlertsTriggered, 0);

      // Verify Section A student and Section B student got their own section's first class summary
      const aMorning = sentPushes.filter((p) => p.endpoint.includes('section-a'));
      const bMorning = sentPushes.filter((p) => p.endpoint.includes('section-b'));
      assert.equal(aMorning.length, 1);
      assert.match(aMorning[0].body, /Artificial Intelligence/);
      assert.equal(bMorning.length, 1);
      assert.match(bMorning[0].body, /Database Systems/);

      // 2) 8:30 AM PKT: ONLY Section A (first class 9:00 AM) gets T-30 reminder; Section B (10:00 AM) does NOT yet
      sentPushes.length = 0;
      currentNowMs = pktMs(MON, '08:30');
      const tick830 = await httpReq(`${baseUrl}/api/notifications/scheduler/tick`, {
        method: 'POST',
        headers: { 'X-Cron-Secret': TEST_CRON_SECRET },
      });
      assert.equal(tick830.status, 200);
      assert.equal(tick830.json.pre30AlertsTriggered, 1);

      const aPre30 = sentPushes.filter((p) => p.endpoint.includes('section-a'));
      assert.equal(aPre30.length, 1);
      assert.equal(sentPushes.filter((p) => p.endpoint.includes('section-b')).length, 0);
      assert.match(`${aPre30[0].title} ${aPre30[0].body}`, /Artificial Intelligence/);

      // 3) 9:30 AM PKT: Section B (first class 10:00 AM) gets its T-30 reminder; Section A does NOT duplicate
      sentPushes.length = 0;
      currentNowMs = pktMs(MON, '09:30');
      const tick930 = await httpReq(`${baseUrl}/api/notifications/scheduler/tick`, {
        method: 'POST',
        headers: { 'X-Cron-Secret': TEST_CRON_SECRET },
      });
      assert.equal(tick930.status, 200);
      assert.equal(tick930.json.pre30AlertsTriggered, 1);

      assert.equal(sentPushes.filter((p) => p.endpoint.includes('section-a')).length, 0);
      const bPre30 = sentPushes.filter((p) => p.endpoint.includes('section-b'));
      assert.equal(bPre30.length, 1);
      assert.match(`${bPre30[0].title} ${bPre30[0].body}`, /Database Systems/);
    }
  );
});

test('Audit Criterion 2: Same-day timetable update after 7:30 AM morning alert still delivers T-30m reminder when first class moves to 8:00 AM', async () => {
  const { db, store } = createAuditMemoryDb(buildIndependentSectionsSeed());
  let currentNowMs = pktMs(MON, '07:30');
  const sentPushes: Array<{ endpoint: string; title: string; body: string }> = [];

  const sendFn: PushSendFn = async (sub, payload) => {
    const parsed = JSON.parse(payload);
    sentPushes.push({ endpoint: sub.endpoint, title: parsed.title, body: parsed.body });
    return { statusCode: 201 };
  };

  await withServer(
    {
      notificationDbOverride: db,
      notificationNowOverride: () => currentNowMs,
      pushSendOverride: sendFn,
    },
    async (baseUrl) => {
      // 07:30 AM: Section A has 9:00 AM first class -> morning alert fires
      const tick1 = await httpReq(`${baseUrl}/api/notifications/scheduler/tick`, {
        method: 'POST',
        headers: { 'X-Cron-Secret': TEST_CRON_SECRET },
      });
      assert.equal(tick1.status, 200);
      assert.equal(tick1.json.morningAlertsTriggered, 2);

      // 07:40 AM: CR updates Section A's timetable on the same day so first class moves to 08:00 AM
      const schedCol = store.get('schedules')!;
      const schedA = clone(schedCol.get('schedule_bscs_5th_semester_section_a')!);
      schedA.items[0] = {
        ...schedA.items[0],
        id: 'mon_a1_early',
        startTime: '08:00',
        endTime: '09:30',
      };
      schedCol.set('schedule_bscs_5th_semester_section_a', schedA);

      // 07:42 AM: Next cron tick runs -> combinedWindowActive is true, but morning already sent!
      // Fix must fall back cleanly to standalone section_pre30 & teacher_pre30 without duplicating morning.
      sentPushes.length = 0;
      currentNowMs = pktMs(MON, '07:42');
      const tick2 = await httpReq(`${baseUrl}/api/notifications/scheduler/tick`, {
        method: 'POST',
        headers: { 'X-Cron-Secret': TEST_CRON_SECRET },
      });
      assert.equal(tick2.status, 200);
      assert.equal(tick2.json.morningAlertsTriggered, 0);
      assert.equal(tick2.json.pre30AlertsTriggered, 1);
      assert.equal(tick2.json.teacherPre30AlertsTriggered, 1);

      const studentAPushes = sentPushes.filter((p) => p.endpoint.includes('section-a'));
      assert.equal(studentAPushes.length, 1);
      assert.match(studentAPushes[0].title, /Class Starts in 30 Minutes|8:00 AM|Artificial Intelligence/i);
    }
  );
});

test('Audit Criterion 3: POST /api/notifications/sync-schedule enforces strict CR/GR section ownership', async () => {
  const { db } = createAuditMemoryDb(buildIndependentSectionsSeed());
  let currentCaller: InvitationVerifiedCaller | null = null;

  await withServer(
    {
      notificationDbOverride: db,
      verifyCallerOverride: async () => currentCaller,
    },
    async (baseUrl) => {
      // Student (not CR/GR/Teacher/Admin) -> 403
      currentCaller = { uid: 'student-a', email: 'student.a@awkum.edu.pk', idToken: 'tok-stu' };
      const stuRes = await httpReq(`${baseUrl}/api/notifications/sync-schedule`, {
        method: 'POST',
        body: { schedule: { classId: 'BSCS 5th Semester — Section A', items: [] } },
      });
      assert.equal(stuRes.status, 403);

      // CR of Section A trying to overwrite Section B -> 403 SECTION_SCOPE_MISMATCH
      currentCaller = { uid: 'cr-a', email: 'cr.a@awkum.edu.pk', idToken: 'tok-cra' };
      const crossRes = await httpReq(`${baseUrl}/api/notifications/sync-schedule`, {
        method: 'POST',
        body: { schedule: { classId: 'BSCS 5th Semester — Section B', items: [] } },
      });
      assert.equal(crossRes.status, 403);
      assert.equal(crossRes.json.code, 'SECTION_SCOPE_MISMATCH');

      // CR of Section A syncing Section A -> 200
      const ownRes = await httpReq(`${baseUrl}/api/notifications/sync-schedule`, {
        method: 'POST',
        body: { schedule: { classId: 'BSCS 5th Semester — Section A', items: [] } },
      });
      assert.equal(ownRes.status, 200);
      assert.equal(ownRes.json.success, true);
    }
  );
});

test('Audit Criterion 4: Multi-day Asia/Karachi weekday boundary handles free Tuesday for Section A and active Tuesday for Section B', async () => {
  const { db } = createAuditMemoryDb(buildIndependentSectionsSeed());
  // 2026-11-24T02:30:00Z = 2026-11-24T07:30:00+05:00 (Tuesday 7:30 AM PKT)
  const currentNowMs = Date.parse(`${TUE}T02:30:00.000Z`);
  const sentPushes: Array<{ endpoint: string }> = [];

  await withServer(
    {
      notificationDbOverride: db,
      notificationNowOverride: () => currentNowMs,
      pushSendOverride: async (sub) => {
        sentPushes.push({ endpoint: sub.endpoint });
        return { statusCode: 201 };
      },
    },
    async (baseUrl) => {
      const tick = await httpReq(`${baseUrl}/api/notifications/scheduler/tick`, {
        method: 'POST',
        headers: { 'X-Cron-Secret': TEST_CRON_SECRET },
      });
      assert.equal(tick.status, 200);
      assert.equal(tick.json.dateString, TUE);
      assert.equal(tick.json.morningAlertsTriggered, 1);
      // Section A has NO Tuesday classes -> 0 pushes; Section B has 8:30 AM Tuesday class -> 1 push
      assert.equal(sentPushes.filter((p) => p.endpoint.includes('section-a')).length, 0);
      assert.equal(sentPushes.filter((p) => p.endpoint.includes('section-b')).length, 1);
    }
  );
});

test('Audit Criterion 5: Admin-only Scheduler Dry-Run Simulator evaluates PKT windows with zero push dispatch, zero DB writes, RBAC, and zero secret leaks', async () => {
  const seed = buildIndependentSectionsSeed();
  // Add a draft schedule for Section C and an institutional holiday on 2026-11-26
  (seed.schedules as any).schedule_bscs_5th_semester_section_c = {
    id: 'schedule_bscs_5th_semester_section_c',
    classId: 'BSCS 5th Semester — Section C',
    status: 'draft',
    items: [
      { id: 'mon_c1', day: 'Mon', startTime: '09:00', endTime: '10:00', subjectName: 'Draft Subject' },
    ],
  };
  (seed as any).academicCalendar = {
    hol_1: {
      id: 'hol_1',
      title: 'Kashmir Day Holiday',
      type: 'holiday',
      startDate: '2026-11-26',
      endDate: '2026-11-26',
      scope: 'institution',
      status: 'active',
    },
  };

  const { db, writes } = createAuditMemoryDb(seed);
  let currentCaller: InvitationVerifiedCaller | null = null;
  let pushCallCount = 0;

  await withServer(
    {
      notificationDbOverride: db,
      verifyCallerOverride: async () => currentCaller,
      pushSendOverride: async () => {
        pushCallCount += 1;
        return { statusCode: 201 };
      },
    },
    async (baseUrl) => {
      // Unauthenticated -> 401
      const unauth = await httpReq(`${baseUrl}/api/notifications/scheduler/simulate`, {
        method: 'POST',
        body: { date: MON, time: '08:30' },
      });
      assert.equal(unauth.status, 401);

      // CR / Student / Teacher -> 403
      currentCaller = { uid: 'cr-a', email: 'cr.a@awkum.edu.pk', idToken: 'tok-cra' };
      const crRes = await httpReq(`${baseUrl}/api/notifications/scheduler/simulate`, {
        method: 'POST',
        body: { date: MON, time: '08:30' },
      });
      assert.equal(crRes.status, 403);

      currentCaller = { uid: 'teacher-1', email: 'teacher1@awkum.edu.pk', idToken: 'tok-t1' };
      const tRes = await httpReq(`${baseUrl}/api/notifications/scheduler/simulate`, {
        method: 'POST',
        body: { date: MON, time: '08:30' },
      });
      assert.equal(tRes.status, 403);

      // Master Admin -> 200 dry run at Monday 08:30 PKT
      currentCaller = {
        uid: 'admin-1',
        email: 'hasnainbuilds724656@gmail.com',
        emailVerified: true,
        idToken: 'tok-admin',
      };
      const writesBefore = writes.length;
      const sim830 = await httpReq(`${baseUrl}/api/notifications/scheduler/simulate`, {
        method: 'POST',
        body: { date: MON, time: '08:30' },
      });
      assert.equal(sim830.status, 200);
      assert.equal(sim830.json.dryRun, true);
      assert.equal(sim830.json.sideEffectsExecuted, false);
      assert.equal(sim830.json.simulatedDateString, MON);
      assert.equal(sim830.json.simulatedKarachiTime, '08:30');

      const secA = sim830.json.sections.find((s: any) => s.classId.includes('Section A'));
      const secB = sim830.json.sections.find((s: any) => s.classId.includes('Section B'));
      const secC = sim830.json.sections.find((s: any) => s.classId.includes('Section C'));

      assert.equal(secA.decision, 'would_dispatch');
      assert.equal(secA.combinedWindowActive, true);
      assert.deepEqual(secA.dueJobTypes, ['section_combined']);
      assert.equal(secA.calculatedPre30Time12h, '08:30 AM');
      assert.equal(secA.eligibleRecipientCount, 2); // student-a + cr-a
      assert.equal(secA.subscribedDeviceCount, 1); // sub_student_a

      assert.equal(secB.decision, 'would_dispatch');
      assert.deepEqual(secB.dueJobTypes, ['section_morning']); // T-30 is 9:30 AM, not 8:30 AM
      assert.equal(secB.calculatedPre30Time12h, '09:30 AM');

      assert.equal(secC.scheduleStatus, 'draft');
      assert.equal(secC.decision, 'skipped');
      assert.equal(secC.skipReason, 'draft_schedule');

      // Holiday simulation -> calendar_suppressed
      const simHoliday = await httpReq(`${baseUrl}/api/notifications/scheduler/simulate`, {
        method: 'POST',
        body: { date: '2026-11-26', time: '07:30' },
      });
      assert.equal(simHoliday.status, 200);
      const secAHoliday = simHoliday.json.sections.find((s: any) => s.classId.includes('Section A'));
      assert.equal(secAHoliday.decision, 'skipped');
      assert.equal(secAHoliday.suppressedByCalendar, true);
      assert.equal(secAHoliday.skipReason, 'calendar_suppressed');

      // Invalid PKT time -> 400
      const invalidTime = await httpReq(`${baseUrl}/api/notifications/scheduler/simulate`, {
        method: 'POST',
        body: { date: 'invalid-date', time: '08:30' },
      });
      assert.equal(invalidTime.status, 400);

      // Strict Zero Side Effects & Zero Secret/Endpoint Leakage
      assert.equal(pushCallCount, 0);
      assert.equal(writes.length, writesBefore);
      assert.ok(!sim830.rawText.includes(TEST_CRON_SECRET));
      assert.ok(!sim830.rawText.includes('fcm.googleapis.com'));
      assert.ok(!sim830.rawText.includes('p256dh-secret'));
      assert.ok(!sim830.rawText.includes('auth-secret'));
    }
  );
});

test('Audit Criterion 6: Admin-only Scheduler Diagnostics enforces RBAC, reports accurate today counts & upcoming reminders, and leaks zero secrets/endpoints', async () => {
  const prevPub = process.env.VAPID_PUBLIC_KEY;
  const prevPriv = process.env.VAPID_PRIVATE_KEY;
  process.env.VAPID_PUBLIC_KEY = TEST_VAPID_PUBLIC;
  process.env.VAPID_PRIVATE_KEY = TEST_VAPID_PRIVATE;
  resetVapidKeyBundleCache();

  try {
    const { db } = createAuditMemoryDb(buildIndependentSectionsSeed());
    let currentNowMs = pktMs(MON, '07:35');
    let currentCaller: InvitationVerifiedCaller | null = null;

    await withServer(
      {
        notificationDbOverride: db,
        notificationNowOverride: () => currentNowMs,
        verifyCallerOverride: async () => currentCaller,
        pushSendOverride: async (sub) => {
          // Simulate 1 failed delivery on Section B and success on Section A & teacher
          if (sub.endpoint.includes('section-b')) {
            throw Object.assign(new Error('Simulated transient push service 500'), { statusCode: 500 });
          }
          return { statusCode: 201 };
        },
      },
      async (baseUrl) => {
        // Trigger a real scheduler tick at 7:35 AM PKT
        const tickRes = await httpReq(`${baseUrl}/api/notifications/scheduler/tick`, {
          method: 'POST',
          headers: { 'X-Cron-Secret': TEST_CRON_SECRET },
        });
        assert.equal(tickRes.status, 200);

        // Non-Admin rejected with 403
        currentCaller = { uid: 'student-a', email: 'student.a@awkum.edu.pk', idToken: 'tok-stu' };
        const stuDiag = await httpReq(`${baseUrl}/api/notifications/scheduler/diagnostics`);
        assert.equal(stuDiag.status, 403);

        // Master Admin gets sanitized diagnostics
        currentCaller = {
          uid: 'admin-1',
          email: 'hasnainbuilds724656@gmail.com',
          emailVerified: true,
          idToken: 'tok-admin',
        };
        const diagRes = await httpReq(`${baseUrl}/api/notifications/scheduler/diagnostics`);
        assert.equal(diagRes.status, 200);
        assert.equal(diagRes.json.schedulerMode, 'external_cron_job');
        assert.equal(diagRes.json.cronSecretConfigured, true);
        assert.equal(diagRes.json.vapidConfigured, true);
        assert.equal(diagRes.json.dateString, MON);

        // Section A morning + Teacher morning succeeded (2); Section B morning failed on 1 device
        assert.equal(diagRes.json.todayCounts.morningNotificationsProcessed, 2);
        assert.equal(diagRes.json.todayCounts.failedDeliveriesCount, 1);

        // Upcoming reminders include 08:30 AM (Section A T-30) and 09:30 AM (Section B T-30) sorted chronologically
        const pre30Slots = diagRes.json.upcomingReminders.filter(
          (u: any) => u.reminderType === 'pre_30m_first_class'
        );
        assert.equal(pre30Slots.length, 2);
        assert.equal(pre30Slots[0].triggerTime12h, '08:30 AM');
        assert.equal(pre30Slots[1].triggerTime12h, '09:30 AM');

        // Zero secrets, VAPID keys, or push endpoints in diagnostics payload
        assert.ok(!diagRes.rawText.includes(TEST_CRON_SECRET));
        assert.ok(!diagRes.rawText.includes(TEST_VAPID_PRIVATE));
        assert.ok(!diagRes.rawText.includes('fcm.googleapis.com'));
        assert.ok(!diagRes.rawText.includes('p256dh-secret'));
      }
    );
  } finally {
    if (prevPub === undefined) delete process.env.VAPID_PUBLIC_KEY;
    else process.env.VAPID_PUBLIC_KEY = prevPub;
    if (prevPriv === undefined) delete process.env.VAPID_PRIVATE_KEY;
    else process.env.VAPID_PRIVATE_KEY = prevPriv;
    resetVapidKeyBundleCache();
  }
});
