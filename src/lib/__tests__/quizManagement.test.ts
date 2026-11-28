import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createServerApp } from '../../../server';
import type {
  QuizDbAdapter,
  QuizVerifiedCaller,
} from '../../server/quizHandler';
import type { TeacherInvitationTxContext } from '../../server/teacherInvitationHandler';
import {
  QUIZ_DEFAULT_ASSISTANT_EXPIRY_HOURS,
  computeQuizSummaryStats,
  formatQuizMark,
  validateAssistantExpiryHours,
  validateObtainedMark,
  validateQuizDraftInput,
} from '../quizPolicy';
import {
  QUIZ_IMAGE_ROWS_PER_PAGE,
  buildQuizExportFilename,
  buildQuizExportPages,
  generateQuizResultPDF,
} from '../quizExportService';

function createInMemoryQuizDb(
  initial?: Record<string, Record<string, Record<string, any>>>
): {
  store: Map<string, Map<string, Record<string, any>>>;
  adapter: QuizDbAdapter;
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

  const adapter: QuizDbAdapter = {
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
    async runTransaction<T>(_idToken: string, fn: (tx: TeacherInvitationTxContext) => Promise<T>): Promise<T> {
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
      return next as Promise<T>;
    },
  };

  return { store, adapter };
}

function buildStandardFixture(extraStudentsCount = 0) {
  const users: Record<string, Record<string, any>> = {
    teacher_1: {
      uid: 'teacher_1',
      name: 'Dr. Ayesha Khan',
      email: 'ayesha.khan@awkum.edu.pk',
      role: 'teacher',
      teacherStatus: 'active',
      status: 'active',
    },
    teacher_2: {
      uid: 'teacher_2',
      name: 'Prof. Bilal Ahmad',
      email: 'bilal.ahmad@awkum.edu.pk',
      role: 'teacher',
      teacherStatus: 'active',
      status: 'active',
    },
    admin_1: {
      uid: 'admin_1',
      name: 'Master Admin',
      email: 'hasnainbuilds724656@gmail.com',
      role: 'master_admin',
      roles: ['master_admin'],
      status: 'active',
    },
    stu_a1: {
      uid: 'stu_a1',
      name: 'Hamza Tariq',
      email: 'hamza@awkum.edu.pk',
      studentId: 'AWKUM-23-001',
      role: 'student',
      roles: ['student'],
      status: 'active',
      classId: 'cls_bsse',
      sectionId: 'sec_bsse_3a',
      assignedClass: 'BSSE 3A',
    },
    stu_a2_cr: {
      uid: 'stu_a2_cr',
      name: 'Zainab Ali',
      email: 'zainab@awkum.edu.pk',
      studentId: 'AWKUM-23-002',
      role: 'cr',
      roles: ['student', 'cr'],
      isCR: true,
      crStatus: 'active',
      status: 'active',
      classId: 'cls_bsse',
      sectionId: 'sec_bsse_3a',
      assignedClass: 'BSSE 3A',
    },
    stu_a3: {
      uid: 'stu_a3',
      name: 'Usman Shah',
      email: 'usman@awkum.edu.pk',
      studentId: 'AWKUM-23-003',
      role: 'student',
      roles: ['student'],
      status: 'active',
      classId: 'cls_bsse',
      sectionId: 'sec_bsse_3a',
      assignedClass: 'BSSE 3A',
    },
    stu_a4_pending: {
      uid: 'stu_a4_pending',
      name: 'Pending Student',
      email: 'pending@awkum.edu.pk',
      studentId: 'AWKUM-23-004',
      role: 'student',
      status: 'active',
    },
    stu_b1: {
      uid: 'stu_b1',
      name: 'Saad Other Section',
      email: 'saad@awkum.edu.pk',
      studentId: 'AWKUM-23-101',
      role: 'student',
      roles: ['student'],
      status: 'active',
      classId: 'cls_bsse',
      sectionId: 'sec_bsse_3b',
      assignedClass: 'BSSE 3B',
    },
  };

  const studentEnrollments: Record<string, Record<string, any>> = {
    enr_a1: {
      studentUid: 'stu_a1',
      studentName: 'Hamza Tariq',
      rollNumber: 'AWKUM-23-001',
      classId: 'cls_bsse',
      className: 'BSSE',
      sectionId: 'sec_bsse_3a',
      sectionName: '3A',
      assignedClass: 'BSSE 3A',
      academicSession: 'Fall 2026',
      status: 'active',
    },
    enr_a2_cr: {
      studentUid: 'stu_a2_cr',
      studentName: 'Zainab Ali',
      rollNumber: 'AWKUM-23-002',
      classId: 'cls_bsse',
      className: 'BSSE',
      sectionId: 'sec_bsse_3a',
      sectionName: '3A',
      assignedClass: 'BSSE 3A',
      academicSession: 'Fall 2026',
      status: 'active',
    },
    enr_a3: {
      studentUid: 'stu_a3',
      studentName: 'Usman Shah',
      rollNumber: 'AWKUM-23-003',
      classId: 'cls_bsse',
      className: 'BSSE',
      sectionId: 'sec_bsse_3a',
      sectionName: '3A',
      assignedClass: 'BSSE 3A',
      academicSession: 'Fall 2026',
      status: 'active',
    },
    enr_a4_pending: {
      studentUid: 'stu_a4_pending',
      studentName: 'Pending Student',
      rollNumber: 'AWKUM-23-004',
      classId: 'cls_bsse',
      className: 'BSSE',
      sectionId: 'sec_bsse_3a',
      sectionName: '3A',
      assignedClass: 'BSSE 3A',
      status: 'pending',
    },
    enr_b1: {
      studentUid: 'stu_b1',
      studentName: 'Saad Other Section',
      rollNumber: 'AWKUM-23-101',
      classId: 'cls_bsse',
      className: 'BSSE',
      sectionId: 'sec_bsse_3b',
      sectionName: '3B',
      assignedClass: 'BSSE 3B',
      academicSession: 'Fall 2026',
      status: 'active',
    },
  };

  for (let i = 1; i <= extraStudentsCount; i += 1) {
    const uid = `stu_bulk_${String(i).padStart(3, '0')}`;
    const roll = `AWKUM-23-${String(200 + i)}`;
    users[uid] = {
      uid,
      name: `Bulk Student ${i}`,
      email: `${uid}@awkum.edu.pk`,
      studentId: roll,
      role: 'student',
      roles: ['student'],
      status: 'active',
      classId: 'cls_bsse',
      sectionId: 'sec_bsse_3a',
      assignedClass: 'BSSE 3A',
    };
    studentEnrollments[`enr_${uid}`] = {
      studentUid: uid,
      studentName: `Bulk Student ${i}`,
      rollNumber: roll,
      classId: 'cls_bsse',
      className: 'BSSE',
      sectionId: 'sec_bsse_3a',
      sectionName: '3A',
      assignedClass: 'BSSE 3A',
      academicSession: 'Fall 2026',
      status: 'active',
    };
  }

  return {
    users,
    studentEnrollments,
    subjects: {
      off_se_3a: {
        id: 'off_se_3a',
        name: 'Software Engineering',
        code: 'SE-301',
        classId: 'cls_bsse',
        className: 'BSSE',
        sectionId: 'sec_bsse_3a',
        sectionName: '3A',
        assignedClass: 'BSSE 3A',
        academicSession: 'Fall 2026',
        isActive: true,
        status: 'Assigned',
      },
      off_se_3b: {
        id: 'off_se_3b',
        name: 'Software Engineering',
        code: 'SE-301',
        classId: 'cls_bsse',
        className: 'BSSE',
        sectionId: 'sec_bsse_3b',
        sectionName: '3B',
        assignedClass: 'BSSE 3B',
        academicSession: 'Fall 2026',
        isActive: true,
        status: 'Assigned',
      },
    },
    subjectTeacherAssignments: {
      asg_t1_3a: {
        id: 'asg_t1_3a',
        teacherUid: 'teacher_1',
        teacherEmail: 'ayesha.khan@awkum.edu.pk',
        teacherName: 'Dr. Ayesha Khan',
        subjectId: 'off_se_3a',
        subjectName: 'Software Engineering',
        subjectCode: 'SE-301',
        classId: 'cls_bsse',
        className: 'BSSE',
        sectionId: 'sec_bsse_3a',
        sectionName: '3A',
        assignedClass: 'BSSE 3A',
        academicSession: 'Fall 2026',
        status: 'active',
      },
      asg_t2_3b: {
        id: 'asg_t2_3b',
        teacherUid: 'teacher_2',
        teacherEmail: 'bilal.ahmad@awkum.edu.pk',
        teacherName: 'Prof. Bilal Ahmad',
        subjectId: 'off_se_3b',
        subjectName: 'Software Engineering',
        subjectCode: 'SE-301',
        classId: 'cls_bsse',
        className: 'BSSE',
        sectionId: 'sec_bsse_3b',
        sectionName: '3B',
        assignedClass: 'BSSE 3B',
        academicSession: 'Fall 2026',
        status: 'active',
      },
    },
  };
}

