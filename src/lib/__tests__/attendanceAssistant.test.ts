import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createServerApp } from '../../../server';
import type {
  SmartAttendanceDbAdapter,
  SmartAttendanceVerifiedCaller,
} from '../../server/smartAttendanceHandler';
import type { TeacherInvitationTxContext } from '../../server/teacherInvitationHandler';
import type { RecurringSchedule, ScheduleOverrideItem } from '../scheduleEngine';
import {
  buildTeacherWhatsAppMessage,
  computeAttendanceEntryCounts,
  computeKarachiDayCutoffMs,
  evaluateLiveTimetableAttendanceState,
  getDeterministicDailyAttendanceId,
  getKarachiDateString,
  isAttendanceAssistantTaskEffectivelyActive,
  normalizePakistaniWhatsAppNumber,
  sortAttendanceEntries,
  type DailyAttendanceEntry,
} from '../smartAttendancePolicy';
import {
  ATTENDANCE_IMAGE_MAX_STUDENTS_PER_PAGE,
  paginateAttendanceRows,
} from '../attendanceImageService';

// ---------------------------------------------------------------------------
// Transactional In-Memory Firestore Adapter (mirrors server.ts adapter contract)
// ---------------------------------------------------------------------------
function createInMemoryAttendanceDb(
  initial?: Record<string, Record<string, Record<string, any>>>
): {
  store: Map<string, Map<string, Record<string, any>>>;
  adapter: SmartAttendanceDbAdapter;
} {
  const store = new Map<string, Map<string, Record<string, any>>>();
  if (initial) {
    for (const [col, docs] of Object.entries(initial)) {
      const colMap = new Map<string, Record<string, any>>();
      for (const [id, data] of Object.entries(docs)) {
        colMap.set(id, structuredClone(data));
      }
      store.set(col, colMap);
    }
  }

  let autoSeq = 1;
  let txChain: Promise<unknown> = Promise.resolve();

  const readDoc = (col: string, docId: string): Record<string, any> | null => {
    const val = store.get(col)?.get(docId);
    return val ? structuredClone(val) : null;
  };

  const writeDoc = (col: string, docId: string, data: Record<string, any>): void => {
    if (!store.has(col)) store.set(col, new Map());
    store.get(col)!.set(docId, structuredClone(data));
  };

  const patchDoc = (col: string, docId: string, partialData: Record<string, any>): void => {
    if (!store.has(col)) store.set(col, new Map());
    const existing = store.get(col)!.get(docId) || {};
    const cleanEntries = Object.entries(partialData).filter(([, v]) => v !== undefined);
    store.get(col)!.set(docId, {
      ...structuredClone(existing),
      ...structuredClone(Object.fromEntries(cleanEntries)),
    });
  };

  const matchesFilters = (
    data: Record<string, any>,
    filters: Array<{ field: string; op?: string; value: any }>
  ): boolean =>
    filters.every((f) => {
      const op = f.op || 'EQUAL';
      const val = data?.[f.field];
      if (op === 'EQUAL') return val === f.value;
      if (op === 'NOT_EQUAL') return val !== f.value;
      if (op === 'IN') return Array.isArray(f.value) && f.value.includes(val);
      return true;
    });

  const listCollection = (
    col: string,
    maxDocs = 2000
  ): Array<{ id: string; data: Record<string, any> }> => {
    const colMap = store.get(col);
    if (!colMap) return [];
    const out: Array<{ id: string; data: Record<string, any> }> = [];
    for (const [id, data] of colMap.entries()) {
      if (out.length >= maxDocs) break;
      out.push({ id, data: structuredClone(data) });
    }
    return out;
  };

  const adapter: SmartAttendanceDbAdapter = {
    async getDoc(col, docId) {
      return readDoc(col, docId);
    },
    async listDocs(col, _idToken, maxDocs = 2000) {
      return listCollection(col, maxDocs);
    },
    async queryDocs(col, filters, _idToken, maxDocs = 500) {
      return listCollection(col, 5000)
        .filter((d) => matchesFilters(d.data, filters))
        .slice(0, maxDocs);
    },
    async findInvitationByCode() {
      return null;
    },
    async setDoc(col, docId, data) {
      writeDoc(col, docId, data);
    },
    async patchDoc(col, docId, data) {
      patchDoc(col, docId, data);
    },
    async addDoc(col, data) {
      const id = `auto_${autoSeq++}`;
      writeDoc(col, id, data);
      return id;
    },
    async runTransaction<T>(
      _idToken: string,
      fn: (tx: TeacherInvitationTxContext) => Promise<T>
    ): Promise<T> {
      const run = async () => {
        const snapshot = new Map<string, Map<string, Record<string, any>>>();
        for (const [col, docs] of store.entries()) {
          const copy = new Map<string, Record<string, any>>();
          for (const [id, data] of docs.entries()) {
            copy.set(id, structuredClone(data));
          }
          snapshot.set(col, copy);
        }

        const stagedWrites: Array<{
          col: string;
          docId: string;
          mode: 'set' | 'patch';
          data: Record<string, any>;
        }> = [];

        const txCtx: TeacherInvitationTxContext = {
          async getDoc(col, docId) {
            let current = readDoc(col, docId);
            for (const w of stagedWrites) {
              if (w.col !== col || w.docId !== docId) continue;
              current =
                w.mode === 'set'
                  ? structuredClone(w.data)
                  : { ...(current || {}), ...structuredClone(w.data) };
            }
            return current;
          },
          async listDocs(col, maxDocs = 2000) {
            const base = new Map<string, Record<string, any>>();
            for (const item of listCollection(col, maxDocs)) {
              base.set(item.id, item.data);
            }
            for (const w of stagedWrites) {
              if (w.col !== col) continue;
              const prev = base.get(w.docId) || {};
              base.set(
                w.docId,
                w.mode === 'set' ? structuredClone(w.data) : { ...prev, ...structuredClone(w.data) }
              );
            }
            return Array.from(base.entries()).map(([id, data]) => ({ id, data }));
          },
          async queryDocs(col, filters, maxDocs = 500) {
            const base = new Map<string, Record<string, any>>();
            for (const item of listCollection(col, 5000)) {
              base.set(item.id, item.data);
            }
            for (const w of stagedWrites) {
              if (w.col !== col) continue;
              const prev = base.get(w.docId) || {};
              base.set(
                w.docId,
                w.mode === 'set' ? structuredClone(w.data) : { ...prev, ...structuredClone(w.data) }
              );
            }
            return Array.from(base.entries())
              .filter(([, data]) => matchesFilters(data, filters))
              .slice(0, maxDocs)
              .map(([id, data]) => ({ id, data }));
          },
          async findInvitationByCode() {
            return null;
          },
          async setDoc(col, docId, data) {
            stagedWrites.push({ col, docId, mode: 'set', data: structuredClone(data) });
          },
          async patchDoc(col, docId, data) {
            stagedWrites.push({ col, docId, mode: 'patch', data: structuredClone(data) });
          },
          async addDoc(col, data) {
            const id = `auto_${autoSeq++}`;
            stagedWrites.push({ col, docId: id, mode: 'set', data: structuredClone(data) });
            return id;
          },
        };

        try {
          const res = await fn(txCtx);
          for (const w of stagedWrites) {
            if (w.mode === 'set') writeDoc(w.col, w.docId, w.data);
            else patchDoc(w.col, w.docId, w.data);
          }
          return res;
        } catch (err) {
          store.clear();
          for (const [col, docs] of snapshot.entries()) {
            store.set(col, docs);
          }
          throw err;
        }
      };

      const next = txChain.then(run, run);
      txChain = next.catch(() => {});
      return next;
    },
  };

  return { store, adapter };
}

