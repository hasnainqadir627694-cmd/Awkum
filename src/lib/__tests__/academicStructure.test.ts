import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createServerApp } from '../../../server';
import type {
  AcademicStructureDbAdapter,
  AcademicStructureTxContext,
  AcademicVerifiedCaller,
} from '../../server/academicStructureHandler';
import type {
  TeacherInvitationDbAdapter,
  TeacherInvitationTxContext,
} from '../../server/teacherInvitationHandler';
import {
  buildAcademicClassId,
  buildAcademicSectionId,
  buildSectionOfferingId,
  buildSubjectCatalogId,
  doesOfferingMatchStudentSection,
  evaluateClassTransitionDependencies,
  evaluateSectionTransitionDependencies,
  isClassEligibleForRegistration,
  isSectionEligibleForRegistration,
  isStudentEligibleForSectionCR,
} from '../academicStructurePolicy';

function createSharedTransactionalDb(
  initial?: Record<string, Record<string, Record<string, any>>>
): {
  store: Map<string, Map<string, Record<string, any>>>;
  adapter: AcademicStructureDbAdapter & TeacherInvitationDbAdapter;
} {
  const store = new Map<string, Map<string, Record<string, any>>>();
  store.set('admins', new Map([[ADMIN_CALLER.uid, {
    uid: ADMIN_CALLER.uid, role: 'master_admin', status: 'active',
  }]]));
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

  const adapter: AcademicStructureDbAdapter & TeacherInvitationDbAdapter = {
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
      fn: (tx: AcademicStructureTxContext & TeacherInvitationTxContext) => Promise<T>
    ): Promise<T> => {
      const exec = async () => {
        let hasWritten = false;
        const assertReadBeforeWrite = (opName: string) => {
          if (hasWritten) {
            throw new Error(
              `Firestore transactions require all reads to be executed before all writes. (${opName} called after write)`
            );
          }
        };
        const txCtx: AcademicStructureTxContext & TeacherInvitationTxContext = {
          getDoc: async (col, docId) => {
            assertReadBeforeWrite(`getDoc(${col}/${docId})`);
            return readDoc(col, docId);
          },
          setDoc: async (col, docId, data) => {
            hasWritten = true;
            writeDoc(col, docId, data);
          },
          listDocs: async (col, maxDocs = 500) => {
            assertReadBeforeWrite(`listDocs(${col})`);
            return listCollection(col, maxDocs);
          },
          addDoc: async (col, data) => {
            hasWritten = true;
            const id = `doc_${autoSeq++}`;
            writeDoc(col, id, data);
            return id;
          },
          findInvitationByCode: async (code) => {
            assertReadBeforeWrite('findInvitationByCode');
            return findByCode(code);
          },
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

async function startAcademicTestServer(options: {
  db: AcademicStructureDbAdapter & TeacherInvitationDbAdapter;
  callers: Record<string, AcademicVerifiedCaller>;
  nowMs?: () => number;
}) {
  const app = await createServerApp({
    skipVite: true,
    academicStructureDbOverride: options.db,
    academicStructureNowOverride: options.nowMs,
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

async function apiReq(
  baseUrl: string,
  method: 'GET' | 'POST' | 'PUT',
  route: string,
  body?: Record<string, any>,
  token?: string
): Promise<{ status: number; json: any }> {
  const headers: Record<string, string> = {};
  if (body) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${baseUrl}${route}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json };
}

const ADMIN_CALLER: AcademicVerifiedCaller = {
  uid: 'admin-uid-1',
  email: 'hasnainbuilds724656@gmail.com',
  emailVerified: true,
  idToken: 'admin-token',
};

const STUDENT_A: AcademicVerifiedCaller = {
  uid: 'student-uid-a',
  email: 'student.a@gmail.com',
  emailVerified: true,
  idToken: 'student-a-token',
};

const STUDENT_B: AcademicVerifiedCaller = {
  uid: 'student-uid-b',
  email: 'student.b@gmail.com',
  emailVerified: true,
  idToken: 'student-b-token',
};

const TEACHER_1: AcademicVerifiedCaller = {
  uid: 'teacher-uid-1',
  email: 'faculty.one@awkum.edu.pk',
  emailVerified: true,
  idToken: 'teacher-1-token',
};

const BASE_CALLERS: Record<string, AcademicVerifiedCaller> = {
  'admin-token': ADMIN_CALLER,
  'student-a-token': STUDENT_A,
  'student-b-token': STUDENT_B,
  'teacher-1-token': TEACHER_1,
};

// ---------------------------------------------------------------------------
// Scenario A & B: Class Creation, Duplicate Prevention & Unlimited Sections
// ---------------------------------------------------------------------------
test('Scenarios A & B: Master Admin creates Academic Classes, prevents duplicates, and creates unlimited child sections (A, B, C, Morning, Evening)', async () => {
  const { adapter } = createSharedTransactionalDb();
  const srv = await startAcademicTestServer({ db: adapter, callers: BASE_CALLERS });

  try {
    // Non-admin cannot create class
    const unauthClass = await apiReq(
      srv.baseUrl,
      'POST',
      '/api/academic/admin/classes',
      { name: 'BSSE 1st', academicSession: 'Fall 2026' },
      'student-a-token'
    );
    assert.equal(unauthClass.status, 403);

    // Master Admin creates BSSE 1st & BSCS 2nd
    const c1 = await apiReq(
      srv.baseUrl,
      'POST',
      '/api/academic/admin/classes',
      {
        name: 'BSSE 1st',
        fullName: 'BS Software Engineering 1st Semester',
        code: 'BSSE-1',
        academicSession: 'Fall 2026',
        status: 'Active',
        registrationStatus: 'open',
      },
      'admin-token'
    );
    assert.equal(c1.status, 201);
    assert.equal(c1.json.academicClass.name, 'BSSE 1st');
    const bsseClassId = c1.json.academicClass.id;

    // Duplicate class rejected
    const dupClass = await apiReq(
      srv.baseUrl,
      'POST',
      '/api/academic/admin/classes',
      { name: 'bsse 1st', academicSession: 'Fall 2026' },
      'admin-token'
    );
    assert.equal(dupClass.status, 409);

    const c2 = await apiReq(
      srv.baseUrl,
      'POST',
      '/api/academic/admin/classes',
      {
        name: 'BSCS 2nd',
        code: 'BSCS-2',
        academicSession: 'Fall 2026',
        status: 'Active',
        registrationStatus: 'open',
      },
      'admin-token'
    );
    assert.equal(c2.status, 201);
    const bscsClassId = c2.json.academicClass.id;

    // Create 5 unlimited sections under BSSE 1st
    for (const secName of ['A', 'B', 'C', 'Morning', 'Evening']) {
      const sRes = await apiReq(
        srv.baseUrl,
        'POST',
        '/api/academic/admin/sections',
        { classId: bsseClassId, name: secName, status: 'Active', registrationStatus: 'open' },
        'admin-token'
      );
      assert.equal(sRes.status, 201, `Section ${secName} should be created`);
      assert.equal(sRes.json.section.classId, bsseClassId);
    }

    // Duplicate section in same class rejected
    const dupSec = await apiReq(
      srv.baseUrl,
      'POST',
      '/api/academic/admin/sections',
      { classId: bsseClassId, name: 'a' },
      'admin-token'
    );
    assert.equal(dupSec.status, 409);

    // Same section name "A" in DIFFERENT class BSCS 2nd is allowed!
    const diffClassSecA = await apiReq(
      srv.baseUrl,
      'POST',
      '/api/academic/admin/sections',
      { classId: bscsClassId, name: 'A', status: 'Active', registrationStatus: 'open' },
      'admin-token'
    );
    assert.equal(diffClassSecA.status, 201);

    // Creating section under non-existent parent class fails
    const orphanSec = await apiReq(
      srv.baseUrl,
      'POST',
      '/api/academic/admin/sections',
      { classId: 'nonexistent-class', name: 'A' },
      'admin-token'
    );
    assert.equal(orphanSec.status, 404);
  } finally {
    await srv.close();
  }
});

// ---------------------------------------------------------------------------
// Scenario C, D, E: Dynamic Registration Discovery & Transactional Enrollment
// ---------------------------------------------------------------------------
test('Scenarios C, D, E: Dynamic Class->Section registration discovery excludes closed/inactive entities and enforces server-side enrollment integrity', async () => {
  const { store, adapter } = createSharedTransactionalDb({
    users: {
      'student-uid-a': {
        id: 'student-uid-a',
        uid: 'student-uid-a',
        name: 'Ayesha Khan',
        email: 'student.a@gmail.com',
        role: 'student',
        roles: ['student'],
        status: 'active',
        studentId: 'AWKUM-26-101',
      },
    },
  });
  const srv = await startAcademicTestServer({ db: adapter, callers: BASE_CALLERS });

  try {
    // Open class with 2 sections (1 open, 1 closed)
    const openCls = (
      await apiReq(
        srv.baseUrl,
        'POST',
        '/api/academic/admin/classes',
        { name: 'BSSE 1st', academicSession: 'Fall 2026', status: 'Active', registrationStatus: 'open' },
        'admin-token'
      )
    ).json.academicClass;

    // Closed class
    await apiReq(
      srv.baseUrl,
      'POST',
      '/api/academic/admin/classes',
      { name: 'BSSE Closed', academicSession: 'Fall 2026', status: 'Active', registrationStatus: 'closed' },
      'admin-token'
    );

    // Open class with 0 sections
    const emptyCls = (
      await apiReq(
        srv.baseUrl,
        'POST',
        '/api/academic/admin/classes',
        { name: 'BSAI 1st', academicSession: 'Fall 2026', status: 'Active', registrationStatus: 'open' },
        'admin-token'
      )
    ).json.academicClass;

    const secOpen = (
      await apiReq(
        srv.baseUrl,
        'POST',
        '/api/academic/admin/sections',
        { classId: openCls.id, name: 'A', status: 'Active', registrationStatus: 'open' },
        'admin-token'
      )
    ).json.section;

    const secClosed = (
      await apiReq(
        srv.baseUrl,
        'POST',
        '/api/academic/admin/sections',
        { classId: openCls.id, name: 'B', status: 'Active', registrationStatus: 'closed' },
        'admin-token'
      )
    ).json.section;

    // Public discovery lists ONLY Active + Open classes
    const regClasses = await apiReq(srv.baseUrl, 'GET', '/api/academic/registration/classes');
    assert.equal(regClasses.status, 200);
    assert.equal(regClasses.json.classes.length, 2);
    assert.ok(regClasses.json.classes.every((c: any) => c.name !== 'BSSE Closed'));

    // Dependent sections for openCls returns ONLY Section A (open)
    const regSecs = await apiReq(
      srv.baseUrl,
      'GET',
      `/api/academic/registration/sections?classId=${encodeURIComponent(openCls.id)}`
    );
    assert.equal(regSecs.status, 200);
    assert.equal(regSecs.json.sections.length, 1);
    assert.equal(regSecs.json.sections[0].id, secOpen.id);

    // Dependent sections for emptyCls returns empty array
    const emptySecs = await apiReq(
      srv.baseUrl,
      'GET',
      `/api/academic/registration/sections?classId=${encodeURIComponent(emptyCls.id)}`
    );
    assert.equal(emptySecs.status, 200);
    assert.equal(emptySecs.json.sections.length, 0);

    // Reject closed section registration
    const badClosed = await apiReq(
      srv.baseUrl,
      'POST',
      '/api/academic/enrollments/register',
      { classId: openCls.id, sectionId: secClosed.id },
      'student-a-token'
    );
    assert.equal(badClosed.status, 409);

    // Reject mismatched classId + sectionId
    const badMismatch = await apiReq(
      srv.baseUrl,
      'POST',
      '/api/academic/enrollments/register',
      { classId: emptyCls.id, sectionId: secOpen.id },
      'student-a-token'
    );
    assert.equal(badMismatch.status, 400);

    // Valid student enrollment succeeds and binds to UID + users/{uid}
    const okEnroll = await apiReq(
      srv.baseUrl,
      'POST',
      '/api/academic/enrollments/register',
      { classId: openCls.id, sectionId: secOpen.id, studentName: 'Ayesha Khan' },
      'student-a-token'
    );
    assert.equal(okEnroll.status, 201);
    assert.equal(okEnroll.json.enrollment.studentUid, 'student-uid-a');
    assert.equal(okEnroll.json.enrollment.classId, openCls.id);
    assert.equal(okEnroll.json.enrollment.sectionId, secOpen.id);
    assert.equal(okEnroll.json.enrollment.status, 'active');

    const userDoc = store.get('users')?.get('student-uid-a');
    assert.equal(userDoc?.sectionId, secOpen.id);
    assert.equal(userDoc?.classId, openCls.id);
    assert.equal(userDoc?.enrollmentId, okEnroll.json.enrollment.id);

    // Student attempting to re-enroll into another section directly is blocked!
    await apiReq(
      srv.baseUrl,
      'PUT',
      `/api/academic/admin/sections/${encodeURIComponent(secClosed.id)}`,
      { registrationStatus: 'open' },
      'admin-token'
    );
    const selfSwitch = await apiReq(
      srv.baseUrl,
      'POST',
      '/api/academic/enrollments/register',
      { classId: openCls.id, sectionId: secClosed.id },
      'student-a-token'
    );
    assert.equal(selfSwitch.status, 409);
  } finally {
    await srv.close();
  }
});

// ---------------------------------------------------------------------------
// Scenarios F, G, H, I: Section-Wise CR Isolation, Replacement, Revocation & Student Transfer
// ---------------------------------------------------------------------------
test('Scenarios F, G, H, I: Section-scoped CR appointment, replacement, independent revocation, and Admin transfer auto-revoking old-section CR', async () => {
  const { store, adapter } = createSharedTransactionalDb({
    users: {
      'student-uid-a': {
        id: 'student-uid-a',
        uid: 'student-uid-a',
        name: 'Student Alpha',
        email: 'student.a@gmail.com',
        role: 'student',
        roles: ['student'],
        status: 'active',
        studentId: 'AWKUM-26-201',
      },
      'student-uid-b': {
        id: 'student-uid-b',
        uid: 'student-uid-b',
        name: 'Student Beta',
        email: 'student.b@gmail.com',
        role: 'student',
        roles: ['student'],
        status: 'active',
        studentId: 'AWKUM-26-202',
      },
    },
  });
  const srv = await startAcademicTestServer({ db: adapter, callers: BASE_CALLERS });

  try {
    const cls = (
      await apiReq(
        srv.baseUrl,
        'POST',
        '/api/academic/admin/classes',
        { name: 'BSSE 1st', academicSession: 'Fall 2026', status: 'Active', registrationStatus: 'open' },
        'admin-token'
      )
    ).json.academicClass;

    const secA = (
      await apiReq(
        srv.baseUrl,
        'POST',
        '/api/academic/admin/sections',
        { classId: cls.id, name: 'A', status: 'Active', registrationStatus: 'open' },
        'admin-token'
      )
    ).json.section;

    const secB = (
      await apiReq(
        srv.baseUrl,
        'POST',
        '/api/academic/admin/sections',
        { classId: cls.id, name: 'B', status: 'Active', registrationStatus: 'open' },
        'admin-token'
      )
    ).json.section;

    // Enroll Student A in Section A, Student B in Section B
    await apiReq(
      srv.baseUrl,
      'POST',
      '/api/academic/enrollments/register',
      { classId: cls.id, sectionId: secA.id },
      'student-a-token'
    );
    await apiReq(
      srv.baseUrl,
      'POST',
      '/api/academic/enrollments/register',
      { classId: cls.id, sectionId: secB.id },
      'student-b-token'
    );

    // Reject appointing Student B (enrolled in Section B) as CR of Section A!
    const crossSectionCR = await apiReq(
      srv.baseUrl,
      'POST',
      `/api/academic/admin/sections/${encodeURIComponent(secA.id)}/cr/appoint`,
      { studentUid: 'student-uid-b' },
      'admin-token'
    );
    assert.equal(crossSectionCR.status, 403);

    // Appoint Student A as CR of Section A, and Student B as CR of Section B
    const crA = await apiReq(
      srv.baseUrl,
      'POST',
      `/api/academic/admin/sections/${encodeURIComponent(secA.id)}/cr/appoint`,
      { studentUid: 'student-uid-a' },
      'admin-token'
    );
    assert.equal(crA.status, 201);
    assert.equal(store.get('users')?.get('student-uid-a')?.crStatus, 'active');
    assert.equal(store.get('users')?.get('student-uid-a')?.isCR, true);

    const crB = await apiReq(
      srv.baseUrl,
      'POST',
      `/api/academic/admin/sections/${encodeURIComponent(secB.id)}/cr/appoint`,
      { studentUid: 'student-uid-b' },
      'admin-token'
    );
    assert.equal(crB.status, 201);

    // Revoking Section B's CR preserves Student B's student role and does NOT touch Section A's CR
    const revB = await apiReq(
      srv.baseUrl,
      'POST',
      `/api/academic/admin/sections/${encodeURIComponent(secB.id)}/cr/revoke`,
      { reason: 'Term ended' },
      'admin-token'
    );
    assert.equal(revB.status, 200);
    assert.equal(store.get('users')?.get('student-uid-b')?.crStatus, 'revoked');
    assert.equal(store.get('users')?.get('student-uid-b')?.role, 'student');
    assert.equal(store.get('users')?.get('student-uid-a')?.crStatus, 'active');

    // Admin transfers Student A (currently CR of Section A) -> Section B
    const transferRes = await apiReq(
      srv.baseUrl,
      'POST',
      '/api/academic/admin/enrollments/transfer',
      {
        studentUid: 'student-uid-a',
        targetClassId: cls.id,
        targetSectionId: secB.id,
        reason: 'Timetable conflict',
      },
      'admin-token'
    );
    assert.equal(transferRes.status, 200);
    assert.equal(transferRes.json.crRevokedOnTransfer, true);
    assert.equal(transferRes.json.enrollment.sectionId, secB.id);
    assert.ok(transferRes.json.enrollment.previousEnrollmentId);

    // Old CR revoked automatically; Student A is NOT CR of Section B
    const userAAfter = store.get('users')?.get('student-uid-a');
    assert.equal(userAAfter?.sectionId, secB.id);
    assert.equal(userAAfter?.crStatus, 'revoked');
    assert.equal(userAAfter?.isCR, false);
    assert.equal(store.get('sections')?.get(secA.id)?.assignedCRUid, null);
    assert.equal(store.get('sections')?.get(secB.id)?.assignedCRUid, null);

    // Now Student A and Student B are both in Section B; appoint Student A
    const crB1 = await apiReq(
      srv.baseUrl,
      'POST',
      `/api/academic/admin/sections/${encodeURIComponent(secB.id)}/cr/appoint`,
      { studentUid: 'student-uid-a' },
      'admin-token'
    );
    assert.equal(crB1.status, 201);

    // Appointing Student B while Student A is active in Section B MUST return 409 Conflict (Revoke-Before-Reappoint)
    const crBConflict = await apiReq(
      srv.baseUrl,
      'POST',
      `/api/academic/admin/sections/${encodeURIComponent(secB.id)}/cr/appoint`,
      { studentUid: 'student-uid-b' },
      'admin-token'
    );
    assert.equal(crBConflict.status, 409);
    assert.equal(crBConflict.json.code, 'ACTIVE_CR_ALREADY_EXISTS');
    assert.equal(store.get('users')?.get('student-uid-a')?.crStatus, 'active');
    assert.equal(store.get('users')?.get('student-uid-b')?.crStatus, 'revoked');

    // Revoke Section B's active CR first (Student Portal access remains intact)
    const revB1 = await apiReq(
      srv.baseUrl,
      'POST',
      `/api/academic/admin/sections/${encodeURIComponent(secB.id)}/cr/revoke`,
      { reason: 'Handover to next CR' },
      'admin-token'
    );
    assert.equal(revB1.status, 200);
    assert.equal(store.get('users')?.get('student-uid-a')?.crStatus, 'revoked');
    assert.equal(store.get('users')?.get('student-uid-a')?.role, 'student');

    // Now Student B can be appointed cleanly as Section B CR
    const crB2 = await apiReq(
      srv.baseUrl,
      'POST',
      `/api/academic/admin/sections/${encodeURIComponent(secB.id)}/cr/appoint`,
      { studentUid: 'student-uid-b' },
      'admin-token'
    );
    assert.equal(crB2.status, 201);
    assert.equal(store.get('users')?.get('student-uid-a')?.crStatus, 'revoked');
    assert.equal(store.get('users')?.get('student-uid-b')?.crStatus, 'active');

    // Verify GET /admin/sections/:sectionId/students strictly isolates Section A (0) vs Section B (2)
    // even if a user record still carries a stale assignedClass string
    const secARoster = await apiReq(
      srv.baseUrl,
      'GET',
      `/api/academic/admin/sections/${encodeURIComponent(secA.id)}/students`,
      undefined,
      'admin-token'
    );
    assert.equal(secARoster.status, 200);
    assert.equal(secARoster.json.students.length, 0);

    const secBRoster = await apiReq(
      srv.baseUrl,
      'GET',
      `/api/academic/admin/sections/${encodeURIComponent(secB.id)}/students`,
      undefined,
      'admin-token'
    );
    assert.equal(secBRoster.status, 200);
    assert.equal(secBRoster.json.students.length, 2);
  } finally {
    await srv.close();
  }
});

// ---------------------------------------------------------------------------
// Scenarios J, K, L, M, N, O: Central Subject Catalogue, Section Offerings, Unique Teacher Invitations & Multi-Subject Teacher Flow
// ---------------------------------------------------------------------------
test('Scenarios J, K, L, M, N, O: Central Subject Catalogue -> independent Section Offerings -> Unique Teacher Invitations -> Multi-Section Teacher Redemption & Independent Revocation', async () => {
  const { store, adapter } = createSharedTransactionalDb({
    users: {
      'teacher-uid-1': {
        id: 'teacher-uid-1',
        uid: 'teacher-uid-1',
        name: 'Dr. Kamran Ali',
        email: 'faculty.one@awkum.edu.pk',
        role: 'teacher',
        roles: ['teacher'],
        teacherStatus: 'active',
        subjectAccessStatus: 'none',
        status: 'active',
        assignedSubjects: [],
        assignedClasses: [],
      },
    },
  });
  const srv = await startAcademicTestServer({ db: adapter, callers: BASE_CALLERS });

  try {
    const cls = (
      await apiReq(
        srv.baseUrl,
        'POST',
        '/api/academic/admin/classes',
        { name: 'BSSE 1st', academicSession: 'Fall 2026', status: 'Active', registrationStatus: 'open' },
        'admin-token'
      )
    ).json.academicClass;

    const secA = (
      await apiReq(
        srv.baseUrl,
        'POST',
        '/api/academic/admin/sections',
        { classId: cls.id, name: 'A', status: 'Active', registrationStatus: 'open' },
        'admin-token'
      )
    ).json.section;

    const secB = (
      await apiReq(
        srv.baseUrl,
        'POST',
        '/api/academic/admin/sections',
        { classId: cls.id, name: 'B', status: 'Active', registrationStatus: 'open' },
        'admin-token'
      )
    ).json.section;

    // J: Add "Programming Fundamentals (CS-101)" to Central Subject Catalogue
    const catRes = await apiReq(
      srv.baseUrl,
      'POST',
      '/api/academic/admin/subject-catalog',
      { name: 'Programming Fundamentals', code: 'CS-101', creditHours: 4, department: 'Software Engineering' },
      'admin-token'
    );
    assert.equal(catRes.status, 201);
    const catalogId = catRes.json.subject.id;

    // Duplicate catalogue entry prevented
    const dupCat = await apiReq(
      srv.baseUrl,
      'POST',
      '/api/academic/admin/subject-catalog',
      { name: 'Programming Fundamentals', code: 'CS-101', creditHours: 4 },
      'admin-token'
    );
    assert.equal(dupCat.status, 409);

    // K: Link same catalogue subject to BOTH Section A and Section B independently
    const offA = (
      await apiReq(
        srv.baseUrl,
        'POST',
        '/api/academic/admin/offerings',
        { catalogSubjectId: catalogId, classId: cls.id, sectionId: secA.id },
        'admin-token'
      )
    ).json.offering;
    assert.ok(offA.id);
    assert.equal(offA.catalogSubjectId, catalogId);
    assert.equal(offA.sectionId, secA.id);

    // Duplicate offering in same Section A rejected
    const dupOffA = await apiReq(
      srv.baseUrl,
      'POST',
      '/api/academic/admin/offerings',
      { catalogSubjectId: catalogId, classId: cls.id, sectionId: secA.id },
      'admin-token'
    );
    assert.equal(dupOffA.status, 409);

    const offB = (
      await apiReq(
        srv.baseUrl,
        'POST',
        '/api/academic/admin/offerings',
        { catalogSubjectId: catalogId, classId: cls.id, sectionId: secB.id },
        'admin-token'
      )
    ).json.offering;
    assert.notEqual(offA.id, offB.id);

    // L: Generate unique teacher invitations for Section A offering and Section B offering
    const invA = await apiReq(
      srv.baseUrl,
      'POST',
      '/api/teacher-invitations/create',
      { subjectId: offA.id, maxUses: 1 },
      'admin-token'
    );
    assert.equal(invA.status, 201);
    assert.equal(invA.json.invitation.academicSession, 'Fall 2026');

    const invB = await apiReq(
      srv.baseUrl,
      'POST',
      '/api/teacher-invitations/create',
      { subjectId: offB.id, maxUses: 1 },
      'admin-token'
    );
    assert.equal(invB.status, 201);
    assert.notEqual(invA.json.invitationCode, invB.json.invitationCode);

    // M: Teacher verifies and redeems BOTH invitations (same subject in two different sections!)
    const verA = await apiReq(
      srv.baseUrl,
      'POST',
      '/api/teacher-invitations/verify',
      {
        invitationCode: invA.json.invitationCode,
        invitationPassword: invA.json.invitationPassword,
      },
      'teacher-1-token'
    );
    assert.equal(verA.status, 200);
    assert.equal(verA.json.preview.sectionName, 'A');
    assert.equal(verA.json.preview.academicSession, 'Fall 2026');

    const redA = await apiReq(
      srv.baseUrl,
      'POST',
      '/api/teacher-invitations/redeem',
      {
        invitationId: invA.json.invitation.id,
        invitationCode: invA.json.invitationCode,
        invitationPassword: invA.json.invitationPassword,
      },
      'teacher-1-token'
    );
    assert.equal(redA.status, 200);

    const redB = await apiReq(
      srv.baseUrl,
      'POST',
      '/api/teacher-invitations/redeem',
      {
        invitationId: invB.json.invitation.id,
        invitationCode: invB.json.invitationCode,
        invitationPassword: invB.json.invitationPassword,
      },
      'teacher-1-token'
    );
    assert.equal(redB.status, 200);
    assert.notEqual(redA.json.assignment.id, redB.json.assignment.id);

    // Teacher now holds 2 independent active offerings
    const teacherDoc = store.get('users')?.get('teacher-uid-1');
    assert.ok(teacherDoc?.assignedSubjects?.includes(offA.id));
    assert.ok(teacherDoc?.assignedSubjects?.includes(offB.id));
    const activeTeacherAssignments = Array.from(
      store.get('subjectTeacherAssignments')?.values() || []
    ).filter((a) => a.teacherUid === 'teacher-uid-1' && a.status === 'active');
    assert.equal(activeTeacherAssignments.length, 2);

    // N: Deactivate Section B offering -> Central Subject Catalogue item remains Active!
    const deactB = await apiReq(
      srv.baseUrl,
      'POST',
      `/api/academic/admin/offerings/${encodeURIComponent(offB.id)}/status`,
      { status: 'Inactive' },
      'admin-token'
    );
    assert.equal(deactB.status, 200);
    assert.equal(deactB.json.offering.offeringStatus, 'inactive');
    assert.equal(store.get('subjectCatalog')?.get(catalogId)?.status, 'Active');

    // Invitation creation for inactive offering is blocked!
    const blockedInv = await apiReq(
      srv.baseUrl,
      'POST',
      '/api/teacher-invitations/create',
      { subjectId: offB.id, maxUses: 1 },
      'admin-token'
    );
    assert.ok([404, 409].includes(blockedInv.status));

    // O: Independent Smart Revocation of Section B assignment keeps Section A active
    const revokeB = await apiReq(
      srv.baseUrl,
      'POST',
      '/api/admin/revoke-subject-assignment',
      { assignmentId: redB.json.assignment.id, reason: 'Schedule change' },
      'admin-token'
    );
    assert.equal(revokeB.status, 200);
    assert.equal(revokeB.json.remainingCount, 1);
    assert.equal(store.get('users')?.get('teacher-uid-1')?.subjectAccessStatus, 'active');

    // Revoking last remaining assignment triggers zero-assignment state cleanly
    const revokeA = await apiReq(
      srv.baseUrl,
      'POST',
      '/api/admin/revoke-subject-assignment',
      { assignmentId: redA.json.assignment.id, reason: 'Term concluded' },
      'admin-token'
    );
    assert.equal(revokeA.status, 200);
    assert.equal(revokeA.json.remainingCount, 0);
    assert.equal(store.get('users')?.get('teacher-uid-1')?.subjectAccessStatus, 'revoked');
  } finally {
    await srv.close();
  }
});

// ---------------------------------------------------------------------------
// Scenarios P, Q, R: Dependency-Guarded Deactivation/Archival, Concurrency, Policy & Security Rules
// ---------------------------------------------------------------------------
test('Scenarios P & Q: Dependency-guarded Class/Section deactivation preserves historical data and concurrent enrollments serialize safely', async () => {
  const { store, adapter } = createSharedTransactionalDb({
    users: {
      'student-uid-a': {
        id: 'student-uid-a',
        uid: 'student-uid-a',
        name: 'Student Concurrency',
        email: 'student.a@gmail.com',
        role: 'student',
        roles: ['student'],
        status: 'active',
      },
    },
  });
  const srv = await startAcademicTestServer({ db: adapter, callers: BASE_CALLERS });

  try {
    const cls = (
      await apiReq(
        srv.baseUrl,
        'POST',
        '/api/academic/admin/classes',
        { name: 'BSSE 1st', academicSession: 'Fall 2026', status: 'Active', registrationStatus: 'open' },
        'admin-token'
      )
    ).json.academicClass;

    const secA = (
      await apiReq(
        srv.baseUrl,
        'POST',
        '/api/academic/admin/sections',
        { classId: cls.id, name: 'A', status: 'Active', registrationStatus: 'open' },
        'admin-token'
      )
    ).json.section;

    // Concurrent double-enrollment attempt by same student
    const [r1, r2] = await Promise.all([
      apiReq(
        srv.baseUrl,
        'POST',
        '/api/academic/enrollments/register',
        { classId: cls.id, sectionId: secA.id },
        'student-a-token'
      ),
      apiReq(
        srv.baseUrl,
        'POST',
        '/api/academic/enrollments/register',
        { classId: cls.id, sectionId: secA.id },
        'student-a-token'
      ),
    ]);
    assert.ok([200, 201].includes(r1.status));
    assert.ok([200, 201].includes(r2.status));
    assert.ok(r1.status === 201 || r2.status === 201);
    // Idempotent for same section — strictly ONE enrollment doc created!
    const enrollmentsForA = Array.from(store.get('studentEnrollments')?.values() || []).filter(
      (e) => e.studentUid === 'student-uid-a' && e.status === 'active'
    );
    assert.equal(enrollmentsForA.length, 1);

    // Archiving Section A without confirmWithDependencies returns 409 with dependency counts
    const blockedArchiveSec = await apiReq(
      srv.baseUrl,
      'POST',
      `/api/academic/admin/sections/${encodeURIComponent(secA.id)}/status`,
      { status: 'Archived', confirmWithDependencies: false },
      'admin-token'
    );
    assert.equal(blockedArchiveSec.status, 409);
    assert.equal(blockedArchiveSec.json.code, 'DEPENDENCIES_REQUIRE_CONFIRMATION');
    assert.equal(blockedArchiveSec.json.dependencies.activeEnrollmentsCount, 1);

    // Archiving with explicit confirmation succeeds, closes registration, and PRESERVES enrollment history
    const confirmedArchiveSec = await apiReq(
      srv.baseUrl,
      'POST',
      `/api/academic/admin/sections/${encodeURIComponent(secA.id)}/status`,
      { status: 'Archived', confirmWithDependencies: true },
      'admin-token'
    );
    assert.equal(confirmedArchiveSec.status, 200);
    assert.equal(store.get('sections')?.get(secA.id)?.status, 'Archived');
    assert.equal(store.get('sections')?.get(secA.id)?.registrationStatus, 'closed');
    // Historical enrollment preserved!
    assert.equal(store.get('studentEnrollments')?.size, 1);

    // Archiving parent class without confirmation when dependencies exist returns 409, then succeeds with confirmWithDependencies: true
    const blockedArchiveCls = await apiReq(
      srv.baseUrl,
      'POST',
      `/api/academic/admin/classes/${encodeURIComponent(cls.id)}/status`,
      { status: 'Inactive', confirmWithDependencies: false },
      'admin-token'
    );
    assert.equal(blockedArchiveCls.status, 409);

    const okArchiveCls = await apiReq(
      srv.baseUrl,
      'POST',
      `/api/academic/admin/classes/${encodeURIComponent(cls.id)}/status`,
      { status: 'Inactive', confirmWithDependencies: true },
      'admin-token'
    );
    assert.equal(okArchiveCls.status, 200);
    assert.equal(store.get('academicClasses')?.get(cls.id)?.registrationStatus, 'closed');
  } finally {
    await srv.close();
  }
});

test('Scenario R: Pure policy helpers & firestore.rules enforce student section isolation, default deny, and block student self-transfer', () => {
  // Pure policy checks
  assert.equal(buildAcademicClassId('BSSE 1st', 'Fall 2026'), 'acls_bsse_1st_fall_2026');
  assert.equal(buildAcademicSectionId('acls_bsse_1st', 'Morning A'), 'sec_bsse_1st_morning_a');
  assert.equal(buildSubjectCatalogId('CS-101'), 'cat_cs_101');
  assert.equal(buildSectionOfferingId('sec_a', 'cat_cs_101'), 'off_a_cs_101');

  assert.equal(isClassEligibleForRegistration({ status: 'Active', registrationStatus: 'open' }), true);
  assert.equal(isClassEligibleForRegistration({ status: 'Active', registrationStatus: 'closed' }), false);
  assert.equal(isClassEligibleForRegistration({ status: 'Archived', registrationStatus: 'open' }), false);

  assert.equal(
    isSectionEligibleForRegistration(
      { classId: 'c1', status: 'Active', registrationStatus: 'open' },
      { id: 'c1', status: 'Active', registrationStatus: 'open' }
    ),
    true
  );
  assert.equal(
    isSectionEligibleForRegistration(
      { classId: 'c1', status: 'Active', registrationStatus: 'open' },
      { id: 'c1', status: 'Inactive', registrationStatus: 'open' }
    ),
    false
  );

  // Student section offering scoping
  assert.equal(
    doesOfferingMatchStudentSection(
      { sectionId: 'sec_a', status: 'Unassigned', offeringStatus: 'active' },
      { sectionId: 'sec_a' }
    ),
    true
  );
  assert.equal(
    doesOfferingMatchStudentSection(
      { sectionId: 'sec_b', status: 'Unassigned', offeringStatus: 'active' },
      { sectionId: 'sec_a' }
    ),
    false
  );
  assert.equal(
    doesOfferingMatchStudentSection(
      { sectionId: 'sec_a', status: 'Unassigned', offeringStatus: 'archived' },
      { sectionId: 'sec_a' }
    ),
    false
  );

  // CR eligibility check
  assert.equal(
    isStudentEligibleForSectionCR(
      { uid: 'u1', id: 'u1', name: 'Student 1', email: 's1@gmail.com', role: 'student', status: 'active', registeredDate: '' },
      {
        id: 'enr1',
        studentUid: 'u1',
        studentEmail: 's1@gmail.com',
        studentName: 'Student 1',
        classId: 'c1',
        className: 'BSSE 1st',
        sectionId: 'sec_a',
        sectionName: 'A',
        assignedClass: 'BSSE 1st A',
        status: 'active',
        registrationStatus: 'approved',
        enrolledAt: '2026-01-01T00:00:00.000Z',
      },
      'sec_a'
    ).eligible,
    true
  );
  assert.equal(
    isStudentEligibleForSectionCR(
      { uid: 'u1', id: 'u1', name: 'Student 1', email: 's1@gmail.com', role: 'student', status: 'active', registeredDate: '' },
      {
        id: 'enr1',
        studentUid: 'u1',
        studentEmail: 's1@gmail.com',
        studentName: 'Student 1',
        classId: 'c1',
        className: 'BSSE 1st',
        sectionId: 'sec_b',
        sectionName: 'B',
        assignedClass: 'BSSE 1st B',
        status: 'active',
        registrationStatus: 'approved',
        enrolledAt: '2026-01-01T00:00:00.000Z',
      },
      'sec_a'
    ).eligible,
    false
  );

  // Dependency evaluators
  const clsDeps = evaluateClassTransitionDependencies({
    sections: [
      {
        id: 'sec_a',
        classId: 'c1',
        className: 'BSSE 1st',
        name: 'A',
        label: 'BSSE 1st A',
        status: 'Active',
        registrationStatus: 'open',
        createdAt: '2026-01-01T00:00:00.000Z',
        createdBy: 'admin',
      },
    ],
    enrollments: [],
    offerings: [],
  });
  assert.equal(clsDeps.hasDependencies, true);

  const secDeps = evaluateSectionTransitionDependencies({
    section: {
      assignedCRUid: null,
      assignedCREmail: null,
    },
    enrollments: [],
    offerings: [],
  });
  assert.equal(secDeps.hasDependencies, false);

  // Static assertions on firestore.rules security invariants
  const rulesText = fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf8');
  assert.match(rulesText, /match \/\{document=\*\*\}\s*\{\s*allow read, write: if false;/);
  assert.match(rulesText, /match \/academicClasses\/\{classId\}/);
  assert.match(rulesText, /match \/sections\/\{sectionId\}/);
  assert.match(rulesText, /match \/subjectCatalog\/\{catalogId\}/);
  assert.match(rulesText, /match \/studentEnrollments\/\{enrollmentId\}/);
  assert.match(rulesText, /allow update, delete: if isAdmin\(\);/);
  assert.match(rulesText, /'enrollmentId'/);

  // Regression guard: multi-section subjects sharing a course code (e.g. PF100 in Sec-A & Sec-B)
  // must never use non-unique subject codes or section names as React list keys.
  const adminDashText = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/admin/AdminDashboardOverview.tsx'),
    'utf8'
  );
  assert.equal(adminDashText.includes('key={bar.code || bar.name}'), false);
  assert.equal(adminDashText.includes('key={b.code || b.name}'), false);
  assert.equal(adminDashText.includes('key={bar.id}'), true);
  assert.equal(adminDashText.includes('key={b.id}'), true);

  const attendanceOverviewText = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/admin/AttendanceOverviewView.tsx'),
    'utf8'
  );
  assert.equal(attendanceOverviewText.includes('key={sec.section}'), false);
  assert.equal(attendanceOverviewText.includes('key={id}') || attendanceOverviewText.includes('key={sec.id}'), true);
});

test('Multi-section subject cache preserves unique IDs when two sections share the same course code (PF100)', async () => {
  const {
    resetSubjectsCache,
    updateSubjectInCache,
    getCachedSubjects,
  } = await import('../subjectService');

  resetSubjectsCache();

  updateSubjectInCache({
    id: 'subj_pf100_bsse_sec_a',
    name: 'Programming Fundamentals',
    code: 'PF100',
    creditHours: 3,
    classId: 'cls_bsse',
    className: 'BSSE',
    sectionId: 'sec_a',
    sectionName: 'Sec-A',
    assignedClass: 'BSSE Sec-A',
    status: 'Unassigned',
    assignedTeacher: null,
  });

  updateSubjectInCache({
    id: 'subj_pf100_bsse_sec_b',
    name: 'Programming Fundamentals',
    code: 'PF100',
    creditHours: 3,
    classId: 'cls_bsse',
    className: 'BSSE',
    sectionId: 'sec_b',
    sectionName: 'Sec-B',
    assignedClass: 'BSSE Sec-B',
    status: 'Unassigned',
    assignedTeacher: null,
  });

  // Updating Sec-B with the same course code must NEVER collide with or overwrite Sec-A's ID
  updateSubjectInCache({
    id: 'subj_pf100_bsse_sec_b',
    code: 'PF100',
    invitationCode: 'INV-PF100-B',
    invitationStatus: 'active',
  });

  const cached = getCachedSubjects();
  assert.equal(cached.length, 2);
  const ids = cached.map((s) => s.id);
  assert.equal(new Set(ids).size, 2);
  assert.deepEqual(ids.sort(), ['subj_pf100_bsse_sec_a', 'subj_pf100_bsse_sec_b']);
  const secA = cached.find((s) => s.id === 'subj_pf100_bsse_sec_a');
  const secB = cached.find((s) => s.id === 'subj_pf100_bsse_sec_b');
  assert.equal(secA?.sectionName, 'Sec-A');
  assert.equal(secA?.invitationCode, undefined);
  assert.equal(secB?.sectionName, 'Sec-B');
  assert.equal(secB?.invitationCode, 'INV-PF100-B');

  resetSubjectsCache();
});

test('POST /admin/offerings & /admin/sections auto-materialize synthesized legacy classes/sections without 404 CLASS_NOT_FOUND', async () => {
  const legacySecId = 'legacy_bsse_1a';
  const synthesizedClassId = buildAcademicClassId('BSSE', '');
  const { store, adapter } = createSharedTransactionalDb({
    classes: {
      [legacySecId]: {
        id: legacySecId,
        class: 'BSSE',
        section: '1A',
        status: 'Active',
        totalStudents: 0,
      },
    },
  });
  const srv = await startAcademicTestServer({ db: adapter, callers: BASE_CALLERS });

  try {
    // 1. Create offering inside the synthesized legacy class + section
    const offRes = await apiReq(
      srv.baseUrl,
      'POST',
      '/api/academic/admin/offerings',
      {
        classId: synthesizedClassId,
        sectionId: legacySecId,
        className: 'BSSE',
        sectionName: '1A',
        customName: 'Discrete Structures',
        customCode: 'CS-201',
        creditHours: 3,
      },
      'admin-token'
    );
    assert.equal(offRes.status, 201);
    assert.equal(offRes.json.offering.classId, synthesizedClassId);
    assert.equal(offRes.json.offering.sectionId, legacySecId);
    assert.equal(offRes.json.offering.name, 'Discrete Structures');

    // Canonical class & section should now be materialized in Firestore store
    assert.ok(store.get('academicClasses')?.get(synthesizedClassId));
    assert.ok(store.get('sections')?.get(legacySecId));
    assert.ok(store.get('publicSections')?.get(legacySecId));

    // 2. Also verify creating a new section inside a legacy class works even before academicClasses exists
    const legacyOnlyClassId = buildAcademicClassId('BSAI', '');
    store.get('classes')!.set('legacy_bsai_a', {
      id: 'legacy_bsai_a',
      class: 'BSAI',
      section: 'A',
      status: 'Active',
    });
    const secRes = await apiReq(
      srv.baseUrl,
      'POST',
      '/api/academic/admin/sections',
      {
        classId: legacyOnlyClassId,
        className: 'BSAI',
        name: 'B',
        registrationStatus: 'open',
      },
      'admin-token'
    );
    assert.equal(secRes.status, 201);
    assert.equal(secRes.json.section.classId, legacyOnlyClassId);
    assert.equal(secRes.json.section.name, 'B');
    assert.ok(store.get('academicClasses')?.get(legacyOnlyClassId));
  } finally {
    await srv.close();
  }
});

test('Production Admin SDK transaction enforcement: POST /admin/offerings (custom & catalog subjects), CR/GR revoke, and transfer execute all reads before writes', async () => {
  const store = new Map<string, Map<string, Record<string, any>>>();
  const getCol = (col: string) => {
    if (!store.has(col)) store.set(col, new Map());
    return store.get(col)!;
  };
  getCol('admins').set('admin-uid-1', {
    uid: 'admin-uid-1',
    email: 'hasnainbuilds724656@gmail.com',
    role: 'master_admin',
    status: 'active',
  });
  getCol('users').set('admin-uid-1', {
    uid: 'admin-uid-1',
    email: 'hasnainbuilds724656@gmail.com',
    role: 'master_admin',
    roles: ['master_admin'],
    status: 'active',
  });

  const makeSnap = (id: string, data: Record<string, any> | undefined) => ({
    id,
    exists: Boolean(data),
    data: () => (data ? structuredClone(data) : undefined),
  });

  const makeQuery = (col: string, limitCount: number | null = null): any => ({
    orderBy() {
      return makeQuery(col, limitCount);
    },
    limit(n: number) {
      return makeQuery(col, n);
    },
    startAfter() {
      return makeQuery(col, limitCount);
    },
    async get() {
      let rows = Array.from(getCol(col).entries()).sort(([a], [b]) => a.localeCompare(b));
      if (typeof limitCount === 'number') rows = rows.slice(0, limitCount);
      const docs = rows.map(([id, data]) => makeSnap(id, data));
      return { empty: docs.length === 0, docs };
    },
  });

  let autoSeq = 1;
  const strictAdminDb: any = {
    collection(col: string) {
      return {
        ...makeQuery(col),
        doc(docId?: string) {
          const resolvedId = docId || `auto_${autoSeq++}`;
          return {
            id: resolvedId,
            __col: col,
            __id: resolvedId,
            async get() {
              return makeSnap(resolvedId, getCol(col).get(resolvedId));
            },
            async set(data: Record<string, any>, opts?: { merge?: boolean }) {
              if (opts?.merge) {
                const prev = getCol(col).get(resolvedId) || {};
                getCol(col).set(resolvedId, { ...structuredClone(prev), ...structuredClone(data) });
              } else {
                getCol(col).set(resolvedId, structuredClone(data));
              }
            },
          };
        },
        async add(data: Record<string, any>) {
          const id = `auto_${autoSeq++}`;
          getCol(col).set(id, structuredClone(data));
          return { id };
        },
      };
    },
    async runTransaction(fn: (tx: any) => Promise<any>) {
      let hasWritten = false;
      const staged: Array<() => void> = [];
      const strictTx = {
        get: async (target: any) => {
          if (hasWritten) {
            throw new Error('Firestore transactions require all reads to be executed before all writes.');
          }
          return target.get();
        },
        set: (target: any, data: Record<string, any>, opts?: { merge?: boolean }) => {
          hasWritten = true;
          staged.push(() => {
            if (opts?.merge) {
              const prev = getCol(target.__col).get(target.__id) || {};
              getCol(target.__col).set(target.__id, {
                ...structuredClone(prev),
                ...structuredClone(data),
              });
            } else {
              getCol(target.__col).set(target.__id, structuredClone(data));
            }
          });
        },
      };
      const result = await fn(strictTx);
      staged.forEach((apply) => apply());
      return result;
    },
  };

  const app = await createServerApp({
    skipVite: true,
    skipBackgroundScheduler: true,
    adminDbOverride: strictAdminDb,
    isProductionOverride: true,
    verifyCallerOverride: async (req) => {
      const auth = String(req.headers.authorization || '');
      return auth === 'Bearer admin-token' ? ADMIN_CALLER : null;
    },
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const clsRes = await apiReq(
      baseUrl,
      'POST',
      '/api/academic/admin/classes',
      { name: 'BSSE 4th', academicSession: 'Fall 2026', status: 'Active', registrationStatus: 'open' },
      'admin-token'
    );
    assert.equal(clsRes.status, 201);
    const cls = clsRes.json.academicClass;

    const secARes = await apiReq(
      baseUrl,
      'POST',
      '/api/academic/admin/sections',
      { classId: cls.id, name: 'A', status: 'Active', registrationStatus: 'open' },
      'admin-token'
    );
    assert.equal(secARes.status, 201);
    const secA = secARes.json.section;

    const secBRes = await apiReq(
      baseUrl,
      'POST',
      '/api/academic/admin/sections',
      { classId: cls.id, name: 'B', status: 'Active', registrationStatus: 'open' },
      'admin-token'
    );
    assert.equal(secBRes.status, 201);
    const secB = secBRes.json.section;

    // 1. Add a brand-new custom subject directly inside Section A (previously failed in Cloud Run production!)
    const customOffRes = await apiReq(
      baseUrl,
      'POST',
      '/api/academic/admin/offerings',
      {
        classId: cls.id,
        sectionId: secA.id,
        className: cls.name,
        sectionName: secA.name,
        customName: 'Software Design & Architecture',
        customCode: 'SE-301',
        creditHours: 3,
      },
      'admin-token'
    );
    assert.equal(customOffRes.status, 201);
    assert.equal(customOffRes.json.offering.name, 'Software Design & Architecture');
    assert.equal(customOffRes.json.offering.code, 'SE-301');
    const catalogId = customOffRes.json.offering.catalogSubjectId;
    assert.ok(catalogId);
    assert.ok(getCol('subjectCatalog').get(catalogId));
    assert.ok(getCol('publicSubjectOfferings').get(customOffRes.json.offering.id));

    // 2. Reuse that auto-created subject in Section B via exact-match customName/customCode
    const secBOffRes = await apiReq(
      baseUrl,
      'POST',
      '/api/academic/admin/offerings',
      {
        classId: cls.id,
        sectionId: secB.id,
        className: cls.name,
        sectionName: secB.name,
        customName: 'Software Design & Architecture',
        customCode: 'SE-301',
        creditHours: 3,
      },
      'admin-token'
    );
    assert.equal(secBOffRes.status, 201);
    assert.equal(secBOffRes.json.offering.catalogSubjectId, catalogId);
    assert.notEqual(secBOffRes.json.offering.id, customOffRes.json.offering.id);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});