async function startTestServer(
  initialData: Record<string, Record<string, Record<string, any>>>,
  clock?: { nowMs: number }
) {
  const { store, adapter } = createInMemoryQuizDb(initialData);
  const callers: Record<string, QuizVerifiedCaller> = {
    teacher_1: { uid: 'teacher_1', email: 'ayesha.khan@awkum.edu.pk', idToken: 'tok_teacher_1' },
    teacher_2: { uid: 'teacher_2', email: 'bilal.ahmad@awkum.edu.pk', idToken: 'tok_teacher_2' },
    admin_1: { uid: 'admin_1', email: 'hasnainbuilds724656@gmail.com', idToken: 'tok_admin_1' },
    stu_a1: { uid: 'stu_a1', email: 'hamza@awkum.edu.pk', idToken: 'tok_stu_a1' },
    stu_a2_cr: { uid: 'stu_a2_cr', email: 'zainab@awkum.edu.pk', idToken: 'tok_stu_a2_cr' },
    stu_a3: { uid: 'stu_a3', email: 'usman@awkum.edu.pk', idToken: 'tok_stu_a3' },
    stu_b1: { uid: 'stu_b1', email: 'saad@awkum.edu.pk', idToken: 'tok_stu_b1' },
  };

  const app = await createServerApp({
    skipVite: true,
    quizDbOverride: adapter,
    quizNowOverride: () => (clock ? clock.nowMs : Date.now()),
    verifyCallerOverride: async (req) => {
      const auth = req.headers.authorization || '';
      const token = auth.replace(/^Bearer\s+/i, '').trim();
      return callers[token] || null;
    },
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const baseUrl = `http://127.0.0.1:${port}`;

  async function api(
    actor: string | null,
    method: string,
    endpoint: string,
    body?: unknown
  ): Promise<{ status: number; json: any }> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (actor) headers.Authorization = `Bearer ${actor}`;
    const res = await fetch(`${baseUrl}${endpoint}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : {} };
  }

  return {
    store,
    api,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

// ============================================================================
// Pure Policy Validation Tests
// ============================================================================
test('Policy: validates quiz draft inputs, marks precision, explicit 0 vs blank, and expiry bounds', () => {
  const validDraft = validateQuizDraftInput({
    quizName: 'Quiz 1: Requirements Engineering',
    quizNumber: 1,
    questionCount: 10,
    totalMarks: 15.5,
    quizDate: '2026-11-20',
  });
  assert.equal(validDraft.ok, true);
  if (validDraft.ok) {
    assert.equal(validDraft.value.totalMarks, 15.5);
  }

  assert.equal(validateQuizDraftInput({ quizName: 'Q', totalMarks: 10 }).ok, false);
  assert.equal(validateQuizDraftInput({ quizName: 'Valid Quiz', totalMarks: 0 }).ok, false);
  assert.equal(validateQuizDraftInput({ quizName: 'Valid Quiz', totalMarks: 10.125 }).ok, false);

  // Blank vs explicit 0
  const blankCheck = validateObtainedMark('', 15);
  assert.equal(blankCheck.ok, true);
  if (blankCheck.ok) {
    assert.equal(blankCheck.value, null);
    assert.equal(blankCheck.entryStatus, 'blank');
  }

  const zeroCheck = validateObtainedMark('0', 15);
  assert.equal(zeroCheck.ok, true);
  if (zeroCheck.ok) {
    assert.equal(zeroCheck.value, 0);
    assert.equal(zeroCheck.entryStatus, 'entered');
  }

  assert.equal(validateObtainedMark(-1, 15).ok, false);
  assert.equal(validateObtainedMark(15.5, 15).ok, false);
  assert.equal(validateObtainedMark(12.345, 15).ok, false);
  assert.equal(formatQuizMark(12.5), '12.5');
  assert.equal(formatQuizMark(0), '0');

  assert.equal(validateAssistantExpiryHours(undefined).ok, true);
  assert.equal(validateAssistantExpiryHours(QUIZ_DEFAULT_ASSISTANT_EXPIRY_HOURS).ok, true);
  assert.equal(validateAssistantExpiryHours(0).ok, false);
  assert.equal(validateAssistantExpiryHours(200).ok, false);
});

// ============================================================================
// Tests A & B: Quiz Creation, Exact-Section Roster Snapshot & Teacher Self-Entry
// ============================================================================
test('Tests A & B: Teacher creates quiz with server-verified assignment & exact-section roster; enters marks including explicit 0 vs blank', async () => {
  const srv = await startTestServer(buildStandardFixture());
  try {
    // Student cannot create quiz
    const stuCreate = await srv.api('stu_a1', 'POST', '/api/quizzes', {
      teacherAssignmentId: 'asg_t1_3a',
      quizName: 'Unauthorized Quiz',
      totalMarks: 10,
    });
    assert.equal(stuCreate.status, 403);

    // Teacher 2 cannot create quiz under Teacher 1's assignment
    const t2Create = await srv.api('teacher_2', 'POST', '/api/quizzes', {
      teacherAssignmentId: 'asg_t1_3a',
      quizName: 'Cross Teacher Quiz',
      totalMarks: 10,
    });
    assert.equal(t2Create.status, 403);

    // Teacher 1 creates Quiz 1
    const created = await srv.api('teacher_1', 'POST', '/api/quizzes', {
      teacherAssignmentId: 'asg_t1_3a',
      quizName: 'Quiz 1 — Process Models',
      quizNumber: 1,
      questionCount: 10,
      totalMarks: 20,
      quizDate: '2026-11-20',
    });
    assert.equal(created.status, 201);
    assert.equal(created.json.quiz.rosterStatus, 'ready');
    assert.equal(created.json.quiz.status, 'draft');
    assert.equal(created.json.quiz.rosterCount, 3); // stu_a1, stu_a2_cr, stu_a3 only (excludes pending & 3B)
    const uids = created.json.students.map((s: any) => s.studentUid).sort();
    assert.deepEqual(uids, ['stu_a1', 'stu_a2_cr', 'stu_a3']);

    // Teacher enters marks: stu_a1 = 17.5, stu_a2_cr = 0 (explicit zero), stu_a3 left blank
    const quizId = created.json.quiz.id;
    const saved = await srv.api('teacher_1', 'POST', `/api/quizzes/${quizId}/teacher-marks`, {
      entries: [
        { studentUid: 'stu_a1', obtainedMarks: 17.5, expectedVersion: 1 },
        { studentUid: 'stu_a2_cr', obtainedMarks: 0, expectedVersion: 1 },
      ],
    });
    assert.equal(saved.status, 200);
    assert.equal(saved.json.quiz.status, 'in_progress');
    assert.equal(saved.json.quiz.enteredCount, 2);
    assert.equal(saved.json.quiz.blankCount, 1);

    const zRow = saved.json.students.find((s: any) => s.studentUid === 'stu_a2_cr');
    assert.equal(zRow.obtainedMarks, 0);
    assert.equal(zRow.entryStatus, 'entered');
    assert.equal(zRow.automaticallyZeroed, false);

    const bRow = saved.json.students.find((s: any) => s.studentUid === 'stu_a3');
    assert.equal(bRow.obtainedMarks, null);
    assert.equal(bRow.entryStatus, 'blank');
  } finally {
    await srv.close();
  }
});

// ============================================================================
// Tests C, D, E, F, G, H, I, J, R: Assistant Delegation (Ordinary & CR),
// Cross-Section Block, Own-Row Allowed, Teacher-Mark Protection, Conflict Override,
// Submission & Temporary Access Removal, Unauthorized Tampering
// ============================================================================
test('Tests C–J & R: Full temporary assistant lifecycle (ordinary + CR), own-row allowed, teacher protection, conflict override, submit & security boundaries', async () => {
  const srv = await startTestServer(buildStandardFixture());
  try {
    const created = await srv.api('teacher_1', 'POST', '/api/quizzes', {
      teacherAssignmentId: 'asg_t1_3a',
      quizName: 'Quiz 2 — Agile & Scrum',
      quizNumber: 2,
      totalMarks: 10,
      quizDate: '2026-11-20',
    });
    const quizId = created.json.quiz.id;

    // Test E: Cross-section student (stu_b1 in 3B) rejected
    const crossSec = await srv.api('teacher_1', 'POST', `/api/quizzes/${quizId}/assistant`, {
      helperUid: 'stu_b1',
      expiryHours: 24,
    });
    assert.equal(crossSec.status, 403);

    // Test C: Assign ordinary student (stu_a1) — verify role & CR status unchanged
    const beforeUser = structuredClone(srv.store.get('users')!.get('stu_a1'));
    const assignOrd = await srv.api('teacher_1', 'POST', `/api/quizzes/${quizId}/assistant`, {
      helperUid: 'stu_a1',
      expiryHours: 24,
    });
    assert.equal(assignOrd.status, 201);
    const taskId = assignOrd.json.task.id;
    const afterUser = srv.store.get('users')!.get('stu_a1');
    assert.deepEqual(afterUser, beforeUser); // Zero permanent role mutation

    // Active task appears for stu_a1, NOT for stu_a3 or stu_b1
    const a1Tasks = await srv.api('stu_a1', 'GET', '/api/quizzes/student/active-tasks');
    assert.equal(a1Tasks.status, 200);
    assert.equal(a1Tasks.json.tasks.length, 1);
    assert.equal(a1Tasks.json.tasks[0].id, taskId);

    const a3Tasks = await srv.api('stu_a3', 'GET', '/api/quizzes/student/active-tasks');
    assert.equal(a3Tasks.json.tasks.length, 0);

    // Teacher enters mark for stu_a3 first (to verify teacher-mark protection!)
    const teacherEntry = await srv.api('teacher_1', 'POST', `/api/quizzes/${quizId}/teacher-marks`, {
      entries: [{ studentUid: 'stu_a3', obtainedMarks: 9, expectedVersion: 1 }],
    });
    assert.equal(teacherEntry.status, 200);

    // Assistant fetches restricted quiz view (zero emails/private PII)
    const helperView = await srv.api('stu_a1', 'GET', `/api/quizzes/${quizId}`);
    assert.equal(helperView.status, 200);
    assert.equal(helperView.json.actorRole, 'assistant');
    const ownRowInView = helperView.json.students.find((s: any) => s.studentUid === 'stu_a1');
    assert.equal(ownRowInView.isOwnRow, true);
    assert.equal('email' in ownRowInView, false);

    // Test J: Assistant CAN enter/save their own quiz mark (while teacher-entered marks remain protected)
    const ownEdit = await srv.api('stu_a1', 'POST', `/api/quizzes/${quizId}/assistant-marks`, {
      taskId,
      entries: [{ studentUid: 'stu_a1', obtainedMarks: 10, expectedVersion: 1 }],
    });
    assert.equal(ownEdit.status, 200);
    const savedOwnRow = ownEdit.json.students.find((s: any) => s.studentUid === 'stu_a1');
    assert.equal(savedOwnRow.obtainedMarks, 10);
    assert.equal(savedOwnRow.entryStatus, 'entered');
    assert.equal(savedOwnRow.entrySource, 'assistant');
    assert.equal(savedOwnRow.version, 2);

    // Test I: Assistant attempts to overwrite teacher-entered mark -> blocked (409 TEACHER_MARK_PROTECTED)
    const overwriteTeacher = await srv.api(
      'stu_a1',
      'POST',
      `/api/quizzes/${quizId}/assistant-marks`,
      {
        taskId,
        entries: [{ studentUid: 'stu_a3', obtainedMarks: 4, expectedVersion: 2 }],
      }
    );
    assert.equal(overwriteTeacher.status, 409);
    assert.equal(overwriteTeacher.json.conflicts[0].code, 'TEACHER_MARK_PROTECTED');

    // Test F: Assistant legitimately saves classmate (stu_a2_cr) mark -> transitions assigned -> in_progress
    const helperSave = await srv.api('stu_a1', 'POST', `/api/quizzes/${quizId}/assistant-marks`, {
      taskId,
      entries: [{ studentUid: 'stu_a2_cr', obtainedMarks: 8.5, expectedVersion: 1 }],
    });
    assert.equal(helperSave.status, 200);
    assert.equal(helperSave.json.task.status, 'in_progress');

    // Test H: Teacher attempts save on stu_a2_cr with STALE expectedVersion: 1 -> 409 conflict
    const staleTeacher = await srv.api('teacher_1', 'POST', `/api/quizzes/${quizId}/teacher-marks`, {
      entries: [{ studentUid: 'stu_a2_cr', obtainedMarks: 9.5, expectedVersion: 1 }],
    });
    assert.equal(staleTeacher.status, 409);
    assert.equal(staleTeacher.json.conflicts[0].code, 'VERSION_CONFLICT');

    // Teacher confirms authoritative override (forceOverwrite: true) -> succeeds
    const overrideTeacher = await srv.api(
      'teacher_1',
      'POST',
      `/api/quizzes/${quizId}/teacher-marks`,
      {
        entries: [
          { studentUid: 'stu_a2_cr', obtainedMarks: 9.5, expectedVersion: 1, forceOverwrite: true },
        ],
      }
    );
    assert.equal(overrideTeacher.status, 200);

    // Test R: Helper cannot finalize, edit draft, reopen, or read audit history
    assert.equal(
      (await srv.api('stu_a1', 'POST', `/api/quizzes/${quizId}/finalize`, { confirmAutoZero: true }))
        .status,
      403
    );
    assert.equal(
      (await srv.api('stu_a1', 'PATCH', `/api/quizzes/${quizId}`, { quizName: 'Hacked', totalMarks: 10 }))
        .status,
      403
    );
    assert.equal(
      (await srv.api('stu_a1', 'GET', `/api/quizzes/${quizId}/audit-history`)).status,
      403
    );

    // Test G: Assistant submits marks -> task closed, quiz awaiting_review, blanks NOT auto-zeroed, menu disappears
    const submitRes = await srv.api('stu_a1', 'POST', `/api/quizzes/${quizId}/assistant-submit`, {
      taskId,
      entries: [],
    });
    assert.equal(submitRes.status, 200);
    assert.equal(submitRes.json.submitted, true);
    assert.equal(submitRes.json.task.status, 'submitted');
    assert.equal(submitRes.json.summary.enteredCount, 3);
    assert.equal(submitRes.json.summary.blankCount, 0);

    // Active task menu immediately gone
    const a1TasksAfter = await srv.api('stu_a1', 'GET', '/api/quizzes/student/active-tasks');
    assert.equal(a1TasksAfter.json.tasks.length, 0);

    // Re-submitting or editing after submit is rejected
    const secondEdit = await srv.api('stu_a1', 'POST', `/api/quizzes/${quizId}/assistant-marks`, {
      taskId,
      entries: [{ studentUid: 'stu_a2_cr', obtainedMarks: 7 }],
    });
    assert.equal(secondEdit.status, 403);

    // Test D: Assign CR student (stu_a2_cr) -> works seamlessly & preserves CR role untouched
    const crBefore = structuredClone(srv.store.get('users')!.get('stu_a2_cr'));
    const assignCR = await srv.api('teacher_1', 'POST', `/api/quizzes/${quizId}/assistant`, {
      helperUid: 'stu_a2_cr',
      expiryHours: 12,
    });
    assert.equal(assignCR.status, 201);
    assert.equal(assignCR.json.task.helperIsCR, true);
    assert.deepEqual(srv.store.get('users')!.get('stu_a2_cr'), crBefore);
  } finally {
    await srv.close();
  }
});

// ============================================================================
// Tests K & L: Task Revocation & Automatic Time-Based Expiry
// ============================================================================
test('Tests K & L: Revoking or expiring assistant task blocks further writes while preserving saved marks', async () => {
  const clock = { nowMs: Date.parse('2026-11-20T10:00:00.000Z') };
  const srv = await startTestServer(buildStandardFixture(), clock);
  try {
    const created = await srv.api('teacher_1', 'POST', '/api/quizzes', {
      teacherAssignmentId: 'asg_t1_3a',
      quizName: 'Quiz 3 — Testing & QA',
      totalMarks: 15,
    });
    const quizId = created.json.quiz.id;

    // Assign stu_a1 for 2 hours
    const assigned = await srv.api('teacher_1', 'POST', `/api/quizzes/${quizId}/assistant`, {
      helperUid: 'stu_a1',
      expiryHours: 2,
    });
    const task1Id = assigned.json.task.id;

    // Assistant saves stu_a3 = 12
    const save1 = await srv.api('stu_a1', 'POST', `/api/quizzes/${quizId}/assistant-marks`, {
      taskId: task1Id,
      entries: [{ studentUid: 'stu_a3', obtainedMarks: 12, expectedVersion: 1 }],
    });
    assert.equal(save1.status, 200);

    // Test K: Teacher revokes immediately
    const revokeRes = await srv.api('teacher_1', 'POST', `/api/quizzes/${quizId}/assistant/revoke`, {
      reason: 'Teacher taking over entry',
    });
    assert.equal(revokeRes.status, 200);
    assert.equal(revokeRes.json.task.status, 'revoked');

    // Helper blocked from further edits & task removed from active-tasks
    const afterRevokeSave = await srv.api(
      'stu_a1',
      'POST',
      `/api/quizzes/${quizId}/assistant-marks`,
      {
        taskId: task1Id,
        entries: [{ studentUid: 'stu_a2_cr', obtainedMarks: 14 }],
      }
    );
    assert.equal(afterRevokeSave.status, 403);
    assert.equal(
      (await srv.api('stu_a1', 'GET', '/api/quizzes/student/active-tasks')).json.tasks.length,
      0
    );

    // Saved mark for stu_a3 is preserved!
    const detailAfterRevoke = await srv.api('teacher_1', 'GET', `/api/quizzes/${quizId}`);
    assert.equal(
      detailAfterRevoke.json.students.find((s: any) => s.studentUid === 'stu_a3').obtainedMarks,
      12
    );

    // Test L: Assign stu_a3 for 1 hour, advance clock by 2 hours -> auto-expires
    const assigned2 = await srv.api('teacher_1', 'POST', `/api/quizzes/${quizId}/assistant`, {
      helperUid: 'stu_a3',
      expiryHours: 1,
    });
    const task2Id = assigned2.json.task.id;
    clock.nowMs += 2 * 60 * 60 * 1000;

    // Active tasks for stu_a3 now empty
    const expiredTasks = await srv.api('stu_a3', 'GET', '/api/quizzes/student/active-tasks');
    assert.equal(expiredTasks.json.tasks.length, 0);

    // Attempt to save after expiry -> 403 TASK_EXPIRED
    const expiredWrite = await srv.api(
      'stu_a3',
      'POST',
      `/api/quizzes/${quizId}/assistant-marks`,
      {
        taskId: task2Id,
        entries: [{ studentUid: 'stu_a1', obtainedMarks: 11 }],
      }
    );
    assert.equal(expiredWrite.status, 403);
    assert.equal(expiredWrite.json.code, 'TASK_EXPIRED');
  } finally {
    await srv.close();
  }
});

// ============================================================================
// Tests M, N, O, P, Q: Large-Roster (>200) Auto-Zero Finalization, Explicit Zero
// Preservation, Controlled Reopening & Re-Finalization, Real PDF & PNG Pagination
// ============================================================================
test('Tests M–Q: Large-roster (>200) chunked auto-zero finalization, explicit 0 preservation, reopening to Rev #2, real A4 PDF & PNG pagination', async () => {
  // 3 base students + 210 bulk students = 213 students (tests >200 chunking!)
  const srv = await startTestServer(buildStandardFixture(210));
  try {
    const created = await srv.api('teacher_1', 'POST', '/api/quizzes', {
      teacherAssignmentId: 'asg_t1_3a',
      quizName: 'Mid-Term Assessment Quiz',
      quizNumber: 4,
      questionCount: 20,
      totalMarks: 25,
      quizDate: '2026-11-20',
    });
    assert.equal(created.status, 201);
    assert.equal(created.json.quiz.rosterCount, 213);
    const quizId = created.json.quiz.id;

    // Enter explicit marks for 2 students: stu_a1 = 22.5, stu_a2_cr = 0 (EXPLICIT ZERO)
    // Leave remaining 211 students blank
    const saved = await srv.api('teacher_1', 'POST', `/api/quizzes/${quizId}/teacher-marks`, {
      entries: [
        { studentUid: 'stu_a1', obtainedMarks: 22.5, expectedVersion: 1 },
        { studentUid: 'stu_a2_cr', obtainedMarks: 0, expectedVersion: 1 },
      ],
    });
    assert.equal(saved.status, 200);

    // Attempting finalization WITHOUT confirmAutoZero when blanks exist -> 400
    const unconfirmed = await srv.api('teacher_1', 'POST', `/api/quizzes/${quizId}/finalize`, {
      confirmAutoZero: false,
    });
    assert.equal(unconfirmed.status, 400);
    assert.equal(unconfirmed.json.code, 'AUTO_ZERO_CONFIRMATION_REQUIRED');
    assert.equal(unconfirmed.json.blankCount, 211);

    // Confirm finalization -> chunked processing across 213 students
    const fin1 = await srv.api('teacher_1', 'POST', `/api/quizzes/${quizId}/finalize`, {
      confirmAutoZero: true,
    });
    assert.equal(fin1.status, 200);
    assert.equal(fin1.json.quiz.status, 'finalized');
    assert.equal(fin1.json.quiz.resultRevision, 1);
    assert.equal(fin1.json.autoZeroedCount, 211);
    assert.equal(fin1.json.quiz.blankCount, 0);

    // Test N: Explicit zero (stu_a2_cr) preserved as entered/automaticallyZeroed=false,
    // while blank student (stu_a3) converted to auto_zero/automaticallyZeroed=true
    const explicitZeroRow = fin1.json.students.find((s: any) => s.studentUid === 'stu_a2_cr');
    assert.equal(explicitZeroRow.obtainedMarks, 0);
    assert.equal(explicitZeroRow.entryStatus, 'entered');
    assert.equal(explicitZeroRow.automaticallyZeroed, false);

    const autoZeroRow = fin1.json.students.find((s: any) => s.studentUid === 'stu_a3');
    assert.equal(autoZeroRow.obtainedMarks, 0);
    assert.equal(autoZeroRow.entryStatus, 'auto_zero');
    assert.equal(autoZeroRow.automaticallyZeroed, true);
    assert.ok(autoZeroRow.zeroReason);

    // Test O: Reopen finalized quiz -> preserves scores & finalizationHistory, does not revert zeros
    const reopened = await srv.api('teacher_1', 'POST', `/api/quizzes/${quizId}/reopen`, {
      reason: 'Rechecked late answer paper for stu_a3',
    });
    assert.equal(reopened.status, 200);
    assert.equal(reopened.json.quiz.status, 'in_progress');
    assert.equal(reopened.json.quiz.finalizationHistory.length, 1);

    // Update stu_a3 from auto_zero 0 -> 19
    const editAfterReopen = await srv.api(
      'teacher_1',
      'POST',
      `/api/quizzes/${quizId}/teacher-marks`,
      {
        entries: [{ studentUid: 'stu_a3', obtainedMarks: 19, forceOverwrite: true }],
      }
    );
    assert.equal(editAfterReopen.status, 200);

    // Re-finalize -> Revision #2
    const fin2 = await srv.api('teacher_1', 'POST', `/api/quizzes/${quizId}/finalize`, {
      confirmAutoZero: true,
    });
    assert.equal(fin2.status, 200);
    assert.equal(fin2.json.quiz.resultRevision, 2);
    assert.equal(fin2.json.quiz.finalizationHistory.length, 2);

    // Fetch authoritative finalized results
    const finalizedPayload = await srv.api(
      'teacher_1',
      'GET',
      `/api/quizzes/${quizId}/finalized-results`
    );
    assert.equal(finalizedPayload.status, 200);
    assert.equal(finalizedPayload.json.revision, 2);
    assert.equal(finalizedPayload.json.students.length, 213);

    // Test P: Real multi-page A4 PDF generation from authoritative finalized data
    const pdf = generateQuizResultPDF({
      quiz: finalizedPayload.json.quiz,
      students: finalizedPayload.json.students,
      summary: finalizedPayload.json.summary,
    });
    const pdfHeader = new TextDecoder().decode(new Uint8Array(pdf.arrayBuffer.slice(0, 8)));
    assert.equal(pdfHeader.startsWith('%PDF-'), true);
    assert.ok(pdf.arrayBuffer.byteLength > 4000, 'PDF should contain full multi-page binary content');
    assert.ok(pdf.pageCount >= 4, `Expected multi-page PDF for 213 students, got ${pdf.pageCount}`);
    assert.ok(pdf.filename.includes('Rev2'));

    // Test Q: High-resolution paginated PNG sheet slicing (25 rows/page -> 9 pages for 213 students)
    const imagePages = buildQuizExportPages(finalizedPayload.json.students, QUIZ_IMAGE_ROWS_PER_PAGE);
    assert.equal(imagePages.length, Math.ceil(213 / QUIZ_IMAGE_ROWS_PER_PAGE));
    assert.equal(imagePages[0].rows.length, 25);
    assert.equal(imagePages[imagePages.length - 1].rows.length, 213 % 25);
    const pngPageName = buildQuizExportFilename(finalizedPayload.json.quiz, 'png', {
      pageNumber: 2,
      totalPages: imagePages.length,
    });
    assert.ok(pngPageName.endsWith(`_Rev2_Page2of${imagePages.length}.png`));

    // Verify summary math integrity
    const recomputed = computeQuizSummaryStats(
      finalizedPayload.json.students,
      finalizedPayload.json.quiz.totalMarks
    );
    assert.equal(recomputed.totalStudents, 213);
    assert.equal(recomputed.highestMarks, 22.5);
    assert.equal(recomputed.lowestMarks, 0);
    assert.equal(recomputed.autoZeroCount, 210);
    assert.equal(recomputed.explicitZeroCount, 1);

    // Verify audit history recorded lifecycle events
    const audit = await srv.api('teacher_1', 'GET', `/api/quizzes/${quizId}/audit-history`);
    assert.equal(audit.status, 200);
    const eventTypes = new Set(audit.json.events.map((e: any) => e.eventType));
    assert.ok(eventTypes.has('quiz_created'));
    assert.ok(eventTypes.has('quiz_finalized'));
    assert.ok(eventTypes.has('quiz_reopened'));
    assert.ok(eventTypes.has('marks_auto_zeroed'));
  } finally {
    await srv.close();
  }
});

// ============================================================================
// Test S: Static Security Rules, Navigation Isolation & Portal Regression Checks
// ============================================================================
test('Test S: Security rules & portal isolation contracts hold cleanly with zero regressions', () => {
  const root = process.cwd();
  const rules = fs.readFileSync(path.join(root, 'firestore.rules'), 'utf8');
  const teacherLayout = fs.readFileSync(
    path.join(root, 'src/components/teacher/TeacherLayout.tsx'),
    'utf8'
  );
  const sideDrawer = fs.readFileSync(
    path.join(root, 'src/components/common/SideDrawer.tsx'),
    'utf8'
  );
  const desktopSidebar = fs.readFileSync(
    path.join(root, 'src/components/common/StudentDesktopSidebar.tsx'),
    'utf8'
  );
  const appTsx = fs.readFileSync(path.join(root, 'src/App.tsx'), 'utf8');

  // Firestore rules hard gates
  assert.ok(rules.includes('match /quizzes/{quizId}'));
  assert.ok(rules.includes('match /quizMarkEntryTasks/{taskId}'));
  assert.ok(rules.includes('isActiveQuizHelperForQuiz'));
  assert.ok(rules.includes("get('expiresAtMs', 0) > request.time.toMillis()"));
  assert.ok(!rules.includes('studentUid != request.auth.uid'));
  assert.ok(rules.includes("resource.data.get('entrySource', 'none') == 'teacher'"));
  assert.ok(rules.includes('allow update, delete: if false;'));

  // Teacher Portal has Quizzes in hamburger menu; Student Portal does NOT
  assert.ok(teacherLayout.includes("{ id: 'quizzes', label: 'Quizzes', icon: ClipboardList }"));
  assert.ok(teacherLayout.includes('<TeacherQuizzesView'));

  // Student Portal conditionally renders Manage Quiz ONLY when activeQuizTasksCount > 0
  assert.ok(sideDrawer.includes('activeQuizTasksCount > 0 && onOpenManageQuiz'));
  assert.ok(sideDrawer.includes('Manage Quiz'));
  assert.ok(desktopSidebar.includes('activeQuizTasksCount > 0 && onOpenManageQuiz'));
  assert.ok(desktopSidebar.includes('Manage Quiz'));
  assert.ok(appTsx.includes('subscribeToStudentActiveQuizTasks'));
  assert.ok(appTsx.includes('<StudentQuizTaskScreen'));

  // Existing CR/GR Panel & Teacher portal invariants untouched
  assert.ok(sideDrawer.includes('Control Panel'));
  assert.ok(appTsx.includes('<CRLayout'));
  assert.ok(appTsx.includes('<AdminLayout'));
});

// ============================================================================
// Test T: Real REST Adapter & Strict Firestore Rules Simulation (Reproduces & Verifies 403 Fixes)
// ============================================================================
function encodeRestVal(val: any): Record<string, any> {
  if (val === null || val === undefined) return { nullValue: null };
  if (typeof val === 'boolean') return { booleanValue: val };
  if (typeof val === 'number') {
    return Number.isInteger(val) ? { integerValue: String(val) } : { doubleValue: val };
  }
  if (typeof val === 'string') return { stringValue: val };
  if (Array.isArray(val)) {
    const values = val.map(encodeRestVal);
    return values.length > 0 ? { arrayValue: { values } } : { arrayValue: {} };
  }
  if (typeof val === 'object') {
    return { mapValue: { fields: encodeRestFields(val) } };
  }
  return { stringValue: String(val) };
}

function encodeRestFields(obj: Record<string, any>): Record<string, any> {
  const fields: Record<string, any> = {};
  for (const [k, v] of Object.entries(obj || {})) {
    if (v !== undefined) fields[k] = encodeRestVal(v);
  }
  return fields;
}

function decodeRestVal(val: any): any {
  if (!val || typeof val !== 'object') return null;
  if ('stringValue' in val) return val.stringValue;
  if ('integerValue' in val) return Number(val.integerValue);
  if ('doubleValue' in val) return Number(val.doubleValue);
  if ('booleanValue' in val) return Boolean(val.booleanValue);
  if ('nullValue' in val) return null;
  if ('timestampValue' in val) return val.timestampValue;
  if ('arrayValue' in val) {
    return Array.isArray(val.arrayValue?.values) ? val.arrayValue.values.map(decodeRestVal) : [];
  }
  if ('mapValue' in val) {
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(val.mapValue?.fields || {})) {
      out[k] = decodeRestVal(v);
    }
    return out;
  }
  return null;
}

function decodeRestFields(fields: Record<string, any> | undefined): Record<string, any> {
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(fields || {})) {
    out[k] = decodeRestVal(v);
  }
  return out;
}

test('Test T: Real REST adapter (no quizDbOverride) enforces strict firestore.rules and passes teacher quiz list + assistant save/submit atomically', async () => {
  const fixture = buildStandardFixture(2);
  // Ensure users docs satisfy isActiveTeacher() (assignedSubjects.size() > 0) as in real Firestore
  fixture.users.teacher_1.assignedSubjects = ['off_se_3a'];
  fixture.users.teacher_2.assignedSubjects = ['off_se_3b'];

  const dbState = new Map<string, Record<string, any>>();
  for (const [col, docs] of Object.entries(fixture)) {
    for (const [id, data] of Object.entries(docs)) {
      dbState.set(`${col}/${id}`, structuredClone(data));
    }
  }

  let fixedNow = Date.parse('2026-11-22T10:00:00.000Z');
  const callers: Record<string, QuizVerifiedCaller> = {
    tok_teacher_1: { uid: 'teacher_1', email: 'ayesha.khan@awkum.edu.pk', idToken: 'tok_teacher_1' },
    tok_teacher_2: { uid: 'teacher_2', email: 'bilal.ahmad@awkum.edu.pk', idToken: 'tok_teacher_2' },
    tok_stu_a1: { uid: 'stu_a1', email: 'hamza@awkum.edu.pk', idToken: 'tok_stu_a1' },
    tok_stu_a2_cr: { uid: 'stu_a2_cr', email: 'zainab@awkum.edu.pk', idToken: 'tok_stu_a2_cr' },
  };

  const docPrefix = 'projects/awku-mardan/databases/(default)/documents/';
  const baseRestEndpoint = 'https://firestore.googleapis.com/v1/projects/awku-mardan/databases/(default)/documents';

  const isActiveTeacherUser = (uid: string): boolean => {
    const u = dbState.get(`users/${uid}`);
    return Boolean(
      u &&
        u.teacherStatus === 'active' &&
        u.role === 'teacher' &&
        u.status !== 'suspended' &&
        Array.isArray(u.assignedSubjects) &&
        u.assignedSubjects.length > 0
    );
  };

  const isActiveHelperForQuizPreCommit = (uid: string, quizId: string, snapshot: Map<string, Record<string, any>>): boolean => {
    const u = snapshot.get(`users/${uid}`);
    if (u && u.status === 'suspended') return false;
    const quiz = snapshot.get(`quizzes/${quizId}`);
    if (!quiz || !['draft', 'in_progress', 'awaiting_review'].includes(quiz.status || '')) return false;
    const taskId = quiz.currentMarkEntryTaskId || '';
    if (!taskId) return false;
    const task = snapshot.get(`quizMarkEntryTasks/${taskId}`);
    if (!task) return false;
    return (
      task.quizId === quizId &&
      task.helperUid === uid &&
      ['assigned', 'in_progress'].includes(task.status || '') &&
      Number(task.expiresAtMs || 0) > fixedNow
    );
  };

  const computeAffectedKeys = (
    beforeDoc: Record<string, any> | undefined,
    afterDoc: Record<string, any>
  ): string[] => {
    const b = beforeDoc || {};
    const keys = new Set([...Object.keys(b), ...Object.keys(afterDoc)]);
    const changed: string[] = [];
    for (const k of keys) {
      if (JSON.stringify(b[k]) !== JSON.stringify(afterDoc[k])) {
        changed.push(k);
      }
    }
    return changed;
  };

  const evaluateWriteAgainstRules = (
    callerUid: string,
    docPath: string,
    incomingFields: Record<string, any>,
    updateMask: string[] | null,
    preCommitSnapshot: Map<string, Record<string, any>>
  ): { ok: true; nextDoc: Record<string, any> } | { ok: false; reason: string } => {
    const beforeDoc = preCommitSnapshot.get(docPath);
    const nextDoc = updateMask
      ? {
          ...(beforeDoc || {}),
          ...Object.fromEntries(
            updateMask.filter((k) => k in incomingFields).map((k) => [k, incomingFields[k]])
          ),
        }
      : { ...incomingFields };

    const parts = docPath.split('/');

    // quizzes/{quizId}
    if (parts.length === 2 && parts[0] === 'quizzes') {
      const quizId = parts[1];
      if (!beforeDoc) {
        const asg = preCommitSnapshot.get(`subjectTeacherAssignments/${nextDoc.teacherAssignmentId || ''}`);
        if (
          !isActiveTeacherUser(callerUid) ||
          nextDoc.createdByTeacherUid !== callerUid ||
          !asg ||
          asg.teacherUid !== callerUid ||
          asg.status !== 'active'
        ) {
          return { ok: false, reason: 'Quiz create denied by firestore.rules' };
        }
        return { ok: true, nextDoc };
      }
      if (isActiveTeacherUser(callerUid) && beforeDoc.createdByTeacherUid === callerUid) {
        return { ok: true, nextDoc };
      }
      const affected = computeAffectedKeys(beforeDoc, nextDoc);
      const allowed = new Set([
        'status',
        'rosterCount',
        'enteredCount',
        'blankCount',
        'autoZeroCount',
        'currentAssistantStatus',
        'lastAssistantSubmittedAt',
        'updatedAt',
      ]);
      if (
        isActiveHelperForQuizPreCommit(callerUid, quizId, preCommitSnapshot) &&
        affected.every((k) => allowed.has(k)) &&
        ['draft', 'in_progress', 'awaiting_review'].includes(nextDoc.status) &&
        ['in_progress', 'submitted'].includes(nextDoc.currentAssistantStatus)
      ) {
        return { ok: true, nextDoc };
      }
      return {
        ok: false,
        reason: `quizzes/${quizId} update denied (assistantActive=${isActiveHelperForQuizPreCommit(
          callerUid,
          quizId,
          preCommitSnapshot
        )}, affected=${affected.join(',')})`,
      };
    }

    // quizzes/{quizId}/students/{studentUid}
    if (parts.length === 4 && parts[0] === 'quizzes' && parts[2] === 'students') {
      const [, quizId, , studentUid] = parts;
      const quiz = preCommitSnapshot.get(`quizzes/${quizId}`);
      if (!beforeDoc) {
        if (isActiveTeacherUser(callerUid) && quiz?.createdByTeacherUid === callerUid) {
          return { ok: true, nextDoc };
        }
        return { ok: false, reason: 'Student row create denied' };
      }
      if (isActiveTeacherUser(callerUid) && quiz?.createdByTeacherUid === callerUid) {
        return { ok: true, nextDoc };
      }
      const affected = computeAffectedKeys(beforeDoc, nextDoc);
      const allowed = new Set([
        'obtainedMarks',
        'entryStatus',
        'entrySource',
        'enteredByUid',
        'enteredByName',
        'version',
        'automaticallyZeroed',
        'zeroReason',
        'updatedAt',
      ]);
      const isTeacherLocked =
        beforeDoc.entrySource === 'teacher' && beforeDoc.entryStatus !== 'blank';
      if (
        isActiveHelperForQuizPreCommit(callerUid, quizId, preCommitSnapshot) &&
        !isTeacherLocked &&
        affected.every((k) => allowed.has(k)) &&
        nextDoc.automaticallyZeroed === false &&
        nextDoc.version === Number(beforeDoc.version || 0) + 1
      ) {
        return { ok: true, nextDoc };
      }
      return {
        ok: false,
        reason: `students/${studentUid} update denied (affected=${affected.join(',')})`,
      };
    }

    // quizzes/{quizId}/auditEvents/{eventId}
    if (parts.length === 4 && parts[0] === 'quizzes' && parts[2] === 'auditEvents') {
      const [, quizId] = parts;
      const quiz = preCommitSnapshot.get(`quizzes/${quizId}`);
      if (
        (isActiveTeacherUser(callerUid) && quiz?.createdByTeacherUid === callerUid) ||
        isActiveHelperForQuizPreCommit(callerUid, quizId, preCommitSnapshot) ||
        (quiz?.currentAssistantUid === callerUid &&
          ['assistant_submitted', 'assistant_task_expired'].includes(nextDoc.eventType))
      ) {
        return { ok: true, nextDoc };
      }
      return { ok: false, reason: `auditEvents create denied (${nextDoc.eventType})` };
    }

    // quizMarkEntryTasks/{taskId}
    if (parts.length === 2 && parts[0] === 'quizMarkEntryTasks') {
      if (!beforeDoc) {
        const quiz = preCommitSnapshot.get(`quizzes/${nextDoc.quizId || ''}`);
        if (
          isActiveTeacherUser(callerUid) &&
          nextDoc.teacherUid === callerUid &&
          nextDoc.status === 'assigned' &&
          quiz?.createdByTeacherUid === callerUid
        ) {
          return { ok: true, nextDoc };
        }
        return { ok: false, reason: 'Task create denied' };
      }
      if (isActiveTeacherUser(callerUid) && beforeDoc.teacherUid === callerUid) {
        return { ok: true, nextDoc };
      }
      const affected = computeAffectedKeys(beforeDoc, nextDoc);
      const allowed = new Set(['status', 'startedAt', 'submittedAt', 'updatedAt']);
      if (
        beforeDoc.helperUid === callerUid &&
        ['assigned', 'in_progress'].includes(beforeDoc.status) &&
        Number(beforeDoc.expiresAtMs || 0) > fixedNow &&
        affected.every((k) => allowed.has(k)) &&
        ['in_progress', 'submitted'].includes(nextDoc.status)
      ) {
        return { ok: true, nextDoc };
      }
      return { ok: false, reason: `Task update denied (affected=${affected.join(',')})` };
    }

    return { ok: false, reason: `Unhandled path ${docPath}` };
  };

  const seenRestOps: string[] = [];
  const originalFetch = globalThis.fetch;

  const permDeniedRes = (reason: string) =>
    new Response(
      JSON.stringify({
        error: { code: 403, message: 'Missing or insufficient permissions.', status: 'PERMISSION_DENIED', reason },
      }),
      { status: 403, headers: { 'Content-Type': 'application/json' } }
    );

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (!urlStr.startsWith(baseRestEndpoint)) {
      return originalFetch(input, init);
    }

    const authHeader =
      init?.headers instanceof Headers
        ? init.headers.get('Authorization')
        : (init?.headers as Record<string, string> | undefined)?.Authorization ||
          (init?.headers as Record<string, string> | undefined)?.authorization;
    const token = String(authHeader || '').replace(/^Bearer\s+/i, '').trim();
    const caller = callers[token];
    if (!caller) {
      return permDeniedRes('Unauthenticated REST call');
    }

    const method = (init?.method || 'GET').toUpperCase();
    const relAndQuery = urlStr.slice(baseRestEndpoint.length);
    const [relNoQuery, queryStr] = relAndQuery.split('?');

    // Handle :runQuery
    if (method === 'POST' && relNoQuery.endsWith(':runQuery')) {
      const parentPath = decodeURIComponent(relNoQuery.slice(0, -':runQuery'.length)).replace(/^\/+|\/+$/g, '');
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      const sq = body.structuredQuery || {};
      const colId = sq.from?.[0]?.collectionId;
      const fullCol = parentPath ? `${parentPath}/${colId}` : colId;
      seenRestOps.push(`runQuery:${fullCol}`);

      const rawWhere = sq.where;
      const filters: Array<{ field: string; op: string; value: any }> = [];
      if (rawWhere?.fieldFilter) {
        filters.push({
          field: rawWhere.fieldFilter.field?.fieldPath,
          op: rawWhere.fieldFilter.op,
          value: decodeRestVal(rawWhere.fieldFilter.value),
        });
      } else if (Array.isArray(rawWhere?.compositeFilter?.filters)) {
        for (const f of rawWhere.compositeFilter.filters) {
          filters.push({
            field: f.fieldFilter?.field?.fieldPath,
            op: f.fieldFilter?.op,
            value: decodeRestVal(f.fieldFilter?.value),
          });
        }
      }

      if (fullCol === 'quizzes') {
        const hasOwnerFilter = filters.some(
          (f) => f.field === 'createdByTeacherUid' && f.op === 'EQUAL' && f.value === caller.uid
        );
        if (!isActiveTeacherUser(caller.uid) || !hasOwnerFilter) {
          return permDeniedRes('Quizzes query lacks createdByTeacherUid == request.auth.uid or active teacher');
        }
      } else if (fullCol === 'quizMarkEntryTasks') {
        const hasHelperFilter = filters.some(
          (f) => f.field === 'helperUid' && f.op === 'EQUAL' && f.value === caller.uid
        );
        const hasTeacherFilter =
          isActiveTeacherUser(caller.uid) &&
          filters.some((f) => f.field === 'teacherUid' && f.op === 'EQUAL' && f.value === caller.uid);
        if (!hasHelperFilter && !hasTeacherFilter) {
          return permDeniedRes('quizMarkEntryTasks query must filter by helperUid or teacherUid == auth.uid');
        }
      }

      const matched: Array<{ document: any }> = [];
      for (const [docPath, data] of dbState.entries()) {
        const lastSlash = docPath.lastIndexOf('/');
        const col = docPath.slice(0, lastSlash);
        if (col !== fullCol) continue;
        const ok = filters.every((f) => (f.op === 'EQUAL' ? data[f.field] === f.value : true));
        if (ok) {
          matched.push({
            document: {
              name: `${docPrefix}${docPath}`,
              fields: encodeRestFields(data),
            },
          });
        }
      }
      return new Response(JSON.stringify(matched), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    // Handle :commit
    if (method === 'POST' && relNoQuery === ':commit') {
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      const writes = Array.isArray(body.writes) ? body.writes : [];
      seenRestOps.push(`commit:${writes.length}`);

      const preSnapshot = new Map<string, Record<string, any>>();
      for (const [k, v] of dbState.entries()) preSnapshot.set(k, structuredClone(v));

      const stagedNextDocs = new Map<string, Record<string, any>>();
      for (const w of writes) {
        const name = String(w?.update?.name || '');
        if (!name.startsWith(docPrefix)) {
          return permDeniedRes('Invalid document name in commit');
        }
        const docPath = name.slice(docPrefix.length);
        const incoming = decodeRestFields(w.update.fields);
        const mask = Array.isArray(w.updateMask?.fieldPaths) ? w.updateMask.fieldPaths : null;
        const check = evaluateWriteAgainstRules(caller.uid, docPath, incoming, mask, preSnapshot);
        if (!check.ok) {
          return permDeniedRes(check.reason);
        }
        stagedNextDocs.set(docPath, check.nextDoc);
      }

      for (const [docPath, nextDoc] of stagedNextDocs.entries()) {
        dbState.set(docPath, nextDoc);
      }
      return new Response(JSON.stringify({ writeResults: writes.map(() => ({})) }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    const cleanRel = decodeURIComponent(relNoQuery).replace(/^\/+|\/+$/g, '');

    // Handle PATCH (setDoc / patchDoc)
    if (method === 'PATCH') {
      seenRestOps.push(`patch:${cleanRel}`);
      const params = new URLSearchParams(queryStr || '');
      const mask = params.getAll('updateMask.fieldPaths');
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      const incoming = decodeRestFields(body.fields);
      const check = evaluateWriteAgainstRules(
        caller.uid,
        cleanRel,
        incoming,
        mask.length > 0 ? mask : null,
        dbState
      );
      if (!check.ok) {
        return permDeniedRes(check.reason);
      }
      dbState.set(cleanRel, check.nextDoc);
      return new Response(
        JSON.stringify({ name: `${docPrefix}${cleanRel}`, fields: encodeRestFields(check.nextDoc) }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    // Handle GET single doc or unfiltered collection list
    if (method === 'GET') {
      const segs = cleanRel.split('/').filter(Boolean);
      const isCollectionList = segs.length % 2 === 1;
      seenRestOps.push(`${isCollectionList ? 'list' : 'get'}:${cleanRel}`);

      if (isCollectionList) {
        // Strict rule enforcement: unfiltered GET /documents/quizzes or /quizMarkEntryTasks ALWAYS fails with 403!
        if (cleanRel === 'quizzes' || cleanRel === 'quizMarkEntryTasks') {
          return permDeniedRes(`Unfiltered collection list on ${cleanRel} is forbidden by firestore.rules`);
        }
        if (segs.length === 3 && segs[0] === 'quizzes' && segs[2] === 'students') {
          const quizId = segs[1];
          const quiz = dbState.get(`quizzes/${quizId}`);
          const canRead =
            (isActiveTeacherUser(caller.uid) && quiz?.createdByTeacherUid === caller.uid) ||
            isActiveHelperForQuizPreCommit(caller.uid, quizId, dbState);
          if (!canRead) return permDeniedRes(`Cannot list students for ${quizId}`);
        }
        const docs: any[] = [];
        for (const [docPath, data] of dbState.entries()) {
          const lastSlash = docPath.lastIndexOf('/');
          if (docPath.slice(0, lastSlash) === cleanRel) {
            docs.push({ name: `${docPrefix}${docPath}`, fields: encodeRestFields(data) });
          }
        }
        return new Response(JSON.stringify({ documents: docs }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      // Single document GET
      if (segs.length === 2 && segs[0] === 'quizzes') {
        const quiz = dbState.get(cleanRel);
        if (quiz) {
          const isOwner = isActiveTeacherUser(caller.uid) && quiz.createdByTeacherUid === caller.uid;
          const isAssistant =
            quiz.currentAssistantUid === caller.uid &&
            ['assigned', 'in_progress'].includes(quiz.currentAssistantStatus || '') &&
            ['draft', 'in_progress', 'awaiting_review'].includes(quiz.status || '');
          if (!isOwner && !isAssistant) {
            return permDeniedRes(`Cannot get quiz ${segs[1]}`);
          }
        }
      }
      const doc = dbState.get(cleanRel);
      if (!doc) {
        return new Response(JSON.stringify({ error: { code: 404, message: 'Not found' } }), {
          status: 404,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify({ name: `${docPrefix}${cleanRel}`, fields: encodeRestFields(doc) }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    return permDeniedRes(`Unsupported method ${method} on ${cleanRel}`);
  }) as typeof fetch;

  let server: http.Server | null = null;
  try {
    // Notice NO quizDbOverride here: exercises the real server.ts REST adapter + documents:commit + :runQuery!
    const app = await createServerApp({
      skipVite: true,
      verifyCallerOverride: async (req) => {
        const tok = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
        return callers[tok] || null;
      },
      quizNowOverride: () => fixedNow,
    });
    server = app.listen(0);
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const apiBase = `http://127.0.0.1:${addr.port}`;

    const api = async (tok: string, method: string, p: string, body?: any) => {
      const r = await originalFetch(`${apiBase}${p}`, {
        method,
        headers: {
          Authorization: `Bearer ${tok}`,
          'Content-Type': 'application/json',
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const json = await r.json().catch(() => ({}));
      return { status: r.status, json };
    };

    // 1. Teacher opens Quizzes tab initially (before creating any quiz) -> MUST return 200, NEVER 403!
    const initialList = await api('tok_teacher_1', 'GET', '/api/quizzes?sectionSubjectId=off_se_3a');
    assert.equal(initialList.status, 200, JSON.stringify(initialList.json));
    assert.deepEqual(initialList.json.quizzes, []);
    assert.ok(
      seenRestOps.includes('runQuery:quizzes'),
      'Expected scoped :runQuery on quizzes instead of unfiltered list'
    );
    assert.ok(!seenRestOps.includes('list:quizzes'), 'Must never issue unfiltered GET /documents/quizzes');

    // 2. Teacher creates a quiz
    const created = await api('tok_teacher_1', 'POST', '/api/quizzes', {
      teacherAssignmentId: 'asg_t1_3a',
      sectionSubjectId: 'off_se_3a',
      quizName: 'Quiz 1 (REST Verified)',
      quizNumber: 1,
      totalMarks: 10,
      quizDate: '2026-11-22',
    });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    const quizId = created.json.quiz.id;

    // 3. Simulate legacy polluted 'id' field on a student doc in Firestore (confirming patchDoc updateMask is immune)
    const pollutedStudentPath = `quizzes/${quizId}/students/stu_a2_cr`;
    const pollutedDoc = dbState.get(pollutedStudentPath)!;
    dbState.set(pollutedStudentPath, { ...pollutedDoc, id: 'stu_a2_cr' });

    // 4. Teacher enters Quiz tab again -> lists created quiz via :runQuery with HTTP 200
    const listedAfterCreate = await api('tok_teacher_1', 'GET', '/api/quizzes?sectionSubjectId=off_se_3a');
    assert.equal(listedAfterCreate.status, 200, JSON.stringify(listedAfterCreate.json));
    assert.equal(listedAfterCreate.json.quizzes.length, 1);
    assert.equal(listedAfterCreate.json.quizzes[0].id, quizId);

    // Cross-teacher list returns only teacher_2's quizzes (0)
    const t2List = await api('tok_teacher_2', 'GET', '/api/quizzes');
    assert.equal(t2List.status, 200);
    assert.equal(t2List.json.quizzes.length, 0);

    // 5. Assign temporary student assistant (stu_a1)
    const assigned = await api('tok_teacher_1', 'POST', `/api/quizzes/${quizId}/assistant`, {
      helperUid: 'stu_a1',
      expiryHours: 12,
    });
    assert.equal(assigned.status, 201, JSON.stringify(assigned.json));
    const taskId = assigned.json.task.id;

    // 6. Assistant queries active tasks via :runQuery -> HTTP 200 (never unfiltered list!)
    const activeTasksRes = await api('tok_stu_a1', 'GET', '/api/quizzes/student/active-tasks');
    assert.equal(activeTasksRes.status, 200, JSON.stringify(activeTasksRes.json));
    assert.equal(activeTasksRes.json.tasks.length, 1);
    assert.ok(seenRestOps.includes('runQuery:quizMarkEntryTasks'));
    assert.ok(!seenRestOps.includes('list:quizMarkEntryTasks'));

    // 7. Assistant saves draft mark for peer stu_a2_cr -> atomic :commit with strict field masks -> HTTP 200!
    const draftSave = await api('tok_stu_a1', 'POST', `/api/quizzes/${quizId}/assistant-marks`, {
      taskId,
      entries: [{ studentUid: 'stu_a2_cr', obtainedMarks: 8, expectedVersion: 1 }],
    });
    assert.equal(draftSave.status, 200, JSON.stringify(draftSave.json));
    assert.equal(draftSave.json.savedCount, 1);

    // 8. Assistant submits marks (including another unsaved student row stu_a3) -> atomic :commit -> HTTP 200!
    const submitRes = await api('tok_stu_a1', 'POST', `/api/quizzes/${quizId}/assistant-submit`, {
      taskId,
      entries: [{ studentUid: 'stu_a3', obtainedMarks: 9, expectedVersion: 1 }],
    });
    assert.equal(submitRes.status, 200, JSON.stringify(submitRes.json));
    assert.equal(submitRes.json.submitted, true);
    assert.equal(submitRes.json.summary.enteredCount, 2);
    assert.equal(submitRes.json.summary.blankCount, 3);

    // 9. Verify persisted state in Firestore store & ended assistant access
    const quizAfterSubmit = dbState.get(`quizzes/${quizId}`)!;
    const taskAfterSubmit = dbState.get(`quizMarkEntryTasks/${taskId}`)!;
    assert.equal(quizAfterSubmit.status, 'awaiting_review');
    assert.equal(quizAfterSubmit.currentAssistantStatus, 'submitted');
    assert.equal(taskAfterSubmit.status, 'submitted');

    const postSubmitActiveTasks = await api('tok_stu_a1', 'GET', '/api/quizzes/student/active-tasks');
    assert.equal(postSubmitActiveTasks.status, 200);
    assert.equal(postSubmitActiveTasks.json.tasks.length, 0);

    const postSubmitEdit = await api('tok_stu_a1', 'POST', `/api/quizzes/${quizId}/assistant-marks`, {
      taskId,
      entries: [{ studentUid: 'stu_a3', obtainedMarks: 7, expectedVersion: 2 }],
    });
    assert.ok(
      postSubmitEdit.status === 403 || postSubmitEdit.status === 404,
      `Expected post-submit edit rejection (403/404), got ${postSubmitEdit.status}`
    );

    // 10. Teacher still owns quiz, lists it, and finalizes it cleanly over REST
    const teacherAfterSubmit = await api('tok_teacher_1', 'GET', `/api/quizzes/${quizId}`);
    assert.equal(teacherAfterSubmit.status, 200);
    assert.equal(teacherAfterSubmit.json.quiz.status, 'awaiting_review');

    const finalized = await api('tok_teacher_1', 'POST', `/api/quizzes/${quizId}/finalize`, {
      confirmAutoZero: true,
    });
    assert.equal(finalized.status, 200, JSON.stringify(finalized.json));
    assert.equal(finalized.json.quiz.status, 'finalized');
    assert.equal(finalized.json.autoZeroedCount, 3);
  } finally {
    globalThis.fetch = originalFetch;
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
  }
});

