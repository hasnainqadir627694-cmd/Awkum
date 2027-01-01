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
  deriveOfferingAssignmentLifecycleState,
  doesOfferingBelongToClassSection,
} from '../multiSubjectTeachingPolicy';
import type { SubjectInvitation, SubjectTeacherAssignment } from '../../data/adminData';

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
        const txCtx: AcademicStructureTxContext & TeacherInvitationTxContext = {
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

// ---------------------------------------------------------------------------
// Test 1: Pure Policy — Offering Class/Section Isolation & 6-State Lifecycle
// ---------------------------------------------------------------------------
test('doesOfferingBelongToClassSection strictly isolates identical PF100 offerings across BSSE Section A and Section B', () => {
  const offeringSecA = {
    id: 'off_secA_pf100',
    classId: 'cls_bsse',
    sectionId: 'sec_a',
    status: 'Unassigned' as const,
    offeringStatus: 'active' as const,
    isArchived: false,
  };
  const offeringSecB = {
    id: 'off_secB_pf100',
    classId: 'cls_bsse',
    sectionId: 'sec_b',
    status: 'Unassigned' as const,
    offeringStatus: 'active' as const,
    isArchived: false,
  };
  const archivedOfferingSecB = {
    id: 'off_secB_pf100_old',
    classId: 'cls_bsse',
    sectionId: 'sec_b',
    status: 'Archived' as const,
    offeringStatus: 'archived' as const,
    isArchived: true,
  };

  assert.equal(doesOfferingBelongToClassSection(offeringSecB, 'cls_bsse', 'sec_b'), true);
  assert.equal(doesOfferingBelongToClassSection(offeringSecA, 'cls_bsse', 'sec_b'), false);
  assert.equal(doesOfferingBelongToClassSection(offeringSecB, 'cls_bscs', 'sec_b'), false);
  assert.equal(doesOfferingBelongToClassSection(archivedOfferingSecB, 'cls_bsse', 'sec_b'), false);
});

test('deriveOfferingAssignmentLifecycleState accurately resolves all 6 lifecycle states plus unassigned', () => {
  const nowMs = Date.UTC(2026, 10, 24, 12, 0, 0);
  const offeringId = 'off_bsse_b_pf100';

  const baseInv: SubjectInvitation = {
    id: 'inv_1',
    subjectId: offeringId,
    sectionSubjectOfferingId: offeringId,
    subjectName: 'Programming Fundamentals',
    subjectCode: 'PF100',
    invitationCode: 'PF10-ABCD12',
    status: 'active',
    maxUses: 1,
    usedCount: 0,
    createdAt: new Date(nowMs - 60_000).toISOString(),
    createdBy: ADMIN_CALLER.email,
  };

  const baseAsg: SubjectTeacherAssignment = {
    id: 'sta_1',
    subjectId: offeringId,
    sectionSubjectOfferingId: offeringId,
    subjectName: 'Programming Fundamentals',
    subjectCode: 'PF100',
    classId: 'cls_bsse',
    className: 'BSSE',
    sectionId: 'sec_b',
    sectionName: 'B',
    teacherUid: 'teacher-1',
    teacherEmail: 'dr.asim@gmail.com',
    teacherName: 'Dr. Muhammad Asim',
    teacherWhatsappNumber: '+923001234567',
    status: 'active',
    assignedBy: ADMIN_CALLER.email,
    assignedAt: new Date(nowMs - 30_000).toISOString(),
  };

  // 0. Unassigned
  assert.equal(
    deriveOfferingAssignmentLifecycleState({
      offeringId,
      activeAssignments: [],
      revokedAssignments: [],
      invitations: [],
      nowMs,
    }).status,
    'unassigned'
  );

  // 1. Invitation Generated
  assert.equal(
    deriveOfferingAssignmentLifecycleState({
      offeringId,
      activeAssignments: [],
      revokedAssignments: [],
      invitations: [baseInv],
      nowMs,
    }).label,
    'Invitation Generated'
  );

  // 2. Awaiting Registration (reserved pending email verification)
  assert.equal(
    deriveOfferingAssignmentLifecycleState({
      offeringId,
      activeAssignments: [],
      revokedAssignments: [],
      invitations: [{ ...baseInv, status: 'reserved', reservedForEmail: 'dr.asim@gmail.com' }],
      nowMs,
    }).label,
    'Awaiting Registration'
  );

  // 3. Teacher Assigned (authoritative active assignment)
  assert.equal(
    deriveOfferingAssignmentLifecycleState({
      offeringId,
      activeAssignments: [baseAsg],
      revokedAssignments: [],
      invitations: [{ ...baseInv, status: 'claimed', usedCount: 1 }],
      nowMs,
    }).label,
    'Teacher Assigned'
  );

  // 4. Invitation Expired
  assert.equal(
    deriveOfferingAssignmentLifecycleState({
      offeringId,
      activeAssignments: [],
      revokedAssignments: [],
      invitations: [{ ...baseInv, expiresAt: new Date(nowMs - 10_000).toISOString() }],
      nowMs,
    }).label,
    'Invitation Expired'
  );

  // 5. Invitation Revoked
  assert.equal(
    deriveOfferingAssignmentLifecycleState({
      offeringId,
      activeAssignments: [],
      revokedAssignments: [],
      invitations: [{ ...baseInv, status: 'revoked', revokedAt: new Date(nowMs - 5_000).toISOString() }],
      nowMs,
    }).label,
    'Invitation Revoked'
  );

  // 6. Assignment Revoked
  assert.equal(
    deriveOfferingAssignmentLifecycleState({
      offeringId,
      activeAssignments: [],
      revokedAssignments: [
        { ...baseAsg, status: 'revoked', revokedAt: new Date(nowMs - 2_000).toISOString() },
      ],
      invitations: [{ ...baseInv, status: 'claimed', usedCount: 1 }],
      nowMs,
    }).label,
    'Assignment Revoked'
  );
});

// ---------------------------------------------------------------------------
// Test 2: Full End-to-End Class -> Section -> Offering Teacher Assignment Workflow
// ---------------------------------------------------------------------------
test('End-to-end BSSE Section A vs Section B PF100 credentials, WhatsApp persistence, scope validation, invitation vs assignment revocation isolation', async () => {
  let fakeNow = Date.UTC(2026, 10, 24, 10, 0, 0);
  const { store, adapter } = createSharedTransactionalDb();

  const teacherUnverified: AcademicVerifiedCaller = {
    uid: 'uid_teacher_asim',
    email: 'dr.asim.pf@gmail.com',
    emailVerified: false,
    idToken: 'asim-unverified',
  };
  const teacherVerified: AcademicVerifiedCaller = {
    ...teacherUnverified,
    emailVerified: true,
    idToken: 'asim-verified',
  };
  const secondTeacher: AcademicVerifiedCaller = {
    uid: 'uid_teacher_sara',
    email: 'prof.sara@gmail.com',
    emailVerified: true,
    idToken: 'sara-verified',
  };

  const srv = await startTestServer({
    db: adapter,
    callers: {
      'admin-token': ADMIN_CALLER,
      'asim-unverified': teacherUnverified,
      'asim-verified': teacherVerified,
      'sara-verified': secondTeacher,
    },
    nowMs: () => fakeNow,
  });

  try {
    // Step 1: Create BSSE class, Section A, Section B, and PF100 offerings in both sections
    const clsRes = await apiReq(
      srv.baseUrl,
      'POST',
      '/api/academic/admin/classes',
      { name: 'BSSE', academicSession: 'Fall 2026', status: 'Active', registrationStatus: 'open' },
      'admin-token'
    );
    assert.equal(clsRes.status, 201);
    const classId = clsRes.json.academicClass.id;

    const secARes = await apiReq(
      srv.baseUrl,
      'POST',
      '/api/academic/admin/sections',
      { classId, name: 'A', status: 'Active', registrationStatus: 'open' },
      'admin-token'
    );
    const secBRes = await apiReq(
      srv.baseUrl,
      'POST',
      '/api/academic/admin/sections',
      { classId, name: 'B', status: 'Active', registrationStatus: 'open' },
      'admin-token'
    );
    assert.equal(secARes.status, 201);
    assert.equal(secBRes.status, 201);
    const secAId = secARes.json.section.id;
    const secBId = secBRes.json.section.id;

    const offARes = await apiReq(
      srv.baseUrl,
      'POST',
      '/api/academic/admin/offerings',
      { classId, sectionId: secAId, customName: 'Programming Fundamentals', customCode: 'PF100', creditHours: 4 },
      'admin-token'
    );
    const offBRes = await apiReq(
      srv.baseUrl,
      'POST',
      '/api/academic/admin/offerings',
      { classId, sectionId: secBId, customName: 'Programming Fundamentals', customCode: 'PF100', creditHours: 4 },
      'admin-token'
    );
    assert.equal(offARes.status, 201);
    assert.equal(offBRes.status, 201);
    const offeringAId = offARes.json.offering.id;
    const offeringBId = offBRes.json.offering.id;
    assert.notEqual(offeringAId, offeringBId);

    // Step 2: Reject cross-section spoofing (offering B claimed under section A)
    const spoofRes = await apiReq(
      srv.baseUrl,
      'POST',
      '/api/teacher-invitations/create',
      {
        subjectId: offeringBId,
        sectionSubjectOfferingId: offeringBId,
        classId,
        sectionId: secAId,
        maxUses: 1,
      },
      'admin-token'
    );
    assert.equal(spoofRes.status, 409);
    assert.equal(spoofRes.json.code, 'OFFERING_SCOPE_MISMATCH');

    // Step 3: Generate independent credentials for BSSE Section A PF100 and BSSE Section B PF100
    const invARes = await apiReq(
      srv.baseUrl,
      'POST',
      '/api/teacher-invitations/create',
      {
        subjectId: offeringAId,
        sectionSubjectOfferingId: offeringAId,
        classId,
        sectionId: secAId,
        maxUses: 1,
        expiresAt: new Date(fakeNow + 24 * 60 * 60 * 1000).toISOString(),
      },
      'admin-token'
    );
    const invB1Res = await apiReq(
      srv.baseUrl,
      'POST',
      '/api/teacher-invitations/create',
      {
        subjectId: offeringBId,
        sectionSubjectOfferingId: offeringBId,
        classId,
        sectionId: secBId,
        maxUses: 1,
        expiresAt: new Date(fakeNow + 24 * 60 * 60 * 1000).toISOString(),
      },
      'admin-token'
    );
    assert.equal(invARes.status, 201);
    assert.equal(invB1Res.status, 201);
    assert.notEqual(invARes.json.invitationCode, invB1Res.json.invitationCode);
    assert.notEqual(invARes.json.invitationPassword, invB1Res.json.invitationPassword);

    // Verify plaintext password is NEVER persisted in Firestore and salted scrypt hash IS stored
    const persistedInvB1 = store.get('subjectInvitations')?.get(invB1Res.json.invitation.id);
    assert.ok(persistedInvB1);
    assert.equal(persistedInvB1.invitationPassword, undefined);
    assert.ok(String(persistedInvB1.invitationPasswordHash || '').startsWith('scrypt$'));
    assert.equal(persistedInvB1.sectionSubjectOfferingId, offeringBId);

    // Step 4: Regenerate credentials for Section B with revokePreviousUnused: true
    const invB2Res = await apiReq(
      srv.baseUrl,
      'POST',
      '/api/teacher-invitations/create',
      {
        subjectId: offeringBId,
        sectionSubjectOfferingId: offeringBId,
        classId,
        sectionId: secBId,
        maxUses: 1,
        expiresAt: new Date(fakeNow + 24 * 60 * 60 * 1000).toISOString(),
        revokePreviousUnused: true,
      },
      'admin-token'
    );
    assert.equal(invB2Res.status, 201);
    assert.equal(invB2Res.json.revokedPreviousCount, 1);

    // Previous superseded Section B code must now fail with 403 INVITATION_REVOKED
    const oldVerify = await apiReq(srv.baseUrl, 'POST', '/api/teacher-invitations/verify', {
      invitationCode: invB1Res.json.invitationCode,
      invitationPassword: invB1Res.json.invitationPassword,
    });
    assert.equal(oldVerify.status, 403);
    assert.equal(oldVerify.json.code, 'INVITATION_REVOKED');

    // Invalid password must fail with 401 INVALID_CREDENTIALS
    const badPassVerify = await apiReq(srv.baseUrl, 'POST', '/api/teacher-invitations/verify', {
      invitationCode: invB2Res.json.invitationCode,
      invitationPassword: 'WrongPassword!1',
    });
    assert.equal(badPassVerify.status, 401);
    assert.equal(badPassVerify.json.code, 'INVALID_CREDENTIALS');

    // Valid verification returns exact offering context (BSSE, Section B, PF100)
    const verifyB = await apiReq(srv.baseUrl, 'POST', '/api/teacher-invitations/verify', {
      invitationCode: invB2Res.json.invitationCode,
      invitationPassword: invB2Res.json.invitationPassword,
    });
    assert.equal(verifyB.status, 200);
    assert.equal(verifyB.json.preview.sectionSubjectOfferingId, offeringBId);
    assert.equal(verifyB.json.preview.className, 'BSSE');
    assert.equal(verifyB.json.preview.sectionName, 'B');
    assert.equal(verifyB.json.preview.subjectName, 'Programming Fundamentals');
    assert.equal(verifyB.json.preview.subjectCode, 'PF100');

    // Step 5: Teacher reserves Section B invitation before email verification (with WhatsApp number)
    const reserveB = await apiReq(
      srv.baseUrl,
      'POST',
      '/api/teacher-invitations/reserve',
      {
        invitationId: invB2Res.json.invitation.id,
        invitationCode: invB2Res.json.invitationCode,
        invitationPassword: invB2Res.json.invitationPassword,
        teacherName: 'Dr. Muhammad Asim',
        whatsappNumber: '+923001234567',
      },
      'asim-unverified'
    );
    assert.equal(reserveB.status, 200);
    assert.equal(reserveB.json.sectionSubjectOfferingId, offeringBId);

    // Confirm NO active assignment exists before email verification, and user is NOT a Student
    const pendingUserDoc = store.get('users')?.get('uid_teacher_asim');
    assert.equal(pendingUserDoc?.role, 'teacher');
    assert.equal(pendingUserDoc?.teacherStatus, 'registration_pending_verification');
    assert.equal(pendingUserDoc?.whatsappNumber, '+923001234567');
    assert.equal(store.get('subjectTeacherAssignments')?.size ?? 0, 0);
    assert.equal(store.get('studentEnrollments')?.size ?? 0, 0);

    // Unverified completion must be rejected
    const unverifiedComplete = await apiReq(
      srv.baseUrl,
      'POST',
      '/api/teacher-invitations/complete-registration',
      { invitationId: invB2Res.json.invitation.id },
      'asim-unverified'
    );
    assert.equal(unverifiedComplete.status, 403);
    assert.equal(unverifiedComplete.json.code, 'EMAIL_NOT_VERIFIED');

    // Step 6: After email verification, complete-registration atomically assigns Dr. Asim to BSSE Section B PF100
    const completeB = await apiReq(
      srv.baseUrl,
      'POST',
      '/api/teacher-invitations/complete-registration',
      { invitationId: invB2Res.json.invitation.id },
      'asim-verified'
    );
    assert.equal(completeB.status, 200);
    const asgB = completeB.json.assignment as SubjectTeacherAssignment;
    assert.equal(asgB.sectionSubjectOfferingId, offeringBId);
    assert.equal(asgB.subjectId, offeringBId);
    assert.equal(asgB.classId, classId);
    assert.equal(asgB.sectionId, secBId);
    assert.equal(asgB.teacherUid, 'uid_teacher_asim');
    assert.equal(asgB.teacherEmail, 'dr.asim.pf@gmail.com');
    assert.equal(asgB.teacherWhatsappNumber, '+923001234567');
    assert.equal(asgB.status, 'active');

    // Verify invitation consumed and cannot be reused
    const reuseAttempt = await apiReq(
      srv.baseUrl,
      'POST',
      '/api/teacher-invitations/claim',
      {
        invitationCode: invB2Res.json.invitationCode,
        invitationPassword: invB2Res.json.invitationPassword,
        teacherName: 'Prof. Sara',
      },
      'sara-verified'
    );
    assert.equal(reuseAttempt.status, 409);
    assert.equal(reuseAttempt.json.code, 'INVITATION_EXHAUSTED');

    // Step 7: Attempting to revoke an already-claimed invitation is rejected and never revokes the assignment
    const revokeClaimed = await apiReq(
      srv.baseUrl,
      'POST',
      '/api/teacher-invitations/revoke',
      { invitationId: invB2Res.json.invitation.id },
      'admin-token'
    );
    assert.equal(revokeClaimed.status, 409);
    assert.equal(revokeClaimed.json.code, 'INVITATION_ALREADY_CLAIMED');
    assert.equal(store.get('subjectTeacherAssignments')?.get(asgB.id)?.status, 'active');

    // Step 8: Dr. Asim also joins BSSE Section A PF100 using Section A's independent credentials
    const redeemA = await apiReq(
      srv.baseUrl,
      'POST',
      '/api/teacher-invitations/redeem',
      {
        invitationCode: invARes.json.invitationCode,
        invitationPassword: invARes.json.invitationPassword,
      },
      'asim-verified'
    );
    assert.equal(redeemA.status, 200);
    const asgA = redeemA.json.assignment as SubjectTeacherAssignment;
    assert.equal(asgA.sectionSubjectOfferingId, offeringAId);
    assert.equal(asgA.sectionId, secAId);
    assert.equal(asgA.teacherWhatsappNumber, '+923001234567');

    // Step 9: Admin revokes ONLY BSSE Section B PF100 assignment -> Section A PF100 remains active & history preserved
    const revokeAsgB = await apiReq(
      srv.baseUrl,
      'POST',
      '/api/admin/revoke-subject-assignment',
      {
        assignmentId: asgB.id,
        subjectId: offeringBId,
        teacherUid: 'uid_teacher_asim',
        reason: 'Reassigned Section B to another instructor',
      },
      'admin-token'
    );
    assert.equal(revokeAsgB.status, 200);
    assert.equal(revokeAsgB.json.remainingCount, 1);
    assert.equal(store.get('subjectTeacherAssignments')?.get(asgB.id)?.status, 'revoked');
    assert.equal(store.get('subjectTeacherAssignments')?.get(asgA.id)?.status, 'active');
    assert.equal(store.get('users')?.get('uid_teacher_asim')?.teacherStatus, 'active');
    assert.ok((store.get('subjectRevocationHistory')?.size ?? 0) >= 1);

    // Step 10: Expiration enforcement test on newly created invitation
    const shortInv = await apiReq(
      srv.baseUrl,
      'POST',
      '/api/teacher-invitations/create',
      {
        subjectId: offeringBId,
        sectionSubjectOfferingId: offeringBId,
        classId,
        sectionId: secBId,
        maxUses: 1,
        expiresAt: new Date(fakeNow + 60_000).toISOString(),
      },
      'admin-token'
    );
    assert.equal(shortInv.status, 201);
    fakeNow += 120_000;
    const expiredVerify = await apiReq(srv.baseUrl, 'POST', '/api/teacher-invitations/verify', {
      invitationCode: shortInv.json.invitationCode,
      invitationPassword: shortInv.json.invitationPassword,
    });
    assert.equal(expiredVerify.status, 410);
    assert.equal(expiredVerify.json.code, 'INVITATION_EXPIRED');
  } finally {
    await srv.close();
  }
});

// ---------------------------------------------------------------------------
// Test 3: Static Firestore Rules Security Audit for Invitation & Offering Invariants
// ---------------------------------------------------------------------------
test('firestore.rules enforces no plaintext invitationPassword and sectionSubjectOfferingId consistency', () => {
  const rulesPath = path.resolve(process.cwd(), 'firestore.rules');
  const rulesText = fs.readFileSync(rulesPath, 'utf8');

  assert.match(rulesText, /!\('invitationPassword' in request\.resource\.data\)/);
  assert.match(
    rulesText,
    /request\.resource\.data\.get\('sectionSubjectOfferingId',\s*''\)\s*==\s*request\.resource\.data\.get\('subjectId',\s*''\)/
  );
  assert.doesNotMatch(rulesText, /allow\s+read,\s*write:\s*if\s+true\s*;/);
});
