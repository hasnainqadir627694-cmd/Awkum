import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createServerApp } from '../../../server';
import {
  TeacherInvitationDbAdapter,
  TeacherInvitationTxContext,
  InvitationVerifiedCaller,
} from '../../server/teacherInvitationHandler';
import {
  buildRevokedAssignmentsForUser,
  buildRevokedCandidatesForSubject,
  evaluateSubjectActiveTeacherConflict,
  shouldApplyReactivationFocus,
} from '../multiSubjectTeachingPolicy';
import type { SubjectConfig, SubjectTeacherAssignment } from '../../data/adminData';

const MASTER_ADMIN_EMAIL = 'hasnainbuilds724656@gmail.com';

function createTransactionalMemoryDb(
  initial?: Record<string, Record<string, Record<string, any>>>
): {
  store: Map<string, Map<string, Record<string, any>>>;
  adapter: TeacherInvitationDbAdapter;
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

  const listCollection = (
    col: string,
    maxDocs = 500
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

  const findByCode = (
    normalizedCode: string
  ): { id: string; data: Record<string, any> } | null => {
    const invMap = store.get('subjectInvitations');
    if (!invMap) return null;
    for (const [id, data] of invMap.entries()) {
      if (String(data.invitationCode || '').trim().toUpperCase() === normalizedCode) {
        return { id, data: structuredClone(data) };
      }
    }
    return null;
  };

  const adapter: TeacherInvitationDbAdapter = {
    getDoc: async (col, docId) => readDoc(col, docId),
    setDoc: async (col, docId, data) => writeDoc(col, docId, data),
    listDocs: async (col, _idToken, maxDocs = 500) => listCollection(col, maxDocs),
    addDoc: async (col, data) => {
      const id = `doc_${autoSeq++}`;
      writeDoc(col, id, data);
      return id;
    },
    findInvitationByCode: async (code) => findByCode(code),
    runTransaction: async <T,>(
      _idToken: string,
      fn: (tx: TeacherInvitationTxContext) => Promise<T>
    ): Promise<T> => {
      const exec = async () => {
        const txCtx: TeacherInvitationTxContext = {
          getDoc: async (col, docId) => readDoc(col, docId),
          setDoc: async (col, docId, data) => writeDoc(col, docId, data),
          listDocs: async (col, maxDocs = 500) => listCollection(col, maxDocs),
          addDoc: async (col, data) => {
            const id = `doc_${autoSeq++}`;
            writeDoc(col, id, data);
            return id;
          },
          findInvitationByCode: async (code) => findByCode(code),
        };
        return fn(txCtx);
      };

      const queued = txChain.then(exec, exec);
      txChain = queued.catch(() => {});
      return queued;
    },
  };

  return { store, adapter };
}

async function startTestServer(options: {
  db: TeacherInvitationDbAdapter;
  callers: Record<string, InvitationVerifiedCaller>;
  nowMs?: () => number;
}) {
  const app = await createServerApp({
    skipVite: true,
    teacherInvitationDbOverride: options.db,
    teacherInvitationNowOverride: options.nowMs,
    verifyCallerOverride: async (req) => {
      const auth = String(req.headers.authorization || '');
      const match = auth.match(/^Bearer\s+(.+)$/i);
      if (!match) return null;
      return options.callers[match[1].trim()] || null;
    },
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const baseUrl = `http://127.0.0.1:${port}`;

  return {
    baseUrl,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function apiPost(
  baseUrl: string,
  route: string,
  body: Record<string, any>,
  token?: string
): Promise<{ status: number; json: any }> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${baseUrl}${route}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json };
}

// ---------------------------------------------------------------------------
// 1. PURE POLICY HELPER TESTS
// ---------------------------------------------------------------------------

test('evaluateSubjectActiveTeacherConflict detects conflicts via active assignments or denormalized subject holder', () => {
  const subjectVacant: Partial<SubjectConfig> = {
    id: 'subj_ds',
    name: 'Data Structures',
    code: 'CS-201',
    status: 'Unassigned',
  };
  const activeAsg: SubjectTeacherAssignment = {
    id: 'sta_active_1',
    subjectId: 'subj_ds',
    subjectName: 'Data Structures',
    subjectCode: 'CS-201',
    creditHours: 3,
    assignedClass: 'BSCS 3A',
    teacherUid: 'uid_active_teacher',
    teacherEmail: 'active@awkum.edu.pk',
    teacherName: 'Dr. Active Teacher',
    assignedBy: MASTER_ADMIN_EMAIL,
    status: 'active',
    assignedAt: '2026-10-01T09:00:00.000Z',
  };

  // Vacant -> no conflict
  const none = evaluateSubjectActiveTeacherConflict(subjectVacant, []);
  assert.equal(none.hasConflict, false);

  // Active assignment -> conflict naming active teacher
  const withAsg = evaluateSubjectActiveTeacherConflict(subjectVacant, [activeAsg], {
    uid: 'uid_revoked_teacher',
    email: 'revoked@awkum.edu.pk',
  });
  assert.equal(withAsg.hasConflict, true);
  assert.equal(withAsg.isSameTeacherActive, false);
  assert.equal(withAsg.activeTeacherName, 'Dr. Active Teacher');
  assert.equal(withAsg.activeTeacherEmail, 'active@awkum.edu.pk');

  // Same teacher check -> isSameTeacherActive = true
  const sameTeacher = evaluateSubjectActiveTeacherConflict(subjectVacant, [activeAsg], {
    uid: 'uid_active_teacher',
    email: 'active@awkum.edu.pk',
  });
  assert.equal(sameTeacher.hasConflict, true);
  assert.equal(sameTeacher.isSameTeacherActive, true);

  // Denormalized subject holder fallback (no assignment doc)
  const denormHeld = evaluateSubjectActiveTeacherConflict(
    {
      id: 'subj_os',
      name: 'Operating Systems',
      status: 'Assigned',
      assignedTeacher: 'Prof. Legacy Holder',
      teacherEmail: 'legacy@awkum.edu.pk',
      teacherUid: 'uid_legacy',
    },
    []
  );
  assert.equal(denormHeld.hasConflict, true);
  assert.equal(denormHeld.activeTeacherName, 'Prof. Legacy Holder');
  assert.equal(denormHeld.activeTeacherEmail, 'legacy@awkum.edu.pk');
});

test('buildRevokedCandidatesForSubject deduplicates, merges legacy history, and excludes active instructors', () => {
  const subject: Partial<SubjectConfig> = {
    id: 'subj_se',
    name: 'Software Engineering',
    code: 'SE-202',
    assignedClass: 'BSSE 3A',
    status: 'Unassigned',
  };

  const assignments: SubjectTeacherAssignment[] = [
    {
      id: 'sta_t1',
      subjectId: 'subj_se',
      subjectName: 'Software Engineering',
      subjectCode: 'SE-202',
      creditHours: 3,
      assignedClass: 'BSSE 3A',
      teacherUid: 'uid_t1',
      teacherEmail: 'teacher1@awkum.edu.pk',
      teacherName: 'Dr. Teacher One',
      assignedBy: MASTER_ADMIN_EMAIL,
      status: 'revoked',
      assignedAt: '2026-09-01T08:00:00.000Z',
      revokedAt: '2026-10-01T08:00:00.000Z',
      revocationReason: 'Sabbatical',
    },
    {
      id: 'sta_t2',
      subjectId: 'subj_se',
      subjectName: 'Software Engineering',
      subjectCode: 'SE-202',
      creditHours: 3,
      assignedClass: 'BSSE 3A',
      teacherUid: 'uid_t2',
      teacherEmail: 'teacher2@awkum.edu.pk',
      teacherName: 'Dr. Teacher Two',
      assignedBy: MASTER_ADMIN_EMAIL,
      status: 'active',
      assignedAt: '2026-10-05T08:00:00.000Z',
    },
  ];

  const history = [
    // Duplicate of sta_t1
    {
      id: 'hist_1',
      subjectId: 'subj_se',
      teacherUid: 'uid_t1',
      teacherEmail: 'teacher1@awkum.edu.pk',
      teacherName: 'Dr. Teacher One',
      revokedAt: '2026-10-01T08:00:00.000Z',
      revokedBy: MASTER_ADMIN_EMAIL,
      reason: 'Sabbatical',
    },
    // Teacher 2 was previously revoked, now active -> must be excluded
    {
      id: 'hist_2',
      subjectId: 'subj_se',
      teacherUid: 'uid_t2',
      teacherEmail: 'teacher2@awkum.edu.pk',
      teacherName: 'Dr. Teacher Two',
      revokedAt: '2026-09-15T08:00:00.000Z',
      revokedBy: MASTER_ADMIN_EMAIL,
      reason: 'Old revocation',
    },
    // Legacy history-only teacher 3
    {
      id: 'hist_3',
      subjectId: 'subj_se',
      teacherUid: 'uid_t3',
      teacherEmail: 'teacher3@awkum.edu.pk',
      teacherName: 'Prof. Legacy Three',
      revokedAt: '2026-10-10T08:00:00.000Z',
      revokedBy: MASTER_ADMIN_EMAIL,
      reason: 'Term ended',
    },
  ];

  const candidates = buildRevokedCandidatesForSubject(subject, assignments, history);
  assert.equal(candidates.length, 2);
  // Most recently revoked first
  assert.equal(candidates[0].teacherUid, 'uid_t3');
  assert.equal(candidates[0].source, 'history');
  assert.equal(candidates[1].teacherUid, 'uid_t1');
  assert.equal(candidates[1].source, 'assignment');
  assert.equal(candidates[1].assignmentId, 'sta_t1');
});

test('buildRevokedAssignmentsForUser excludes subjects where the teacher is currently active', () => {
  const assignments: SubjectTeacherAssignment[] = [
    {
      id: 'sta_s1_rev',
      subjectId: 'subj_1',
      subjectName: 'Algorithms',
      subjectCode: 'CS-301',
      creditHours: 3,
      assignedClass: 'BSCS 5A',
      teacherUid: 'uid_t1',
      teacherEmail: 't1@awkum.edu.pk',
      teacherName: 'Dr. T1',
      assignedBy: MASTER_ADMIN_EMAIL,
      status: 'revoked',
      assignedAt: '2026-09-01T00:00:00.000Z',
      revokedAt: '2026-10-01T00:00:00.000Z',
    },
    {
      id: 'sta_s1_act',
      subjectId: 'subj_1',
      subjectName: 'Algorithms',
      subjectCode: 'CS-301',
      creditHours: 3,
      assignedClass: 'BSCS 5A',
      teacherUid: 'uid_t1',
      teacherEmail: 't1@awkum.edu.pk',
      teacherName: 'Dr. T1',
      assignedBy: MASTER_ADMIN_EMAIL,
      status: 'active',
      assignedAt: '2026-10-15T00:00:00.000Z',
    },
    {
      id: 'sta_s2_rev',
      subjectId: 'subj_2',
      subjectName: 'Databases',
      subjectCode: 'CS-302',
      creditHours: 3,
      assignedClass: 'BSCS 5A',
      teacherUid: 'uid_t1',
      teacherEmail: 't1@awkum.edu.pk',
      teacherName: 'Dr. T1',
      assignedBy: MASTER_ADMIN_EMAIL,
      status: 'revoked',
      assignedAt: '2026-09-01T00:00:00.000Z',
      revokedAt: '2026-10-05T00:00:00.000Z',
    },
  ];

  const revoked = buildRevokedAssignmentsForUser(
    { uid: 'uid_t1', email: 't1@awkum.edu.pk' },
    assignments
  );
  assert.equal(revoked.length, 1);
  assert.equal(revoked[0].subjectId, 'subj_2');
});

test('shouldApplyReactivationFocus selects reactivated assignment once per timestamp and respects acknowledgment', () => {
  const active: SubjectTeacherAssignment[] = [
    {
      id: 'sta_a',
      subjectId: 'subj_a',
      subjectName: 'Subject A',
      subjectCode: 'CS-101',
      creditHours: 3,
      assignedClass: 'BSCS 1A',
      teacherUid: 'uid_t1',
      teacherEmail: 't1@awkum.edu.pk',
      teacherName: 'Dr. T1',
      assignedBy: MASTER_ADMIN_EMAIL,
      status: 'active',
      assignedAt: '2026-09-01T00:00:00.000Z',
    },
    {
      id: 'sta_b',
      subjectId: 'subj_b',
      subjectName: 'Subject B',
      subjectCode: 'CS-102',
      creditHours: 3,
      assignedClass: 'BSCS 1A',
      teacherUid: 'uid_t1',
      teacherEmail: 't1@awkum.edu.pk',
      teacherName: 'Dr. T1',
      assignedBy: MASTER_ADMIN_EMAIL,
      status: 'active',
      assignedAt: '2026-09-01T00:00:00.000Z',
    },
  ];

  const focused = shouldApplyReactivationFocus({
    lastReactivatedAssignmentId: 'sta_b',
    lastReactivatedSubjectId: 'subj_b',
    lastReactivatedAt: '2026-11-22T10:00:00.000Z',
    acknowledgedAt: null,
    activeAssignments: active,
  });
  assert.equal(focused?.id, 'sta_b');

  // Once acknowledged at or after lastReactivatedAt, must NOT override user's manual switch
  const alreadyAck = shouldApplyReactivationFocus({
    lastReactivatedAssignmentId: 'sta_b',
    lastReactivatedSubjectId: 'subj_b',
    lastReactivatedAt: '2026-11-22T10:00:00.000Z',
    acknowledgedAt: '2026-11-22T10:00:00.000Z',
    activeAssignments: active,
  });
  assert.equal(alreadyAck, null);

  // A newer reactivation timestamp triggers focus again
  const newerEvent = shouldApplyReactivationFocus({
    lastReactivatedAssignmentId: 'sta_a',
    lastReactivatedSubjectId: 'subj_a',
    lastReactivatedAt: '2026-11-22T11:00:00.000Z',
    acknowledgedAt: '2026-11-22T10:00:00.000Z',
    activeAssignments: active,
  });
  assert.equal(newerEvent?.id, 'sta_a');
});

// ---------------------------------------------------------------------------
// 2. SERVER-SIDE TRANSACTIONAL ENDPOINT TESTS
// ---------------------------------------------------------------------------

test('POST /api/admin/reactivate-subject-assignment enforces active-teacher conflict guard (409) until manual revoke, then allows reactivating any revoked teacher', async () => {
  const { store, adapter } = createTransactionalMemoryDb({
    admins: {
      uid_admin: { uid: 'uid_admin', email: MASTER_ADMIN_EMAIL, status: 'active', role: 'master_admin' },
    },
    subjects: {
      subj_cs101: {
        id: 'subj_cs101',
        name: 'Programming Fundamentals',
        code: 'CS-101',
        creditHours: 3,
        assignedClass: 'BSSE 1A',
        classId: 'cls_bsse',
        className: 'BSSE',
        sectionId: 'sec_1a',
        sectionName: '1A',
        status: 'Assigned',
        assignedTeacher: 'Dr. Current Teacher',
        teacherUid: 'uid_teacher_curr',
        teacherEmail: 'current@awkum.edu.pk',
        assignmentId: 'sta_curr',
      },
    },
    users: {
      uid_teacher_a: {
        uid: 'uid_teacher_a',
        name: 'Dr. Teacher A',
        email: 'teachera@awkum.edu.pk',
        role: 'teacher',
        roles: ['teacher'],
        status: 'active',
        teacherStatus: 'active',
        subjectAccessStatus: 'revoked',
        assignedSubjects: [],
        assignedClasses: [],
      },
      uid_teacher_b: {
        uid: 'uid_teacher_b',
        name: 'Dr. Teacher B',
        email: 'teacherb@awkum.edu.pk',
        role: 'teacher',
        roles: ['teacher'],
        status: 'active',
        teacherStatus: 'revoked',
        subjectAccessStatus: 'revoked',
        teacherRevokedAt: '2026-10-10T00:00:00.000Z',
        teacherRevokedBy: MASTER_ADMIN_EMAIL,
        assignedSubjects: [],
        assignedClasses: [],
      },
      uid_teacher_curr: {
        uid: 'uid_teacher_curr',
        name: 'Dr. Current Teacher',
        email: 'current@awkum.edu.pk',
        role: 'teacher',
        roles: ['teacher'],
        status: 'active',
        teacherStatus: 'active',
        subjectAccessStatus: 'active',
        assignedSubjects: ['subj_cs101'],
        assignedClasses: ['BSSE 1A'],
      },
    },
    teacherAssignments: {
      teacher_teacherb_awkum_edu_pk: {
        uid: 'uid_teacher_b',
        email: 'teacherb@awkum.edu.pk',
        status: 'revoked',
        subjectAccessStatus: 'revoked',
        assignedSubjects: [],
      },
    },
    subjectTeacherAssignments: {
      sta_revoked_a: {
        id: 'sta_revoked_a',
        subjectId: 'subj_cs101',
        subjectName: 'Programming Fundamentals',
        subjectCode: 'CS-101',
        creditHours: 3,
        assignedClass: 'BSSE 1A',
        classId: 'cls_bsse',
        className: 'BSSE',
        sectionId: 'sec_1a',
        sectionName: '1A',
        teacherUid: 'uid_teacher_a',
        teacherEmail: 'teachera@awkum.edu.pk',
        teacherName: 'Dr. Teacher A',
        assignedBy: MASTER_ADMIN_EMAIL,
        status: 'revoked',
        assignedAt: '2026-08-01T00:00:00.000Z',
        revokedAt: '2026-09-01T00:00:00.000Z',
        revokedBy: MASTER_ADMIN_EMAIL,
        revocationReason: 'Leave',
      },
      sta_revoked_b: {
        id: 'sta_revoked_b',
        subjectId: 'subj_cs101',
        subjectName: 'Programming Fundamentals',
        subjectCode: 'CS-101',
        creditHours: 3,
        assignedClass: 'BSSE 1A',
        classId: 'cls_bsse',
        className: 'BSSE',
        sectionId: 'sec_1a',
        sectionName: '1A',
        teacherUid: 'uid_teacher_b',
        teacherEmail: 'teacherb@awkum.edu.pk',
        teacherName: 'Dr. Teacher B',
        assignedBy: MASTER_ADMIN_EMAIL,
        status: 'revoked',
        assignedAt: '2026-09-02T00:00:00.000Z',
        revokedAt: '2026-10-10T00:00:00.000Z',
        revokedBy: MASTER_ADMIN_EMAIL,
        revocationReason: 'Reassigned',
      },
      sta_curr: {
        id: 'sta_curr',
        subjectId: 'subj_cs101',
        subjectName: 'Programming Fundamentals',
        subjectCode: 'CS-101',
        creditHours: 3,
        assignedClass: 'BSSE 1A',
        classId: 'cls_bsse',
        className: 'BSSE',
        sectionId: 'sec_1a',
        sectionName: '1A',
        teacherUid: 'uid_teacher_curr',
        teacherEmail: 'current@awkum.edu.pk',
        teacherName: 'Dr. Current Teacher',
        assignedBy: MASTER_ADMIN_EMAIL,
        status: 'active',
        assignedAt: '2026-10-12T00:00:00.000Z',
      },
    },
    subjectRevocationHistory: {
      hist_a: {
        subjectId: 'subj_cs101',
        teacherUid: 'uid_teacher_a',
        teacherEmail: 'teachera@awkum.edu.pk',
        teacherName: 'Dr. Teacher A',
        revokedAt: '2026-09-01T00:00:00.000Z',
        revokedBy: MASTER_ADMIN_EMAIL,
        reason: 'Leave',
      },
      hist_b: {
        subjectId: 'subj_cs101',
        teacherUid: 'uid_teacher_b',
        teacherEmail: 'teacherb@awkum.edu.pk',
        teacherName: 'Dr. Teacher B',
        revokedAt: '2026-10-10T00:00:00.000Z',
        revokedBy: MASTER_ADMIN_EMAIL,
        reason: 'Reassigned',
      },
    },
  });

  const server = await startTestServer({
    db: adapter,
    callers: {
      admin_tok: {
        uid: 'uid_admin',
        email: MASTER_ADMIN_EMAIL,
        emailVerified: true,
        idToken: 'admin_tok',
      },
      teacher_tok: {
        uid: 'uid_teacher_a',
        email: 'teachera@awkum.edu.pk',
        emailVerified: true,
        idToken: 'teacher_tok',
      },
    },
  });

  try {
    // A. Non-admin caller must be strictly rejected with 403
    const nonAdminRes = await apiPost(
      server.baseUrl,
      '/api/admin/reactivate-subject-assignment',
      { assignmentId: 'sta_revoked_a' },
      'teacher_tok'
    );
    assert.equal(nonAdminRes.status, 403);

    // B. Active teacher occupies subj_cs101 -> MUST return 409 ACTIVE_TEACHER_EXISTS naming Dr. Current Teacher
    const conflictRes = await apiPost(
      server.baseUrl,
      '/api/admin/reactivate-subject-assignment',
      { assignmentId: 'sta_revoked_b' },
      'admin_tok'
    );
    assert.equal(conflictRes.status, 409);
    assert.equal(conflictRes.json.code, 'ACTIVE_TEACHER_EXISTS');
    assert.equal(conflictRes.json.activeTeacher?.name, 'Dr. Current Teacher');
    assert.equal(conflictRes.json.activeTeacher?.email, 'current@awkum.edu.pk');
    // Confirm DB was NOT modified
    assert.equal(store.get('subjectTeacherAssignments')?.get('sta_revoked_b')?.status, 'revoked');
    assert.equal(store.get('subjectTeacherAssignments')?.get('sta_curr')?.status, 'active');

    // C. Master Admin manually revokes Dr. Current Teacher
    const revokeRes = await apiPost(
      server.baseUrl,
      '/api/admin/revoke-subject-assignment',
      { assignmentId: 'sta_curr', reason: 'Manual handoff' },
      'admin_tok'
    );
    assert.equal(revokeRes.status, 200);
    assert.equal(store.get('subjects')?.get('subj_cs101')?.status, 'Unassigned');

    // D. Now subject is vacant -> Master Admin reactivates Teacher B (previously globally revoked)
    const reactivateRes = await apiPost(
      server.baseUrl,
      '/api/admin/reactivate-subject-assignment',
      { assignmentId: 'sta_revoked_b', reason: 'Returning instructor for Fall' },
      'admin_tok'
    );
    assert.equal(reactivateRes.status, 200);
    assert.equal(reactivateRes.json.success, true);
    assert.equal(reactivateRes.json.teacherStatus, 'active');
    assert.equal(reactivateRes.json.subjectAccessStatus, 'active');
    assert.equal(reactivateRes.json.activeCount, 1);

    // Verify subjectTeacherAssignments restored
    const staB = store.get('subjectTeacherAssignments')?.get('sta_revoked_b');
    assert.equal(staB?.status, 'active');
    assert.equal(staB?.revokedAt, null);
    assert.equal(staB?.reactivatedBy, MASTER_ADMIN_EMAIL);
    assert.equal(staB?.reactivationReason, 'Returning instructor for Fall');
    assert.ok(staB?.reactivatedAt);

    // Verify subjects/{subjectId} re-linked
    const subj = store.get('subjects')?.get('subj_cs101');
    assert.equal(subj?.status, 'Assigned');
    assert.equal(subj?.teacherUid, 'uid_teacher_b');
    assert.equal(subj?.teacherEmail, 'teacherb@awkum.edu.pk');
    assert.equal(subj?.assignmentId, 'sta_revoked_b');

    // Verify users/{uid} restored + focus marker stamped + revocation lockout cleared
    const userB = store.get('users')?.get('uid_teacher_b');
    assert.equal(userB?.teacherStatus, 'active');
    assert.equal(userB?.subjectAccessStatus, 'active');
    assert.equal(userB?.teacherRevokedAt, null);
    assert.ok(Array.isArray(userB?.assignedSubjects));
    assert.ok(userB?.assignedSubjects.includes('subj_cs101'));
    assert.ok(userB?.assignedSubjects.includes('Programming Fundamentals'));
    assert.equal(userB?.lastReactivatedAssignmentId, 'sta_revoked_b');
    assert.equal(userB?.lastReactivatedSubjectId, 'subj_cs101');
    assert.ok(userB?.lastReactivatedAt);

    // Verify teacherAssignments doc unlocked for live session transition
    const taB = store.get('teacherAssignments')?.get('teacher_teacherb_awkum_edu_pk');
    assert.equal(taB?.status, 'active');
    assert.equal(taB?.subjectAccessStatus, 'active');

    // Verify teacherProfiles mirrored
    const tpB = store.get('teacherProfiles')?.get('uid_teacher_b');
    assert.equal(tpB?.teacherStatus, 'active');
    assert.equal(tpB?.subjectAccessStatus, 'active');

    // Verify subjectRevocationHistory remains immutable (not deleted or modified)
    assert.ok(store.get('subjectRevocationHistory')?.get('hist_a'));
    assert.ok(store.get('subjectRevocationHistory')?.get('hist_b'));

    // Verify auditLogs & roleAuditLogs appended
    const auditLogs = Array.from(store.get('auditLogs')?.values() || []);
    const roleAuditLogs = Array.from(store.get('roleAuditLogs')?.values() || []);
    assert.ok(auditLogs.some((l) => l.action === 'TEACHER_SUBJECT_ASSIGNMENT_REACTIVATED'));
    assert.ok(roleAuditLogs.some((l) => l.action === 'TEACHER_SUBJECT_ASSIGNMENT_REACTIVATED'));
  } finally {
    await server.close();
  }
});

test('Multi-subject revoked teacher: reactivating ONE subject restores ONLY that subject and unlocks Teacher Portal while other revoked subjects remain revoked', async () => {
  const { store, adapter } = createTransactionalMemoryDb({
    admins: {
      uid_admin: { uid: 'uid_admin', email: MASTER_ADMIN_EMAIL, status: 'active', role: 'master_admin' },
    },
    subjects: {
      subj_1: {
        id: 'subj_1',
        name: 'Calculus I',
        code: 'MT-101',
        creditHours: 3,
        assignedClass: 'BSCS 1A',
        status: 'Unassigned',
      },
      subj_2: {
        id: 'subj_2',
        name: 'Linear Algebra',
        code: 'MT-201',
        creditHours: 3,
        assignedClass: 'BSCS 3A',
        status: 'Unassigned',
      },
    },
    users: {
      uid_multi: {
        uid: 'uid_multi',
        name: 'Dr. Multi Revoked',
        email: 'multi@awkum.edu.pk',
        role: 'teacher',
        roles: ['teacher'],
        status: 'active',
        teacherStatus: 'revoked',
        subjectAccessStatus: 'revoked',
        assignedSubjects: [],
        assignedClasses: [],
      },
    },
    subjectTeacherAssignments: {
      sta_s1: {
        id: 'sta_s1',
        subjectId: 'subj_1',
        subjectName: 'Calculus I',
        subjectCode: 'MT-101',
        creditHours: 3,
        assignedClass: 'BSCS 1A',
        teacherUid: 'uid_multi',
        teacherEmail: 'multi@awkum.edu.pk',
        teacherName: 'Dr. Multi Revoked',
        assignedBy: MASTER_ADMIN_EMAIL,
        status: 'revoked',
        assignedAt: '2026-08-01T00:00:00.000Z',
        revokedAt: '2026-10-01T00:00:00.000Z',
      },
      sta_s2: {
        id: 'sta_s2',
        subjectId: 'subj_2',
        subjectName: 'Linear Algebra',
        subjectCode: 'MT-201',
        creditHours: 3,
        assignedClass: 'BSCS 3A',
        teacherUid: 'uid_multi',
        teacherEmail: 'multi@awkum.edu.pk',
        teacherName: 'Dr. Multi Revoked',
        assignedBy: MASTER_ADMIN_EMAIL,
        status: 'revoked',
        assignedAt: '2026-08-01T00:00:00.000Z',
        revokedAt: '2026-10-01T00:00:00.000Z',
      },
    },
  });

  const server = await startTestServer({
    db: adapter,
    callers: {
      admin_tok: {
        uid: 'uid_admin',
        email: MASTER_ADMIN_EMAIL,
        emailVerified: true,
        idToken: 'admin_tok',
      },
    },
  });

  try {
    const res = await apiPost(
      server.baseUrl,
      '/api/admin/reactivate-subject-assignment',
      { assignmentId: 'sta_s1' },
      'admin_tok'
    );
    assert.equal(res.status, 200);
    assert.equal(res.json.activeCount, 1);

    // Subject 1 restored; Subject 2 MUST stay revoked and unassigned
    assert.equal(store.get('subjectTeacherAssignments')?.get('sta_s1')?.status, 'active');
    assert.equal(store.get('subjectTeacherAssignments')?.get('sta_s2')?.status, 'revoked');
    assert.equal(store.get('subjects')?.get('subj_1')?.status, 'Assigned');
    assert.equal(store.get('subjects')?.get('subj_2')?.status, 'Unassigned');

    // User profile restored with ONLY subj_1 in assignedSubjects
    const user = store.get('users')?.get('uid_multi');
    assert.equal(user?.teacherStatus, 'active');
    assert.equal(user?.subjectAccessStatus, 'active');
    assert.ok(Array.isArray(user?.assignedSubjects));
    assert.ok(user?.assignedSubjects.includes('subj_1'));
    assert.ok(!user?.assignedSubjects.includes('subj_2'));
    assert.ok(!user?.assignedSubjects.includes('Linear Algebra'));
    assert.deepEqual(user?.assignedClasses, ['BSCS 1A']);
  } finally {
    await server.close();
  }
});

test('Legacy history-only revoked teacher can be reactivated safely and suspended accounts are rejected (409)', async () => {
  const { store, adapter } = createTransactionalMemoryDb({
    admins: {
      uid_admin: { uid: 'uid_admin', email: MASTER_ADMIN_EMAIL, status: 'active', role: 'master_admin' },
    },
    subjects: {
      subj_legacy: {
        id: 'subj_legacy',
        name: 'Discrete Structures',
        code: 'CS-105',
        creditHours: 3,
        assignedClass: 'BSCS 2A',
        status: 'Unassigned',
      },
      subj_susp: {
        id: 'subj_susp',
        name: 'Computer Networks',
        code: 'CS-305',
        creditHours: 3,
        assignedClass: 'BSCS 5A',
        status: 'Unassigned',
      },
    },
    users: {
      uid_legacy: {
        uid: 'uid_legacy',
        name: 'Prof. Legacy',
        email: 'legacy@awkum.edu.pk',
        role: 'teacher',
        roles: ['teacher'],
        status: 'active',
        teacherStatus: 'active',
        subjectAccessStatus: 'revoked',
      },
      uid_susp: {
        uid: 'uid_susp',
        name: 'Suspended Account',
        email: 'suspended@awkum.edu.pk',
        role: 'teacher',
        roles: ['teacher'],
        status: 'suspended',
        teacherStatus: 'revoked',
      },
    },
    subjectTeacherAssignments: {
      sta_susp: {
        id: 'sta_susp',
        subjectId: 'subj_susp',
        subjectName: 'Computer Networks',
        subjectCode: 'CS-305',
        creditHours: 3,
        assignedClass: 'BSCS 5A',
        teacherUid: 'uid_susp',
        teacherEmail: 'suspended@awkum.edu.pk',
        teacherName: 'Suspended Account',
        assignedBy: MASTER_ADMIN_EMAIL,
        status: 'revoked',
        assignedAt: '2026-08-01T00:00:00.000Z',
        revokedAt: '2026-09-01T00:00:00.000Z',
      },
    },
    subjectRevocationHistory: {
      hist_legacy: {
        subjectId: 'subj_legacy',
        teacherUid: 'uid_legacy',
        teacherEmail: 'legacy@awkum.edu.pk',
        teacherName: 'Prof. Legacy',
        revokedAt: '2026-09-10T00:00:00.000Z',
        revokedBy: MASTER_ADMIN_EMAIL,
        reason: 'Legacy rotation',
      },
    },
  });

  const server = await startTestServer({
    db: adapter,
    callers: {
      admin_tok: {
        uid: 'uid_admin',
        email: MASTER_ADMIN_EMAIL,
        emailVerified: true,
        idToken: 'admin_tok',
      },
    },
  });

  try {
    // 1. Legacy history-only reactivation creates active subjectTeacherAssignments record
    const legacyRes = await apiPost(
      server.baseUrl,
      '/api/admin/reactivate-subject-assignment',
      {
        subjectId: 'subj_legacy',
        teacherUid: 'uid_legacy',
        teacherEmail: 'legacy@awkum.edu.pk',
      },
      'admin_tok'
    );
    assert.equal(legacyRes.status, 200);
    assert.equal(legacyRes.json.success, true);
    const createdId = legacyRes.json.reactivatedAssignment?.id;
    assert.ok(createdId);
    assert.equal(store.get('subjectTeacherAssignments')?.get(createdId)?.status, 'active');
    assert.equal(store.get('subjects')?.get('subj_legacy')?.teacherUid, 'uid_legacy');

    // 2. Suspended account must be rejected with 409
    const suspRes = await apiPost(
      server.baseUrl,
      '/api/admin/reactivate-subject-assignment',
      { assignmentId: 'sta_susp' },
      'admin_tok'
    );
    assert.equal(suspRes.status, 409);
    assert.equal(suspRes.json.code, 'TEACHER_ACCOUNT_UNAVAILABLE');

    // 3. Unknown teacher with no assignment or history returns 404
    const unknownRes = await apiPost(
      server.baseUrl,
      '/api/admin/reactivate-subject-assignment',
      {
        subjectId: 'subj_susp',
        teacherUid: 'uid_nobody',
        teacherEmail: 'nobody@awkum.edu.pk',
      },
      'admin_tok'
    );
    assert.equal(unknownRes.status, 404);
  } finally {
    await server.close();
  }
});

test('firestore.rules protects lastReactivated* fields on users/{userId} from non-admin self-modification', () => {
  const rulesPath = path.resolve(process.cwd(), 'firestore.rules');
  const rulesText = fs.readFileSync(rulesPath, 'utf8');
  assert.ok(rulesText.includes("'lastReactivatedAssignmentId'"));
  assert.ok(rulesText.includes("'lastReactivatedSubjectId'"));
  assert.ok(rulesText.includes("'lastReactivatedSubjectName'"));
  assert.ok(rulesText.includes("'lastReactivatedAt'"));
});
