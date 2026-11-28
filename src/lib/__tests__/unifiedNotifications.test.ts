import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { createServerApp } from '../../../server';
import type {
  FirestoreFieldFilter,
  InvitationVerifiedCaller,
  TeacherInvitationTxContext,
} from '../../server/teacherInvitationHandler';
import type { PushDbAdapter } from '../../server/pushNotificationHandler';
import {
  evaluateSectionScheduleAlertWindows,
  formatAnnouncementMinimalPayload,
  formatAssignmentMinimalPayload,
  formatMarksMinimalPayload,
  formatTimetableMinimalPayload,
} from '../notificationPolicy';
import type { RecurringSchedule, ScheduleOverrideItem } from '../scheduleEngine';

function clone<T>(val: T): T {
  return JSON.parse(JSON.stringify(val));
}

function karachiIsoMs(dateStr: string, hhmm: string): number {
  return new Date(`${dateStr}T${hhmm}:00+05:00`).getTime();
}

function createInMemoryPushDb(seed: Record<string, Record<string, Record<string, any>>> = {}) {
  const store = new Map<string, Map<string, Record<string, any>>>();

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

  let autoCounter = 1;

  const filterList = (
    col: string,
    filters: FirestoreFieldFilter[],
    maxDocs = 1000
  ): Array<{ id: string; data: Record<string, any> }> => {
    const m = ensureCol(col);
    const out: Array<{ id: string; data: Record<string, any> }> = [];
    for (const [id, data] of m.entries()) {
      const matches = filters.every((f) => {
        const actual = data[f.field];
        const op = f.op || 'EQUAL';
        if (op === 'EQUAL') return actual === f.value;
        if (op === 'NOT_EQUAL') return actual !== f.value;
        if (op === 'IN' && Array.isArray(f.value)) return f.value.includes(actual);
        return true;
      });
      if (matches) {
        out.push({ id, data: clone(data) });
        if (out.length >= maxDocs) break;
      }
    }
    return out;
  };

  const makeTxContext = (
    snapshotStore: Map<string, Map<string, Record<string, any>>>
  ): TeacherInvitationTxContext => {
    const ensureSnapCol = (col: string) => {
      let m = snapshotStore.get(col);
      if (!m) {
        m = new Map();
        snapshotStore.set(col, m);
      }
      return m;
    };

    return {
      getDoc: async (col, docId) => {
        const val = ensureSnapCol(col).get(docId);
        return val ? clone(val) : null;
      },
      setDoc: async (col, docId, data) => {
        ensureSnapCol(col).set(docId, clone({ ...data, id: data.id || docId }));
      },
      patchDoc: async (col, docId, data) => {
        const m = ensureSnapCol(col);
        const cur = m.get(docId) || {};
        m.set(docId, clone({ ...cur, ...data, id: docId }));
      },
      listDocs: async (col, maxDocs = 1000) => {
        const m = ensureSnapCol(col);
        const out: Array<{ id: string; data: Record<string, any> }> = [];
        for (const [id, data] of m.entries()) {
          out.push({ id, data: clone(data) });
          if (out.length >= maxDocs) break;
        }
        return out;
      },
      queryDocs: async (col, filters, maxDocs = 1000) => {
        const m = ensureSnapCol(col);
        const out: Array<{ id: string; data: Record<string, any> }> = [];
        for (const [id, data] of m.entries()) {
          const matches = filters.every((f) => {
            const actual = data[f.field];
            const op = f.op || 'EQUAL';
            if (op === 'EQUAL') return actual === f.value;
            if (op === 'NOT_EQUAL') return actual !== f.value;
            if (op === 'IN' && Array.isArray(f.value)) return f.value.includes(actual);
            return true;
          });
          if (matches) {
            out.push({ id, data: clone(data) });
            if (out.length >= maxDocs) break;
          }
        }
        return out;
      },
      addDoc: async (col, data) => {
        const id = `auto_${autoCounter++}`;
        ensureSnapCol(col).set(id, clone({ ...data, id }));
        return id;
      },
      findInvitationByCode: async () => null,
    };
  };

  const adapter: PushDbAdapter = {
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
      const m = ensureCol(col);
      const out: Array<{ id: string; data: Record<string, any> }> = [];
      for (const [id, data] of m.entries()) {
        out.push({ id, data: clone(data) });
        if (out.length >= maxDocs) break;
      }
      return out;
    },
    queryDocs: async (col, filters, _token, maxDocs = 1000) => filterList(col, filters, maxDocs),
    addDoc: async (col, data) => {
      const id = `auto_${autoCounter++}`;
      ensureCol(col).set(id, clone({ ...data, id }));
      return id;
    },
    deleteDoc: async (col, docId) => {
      ensureCol(col).delete(docId);
    },
    findInvitationByCode: async () => null,
    runTransaction: async (_token, fn) => {
      const snap = new Map<string, Map<string, Record<string, any>>>();
      for (const [col, m] of store.entries()) {
        const cm = new Map<string, Record<string, any>>();
        for (const [id, d] of m.entries()) cm.set(id, clone(d));
        snap.set(col, cm);
      }
      const res = await fn(makeTxContext(snap));
      store.clear();
      for (const [col, m] of snap.entries()) store.set(col, m);
      return res;
    },
  };

  return {
    adapter,
    getAll: (col: string) =>
      Array.from(ensureCol(col).entries()).map(([id, data]) => ({ id, data: clone(data) })),
    getOne: (col: string, id: string) => {
      const v = ensureCol(col).get(id);
      return v ? clone(v) : null;
    },
  };
}

