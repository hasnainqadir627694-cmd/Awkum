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
  generateSecureInvitationCode,
  generateSecureInvitationPassword,
  hashInvitationCode,
  hashInvitationPassword,
  verifyInvitationPassword,
} from '../../server/teacherInvitationHandler';
import {
  buildAssignmentScopeKey,
  buildTeacherWorkloadSummaries,
  computeEffectiveInvitationStatus,
  computeRevocationNoticePolicy,
  doesStudentContentBelongToSection,
  doesStudentContentMatchSubject,
  formatAssignmentDisplayLabel,
  formatTeacherClassSectionBadge,
  getTeacherPreferredAssignmentStorageKey,
  isScopedContentMatch,
  isTeacherEligibleToRedeem,
  reconcileSubjectsWithActiveAssignments,
  resolveSelectedAssignment,
} from '../multiSubjectTeachingPolicy';
import { generateTeacherInvitation } from '../teacherInvitationService';
import type { SubjectInvitation, SubjectTeacherAssignment } from '../../data/adminData';

/**
 * Isolated in-memory transactional DB adapter supporting real serialized
 * optimistic/locked runTransaction semantics so concurrent Promise.all race
 * conditions execute accurately against the real Express endpoints.
 */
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

  const listCollection = (col: string, maxDocs = 500): Array<{ id: string; data: Record<string, any> }> => {
    const colMap = store.get(col);
    if (!colMap) return [];
    const out: Array<{ id: string; data: Record<string, any> }> = [];
    for (const [id, data] of colMap.entries()) {
      if (out.length >= maxDocs) break;
      out.push({ id, data: structuredClone(data) });
    }
    return out;
  };

  const findByCode = (normalizedCode: string): { id: string; data: Record<string, any> } | null => {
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
    runTransaction: async <T,>(_idToken: string, fn: (tx: TeacherInvitationTxContext) => Promise<T>): Promise<T> => {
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

async function apiGet(
  baseUrl: string,
  route: string,
  token?: string
): Promise<{ status: number; json: any }> {
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${baseUrl}${route}`, { method: 'GET', headers });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json };
}

const ADMIN_CALLER: InvitationVerifiedCaller = {
  uid: 'uid_master_admin',
  email: 'hasnainbuilds724656@gmail.com',
  emailVerified: true,
  idToken: 'tok_admin',
};

const TEACHER_A_CALLER: InvitationVerifiedCaller = {
  uid: 'uid_teacher_a',
  email: 'teacher.a@awkum.edu.pk',
  emailVerified: true,
  idToken: 'tok_teacher_a',
};

const TEACHER_B_CALLER: InvitationVerifiedCaller = {
  uid: 'uid_teacher_b',
  email: 'teacher.b@awkum.edu.pk',
  emailVerified: true,
  idToken: 'tok_teacher_b',
};

const STUDENT_CALLER: InvitationVerifiedCaller = {
  uid: 'uid_student_1',
  email: 'student.1@awkum.edu.pk',
  emailVerified: true,
  idToken: 'tok_student',
};

const REVOKED_TEACHER_CALLER: InvitationVerifiedCaller = {
  uid: 'uid_teacher_revoked',
  email: 'revoked.teacher@awkum.edu.pk',
  emailVerified: true,
  idToken: 'tok_revoked',
};

test('Scenario Crypto: CSPRNG generation, salted scrypt hashing, timingSafeEqual, and zero password mutation', () => {
  const codes = new Set<string>();
  const passwords = new Set<string>();
  for (let i = 0; i < 20; i++) {
    codes.add(generateSecureInvitationCode('CS-301'));
    passwords.add(generateSecureInvitationPassword(12));
  }
  assert.equal(codes.size, 20);
  assert.equal(passwords.size, 20);

  const samplePass = 'Abc! 123XyZ';
  const hashed1 = hashInvitationPassword(samplePass);
  const hashed2 = hashInvitationPassword(samplePass);
  assert.ok(hashed1.startsWith('scrypt$'));
  assert.notEqual(hashed1, hashed2, 'Distinct salts must produce distinct hashes');
  assert.equal(verifyInvitationPassword(samplePass, hashed1), true);
  assert.equal(verifyInvitationPassword('Abc!123XyZ', hashed1), false, 'Spaces in password must never be stripped');
  assert.equal(verifyInvitationPassword('abc! 123xyz', hashed1), false, 'Case must be preserved verbatim');
  assert.equal(hashInvitationCode(' cs30-abcd '), hashInvitationCode('CS30-ABCD'));
});

test('Scenarios A, E, F, G, H, K: Multi-subject joining, validation rules, UID anti-spoof, single-assignment revocation & history preservation', async () => {
  const nowRef = { value: Date.parse('2026-11-16T10:00:00.000Z') };
  const { store, adapter } = createTransactionalMemoryDb({
    admins: {
      uid_master_admin: { email: ADMIN_CALLER.email, role: 'master_admin', status: 'active' },
    },
    users: {
      uid_master_admin: { uid: 'uid_master_admin', email: ADMIN_CALLER.email, role: 'master_admin', status: 'active' },
      uid_teacher_a: { uid: 'uid_teacher_a', email: TEACHER_A_CALLER.email, name: 'Dr.Ayesha', role: 'teacher', roles: ['teacher'], teacherStatus: 'active', status: 'active', emailVerified: true },
      uid_teacher_b: { uid: 'uid_teacher_b', email: TEACHER_B_CALLER.email, name: 'Prof. Bilal', role: 'teacher', roles: ['teacher'], teacherStatus: 'active', status: 'active', emailVerified: true },
      uid_student_1: { uid: 'uid_student_1', email: STUDENT_CALLER.email, name: 'Ali Student', role: 'student', roles: ['student'], status: 'active', emailVerified: true },
      uid_teacher_revoked: { uid: 'uid_teacher_revoked', email: REVOKED_TEACHER_CALLER.email, name: 'Revoked Faculty', role: 'teacher', roles: ['teacher'], teacherStatus: 'revoked', status: 'active', emailVerified: true },
    },
    subjects: {
      subj_os: { id: 'subj_os', name: 'Operating Systems', code: 'CS-301', assignedClass: 'BSCS · Section A', creditHours: 3, status: 'Unassigned', isArchived: false },
      subj_ds: { id: 'subj_ds', name: 'Data Structures', code: 'CS-202', assignedClass: 'BSCS · Section B', creditHours: 4, status: 'Unassigned', isArchived: false },
      subj_ai: { id: 'subj_ai', name: 'Artificial Intelligence', code: 'CS-401', assignedClass: 'BSAI · Section A', creditHours: 3, status: 'Unassigned', isArchived: false },
    },
    assignments: {
      asg_existing_os: { id: 'asg_existing_os', subjectId: 'subj_os', title: 'Lab 1 Kernel Threads', targetClass: 'BSCS · Section A' },
    },
    documents: {
      doc_existing_os: { id: 'doc_existing_os', subjectId: 'subj_os', title: 'Week 1 Lecture', targetClass: 'BSCS · Section A' },
    },
  });

  const srv = await startTestServer({
    db: adapter,
    callers: {
      tok_admin: ADMIN_CALLER,
      tok_teacher_a: TEACHER_A_CALLER,
      tok_teacher_b: TEACHER_B_CALLER,
      tok_student: STUDENT_CALLER,
      tok_revoked: REVOKED_TEACHER_CALLER,
    },
    nowMs: () => nowRef.value,
  });

  try {
    // Unauthorized actors cannot create invitations
    const unauthCreate = await apiPost(srv.baseUrl, '/api/teacher-invitations/create', { subjectId: 'subj_os' });
    assert.equal(unauthCreate.status, 401);
    const studentCreate = await apiPost(srv.baseUrl, '/api/teacher-invitations/create', { subjectId: 'subj_os' }, 'tok_student');
    assert.equal(studentCreate.status, 403);

    // Master Admin creates Inv 1 (OS) and Inv 2 (DS, email-bound to teacher A, maxUses: 1)
    const c1 = await apiPost(
      srv.baseUrl,
      '/api/teacher-invitations/create',
      { subjectId: 'subj_os', assignedClass: 'BSCS · Section A', maxUses: 1 },
      'tok_admin'
    );
    assert.equal(c1.status, 201);
    assert.ok(c1.json.invitationCode && c1.json.invitationPassword);
    // Plaintext password NEVER stored in Firestore doc
    const persistedInv1 = store.get('subjectInvitations')?.get(c1.json.invitation.id);
    assert.ok(persistedInv1);
    assert.equal('invitationPassword' in persistedInv1!, false);
    assert.ok(String(persistedInv1!.invitationPasswordHash || '').startsWith('scrypt$'));

    const c2 = await apiPost(
      srv.baseUrl,
      '/api/teacher-invitations/create',
      {
        subjectId: 'subj_ds',
        assignedClass: 'BSCS · Section B',
        maxUses: 1,
        boundTeacherEmail: TEACHER_A_CALLER.email,
        expiresAt: '2026-11-20T10:00:00.000Z',
      },
      'tok_admin'
    );
    assert.equal(c2.status, 201);

    // Teacher A verifies & claims Subject 1
    const v1 = await apiPost(
      srv.baseUrl,
      '/api/teacher-invitations/verify',
      { invitationCode: c1.json.invitationCode, invitationPassword: c1.json.invitationPassword },
      'tok_teacher_a'
    );
    assert.equal(v1.status, 200);
    assert.equal(v1.json.preview.subjectName, 'Operating Systems');

    // Attempt UID spoofing in request body -> strictly ignored, binds to caller.uid
    const r1 = await apiPost(
      srv.baseUrl,
      '/api/teacher-invitations/redeem',
      {
        invitationCode: c1.json.invitationCode,
        invitationPassword: c1.json.invitationPassword,
        teacherUid: 'uid_teacher_b',
        uid: 'uid_master_admin',
      },
      'tok_teacher_a'
    );
    assert.equal(r1.status, 200);
    assert.equal(r1.json.assignment.teacherUid, TEACHER_A_CALLER.uid);

    // Email-bound invitation rejects wrong teacher
    const mismatchVerify = await apiPost(
      srv.baseUrl,
      '/api/teacher-invitations/verify',
      { invitationCode: c2.json.invitationCode, invitationPassword: c2.json.invitationPassword },
      'tok_teacher_b'
    );
    assert.equal(mismatchVerify.status, 403);
    assert.equal(mismatchVerify.json.code, 'INVITATION_EMAIL_MISMATCH');

    // Teacher A redeems Subject 2 via Join Another Subject flow
    const r2 = await apiPost(
      srv.baseUrl,
      '/api/teacher-invitations/redeem',
      { invitationCode: c2.json.invitationCode, invitationPassword: c2.json.invitationPassword },
      'tok_teacher_a'
    );
    assert.equal(r2.status, 200);
    assert.equal(r2.json.assignment.teacherUid, TEACHER_A_CALLER.uid);
    assert.equal(r2.json.assignment.subjectId, 'subj_ds');

    // Verify Teacher A holds both active assignments under same UID
    const listA = await apiGet(srv.baseUrl, '/api/teacher/assignments', 'tok_teacher_a');
    assert.equal(listA.status, 200);
    assert.equal(listA.json.assignments.length, 2);
    const userADoc = store.get('users')?.get('uid_teacher_a');
    assert.equal(userADoc?.role, 'teacher');
    assert.equal(userADoc?.teacherStatus, 'active');
    assert.equal(userADoc?.assignedSubjects.includes('subj_os'), true);
    assert.equal(userADoc?.assignedSubjects.includes('subj_ds'), true);

    // Duplicate self-assignment to same active (subject, class, section) denied even with fresh invite
    const c1Dup = await apiPost(
      srv.baseUrl,
      '/api/teacher-invitations/create',
      { subjectId: 'subj_os', assignedClass: 'BSCS · Section A', maxUses: 1 },
      'tok_admin'
    );
    const dupRedeem = await apiPost(
      srv.baseUrl,
      '/api/teacher-invitations/redeem',
      { invitationCode: c1Dup.json.invitationCode, invitationPassword: c1Dup.json.invitationPassword },
      'tok_teacher_a'
    );
    assert.equal(dupRedeem.status, 409);
    assert.equal(dupRedeem.json.code, 'ALREADY_ASSIGNED');

    // Revoked teacher and Student are strictly denied from /verify, /redeem, /assignments
    const c3 = await apiPost(
      srv.baseUrl,
      '/api/teacher-invitations/create',
      { subjectId: 'subj_ai', assignedClass: 'BSAI · Section A', maxUses: 2 },
      'tok_admin'
    );
    const revokedVerify = await apiPost(
      srv.baseUrl,
      '/api/teacher-invitations/verify',
      { invitationCode: c3.json.invitationCode, invitationPassword: c3.json.invitationPassword },
      'tok_revoked'
    );
    assert.equal(revokedVerify.status, 403);
    const revokedAssignments = await apiGet(srv.baseUrl, '/api/teacher/assignments', 'tok_revoked');
    assert.equal(revokedAssignments.status, 403);
    const studentRedeem = await apiPost(
      srv.baseUrl,
      '/api/teacher-invitations/redeem',
      { invitationCode: c3.json.invitationCode, invitationPassword: c3.json.invitationPassword },
      'tok_student'
    );
    assert.equal(studentRedeem.status, 403);

    // Expired invitation test
    const cExp = await apiPost(
      srv.baseUrl,
      '/api/teacher-invitations/create',
      { subjectId: 'subj_ai', assignedClass: 'BSAI · Section B', expiresAt: '2026-11-16T11:00:00.000Z' },
      'tok_admin'
    );
    assert.equal(cExp.status, 201);
    nowRef.value = Date.parse('2026-11-16T12:00:00.000Z');
    const expVerify = await apiPost(
      srv.baseUrl,
      '/api/teacher-invitations/verify',
      { invitationCode: cExp.json.invitationCode, invitationPassword: cExp.json.invitationPassword },
      'tok_teacher_b'
    );
    assert.equal(expVerify.status, 410);
    assert.equal(expVerify.json.code, 'INVITATION_EXPIRED');

    // Revoked invitation test
    const revInvRes = await apiPost(
      srv.baseUrl,
      '/api/teacher-invitations/revoke',
      { invitationId: c3.json.invitation.id, subjectId: 'subj_ai', reason: 'Admin cancelled' },
      'tok_admin'
    );
    assert.equal(revInvRes.status, 200);
    const revVerify = await apiPost(
      srv.baseUrl,
      '/api/teacher-invitations/verify',
      { invitationCode: c3.json.invitationCode, invitationPassword: c3.json.invitationPassword },
      'tok_teacher_b'
    );
    assert.equal(revVerify.status, 403);
    assert.equal(revVerify.json.code, 'INVITATION_REVOKED');

    // Single-assignment revocation preserves Teacher A's remaining assignment & historical docs
    const revSingle1 = await apiPost(
      srv.baseUrl,
      '/api/admin/revoke-subject-assignment',
      { assignmentId: r1.json.assignment.id, reason: 'Reassign OS only' },
      'tok_admin'
    );
    assert.equal(revSingle1.status, 200);
    assert.equal(revSingle1.json.remainingCount, 1);
    assert.equal(revSingle1.json.teacherStatus, 'active');
    assert.equal(revSingle1.json.subjectAccessStatus, 'active');

    // Historical documents & assignments on subj_os remain untouched
    assert.ok(store.get('assignments')?.get('asg_existing_os'));
    assert.ok(store.get('documents')?.get('doc_existing_os'));

    const listAfterOneRevoke = await apiGet(srv.baseUrl, '/api/teacher/assignments', 'tok_teacher_a');
    assert.equal(listAfterOneRevoke.status, 200);
    assert.equal(listAfterOneRevoke.json.assignments.length, 1);
    assert.equal(listAfterOneRevoke.json.assignments[0].subjectId, 'subj_ds');

    // Revoking final assignment preserves role: 'teacher' and teacherStatus: 'active' (not global role revocation)
    // while transitioning subjectAccessStatus to 'revoked'
    const revFinal = await apiPost(
      srv.baseUrl,
      '/api/admin/revoke-subject-assignment',
      { assignmentId: r2.json.assignment.id, reason: 'End of semester' },
      'tok_admin'
    );
    assert.equal(revFinal.status, 200);
    assert.equal(revFinal.json.remainingCount, 0);
    assert.equal(revFinal.json.teacherStatus, 'active');
    assert.equal(revFinal.json.subjectAccessStatus, 'revoked');

    const finalUserA = store.get('users')?.get('uid_teacher_a');
    assert.equal(finalUserA?.role, 'teacher');
    assert.equal(finalUserA?.teacherStatus, 'active');
    assert.equal(finalUserA?.subjectAccessStatus, 'revoked');
    assert.equal(finalUserA?.teacherRevokedAt, undefined);
    assert.deepEqual(finalUserA?.assignedSubjects, []);

    const listAfterZeroSubjects = await apiGet(srv.baseUrl, '/api/teacher/assignments', 'tok_teacher_a');
    assert.equal(listAfterZeroSubjects.status, 200);
    assert.deepEqual(listAfterZeroSubjects.json.assignments, []);
    assert.equal(listAfterZeroSubjects.json.subjectAccessStatus, 'revoked');
  } finally {
    await srv.close();
  }
});

test('Scenario B & F: Atomic concurrent single-use redemption race & brute-force 429 rate limiting', async () => {
  const { store, adapter } = createTransactionalMemoryDb({
    admins: {
      uid_master_admin: { email: ADMIN_CALLER.email, role: 'master_admin', status: 'active' },
    },
    users: {
      uid_master_admin: { uid: 'uid_master_admin', email: ADMIN_CALLER.email, role: 'master_admin', status: 'active' },
      uid_teacher_a: { uid: 'uid_teacher_a', email: TEACHER_A_CALLER.email, name: 'Dr. Ayesha', role: 'teacher', roles: ['teacher'], teacherStatus: 'active', status: 'active', emailVerified: true },
      uid_teacher_b: { uid: 'uid_teacher_b', email: TEACHER_B_CALLER.email, name: 'Prof. Bilal', role: 'teacher', roles: ['teacher'], teacherStatus: 'active', status: 'active', emailVerified: true },
    },
    subjects: {
      subj_concurrent: { id: 'subj_concurrent', name: 'Computer Networks', code: 'CS-310', assignedClass: 'BSCS · Section A', creditHours: 3, status: 'Unassigned', isArchived: false },
    },
  });

  const srv = await startTestServer({
    db: adapter,
    callers: {
      tok_admin: ADMIN_CALLER,
      tok_teacher_a: TEACHER_A_CALLER,
      tok_teacher_b: TEACHER_B_CALLER,
    },
  });

  try {
    const created = await apiPost(
      srv.baseUrl,
      '/api/teacher-invitations/create',
      { subjectId: 'subj_concurrent', assignedClass: 'BSCS · Section A', maxUses: 1 },
      'tok_admin'
    );
    assert.equal(created.status, 201);

    // Concurrent single-use race test
    const [resA, resB] = await Promise.all([
      apiPost(
        srv.baseUrl,
        '/api/teacher-invitations/redeem',
        { invitationCode: created.json.invitationCode, invitationPassword: created.json.invitationPassword },
        'tok_teacher_a'
      ),
      apiPost(
        srv.baseUrl,
        '/api/teacher-invitations/redeem',
        { invitationCode: created.json.invitationCode, invitationPassword: created.json.invitationPassword },
        'tok_teacher_b'
      ),
    ]);

    const statuses = [resA.status, resB.status].sort();
    assert.deepEqual(statuses, [200, 409], 'Exactly one concurrent redemption may succeed');

    const invAfterRace = store.get('subjectInvitations')?.get(created.json.invitation.id);
    assert.equal(invAfterRace?.usedCount, 1);
    assert.equal(invAfterRace?.status, 'claimed');
    assert.equal(store.get('subjectTeacherAssignments')?.size, 1);

    // Brute-force wrong-password rate limiter (12 max attempts default -> 13th returns 429)
    let hit429 = false;
    for (let i = 0; i < 16; i++) {
      const attempt = await apiPost(
        srv.baseUrl,
        '/api/teacher-invitations/verify',
        { invitationCode: created.json.invitationCode, invitationPassword: `wrong_${i}` },
        'tok_teacher_b'
      );
      if (attempt.status === 429) {
        hit429 = true;
        break;
      }
    }
    assert.equal(hit429, true, 'Repeated brute-force password attempts must trigger HTTP 429 RATE_LIMITED');
  } finally {
    await srv.close();
  }
});

test('Scenarios C, D, I, J: Section isolation scoping, switcher state resolution & structural security gates', () => {
  // Multi-section distinction under same subjectId
  const secA: SubjectTeacherAssignment = {
    id: 'sta_phys_a',
    subjectId: 'subj_phys',
    subjectName: 'Applied Physics',
    subjectCode: 'PHY-101',
    assignedClass: 'BSCS · Section A',
    className: 'BSCS',
    sectionName: 'Section A',
    teacherUid: 'uid_teacher_a',
    teacherEmail: 'teacher.a@awkum.edu.pk',
    teacherName: 'Dr. Ayesha',
    assignedBy: ADMIN_CALLER.email,
    status: 'active',
    assignedAt: '2026-11-16T08:00:00.000Z',
  };
  const secB: SubjectTeacherAssignment = {
    id: 'sta_phys_b',
    subjectId: 'subj_phys',
    subjectName: 'Applied Physics',
    subjectCode: 'PHY-101',
    assignedClass: 'BSCS · Section B',
    className: 'BSCS',
    sectionName: 'Section B',
    teacherUid: 'uid_teacher_a',
    teacherEmail: 'teacher.a@awkum.edu.pk',
    teacherName: 'Dr. Ayesha',
    assignedBy: ADMIN_CALLER.email,
    status: 'active',
    assignedAt: '2026-11-16T09:00:00.000Z',
  };

  assert.notEqual(buildAssignmentScopeKey(secA), buildAssignmentScopeKey(secB));
  assert.equal(formatAssignmentDisplayLabel(secA), 'Applied Physics (BSCS - Sec-A)');
  assert.equal(formatAssignmentDisplayLabel(secB), 'Applied Physics (BSCS - Sec-B)');

  // Teacher Class & Section badge formatting across short codes, named shifts, and legacy strings
  assert.equal(formatTeacherClassSectionBadge({ className: 'BSSE', sectionName: 'A' }), 'BSSE - Sec-A');
  assert.equal(formatTeacherClassSectionBadge({ className: 'BSSE', sectionName: 'Section B' }), 'BSSE - Sec-B');
  assert.equal(formatTeacherClassSectionBadge({ className: 'BSSE', sectionName: 'Morning' }), 'BSSE - Morning');
  assert.equal(formatTeacherClassSectionBadge({ assignedClass: 'BSSE 1st — Section B' }), 'BSSE 1st - Sec-B');
  assert.equal(formatTeacherClassSectionBadge({ assignedClass: 'BSCS', sectionName: 'All' }), 'BSCS');

  // Content created in Section A does NOT leak into Section B
  assert.equal(
    isScopedContentMatch(
      { subjectId: 'subj_phys', targetClass: 'BSCS · Section A' },
      secA,
      true
    ),
    true
  );
  assert.equal(
    isScopedContentMatch(
      { subjectId: 'subj_phys', targetClass: 'BSCS · Section A' },
      secB,
      true
    ),
    false
  );

  // Switcher resolution rules (auto-select 1, restore persisted preference, fallback notice on revocation, 0 -> empty)
  assert.equal(resolveSelectedAssignment([], null).selected, null);
  assert.equal(resolveSelectedAssignment([secA], null).selected?.id, 'sta_phys_a');
  assert.equal(resolveSelectedAssignment([secA, secB], 'sta_phys_b').selected?.id, 'sta_phys_b');
  const revokedFallback = resolveSelectedAssignment([secB], 'sta_phys_a', 'sta_phys_a');
  assert.equal(revokedFallback.selected?.id, 'sta_phys_b');
  assert.equal(revokedFallback.wasPreviousRevoked, true);
  assert.equal(getTeacherPreferredAssignmentStorageKey('uid_teacher_a'), 'awkum_teacher_selected_assignment_uid_teacher_a');

  // Invitation expiry & teacher eligibility policy helpers
  const expiredInv: Partial<SubjectInvitation> = {
    status: 'active',
    maxUses: 1,
    usedCount: 0,
    expiresAt: '2026-11-15T00:00:00.000Z',
  };
  assert.equal(computeEffectiveInvitationStatus(expiredInv, Date.parse('2026-11-16T00:00:00.000Z')), 'expired');
  assert.equal(isTeacherEligibleToRedeem({ role: 'student', status: 'active' }, true).eligible, false);
  assert.equal(isTeacherEligibleToRedeem({ role: 'teacher', teacherStatus: 'revoked' }, true).eligible, false);
  assert.equal(isTeacherEligibleToRedeem({ role: 'teacher', teacherStatus: 'active' }, true).eligible, true);

  // Static contract verification across firestore.rules & React Portal UI
  const root = process.cwd();
  const rules = fs.readFileSync(path.join(root, 'firestore.rules'), 'utf8');
  assert.equal(rules.includes('match /invitationRedemptions/{redemptionId}'), true);
  assert.equal(rules.includes("!('invitationPassword' in request.resource.data)"), true);

  const joinView = fs.readFileSync(path.join(root, 'src/components/teacher/JoinAnotherSubjectView.tsx'), 'utf8');
  assert.equal(joinView.includes('Join Another Subject'), true);
  assert.equal(joinView.includes('invitationPassword'), true);

  const contextText = fs.readFileSync(path.join(root, 'src/contexts/TeacherSubjectContext.tsx'), 'utf8');
  assert.equal(contextText.includes('switchVersionRef'), true);
  assert.equal(contextText.includes('getTeacherPreferredAssignmentStorageKey'), true);

  const layoutText = fs.readFileSync(path.join(root, 'src/components/teacher/TeacherLayout.tsx'), 'utf8');
  assert.equal(layoutText.includes('activeAssignments.length > 1'), true);
  assert.equal(layoutText.includes('Currently Managing'), true);
  assert.equal(layoutText.includes('Switch Subject'), true);
  assert.equal((layoutText.match(/<span>Add Another Subject<\/span>/g) || []).length, 1);
  assert.equal(layoutText.includes('No Active Teaching Assignments'), true);
  assert.equal(
    layoutText.includes("Your access to all assigned teaching subjects has been revoked. Please contact your institution&apos;s administration."),
    true
  );

  const dashboardText = fs.readFileSync(path.join(root, 'src/components/teacher/TeacherDashboardView.tsx'), 'utf8');
  assert.equal(dashboardText.includes('Join Another Subject'), false);
  assert.equal(dashboardText.includes('Add Subject'), false);
  assert.equal(dashboardText.includes('onNavigateToJoinSubject'), false);
  assert.equal(dashboardText.includes('totalSubjectsCount > 1'), true);
  assert.equal(dashboardText.includes('{hasMultipleSubjects && ('), true);

  // Verify Firestore security rules enforce per-subject assignment checks on teacher writes
  assert.equal(rules.includes('function isTeacherAssignedToSubject(subjectId, subjectName)'), true);
  assert.equal(rules.includes('match /documents/{documentId}'), true);
  assert.equal(rules.includes('match /assignments/{assignmentId}'), true);
  assert.equal(rules.includes('match /notices/{noticeId}'), true);
  assert.equal(rules.includes('match /announcements/{announcementId}'), true);
  assert.equal(rules.includes("'subjectAccessStatus'"), true);
});

test('Smart Subject Revocation: N-subject fallback, zero-notice partial revoke, conditional zero-assignment notice, idempotency & RBAC', async () => {
  const existingProfileImage = {
    publicId: 'awkum_classhub/profile_images/uid_teacher_a/avatar_1001',
    assetId: 'asset_1001',
    version: 1001,
    format: 'webp',
    bytes: 4096,
    storageProvider: 'cloudinary',
    updatedAt: '2026-11-16T08:00:00.000Z',
  };

  const { store, adapter } = createTransactionalMemoryDb({
    admins: {
      uid_master_admin: { email: ADMIN_CALLER.email, role: 'master_admin', status: 'active' },
    },
    users: {
      uid_master_admin: { uid: 'uid_master_admin', email: ADMIN_CALLER.email, role: 'master_admin', status: 'active' },
      uid_teacher_a: {
        uid: 'uid_teacher_a',
        email: TEACHER_A_CALLER.email,
        name: 'Muhammad Ali',
        role: 'teacher',
        roles: ['teacher'],
        teacherStatus: 'active',
        subjectAccessStatus: 'active',
        status: 'active',
        emailVerified: true,
        profileImage: existingProfileImage,
        assignedSubjects: ['subj_phys', 'subj_math', 'subj_cs'],
        assignedClasses: ['BSCS · Section A'],
      },
      uid_student_1: { uid: 'uid_student_1', email: STUDENT_CALLER.email, name: 'Ali Student', role: 'student', roles: ['student'], status: 'active', emailVerified: true },
    },
    teacherProfiles: {
      uid_teacher_a: {
        uid: 'uid_teacher_a',
        name: 'Muhammad Ali',
        teacherStatus: 'active',
        subjectAccessStatus: 'active',
        profileImage: existingProfileImage,
      },
    },
    subjects: {
      subj_phys: { id: 'subj_phys', name: 'Physics', code: 'PHY-101', assignedClass: 'BSCS · Section A', teacherUid: 'uid_teacher_a', teacherEmail: TEACHER_A_CALLER.email, status: 'Assigned', isArchived: false },
      subj_math: { id: 'subj_math', name: 'Mathematics', code: 'MTH-101', assignedClass: 'BSCS · Section A', teacherUid: 'uid_teacher_a', teacherEmail: TEACHER_A_CALLER.email, status: 'Assigned', isArchived: false },
      subj_cs: { id: 'subj_cs', name: 'Computer Science', code: 'CS-101', assignedClass: 'BSCS · Section A', teacherUid: 'uid_teacher_a', teacherEmail: TEACHER_A_CALLER.email, status: 'Assigned', isArchived: false },
    },
    subjectTeacherAssignments: {
      sta_phys: {
        id: 'sta_phys',
        subjectId: 'subj_phys',
        subjectName: 'Physics',
        subjectCode: 'PHY-101',
        assignedClass: 'BSCS · Section A',
        className: 'BSCS',
        sectionName: 'Section A',
        teacherUid: 'uid_teacher_a',
        teacherEmail: TEACHER_A_CALLER.email,
        teacherName: 'Muhammad Ali',
        assignedBy: ADMIN_CALLER.email,
        status: 'active',
        assignedAt: '2026-11-16T08:00:00.000Z',
      },
      sta_math: {
        id: 'sta_math',
        subjectId: 'subj_math',
        subjectName: 'Mathematics',
        subjectCode: 'MTH-101',
        assignedClass: 'BSCS · Section A',
        className: 'BSCS',
        sectionName: 'Section A',
        teacherUid: 'uid_teacher_a',
        teacherEmail: TEACHER_A_CALLER.email,
        teacherName: 'Muhammad Ali',
        assignedBy: ADMIN_CALLER.email,
        status: 'active',
        assignedAt: '2026-11-16T08:05:00.000Z',
      },
      sta_cs: {
        id: 'sta_cs',
        subjectId: 'subj_cs',
        subjectName: 'Computer Science',
        subjectCode: 'CS-101',
        assignedClass: 'BSCS · Section A',
        className: 'BSCS',
        sectionName: 'Section A',
        teacherUid: 'uid_teacher_a',
        teacherEmail: TEACHER_A_CALLER.email,
        teacherName: 'Muhammad Ali',
        assignedBy: ADMIN_CALLER.email,
        status: 'active',
        assignedAt: '2026-11-16T08:10:00.000Z',
      },
    },
    assignments: {
      asg_phys_1: { id: 'asg_phys_1', subjectId: 'subj_phys', title: 'Mechanics Lab', targetClass: 'BSCS · Section A' },
    },
    documents: {
      doc_phys_1: { id: 'doc_phys_1', subjectId: 'subj_phys', title: 'Lecture 1', targetClass: 'BSCS · Section A' },
    },
  });

  const srv = await startTestServer({
    db: adapter,
    callers: {
      tok_admin: ADMIN_CALLER,
      tok_teacher_a: TEACHER_A_CALLER,
      tok_student: STUDENT_CALLER,
    },
  });

  try {
    // 1. Unauthorized & non-admin callers must be rejected
    const unauthRev = await apiPost(srv.baseUrl, '/api/admin/revoke-subject-assignment', { assignmentId: 'sta_math' });
    assert.equal(unauthRev.status, 401);
    const teacherRev = await apiPost(srv.baseUrl, '/api/admin/revoke-subject-assignment', { assignmentId: 'sta_math' }, 'tok_teacher_a');
    assert.equal(teacherRev.status, 403);
    const studentRev = await apiPost(srv.baseUrl, '/api/admin/revoke-subject-assignment', { assignmentId: 'sta_math' }, 'tok_student');
    assert.equal(studentRev.status, 403);

    // 2. N=3 -> N=2 (Scenario A / Case 3): Teacher is managing Physics; Admin revokes unselected Mathematics
    const revMath = await apiPost(
      srv.baseUrl,
      '/api/admin/revoke-subject-assignment',
      { assignmentId: 'sta_math', reason: 'Schedule adjustment' },
      'tok_admin'
    );
    assert.equal(revMath.status, 200);
    assert.equal(revMath.json.remainingCount, 2);
    assert.equal(revMath.json.teacherStatus, 'active');
    assert.equal(revMath.json.subjectAccessStatus, 'active');
    assert.equal(revMath.json.alreadyRevoked, false);

    // Selected Physics remains active; ZERO notice displayed
    const selAfterMath = resolveSelectedAssignment(revMath.json.remainingAssignments, 'sta_phys', 'sta_phys');
    assert.equal(selAfterMath.selected?.id, 'sta_phys');
    assert.equal(selAfterMath.wasPreviousRevoked, false);
    assert.equal(
      computeRevocationNoticePolicy({
        activeAssignmentsCount: revMath.json.remainingCount,
        isLoading: false,
        hasSyncedOnce: true,
        globalTeacherStatus: revMath.json.teacherStatus,
        subjectAccessStatus: revMath.json.subjectAccessStatus,
        hadActivePreviously: true,
      }),
      'none'
    );

    // 3. Idempotent repeat call on already revoked sta_math does not duplicate audit/history logs
    const historyCountBeforeDup = store.get('subjectRevocationHistory')?.size ?? 0;
    const auditCountBeforeDup = store.get('auditLogs')?.size ?? 0;
    const dupRevMath = await apiPost(
      srv.baseUrl,
      '/api/admin/revoke-subject-assignment',
      { assignmentId: 'sta_math', reason: 'Duplicate retry' },
      'tok_admin'
    );
    assert.equal(dupRevMath.status, 200);
    assert.equal(dupRevMath.json.alreadyRevoked, true);
    assert.equal(dupRevMath.json.remainingCount, 2);
    assert.equal(store.get('subjectRevocationHistory')?.size ?? 0, historyCountBeforeDup);
    assert.equal(store.get('auditLogs')?.size ?? 0, auditCountBeforeDup);

    // Verify revokedByUid is persisted on the revocation record
    const revokedMathDoc = store.get('subjectTeacherAssignments')?.get('sta_math');
    assert.equal(revokedMathDoc?.status, 'revoked');
    assert.equal(revokedMathDoc?.revokedByUid, ADMIN_CALLER.uid);

    // 4. N=2 -> N=1 (Scenario B / Case 2): Teacher is currently managing Physics; Admin revokes Physics
    const revPhys = await apiPost(
      srv.baseUrl,
      '/api/admin/revoke-subject-assignment',
      { assignmentId: 'sta_phys', reason: 'Department reassignment' },
      'tok_admin'
    );
    assert.equal(revPhys.status, 200);
    assert.equal(revPhys.json.remainingCount, 1);
    assert.equal(revPhys.json.teacherStatus, 'active');
    assert.equal(revPhys.json.subjectAccessStatus, 'active');

    // Automatically switches to remaining active Computer Science; STILL zero revocation notice
    const selAfterPhys = resolveSelectedAssignment(revPhys.json.remainingAssignments, 'sta_phys', 'sta_phys');
    assert.equal(selAfterPhys.selected?.id, 'sta_cs');
    assert.equal(selAfterPhys.wasPreviousRevoked, true);
    assert.equal(
      computeRevocationNoticePolicy({
        activeAssignmentsCount: revPhys.json.remainingCount,
        isLoading: false,
        hasSyncedOnce: true,
        globalTeacherStatus: revPhys.json.teacherStatus,
        subjectAccessStatus: revPhys.json.subjectAccessStatus,
        hadActivePreviously: true,
      }),
      'none'
    );

    // 5. N=1 -> N=0 (Scenario C / Case 4): Admin revokes final subject Computer Science
    const revCs = await apiPost(
      srv.baseUrl,
      '/api/admin/revoke-subject-assignment',
      { assignmentId: 'sta_cs', reason: 'Semester concluded' },
      'tok_admin'
    );
    assert.equal(revCs.status, 200);
    assert.equal(revCs.json.remainingCount, 0);
    assert.equal(revCs.json.teacherStatus, 'active');
    assert.equal(revCs.json.subjectAccessStatus, 'revoked');

    // Never infer zero-assignment revocation during loading, unsynced initial render, or sync errors
    assert.equal(
      computeRevocationNoticePolicy({
        activeAssignmentsCount: 0,
        isLoading: true,
        hasSyncedOnce: false,
        globalTeacherStatus: 'active',
        subjectAccessStatus: 'revoked',
        hadActivePreviously: true,
      }),
      'none'
    );
    assert.equal(
      computeRevocationNoticePolicy({
        activeAssignmentsCount: 0,
        isLoading: false,
        hasSyncedOnce: true,
        syncError: 'Network error',
        globalTeacherStatus: 'active',
        subjectAccessStatus: 'revoked',
        hadActivePreviously: true,
      }),
      'none'
    );

    // Once synchronized with 0 active assignments, dedicated all_subjects_revoked state renders
    assert.equal(
      computeRevocationNoticePolicy({
        activeAssignmentsCount: 0,
        isLoading: false,
        hasSyncedOnce: true,
        syncError: null,
        globalTeacherStatus: 'active',
        subjectAccessStatus: 'revoked',
        hadActivePreviously: true,
      }),
      'all_subjects_revoked'
    );

    // Teacher profile image, role: 'teacher', and historical Physics coursework remain completely intact
    const teacherDoc = store.get('users')?.get('uid_teacher_a');
    assert.equal(teacherDoc?.role, 'teacher');
    assert.equal(teacherDoc?.teacherStatus, 'active');
    assert.equal(teacherDoc?.subjectAccessStatus, 'revoked');
    assert.deepEqual(teacherDoc?.profileImage, existingProfileImage);
    assert.equal(store.get('teacherProfiles')?.get('uid_teacher_a')?.teacherStatus, 'active');
    assert.ok(store.get('assignments')?.get('asg_phys_1'));
    assert.ok(store.get('documents')?.get('doc_phys_1'));

    // 6. Newly provisioned teacher awaiting first assignment never sees revocation notice
    assert.equal(
      computeRevocationNoticePolicy({
        activeAssignmentsCount: 0,
        isLoading: false,
        hasSyncedOnce: true,
        globalTeacherStatus: 'active',
        subjectAccessStatus: 'none',
        hadActivePreviously: false,
      }),
      'awaiting_first_assignment'
    );

    // 7. Global role revocation remains completely distinct from subject revocation
    assert.equal(
      computeRevocationNoticePolicy({
        activeAssignmentsCount: 2,
        isLoading: false,
        hasSyncedOnce: true,
        globalTeacherStatus: 'revoked',
        subjectAccessStatus: 'active',
        hadActivePreviously: true,
      }),
      'global_role_revoked'
    );
  } finally {
    await srv.close();
  }
});

test('Regression: Subject creation & invitation generation handle corrupted _methodName, retry lag, unverified Master Admin, HTML fallback, and UI contracts', async () => {
  // 1. Backend /create handles corrupted _methodName sentinel, 1st-read null lag retry, and Master Admin emailVerified: false
  const { store, adapter } = createTransactionalMemoryDb({
    admins: {
      uid_master_admin: { email: ADMIN_CALLER.email, role: 'master_admin', status: 'active' },
    },
    users: {
      uid_master_admin: { uid: 'uid_master_admin', email: ADMIN_CALLER.email, role: 'master_admin', status: 'active' },
    },
    subjects: {
      subj_corrupt_ts: {
        id: 'subj_corrupt_ts',
        name: 'Compiler Construction',
        code: 'CS-412',
        creditHours: 3,
        assignedClass: 'BSCS · Section A',
        status: 'Unassigned',
        isArchived: false,
        updatedAt: { _methodName: 'serverTimestamp' },
      },
    },
  });

  let subjReadCount = 0;
  const wrappedAdapter: TeacherInvitationDbAdapter = {
    ...adapter,
    getDoc: async (col, docId, idToken) => {
      if (col === 'subjects' && docId === 'subj_corrupt_ts') {
        subjReadCount += 1;
        if (subjReadCount === 1) {
          return null; // Simulate brief client-to-REST propagation lag on first read
        }
      }
      return adapter.getDoc(col, docId, idToken);
    },
  };

  const unverifiedAdminCaller: InvitationVerifiedCaller = {
    ...ADMIN_CALLER,
    emailVerified: false,
  };

  const srv = await startTestServer({
    db: wrappedAdapter,
    callers: {
      tok_admin_unverified: unverifiedAdminCaller,
      tok_admin: ADMIN_CALLER,
    },
  });

  try {
    const unverifiedRes = await apiPost(
      srv.baseUrl,
      '/api/teacher-invitations/create',
      { subjectId: 'subj_corrupt_ts', assignedClass: 'BSCS · Section A' },
      'tok_admin_unverified'
    );
    assert.equal(unverifiedRes.status, 403);
    assert.equal(unverifiedRes.json.code, 'EMAIL_NOT_VERIFIED');

    const createRes = await apiPost(
      srv.baseUrl,
      '/api/teacher-invitations/create',
      { subjectId: 'subj_corrupt_ts', assignedClass: 'BSCS · Section A' },
      'tok_admin'
    );
    assert.equal(createRes.status, 201);
    assert.equal(subjReadCount, 2, 'Should retry once after initial null subjectDoc read');
    assert.ok(createRes.json.invitationCode && createRes.json.invitationPassword);

    const updatedSubject = store.get('subjects')?.get('subj_corrupt_ts');
    assert.ok(updatedSubject);
    assert.equal(updatedSubject!.invitationCode, createRes.json.invitationCode);
    assert.equal(typeof updatedSubject!.updatedAt, 'string', 'Corrupted _methodName must be stripped & replaced with ISO string');
  } finally {
    await srv.close();
  }

  // 2. Client generateTeacherInvitation surfaces HTTP status + text/html diagnostic when SPA HTML is returned and DB is unavailable
  const htmlFallbackRes = await generateTeacherInvitation(
    {
      subjectId: 'subj_html_test',
      adminEmail: ADMIN_CALLER.email,
      subjectName: 'Cloud Computing',
      subjectCode: 'CS-450',
    },
    {
      idToken: 'tok_mock',
      firestoreAvailable: false,
      fetchImpl: async () =>
        new Response('<!doctype html><html><body>SPA Fallback</body></html>', {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        }),
    }
  );
  assert.equal(htmlFallbackRes.success, false);
  assert.match(htmlFallbackRes.error || '', /HTTP 200/);
  assert.match(htmlFallbackRes.error || '', /text\/html/);

  // 3. Client generateTeacherInvitation surfaces exact server JSON error on 403/500 without falling back
  const serverJsonErrRes = await generateTeacherInvitation(
    {
      subjectId: 'subj_err_test',
      adminEmail: ADMIN_CALLER.email,
      subjectName: 'Distributed Systems',
      subjectCode: 'CS-460',
    },
    {
      idToken: 'tok_mock',
      firestoreAvailable: true,
      fetchImpl: async () =>
        new Response(JSON.stringify({ error: 'Target subject is archived.', code: 'SUBJECT_NOT_FOUND' }), {
          status: 403,
          headers: { 'content-type': 'application/json' },
        }),
    }
  );
  assert.equal(serverJsonErrRes.success, false);
  assert.equal(serverJsonErrRes.error, 'Target subject is archived.');

  // 4. Static contract assertions for hierarchical SubjectsManagementView, subjectService, and server.ts
  const root = process.cwd();
  const subjectsViewText = fs.readFileSync(path.join(root, 'src/components/admin/SubjectsManagementView.tsx'), 'utf8');
  assert.equal(subjectsViewText.includes('generateOrGetSubjectInvitation'), false);
  assert.equal(subjectsViewText.includes('createSectionOffering'), true);
  assert.equal(subjectsViewText.includes('generateTeacherInvitation'), true);
  assert.equal(subjectsViewText.includes('Generate Invite Code'), true);
  assert.equal(subjectsViewText.includes('Regenerate'), true);

  const subjectServiceText = fs.readFileSync(path.join(root, 'src/lib/subjectService.ts'), 'utf8');
  assert.equal(subjectServiceText.includes('val instanceof FieldValue'), true);
  assert.equal(subjectServiceText.includes("'_methodName' in val"), true);
  assert.equal(subjectServiceText.includes('invitationError?: string'), true);

  const serverText = fs.readFileSync(path.join(root, 'server.ts'), 'utf8');
  assert.equal(serverText.replace(/\r\n/g, '\n').includes('? { arrayValue: { values: encodedValues } }\n      : { arrayValue: {} };'), true);
});

test('Regression: Claiming 2nd subject preserves existing teacher profile photo, legacy user fields, teacherAssignments panelType, and satisfies firestore.rules', async () => {
  const existingAvatar = {
    publicId: 'awkum_classhub/profile_images/uid_teacher_a/avatar_17000001',
    assetId: 'asset_a1',
    version: 17000001,
    format: 'webp',
    bytes: 8192,
    storageProvider: 'cloudinary',
    updatedAt: '2026-11-16T09:00:00.000Z',
  };

  const teacherEmailSlug = TEACHER_A_CALLER.email.replace(/[@.]/g, '_');

  const { store, adapter } = createTransactionalMemoryDb({
    admins: {
      uid_master_admin: { email: ADMIN_CALLER.email, role: 'master_admin', status: 'active' },
    },
    users: {
      uid_master_admin: { uid: 'uid_master_admin', email: ADMIN_CALLER.email, role: 'master_admin', status: 'active' },
      // Legacy/minimal existing teacher doc missing isCR/crStatus/roles and with prior subjectAccessStatus: 'revoked'
      uid_teacher_a: {
        uid: 'uid_teacher_a',
        email: TEACHER_A_CALLER.email,
        name: 'Dr. Ayesha',
        role: 'teacher',
        teacherStatus: 'active',
        subjectAccessStatus: 'revoked',
        emailVerified: true,
        assignedSubjects: ['Operating Systems'],
        assignedClasses: ['BSCS · Section A'],
        profileImage: existingAvatar,
      },
    },
    teacherProfiles: {
      uid_teacher_a: {
        uid: 'uid_teacher_a',
        name: 'Dr. Ayesha',
        department: 'Department of Computer Science & Software Engineering',
        teacherStatus: 'active',
        profileImage: existingAvatar,
        updatedAt: '2026-11-16T09:00:00.000Z',
      },
    },
    teacherAssignments: {
      [`teacher_${teacherEmailSlug}`]: {
        id: `teacher_${teacherEmailSlug}`,
        uid: 'uid_teacher_a',
        email: TEACHER_A_CALLER.email,
        name: 'Dr. Ayesha',
        panelType: 'teacher',
        assignedSubjects: ['Operating Systems'],
        assignedClass: 'BSCS · Section A',
        status: 'active',
        grantedAt: '2026-11-15T10:00:00.000Z',
        grantedBy: ADMIN_CALLER.email,
      },
    },
    subjects: {
      subj_ai_2nd: {
        id: 'subj_ai_2nd',
        name: 'Artificial Intelligence',
        code: 'CS-401',
        assignedClass: 'BSAI · Section A',
        creditHours: 3,
        status: 'Unassigned',
        isArchived: false,
      },
    },
  });

  const srv = await startTestServer({
    db: adapter,
    callers: {
      tok_admin: ADMIN_CALLER,
      tok_teacher_a: TEACHER_A_CALLER,
    },
  });

  try {
    const invCreate = await apiPost(
      srv.baseUrl,
      '/api/teacher-invitations/create',
      { subjectId: 'subj_ai_2nd', assignedClass: 'BSAI · Section A', maxUses: 1 },
      'tok_admin'
    );
    assert.equal(invCreate.status, 201);

    const redeemRes = await apiPost(
      srv.baseUrl,
      '/api/teacher-invitations/redeem',
      {
        invitationCode: invCreate.json.invitationCode,
        invitationPassword: invCreate.json.invitationPassword,
      },
      'tok_teacher_a'
    );
    assert.equal(redeemRes.status, 200);
    assert.equal(redeemRes.json.assignment.subjectId, 'subj_ai_2nd');

    const newAssignmentId = redeemRes.json.assignment.id;

    // 1. teacherProfiles keeps schema compliant (no forbidden extra keys, preserves existing profileImage)
    const tp = store.get('teacherProfiles')?.get('uid_teacher_a');
    assert.ok(tp);
    assert.equal('subjectAccessStatus' in tp!, false);
    assert.deepEqual(tp!.profileImage, existingAvatar);

    // 2. teacherAssignments preserves panelType: 'teacher', appends 2nd subject & sets lastAssignmentId
    const ta = store.get('teacherAssignments')?.get(`teacher_${teacherEmailSlug}`);
    assert.ok(ta);
    assert.equal(ta!.panelType, 'teacher');
    assert.equal(ta!.lastAssignmentId, newAssignmentId);
    assert.equal(ta!.subjectAccessStatus, 'active');
    assert.equal(ta!.assignedSubjects.includes('Operating Systems'), true);
    assert.equal(ta!.assignedSubjects.includes('Artificial Intelligence'), true);

    // 3. users/{uid} restores subjectAccessStatus: 'active' without injecting unexpected keys like isCR/crStatus
    const uDoc = store.get('users')?.get('uid_teacher_a');
    assert.ok(uDoc);
    assert.equal(uDoc!.subjectAccessStatus, 'active');
    assert.equal(uDoc!.lastAssignmentId, newAssignmentId);
    assert.equal('isCR' in uDoc!, false);
    assert.equal('crStatus' in uDoc!, false);
    assert.deepEqual(uDoc!.profileImage, existingAvatar);

    // 4. Verify firestore.rules contains all required 2nd-subject protections & rules
    const rulesText = fs.readFileSync(path.join(process.cwd(), 'firestore.rules'), 'utf8');
    const taSection = rulesText.slice(
      rulesText.indexOf('match /teacherAssignments/{assignmentId}'),
      rulesText.indexOf('match /subjectTeacherAssignments/{assignmentId}')
    );
    assert.equal(taSection.includes('allow update: if isAdmin() || ('), true);
    assert.equal(taSection.includes("request.resource.data.get('lastAssignmentId', '') != ''"), true);
    assert.equal(
      taSection.includes("request.resource.data.get('assignedSubjects', []).hasAll(resource.data.get('assignedSubjects', []))"),
      true
    );

    const tpSection = rulesText.slice(
      rulesText.indexOf('match /teacherProfiles/{teacherUid}'),
      rulesText.indexOf('match /attendanceSessions/{sessionId}')
    );
    assert.equal(
      tpSection.includes("!request.resource.data.diff(resource.data).affectedKeys().hasAny(['profileImage'])"),
      true
    );

    const subjSection = rulesText.slice(
      rulesText.indexOf('match /subjects/{subjectId}'),
      rulesText.indexOf('match /documents/{documentId}')
    );
    assert.equal(subjSection.includes("'invitationId'"), true);
  } finally {
    await srv.close();
  }
});

test('Multi-Subject Admin Visibility (1st, 2nd, 3rd subjects across classes/sections) & Self-Healing Reconciliation', async () => {
  const teacherEmailSlug = TEACHER_A_CALLER.email.replace(/[@.]/g, '_');
  const unverifiedTeacherA: InvitationVerifiedCaller = {
    ...TEACHER_A_CALLER,
    emailVerified: false,
    idToken: 'tok_teacher_a_unverified',
  };

  const { store, adapter } = createTransactionalMemoryDb({
    admins: {
      uid_master_admin: { email: ADMIN_CALLER.email, role: 'master_admin', status: 'active' },
    },
    users: {
      uid_master_admin: { uid: 'uid_master_admin', email: ADMIN_CALLER.email, role: 'master_admin', status: 'active' },
    },
    subjects: {
      off_bsse_a_pf: {
        id: 'off_bsse_a_pf',
        name: 'Programming Fundamentals',
        code: 'CS-101',
        classId: 'cls_bsse',
        className: 'BSSE',
        sectionId: 'sec_bsse_a',
        sectionName: 'A',
        assignedClass: 'BSSE · Section A',
        creditHours: 4,
        status: 'Unassigned',
        isArchived: false,
      },
      off_bsse_b_pf: {
        id: 'off_bsse_b_pf',
        name: 'Programming Fundamentals',
        code: 'CS-101',
        classId: 'cls_bsse',
        className: 'BSSE',
        sectionId: 'sec_bsse_b',
        sectionName: 'B',
        assignedClass: 'BSSE · Section B',
        creditHours: 4,
        status: 'Unassigned',
        isArchived: false,
      },
      off_bscs_a_ds: {
        id: 'off_bscs_a_ds',
        name: 'Data Structures',
        code: 'CS-202',
        classId: 'cls_bscs',
        className: 'BSCS',
        sectionId: 'sec_bscs_a',
        sectionName: 'A',
        assignedClass: 'BSCS · Section A',
        creditHours: 3,
        status: 'Unassigned',
        isArchived: false,
      },
    },
  });

  const srv = await startTestServer({
    db: adapter,
    callers: {
      tok_admin: ADMIN_CALLER,
      tok_teacher_a_unverified: unverifiedTeacherA,
      tok_teacher_a: TEACHER_A_CALLER,
    },
  });

  try {
    // Admin creates invitations for 3 offerings across different classes & sections
    const inv1 = await apiPost(
      srv.baseUrl,
      '/api/teacher-invitations/create',
      { subjectId: 'off_bsse_a_pf', assignedClass: 'BSSE · Section A', maxUses: 1 },
      'tok_admin'
    );
    const inv2 = await apiPost(
      srv.baseUrl,
      '/api/teacher-invitations/create',
      { subjectId: 'off_bsse_b_pf', assignedClass: 'BSSE · Section B', maxUses: 1 },
      'tok_admin'
    );
    const inv3 = await apiPost(
      srv.baseUrl,
      '/api/teacher-invitations/create',
      { subjectId: 'off_bscs_a_ds', assignedClass: 'BSCS · Section A', maxUses: 1 },
      'tok_admin'
    );
    assert.equal(inv1.status, 201);
    assert.equal(inv2.status, 201);
    assert.equal(inv3.status, 201);

    // 1st Subject: Registration screen reserve -> email verified -> complete-registration
    const res1 = await apiPost(
      srv.baseUrl,
      '/api/teacher-invitations/reserve',
      {
        invitationCode: inv1.json.invitationCode,
        invitationPassword: inv1.json.invitationPassword,
        teacherName: 'Dr. Ayesha Khan',
      },
      'tok_teacher_a_unverified'
    );
    assert.equal(res1.status, 200);

    const comp1 = await apiPost(
      srv.baseUrl,
      '/api/teacher-invitations/complete-registration',
      { invitationId: inv1.json.invitation.id },
      'tok_teacher_a'
    );
    assert.equal(comp1.status, 200);
    assert.equal(comp1.json.assignment.subjectId, 'off_bsse_a_pf');

    // 2nd Subject: Registration screen path for already-verified teacher (/claim)
    const claim2 = await apiPost(
      srv.baseUrl,
      '/api/teacher-invitations/claim',
      {
        invitationCode: inv2.json.invitationCode,
        invitationPassword: inv2.json.invitationPassword,
        teacherName: 'Dr. Ayesha Khan',
      },
      'tok_teacher_a'
    );
    assert.equal(claim2.status, 200);
    assert.equal(claim2.json.assignment.subjectId, 'off_bsse_b_pf');

    // 3rd Subject: Inside Teacher Portal "Join Another Subject" (/redeem)
    const redeem3 = await apiPost(
      srv.baseUrl,
      '/api/teacher-invitations/redeem',
      {
        invitationCode: inv3.json.invitationCode,
        invitationPassword: inv3.json.invitationPassword,
      },
      'tok_teacher_a'
    );
    assert.equal(redeem3.status, 200);
    assert.equal(redeem3.json.assignment.subjectId, 'off_bscs_a_ds');

    // Verify all 3 subject documents in Firestore updated cleanly with teacher details
    for (const sid of ['off_bsse_a_pf', 'off_bsse_b_pf', 'off_bscs_a_ds']) {
      const sDoc = store.get('subjects')?.get(sid);
      assert.ok(sDoc, `Expected subject ${sid} to exist`);
      assert.equal(sDoc!.status, 'Assigned');
      assert.equal(sDoc!.assignedTeacher, 'Dr. Ayesha Khan');
      assert.equal(sDoc!.teacherUid, TEACHER_A_CALLER.uid);
      assert.equal(sDoc!.teacherEmail, TEACHER_A_CALLER.email);
      assert.ok(sDoc!.assignmentId);
    }

    // Verify users/{uid} and teacherAssignments summary include all 3 subjects
    const userDoc = store.get('users')?.get(TEACHER_A_CALLER.uid);
    assert.ok(userDoc);
    assert.equal(userDoc!.assignedSubjects.includes('off_bsse_a_pf'), true);
    assert.equal(userDoc!.assignedSubjects.includes('off_bsse_b_pf'), true);
    assert.equal(userDoc!.assignedSubjects.includes('off_bscs_a_ds'), true);

    const taDoc = store.get('teacherAssignments')?.get(`teacher_${teacherEmailSlug}`);
    assert.ok(taDoc);
    assert.equal(taDoc!.assignedSubjects.includes('off_bsse_a_pf'), true);
    assert.equal(taDoc!.assignedSubjects.includes('off_bsse_b_pf'), true);
    assert.equal(taDoc!.assignedSubjects.includes('off_bscs_a_ds'), true);

    // Verify Admin Panel reconciliation & self-healing even when a 2nd/3rd subject card's denormalized fields are stale
    const allSubjects = Array.from(store.get('subjects')!.values()) as any[];
    const allActiveAssignments = Array.from(store.get('subjectTeacherAssignments')!.values()) as SubjectTeacherAssignment[];
    assert.equal(allActiveAssignments.length, 3);

    const subjectsWithStaleSecond = allSubjects.map((s) =>
      s.id === 'off_bsse_b_pf'
        ? { ...s, assignedTeacher: null, teacherUid: null, teacherEmail: null, status: 'Unassigned' }
        : s
    );

    const reconciled = reconcileSubjectsWithActiveAssignments(subjectsWithStaleSecond, allActiveAssignments);
    assert.equal(reconciled.length, 3);
    for (const r of reconciled) {
      assert.equal(r.isAssigned, true, `Subject ${r.id} must reconcile as Assigned`);
      assert.equal(r.status, 'Assigned');
      assert.equal(r.assignedTeacher, 'Dr. Ayesha Khan');
      assert.equal(r.teacherEmail, TEACHER_A_CALLER.email);
      assert.equal(r.primaryTeacherSubjectCount, 3, `Expected multi-subject count 3 on ${r.id}`);
    }

    // Verify Teacher Summary View aggregation
    const summaries = buildTeacherWorkloadSummaries(subjectsWithStaleSecond, allActiveAssignments);
    assert.equal(summaries.length, 1);
    assert.equal(summaries[0].teacherName, 'Dr. Ayesha Khan');
    assert.equal(summaries[0].teacherEmail, TEACHER_A_CALLER.email);
    assert.equal(summaries[0].subjectCount, 3);
    assert.deepEqual(
      summaries[0].subjects.map((s) => s.subjectId).sort(),
      ['off_bscs_a_ds', 'off_bsse_a_pf', 'off_bsse_b_pf']
    );
  } finally {
    await srv.close();
  }
});

test('Strict Cross-Section Content Isolation (Identical Course Code/Name in Section A vs Section B) & UI/Service Contracts', () => {
  const secATarget: SubjectTeacherAssignment = {
    id: 'sta_bsse_a_pf',
    subjectId: 'off_bsse_a_pf',
    subjectName: 'Programming Fundamentals',
    subjectCode: 'CS-101',
    classId: 'cls_bsse',
    className: 'BSSE',
    sectionId: 'sec_bsse_a',
    sectionName: 'A',
    assignedClass: 'BSSE · Section A',
    teacherUid: 'uid_teacher_a',
    teacherEmail: 'teacher.a@awkum.edu.pk',
    teacherName: 'Dr. Ayesha Khan',
    assignedBy: ADMIN_CALLER.email,
    status: 'active',
    assignedAt: '2026-11-21T08:00:00.000Z',
  };

  const secBTarget: SubjectTeacherAssignment = {
    ...secATarget,
    id: 'sta_bsse_b_pf',
    subjectId: 'off_bsse_b_pf',
    sectionId: 'sec_bsse_b',
    sectionName: 'B',
    assignedClass: 'BSSE · Section B',
    assignedAt: '2026-11-21T09:00:00.000Z',
  };

  // Items published by teacher after switching to BSSE Section B
  const secBDocument = {
    subjectId: 'off_bsse_b_pf',
    subjectName: 'Programming Fundamentals',
    subjectCode: 'CS-101',
    assignmentId: 'sta_bsse_b_pf',
    classId: 'cls_bsse',
    className: 'BSSE',
    sectionId: 'sec_bsse_b',
    sectionName: 'B',
    targetClass: 'BSSE · Section B',
  };

  const secBAssignment = {
    subjectId: 'off_bsse_b_pf',
    subjectName: 'Programming Fundamentals',
    subjectCode: 'CS-101',
    assignmentId: 'sta_bsse_b_pf',
    classId: 'cls_bsse',
    className: 'BSSE',
    sectionId: 'sec_bsse_b',
    sectionName: 'B',
    targetClass: 'BSSE · Section B',
  };

  const secBNotice = {
    targetSubjectId: 'off_bsse_b_pf',
    targetSubjectName: 'Programming Fundamentals',
    subjectCode: 'CS-101',
    assignmentId: 'sta_bsse_b_pf',
    classId: 'cls_bsse',
    className: 'BSSE',
    sectionId: 'sec_bsse_b',
    sectionName: 'B',
    targetClass: 'BSSE · Section B',
    scope: 'subject',
  };

  const legacySecBDoc = {
    subjectId: 'CS-101',
    subjectName: 'Programming Fundamentals',
    targetClass: 'BSSE · Section B',
  };

  const institutionNotice = {
    scope: 'institution',
    targetAudience: 'all',
    targetClass: 'All Classes',
  };

  // 1. Teacher Portal strict filtering across Section A vs Section B
  assert.equal(isScopedContentMatch(secBDocument, secBTarget, true), true);
  assert.equal(isScopedContentMatch(secBDocument, secATarget, true), false);
  assert.equal(isScopedContentMatch(secBAssignment, secBTarget, true), true);
  assert.equal(isScopedContentMatch(secBAssignment, secATarget, true), false);
  assert.equal(isScopedContentMatch(secBNotice, secBTarget, true), true);
  assert.equal(isScopedContentMatch(secBNotice, secATarget, true), false);
  assert.equal(isScopedContentMatch(legacySecBDoc, secBTarget, true), true);
  assert.equal(isScopedContentMatch(legacySecBDoc, secATarget, true), false);

  // 2. Student Portal strict isolation: Section A student vs Section B student (both enrolled in CS-101)
  const studentAScope = {
    classId: 'cls_bsse',
    className: 'BSSE',
    sectionId: 'sec_bsse_a',
    sectionName: 'A',
    assignedClass: 'BSSE · Section A',
  };
  const studentASubjects = [
    {
      id: 'off_bsse_a_pf',
      name: 'Programming Fundamentals',
      fullName: 'Programming Fundamentals',
      code: 'CS-101',
      ...studentAScope,
    },
  ];

  const studentBScope = {
    classId: 'cls_bsse',
    className: 'BSSE',
    sectionId: 'sec_bsse_b',
    sectionName: 'B',
    assignedClass: 'BSSE · Section B',
  };
  const studentBSubjects = [
    {
      id: 'off_bsse_b_pf',
      name: 'Programming Fundamentals',
      fullName: 'Programming Fundamentals',
      code: 'CS-101',
      ...studentBScope,
    },
  ];

  // Section B student receives Section B content
  assert.equal(doesStudentContentBelongToSection(secBDocument, studentBSubjects, studentBScope), true);
  assert.equal(doesStudentContentBelongToSection(secBAssignment, studentBSubjects, studentBScope), true);
  assert.equal(doesStudentContentBelongToSection(secBNotice, studentBSubjects, studentBScope, { allowInstitutionWide: true }), true);
  assert.equal(doesStudentContentMatchSubject(secBDocument, studentBSubjects[0], studentBScope), true);

  // Section A student MUST NOT see Section B document, assignment, notice, or legacy Section B doc
  assert.equal(doesStudentContentBelongToSection(secBDocument, studentASubjects, studentAScope), false);
  assert.equal(doesStudentContentBelongToSection(secBAssignment, studentASubjects, studentAScope), false);
  assert.equal(doesStudentContentBelongToSection(secBNotice, studentASubjects, studentAScope, { allowInstitutionWide: true }), false);
  assert.equal(doesStudentContentBelongToSection(legacySecBDoc, studentASubjects, studentAScope), false);
  assert.equal(doesStudentContentMatchSubject(secBDocument, studentASubjects[0], studentAScope), false);
  assert.equal(doesStudentContentMatchSubject(legacySecBDoc, studentASubjects[0], studentAScope), false);

  // Institution-wide notices remain visible to both sections
  assert.equal(doesStudentContentBelongToSection(institutionNotice, studentASubjects, studentAScope, { allowInstitutionWide: true }), true);
  assert.equal(doesStudentContentBelongToSection(institutionNotice, studentBSubjects, studentBScope, { allowInstitutionWide: true }), true);

  // 3. Static contract assertions across teacher services, forms, Admin views, Student views, and firestore.rules
  const root = process.cwd();
  const teacherSvcText = fs.readFileSync(path.join(root, 'src/lib/teacherService.ts'), 'utf8');
  assert.equal(teacherSvcText.includes("'BSSE 1A'"), false, 'Hardcoded BSSE 1A fallback must be removed');
  assert.equal(teacherSvcText.includes('isScopedContentMatch'), true);

  for (const formPath of [
    'src/components/teacher/TeacherDocumentsView.tsx',
    'src/components/teacher/TeacherAssignmentsView.tsx',
  ]) {
    const text = fs.readFileSync(path.join(root, formPath), 'utf8');
    assert.equal(text.includes('formatTeacherClassSectionBadge'), true, `${formPath} must display active Class & Section badge`);
  }

  for (const adminPath of [
    'src/components/admin/SubjectsManagementView.tsx',
    'src/components/admin/TeacherAssignmentsView.tsx',
    'src/components/admin/UserManagementView.tsx',
  ]) {
    const text = fs.readFileSync(path.join(root, adminPath), 'utf8');
    assert.equal(
      text.includes('subscribeToAllActiveSubjectAssignments') ||
        text.includes('subscribeToAllSubjectAssignments'),
      true,
      `${adminPath} must subscribe to subject assignments`
    );
    assert.equal(text.includes('buildTeacherWorkloadSummaries'), true, `${adminPath} must compute teacher workload summaries`);
  }

  const appText = fs.readFileSync(path.join(root, 'src/App.tsx'), 'utf8');
  assert.equal(appText.includes('doesStudentContentBelongToSection'), true);

  const rulesText = fs.readFileSync(path.join(root, 'firestore.rules'), 'utf8');
  assert.equal(rulesText.includes("request.resource.data.get('teacherEmail', '').lower() == request.auth.token.email.lower()"), true);
  assert.equal(rulesText.includes("resource.data.get('email', '').lower() == request.auth.token.email.lower()"), true);
});