// ---------------------------------------------------------------------------
// Realistic Seed Data for AWKUM ClassHub (Monday 2026-11-23 PKT)
// ---------------------------------------------------------------------------
const TEST_DATE = '2026-11-23'; // Monday
const EXPECTED_DAILY_ID = getDeterministicDailyAttendanceId('BSCS 3A', TEST_DATE);

function pktMs(timeHHmm: string, dateIso = TEST_DATE): number {
  const [y, m, d] = dateIso.split('-').map(Number);
  const [hh, mm] = timeHHmm.split(':').map(Number);
  return Date.UTC(y, m - 1, d, hh - 5, mm, 0, 0);
}

const TOKENS: Record<string, SmartAttendanceVerifiedCaller> = {
  crA: { uid: 'uid_cr_a', email: 'cr.a@awkum.edu.pk', idToken: 'tok_crA' },
  crA2: { uid: 'uid_cr_a2', email: 'cr.a2@awkum.edu.pk', idToken: 'tok_crA2' },
  crB: { uid: 'uid_cr_b', email: 'cr.b@awkum.edu.pk', idToken: 'tok_crB' },
  student1: { uid: 'uid_stu_1', email: 'ali@awkum.edu.pk', idToken: 'tok_stu1' },
  student2: { uid: 'uid_stu_2', email: 'bilal@awkum.edu.pk', idToken: 'tok_stu2' },
  student3: { uid: 'uid_stu_3', email: 'sara@awkum.edu.pk', idToken: 'tok_stu3' },
  studentB: { uid: 'uid_stu_b', email: 'other@awkum.edu.pk', idToken: 'tok_stuB' },
  teacher1: { uid: 'uid_teacher_1', email: 'dr.khan@awkum.edu.pk', idToken: 'tok_t1' },
  teacher2: { uid: 'uid_teacher_2', email: 'dr.tariq@awkum.edu.pk', idToken: 'tok_t2' },
  teacherOther: { uid: 'uid_teacher_other', email: 'other.t@awkum.edu.pk', idToken: 'tok_tOther' },
  admin: { uid: 'uid_admin', email: 'hasnainbuilds724656@gmail.com', idToken: 'tok_admin' },
};

function buildPublishedSchedule(): RecurringSchedule {
  return {
    id: 'schedule_bscs_3a',
    classId: 'BSCS 3A',
    status: 'published',
    version: 1,
    updatedAt: '2026-11-01T00:00:00.000Z',
    items: [
      {
        id: 'slot_mon_dsa',
        day: 'mon',
        subjectId: 'subj_dsa',
        subjectName: 'Data Structures & Algorithms',
        subjectCode: 'CS-301',
        teacherUid: 'uid_teacher_1',
        teacherName: 'Dr. Kamran Khan',
        teacherEmail: 'dr.khan@awkum.edu.pk',
        startTime: '09:00',
        endTime: '10:30',
        room: 'CS Lab 1',
      },
      {
        id: 'slot_mon_os',
        day: 'mon',
        subjectId: 'subj_os',
        subjectName: 'Operating Systems',
        subjectCode: 'CS-302',
        teacherUid: 'uid_teacher_2',
        teacherName: 'Dr. Tariq Mehmood',
        teacherEmail: 'dr.tariq@awkum.edu.pk',
        startTime: '11:30',
        endTime: '13:00',
        room: 'Room 204',
      },
    ],
  };
}

function buildSeedState(extra?: Partial<Record<string, Record<string, Record<string, any>>>>) {
  const base: Record<string, Record<string, Record<string, any>>> = {
    users: {
      uid_cr_a: {
        uid: 'uid_cr_a',
        name: 'Hamza CR',
        email: 'cr.a@awkum.edu.pk',
        studentId: 'AWKUM-CS-001',
        role: 'cr',
        roles: ['student', 'cr'],
        crStatus: 'active',
        status: 'active',
        assignedClass: 'BSCS 3A',
        classId: 'cls_bscs3',
        className: 'BSCS 3rd',
        sectionId: 'sec_3a',
        sectionName: 'Section A',
        academicSession: 'Fall 2026',
      },
      uid_cr_a2: {
        uid: 'uid_cr_a2',
        name: 'Usman Co-CR',
        email: 'cr.a2@awkum.edu.pk',
        studentId: 'AWKUM-CS-002',
        role: 'cr',
        roles: ['student', 'cr'],
        crStatus: 'active',
        status: 'active',
        assignedClass: 'BSCS 3A',
        classId: 'cls_bscs3',
        className: 'BSCS 3rd',
        sectionId: 'sec_3a',
        sectionName: 'Section A',
        academicSession: 'Fall 2026',
      },
      uid_cr_b: {
        uid: 'uid_cr_b',
        name: 'Zainab CR-B',
        email: 'cr.b@awkum.edu.pk',
        studentId: 'AWKUM-CS-201',
        role: 'cr',
        roles: ['student', 'cr'],
        crStatus: 'active',
        status: 'active',
        assignedClass: 'BSCS 3B',
        classId: 'cls_bscs3',
        className: 'BSCS 3rd',
        sectionId: 'sec_3b',
        sectionName: 'Section B',
        academicSession: 'Fall 2026',
      },
      uid_stu_1: {
        uid: 'uid_stu_1',
        name: 'Ali Raza',
        email: 'ali@awkum.edu.pk',
        studentId: 'AWKUM-CS-010',
        role: 'student',
        roles: ['student'],
        status: 'active',
        assignedClass: 'BSCS 3A',
        classId: 'cls_bscs3',
        className: 'BSCS 3rd',
        sectionId: 'sec_3a',
        sectionName: 'Section A',
      },
      uid_stu_2: {
        uid: 'uid_stu_2',
        name: 'Bilal Ahmad',
        email: 'bilal@awkum.edu.pk',
        studentId: 'AWKUM-CS-011',
        role: 'student',
        roles: ['student'],
        status: 'active',
        assignedClass: 'BSCS 3A',
        classId: 'cls_bscs3',
        className: 'BSCS 3rd',
        sectionId: 'sec_3a',
        sectionName: 'Section A',
      },
      uid_stu_3: {
        uid: 'uid_stu_3',
        name: 'Sara Noor',
        email: 'sara@awkum.edu.pk',
        studentId: 'AWKUM-CS-012',
        role: 'student',
        roles: ['student'],
        status: 'active',
        assignedClass: 'BSCS 3A',
        classId: 'cls_bscs3',
        className: 'BSCS 3rd',
        sectionId: 'sec_3a',
        sectionName: 'Section A',
      },
      uid_stu_b: {
        uid: 'uid_stu_b',
        name: 'Other Section Student',
        email: 'other@awkum.edu.pk',
        studentId: 'AWKUM-CS-210',
        role: 'student',
        roles: ['student'],
        status: 'active',
        assignedClass: 'BSCS 3B',
        classId: 'cls_bscs3',
        className: 'BSCS 3rd',
        sectionId: 'sec_3b',
        sectionName: 'Section B',
      },
      uid_teacher_1: {
        uid: 'uid_teacher_1',
        name: 'Dr. Kamran Khan',
        email: 'dr.khan@awkum.edu.pk',
        role: 'teacher',
        teacherStatus: 'active',
        status: 'active',
        phone: '0300-1234567',
        assignedSubjectIds: ['subj_dsa'],
      },
      uid_teacher_2: {
        uid: 'uid_teacher_2',
        name: 'Dr. Tariq Mehmood',
        email: 'dr.tariq@awkum.edu.pk',
        role: 'teacher',
        teacherStatus: 'active',
        status: 'active',
        // Deliberately no phone number registered to test graceful unavailable state
        assignedSubjectIds: ['subj_os'],
      },
      uid_teacher_other: {
        uid: 'uid_teacher_other',
        name: 'Prof. Unrelated',
        email: 'other.t@awkum.edu.pk',
        role: 'teacher',
        teacherStatus: 'active',
        status: 'active',
        phone: '03119876543',
        assignedSubjectIds: ['subj_other_sec'],
      },
      uid_admin: {
        uid: 'uid_admin',
        name: 'Master Admin',
        email: 'hasnainbuilds724656@gmail.com',
        role: 'master_admin',
        status: 'active',
      },
    },
    subjects: {
      subj_dsa: {
        id: 'subj_dsa',
        name: 'Data Structures & Algorithms',
        code: 'CS-301',
        assignedClass: 'BSCS 3A',
        sectionId: 'sec_3a',
        teacherUid: 'uid_teacher_1',
        assignedTeacher: 'Dr. Kamran Khan',
      },
      subj_os: {
        id: 'subj_os',
        name: 'Operating Systems',
        code: 'CS-302',
        assignedClass: 'BSCS 3A',
        sectionId: 'sec_3a',
        teacherUid: 'uid_teacher_2',
        assignedTeacher: 'Dr. Tariq Mehmood',
      },
      subj_other_sec: {
        id: 'subj_other_sec',
        name: 'Compiler Construction',
        code: 'CS-401',
        assignedClass: 'BSCS 3B',
        sectionId: 'sec_3b',
        teacherUid: 'uid_teacher_other',
        assignedTeacher: 'Prof. Unrelated',
      },
    },
    subjectTeacherAssignments: {
      sta_dsa: {
        subjectId: 'subj_dsa',
        subjectName: 'Data Structures & Algorithms',
        subjectCode: 'CS-301',
        teacherUid: 'uid_teacher_1',
        teacherName: 'Dr. Kamran Khan',
        assignedClass: 'BSCS 3A',
        sectionId: 'sec_3a',
        status: 'active',
      },
      sta_os: {
        subjectId: 'subj_os',
        subjectName: 'Operating Systems',
        subjectCode: 'CS-302',
        teacherUid: 'uid_teacher_2',
        teacherName: 'Dr. Tariq Mehmood',
        assignedClass: 'BSCS 3A',
        sectionId: 'sec_3a',
        status: 'active',
      },
      sta_other: {
        subjectId: 'subj_other_sec',
        subjectName: 'Compiler Construction',
        subjectCode: 'CS-401',
        teacherUid: 'uid_teacher_other',
        teacherName: 'Prof. Unrelated',
        assignedClass: 'BSCS 3B',
        sectionId: 'sec_3b',
        status: 'active',
      },
    },
    schedules: {
      schedule_bscs_3a: buildPublishedSchedule() as any,
    },
    scheduleOverrides: {},
    attendanceSessions: {},
    attendanceAssistantTasks: {},
    attendanceShareHistory: {},
    attendanceAudit: {},
  };

  if (extra) {
    for (const [col, docs] of Object.entries(extra)) {
      base[col] = { ...(base[col] || {}), ...(docs || {}) };
    }
  }
  return base;
}