// 2026-11-23 is a Monday in Asia/Karachi
const MONDAY_DATE = '2026-11-23';

function buildUnifiedSeed() {
  return {
    academicClasses: {
      cls_bsse: { id: 'cls_bsse', name: 'BSSE', status: 'active' },
    },
    sections: {
      sec_bsse_a: {
        id: 'sec_bsse_a',
        classId: 'cls_bsse',
        className: 'BSSE',
        name: 'A',
        displayName: 'BSSE - Section A',
        status: 'active',
      },
      sec_bsse_b: {
        id: 'sec_bsse_b',
        classId: 'cls_bsse',
        className: 'BSSE',
        name: 'B',
        displayName: 'BSSE - Section B',
        status: 'active',
      },
    },
    subjects: {
      off_bsse_b_pf101: {
        id: 'off_bsse_b_pf101',
        name: 'Programming Fundamentals',
        code: 'PF101',
        classId: 'cls_bsse',
        className: 'BSSE',
        sectionId: 'sec_bsse_b',
        sectionName: 'B',
        assignedClass: 'BSSE - Section B',
        teacherUid: 'teacher_1',
        teacherEmail: 'dr.ahmad@awkum.edu.pk',
        status: 'active',
      },
      off_bsse_b_ds201: {
        id: 'off_bsse_b_ds201',
        name: 'Data Structures',
        code: 'DS201',
        classId: 'cls_bsse',
        className: 'BSSE',
        sectionId: 'sec_bsse_b',
        sectionName: 'B',
        assignedClass: 'BSSE - Section B',
        teacherUid: 'teacher_2',
        teacherEmail: 'prof.sana@awkum.edu.pk',
        status: 'active',
      },
    },
    users: {
      admin_1: {
        uid: 'admin_1',
        email: 'hasnainbuilds724656@gmail.com',
        name: 'Master Admin',
        role: 'admin',
        roles: ['admin'],
        status: 'active',
      },
      teacher_1: {
        uid: 'teacher_1',
        email: 'dr.ahmad@awkum.edu.pk',
        name: 'Dr. Ahmad Khan',
        role: 'teacher',
        roles: ['teacher'],
        teacherStatus: 'active',
        assignedSubjects: ['off_bsse_b_pf101'],
        status: 'active',
      },
      teacher_2: {
        uid: 'teacher_2',
        email: 'prof.sana@awkum.edu.pk',
        name: 'Prof. Sana Tariq',
        role: 'teacher',
        roles: ['teacher'],
        teacherStatus: 'active',
        assignedSubjects: ['off_bsse_b_ds201'],
        status: 'active',
      },
      student_a1: {
        uid: 'student_a1',
        email: 'bilal.a@awkum.edu.pk',
        name: 'Bilal Khan',
        rollNumber: 'BSSE-A-01',
        gender: 'male',
        role: 'student',
        roles: ['student'],
        classId: 'cls_bsse',
        sectionId: 'sec_bsse_a',
        assignedClass: 'BSSE - Section A',
        status: 'active',
      },
      student_b_m1: {
        uid: 'student_b_m1',
        email: 'usman.b@awkum.edu.pk',
        name: 'Usman Ali',
        rollNumber: 'BSSE-B-01',
        gender: 'male',
        role: 'student',
        roles: ['student'],
        classId: 'cls_bsse',
        sectionId: 'sec_bsse_b',
        assignedClass: 'BSSE - Section B',
        status: 'active',
      },
      student_b_m2: {
        uid: 'student_b_m2',
        email: 'hamza.b@awkum.edu.pk',
        name: 'Hamza Tariq',
        rollNumber: 'BSSE-B-02',
        gender: 'male',
        role: 'student',
        roles: ['student'],
        classId: 'cls_bsse',
        sectionId: 'sec_bsse_b',
        assignedClass: 'BSSE - Section B',
        status: 'active',
      },
      cr_b: {
        uid: 'cr_b',
        email: 'saad.cr@awkum.edu.pk',
        name: 'Saad Ullah',
        rollNumber: 'BSSE-B-03',
        gender: 'male',
        role: 'cr',
        roles: ['student', 'cr'],
        isCR: true,
        crStatus: 'active',
        classId: 'cls_bsse',
        sectionId: 'sec_bsse_b',
        assignedClass: 'BSSE - Section B',
        status: 'active',
      },
      gr_b: {
        uid: 'gr_b',
        email: 'ayesha.gr@awkum.edu.pk',
        name: 'Ayesha Noor',
        rollNumber: 'BSSE-B-04',
        gender: 'female',
        role: 'gr',
        roles: ['student', 'gr'],
        isGR: true,
        grStatus: 'active',
        classId: 'cls_bsse',
        sectionId: 'sec_bsse_b',
        assignedClass: 'BSSE - Section B',
        status: 'active',
      },
      student_b_f1: {
        uid: 'student_b_f1',
        email: 'hira.b@awkum.edu.pk',
        name: 'Hira Bibi',
        rollNumber: 'BSSE-B-05',
        gender: 'female',
        role: 'student',
        roles: ['student'],
        classId: 'cls_bsse',
        sectionId: 'sec_bsse_b',
        assignedClass: 'BSSE - Section B',
        status: 'active',
      },
    },
    studentEnrollments: {
      enr_a1: {
        id: 'enr_a1',
        uid: 'student_a1',
        studentUid: 'student_a1',
        email: 'bilal.a@awkum.edu.pk',
        name: 'Bilal Khan',
        studentName: 'Bilal Khan',
        rollNumber: 'BSSE-A-01',
        studentId: 'BSSE-A-01',
        gender: 'male',
        classId: 'cls_bsse',
        className: 'BSSE',
        sectionId: 'sec_bsse_a',
        sectionName: 'A',
        assignedClass: 'BSSE - Section A',
        status: 'active',
      },
      enr_b_m1: {
        id: 'enr_b_m1',
        uid: 'student_b_m1',
        studentUid: 'student_b_m1',
        email: 'usman.b@awkum.edu.pk',
        name: 'Usman Ali',
        studentName: 'Usman Ali',
        rollNumber: 'BSSE-B-01',
        studentId: 'BSSE-B-01',
        gender: 'male',
        classId: 'cls_bsse',
        className: 'BSSE',
        sectionId: 'sec_bsse_b',
        sectionName: 'B',
        assignedClass: 'BSSE - Section B',
        status: 'active',
      },
      enr_b_m2: {
        id: 'enr_b_m2',
        uid: 'student_b_m2',
        studentUid: 'student_b_m2',
        email: 'hamza.b@awkum.edu.pk',
        name: 'Hamza Tariq',
        studentName: 'Hamza Tariq',
        rollNumber: 'BSSE-B-02',
        studentId: 'BSSE-B-02',
        gender: 'male',
        classId: 'cls_bsse',
        className: 'BSSE',
        sectionId: 'sec_bsse_b',
        sectionName: 'B',
        assignedClass: 'BSSE - Section B',
        status: 'active',
      },
      enr_cr_b: {
        id: 'enr_cr_b',
        uid: 'cr_b',
        studentUid: 'cr_b',
        email: 'saad.cr@awkum.edu.pk',
        name: 'Saad Ullah',
        studentName: 'Saad Ullah',
        rollNumber: 'BSSE-B-03',
        studentId: 'BSSE-B-03',
        gender: 'male',
        classId: 'cls_bsse',
        className: 'BSSE',
        sectionId: 'sec_bsse_b',
        sectionName: 'B',
        assignedClass: 'BSSE - Section B',
        status: 'active',
      },
      enr_gr_b: {
        id: 'enr_gr_b',
        uid: 'gr_b',
        studentUid: 'gr_b',
        email: 'ayesha.gr@awkum.edu.pk',
        name: 'Ayesha Noor',
        studentName: 'Ayesha Noor',
        rollNumber: 'BSSE-B-04',
        studentId: 'BSSE-B-04',
        gender: 'female',
        classId: 'cls_bsse',
        className: 'BSSE',
        sectionId: 'sec_bsse_b',
        sectionName: 'B',
        assignedClass: 'BSSE - Section B',
        status: 'active',
      },
      enr_b_f1: {
        id: 'enr_b_f1',
        uid: 'student_b_f1',
        studentUid: 'student_b_f1',
        email: 'hira.b@awkum.edu.pk',
        name: 'Hira Bibi',
        studentName: 'Hira Bibi',
        rollNumber: 'BSSE-B-05',
        studentId: 'BSSE-B-05',
        gender: 'female',
        classId: 'cls_bsse',
        className: 'BSSE',
        sectionId: 'sec_bsse_b',
        sectionName: 'B',
        assignedClass: 'BSSE - Section B',
        status: 'active',
      },
    },
    crAssignments: {
      cr_asg_b: {
        id: 'cr_asg_b',
        uid: 'cr_b',
        email: 'saad.cr@awkum.edu.pk',
        classId: 'cls_bsse',
        sectionId: 'sec_bsse_b',
        assignedClass: 'BSSE - Section B',
        status: 'active',
      },
    },
    grAssignments: {
      gr_asg_b: {
        id: 'gr_asg_b',
        uid: 'gr_b',
        email: 'ayesha.gr@awkum.edu.pk',
        classId: 'cls_bsse',
        sectionId: 'sec_bsse_b',
        assignedClass: 'BSSE - Section B',
        status: 'active',
      },
    },
    subjectTeacherAssignments: {
      asg_t1_b_pf: {
        id: 'asg_t1_b_pf',
        teacherUid: 'teacher_1',
        teacherEmail: 'dr.ahmad@awkum.edu.pk',
        teacherName: 'Dr. Ahmad Khan',
        subjectId: 'off_bsse_b_pf101',
        subjectName: 'Programming Fundamentals',
        subjectCode: 'PF101',
        classId: 'cls_bsse',
        className: 'BSSE',
        sectionId: 'sec_bsse_b',
        sectionName: 'B',
        assignedClass: 'BSSE - Section B',
        status: 'active',
      },
      asg_t2_b_ds: {
        id: 'asg_t2_b_ds',
        teacherUid: 'teacher_2',
        teacherEmail: 'prof.sana@awkum.edu.pk',
        teacherName: 'Prof. Sana Tariq',
        subjectId: 'off_bsse_b_ds201',
        subjectName: 'Data Structures',
        subjectCode: 'DS201',
        classId: 'cls_bsse',
        className: 'BSSE',
        sectionId: 'sec_bsse_b',
        sectionName: 'B',
        assignedClass: 'BSSE - Section B',
        status: 'active',
      },
    },
    schedules: {
      // Section A has NO Monday classes (only Tuesday)
      schedule_bsse___section_a: {
        id: 'schedule_bsse___section_a',
        classId: 'BSSE - Section A',
        sectionId: 'sec_bsse_a',
        status: 'published',
        items: [
          {
            id: 'entry_a_tue_1',
            day: 'tue',
            startTime: '09:00',
            endTime: '10:30',
            subjectId: 'off_bsse_b_pf101',
            subjectName: 'Programming Fundamentals',
            subjectCode: 'PF101',
            room: 'Room 101',
            teacherUid: 'teacher_1',
            teacherName: 'Dr. Ahmad Khan',
          },
        ],
      },
      // Section B has 2 Monday classes
      schedule_bsse___section_b: {
        id: 'schedule_bsse___section_b',
        classId: 'BSSE - Section B',
        sectionId: 'sec_bsse_b',
        status: 'published',
        items: [
          {
            id: 'entry_b_mon_1',
            day: 'mon',
            startTime: '09:00',
            endTime: '10:30',
            subjectId: 'off_bsse_b_pf101',
            subjectName: 'Programming Fundamentals',
            subjectCode: 'PF101',
            room: 'Lab 204',
            teacherUid: 'teacher_1',
            teacherName: 'Dr. Ahmad Khan',
            teacherEmail: 'dr.ahmad@awkum.edu.pk',
          },
          {
            id: 'entry_b_mon_2',
            day: 'mon',
            startTime: '11:00',
            endTime: '12:30',
            subjectId: 'off_bsse_b_ds201',
            subjectName: 'Data Structures',
            subjectCode: 'DS201',
            room: 'Hall B',
            teacherUid: 'teacher_2',
            teacherName: 'Prof. Sana Tariq',
            teacherEmail: 'prof.sana@awkum.edu.pk',
          },
        ],
      },
    },
    quizzes: {
      quiz_b_1: {
        id: 'quiz_b_1',
        quizName: 'Quiz 1 · Loops & Arrays',
        title: 'Quiz 1 · Loops & Arrays',
        sectionSubjectId: 'off_bsse_b_pf101',
        subjectId: 'off_bsse_b_pf101',
        subjectName: 'Programming Fundamentals',
        subjectCode: 'PF101',
        classId: 'cls_bsse',
        className: 'BSSE',
        sectionId: 'sec_bsse_b',
        sectionName: 'B',
        assignedClass: 'BSSE - Section B',
        createdByTeacherUid: 'teacher_1',
        createdByTeacherName: 'Dr. Ahmad Khan',
        createdByTeacherEmail: 'dr.ahmad@awkum.edu.pk',
        teacherUid: 'teacher_1',
        teacherAssignmentId: 'asg_t1_b_pf',
        totalMarks: 20,
        status: 'draft',
        rosterStatus: 'ready',
        rosterCount: 2,
        enteredCount: 1,
        blankCount: 1,
        autoZeroCount: 0,
        resultRevision: 1,
        finalizationHistory: [],
      },
    },
    'quizzes/quiz_b_1/students': {
      student_b_m1: {
        uid: 'student_b_m1',
        studentUid: 'student_b_m1',
        studentNameSnapshot: 'Usman Ali',
        rollNumberSnapshot: 'BSSE-B-01',
        gender: 'male',
        obtainedMarks: 18,
        entryStatus: 'entered',
        entrySource: 'teacher',
        version: 1,
        automaticallyZeroed: false,
      },
      student_b_f1: {
        uid: 'student_b_f1',
        studentUid: 'student_b_f1',
        studentNameSnapshot: 'Hira Bibi',
        rollNumberSnapshot: 'BSSE-B-05',
        gender: 'female',
        obtainedMarks: null,
        entryStatus: 'blank',
        entrySource: 'none',
        version: 1,
        automaticallyZeroed: false,
      },
    },
  };
}

