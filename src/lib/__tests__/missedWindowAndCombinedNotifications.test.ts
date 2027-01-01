/**
 * Final Regression Tests — Missed Scheduler Windows & Combined Notifications
 *
 * Covers end-to-end HTTP + transactional Firestore scheduler behavior:
 * 1 & 2. Missed 7:30 AM morning alert (temporary scheduler outage) resuming at 8:30 AM
 *        for a 9:00 AM first class -> emits ONE combined notification (morning + T-30m)
 *        per eligible recipient (student, CR, teacher) with zero duplicate notifications,
 *        while an unaffected 10:00 AM section receives morning at 8:30 AM and T-30m at 9:30 AM.
 * 3.     Morning alert already accepted_by_push_service at 7:30 AM -> 8:30 AM T-30m reminder
 *        fires independently without triggering a combined alert or duplicating morning.
 * 4.     Same-day CR timetable edit moving first class into the morning reminder window
 *        (09:00 AM -> 08:00 AM after 7:30 AM morning alert sent) still dispatches standalone
 *        T-30m reminder cleanly.
 * 5.     Catch-up tick idempotency under concurrent execution (two simultaneous ticks at 8:30 AM),
 *        retries (8:30 AM, 8:35 AM, post-start 9:05 AM), and transient push failure retry recovery.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createServerApp } from '../../../server';
import type { PushDbAdapter, PushSendFn } from '../../server/pushNotificationHandler';
import type { InvitationVerifiedCaller, TeacherInvitationTxContext } from '../../server/teacherInvitationHandler';

const TEST_CRON_SECRET = 'missed_window_regression_secret_2026_awkum_classhub_99887766';
const MON = '2026-11-23';

function pktMs(dateStr: string, hhmm: string): number {
  return Date.parse(`${dateStr}T${hhmm}:00+05:00`);
}

function clone<T>(v: T): T {
  return JSON.parse(JSON.stringify(v));
}

function createTransactionalMemoryDb(seed: Record<string, Record<string, Record<string, any>>>) {
  const store = new Map<string, Map<string, Record<string, any>>>();
  let autoId = 1;

  for (const [col, docs] of Object.entries(seed)) {
    const m = new Map<string, Record<string, any>>();
    for (const [id, data] of Object.entries(docs)) {
      m.set(id, clone({ ...data, id: data.id || id }));
    }
    store.set(col, m);
  }

  const ensureCol = (col: string) => {
    let m = store.get(col);
    if (!m) {
      m = new Map();
      store.set(col, m);
    }
    return m;
  };

  let txQueue: Promise<any> = Promise.resolve();

  const db: PushDbAdapter = {
    async getDoc(col, docId) {
      const doc = ensureCol(col).get(docId);
      return doc ? clone(doc) : null;
    },
    async setDoc(col, docId, data) {
      ensureCol(col).set(docId, clone({ ...data, id: data.id || docId }));
    },
    async deleteDoc(col, docId) {
      ensureCol(col).delete(docId);
    },
    async addDoc(col, data) {
      const id = `auto_${autoId++}`;
      ensureCol(col).set(id, clone({ ...data, id }));
      return id;
    },
    async listDocs(col, _idToken, maxDocs = 5000) {
      const out: Array<{ id: string; data: Record<string, any> }> = [];
      for (const [id, data] of ensureCol(col).entries()) {
        out.push({ id, data: clone(data) });
        if (out.length >= maxDocs) break;
      }
      return out;
    },
    async queryDocs(col, filters, _idToken, maxDocs = 1000) {
      const out: Array<{ id: string; data: Record<string, any> }> = [];
      for (const [id, data] of ensureCol(col).entries()) {
        const matches = filters.every((f) => {
          const val = data[f.field];
          const op = f.op || 'EQUAL';
          if (op === 'EQUAL') return val === f.value;
          if (op === 'NOT_EQUAL') return val !== f.value;
          if (op === 'IN' && Array.isArray(f.value)) return f.value.includes(val);
          return true;
        });
        if (matches) {
          out.push({ id, data: clone(data) });
          if (out.length >= maxDocs) break;
        }
      }
      return out;
    },
    async findInvitationByCode() {
      return null;
    },
    async runTransaction<T>(_idToken: string, fn: (tx: TeacherInvitationTxContext) => Promise<T>): Promise<T> {
      const next = txQueue.then(async () => {
        const staged = new Map<string, Map<string, Record<string, any>>>();
        const getEffective = (col: string, docId: string) => {
          const stagedCol = staged.get(col);
          if (stagedCol && stagedCol.has(docId)) return clone(stagedCol.get(docId)!);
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
          queryDocs: async (col, filters, maxDocs = 1000) => db.queryDocs!(col, filters, '', maxDocs),
          listDocs: async (col, maxDocs = 1000) => db.listDocs(col, '', maxDocs),
          addDoc: async (col, data) => {
            const id = `tx_${autoId++}`;
            await tx.setDoc(col, id, { ...data, id });
            return id;
          },
          findInvitationByCode: async () => null,
        };

        const result = await fn(tx);
        for (const [col, stagedCol] of staged.entries()) {
          const targetCol = ensureCol(col);
          for (const [docId, docData] of stagedCol.entries()) {
            targetCol.set(docId, clone(docData));
          }
        }
        return result;
      });
      txQueue = next.catch(() => {});
      return next;
    },
  };

  return {
    db,
    store,
    getCollection(col: string) {
      return Array.from(ensureCol(col).values()).map((d) => clone(d));
    },
  };
}

function buildBaselineSeed() {
  return {
    academicCalendarSettings: {
      default: {
        id: 'default',
        semesterStartDate: '2026-09-01',
        semesterEndDate: '2027-01-31',
        workingDays: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'],
      },
    },
    academicCalendar: {},
    sections: {
      sec_a: {
        id: 'sec_a',
        classId: 'cls_bscs_5',
        className: 'BSCS 5th Semester',
        sectionName: 'Section A',
        label: 'BSCS 5th Semester — Section A',
      },
      sec_b: {
        id: 'sec_b',
        classId: 'cls_bscs_5',
        className: 'BSCS 5th Semester',
        sectionName: 'Section B',
        label: 'BSCS 5th Semester — Section B',
      },
    },
    users: {
      'admin-1': {
        uid: 'admin-1',
        email: 'hasnainbuilds724656@gmail.com',
        name: 'Master Admin',
        role: 'master_admin',
        roles: ['master_admin'],
        status: 'active',
      },
      'student-a': {
        uid: 'student-a',
        email: 'student.a@awkum.edu.pk',
        name: 'Student A',
        role: 'student',
        roles: ['student'],
        sectionId: 'sec_a',
        assignedClass: 'BSCS 5th Semester — Section A',
        status: 'active',
        notificationPreferences: { enabled: true, scheduleReminders: true },
      },
      'student-b': {
        uid: 'student-b',
        email: 'student.b@awkum.edu.pk',
        name: 'Student B',
        role: 'student',
        roles: ['student'],
        sectionId: 'sec_b',
        assignedClass: 'BSCS 5th Semester — Section B',
        status: 'active',
        notificationPreferences: { enabled: true, scheduleReminders: true },
      },
      'teacher-a': {
        uid: 'teacher-a',
        email: 'teacher.a@awkum.edu.pk',
        name: 'Dr. Khan',
        role: 'teacher',
        roles: ['teacher'],
        teacherStatus: 'active',
        status: 'active',
        notificationPreferences: { enabled: true, scheduleReminders: true },
      },
    },
    admins: {
      'admin-1': { uid: 'admin-1', email: 'hasnainbuilds724656@gmail.com', role: 'master_admin', status: 'active' },
    },
    studentEnrollments: {
      enr_a: {
        id: 'enr_a',
        studentUid: 'student-a',
        sectionId: 'sec_a',
        assignedClass: 'BSCS 5th Semester — Section A',
        status: 'active',
      },
      enr_b: {
        id: 'enr_b',
        studentUid: 'student-b',
        sectionId: 'sec_b',
        assignedClass: 'BSCS 5th Semester — Section B',
        status: 'active',
      },
    },
    subjectTeacherAssignments: {
      assign_a1: {
        id: 'assign_a1',
        teacherUid: 'teacher-a',
        teacherEmail: 'teacher.a@awkum.edu.pk',
        subjectId: 'sub_ai',
        subjectCode: 'CS-501',
        subjectName: 'Artificial Intelligence',
        sectionId: 'sec_a',
        assignedClass: 'BSCS 5th Semester — Section A',
        status: 'active',
      },
    },
    pushSubscriptions: {
      sub_student_a: {
        id: 'sub_student_a',
        uid: 'student-a',
        userId: 'student-a',
        isActive: true,
        subscription: {
          endpoint: 'https://fcm.googleapis.com/fcm/send/device-student-a',
          expirationTime: null,
          keys: { p256dh: 'p256dh-key-a', auth: 'auth-key-a' },
        },
        preferences: { enabled: true, scheduleReminders: true },
      },
      sub_student_b: {
        id: 'sub_student_b',
        uid: 'student-b',
        userId: 'student-b',
        isActive: true,
        subscription: {
          endpoint: 'https://fcm.googleapis.com/fcm/send/device-student-b',
          expirationTime: null,
          keys: { p256dh: 'p256dh-key-b', auth: 'auth-key-b' },
        },
        preferences: { enabled: true, scheduleReminders: true },
      },
      sub_teacher_a: {
        id: 'sub_teacher_a',
        uid: 'teacher-a',
        userId: 'teacher-a',
        isActive: true,
        subscription: {
          endpoint: 'https://fcm.googleapis.com/fcm/send/device-teacher-a',
          expirationTime: null,
          keys: { p256dh: 'p256dh-key-ta', auth: 'auth-key-ta' },
        },
        preferences: { enabled: true, scheduleReminders: true },
      },
    },
    schedules: {
      schedule_bscs_5th_semester___section_a: {
        id: 'schedule_bscs_5th_semester___section_a',
        classId: 'BSCS 5th Semester — Section A',
        status: 'published',
        items: [
          {
            id: 'mon_a1',
            day: 'Mon',
            startTime: '09:00',
            endTime: '10:30',
            subjectId: 'sub_ai',
            subjectName: 'Artificial Intelligence',
            subjectCode: 'CS-501',
            room: 'Room 101',
            teacherUid: 'teacher-a',
            teacherEmail: 'teacher.a@awkum.edu.pk',
            teacherName: 'Dr. Khan',
          },
          {
            id: 'mon_a2',
            day: 'Mon',
            startTime: '11:00',
            endTime: '12:30',
            subjectId: 'sub_cn',
            subjectName: 'Computer Networks',
            subjectCode: 'CS-503',
            room: 'Room 104',
            teacherUid: 'teacher-a',
            teacherEmail: 'teacher.a@awkum.edu.pk',
            teacherName: 'Dr. Khan',
          },
        ],
      },
      schedule_bscs_5th_semester___section_b: {
        id: 'schedule_bscs_5th_semester___section_b',
        classId: 'BSCS 5th Semester — Section B',
        status: 'published',
        items: [
          {
            id: 'mon_b1',
            day: 'Mon',
            startTime: '10:00',
            endTime: '11:30',
            subjectId: 'sub_cc',
            subjectName: 'Compiler Construction',
            subjectCode: 'CS-502',
            room: 'Room 202',
            teacherName: 'Dr. Tariq',
          },
        ],
      },
    },
  };
}

async function withTestApp(
  opts: {
    db: PushDbAdapter;
    getNow: () => number;
    verifyCaller?: () => Promise<InvitationVerifiedCaller | null>;
    pushSend: PushSendFn;
    retryBaseDelayMs?: number;
  },
  fn: (baseUrl: string) => Promise<void>
) {
  const app = await createServerApp({
    skipVite: true,
    skipBackgroundScheduler: true,
    notificationDbOverride: opts.db,
    notificationNowOverride: opts.getNow,
    notificationHasAdminDbOverride: true,
    notificationIsProduction: false,
    notificationRequireHttps: false,
    notificationCronSecret: TEST_CRON_SECRET,
    notificationSchedulerAuthMode: 'secret',
    notificationRetryBaseDelayMs: opts.retryBaseDelayMs ?? 1_000,
    verifyCallerOverride: opts.verifyCaller,
    pushSendOverride: opts.pushSend,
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

async function postJson(url: string, headers: Record<string, string>, body?: any) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body ?? {}),
  });
  const json = await res.json();
  return { status: res.status, json };
}

test('Scenario 1 & 2: Missed 7:30 AM morning alert resuming at 8:30 AM (9:00 AM first class) dispatches ONE combined notification without confusing duplicates', async () => {
  const mem = createTransactionalMemoryDb(buildBaselineSeed());
  let currentNowMs = pktMs(MON, '08:30');
  const sentPushes: Array<{ endpoint: string; title: string; body: string; eventId: string }> = [];

  await withTestApp(
    {
      db: mem.db,
      getNow: () => currentNowMs,
      verifyCaller: async () => ({
        uid: 'admin-1',
        email: 'hasnainbuilds724656@gmail.com',
        emailVerified: true,
        idToken: 'adm-tok',
      }),
      pushSend: async (sub, payload) => {
        const parsed = JSON.parse(payload);
        sentPushes.push({
          endpoint: sub.endpoint,
          title: parsed.title,
          body: parsed.body,
          eventId: parsed.eventId,
        });
        return { statusCode: 201 };
      },
    },
    async (baseUrl) => {
      // Pre-check via Admin Dry-Run Simulator at 08:30 AM (no prior 7:30 AM logs)
      const simRes = await postJson(
        `${baseUrl}/api/notifications/scheduler/simulate`,
        { Authorization: 'Bearer adm-tok' },
        { date: MON, time: '08:30' }
      );
      assert.equal(simRes.status, 200);
      assert.equal(simRes.json.dryRun, true);
      assert.equal(sentPushes.length, 0);
      assert.equal(mem.getCollection('notificationSchedulerLog').length, 0);

      const simSecA = simRes.json.sections.find((s: any) => s.classId.includes('Section A'));
      const simSecB = simRes.json.sections.find((s: any) => s.classId.includes('Section B'));
      assert.equal(simSecA.combinedWindowActive, true);
      assert.deepEqual(simSecA.dueJobTypes, ['section_combined']);
      assert.equal(simSecB.combinedWindowActive, false);
      assert.deepEqual(simSecB.dueJobTypes, ['section_morning']);

      // Scheduler resumes at 08:30 AM PKT after missing 07:30 AM window
      const tick830 = await postJson(`${baseUrl}/api/notifications/scheduler/tick`, {
        'X-Cron-Secret': TEST_CRON_SECRET,
      });
      assert.equal(tick830.status, 200);
      assert.equal(tick830.json.karachiTime, '08:30');
      assert.equal(tick830.json.combinedAlertsTriggered, 1); // Section A combined
      assert.equal(tick830.json.morningAlertsTriggered, 1); // Section B morning catch-up
      assert.equal(tick830.json.pre30AlertsTriggered, 0); // Section A T-30m merged into combined
      assert.equal(tick830.json.teacherCombinedAlertsTriggered, 1); // Teacher A combined
      assert.equal(tick830.json.teacherMorningAlertsTriggered, 0);
      assert.equal(tick830.json.teacherPre30AlertsTriggered, 0);
      assert.equal(tick830.json.pushAcceptedByService, 3); // 1 student-a, 1 student-b, 1 teacher-a

      // Student A receives strictly ONE combined push (not 2 separate morning + T-30m pushes)
      const stuAPushes = sentPushes.filter((p) => p.endpoint.includes('device-student-a'));
      assert.equal(stuAPushes.length, 1);
      assert.match(stuAPushes[0].title, /2 classes today.*Starts in 30m/i);
      assert.match(stuAPushes[0].body, /First class starts in 30m:.*CS-501 Artificial Intelligence.*09:00 AM/i);

      // Teacher A receives strictly ONE combined push
      const tchAPushes = sentPushes.filter((p) => p.endpoint.includes('device-teacher-a'));
      assert.equal(tchAPushes.length, 1);
      assert.match(tchAPushes[0].title, /Today's Teaching Schedule.*Starts in 30m/i);
      assert.match(tchAPushes[0].body, /2 classes today.*First in 30m:.*CS-501 Artificial Intelligence.*09:00 AM/i);

      // Student B (10:00 AM first class) receives morning summary at 08:30 AM
      const stuBPushes830 = sentPushes.filter((p) => p.endpoint.includes('device-student-b'));
      assert.equal(stuBPushes830.length, 1);
      assert.match(stuBPushes830[0].title, /1 class today/i);

      // Verify exact notificationSchedulerLog records after 08:30 AM catch-up tick (7 docs total)
      const logs830 = mem.getCollection('notificationSchedulerLog');
      assert.equal(logs830.length, 7);
      assert.ok(logs830.every((l) => l.status === 'accepted_by_push_service'));
      const secACombined = logs830.find((l) => l.jobType === 'morning_and_pre_30m_combined');
      const secAMorning = logs830.find(
        (l) => l.jobType === 'morning_summary' && String(l.classId).includes('Section A')
      );
      const secAPre30 = logs830.find(
        (l) => l.jobType === 'pre_30m_first_class' && String(l.classId).includes('Section A')
      );
      assert.ok(secACombined);
      assert.equal(secAMorning?.coveredByCombinedKey, secACombined.id);
      assert.equal(secAPre30?.coveredByCombinedKey, secACombined.id);

      // At 09:30 AM PKT: Section B independently receives its T-30m reminder; Section A & Teacher A get 0 pushes
      currentNowMs = pktMs(MON, '09:30');
      const tick930 = await postJson(`${baseUrl}/api/notifications/scheduler/tick`, {
        'X-Cron-Secret': TEST_CRON_SECRET,
      });
      assert.equal(tick930.status, 200);
      assert.equal(tick930.json.pre30AlertsTriggered, 1);
      assert.equal(tick930.json.morningAlertsTriggered, 0);
      assert.equal(tick930.json.combinedAlertsTriggered, 0);
      assert.equal(tick930.json.pushAcceptedByService, 1);

      assert.equal(sentPushes.filter((p) => p.endpoint.includes('device-student-a')).length, 1);
      assert.equal(sentPushes.filter((p) => p.endpoint.includes('device-teacher-a')).length, 1);
      assert.equal(sentPushes.filter((p) => p.endpoint.includes('device-student-b')).length, 2);

      // Final scheduled job records across 08:30 + 09:30 ticks: 8 total, all accepted_by_push_service
      const finalLogs = mem.getCollection('notificationSchedulerLog');
      assert.equal(finalLogs.length, 8);
      assert.ok(finalLogs.every((l) => l.status === 'accepted_by_push_service'));
    }
  );
});

test('Scenario 3: Morning alert already accepted at 7:30 AM -> 8:30 AM T-30m reminder still fires independently without combined duplication', async () => {
  const mem = createTransactionalMemoryDb(buildBaselineSeed());
  let currentNowMs = pktMs(MON, '07:30');
  const sentPushes: Array<{ endpoint: string; title: string; body: string }> = [];

  await withTestApp(
    {
      db: mem.db,
      getNow: () => currentNowMs,
      pushSend: async (sub, payload) => {
        const parsed = JSON.parse(payload);
        sentPushes.push({ endpoint: sub.endpoint, title: parsed.title, body: parsed.body });
        return { statusCode: 201 };
      },
    },
    async (baseUrl) => {
      // Tick 1: 07:30 AM PKT -> morning summaries accepted for Section A, Section B, Teacher A
      const tick730 = await postJson(`${baseUrl}/api/notifications/scheduler/tick`, {
        'X-Cron-Secret': TEST_CRON_SECRET,
      });
      assert.equal(tick730.status, 200);
      assert.equal(tick730.json.morningAlertsTriggered, 2);
      assert.equal(tick730.json.teacherMorningAlertsTriggered, 1);
      assert.equal(tick730.json.combinedAlertsTriggered, 0);
      assert.equal(tick730.json.pre30AlertsTriggered, 0);
      assert.equal(tick730.json.pushAcceptedByService, 3);

      // Tick 2: 08:30 AM PKT -> standalone T-30m fires for Section A + Teacher A (NOT combined, NO duplicate morning)
      currentNowMs = pktMs(MON, '08:30');
      const tick830 = await postJson(`${baseUrl}/api/notifications/scheduler/tick`, {
        'X-Cron-Secret': TEST_CRON_SECRET,
      });
      assert.equal(tick830.status, 200);
      assert.equal(tick830.json.morningAlertsTriggered, 0);
      assert.equal(tick830.json.combinedAlertsTriggered, 0);
      assert.equal(tick830.json.pre30AlertsTriggered, 1);
      assert.equal(tick830.json.teacherMorningAlertsTriggered, 0);
      assert.equal(tick830.json.teacherCombinedAlertsTriggered, 0);
      assert.equal(tick830.json.teacherPre30AlertsTriggered, 1);
      assert.equal(tick830.json.pushAcceptedByService, 2);

      // Tick 3: 08:35 AM PKT -> zero duplicates
      currentNowMs = pktMs(MON, '08:35');
      const tick835 = await postJson(`${baseUrl}/api/notifications/scheduler/tick`, {
        'X-Cron-Secret': TEST_CRON_SECRET,
      });
      assert.equal(tick835.status, 200);
      assert.equal(tick835.json.pushAcceptedByService, 0);
      assert.equal(tick835.json.jobsClaimed, 0);

      // Verify exact counts & records
      const stuAPushes = sentPushes.filter((p) => p.endpoint.includes('device-student-a'));
      const tchAPushes = sentPushes.filter((p) => p.endpoint.includes('device-teacher-a'));
      const stuBPushes = sentPushes.filter((p) => p.endpoint.includes('device-student-b'));
      assert.equal(stuAPushes.length, 2); // 1 morning + 1 standalone T-30m
      assert.equal(tchAPushes.length, 2); // 1 morning + 1 standalone T-30m
      assert.equal(stuBPushes.length, 1); // 1 morning only (T-30m is at 9:30 AM)
      assert.match(stuAPushes[1].title, /Starts in 30m.*CS-501 Artificial Intelligence/i);
      assert.match(tchAPushes[1].title, /CS-501 Artificial Intelligence in 30 min/i);

      const logs = mem.getCollection('notificationSchedulerLog');
      assert.equal(logs.length, 5); // 2 section morning + 1 teacher morning + 1 section pre30 + 1 teacher pre30
      assert.equal(
        logs.filter((l) => l.jobType.includes('combined')).length,
        0
      );
      assert.ok(logs.every((l) => l.status === 'accepted_by_push_service'));
    }
  );
});

test('Scenario 4: Same-day CR timetable edit moving first class into morning reminder window (09:00 -> 08:00 AM) still dispatches standalone T-30m', async () => {
  const mem = createTransactionalMemoryDb(buildBaselineSeed());
  let currentNowMs = pktMs(MON, '07:30');
  const sentPushes: Array<{ endpoint: string; title: string; body: string }> = [];

  await withTestApp(
    {
      db: mem.db,
      getNow: () => currentNowMs,
      pushSend: async (sub, payload) => {
        const parsed = JSON.parse(payload);
        sentPushes.push({ endpoint: sub.endpoint, title: parsed.title, body: parsed.body });
        return { statusCode: 201 };
      },
    },
    async (baseUrl) => {
      // 07:30 AM: Morning summary sent while first class is still 09:00 AM
      const tick730 = await postJson(`${baseUrl}/api/notifications/scheduler/tick`, {
        'X-Cron-Secret': TEST_CRON_SECRET,
      });
      assert.equal(tick730.status, 200);
      assert.equal(tick730.json.morningAlertsTriggered, 2);
      assert.equal(tick730.json.teacherMorningAlertsTriggered, 1);
      assert.equal(tick730.json.pushAcceptedByService, 3);

      // 07:40 AM: CR moves Section A first class from 09:00 AM to 08:00 AM (T-30m trigger = 07:30 AM)
      const secASched = await mem.db.getDoc('schedules', 'schedule_bscs_5th_semester___section_a', '');
      assert.ok(secASched);
      secASched.items[0].startTime = '08:00';
      secASched.items[0].endTime = '09:30';
      await mem.db.setDoc('schedules', 'schedule_bscs_5th_semester___section_a', secASched, '');

      // 07:42 AM: Next tick runs inside morning + T-30m overlap -> standalone T-30m MUST fire (not suppressed!)
      currentNowMs = pktMs(MON, '07:42');
      const tick742 = await postJson(`${baseUrl}/api/notifications/scheduler/tick`, {
        'X-Cron-Secret': TEST_CRON_SECRET,
      });
      assert.equal(tick742.status, 200);
      assert.equal(tick742.json.combinedAlertsTriggered, 0);
      assert.equal(tick742.json.teacherCombinedAlertsTriggered, 0);
      assert.equal(tick742.json.morningAlertsTriggered, 0);
      assert.equal(tick742.json.teacherMorningAlertsTriggered, 0);
      assert.equal(tick742.json.pre30AlertsTriggered, 1);
      assert.equal(tick742.json.teacherPre30AlertsTriggered, 1);
      assert.equal(tick742.json.pushAcceptedByService, 2);

      // 07:45 AM: Retry tick produces 0 duplicates
      currentNowMs = pktMs(MON, '07:45');
      const tick745 = await postJson(`${baseUrl}/api/notifications/scheduler/tick`, {
        'X-Cron-Secret': TEST_CRON_SECRET,
      });
      assert.equal(tick745.status, 200);
      assert.equal(tick745.json.pushAcceptedByService, 0);

      assert.equal(sentPushes.length, 5); // 3 morning + 2 standalone T-30m
      const stuAPushes = sentPushes.filter((p) => p.endpoint.includes('device-student-a'));
      assert.equal(stuAPushes.length, 2);
      assert.match(stuAPushes[1].title, /Starts in 30m.*CS-501 Artificial Intelligence/i);
      assert.match(stuAPushes[1].body, /08:00 AM/i);

      const logs = mem.getCollection('notificationSchedulerLog');
      assert.equal(logs.length, 5);
      assert.equal(logs.filter((l) => l.jobType.includes('combined')).length, 0);
      assert.ok(logs.every((l) => l.status === 'accepted_by_push_service'));
    }
  );
});

test('Scenario 5: Concurrent catch-up ticks, repeated retries, post-start ticks, and transient failure recovery preserve strict idempotency', async () => {
  // Part A: Concurrent & repeated 08:30 AM catch-up ticks (only Section A + Teacher A for exact counts)
  const seed = buildBaselineSeed();
  delete (seed.schedules as any).schedule_bscs_5th_semester___section_b;

  const mem = createTransactionalMemoryDb(seed);
  let currentNowMs = pktMs(MON, '08:30');
  const sentPushes: Array<{ endpoint: string; title: string }> = [];

  await withTestApp(
    {
      db: mem.db,
      getNow: () => currentNowMs,
      pushSend: async (sub, payload) => {
        // Introduce small async delay so both concurrent requests truly race
        await new Promise((r) => setTimeout(r, 15));
        sentPushes.push({ endpoint: sub.endpoint, title: JSON.parse(payload).title });
        return { statusCode: 201 };
      },
    },
    async (baseUrl) => {
      // Fire 2 simultaneous catch-up ticks at 08:30 AM PKT
      const [r1, r2] = await Promise.all([
        postJson(`${baseUrl}/api/notifications/scheduler/tick`, { 'X-Cron-Secret': TEST_CRON_SECRET }),
        postJson(`${baseUrl}/api/notifications/scheduler/tick`, { 'X-Cron-Secret': TEST_CRON_SECRET }),
      ]);
      assert.equal(r1.status, 200);
      assert.equal(r2.status, 200);

      assert.equal(r1.json.combinedAlertsTriggered + r2.json.combinedAlertsTriggered, 1);
      assert.equal(r1.json.teacherCombinedAlertsTriggered + r2.json.teacherCombinedAlertsTriggered, 1);
      assert.equal(r1.json.morningAlertsTriggered + r2.json.morningAlertsTriggered, 0);
      assert.equal(r1.json.pre30AlertsTriggered + r2.json.pre30AlertsTriggered, 0);
      assert.equal(r1.json.pushAcceptedByService + r2.json.pushAcceptedByService, 2);

      // Retries at 08:30 AM, 08:35 AM (still in T-30m), and 09:05 AM (after class start, morning window still open)
      for (const hhmm of ['08:30', '08:35', '09:05']) {
        currentNowMs = pktMs(MON, hhmm);
        const retry = await postJson(`${baseUrl}/api/notifications/scheduler/tick`, {
          'X-Cron-Secret': TEST_CRON_SECRET,
        });
        assert.equal(retry.status, 200);
        assert.equal(retry.json.pushAcceptedByService, 0);
        assert.equal(retry.json.jobsClaimed, 0);
      }

      // Strictly 2 total pushes (1 student-a combined + 1 teacher-a combined)
      assert.equal(sentPushes.length, 2);
      const logs = mem.getCollection('notificationSchedulerLog');
      assert.equal(logs.length, 6); // 3 section combined/morning/pre30 + 3 teacher combined/morning/pre30
      assert.ok(logs.every((l) => l.status === 'accepted_by_push_service'));
      const deliveryLogs = mem.getCollection('notificationLogs');
      assert.equal(deliveryLogs.length, 2);
      assert.ok(deliveryLogs.every((l) => l.status === 'accepted_by_push_service'));
    }
  );

  // Part B: Transient HTTP 500 failure on initial 08:30 AM catch-up tick -> clean retry recovery without duplicating already-succeeded device
  const memRetry = createTransactionalMemoryDb(seed);
  let retryNowMs = pktMs(MON, '08:30');
  let failStudentAOnce = true;
  const retryPushes: Array<{ endpoint: string; outcome: 'ok' | 'fail' }> = [];

  await withTestApp(
    {
      db: memRetry.db,
      getNow: () => retryNowMs,
      retryBaseDelayMs: 1_000,
      pushSend: async (sub) => {
        if (sub.endpoint.includes('device-student-a') && failStudentAOnce) {
          failStudentAOnce = false;
          retryPushes.push({ endpoint: sub.endpoint, outcome: 'fail' });
          throw Object.assign(new Error('Transient push gateway 500'), { statusCode: 500 });
        }
        retryPushes.push({ endpoint: sub.endpoint, outcome: 'ok' });
        return { statusCode: 201 };
      },
    },
    async (baseUrl) => {
      // Initial catch-up tick at 08:30 AM: teacher succeeds, student-a fails once -> section combined marked 'failed' for retry
      const firstAttempt = await postJson(`${baseUrl}/api/notifications/scheduler/tick`, {
        'X-Cron-Secret': TEST_CRON_SECRET,
      });
      assert.equal(firstAttempt.status, 200);
      assert.equal(firstAttempt.json.status, undefined);
      assert.equal(firstAttempt.json.teacherCombinedAlertsTriggered, 1);
      assert.equal(firstAttempt.json.combinedAlertsTriggered, 0);
      assert.equal(firstAttempt.json.pushAcceptedByService, 1);
      assert.equal(firstAttempt.json.pushFailed, 1);
      assert.equal(firstAttempt.json.pendingCount, 1);

      const midLogs = memRetry.getCollection('notificationSchedulerLog');
      const midCombined = midLogs.find((l) => l.jobType === 'morning_and_pre_30m_combined');
      assert.equal(midCombined?.status, 'failed');
      assert.equal(midCombined?.retryCount, 1);

      // Advance past retry backoff to 08:32 AM -> retries ONLY failed section combined; teacher is NOT duplicated
      retryNowMs = pktMs(MON, '08:32');
      const retryAttempt = await postJson(`${baseUrl}/api/notifications/scheduler/tick`, {
        'X-Cron-Secret': TEST_CRON_SECRET,
      });
      assert.equal(retryAttempt.status, 200);
      assert.equal(retryAttempt.json.combinedAlertsTriggered, 1);
      assert.equal(retryAttempt.json.teacherCombinedAlertsTriggered, 0);
      assert.equal(retryAttempt.json.jobsRetried, 1);
      assert.equal(retryAttempt.json.pushAcceptedByService, 1);
      assert.equal(retryAttempt.json.pushFailed, 0);

      // Subsequent tick at 08:35 AM -> 0 pushes
      retryNowMs = pktMs(MON, '08:35');
      const postRetry = await postJson(`${baseUrl}/api/notifications/scheduler/tick`, {
        'X-Cron-Secret': TEST_CRON_SECRET,
      });
      assert.equal(postRetry.status, 200);
      assert.equal(postRetry.json.pushAcceptedByService, 0);

      // Total Web Push attempts: 3 (1 failed student-a + 1 ok teacher-a + 1 ok student-a retry); 2 accepted total
      assert.equal(retryPushes.filter((p) => p.outcome === 'fail').length, 1);
      assert.equal(retryPushes.filter((p) => p.outcome === 'ok').length, 2);
      assert.equal(
        retryPushes.filter((p) => p.endpoint.includes('device-teacher-a')).length,
        1
      );

      const finalRetryLogs = memRetry.getCollection('notificationSchedulerLog');
      assert.equal(finalRetryLogs.length, 6);
      assert.ok(finalRetryLogs.every((l) => l.status === 'accepted_by_push_service'));
    }
  );
});