async function startTestHarness(
  initialState: Record<string, Record<string, Record<string, any>>>,
  getNow: () => number
) {
  const { store, adapter } = createInMemoryAttendanceDb(initialState);
  const queries: Array<{ col: string; fields: string[] }> = [];
  const queryDocs = adapter.queryDocs!.bind(adapter);
  adapter.queryDocs = (col, filters, token, max) => {
    queries.push({ col, fields: filters.map(f => f.field) });
    return queryDocs(col, filters, token, max);
  };
  const app = await createServerApp({
    skipVite: true,
    verifyCallerOverride: async (req) => {
      const authHeader = String(req.headers.authorization || '');
      const token = authHeader.replace(/^Bearer\s+/i, '').trim();
      const match = Object.values(TOKENS).find((t) => t.idToken === token);
      return match || null;
    },
    attendanceDbOverride: adapter,
    attendanceNowOverride: getNow,
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const baseUrl = `http://127.0.0.1:${port}`;

  async function api(
    method: 'GET' | 'POST',
    endpoint: string,
    token?: string,
    body?: Record<string, any>
  ): Promise<{ status: number; data: any }> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(`${baseUrl}${endpoint}`, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    return { status: res.status, data };
  }

  return {
    store,
    queries,
    api,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

// ===========================================================================
// 1. UNIT & POLICY TESTS
// ===========================================================================
test('Policy: Pakistani WhatsApp normalization handles valid formats and rejects malformed numbers', () => {
  const cases: Array<[string, string, string]> = [
    ['03001234567', '+923001234567', '923001234567'],
    ['0300-1234567', '+923001234567', '923001234567'],
    ['+92 300 123 4567', '+923001234567', '923001234567'],
    ['00923001234567', '+923001234567', '923001234567'],
    ['923121112233', '+923121112233', '923121112233'],
  ];
  for (const [input, expectedE164, expectedWa] of cases) {
    const res = normalizePakistaniWhatsAppNumber(input);
    assert.equal(res.valid, true, `Expected ${input} to be valid`);
    assert.equal(res.normalizedE164, expectedE164);
    assert.equal(res.waDigits, expectedWa);
  }

  for (const invalid of ['', '12345', '04212345678', '+922001234567', 'not-a-phone']) {
    const res = normalizePakistaniWhatsAppNumber(invalid);
    assert.equal(res.valid, false, `Expected ${invalid} to be invalid`);
  }
});

test('Policy: Karachi day cutoff and live timetable state transitions cover all temporal windows', () => {
  const cutoffMs = computeKarachiDayCutoffMs(TEST_DATE, '23:59');
  assert.equal(new Date(cutoffMs).toISOString(), '2026-11-23T18:59:59.999Z');
  assert.equal(getKarachiDateString(pktMs('10:00')), TEST_DATE);
  assert.equal(EXPECTED_DAILY_ID, 'BSCS_3A_2026-11-23');

  const schedule = buildPublishedSchedule();

  // Before first class (08:30 PKT)
  const before = evaluateLiveTimetableAttendanceState({
    schedule,
    overrides: [],
    existingDailyRecord: null,
    nowMs: pktMs('08:30'),
    targetDate: TEST_DATE,
    cutoffHHmm: '23:59',
  });
  assert.equal(before.mode, 'before_class');
  assert.equal(before.canMarkNow, false);
  assert.equal(before.nextSession?.entryId, 'slot_mon_dsa');

  // Exact class start (09:00 PKT) -> live_class
  const live = evaluateLiveTimetableAttendanceState({
    schedule,
    overrides: [],
    existingDailyRecord: null,
    nowMs: pktMs('09:00'),
    targetDate: TEST_DATE,
    cutoffHHmm: '23:59',
  });
  assert.equal(live.mode, 'live_class');
  assert.equal(live.canMarkNow, true);
  assert.equal(live.liveSession?.entryId, 'slot_mon_dsa');

  // Free period (10:45 between 10:30 and 11:30) with incomplete earlier class -> previous_class_pending
  const freePeriod = evaluateLiveTimetableAttendanceState({
    schedule,
    overrides: [],
    existingDailyRecord: null,
    nowMs: pktMs('10:45'),
    targetDate: TEST_DATE,
    cutoffHHmm: '23:59',
  });
  assert.equal(freePeriod.mode, 'previous_class_pending');
  assert.equal(freePeriod.isFreePeriod, true);
  assert.equal(freePeriod.canMarkNow, true);
  assert.equal(freePeriod.previousPendingSession?.entryId, 'slot_mon_dsa');

  // Already confirmed daily record -> completed even during second class!
  const alreadyDone = evaluateLiveTimetableAttendanceState({
    schedule,
    overrides: [],
    existingDailyRecord: {
      finalized: true,
      workflowStatus: 'confirmed',
      attendanceDate: TEST_DATE,
      sourceScheduledSessionId: null,
      cutoffTimeKarachi: '23:59',
      cutoffAtMs: cutoffMs,
    },
    nowMs: pktMs('12:00'),
    targetDate: TEST_DATE,
    cutoffHHmm: '23:59',
  });
  assert.equal(alreadyDone.mode, 'completed');
  assert.equal(alreadyDone.canMarkNow, false);

  // Overlapping classes -> schedule_conflict blocks marking & sharing
  const overlappingSchedule: RecurringSchedule = {
    ...schedule,
    items: [
      schedule.items[0],
      { ...schedule.items[1], startTime: '09:15', endTime: '10:45' },
    ],
  };
  const overlapping = evaluateLiveTimetableAttendanceState({
    schedule: overlappingSchedule,
    overrides: [],
    existingDailyRecord: null,
    nowMs: pktMs('09:30'),
    targetDate: TEST_DATE,
    cutoffHHmm: '23:59',
  });
  assert.equal(overlapping.mode, 'schedule_conflict');
  assert.equal(overlapping.canMarkNow, false);
  assert.equal(overlapping.conflictSessions.length, 2);

  // Cancelled class excluded via ScheduleOverrideItem
  const cancelledOverrides: ScheduleOverrideItem[] = [
    {
      id: 'ov_1',
      classId: 'BSCS 3A',
      date: TEST_DATE,
      entryId: 'slot_mon_dsa',
      type: 'cancelled',
      reason: 'Faculty meeting',
      createdAt: '2026-11-23T00:00:00Z',
      createdBy: 'uid_cr_a',
    },
    {
      id: 'ov_2',
      classId: 'BSCS 3A',
      date: TEST_DATE,
      entryId: 'slot_mon_os',
      type: 'cancelled',
      reason: 'Lab maintenance',
      createdAt: '2026-11-23T00:00:00Z',
      createdBy: 'uid_cr_a',
    },
  ];
  const cancelledOnly = evaluateLiveTimetableAttendanceState({
    schedule,
    overrides: cancelledOverrides,
    existingDailyRecord: null,
    nowMs: pktMs('09:30'),
    targetDate: TEST_DATE,
    cutoffHHmm: '23:59',
  });
  assert.equal(cancelledOnly.mode, 'no_classes');
  assert.equal(cancelledOnly.canMarkNow, false);

  // After cutoff -> expired
  const expired = evaluateLiveTimetableAttendanceState({
    schedule,
    overrides: [],
    existingDailyRecord: null,
    nowMs: cutoffMs + 60_000,
    targetDate: TEST_DATE,
    cutoffHHmm: '23:59',
  });
  assert.equal(expired.mode, 'expired');
  assert.equal(expired.canMarkNow, false);
});

test('Policy: Paginated attendance image splits large rosters cleanly (<= 40 per page) and formats WhatsApp message', () => {
  const rows: DailyAttendanceEntry[] = Array.from({ length: 95 }, (_, idx) => ({
    studentUid: `stu_${idx + 1}`,
    enrollmentId: `enr_${idx + 1}`,
    studentName: `Student ${idx + 1}`,
    rollNumber: `AWKUM-CS-${String(idx + 1).padStart(3, '0')}`,
    status: idx % 3 === 0 ? 'absent' : 'present',
    markedByUid: 'uid_stu_1',
    markedByName: 'Ali Raza',
    markedByRole: 'assistant',
    markedAt: '2026-11-23T04:30:00.000Z',
    updatedByUid: 'uid_stu_1',
    updatedByName: 'Ali Raza',
    updatedByRole: 'assistant',
    updatedAt: '2026-11-23T04:30:00.000Z',
    revision: 1,
  }));
  const sorted = sortAttendanceEntries(rows);
  const pages = paginateAttendanceRows(sorted, ATTENDANCE_IMAGE_MAX_STUDENTS_PER_PAGE);
  assert.equal(pages.length, 3);
  assert.equal(pages[0].length, 40);
  assert.equal(pages[1].length, 40);
  assert.equal(pages[2].length, 15);

  const counts = computeAttendanceEntryCounts(sorted);
  assert.equal(counts.total, 95);
  assert.equal(counts.unmarked, 0);

  const msg = buildTeacherWhatsAppMessage({
    teacherName: 'Dr. Kamran Khan',
    subjectName: 'Data Structures & Algorithms',
    subjectCode: 'CS-301',
    className: 'BSCS 3rd',
    sectionName: 'Section A',
    attendanceDate: TEST_DATE,
    scheduledTime: '09:00 AM - 10:30 AM',
    presentCount: counts.present,
    absentCount: counts.absent,
    lateCount: counts.late,
    unmarkedCount: counts.unmarked,
    totalEnrolled: counts.total,
    markedByName: 'Ali Raza',
    markedByRoleLabel: 'Attendance Assistant',
    isConfirmedByCR: false,
  });
  assert.match(msg, /AWKUM ClassHub/);
  assert.match(msg, /Data Structures & Algorithms/);
  assert.match(msg, /Awaiting CR Confirmation/);
  assert.match(msg, /Total Students: 95/);
  assert.match(msg, /Ali Raza \(Attendance Assistant\)/);
});

// ===========================================================================
// 2. END-TO-END HTTP INTEGRATION TESTS (Tests A - I)
// ===========================================================================
test('Test A & C: Physical presence attestation, normal/CR assistant eligibility, no auto-mark, assistant self-mark allowed, unmarked preservation', async () => {
  let currentNow = pktMs('09:15'); // Live DSA class (09:00 - 10:30)
  const h = await startTestHarness(buildSeedState(), () => currentNow);
  try {
    // 1. Eligible students search returns only BSCS 3A active students (including co-CR), NOT section 3B
    const elig = await h.api(
      'GET',
      `/api/attendance/eligible-assistants?classId=BSCS%203A&sectionId=sec_3a`,
      TOKENS.crA.idToken
    );
    assert.equal(elig.status, 200);
    const uids = elig.data.candidates.map((s: any) => s.studentUid);
    assert.ok(uids.includes('uid_stu_1'));
    assert.ok(uids.includes('uid_cr_a2'), 'Another CR in the same section must be eligible');
    assert.ok(!uids.includes('uid_stu_b'), 'Cross-section student must never appear');
    assert.ok(!uids.includes('uid_cr_a'), 'Assigning CR should not assign self');

    // 2. Assigning WITHOUT physical presence attestation must fail
    const noPresence = await h.api('POST', '/api/attendance/assistants/assign', TOKENS.crA.idToken, {
      assistantUid: 'uid_stu_1',
      classId: 'BSCS 3A',
      sectionId: 'sec_3a',
      attendanceDate: TEST_DATE,
      physicalPresenceConfirmed: false,
      presenceConfirmationMethod: 'in_person',
    });
    assert.equal(noPresence.status, 400);
    assert.equal(noPresence.data.code, 'PHYSICAL_PRESENCE_REQUIRED');

    // 3. Assign Ali Raza WITH mandatory physical presence confirmation
    const assigned = await h.api('POST', '/api/attendance/assistants/assign', TOKENS.crA.idToken, {
      assistantUid: 'uid_stu_1',
      classId: 'BSCS 3A',
      sectionId: 'sec_3a',
      attendanceDate: TEST_DATE,
      physicalPresenceConfirmed: true,
      presenceConfirmationMethod: 'in_person',
    });
    assert.equal(assigned.status, 201);
    const taskId = assigned.data.task.id;
    assert.equal(assigned.data.task.assistantUid, 'uid_stu_1');
    assert.equal(assigned.data.task.physicalPresenceConfirmed, true);
    assert.equal(assigned.data.task.attendanceRecordId, EXPECTED_DAILY_ID);

    // Verify permanent user role was NEVER modified to CR or teacher
    const stuUser = h.store.get('users')?.get('uid_stu_1');
    assert.equal(stuUser?.role, 'student');
    assert.deepEqual(stuUser?.roles, ['student']);

    // Verify physical presence confirmation did NOT auto-mark assistant Present, while allowing self-marking
    const ws = await h.api(
      'GET',
      `/api/attendance/workspace?taskId=${encodeURIComponent(taskId)}`,
      TOKENS.student1.idToken
    );
    assert.equal(ws.status, 200);
    const selfRow = ws.data.rows.find((r: any) => r.studentUid === 'uid_stu_1');
    assert.equal(selfRow.status, 'unmarked', 'Physical presence attestation must not auto-mark assistant Present');
    assert.equal(selfRow.isOwnRow, true);
    assert.equal(selfRow.canEdit, true);

    // 4. Assistant CAN mark their own attendance row
    const selfMark = await h.api('POST', '/api/attendance/draft', TOKENS.student1.idToken, {
      taskId,
      entries: [{ studentUid: 'uid_stu_1', status: 'present' }],
    });
    assert.equal(selfMark.status, 200);
    const selfRowAfter = selfMark.data.rows.find((r: any) => r.studentUid === 'uid_stu_1');
    assert.equal(selfRowAfter.status, 'present');
    assert.equal(selfRowAfter.markedByUid, 'uid_stu_1');

    // 5. Assistant cannot mark cross-section student UID
    const crossSec = await h.api('POST', '/api/attendance/draft', TOKENS.student1.idToken, {
      taskId,
      entries: [{ studentUid: 'uid_stu_b', status: 'present' }],
    });
    assert.equal(crossSec.status, 400);
    assert.equal(crossSec.data.code, 'INVALID_ROSTER_STUDENT');

    // 6. Assistant marks 2 classmates; remaining classmates stay `unmarked` (NEVER auto-absent)
    const draft = await h.api('POST', '/api/attendance/draft', TOKENS.student1.idToken, {
      taskId,
      entries: [
        { studentUid: 'uid_stu_2', status: 'present' },
        { studentUid: 'uid_stu_3', status: 'absent' },
      ],
    });
    assert.equal(draft.status, 200);
    assert.equal(draft.data.counts.present, 2);
    assert.equal(draft.data.counts.absent, 1);
    assert.ok(draft.data.counts.unmarked >= 2, 'Unmarked students must remain unmarked');
    const savedDoc = h.store.get('attendanceSessions')?.get(EXPECTED_DAILY_ID);
    assert.equal(savedDoc?.entries?.uid_stu_1?.status, 'present');
    assert.equal(savedDoc?.entries?.uid_cr_a?.status, 'unmarked');
  } finally {
    await h.close();
  }
});

test('Test B: Live timetable enforcement, Previous Class Pending recovery, free period, single daily record invariant, schedule conflict', async () => {
  let currentNow = pktMs('08:30'); // Before first class (09:00)
  const h = await startTestHarness(buildSeedState(), () => currentNow);
  try {
    const assigned = await h.api('POST', '/api/attendance/assistants/assign', TOKENS.crA.idToken, {
      assistantUid: 'uid_stu_1',
      classId: 'BSCS 3A',
      sectionId: 'sec_3a',
      attendanceDate: TEST_DATE,
      physicalPresenceConfirmed: true,
      presenceConfirmationMethod: 'in_person',
    });
    assert.equal(assigned.status, 201);
    const taskId = assigned.data.task.id;

    // 1. Before class start -> cannot mark attendance
    const beforeDraft = await h.api('POST', '/api/attendance/draft', TOKENS.student1.idToken, {
      taskId,
      entries: [{ studentUid: 'uid_stu_2', status: 'present' }],
    });
    assert.equal(beforeDraft.status, 403);
    assert.equal(beforeDraft.data.code, 'BEFORE_CLASS_START');

    // 2. During live class (09:20) -> succeeds
    currentNow = pktMs('09:20');
    const liveDraft = await h.api('POST', '/api/attendance/draft', TOKENS.student1.idToken, {
      taskId,
      entries: [{ studentUid: 'uid_stu_2', status: 'present' }],
    });
    assert.equal(liveDraft.status, 200);
    assert.equal(liveDraft.data.counts.present, 1);

    // 3. Free period after first class ends (10:50) -> moves to previous_class_pending on SAME daily record
    currentNow = pktMs('10:50');
    const prevWs = await h.api(
      'GET',
      `/api/attendance/workspace?taskId=${encodeURIComponent(taskId)}`,
      TOKENS.student1.idToken
    );
    assert.equal(prevWs.status, 200);
    assert.equal(prevWs.data.timetable.mode, 'previous_class_pending');
    assert.equal(prevWs.data.timetable.isFreePeriod, true);
    assert.equal(prevWs.data.attendanceRecordId, EXPECTED_DAILY_ID);

    // Previous class pending draft update preserves same daily record (never creates duplicate!)
    const prevDraft = await h.api('POST', '/api/attendance/draft', TOKENS.student1.idToken, {
      taskId,
      entries: [{ studentUid: 'uid_stu_3', status: 'present' }],
    });
    assert.equal(prevDraft.status, 200);
    assert.equal(h.store.get('attendanceSessions')?.size, 1, 'Must strictly keep ONE daily record per section/day');

    // 4. Second scheduled class (12:00) STILL uses the exact same single daily record!
    currentNow = pktMs('12:00');
    const secondClassDraft = await h.api('POST', '/api/attendance/draft', TOKENS.student1.idToken, {
      taskId,
      entries: [{ studentUid: 'uid_cr_a', status: 'present' }],
    });
    assert.equal(secondClassDraft.status, 200);
    assert.equal(h.store.get('attendanceSessions')?.size, 1);

    // 5. Inject overlapping class -> schedule_conflict blocks draft save and WhatsApp share
    const sched = h.store.get('schedules')?.get('schedule_bscs_3a');
    sched!.items.push({
      id: 'slot_mon_conflict',
      day: 'Monday',
      subjectId: 'subj_dsa',
      subjectName: 'Overlap Subject',
      subjectCode: 'CS-399',
      teacherUid: 'uid_teacher_1',
      teacherName: 'Dr. Kamran Khan',
      startTime: '11:45',
      endTime: '12:45',
      room: 'Room 999',
    });
    const conflictDraft = await h.api('POST', '/api/attendance/draft', TOKENS.student1.idToken, {
      taskId,
      entries: [{ studentUid: 'uid_stu_2', status: 'absent' }],
    });
    assert.equal(conflictDraft.status, 409);
    assert.equal(conflictDraft.data.code, 'SCHEDULE_CONFLICT');
  } finally {
    await h.close();
  }
});

test('Test D, E, F: Assistant Path B WhatsApp share (no CR bypass), Submit to CR, CR review/correction, explicit unmarked resolution & confirmation', async () => {
  let currentNow = pktMs('09:30'); // Live DSA class with Dr. Kamran Khan (phone: 0300-1234567)
  const h = await startTestHarness(buildSeedState(), () => currentNow);
  try {
    const assigned = await h.api('POST', '/api/attendance/assistants/assign', TOKENS.crA.idToken, {
      assistantUid: 'uid_stu_1',
      classId: 'BSCS 3A',
      sectionId: 'sec_3a',
      attendanceDate: TEST_DATE,
      physicalPresenceConfirmed: true,
      presenceConfirmationMethod: 'in_person',
    });
    assert.equal(assigned.status, 201);
    const taskId = assigned.data.task.id;

    // Assistant marks classmates (leaves uid_stu_1 and uid_cr_a2 unmarked)
    const draftRes = await h.api('POST', '/api/attendance/draft', TOKENS.student1.idToken, {
      taskId,
      entries: [
        { studentUid: 'uid_stu_2', status: 'present' },
        { studentUid: 'uid_stu_3', status: 'absent' },
        { studentUid: 'uid_cr_a', status: 'present' },
      ],
    });
    assert.equal(draftRes.status, 200);

    // Path B: Server-side teacher WhatsApp target resolution strictly from timetable + authoritative records
    const resolved = await h.api('POST', '/api/attendance/share/resolve-target', TOKENS.student1.idToken, {
      attendanceRecordId: EXPECTED_DAILY_ID,
      taskId,
    });
    assert.equal(resolved.status, 200);
    assert.equal(resolved.data.available, true);
    assert.equal(resolved.data.teacherUid, 'uid_teacher_1');
    assert.equal(resolved.data.normalizedE164, '+923001234567');
    assert.equal(resolved.data.waDigits, '923001234567');
    assert.match(resolved.data.whatsappMessage, /Awaiting CR Confirmation/);

    // Prepare share (Path B) -> queues record for CR review, NEVER finalizes/confirms!
    const prep = await h.api('POST', '/api/attendance/share/prepare', TOKENS.student1.idToken, {
      attendanceRecordId: EXPECTED_DAILY_ID,
      taskId,
      scheduledSessionId: resolved.data.scheduledSessionId,
      teacherUid: resolved.data.teacherUid,
      teacherName: resolved.data.teacherName,
      subjectName: resolved.data.subjectName,
      method: 'wa_link',
      messagePreview: resolved.data.whatsappMessage,
    });
    assert.equal(prep.status, 201);
    assert.equal(prep.data.shareRecord.shareStatus, 'share_prepared');
    const dailyAfterShare = h.store.get('attendanceSessions')?.get(EXPECTED_DAILY_ID);
    assert.equal(dailyAfterShare?.workflowStatus, 'awaiting_cr_review');
    assert.equal(dailyAfterShare?.finalized, false, 'Path B share must NEVER bypass CR confirmation');

    // Truthful share status updates: whatsapp_opened -> user_confirmed_sent
    const opened = await h.api('POST', '/api/attendance/share/status', TOKENS.student1.idToken, {
      shareId: prep.data.shareRecord.id,
      shareStatus: 'whatsapp_opened',
      method: 'wa_link',
    });
    assert.equal(opened.status, 200);
    assert.equal(opened.data.shareRecord.shareStatus, 'whatsapp_opened');

    const sent = await h.api('POST', '/api/attendance/share/status', TOKENS.student1.idToken, {
      shareId: prep.data.shareRecord.id,
      shareStatus: 'user_confirmed_sent',
    });
    assert.equal(sent.status, 200);
    assert.equal(sent.data.shareRecord.shareStatus, 'user_confirmed_sent');

    // Assistant formally submits to CR -> temporary access immediately terminates!
    const submit = await h.api('POST', '/api/attendance/submit-to-cr', TOKENS.student1.idToken, {
      taskId,
      entries: [],
    });
    assert.equal(submit.status, 200);
    assert.equal(
      submit.data.message,
      'Attendance submitted successfully to your CR. Your temporary access has ended.'
    );
    assert.equal(submit.data.task.status, 'submitted');

    // Idempotent repeat submit returns 200 without duplicating/crashing
    const repeatSubmit = await h.api('POST', '/api/attendance/submit-to-cr', TOKENS.student1.idToken, {
      taskId,
      entries: [],
    });
    assert.equal(repeatSubmit.status, 200);

    // Subsequent assistant draft write is rejected immediately
    const postSubmitDraft = await h.api('POST', '/api/attendance/draft', TOKENS.student1.idToken, {
      taskId,
      entries: [{ studentUid: 'uid_stu_2', status: 'absent' }],
    });
    assert.equal(postSubmitDraft.status, 403);
    assert.equal(postSubmitDraft.data.code, 'ASSISTANT_TASK_INACTIVE');

    // CR Review: sees awaiting_cr_review record & unmarked students
    const review = await h.api(
      'GET',
      `/api/attendance/cr/review?classId=BSCS%203A&sectionId=sec_3a&date=${TEST_DATE}`,
      TOKENS.crA.idToken
    );
    assert.equal(review.status, 200);
    assert.equal(review.data.todayRecord.workflowStatus, 'awaiting_cr_review');
    assert.equal(review.data.shareHistory.length, 1);

    // CR confirms WITHOUT resolving unmarked rows -> must return 409 UNMARKED_STUDENTS_EXIST
    const confirmBlocked = await h.api('POST', '/api/attendance/cr/confirm', TOKENS.crA.idToken, {
      attendanceRecordId: EXPECTED_DAILY_ID,
      entries: [{ studentUid: 'uid_stu_1', status: 'present' }], // uid_cr_a2 is still unmarked!
    });
    assert.equal(confirmBlocked.status, 409);
    assert.equal(confirmBlocked.data.code, 'UNMARKED_STUDENTS_EXIST');
    assert.equal(confirmBlocked.data.unmarkedStudents.length, 1);
    assert.equal(confirmBlocked.data.unmarkedStudents[0].studentUid, 'uid_cr_a2');

    // CR confirms WITH explicit unmarkedResolution -> official finalized daily record
    const confirmed = await h.api('POST', '/api/attendance/cr/confirm', TOKENS.crA.idToken, {
      attendanceRecordId: EXPECTED_DAILY_ID,
      entries: [{ studentUid: 'uid_stu_1', status: 'present' }],
      unmarkedResolution: 'mark_unmarked_absent',
    });
    assert.equal(confirmed.status, 200);
    assert.equal(confirmed.data.dailyRecord.workflowStatus, 'confirmed');
    assert.equal(confirmed.data.dailyRecord.finalized, true);
    assert.equal(confirmed.data.dailyRecord.status, 'done');
    assert.equal(confirmed.data.dailyRecord.confirmedByUid, 'uid_cr_a');
    assert.equal(confirmed.data.dailyRecord.unmarkedCount, 0);
    assert.equal(confirmed.data.dailyRecord.entries.uid_stu_1.status, 'present');
    assert.equal(confirmed.data.dailyRecord.entries.uid_cr_a2.status, 'absent');
    // Legacy compatibility records map populated (keyed by rollNumber per attendanceService.ts)
    assert.equal(confirmed.data.dailyRecord.records['AWKUM-CS-010'].status, 'present');
    assert.equal(confirmed.data.dailyRecord.records['AWKUM-CS-002'].status, 'absent');

    // CR resolves WhatsApp share target for confirmed report -> status shows Confirmed by CR
    const crShareTarget = await h.api('POST', '/api/attendance/share/resolve-target', TOKENS.crA.idToken, {
      attendanceRecordId: EXPECTED_DAILY_ID,
    });
    assert.equal(crShareTarget.status, 200);
    assert.equal(crShareTarget.data.available, true);
    assert.match(crShareTarget.data.whatsappMessage, /Confirmed by CR/);

    // Missing teacher phone graceful handling during second class (Dr. Tariq has no phone)
    currentNow = pktMs('12:00');
    const missingPhone = await h.api('POST', '/api/attendance/share/resolve-target', TOKENS.crA.idToken, {
      attendanceRecordId: EXPECTED_DAILY_ID,
      scheduledSessionId: `slot_mon_os_${TEST_DATE}_1130`,
    });
    assert.equal(missingPhone.status, 200);
    assert.equal(missingPhone.data.available, false);
    assert.match(missingPhone.data.unavailableReason, /WhatsApp/i);
  } finally {
    await h.close();
  }
});

test('Test G: Assistant revocation and atomic replacement preserve previously saved attendance entries and actor attribution', async () => {
  let currentNow = pktMs('09:20');
  const h = await startTestHarness(buildSeedState(), () => currentNow);
  try {
    // 1. Assign Ali Raza
    const first = await h.api('POST', '/api/attendance/assistants/assign', TOKENS.crA.idToken, {
      assistantUid: 'uid_stu_1',
      classId: 'BSCS 3A',
      sectionId: 'sec_3a',
      attendanceDate: TEST_DATE,
      physicalPresenceConfirmed: true,
      presenceConfirmationMethod: 'in_person',
    });
    assert.equal(first.status, 201);
    const task1Id = first.data.task.id;

    // 2. Ali saves Bilal as Present
    const d1 = await h.api('POST', '/api/attendance/draft', TOKENS.student1.idToken, {
      taskId: task1Id,
      entries: [{ studentUid: 'uid_stu_2', status: 'present' }],
    });
    assert.equal(d1.status, 200);

    // 3. Attempting to assign a second assistant WITHOUT replace fails with 409 ACTIVE_ASSISTANT_EXISTS
    const dup = await h.api('POST', '/api/attendance/assistants/assign', TOKENS.crA.idToken, {
      assistantUid: 'uid_cr_a2',
      classId: 'BSCS 3A',
      sectionId: 'sec_3a',
      attendanceDate: TEST_DATE,
      physicalPresenceConfirmed: true,
      presenceConfirmationMethod: 'phone_call',
    });
    assert.equal(dup.status, 409);
    assert.equal(dup.data.code, 'ACTIVE_ASSISTANT_EXISTS');

    // 4. Atomic replacement with another CR (Usman Co-CR) revokes Ali and preserves Ali's saved entry!
    const replaced = await h.api('POST', '/api/attendance/assistants/replace', TOKENS.crA.idToken, {
      assistantUid: 'uid_cr_a2',
      classId: 'BSCS 3A',
      sectionId: 'sec_3a',
      attendanceDate: TEST_DATE,
      physicalPresenceConfirmed: true,
      presenceConfirmationMethod: 'in_person',
      reason: 'Ali had to leave early',
    });
    assert.equal(replaced.status, 201);
    const task2Id = replaced.data.task.id;
    assert.equal(replaced.data.task.assistantIsCR, true);
    assert.equal(h.store.get('attendanceAssistantTasks')?.get(task1Id)?.status, 'revoked');

    // Old assistant Ali is immediately blocked
    const oldWrite = await h.api('POST', '/api/attendance/draft', TOKENS.student1.idToken, {
      taskId: task1Id,
      entries: [{ studentUid: 'uid_stu_3', status: 'absent' }],
    });
    assert.equal(oldWrite.status, 403);

    // New assistant Usman continues the exact same daily record and preserves Ali's entry + actor metadata!
    const d2 = await h.api('POST', '/api/attendance/draft', TOKENS.crA2.idToken, {
      taskId: task2Id,
      entries: [{ studentUid: 'uid_stu_3', status: 'present' }],
    });
    assert.equal(d2.status, 200);
    const storedDaily = h.store.get('attendanceSessions')?.get(EXPECTED_DAILY_ID);
    assert.equal(storedDaily?.entries?.uid_stu_2?.status, 'present');
    assert.equal(storedDaily?.entries?.uid_stu_2?.markedByUid, 'uid_stu_1');
    assert.equal(storedDaily?.entries?.uid_stu_3?.markedByUid, 'uid_cr_a2');

    // Revoking Usman blocks him too while keeping both saved entries intact
    const revoked = await h.api(
      'POST',
      `/api/attendance/assistants/${encodeURIComponent(task2Id)}/revoke`,
      TOKENS.crA.idToken,
      { reason: 'CR taking over directly' }
    );
    assert.equal(revoked.status, 200);
    assert.equal(revoked.data.task.status, 'revoked');
    const daily = h.store.get('attendanceSessions')?.get(EXPECTED_DAILY_ID);
    assert.equal(daily?.entries?.uid_stu_2?.status, 'present');
    assert.equal(daily?.entries?.uid_stu_3?.status, 'present');
  } finally {
    await h.close();
  }
});

test('Test H: Attendance-day cutoff expiry terminates incomplete task cleanly without auto-confirming or marking Absent', async () => {
  let currentNow = pktMs('09:25');
  const h = await startTestHarness(buildSeedState(), () => currentNow);
  try {
    const assigned = await h.api('POST', '/api/attendance/assistants/assign', TOKENS.crA.idToken, {
      assistantUid: 'uid_stu_1',
      classId: 'BSCS 3A',
      sectionId: 'sec_3a',
      attendanceDate: TEST_DATE,
      physicalPresenceConfirmed: true,
      presenceConfirmationMethod: 'in_person',
    });
    assert.equal(assigned.status, 201);
    const taskId = assigned.data.task.id;
    const d1 = await h.api('POST', '/api/attendance/draft', TOKENS.student1.idToken, {
      taskId,
      entries: [{ studentUid: 'uid_stu_2', status: 'present' }],
    });
    assert.equal(d1.status, 200);

    // Advance clock past 23:59 PKT cutoff (00:05 next day PKT)
    currentNow = pktMs('00:05', '2026-11-24');

    const activeCheck = await h.api(
      'GET',
      '/api/attendance/assistant/active-task',
      TOKENS.student1.idToken
    );
    assert.equal(activeCheck.status, 200);
    assert.equal(activeCheck.data.activeTask, null);

    // Task persisted as expired; daily record NOT auto-confirmed and unmarked rows NOT auto-absent
    const storedTask = h.store.get('attendanceAssistantTasks')?.get(taskId);
    assert.equal(storedTask?.status, 'expired');
    assert.equal(isAttendanceAssistantTaskEffectivelyActive(storedTask as any, currentNow), false);

    const daily = h.store.get('attendanceSessions')?.get(EXPECTED_DAILY_ID);
    assert.equal(daily?.finalized, false);
    assert.equal(daily?.entries?.uid_stu_2?.status, 'present');
    assert.equal(daily?.entries?.uid_stu_3?.status, 'unmarked');

    // Direct draft attempt after expiry is rejected
    const expiredWrite = await h.api('POST', '/api/attendance/draft', TOKENS.student1.idToken, {
      taskId,
      entries: [{ studentUid: 'uid_stu_3', status: 'present' }],
    });
    assert.equal(expiredWrite.status, 403);
  } finally {
    await h.close();
  }
});

test('Test I: Strict authorization boundaries — ordinary student, cross-section CR, unauthorized share target, emergency teacher delegation', async () => {
  let currentNow = pktMs('09:20');
  const h = await startTestHarness(buildSeedState(), () => currentNow);
  try {
    // 1. Ordinary student cannot assign assistant
    const stuAssign = await h.api('POST', '/api/attendance/assistants/assign', TOKENS.student1.idToken, {
      assistantUid: 'uid_stu_2',
      classId: 'BSCS 3A',
      sectionId: 'sec_3a',
      attendanceDate: TEST_DATE,
      physicalPresenceConfirmed: true,
      presenceConfirmationMethod: 'in_person',
    });
    assert.equal(stuAssign.status, 403);
    assert.equal(stuAssign.data.code, 'CR_AUTHORIZATION_REQUIRED');

    // 2. Cross-section CR (Section B) cannot assign assistant in Section A
    const crossCrAssign = await h.api('POST', '/api/attendance/assistants/assign', TOKENS.crB.idToken, {
      assistantUid: 'uid_stu_1',
      classId: 'BSCS 3A',
      sectionId: 'sec_3a',
      attendanceDate: TEST_DATE,
      physicalPresenceConfirmed: true,
      presenceConfirmationMethod: 'in_person',
    });
    assert.equal(crossCrAssign.status, 403);
    assert.equal(crossCrAssign.data.code, 'CROSS_SECTION_FORBIDDEN');

    // 3. Unscheduled teacher from another section cannot emergency-delegate in Section A
    const unschedTeacher = await h.api(
      'POST',
      '/api/attendance/assistants/assign',
      TOKENS.teacherOther.idToken,
      {
        assistantUid: 'uid_stu_1',
        classId: 'BSCS 3A',
        sectionId: 'sec_3a',
        attendanceDate: TEST_DATE,
        physicalPresenceConfirmed: true,
        presenceConfirmationMethod: 'in_person',
        isEmergencyDelegation: true,
        emergencyReason: 'Attempted cross-section delegation',
      }
    );
    assert.equal(unschedTeacher.status, 403);

    // 4. Assigned Section A teacher CAN perform audited emergency delegation with reason
    const teacherEmerg = await h.api(
      'POST',
      '/api/attendance/assistants/assign',
      TOKENS.teacher1.idToken,
      {
        assistantUid: 'uid_stu_1',
        classId: 'BSCS 3A',
        sectionId: 'sec_3a',
        attendanceDate: TEST_DATE,
        physicalPresenceConfirmed: true,
        presenceConfirmationMethod: 'in_person',
        isEmergencyDelegation: true,
        emergencyReason: 'CR absent during DSA lecture',
      }
    );
    assert.equal(teacherEmerg.status, 201);
    assert.equal(teacherEmerg.data.task.isEmergencyDelegation, true);
    assert.equal(teacherEmerg.data.task.assignedByRole, 'teacher');

    // 5. Unassigned student cannot resolve teacher WhatsApp number
    const unauthShare = await h.api(
      'POST',
      '/api/attendance/share/resolve-target',
      TOKENS.student2.idToken,
      { attendanceRecordId: EXPECTED_DAILY_ID }
    );
    assert.equal(unauthShare.status, 403);
    assert.equal(unauthShare.data.code, 'FORBIDDEN_SHARE_TARGET');
  } finally {
    await h.close();
  }
});

// ===========================================================================
// 3. FIRESTORE SECURITY RULES STATIC AUDIT (Test J)
// ===========================================================================
test('Test J: Firestore Security Rules enforce least-privilege attendance, task attestation, non-finalization, and append-only audit logs', () => {
  const rulesPath = path.resolve(process.cwd(), 'firestore.rules');
  const rules = fs.readFileSync(rulesPath, 'utf8');

  // attendanceSessions must NOT allow open `isSignedIn()` writes
  const sessionBlockMatch = rules.match(
    /match \/attendanceSessions\/\{sessionId\}\s*\{[\s\S]*?\n\s*\}/
  );
  assert.ok(sessionBlockMatch, 'Expected attendanceSessions rule block');
  const sessionBlock = sessionBlockMatch[0];
  assert.ok(
    !sessionBlock.includes('allow create, update, delete: if isSignedIn();'),
    'attendanceSessions must never allow open isSignedIn() writes'
  );
  assert.ok(
    sessionBlock.includes('isActiveAttendanceAssistantForSession(sessionId)'),
    'attendanceSessions must gate temporary assistant updates with active task check'
  );
  assert.ok(
    sessionBlock.includes("request.resource.data.get('finalized', false) == false"),
    'Temporary assistant must never be permitted to finalize attendance directly'
  );

  // attendanceAssistantTasks must enforce physicalPresenceConfirmed and unexpired cutoff
  assert.ok(
    rules.includes('match /attendanceAssistantTasks/{taskId}'),
    'Expected attendanceAssistantTasks rules'
  );
  assert.ok(
    rules.includes("request.resource.data.get('physicalPresenceConfirmed', false) == true"),
    'Firestore rules must require physicalPresenceConfirmed == true'
  );
  assert.ok(
    rules.includes("get('expiresAtMs', 0) > request.time.toMillis()"),
    'Firestore rules must enforce task expiry against request.time'
  );

  // attendanceShareHistory & append-only attendanceAudit
  assert.ok(rules.includes('match /attendanceShareHistory/{shareId}'));
  const auditBlockMatch = rules.match(/match \/attendanceAudit\/\{auditId\}\s*\{[\s\S]*?\n\s*\}/);
  assert.ok(auditBlockMatch, 'Expected attendanceAudit rule block');
  assert.ok(
    auditBlockMatch[0].includes('allow update, delete: if false;'),
    'attendanceAudit must be strictly append-only'
  );
});

test('Dashboard and assistant picker skip session and share history without bypassing role checks', async () => {
  const h = await startTestHarness(buildSeedState(), () => pktMs('09:15'));
  try {
    const route = `/api/attendance/cr/review?classId=BSCS%203A&date=${TEST_DATE}`;
    for (const projection of ['today-task', 'tasks']) {
      h.queries.length = 0;
      const result = await h.api('GET', route + '&projection=' + projection, TOKENS.crA.idToken);
      assert.equal(result.status, 200);
      assert.equal(h.queries.some(q => ['attendanceSessions', 'attendanceShareHistory'].includes(q.col)), false);
      assert.deepEqual(h.queries.find(q => q.col === 'attendanceAssistantTasks')?.fields,
        projection === 'today-task' ? ['classId', 'attendanceDate'] : ['classId']);
      const denied = await h.api('GET', route + '&projection=' + projection, TOKENS.student1.idToken);
      assert.equal(denied.status, 403);
    }
    h.queries.length = 0;
    assert.equal((await h.api('GET', route, TOKENS.crA.idToken)).status, 200);
    for (const col of ['attendanceSessions', 'attendanceShareHistory']) {
      assert.ok(h.queries.some(q => q.col === col));
    }
  } finally {
    await h.close();
  }
});