async function withUnifiedServer(
  opts: {
    nowMs?: () => number;
    seed?: Record<string, Record<string, Record<string, any>>>;
    cronSecret?: string;
  },
  fn: (ctx: {
    db: ReturnType<typeof createInMemoryPushDb>;
    call: (
      method: string,
      urlPath: string,
      caller: { uid: string; email: string } | null,
      body?: any,
      extraHeaders?: Record<string, string>
    ) => Promise<{ status: number; json: any }>;
  }) => Promise<void>
) {
  const db = createInMemoryPushDb(opts.seed || buildUnifiedSeed());
  let currentNowMs = opts.nowMs ? opts.nowMs() : karachiIsoMs(MONDAY_DATE, '07:30');
  const getNow = () => (opts.nowMs ? opts.nowMs() : currentNowMs);

  const app = await createServerApp({
    skipVite: true,
    skipBackgroundScheduler: true,
    notificationCronSecret: opts.cronSecret || 'test_cron_secret_123',
    verifyCallerOverride: async (req) => {
      const uid = String(req.headers['x-test-uid'] || '').trim();
      const email = String(req.headers['x-test-email'] || '').trim().toLowerCase();
      if (!uid) return null;
      return {
        uid,
        email,
        emailVerified: true,
        idToken: `tok_${uid}`,
      } as InvitationVerifiedCaller;
    },
    teacherInvitationDbOverride: db.adapter,
    classCancellationDbOverride: db.adapter,
    classCancellationNowOverride: getNow,
    quizDbOverride: db.adapter,
    quizNowOverride: getNow,
    attendanceDbOverride: db.adapter,
    attendanceNowOverride: getNow,
    notificationDbOverride: db.adapter,
    notificationNowOverride: getNow,
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;

  const call = async (
    method: string,
    urlPath: string,
    caller: { uid: string; email: string } | null,
    body?: any,
    extraHeaders?: Record<string, string>
  ) => {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...(extraHeaders || {}),
    };
    if (caller) {
      headers['x-test-uid'] = caller.uid;
      headers['x-test-email'] = caller.email;
    }
    const res = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const json = await res.json().catch(() => ({}));
    return { status: res.status, json };
  };

  try {
    await fn({ db, call });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test('PKT Schedule Window Evaluator: skips zero-class sections, sends 7:30 AM summary and 30m first-class-only reminder, and promotes slot 2 if slot 1 cancelled', () => {
  const seed = buildUnifiedSeed();
  const schedA = seed.schedules.schedule_bsse___section_a as unknown as RecurringSchedule;
  const schedB = seed.schedules.schedule_bsse___section_b as unknown as RecurringSchedule;

  // Section A has NO Monday classes -> 0 notifications even at 07:30 PKT
  const evalA = evaluateSectionScheduleAlertWindows({
    schedule: schedA,
    overrides: [],
    nowMs: karachiIsoMs(MONDAY_DATE, '07:30'),
  });
  assert.equal(evalA.hasClassesToday, false);
  assert.equal(evalA.morningWindowActive, false);
  assert.equal(evalA.pre30WindowActive, false);
  assert.equal(evalA.morningPayload, null);
  assert.equal(evalA.pre30Payload, null);

  // Before 07:30 PKT -> morning window not active yet
  const evalBBefore = evaluateSectionScheduleAlertWindows({
    schedule: schedB,
    overrides: [],
    nowMs: karachiIsoMs(MONDAY_DATE, '07:29'),
  });
  assert.equal(evalBBefore.hasClassesToday, true);
  assert.equal(evalBBefore.morningWindowActive, false);

  // At 07:30 PKT -> morning summary active, pre-30m not active yet
  const evalBMorning = evaluateSectionScheduleAlertWindows({
    schedule: schedB,
    overrides: [],
    nowMs: karachiIsoMs(MONDAY_DATE, '07:30'),
  });
  assert.equal(evalBMorning.hasClassesToday, true);
  assert.equal(evalBMorning.activeCount, 2);
  assert.equal(evalBMorning.morningWindowActive, true);
  assert.equal(evalBMorning.morningPayload?.title, 'BSSE - Section B · 2 classes today');
  assert.equal(
    evalBMorning.morningPayload?.body,
    "First: PF101 Programming Fundamentals at 09:00 AM (Lab 204) · Attend today's classes"
  );
  assert.equal(evalBMorning.pre30WindowActive, false);

  // At 08:30 PKT -> 30m pre-class reminder active for 1st class (09:00) with room & teacher
  const evalBPre30 = evaluateSectionScheduleAlertWindows({
    schedule: schedB,
    overrides: [],
    nowMs: karachiIsoMs(MONDAY_DATE, '08:30'),
  });
  assert.equal(evalBPre30.pre30WindowActive, true);
  assert.equal(evalBPre30.pre30Payload?.title, 'Starts in 30m · PF101 Programming Fundamentals');
  assert.equal(evalBPre30.pre30Payload?.body, '09:00 AM · Lab 204 · Dr. Ahmad Khan');

  // At 10:30 PKT (30m before 2nd class 11:00) when 1st class was NOT cancelled -> NO 30m alert
  const evalBSecondSlotSkipped = evaluateSectionScheduleAlertWindows({
    schedule: schedB,
    overrides: [],
    nowMs: karachiIsoMs(MONDAY_DATE, '10:30'),
  });
  assert.equal(evalBSecondSlotSkipped.pre30WindowActive, false);

  // If 1st class (09:00) is cancelled, 11:00 becomes first active class and fires at 10:30 PKT
  const slot1Cancelled: ScheduleOverrideItem[] = [
    {
      id: 'ov_1',
      classId: 'BSSE - Section B',
      date: MONDAY_DATE,
      entryId: 'entry_b_mon_1',
      type: 'cancelled',
    },
  ];
  const evalBSlot2Promoted = evaluateSectionScheduleAlertWindows({
    schedule: schedB,
    overrides: slot1Cancelled,
    nowMs: karachiIsoMs(MONDAY_DATE, '10:30'),
  });
  assert.equal(evalBSlot2Promoted.activeCount, 1);
  assert.equal(evalBSlot2Promoted.pre30WindowActive, true);
  assert.equal(evalBSlot2Promoted.pre30Payload?.title, 'Starts in 30m · DS201 Data Structures');
  assert.equal(evalBSlot2Promoted.pre30Payload?.body, '11:00 AM · Hall B · Prof. Sana Tariq');

  // If both classes cancelled -> zero classes today
  const allCancelled: ScheduleOverrideItem[] = [
    ...slot1Cancelled,
    {
      id: 'ov_2',
      classId: 'BSSE - Section B',
      date: MONDAY_DATE,
      entryId: 'entry_b_mon_2',
      type: 'cancelled',
    },
  ];
  const evalBAllCancelled = evaluateSectionScheduleAlertWindows({
    schedule: schedB,
    overrides: allCancelled,
    nowMs: karachiIsoMs(MONDAY_DATE, '07:35'),
  });
  assert.equal(evalBAllCancelled.hasClassesToday, false);
  assert.equal(evalBAllCancelled.morningWindowActive, false);
  assert.equal(evalBAllCancelled.pre30WindowActive, false);
});

test('Minimal notification templates stay concise and information-first', () => {
  const asn = formatAssignmentMinimalPayload({
    title: 'Lab 3',
    subjectName: 'Database Systems',
    subjectCode: 'DB301',
    dueDate: 'Nov 30',
    allowOnlineSubmission: false,
  });
  assert.equal(asn.title, 'Assignment · Lab 3');
  assert.equal(asn.body, 'DB301 Database Systems · Due Nov 30 · Hardcopy');

  const marks = formatMarksMinimalPayload({
    title: 'Lab 3',
    subjectName: 'Database Systems',
    subjectCode: 'DB301',
    scoreText: '18 / 20',
  });
  assert.equal(marks.title, 'Marks · Lab 3');
  assert.equal(marks.body, 'DB301 Database Systems · 18 / 20');

  const tt = formatTimetableMinimalPayload({
    assignedClass: 'BSSE - Section B',
    classCount: 12,
    dayCount: 5,
    startDate: '2026-11-23',
    endDate: '2027-03-15',
  });
  assert.equal(tt.title, 'Timetable Updated · BSSE - Section B');
  assert.equal(tt.body, '12 classes across 5 days · 2026-11-23 – 2027-03-15');

  const anc = formatAnnouncementMinimalPayload({
    authorRole: 'gr',
    authorName: 'Ayesha Noor',
    title: 'Lab Room Shift',
    message: 'Move to Lab 3 at 10 AM.',
  });
  assert.equal(anc.title, 'GR: Lab Room Shift');
  assert.equal(anc.body, 'Ayesha Noor · Move to Lab 3 at 10 AM.');
});

test('Scheduler Tick & Student Sync: enforces auth/cron secret, sends 7:30 AM & T-30m alerts to Section B only, and guarantees zero duplicates', async () => {
  let simNow = karachiIsoMs(MONDAY_DATE, '07:30');
  await withUnifiedServer(
    { nowMs: () => simNow, cronSecret: 'awkum_cron_99' },
    async ({ db, call }) => {
      // Unauthorized requests and Firebase ID tokens alone are rejected from scheduler tick (401)
      const unauthRes = await call('POST', '/api/notifications/scheduler/tick', null, {});
      assert.equal(unauthRes.status, 401);

      const studentTickRes = await call(
        'POST',
        '/api/notifications/scheduler/tick',
        { uid: 'student_b_m1', email: 'usman.b@awkum.edu.pk' },
        {}
      );
      assert.equal(studentTickRes.status, 401);

      // Valid cron secret runs 7:30 AM PKT tick
      const morningTick = await call(
        'POST',
        '/api/notifications/scheduler/tick',
        null,
        {},
        { 'x-cron-secret': 'awkum_cron_99' }
      );
      assert.equal(morningTick.status, 200);
      assert.equal(morningTick.json.morningAlertsTriggered, 1);
      assert.equal(morningTick.json.skippedNoClasses, 1);

      const allMorningNotifs = db.getAll('notifications');
      const studentMorningNotifs = allMorningNotifs.filter(
        (n) => n.data.eventType === 'schedule_morning_summary'
      );
      const teacherMorningNotifs = allMorningNotifs.filter(
        (n) => n.data.eventType === 'teacher_schedule_morning_summary'
      );
      // Section B has 5 students (2 male, 1 CR, 1 GR, 1 female); Section A got 0
      assert.equal(studentMorningNotifs.length, 5);
      // Both active teachers in Section B's Monday schedule receive their 7:30 AM morning summary
      assert.equal(teacherMorningNotifs.length, 2);
      assert.ok(studentMorningNotifs.every((n) => n.data.assignedClass === 'BSSE - Section B'));
      assert.ok(studentMorningNotifs.every((n) => n.data.recipientUid !== 'student_a1'));
      assert.ok(studentMorningNotifs.some((n) => n.data.recipientUid === 'gr_b'));
      assert.equal(studentMorningNotifs[0].data.title, 'BSSE - Section B · 2 classes today');

      // Master Admin Firebase ID token alone cannot trigger scheduler tick in Phase 4
      const adminTokenOnlyTick = await call(
        'POST',
        '/api/notifications/scheduler/tick',
        { uid: 'admin_1', email: 'hasnainbuilds724656@gmail.com' },
        {}
      );
      assert.equal(adminTokenOnlyTick.status, 401);

      // Re-running tick with X-Cron-Secret + read-only student-sync is idempotent (still same 7 total notifications)
      const repeatTick = await call(
        'POST',
        '/api/notifications/scheduler/tick',
        null,
        {},
        { 'x-cron-secret': 'awkum_cron_99' }
      );
      assert.equal(repeatTick.status, 200);
      assert.equal(repeatTick.json.morningAlertsTriggered, 0);
      assert.equal(repeatTick.json.teacherMorningAlertsTriggered, 0);
      assert.ok(repeatTick.json.skippedAlreadySent >= 1);

      const studentBSync = await call(
        'POST',
        '/api/notifications/student-sync',
        { uid: 'student_b_m1', email: 'usman.b@awkum.edu.pk' },
        {}
      );
      assert.equal(studentBSync.status, 200);
      assert.equal(studentBSync.json.hasClassesToday, true);
      assert.equal(studentBSync.json.morningStatus, 'already_sent');
      assert.equal(studentBSync.json.pre30Status, 'not_due');
      assert.equal(studentBSync.json.pushDispatchedBySync, false);
      assert.equal(db.getAll('notifications').length, 7);

      // Section A student-sync confirms no classes today and zero alerts
      const studentASync = await call(
        'POST',
        '/api/notifications/student-sync',
        { uid: 'student_a1', email: 'bilal.a@awkum.edu.pk' },
        {}
      );
      assert.equal(studentASync.status, 200);
      assert.equal(studentASync.json.hasClassesToday, false);
      assert.equal(studentASync.json.morningStatus, 'no_classes');

      // Advance PKT clock to 08:30 AM (30m before 09:00 first class)
      simNow = karachiIsoMs(MONDAY_DATE, '08:30');
      const pre30Tick = await call(
        'POST',
        '/api/notifications/scheduler/tick',
        null,
        {},
        { 'x-cron-secret': 'awkum_cron_99' }
      );
      assert.equal(pre30Tick.status, 200);
      assert.equal(pre30Tick.json.pre30AlertsTriggered, 1);
      assert.equal(pre30Tick.json.teacherPre30AlertsTriggered, 1);

      const allAfterPre30 = db.getAll('notifications');
      const pre30Notifs = allAfterPre30.filter((n) => n.data.eventType === 'class_reminder_30m');
      assert.equal(pre30Notifs.length, 5);
      assert.equal(pre30Notifs[0].data.title, 'Starts in 30m · PF101 Programming Fundamentals');
      assert.equal(pre30Notifs[0].data.message, '09:00 AM · Lab 204 · Dr. Ahmad Khan');
      const teacherPre30Notifs = allAfterPre30.filter(
        (n) => n.data.eventType === 'teacher_class_reminder_30m'
      );
      assert.equal(teacherPre30Notifs.length, 1);
    }
  );
});

test('Class Cancellation Auto-Alert + Manual Push/Resend Button & RBAC Enforcement', async () => {
  await withUnifiedServer(
    { nowMs: () => karachiIsoMs(MONDAY_DATE, '08:00') },
    async ({ db, call }) => {
      // Teacher 1 cancels Section B's 09:00 PF101 class
      const cancelRes = await call(
        'POST',
        '/api/class-cancellations/cancel',
        { uid: 'teacher_1', email: 'dr.ahmad@awkum.edu.pk' },
        {
          recurringScheduleId: 'schedule_bsse___section_b',
          classId: 'BSSE - Section B',
          entryId: 'entry_b_mon_1',
          subjectId: 'off_bsse_b_pf101',
          occurrenceDate: MONDAY_DATE,
          cancellationReason: 'Faculty Meeting',
        }
      );
      assert.equal(cancelRes.status, 200);
      const exceptionId = cancelRes.json.exception.id;
      const autoNotifs = db.getAll('notifications');
      assert.equal(autoNotifs.length, 5); // Includes students, CR, and GR
      assert.ok(autoNotifs.some((n) => n.data.recipientUid === 'gr_b'));

      // Wrong teacher / student cannot trigger manual cancellation alert
      const forbiddenTeacher = await call(
        'POST',
        '/api/class-cancellations/notify-manual',
        { uid: 'teacher_2', email: 'prof.sana@awkum.edu.pk' },
        { exceptionId }
      );
      assert.equal(forbiddenTeacher.status, 403);

      const forbiddenStudent = await call(
        'POST',
        '/api/class-cancellations/notify-manual',
        { uid: 'student_b_m1', email: 'usman.b@awkum.edu.pk' },
        { exceptionId }
      );
      assert.equal(forbiddenStudent.status, 403);

      // Assigned teacher triggers manual alert resend with custom note
      const manualRes = await call(
        'POST',
        '/api/class-cancellations/notify-manual',
        { uid: 'teacher_1', email: 'dr.ahmad@awkum.edu.pk' },
        { exceptionId, customNote: 'Makeup class on Friday 10 AM' }
      );
      assert.equal(manualRes.status, 200);
      assert.equal(manualRes.json.manualAlertCount, 1);
      assert.equal(manualRes.json.inAppSent, 5);
      assert.equal(manualRes.json.notificationDelivery.deliveredCount, 5);

      const manualNotifs = db
        .getAll('notifications')
        .filter((n) => n.data.eventType === 'class_cancellation_manual');
      assert.equal(manualNotifs.length, 5);
      assert.ok(manualNotifs[0].data.message.includes('Makeup class on Friday 10 AM'));

      const excDoc = db.getOne('classScheduleExceptions', exceptionId);
      assert.equal(excDoc?.manualAlertCount, 1);
      assert.ok(excDoc?.history?.some((h: any) => h.action === 'manual_alert_sent'));
    }
  );
});

test('Quizzes, Smart Attendance & Gender-Scoped Unified Broadcast emit minimal scoped notifications', async () => {
  await withUnifiedServer(
    { nowMs: () => karachiIsoMs(MONDAY_DATE, '09:30') },
    async ({ db, call }) => {
      // 1. Quiz mark-entry assistant assignment
      const quizAssign = await call(
        'POST',
        '/api/quizzes/quiz_b_1/assistant',
        { uid: 'teacher_1', email: 'dr.ahmad@awkum.edu.pk' },
        { helperUid: 'student_b_f1', expiryHours: 2 }
      );
      assert.equal(quizAssign.status, 201);
      const quizTaskNotifs = db
        .getAll('notifications')
        .filter((n) => n.data.eventType === 'quiz_assistant_assigned');
      assert.equal(quizTaskNotifs.length, 1);
      assert.equal(quizTaskNotifs[0].data.recipientUid, 'student_b_f1');
      assert.equal(quizTaskNotifs[0].data.title, 'Quiz Task · Quiz 1 · Loops & Arrays');

      // 2. Quiz finalization notifies section students/CR/GR
      const quizFin = await call(
        'POST',
        '/api/quizzes/quiz_b_1/finalize',
        { uid: 'teacher_1', email: 'dr.ahmad@awkum.edu.pk' },
        { confirmAutoZero: true }
      );
      assert.equal(quizFin.status, 200);
      const quizMarksNotifs = db
        .getAll('notifications')
        .filter((n) => n.data.eventType === 'quiz_marks_published');
      assert.equal(quizMarksNotifs.length, 2);
      assert.equal(quizMarksNotifs[0].data.title, 'Quiz Marks · Quiz 1 · Loops & Arrays');

      // 3. Attendance assistant assignment (CR -> Male assistant)
      const attAssign = await call(
        'POST',
        '/api/attendance/assistants/assign',
        { uid: 'cr_b', email: 'saad.cr@awkum.edu.pk' },
        {
          assignedClass: 'BSSE - Section B',
          sectionId: 'sec_bsse_b',
          attendanceDate: MONDAY_DATE,
          assistantUid: 'student_b_m1',
          physicalPresenceConfirmed: true,
        }
      );
      assert.equal(attAssign.status, 201);
      const attTaskNotifs = db
        .getAll('notifications')
        .filter((n) => n.data.eventType === 'attendance_assistant_assigned');
      assert.equal(attTaskNotifs.length, 1);
      assert.equal(attTaskNotifs[0].data.recipientUid, 'student_b_m1');

      // 4. CR confirms Male track daily attendance -> per-student status alerts
      const attRecordId =
        attAssign.json.attendanceRecordId ||
        attAssign.json.task?.attendanceRecordId ||
        attAssign.json.record?.id;
      const attConfirm = await call(
        'POST',
        '/api/attendance/cr/confirm',
        { uid: 'cr_b', email: 'saad.cr@awkum.edu.pk' },
        {
          attendanceRecordId: attRecordId,
          attendanceDate: MONDAY_DATE,
          classId: 'BSSE - Section B',
          entries: [
            { studentUid: 'student_b_m1', status: 'present' },
            { studentUid: 'student_b_m2', status: 'absent' },
            { studentUid: 'cr_b', status: 'late' },
          ],
        }
      );
      assert.equal(attConfirm.status, 200);
      const attConfirmNotifs = db
        .getAll('notifications')
        .filter((n) => n.data.eventType === 'attendance_confirmed');
      // Confirming CR (cr_b) is excluded from self-notification; other 2 male students receive their status
      assert.equal(attConfirmNotifs.length, 2);
      const usmanNotif = attConfirmNotifs.find((n) => n.data.recipientUid === 'student_b_m1');
      const hamzaNotif = attConfirmNotifs.find((n) => n.data.recipientUid === 'student_b_m2');
      assert.ok(usmanNotif?.data.message.includes('Marked Present'));
      assert.ok(hamzaNotif?.data.message.includes('Marked Absent'));
      assert.equal(
        attConfirmNotifs.some((n) => n.data.recipientUid === 'cr_b'),
        false
      );

      // 5. Unified gender-scoped broadcast (Girls Only in Section B)
      const grBroadcast = await call(
        'POST',
        '/api/notifications/broadcast-event',
        { uid: 'gr_b', email: 'ayesha.gr@awkum.edu.pk' },
        {
          category: 'announcements',
          eventType: 'announcement_published',
          eventId: 'anc_girls_1',
          title: 'GR: Girls Seminar',
          body: 'Ayesha Noor · Meet in Seminar Hall at 1 PM',
          targetClass: 'BSSE - Section B',
          sectionId: 'sec_bsse_b',
          targetGender: 'female',
          audienceRoles: ['student', 'gr'],
        }
      );
      assert.equal(grBroadcast.status, 200);
      // Exclude caller (gr_b) -> strictly student_b_f1 only (zero male recipients)
      const girlsNotifs = db
        .getAll('notifications')
        .filter((n) => n.data.sourceId === 'anc_girls_1');
      assert.equal(girlsNotifs.length, 1);
      assert.equal(girlsNotifs[0].data.recipientUid, 'student_b_f1');

      // Regular student rejected from broadcast-event
      const studentBroadcast = await call(
        'POST',
        '/api/notifications/broadcast-event',
        { uid: 'student_b_m1', email: 'usman.b@awkum.edu.pk' },
        {
          category: 'announcements',
          title: 'Test',
          body: 'Unauthorized',
        }
      );
      assert.equal(studentBroadcast.status, 403);
    }
  );
});

test('Static Security & Rules Verification: firestore.rules enforces scheduleNotificationConfigs & notificationSchedulerLog least privilege', () => {
  const rulesText = fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf8');
  assert.ok(rulesText.includes('match /scheduleNotificationConfigs/{configId}'));
  assert.ok(rulesText.includes('match /notificationSchedulerLog/{logId}'));
  assert.ok(rulesText.includes('isRepForDoc(request.resource.data)'));
});
