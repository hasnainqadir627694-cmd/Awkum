import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { createServerApp } from '../../../server';
import type {
  FirestoreFieldFilter,
  InvitationVerifiedCaller,
  TeacherInvitationDbAdapter,
  TeacherInvitationTxContext,
} from '../../server/teacherInvitationHandler';
import {
  calculateLiveScheduleState,
  getOccurrencesForDate,
  RecurringSchedule,
  ScheduleOverrideItem,
} from '../scheduleEngine';
import { evaluateLiveTimetableAttendanceState } from '../smartAttendancePolicy';
import {
  buildDeterministicExceptionId,
  buildDeterministicScheduledSessionId,
} from '../classCancellationPolicy';

// ---------------------------------------------------------------------------
// Transactional In-Memory Firestore Adapter (shared by /api/class-cancellations & /api/attendance)
// ---------------------------------------------------------------------------

function clone<T>(val: T): T {
  return JSON.parse(JSON.stringify(val));
}

function createInMemoryDb(seed: Record<string, Record<string, Record<string, any>>> = {}) {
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

  const makeTxContext = (snapshotStore: Map<string, Map<string, Record<string, any>>>): TeacherInvitationTxContext => {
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

  const adapter: TeacherInvitationDbAdapter = {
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
    findInvitationByCode: async () => null,
    runTransaction: async (_token, fn) => {
      // Deep clone store for atomic commit/rollback semantics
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
    store,
    getAll: (col: string) =>
      Array.from(ensureCol(col).entries()).map(([id, data]) => ({ id, data: clone(data) })),
    getOne: (col: string, id: string) => {
      const v = ensureCol(col).get(id);
      return v ? clone(v) : null;
    },
  };
}

// ---------------------------------------------------------------------------
// Test Fixture Builder (Wednesday 2026-11-25 Asia/Karachi)
// ---------------------------------------------------------------------------

const TEST_DATE = '2026-11-25'; // Wednesday
const NEXT_WEEK_DATE = '2026-12-02'; // Next Wednesday

function karachiIsoMs(dateStr: string, hhmm: string): number {
  return new Date(`${dateStr}T${hhmm}:00+05:00`).getTime();
}

function buildStandardSeed() {
  return {
    admins: {
      admin_1: {
        uid: 'admin_1',
        email: 'hasnainbuilds724656@gmail.com',
        role: 'master_admin',
        status: 'active',
      },
    },
    academicClasses: {
      cls_bsse: { id: 'cls_bsse', name: 'BSSE', status: 'active' },
      cls_bscs: { id: 'cls_bscs', name: 'BSCS', status: 'active' },
    },
    sections: {
      sec_bsse_a: {
        id: 'sec_bsse_a',
        classId: 'cls_bsse',
        className: 'BSSE',
        name: 'A',
        displayName: 'BSSE · Section A',
        status: 'active',
      },
      sec_bsse_b: {
        id: 'sec_bsse_b',
        classId: 'cls_bsse',
        className: 'BSSE',
        name: 'B',
        displayName: 'BSSE · Section B',
        status: 'active',
      },
      sec_bscs_a: {
        id: 'sec_bscs_a',
        classId: 'cls_bscs',
        className: 'BSCS',
        name: 'A',
        displayName: 'BSCS · Section A',
        status: 'active',
      },
    },
    subjects: {
      off_bsse_a_pf101: {
        id: 'off_bsse_a_pf101',
        name: 'Programming Fundamentals',
        code: 'PF101',
        classId: 'cls_bsse',
        className: 'BSSE',
        sectionId: 'sec_bsse_a',
        sectionName: 'A',
        assignedClass: 'BSSE - Section A',
        status: 'active',
      },
      off_bsse_a_ds201: {
        id: 'off_bsse_a_ds201',
        name: 'Data Structures',
        code: 'DS201',
        classId: 'cls_bsse',
        className: 'BSSE',
        sectionId: 'sec_bsse_a',
        sectionName: 'A',
        assignedClass: 'BSSE - Section A',
        status: 'active',
      },
      off_bsse_b_pf101: {
        id: 'off_bsse_b_pf101',
        name: 'Programming Fundamentals',
        code: 'PF101',
        classId: 'cls_bsse',
        className: 'BSSE',
        sectionId: 'sec_bsse_b',
        sectionName: 'B',
        assignedClass: 'BSSE - Section B',
        status: 'active',
      },
      off_bscs_a_db301: {
        id: 'off_bscs_a_db301',
        name: 'Database Systems',
        code: 'DB301',
        classId: 'cls_bscs',
        className: 'BSCS',
        sectionId: 'sec_bscs_a',
        sectionName: 'A',
        assignedClass: 'BSCS - Section A',
        status: 'active',
      },
    },
    users: {
      teacher_1: {
        uid: 'teacher_1',
        email: 'dr.ahmad@awkum.edu.pk',
        name: 'Dr. Ahmad Khan',
        role: 'teacher',
        roles: ['teacher'],
        status: 'active',
      },
      teacher_2: {
        uid: 'teacher_2',
        email: 'prof.sana@awkum.edu.pk',
        name: 'Prof. Sana Tariq',
        role: 'teacher',
        roles: ['teacher'],
        status: 'active',
      },
      teacher_revoked: {
        uid: 'teacher_revoked',
        email: 'former.teacher@awkum.edu.pk',
        name: 'Former Faculty',
        role: 'teacher',
        roles: ['teacher'],
        status: 'active',
      },
      admin_1: {
        uid: 'admin_1',
        email: 'hasnainbuilds724656@gmail.com',
        name: 'Master Admin',
        role: 'master_admin',
        roles: ['master_admin'],
        status: 'active',
      },
      stu_a1: {
        uid: 'stu_a1',
        email: 'ali.a@awkum.edu.pk',
        name: 'Ali Raza',
        role: 'student',
        roles: ['student'],
        assignedClass: 'BSSE - Section A',
        sectionId: 'sec_bsse_a',
        rollNumber: 'BSSE-001',
        status: 'active',
      },
      stu_a2_cr: {
        uid: 'stu_a2_cr',
        email: 'fatima.cr@awkum.edu.pk',
        name: 'Fatima CR',
        role: 'cr',
        roles: ['student', 'cr'],
        isCR: true,
        assignedClass: 'BSSE - Section A',
        sectionId: 'sec_bsse_a',
        rollNumber: 'BSSE-002',
        status: 'active',
      },
      stu_a3_revoked: {
        uid: 'stu_a3_revoked',
        email: 'dropped.a@awkum.edu.pk',
        name: 'Dropped Student',
        role: 'student',
        roles: ['student'],
        assignedClass: 'BSSE - Section A',
        sectionId: 'sec_bsse_a',
        rollNumber: 'BSSE-003',
        status: 'active',
      },
      stu_b1: {
        uid: 'stu_b1',
        email: 'bilal.b@awkum.edu.pk',
        name: 'Bilal Section B',
        role: 'student',
        roles: ['student'],
        assignedClass: 'BSSE - Section B',
        sectionId: 'sec_bsse_b',
        rollNumber: 'BSSE-B-001',
        status: 'active',
      },
      stu_cs1: {
        uid: 'stu_cs1',
        email: 'hamza.cs@awkum.edu.pk',
        name: 'Hamza BSCS',
        role: 'student',
        roles: ['student'],
        assignedClass: 'BSCS - Section A',
        sectionId: 'sec_bscs_a',
        rollNumber: 'BSCS-001',
        status: 'active',
      },
    },
    studentEnrollments: {
      enr_a1: {
        id: 'enr_a1',
        studentUid: 'stu_a1',
        studentEmail: 'ali.a@awkum.edu.pk',
        studentName: 'Ali Raza',
        rollNumber: 'BSSE-001',
        classId: 'cls_bsse',
        className: 'BSSE',
        sectionId: 'sec_bsse_a',
        sectionName: 'A',
        assignedClass: 'BSSE - Section A',
        status: 'active',
      },
      enr_a2_cr: {
        id: 'enr_a2_cr',
        studentUid: 'stu_a2_cr',
        studentEmail: 'fatima.cr@awkum.edu.pk',
        studentName: 'Fatima CR',
        rollNumber: 'BSSE-002',
        classId: 'cls_bsse',
        className: 'BSSE',
        sectionId: 'sec_bsse_a',
        sectionName: 'A',
        assignedClass: 'BSSE - Section A',
        status: 'active',
      },
      enr_a3_revoked: {
        id: 'enr_a3_revoked',
        studentUid: 'stu_a3_revoked',
        studentEmail: 'dropped.a@awkum.edu.pk',
        studentName: 'Dropped Student',
        rollNumber: 'BSSE-003',
        classId: 'cls_bsse',
        className: 'BSSE',
        sectionId: 'sec_bsse_a',
        sectionName: 'A',
        assignedClass: 'BSSE - Section A',
        status: 'revoked',
      },
      enr_b1: {
        id: 'enr_b1',
        studentUid: 'stu_b1',
        studentEmail: 'bilal.b@awkum.edu.pk',
        studentName: 'Bilal Section B',
        rollNumber: 'BSSE-B-001',
        classId: 'cls_bsse',
        className: 'BSSE',
        sectionId: 'sec_bsse_b',
        sectionName: 'B',
        assignedClass: 'BSSE - Section B',
        status: 'active',
      },
      enr_cs1: {
        id: 'enr_cs1',
        studentUid: 'stu_cs1',
        studentEmail: 'hamza.cs@awkum.edu.pk',
        studentName: 'Hamza BSCS',
        rollNumber: 'BSCS-001',
        classId: 'cls_bscs',
        className: 'BSCS',
        sectionId: 'sec_bscs_a',
        sectionName: 'A',
        assignedClass: 'BSCS - Section A',
        status: 'active',
      },
    },
    crAssignments: {
      cr_bsse_a: {
        id: 'cr_bsse_a',
        userUid: 'stu_a2_cr',
        email: 'fatima.cr@awkum.edu.pk',
        name: 'Fatima CR',
        sectionId: 'sec_bsse_a',
        assignedClass: 'BSSE - Section A',
        status: 'active',
      },
    },
    subjectTeacherAssignments: {
      asg_t1_bsse_a_pf: {
        id: 'asg_t1_bsse_a_pf',
        teacherUid: 'teacher_1',
        teacherEmail: 'dr.ahmad@awkum.edu.pk',
        teacherName: 'Dr. Ahmad Khan',
        subjectId: 'off_bsse_a_pf101',
        subjectName: 'Programming Fundamentals',
        subjectCode: 'PF101',
        classId: 'cls_bsse',
        className: 'BSSE',
        sectionId: 'sec_bsse_a',
        sectionName: 'A',
        assignedClass: 'BSSE - Section A',
        status: 'active',
      },
      asg_t1_bsse_b_pf: {
        id: 'asg_t1_bsse_b_pf',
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
      asg_t1_bscs_a_db: {
        id: 'asg_t1_bscs_a_db',
        teacherUid: 'teacher_1',
        teacherEmail: 'dr.ahmad@awkum.edu.pk',
        teacherName: 'Dr. Ahmad Khan',
        subjectId: 'off_bscs_a_db301',
        subjectName: 'Database Systems',
        subjectCode: 'DB301',
        classId: 'cls_bscs',
        className: 'BSCS',
        sectionId: 'sec_bscs_a',
        sectionName: 'A',
        assignedClass: 'BSCS - Section A',
        status: 'active',
      },
      asg_t2_bsse_a_ds: {
        id: 'asg_t2_bsse_a_ds',
        teacherUid: 'teacher_2',
        teacherEmail: 'prof.sana@awkum.edu.pk',
        teacherName: 'Prof. Sana Tariq',
        subjectId: 'off_bsse_a_ds201',
        subjectName: 'Data Structures',
        subjectCode: 'DS201',
        classId: 'cls_bsse',
        className: 'BSSE',
        sectionId: 'sec_bsse_a',
        sectionName: 'A',
        assignedClass: 'BSSE - Section A',
        status: 'active',
      },
      asg_revoked: {
        id: 'asg_revoked',
        teacherUid: 'teacher_revoked',
        teacherEmail: 'former.teacher@awkum.edu.pk',
        teacherName: 'Former Faculty',
        subjectId: 'off_bsse_a_pf101',
        subjectName: 'Programming Fundamentals',
        subjectCode: 'PF101',
        classId: 'cls_bsse',
        className: 'BSSE',
        sectionId: 'sec_bsse_a',
        sectionName: 'A',
        assignedClass: 'BSSE - Section A',
        status: 'revoked',
      },
    },
    schedules: {
      schedule_bsse___section_a: {
        id: 'schedule_bsse___section_a',
        classId: 'BSSE - Section A',
        academicClassId: 'cls_bsse',
        sectionId: 'sec_bsse_a',
        status: 'published',
        publishedVersion: 1,
        items: [
          {
            id: 'entry_bsse_a_pf_wed',
            day: 'wed',
            startTime: '09:00',
            endTime: '10:30',
            subjectId: 'off_bsse_a_pf101',
            subjectName: 'Programming Fundamentals',
            subjectCode: 'PF101',
            room: 'Lab 204',
            teacherUid: 'teacher_1',
            teacherName: 'Dr. Ahmad Khan',
            teacherEmail: 'dr.ahmad@awkum.edu.pk',
          },
          {
            id: 'entry_bsse_a_ds_wed',
            day: 'wed',
            startTime: '11:00',
            endTime: '12:30',
            subjectId: 'off_bsse_a_ds201',
            subjectName: 'Data Structures',
            subjectCode: 'DS201',
            room: 'Hall B',
            teacherUid: 'teacher_2',
            teacherName: 'Prof. Sana Tariq',
            teacherEmail: 'prof.sana@awkum.edu.pk',
          },
        ],
      },
      schedule_bsse___section_b: {
        id: 'schedule_bsse___section_b',
        classId: 'BSSE - Section B',
        academicClassId: 'cls_bsse',
        sectionId: 'sec_bsse_b',
        status: 'published',
        publishedVersion: 1,
        items: [
          {
            id: 'entry_bsse_b_pf_wed',
            day: 'wed',
            startTime: '13:00',
            endTime: '14:30',
            subjectId: 'off_bsse_b_pf101',
            subjectName: 'Programming Fundamentals',
            subjectCode: 'PF101',
            room: 'Room 108',
            teacherUid: 'teacher_1',
            teacherName: 'Dr. Ahmad Khan',
            teacherEmail: 'dr.ahmad@awkum.edu.pk',
          },
        ],
      },
      schedule_bscs___section_a: {
        id: 'schedule_bscs___section_a',
        classId: 'BSCS - Section A',
        academicClassId: 'cls_bscs',
        sectionId: 'sec_bscs_a',
        status: 'published',
        publishedVersion: 1,
        items: [
          {
            id: 'entry_bscs_a_db_wed',
            day: 'wed',
            startTime: '10:30',
            endTime: '12:00',
            subjectId: 'off_bscs_a_db301',
            subjectName: 'Database Systems',
            subjectCode: 'DB301',
            room: 'CS Lab 1',
            teacherUid: 'teacher_1',
            teacherName: 'Dr. Ahmad Khan',
            teacherEmail: 'dr.ahmad@awkum.edu.pk',
          },
        ],
      },
    },
  };
}

// ---------------------------------------------------------------------------
// Harness Helper
// ---------------------------------------------------------------------------

async function withServer(
  opts: {
    seed?: Record<string, Record<string, Record<string, any>>>;
    nowMs: () => number;
    chunkSize?: number;
    onBeforeNotificationWrite?: (p: {
      outboxId: string;
      recipientUid: string;
      notificationDocId: string;
      attempt: number;
    }) => Promise<void> | void;
  },
  fn: (ctx: {
    baseUrl: string;
    db: ReturnType<typeof createInMemoryDb>;
    call: (
      method: string,
      urlPath: string,
      caller: { uid: string; email: string } | null,
      body?: any
    ) => Promise<{ status: number; json: any }>;
  }) => Promise<void>
) {
  const db = createInMemoryDb(opts.seed || buildStandardSeed());
  const app = await createServerApp({
    skipVite: true,
    verifyCallerOverride: async (req) => {
      const authHeader = String(req.headers.authorization || '');
      const match = authHeader.match(/^Bearer\s+(.+)$/i);
      if (!match) return null;
      const [uid, email] = match[1].split('|');
      return {
        uid,
        email: email || `${uid}@awkum.edu.pk`,
        emailVerified: true,
        idToken: match[1],
      } satisfies InvitationVerifiedCaller;
    },
    classCancellationDbOverride: db.adapter,
    classCancellationNowOverride: opts.nowMs,
    classCancellationChunkSize: opts.chunkSize,
    classCancellationOnBeforeNotificationWrite: opts.onBeforeNotificationWrite,
    attendanceDbOverride: db.adapter,
    attendanceNowOverride: opts.nowMs,
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  const call = async (
    method: string,
    urlPath: string,
    caller: { uid: string; email: string } | null,
    body?: any
  ) => {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (caller) headers.Authorization = `Bearer ${caller.uid}|${caller.email}`;
    const res = await fetch(`${baseUrl}${urlPath}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const json = await res.json().catch(() => ({}));
    return { status: res.status, json };
  };

  try {
    await fn({ baseUrl, db, call });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

// ---------------------------------------------------------------------------
// Test Runner
// ---------------------------------------------------------------------------

interface TestCase {
  name: string;
  run: () => Promise<void>;
}

const tests: TestCase[] = [];
function test(name: string, run: () => Promise<void>) {
  tests.push({ name, run });
}

// Test A: Today's Classes multi-class/multi-section aggregation & isolation
test('Test A: Aggregates all today classes across active assignments sorted by start time, isolated from other teachers', async () => {
  const nowMs = karachiIsoMs(TEST_DATE, '08:15');
  await withServer({ nowMs: () => nowMs }, async ({ call }) => {
    const res = await call('GET', '/api/class-cancellations/teacher/today?week=1', {
      uid: 'teacher_1',
      email: 'dr.ahmad@awkum.edu.pk',
    });

    assert.equal(res.status, 200);
    assert.equal(res.json.success, true);
    assert.equal(res.json.week.length, 7);
    assert.equal(res.json.week[0].classes.length, 3);
    assert.equal(res.json.classes.length, 3);
    assert.deepEqual(
      res.json.classes.map((c: any) => `${c.startTime}:${c.subjectCode}:${c.assignedClass}`),
      [
        '09:00:PF101:BSSE - Section A',
        '10:30:DB301:BSCS - Section A',
        '13:00:PF101:BSSE - Section B',
      ]
    );
    // Teacher 2's Data Structures class must NOT appear for teacher_1
    assert.equal(
      res.json.classes.some((c: any) => c.subjectCode === 'DS201'),
      false
    );
    // Exact active enrolled student count for BSSE Section A (stu_a1 + stu_a2_cr = 2; stu_a3_revoked excluded!)
    assert.equal(res.json.classes[0].enrolledStudentCount, 2);
    assert.equal(res.json.classes[0].crIncludedInCount, true);
    assert.equal(res.json.classes[0].lifecycleStatus, 'upcoming');
    assert.equal(res.json.classes[0].canCancel, true);
  });
});

// Test B, C, D, H: Single class cancellation, recurring timetable preservation, exact section notifications, multi-section PF101 isolation
test('Tests B, C, D, H: Cancels single BSSE Section A PF101 occurrence, preserves weekly timetable & Section B PF101, notifies only active Section A students + CR deduplicated', async () => {
  const nowMs = karachiIsoMs(TEST_DATE, '08:30');
  await withServer({ nowMs: () => nowMs }, async ({ call, db }) => {
    const beforeSchedule = db.getOne('schedules', 'schedule_bsse___section_a');

    const cancelRes = await call(
      'POST',
      '/api/class-cancellations/cancel',
      { uid: 'teacher_1', email: 'dr.ahmad@awkum.edu.pk' },
      {
        recurringScheduleId: 'schedule_bsse___section_a',
        classId: 'BSSE - Section A',
        entryId: 'entry_bsse_a_pf_wed',
        subjectId: 'off_bsse_a_pf101',
        occurrenceDate: TEST_DATE,
        reason: 'Teacher Unavailable',
        note: 'Attending faculty senate meeting',
      }
    );

    assert.equal(cancelRes.status, 200);
    assert.equal(cancelRes.json.success, true);
    assert.equal(cancelRes.json.idempotent, false);
    assert.equal(cancelRes.json.cancellationCommitted, true);
    assert.equal(cancelRes.json.exception.status, 'cancelled');
    assert.equal(cancelRes.json.notificationDelivery.totalRecipients, 2);
    assert.equal(cancelRes.json.notificationDelivery.deliveredCount, 2);
    assert.equal(cancelRes.json.notificationDelivery.pushStatus, 'not_configured');

    // Test C: Recurring weekly timetable document must remain completely unmodified
    const afterSchedule = db.getOne('schedules', 'schedule_bsse___section_a');
    assert.deepEqual(afterSchedule, beforeSchedule);

    // Next Wednesday occurrence for BSSE Section A remains scheduled & upcoming!
    const overrides = db.getAll('scheduleOverrides').map((d) => d.data as ScheduleOverrideItem);
    const nextWedOccs = getOccurrencesForDate(
      afterSchedule as unknown as RecurringSchedule,
      NEXT_WEEK_DATE,
      overrides
    );
    const nextPf = nextWedOccs.find((o) => o.entryId === 'entry_bsse_a_pf_wed');
    assert.ok(nextPf);
    assert.equal(nextPf.isCancelled, false);
    assert.equal(nextPf.status, 'scheduled');

    // Test D: Verify exact notifications (stu_a1 and stu_a2_cr ONLY; zero duplicates; zero for revoked/Section B/BSCS)
    const notifications = db.getAll('notifications').map((n) => n.data);
    assert.equal(notifications.length, 2);
    const recipientUids = notifications.map((n) => n.recipientUid).sort();
    assert.deepEqual(recipientUids, ['stu_a1', 'stu_a2_cr']);
    assert.equal(notifications.some((n) => n.recipientUid === 'stu_a3_revoked'), false);
    assert.equal(notifications.some((n) => n.recipientUid === 'stu_b1'), false);
    assert.equal(notifications.some((n) => n.recipientUid === 'stu_cs1'), false);
    assert.ok(notifications[0].title.includes('Class Cancelled'));
    assert.ok(notifications[0].message.includes('Programming Fundamentals'));
    assert.ok(notifications[0].message.includes('Teacher Unavailable'));

    // Test B & H: Teacher's other classes (BSCS DB301 + BSSE Section B PF101) remain Upcoming!
    const todayAfter = await call('GET', '/api/class-cancellations/teacher/today', {
      uid: 'teacher_1',
      email: 'dr.ahmad@awkum.edu.pk',
    });
    const pfA = todayAfter.json.classes.find((c: any) => c.entryId === 'entry_bsse_a_pf_wed');
    const dbCs = todayAfter.json.classes.find((c: any) => c.entryId === 'entry_bscs_a_db_wed');
    const pfB = todayAfter.json.classes.find((c: any) => c.entryId === 'entry_bsse_b_pf_wed');
    assert.equal(pfA.lifecycleStatus, 'cancelled');
    assert.equal(dbCs.lifecycleStatus, 'upcoming');
    assert.equal(pfB.lifecycleStatus, 'upcoming');
  });
});

// Tests E, F, G: Student Dashboard live status before & at exact start time + Smart Next Class advancement & all-cancelled empty state
test('Tests E, F, G: Cancelled class stays Cancelled at start time, Smart Next Class promotes second class, and all-cancelled returns no upcoming class', async () => {
  let currentNowMs = karachiIsoMs(TEST_DATE, '08:45');
  await withServer({ nowMs: () => currentNowMs }, async ({ call, db }) => {
    // Cancel 09:00 PF101 for BSSE Section A
    await call(
      'POST',
      '/api/class-cancellations/cancel',
      { uid: 'teacher_1', email: 'dr.ahmad@awkum.edu.pk' },
      {
        recurringScheduleId: 'schedule_bsse___section_a',
        classId: 'BSSE - Section A',
        entryId: 'entry_bsse_a_pf_wed',
        subjectId: 'off_bsse_a_pf101',
        occurrenceDate: TEST_DATE,
        reason: 'Personal Emergency',
      }
    );

    const schedule = db.getOne('schedules', 'schedule_bsse___section_a') as unknown as RecurringSchedule;
    const overrides = db.getAll('scheduleOverrides').map((d) => d.data as ScheduleOverrideItem);

    // Test E & G (08:45 PKT before 09:00): PF101 is Cancelled, Smart Next Class promotes 11:00 DS201
    const stateBefore = calculateLiveScheduleState(schedule, overrides, new Date(currentNowMs));
    assert.equal(stateBefore.currentClass, undefined);
    assert.equal(stateBefore.nextClass?.entryId, 'entry_bsse_a_ds_wed');
    assert.equal(stateBefore.nextClass?.subjectCode, 'DS201');
    const cancelledBefore = stateBefore.todayOccurrences.find((o) => o.entryId === 'entry_bsse_a_pf_wed');
    assert.equal(cancelledBefore?.isCancelled, true);
    assert.equal(cancelledBefore?.teacherUid, 'teacher_1');
    assert.equal(cancelledBefore?.teacherName, 'Dr. Ahmad Khan');
    assert.equal(cancelledBefore?.cancelReason, 'Personal Emergency');

    // Test F (09:15 PKT inside cancelled class window): PF101 MUST stay Cancelled, NEVER Live!
    currentNowMs = karachiIsoMs(TEST_DATE, '09:15');
    const stateAtStart = calculateLiveScheduleState(schedule, overrides, new Date(currentNowMs));
    assert.equal(stateAtStart.currentClass, undefined);
    assert.equal(stateAtStart.nextClass?.entryId, 'entry_bsse_a_ds_wed');
    assert.equal(stateAtStart.status, 'upcoming');

    // Now cancel the second class (11:00 DS201 by teacher_2) -> ALL classes cancelled today!
    const cancel2 = await call(
      'POST',
      '/api/class-cancellations/cancel',
      { uid: 'teacher_2', email: 'prof.sana@awkum.edu.pk' },
      {
        recurringScheduleId: 'schedule_bsse___section_a',
        classId: 'BSSE - Section A',
        entryId: 'entry_bsse_a_ds_wed',
        subjectId: 'off_bsse_a_ds201',
        occurrenceDate: TEST_DATE,
        reason: 'Academic Activity',
      }
    );
    assert.equal(cancel2.status, 200);

    const overridesBoth = db.getAll('scheduleOverrides').map((d) => d.data as ScheduleOverrideItem);
    const stateAllCancelled = calculateLiveScheduleState(
      schedule,
      overridesBoth,
      new Date(currentNowMs)
    );
    assert.equal(stateAllCancelled.currentClass, undefined);
    assert.equal(stateAllCancelled.nextClass, undefined);
    assert.equal(stateAllCancelled.allCancelledToday, true);
    assert.equal(stateAllCancelled.hasCancelledToday, true);
    assert.equal(stateAllCancelled.todayOccurrences.length, 2);
  });
});

// Test I: Unauthorized teacher / revoked teacher / student / CR rejected
test('Test I: Unauthorized teacher, revoked assignment, student, and CR are strictly rejected with 403', async () => {
  const nowMs = karachiIsoMs(TEST_DATE, '08:30');
  await withServer({ nowMs: () => nowMs }, async ({ call }) => {
    const payload = {
      recurringScheduleId: 'schedule_bsse___section_a',
      classId: 'BSSE - Section A',
      entryId: 'entry_bsse_a_pf_wed',
      subjectId: 'off_bsse_a_pf101',
      occurrenceDate: TEST_DATE,
    };

    // Unrelated teacher_2 trying to cancel teacher_1's PF101
    const rTeacher2 = await call(
      'POST',
      '/api/class-cancellations/cancel',
      { uid: 'teacher_2', email: 'prof.sana@awkum.edu.pk' },
      payload
    );
    assert.equal(rTeacher2.status, 403);

    // Revoked teacher
    const rRevoked = await call(
      'POST',
      '/api/class-cancellations/cancel',
      { uid: 'teacher_revoked', email: 'former.teacher@awkum.edu.pk' },
      payload
    );
    assert.equal(rRevoked.status, 403);

    // Plain student
    const rStudent = await call(
      'POST',
      '/api/class-cancellations/cancel',
      { uid: 'stu_a1', email: 'ali.a@awkum.edu.pk' },
      payload
    );
    assert.equal(rStudent.status, 403);

    // CR (not an assigned teacher for this subject)
    const rCR = await call(
      'POST',
      '/api/class-cancellations/cancel',
      { uid: 'stu_a2_cr', email: 'fatima.cr@awkum.edu.pk' },
      payload
    );
    assert.equal(rCR.status, 403);
  });
});

// Test J: Duplicate cancellation request is idempotent
test('Test J: Duplicate cancellation request returns idempotent 200 with zero duplicate exceptions or notifications', async () => {
  const nowMs = karachiIsoMs(TEST_DATE, '08:30');
  await withServer({ nowMs: () => nowMs }, async ({ call, db }) => {
    const payload = {
      recurringScheduleId: 'schedule_bsse___section_a',
      classId: 'BSSE - Section A',
      entryId: 'entry_bsse_a_pf_wed',
      subjectId: 'off_bsse_a_pf101',
      occurrenceDate: TEST_DATE,
      reason: 'Teacher Unavailable',
    };

    const first = await call(
      'POST',
      '/api/class-cancellations/cancel',
      { uid: 'teacher_1', email: 'dr.ahmad@awkum.edu.pk' },
      payload
    );
    const second = await call(
      'POST',
      '/api/class-cancellations/cancel',
      { uid: 'teacher_1', email: 'dr.ahmad@awkum.edu.pk' },
      payload
    );

    assert.equal(first.status, 200);
    assert.equal(first.json.idempotent, false);
    assert.equal(second.status, 200);
    assert.equal(second.json.idempotent, true);
    assert.equal(db.getAll('classScheduleExceptions').length, 1);
    assert.equal(db.getAll('notifications').length, 2); // exactly 1 per active student
  });
});

// Test K: Smart Live Attendance integration + occurrence-bound temporary assistant revocation preserving saved entries
test('Test K: Cancelled class never opens live attendance or previous_class_pending, and safely revokes active occurrence-bound assistant task while preserving entries', async () => {
  const scheduledSessionId = buildDeterministicScheduledSessionId(
    'entry_bsse_a_pf_wed',
    TEST_DATE,
    '09:00'
  );
  const seed = buildStandardSeed() as any;
  const dailyAttId = 'bsse___section_a_2026-11-25';

  seed.attendanceAssistantTasks = {
    task_pf_wed: {
      id: 'task_pf_wed',
      scheduledSessionId,
      attendanceDate: TEST_DATE,
      assignedClass: 'BSSE - Section A',
      assistantUid: 'stu_a1',
      assistantName: 'Ali Raza',
      assistantEmail: 'ali.a@awkum.edu.pk',
      status: 'in_progress',
    },
  };
  seed.attendanceSessions = {
    [dailyAttId]: {
      id: dailyAttId,
      classId: 'BSSE - Section A',
      assignedClass: 'BSSE - Section A',
      date: TEST_DATE,
      attendanceDate: TEST_DATE,
      sourceScheduledSessionId: scheduledSessionId,
      workflowStatus: 'in_progress',
      finalized: false,
      currentAssistantTaskId: 'task_pf_wed',
      currentAssistantStatus: 'in_progress',
      entries: {
        stu_a1: { studentUid: 'stu_a1', status: 'present' },
      },
      records: {
        'BSSE-001': { studentId: 'BSSE-001', status: 'present' },
      },
    },
  };

  let currentNowMs = karachiIsoMs(TEST_DATE, '09:10');
  await withServer({ seed, nowMs: () => currentNowMs }, async ({ call, db }) => {
    const cancelRes = await call(
      'POST',
      '/api/class-cancellations/cancel',
      { uid: 'teacher_1', email: 'dr.ahmad@awkum.edu.pk' },
      {
        recurringScheduleId: 'schedule_bsse___section_a',
        classId: 'BSSE - Section A',
        entryId: 'entry_bsse_a_pf_wed',
        subjectId: 'off_bsse_a_pf101',
        occurrenceDate: TEST_DATE,
        reason: 'Personal Emergency',
      }
    );

    assert.equal(cancelRes.status, 200);
    assert.ok(cancelRes.json.attendanceActionTaken?.includes('Revoked'));

    // Assistant task cleanly revoked
    const taskAfter = db.getOne('attendanceAssistantTasks', 'task_pf_wed');
    assert.equal(taskAfter?.status, 'revoked');

    // Saved attendance entries preserved intact (never deleted or flipped to absent)
    const dailyAfter = db.getOne('attendanceSessions', dailyAttId);
    assert.equal(dailyAfter?.entries?.stu_a1?.status, 'present');
    assert.equal(dailyAfter?.currentAssistantTaskId, null);

    // Audit event logged
    const audits = db.getAll('attendanceAudit').map((a) => a.data);
    assert.equal(
      audits.some((a) => a.eventType === 'assistant_revoked_due_to_class_cancellation'),
      true
    );

    // Smart Live Attendance evaluation at 09:15 (during cancelled slot) and 10:40 (after cancelled slot)
    const schedule = db.getOne('schedules', 'schedule_bsse___section_a') as unknown as RecurringSchedule;
    const overrides = db.getAll('scheduleOverrides').map((d) => d.data as ScheduleOverrideItem);

    const evalDuring = evaluateLiveTimetableAttendanceState({
      schedule,
      overrides,
      existingDailyRecord: null,
      nowMs: karachiIsoMs(TEST_DATE, '09:15'),
      targetDate: TEST_DATE,
    });
    assert.notEqual(evalDuring.mode, 'live_class');
    assert.equal(evalDuring.liveSession, null);
    assert.equal(evalDuring.canMarkNow, false);

    const evalAfter = evaluateLiveTimetableAttendanceState({
      schedule,
      overrides,
      existingDailyRecord: null,
      nowMs: karachiIsoMs(TEST_DATE, '10:40'),
      targetDate: TEST_DATE,
    });
    assert.notEqual(evalAfter.mode, 'previous_class_pending');
    assert.equal(evalAfter.previousPendingSession, null);
    assert.equal(evalAfter.canMarkNow, false);
  });
});

// Test L: Daily attendance from ANOTHER valid class preserved; finalized attendance on THIS session blocks teacher cancellation
test('Test L: Preserves confirmed daily attendance from another class; blocks ordinary teacher cancellation when THIS session finalized attendance', async () => {
  const pfSessionId = buildDeterministicScheduledSessionId(
    'entry_bsse_a_pf_wed',
    TEST_DATE,
    '09:00'
  );
  const dsSessionId = buildDeterministicScheduledSessionId(
    'entry_bsse_a_ds_wed',
    TEST_DATE,
    '11:00'
  );
  const dailyAttId = 'bsse___section_a_2026-11-25';

  // Case L1: Daily attendance confirmed through PF101 (09:00) -> Teacher 2 cancels DS201 (11:00) -> ALLOWED & daily record untouched!
  const seed1 = buildStandardSeed() as any;
  seed1.attendanceSessions = {
    [dailyAttId]: {
      id: dailyAttId,
      classId: 'BSSE - Section A',
      assignedClass: 'BSSE - Section A',
      date: TEST_DATE,
      attendanceDate: TEST_DATE,
      sourceScheduledSessionId: pfSessionId,
      workflowStatus: 'confirmed',
      finalized: true,
      presentCount: 2,
      entries: {
        stu_a1: { studentUid: 'stu_a1', status: 'present' },
        stu_a2_cr: { studentUid: 'stu_a2_cr', status: 'present' },
      },
    },
  };

  await withServer(
    { seed: seed1, nowMs: () => karachiIsoMs(TEST_DATE, '10:45') },
    async ({ call, db }) => {
      const beforeAtt = db.getOne('attendanceSessions', dailyAttId);
      const cancelDs = await call(
        'POST',
        '/api/class-cancellations/cancel',
        { uid: 'teacher_2', email: 'prof.sana@awkum.edu.pk' },
        {
          recurringScheduleId: 'schedule_bsse___section_a',
          classId: 'BSSE - Section A',
          entryId: 'entry_bsse_a_ds_wed',
          subjectId: 'off_bsse_a_ds201',
          occurrenceDate: TEST_DATE,
          reason: 'Teacher Unavailable',
        }
      );
      assert.equal(cancelDs.status, 200);
      assert.deepEqual(db.getOne('attendanceSessions', dailyAttId), beforeAtt);
    }
  );

  // Case L2: Daily attendance already confirmed through THIS DS201 session -> Teacher 2 blocked with 409!
  const seed2 = buildStandardSeed() as any;
  seed2.attendanceSessions = {
    [dailyAttId]: {
      id: dailyAttId,
      classId: 'BSSE - Section A',
      assignedClass: 'BSSE - Section A',
      date: TEST_DATE,
      attendanceDate: TEST_DATE,
      sourceScheduledSessionId: dsSessionId,
      workflowStatus: 'confirmed',
      finalized: true,
    },
  };

  await withServer(
    { seed: seed2, nowMs: () => karachiIsoMs(TEST_DATE, '11:30') },
    async ({ call }) => {
      const blocked = await call(
        'POST',
        '/api/class-cancellations/cancel',
        { uid: 'teacher_2', email: 'prof.sana@awkum.edu.pk' },
        {
          recurringScheduleId: 'schedule_bsse___section_a',
          classId: 'BSSE - Section A',
          entryId: 'entry_bsse_a_ds_wed',
          subjectId: 'off_bsse_a_ds201',
          occurrenceDate: TEST_DATE,
        }
      );
      assert.equal(blocked.status, 409);
      assert.equal(blocked.json.code, 'ATTENDANCE_ALREADY_FINALIZED');
    }
  );
});

// Test M: Restore Class workflow (before end time by teacher, blocked after end time for teacher, allowed for Master Admin)
test('Test M: Restore Class restores occurrence before end time, notifies students, preserves history, and blocks teacher after end time while allowing Master Admin', async () => {
  let currentNowMs = karachiIsoMs(TEST_DATE, '08:30');
  await withServer({ nowMs: () => currentNowMs }, async ({ call, db }) => {
    const cancelRes = await call(
      'POST',
      '/api/class-cancellations/cancel',
      { uid: 'teacher_1', email: 'dr.ahmad@awkum.edu.pk' },
      {
        recurringScheduleId: 'schedule_bsse___section_a',
        classId: 'BSSE - Section A',
        entryId: 'entry_bsse_a_pf_wed',
        subjectId: 'off_bsse_a_pf101',
        occurrenceDate: TEST_DATE,
        reason: 'Teacher Unavailable',
      }
    );
    assert.equal(cancelRes.status, 200);
    const exceptionId = cancelRes.json.exception.id;

    // Restore at 08:45 PKT (before 10:30 end time) -> succeeds!
    currentNowMs = karachiIsoMs(TEST_DATE, '08:45');
    const restoreRes = await call(
      'POST',
      '/api/class-cancellations/restore',
      { uid: 'teacher_1', email: 'dr.ahmad@awkum.edu.pk' },
      { exceptionId, reason: 'Meeting postponed; lecture will proceed.' }
    );
    assert.equal(restoreRes.status, 200);
    assert.equal(restoreRes.json.restorationCommitted, true);
    assert.equal(restoreRes.json.exception.status, 'restored');
    // Original cancellation history preserved!
    assert.equal(restoreRes.json.exception.history.length, 2);
    assert.equal(restoreRes.json.exception.history[0].action, 'cancelled');
    assert.equal(restoreRes.json.exception.history[1].action, 'restored');
    assert.equal(restoreRes.json.notificationDelivery.deliveredCount, 2);

    // Student schedule & Smart Live Attendance immediately treat restored slot as active again!
    const schedule = db.getOne('schedules', 'schedule_bsse___section_a') as unknown as RecurringSchedule;
    const overrides = db.getAll('scheduleOverrides').map((d) => d.data as ScheduleOverrideItem);
    const state = calculateLiveScheduleState(schedule, overrides, new Date(currentNowMs));
    assert.equal(state.nextClass?.entryId, 'entry_bsse_a_pf_wed');
    assert.equal(state.nextClass?.isCancelled, false);

    // Re-cancel at 08:50, then jump to 11:00 (after 10:30 end time): teacher restore blocked, Master Admin allowed!
    currentNowMs = karachiIsoMs(TEST_DATE, '08:50');
    const recancel = await call(
      'POST',
      '/api/class-cancellations/cancel',
      { uid: 'teacher_1', email: 'dr.ahmad@awkum.edu.pk' },
      {
        recurringScheduleId: 'schedule_bsse___section_a',
        classId: 'BSSE - Section A',
        entryId: 'entry_bsse_a_pf_wed',
        subjectId: 'off_bsse_a_pf101',
        occurrenceDate: TEST_DATE,
      }
    );
    assert.equal(recancel.status, 200);

    currentNowMs = karachiIsoMs(TEST_DATE, '11:00');
    const teacherLateRestore = await call(
      'POST',
      '/api/class-cancellations/restore',
      { uid: 'teacher_1', email: 'dr.ahmad@awkum.edu.pk' },
      { exceptionId }
    );
    assert.equal(teacherLateRestore.status, 409);

    const adminLateRestore = await call(
      'POST',
      '/api/class-cancellations/restore',
      { uid: 'admin_1', email: 'hasnainbuilds724656@gmail.com' },
      { exceptionId, reason: 'Administrative correction' }
    );
    assert.equal(adminLateRestore.status, 200);
    assert.equal(adminLateRestore.json.exception.status, 'restored');
  });
});

// Test N: Large section (130 students) chunked notification fan-out
test('Test N: Large section (130 active students) receives chunked idempotent notifications with zero duplicates', async () => {
  const seed = buildStandardSeed() as any;
  for (let i = 1; i <= 128; i++) {
    const uid = `stu_bulk_${i}`;
    seed.users[uid] = {
      uid,
      email: `student${i}@awkum.edu.pk`,
      name: `Student ${i}`,
      role: 'student',
      roles: ['student'],
      assignedClass: 'BSSE - Section A',
      sectionId: 'sec_bsse_a',
      status: 'active',
    };
    seed.studentEnrollments[`enr_bulk_${i}`] = {
      id: `enr_bulk_${i}`,
      studentUid: uid,
      studentEmail: `student${i}@awkum.edu.pk`,
      studentName: `Student ${i}`,
      classId: 'cls_bsse',
      className: 'BSSE',
      sectionId: 'sec_bsse_a',
      sectionName: 'A',
      assignedClass: 'BSSE - Section A',
      status: 'active',
    };
  }

  await withServer(
    { seed, nowMs: () => karachiIsoMs(TEST_DATE, '08:20'), chunkSize: 25 },
    async ({ call, db }) => {
      const cancelRes = await call(
        'POST',
        '/api/class-cancellations/cancel',
        { uid: 'teacher_1', email: 'dr.ahmad@awkum.edu.pk' },
        {
          recurringScheduleId: 'schedule_bsse___section_a',
          classId: 'BSSE - Section A',
          entryId: 'entry_bsse_a_pf_wed',
          subjectId: 'off_bsse_a_pf101',
          occurrenceDate: TEST_DATE,
        }
      );

      assert.equal(cancelRes.status, 200);
      assert.equal(cancelRes.json.notificationDelivery.totalRecipients, 130);
      assert.equal(cancelRes.json.notificationDelivery.deliveredCount, 130);
      assert.equal(cancelRes.json.notificationDelivery.failedCount, 0);

      const notifs = db.getAll('notifications');
      assert.equal(notifs.length, 130);
      const uniqueUids = new Set(notifs.map((n) => n.data.recipientUid));
      assert.equal(uniqueUids.size, 130);
    }
  );
});

// Test O: Notification failure after cancellation commit -> cancellation persists, retry delivers remaining cleanly
test('Test O: Transient notification failure does not roll back cancellation and retry completes delivery without duplicates', async () => {
  let failStuA2 = true;
  await withServer(
    {
      nowMs: () => karachiIsoMs(TEST_DATE, '08:25'),
      onBeforeNotificationWrite: ({ recipientUid }) => {
        if (failStuA2 && recipientUid === 'stu_a2_cr') {
          throw new Error('Simulated transient Firestore write timeout');
        }
      },
    },
    async ({ call, db }) => {
      const cancelRes = await call(
        'POST',
        '/api/class-cancellations/cancel',
        { uid: 'teacher_1', email: 'dr.ahmad@awkum.edu.pk' },
        {
          recurringScheduleId: 'schedule_bsse___section_a',
          classId: 'BSSE - Section A',
          entryId: 'entry_bsse_a_pf_wed',
          subjectId: 'off_bsse_a_pf101',
          occurrenceDate: TEST_DATE,
        }
      );

      assert.equal(cancelRes.status, 200);
      assert.equal(cancelRes.json.cancellationCommitted, true);
      assert.equal(cancelRes.json.exception.status, 'cancelled');
      assert.equal(cancelRes.json.notificationDelivery.status, 'partial_failure');
      assert.equal(cancelRes.json.notificationDelivery.deliveredCount, 1);
      assert.equal(cancelRes.json.notificationDelivery.failedCount, 1);
      assert.equal(cancelRes.json.notificationDelivery.canRetry, true);

      const outboxId = cancelRes.json.notificationDelivery.outboxId;
      // Now recover and retry outbox
      failStuA2 = false;
      const retryRes = await call(
        'POST',
        `/api/class-cancellations/outbox/${encodeURIComponent(outboxId)}/retry`,
        { uid: 'teacher_1', email: 'dr.ahmad@awkum.edu.pk' },
        {}
      );

      assert.equal(retryRes.status, 200);
      assert.equal(retryRes.json.notificationDelivery.status, 'completed');
      assert.equal(retryRes.json.notificationDelivery.deliveredCount, 2);
      assert.equal(retryRes.json.notificationDelivery.failedCount, 0);
      assert.equal(db.getAll('notifications').length, 2); // zero duplicates
    }
  );
});

// Test P: Completed / past class cancellation rejected
test('Test P: Completed and past scheduled class occurrences cannot be cancelled', async () => {
  await withServer({ nowMs: () => karachiIsoMs(TEST_DATE, '10:35') }, async ({ call }) => {
    // 09:00–10:30 PF101 already ended at 10:30
    const res = await call(
      'POST',
      '/api/class-cancellations/cancel',
      { uid: 'teacher_1', email: 'dr.ahmad@awkum.edu.pk' },
      {
        recurringScheduleId: 'schedule_bsse___section_a',
        classId: 'BSSE - Section A',
        entryId: 'entry_bsse_a_pf_wed',
        subjectId: 'off_bsse_a_pf101',
        occurrenceDate: TEST_DATE,
      }
    );
    assert.equal(res.status, 409);
    assert.equal(res.json.code, 'CLASS_ALREADY_COMPLETED');

    // Past date rejected
    const pastRes = await call(
      'POST',
      '/api/class-cancellations/cancel',
      { uid: 'teacher_1', email: 'dr.ahmad@awkum.edu.pk' },
      {
        recurringScheduleId: 'schedule_bsse___section_a',
        classId: 'BSSE - Section A',
        entryId: 'entry_bsse_a_pf_wed',
        subjectId: 'off_bsse_a_pf101',
        occurrenceDate: '2026-11-18',
      }
    );
    assert.equal(pastRes.status, 409);
    assert.equal(pastRes.json.code, 'PAST_DATE_NOT_ALLOWED');
  });
});

// Static Security Rules & UI Contract Verification
test('Static Verification: firestore.rules enforces least-privilege exception/outbox rules and TeacherLayout exposes Today’s Classes', async () => {
  const rulesText = fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf8');
  assert.ok(rulesText.includes('match /classScheduleExceptions/{exceptionId}'));
  assert.ok(rulesText.includes('match /notificationOutbox/{eventId}'));
  assert.ok(rulesText.includes('allow create: if isAdmin() || isRepForDoc(request.resource.data) || isActiveTeacher();'));
  assert.ok(rulesText.includes("request.resource.data.get('teacherUid', '') == request.auth.uid"));

  const teacherLayoutText = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/teacher/TeacherLayout.tsx'),
    'utf8'
  );
  assert.ok(teacherLayoutText.includes("id: 'today-classes'"));
  assert.ok(teacherLayoutText.includes("label: \"My Schedule\""));
  assert.ok(teacherLayoutText.includes('TeacherTodaysClassesView'));

  // Verify deterministic exception ID matches scheduleOverrides convention
  assert.equal(
    buildDeterministicExceptionId('BSSE - Section A', TEST_DATE, 'entry_bsse_a_pf_wed'),
    'bsse___section_a_2026-11-25_entry_bsse_a_pf_wed'
  );
});

async function runAll() {
  let passed = 0;
  let failed = 0;
  for (const t of tests) {
    try {
      await t.run();
      console.log(`PASS  ${t.name}`);
      passed++;
    } catch (err: any) {
      console.error(`FAIL  ${t.name}`);
      console.error('      ', err?.stack || err?.message || err);
      failed++;
    }
  }
  console.log(`\nClass Cancellation Test Suite: ${passed}/${tests.length} passed, ${failed} failed.`);
  if (failed > 0) process.exit(1);
}

void runAll();
