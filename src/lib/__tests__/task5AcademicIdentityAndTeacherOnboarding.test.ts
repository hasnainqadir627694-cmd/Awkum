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
import express from 'express';
import {
  createTeacherInvitationRouter,
  generateDistinctInvitationCredentials,
  generateSecureInvitationCode,
  generateSecureInvitationPassword,
  hashInvitationPassword,
  type TeacherInvitationDbAdapter,
  type TeacherInvitationTxContext,
} from '../../server/teacherInvitationHandler';
import {
  areInvitationCredentialsDistinct,
  computeRevocationNoticePolicy,
  isStandardInvitationCode,
  isStandardInvitationPassword,
} from '../multiSubjectTeachingPolicy';
import {
  classifyCatalogSubjectConflict,
  normalizeAcademicText,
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
// Scenario A: Teacher Invitation Reserve -> Email Verify -> Complete Registration (Zero Student Fallback)
// ---------------------------------------------------------------------------
test('Scenario A: Invited teacher reserves invitation, verifies email, activates Teacher Portal without student fallback, and rejects unverified/wrong/student/expired calls', async () => {
  let fakeNow = Date.UTC(2026, 10, 21, 10, 0, 0);
  const { store, adapter } = createSharedTransactionalDb({
    users: {
      'existing-student-uid': {
        id: 'existing-student-uid',
        uid: 'existing-student-uid',
        name: 'Ayesha Student',
        email: 'ayesha.student@awkum.edu.pk',
        role: 'student',
        roles: ['student'],
        isCR: false,
        status: 'active',
      },
      'existing-cr-uid': {
        id: 'existing-cr-uid',
        uid: 'existing-cr-uid',
        name: 'Bilal CR',
        email: 'bilal.cr@awkum.edu.pk',
        role: 'cr',
        roles: ['student', 'cr'],
        isCR: true,
        crStatus: 'active',
        status: 'active',
      },
    },
  });

  const teacherCaller: AcademicVerifiedCaller = {
    uid: 'invited-teacher-uid',
    email: 'invited.teacher@awkum.edu.pk',
    emailVerified: false,
    idToken: 'teacher-unverified-token',
  };
  const teacherCallerVerified: AcademicVerifiedCaller = {
    ...teacherCaller,
    emailVerified: true,
    idToken: 'teacher-verified-token',
  };
  const otherTeacherCaller: AcademicVerifiedCaller = {
    uid: 'other-teacher-uid',
    email: 'other.teacher@awkum.edu.pk',
    emailVerified: true,
    idToken: 'other-teacher-token',
  };

  const callers: Record<string, AcademicVerifiedCaller> = {
    'admin-token': ADMIN_CALLER,
    'teacher-unverified-token': teacherCaller,
    'teacher-verified-token': teacherCallerVerified,
    'other-teacher-token': otherTeacherCaller,
    'student-token': {
      uid: 'existing-student-uid',
      email: 'ayesha.student@awkum.edu.pk',
      emailVerified: true,
      idToken: 'student-token',
    },
    'cr-token': {
      uid: 'existing-cr-uid',
      email: 'bilal.cr@awkum.edu.pk',
      emailVerified: true,
      idToken: 'cr-token',
    },
  };

  const srv = await startTestServer({ db: adapter, callers, nowMs: () => fakeNow });

  try {
    // 1. Admin creates BSSE Class -> Section B -> Programming Fundamentals offering -> Invitation
    const cRes = await apiReq(
      srv.baseUrl,
      'POST',
      '/api/academic/admin/classes',
      { name: 'BSSE', academicSession: 'Fall 2026', status: 'Active', registrationStatus: 'open' },
      'admin-token'
    );
    assert.equal(cRes.status, 201);
    const classId = cRes.json.academicClass.id;

    const sRes = await apiReq(
      srv.baseUrl,
      'POST',
      '/api/academic/admin/sections',
      { classId, name: 'B', status: 'Active', registrationStatus: 'open' },
      'admin-token'
    );
    assert.equal(sRes.status, 201);
    const sectionId = sRes.json.section.id;

    const oRes = await apiReq(
      srv.baseUrl,
      'POST',
      '/api/academic/admin/offerings',
      { classId, sectionId, customName: 'Programming Fundamentals', customCode: 'CS-101', creditHours: 3 },
      'admin-token'
    );
    assert.equal(oRes.status, 201);
    const offeringId = oRes.json.offering.id;

    const invRes = await apiReq(
      srv.baseUrl,
      'POST',
      '/api/teacher-invitations/create',
      { subjectId: offeringId, boundTeacherEmail: 'invited.teacher@awkum.edu.pk' },
      'admin-token'
    );
    assert.equal(invRes.status, 201);
    const { invitationCode, invitationPassword, invitation } = invRes.json;

    // 2. Wrong password rejected during /reserve
    const badReserve = await apiReq(
      srv.baseUrl,
      'POST',
      '/api/teacher-invitations/reserve',
      {
        invitationId: invitation.id,
        invitationCode,
        invitationPassword: 'wrong-password-123',
        teacherName: 'Dr. Kamran',
      },
      'teacher-unverified-token'
    );
    assert.equal(badReserve.status, 401);

    // 3. Existing student or CR calling /reserve rejected 403 without altering student/CR role
    const studentReserve = await apiReq(
      srv.baseUrl,
      'POST',
      '/api/teacher-invitations/reserve',
      { invitationId: invitation.id, invitationCode, invitationPassword },
      'student-token'
    );
    assert.equal(studentReserve.status, 403);
    assert.equal(studentReserve.json.code, 'FORBIDDEN_NON_TEACHER');
    assert.equal(store.get('users')?.get('existing-student-uid')?.role, 'student');

    const crReserve = await apiReq(
      srv.baseUrl,
      'POST',
      '/api/teacher-invitations/reserve',
      { invitationId: invitation.id, invitationCode, invitationPassword },
      'cr-token'
    );
    assert.equal(crReserve.status, 403);
    assert.equal(store.get('users')?.get('existing-cr-uid')?.role, 'cr');

    // 4. Invited teacher verifies & reserves invitation right after Auth creation (unverified email)
    const verifyRes = await apiReq(
      srv.baseUrl,
      'POST',
      '/api/teacher-invitations/verify',
      { invitationCode, invitationPassword }
    );
    assert.equal(verifyRes.status, 200);
    assert.equal(verifyRes.json.success, true);
    assert.equal(verifyRes.json.preview.className, 'BSSE');
    assert.equal(verifyRes.json.preview.sectionName, 'B');

    const reserveRes = await apiReq(
      srv.baseUrl,
      'POST',
      '/api/teacher-invitations/reserve',
      {
        invitationId: invitation.id,
        invitationCode,
        invitationPassword,
        teacherName: 'Dr. Kamran',
        whatsappNumber: '+923001112233',
      },
      'teacher-unverified-token'
    );
    assert.equal(reserveRes.status, 200);
    assert.equal(reserveRes.json.success, true);

    const reservedUserDoc = store.get('users')?.get('invited-teacher-uid');
    assert.ok(reservedUserDoc, 'Pending teacher user document must exist after reserve');
    assert.equal(reservedUserDoc!.role, 'teacher');
    assert.deepEqual(reservedUserDoc!.roles, ['teacher']);
    assert.equal(reservedUserDoc!.teacherStatus, 'registration_pending_verification');
    assert.equal(reservedUserDoc!.subjectAccessStatus, 'none');
    assert.equal(reservedUserDoc!.pendingInvitationId, invitation.id);
    assert.notEqual(reservedUserDoc!.role, 'student');

    // 5. Unverified teacher cannot finalize via /complete-registration (403 EMAIL_NOT_VERIFIED)
    const unverifiedComplete = await apiReq(
      srv.baseUrl,
      'POST',
      '/api/teacher-invitations/complete-registration',
      { invitationId: invitation.id },
      'teacher-unverified-token'
    );
    assert.equal(unverifiedComplete.status, 403);
    assert.equal(unverifiedComplete.json.code, 'EMAIL_NOT_VERIFIED');

    // 6. Another caller cannot steal an active reservation before TTL expiry
    const stealComplete = await apiReq(
      srv.baseUrl,
      'POST',
      '/api/teacher-invitations/reserve',
      { invitationId: invitation.id, invitationCode, invitationPassword },
      'other-teacher-token'
    );
    assert.equal(stealComplete.status, 409);

    // 7. Verified teacher completes registration -> atomically claims invitation & activates Teacher Portal
    const completeRes = await apiReq(
      srv.baseUrl,
      'POST',
      '/api/teacher-invitations/complete-registration',
      { invitationId: invitation.id },
      'teacher-verified-token'
    );
    assert.equal(completeRes.status, 200);
    assert.equal(completeRes.json.success, true);
    assert.equal(completeRes.json.assignment.subjectId, offeringId);
    assert.equal(completeRes.json.assignment.className, 'BSSE');
    assert.equal(completeRes.json.assignment.sectionName, 'B');

    const activeTeacherDoc = store.get('users')?.get('invited-teacher-uid');
    assert.equal(activeTeacherDoc!.role, 'teacher');
    assert.equal(activeTeacherDoc!.teacherStatus, 'active');
    assert.equal(activeTeacherDoc!.subjectAccessStatus, 'active');

    // 8. Retrying /complete-registration is idempotent
    const retryComplete = await apiReq(
      srv.baseUrl,
      'POST',
      '/api/teacher-invitations/complete-registration',
      {},
      'teacher-verified-token'
    );
    assert.equal(retryComplete.status, 200);
    assert.equal(retryComplete.json.alreadyCompleted, true);

    // 9. Second offering: test 30-minute TTL expiry reclamation if a user abandons verification
    const o2Res = await apiReq(
      srv.baseUrl,
      'POST',
      '/api/academic/admin/offerings',
      { classId, sectionId, customName: 'Data Structures', customCode: 'CS-201', creditHours: 3 },
      'admin-token'
    );
    const inv2Res = await apiReq(
      srv.baseUrl,
      'POST',
      '/api/teacher-invitations/create',
      { subjectId: o2Res.json.offering.id },
      'admin-token'
    );
    const abndReserve = await apiReq(
      srv.baseUrl,
      'POST',
      '/api/teacher-invitations/reserve',
      {
        invitationId: inv2Res.json.invitation.id,
        invitationCode: inv2Res.json.invitationCode,
        invitationPassword: inv2Res.json.invitationPassword,
      },
      'teacher-unverified-token'
    );
    assert.equal(abndReserve.status, 200);

    // Advance clock past 30m TTL -> another eligible faculty can reclaim!
    fakeNow += 31 * 60 * 1000;
    const reclaimRes = await apiReq(
      srv.baseUrl,
      'POST',
      '/api/teacher-invitations/reserve',
      {
        invitationId: inv2Res.json.invitation.id,
        invitationCode: inv2Res.json.invitationCode,
        invitationPassword: inv2Res.json.invitationPassword,
        teacherName: 'Dr. Reclaimed',
      },
      'other-teacher-token'
    );
    assert.equal(reclaimRes.status, 200);

    // 10. Static regression check: resolveUserRole must NEVER fabricate a 26SE student account fallback
    const authServiceSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/lib/authService.ts'), 'utf8');
    const resolveStart = authServiceSrc.indexOf('export async function resolveUserRole(');
    const resolveEnd = authServiceSrc.indexOf('export async function searchUsersInFirestoreOrServer(');
    assert.ok(resolveStart !== -1 && resolveEnd > resolveStart);
    const resolveUserRoleBody = authServiceSrc.slice(resolveStart, resolveEnd);
    assert.ok(!resolveUserRoleBody.includes('26SE'), 'resolveUserRole must never auto-generate fabricated 26SE student IDs');
  } finally {
    await srv.close();
  }
});

// ---------------------------------------------------------------------------
// Scenario B: Duplicate Class & Section Prevention (Normalization, NFC, Restore Conflict)
// ---------------------------------------------------------------------------
test('Scenario B: Duplicate class/section checks normalize case/whitespace/Unicode NFC, block same-parent section duplicates, allow cross-class sections, and enforce archived-restore duplicate checks', async () => {
  const { adapter } = createSharedTransactionalDb();
  const srv = await startTestServer({ db: adapter, callers: { 'admin-token': ADMIN_CALLER } });

  try {
    // 1. Unicode NFC normalization helper sanity
    assert.equal(normalizeAcademicText('BSSE\u0020\u0020Cafe\u0301'), normalizeAcademicText('BSSE Café'));

    // 2. Create BSSE (Fall 2026) and BSCS (Fall 2026)
    const bsseRes = await apiReq(
      srv.baseUrl,
      'POST',
      '/api/academic/admin/classes',
      { name: 'BSSE', academicSession: 'Fall 2026', status: 'Active', registrationStatus: 'open' },
      'admin-token'
    );
    assert.equal(bsseRes.status, 201);
    const bsseId = bsseRes.json.academicClass.id;

    // Duplicate class with different case / extra spaces rejected 409
    const dupBsse = await apiReq(
      srv.baseUrl,
      'POST',
      '/api/academic/admin/classes',
      { name: '  bsse  ', academicSession: 'fall   2026', status: 'Active', registrationStatus: 'open' },
      'admin-token'
    );
    assert.equal(dupBsse.status, 409);

    const bscsRes = await apiReq(
      srv.baseUrl,
      'POST',
      '/api/academic/admin/classes',
      { name: 'BSCS', academicSession: 'Fall 2026', status: 'Active', registrationStatus: 'open' },
      'admin-token'
    );
    assert.equal(bscsRes.status, 201);
    const bscsId = bscsRes.json.academicClass.id;

    // 3. Section A in BSSE allowed, Section A in BSCS allowed, duplicate Section a in BSSE rejected
    const secBsseA = await apiReq(
      srv.baseUrl,
      'POST',
      '/api/academic/admin/sections',
      { classId: bsseId, name: 'A', status: 'Active', registrationStatus: 'open' },
      'admin-token'
    );
    assert.equal(secBsseA.status, 201);

    const dupSecBsseA = await apiReq(
      srv.baseUrl,
      'POST',
      '/api/academic/admin/sections',
      { classId: bsseId, name: '  a  ', status: 'Active', registrationStatus: 'open' },
      'admin-token'
    );
    assert.equal(dupSecBsseA.status, 409);

    const secBscsA = await apiReq(
      srv.baseUrl,
      'POST',
      '/api/academic/admin/sections',
      { classId: bscsId, name: 'A', status: 'Active', registrationStatus: 'open' },
      'admin-token'
    );
    assert.equal(secBscsA.status, 201);

    // 4. Archive a class -> create active class with same name -> restoring archived class must be blocked 409
    const tempCls = await apiReq(
      srv.baseUrl,
      'POST',
      '/api/academic/admin/classes',
      { name: 'BSAI', academicSession: 'Fall 2026', status: 'Active', registrationStatus: 'open' },
      'admin-token'
    );
    assert.equal(tempCls.status, 201);
    const oldBsaiId = tempCls.json.academicClass.id;

    const archRes = await apiReq(
      srv.baseUrl,
      'POST',
      `/api/academic/admin/classes/${oldBsaiId}/status`,
      { status: 'Archived' },
      'admin-token'
    );
    assert.equal(archRes.status, 200);

    const newBsai = await apiReq(
      srv.baseUrl,
      'POST',
      '/api/academic/admin/classes',
      { name: 'BSAI', academicSession: 'Fall 2026', status: 'Active', registrationStatus: 'open' },
      'admin-token'
    );
    assert.equal(newBsai.status, 201);

    const restoreConflict = await apiReq(
      srv.baseUrl,
      'POST',
      `/api/academic/admin/classes/${oldBsaiId}/status`,
      { status: 'Active' },
      'admin-token'
    );
    assert.equal(restoreConflict.status, 409);
    assert.equal(restoreConflict.json.code, 'DUPLICATE_CLASS');
  } finally {
    await srv.close();
  }
});

// ---------------------------------------------------------------------------
// Scenario C: Central Subject Catalogue, 3-Section Same Subject Reuse, Conflict Guard & Independent Invitations
// ---------------------------------------------------------------------------
test('Scenario C: Offering PF101 across 3 sections reuses Central Catalogue seamlessly with 3 independent invitations while blocking code/name conflicts', async () => {
  const { store, adapter } = createSharedTransactionalDb();
  const srv = await startTestServer({ db: adapter, callers: { 'admin-token': ADMIN_CALLER } });

  try {
    const bsseRes = await apiReq(
      srv.baseUrl,
      'POST',
      '/api/academic/admin/classes',
      { name: 'BSSE', academicSession: 'Fall 2026', status: 'Active', registrationStatus: 'open' },
      'admin-token'
    );
    const bscsRes = await apiReq(
      srv.baseUrl,
      'POST',
      '/api/academic/admin/classes',
      { name: 'BSCS', academicSession: 'Fall 2026', status: 'Active', registrationStatus: 'open' },
      'admin-token'
    );
    const bsseId = bsseRes.json.academicClass.id;
    const bscsId = bscsRes.json.academicClass.id;

    const secBsseA = (await apiReq(srv.baseUrl, 'POST', '/api/academic/admin/sections', { classId: bsseId, name: 'A' }, 'admin-token')).json.section;
    const secBsseB = (await apiReq(srv.baseUrl, 'POST', '/api/academic/admin/sections', { classId: bsseId, name: 'B' }, 'admin-token')).json.section;
    const secBscsA = (await apiReq(srv.baseUrl, 'POST', '/api/academic/admin/sections', { classId: bscsId, name: 'A' }, 'admin-token')).json.section;

    // 1. Create PF101 in all 3 sections seamlessly via same customName + customCode
    const off1 = await apiReq(
      srv.baseUrl,
      'POST',
      '/api/academic/admin/offerings',
      { classId: bsseId, sectionId: secBsseA.id, customName: 'Programming Fundamentals', customCode: 'PF101', creditHours: 3 },
      'admin-token'
    );
    const off2 = await apiReq(
      srv.baseUrl,
      'POST',
      '/api/academic/admin/offerings',
      { classId: bsseId, sectionId: secBsseB.id, customName: '  programming fundamentals ', customCode: 'pf101', creditHours: 3 },
      'admin-token'
    );
    const off3 = await apiReq(
      srv.baseUrl,
      'POST',
      '/api/academic/admin/offerings',
      { classId: bscsId, sectionId: secBscsA.id, customName: 'Programming Fundamentals', customCode: 'PF101', creditHours: 3 },
      'admin-token'
    );

    assert.equal(off1.status, 201);
    assert.equal(off2.status, 201);
    assert.equal(off3.status, 201);
    // All 3 link to the single canonical catalogue subject and have unique section offering IDs
    assert.equal(off1.json.offering.catalogSubjectId, off2.json.offering.catalogSubjectId);
    assert.equal(off1.json.offering.catalogSubjectId, off3.json.offering.catalogSubjectId);
    assert.equal(new Set([off1.json.offering.id, off2.json.offering.id, off3.json.offering.id]).size, 3);
    assert.equal(store.get('subjectCatalog')?.size, 1);

    // 2. Duplicate offering in the same section rejected 409 DUPLICATE_SECTION_OFFERING
    const dupInSameSection = await apiReq(
      srv.baseUrl,
      'POST',
      '/api/academic/admin/offerings',
      { classId: bsseId, sectionId: secBsseA.id, customName: 'Programming Fundamentals', customCode: 'PF101' },
      'admin-token'
    );
    assert.equal(dupInSameSection.status, 409);
    assert.equal(dupInSameSection.json.code, 'DUPLICATE_SECTION_OFFERING');

    // 3. Same code PF101 with a different subject name rejected 409 CATALOG_CODE_CONFLICT
    const codeConflict = await apiReq(
      srv.baseUrl,
      'POST',
      '/api/academic/admin/offerings',
      { classId: bsseId, sectionId: secBsseB.id, customName: 'Applied Physics', customCode: 'PF101' },
      'admin-token'
    );
    assert.equal(codeConflict.status, 409);
    assert.equal(codeConflict.json.code, 'CATALOG_CODE_CONFLICT');

    // 4. Same name Programming Fundamentals with a different code rejected 409 CATALOG_NAME_CONFLICT
    const nameConflict = await apiReq(
      srv.baseUrl,
      'POST',
      '/api/academic/admin/offerings',
      { classId: bsseId, sectionId: secBsseB.id, customName: 'Programming Fundamentals', customCode: 'PF999' },
      'admin-token'
    );
    assert.equal(nameConflict.status, 409);
    assert.equal(nameConflict.json.code, 'CATALOG_NAME_CONFLICT');
    assert.equal(classifyCatalogSubjectConflict([], { name: 'Calculus', code: 'MTH101' }).kind, 'none');

    // 5. Generate unique independent invitations for each of the 3 offerings
    const inv1 = (await apiReq(srv.baseUrl, 'POST', '/api/teacher-invitations/create', { subjectId: off1.json.offering.id }, 'admin-token')).json;
    const inv2 = (await apiReq(srv.baseUrl, 'POST', '/api/teacher-invitations/create', { subjectId: off2.json.offering.id }, 'admin-token')).json;
    const inv3 = (await apiReq(srv.baseUrl, 'POST', '/api/teacher-invitations/create', { subjectId: off3.json.offering.id }, 'admin-token')).json;

    assert.equal(new Set([inv1.invitationCode, inv2.invitationCode, inv3.invitationCode]).size, 3);
    assert.equal(new Set([inv1.invitation.id, inv2.invitation.id, inv3.invitation.id]).size, 3);

    // Revoking invitation 2 leaves invitations 1 and 3 active and untouched
    const revokeInv2 = await apiReq(
      srv.baseUrl,
      'POST',
      '/api/teacher-invitations/revoke',
      { invitationId: inv2.invitation.id, reason: 'Rotating credential' },
      'admin-token'
    );
    assert.equal(revokeInv2.status, 200);
    assert.equal(store.get('subjectInvitations')?.get(inv1.invitation.id)?.status, 'active');
    assert.equal(store.get('subjectInvitations')?.get(inv2.invitation.id)?.status, 'revoked');
    assert.equal(store.get('subjectInvitations')?.get(inv3.invitation.id)?.status, 'active');
  } finally {
    await srv.close();
  }
});

// ---------------------------------------------------------------------------
// Scenarios D & E: Authoritative Student Enrollment Identity & Section CR Assignment
// ---------------------------------------------------------------------------
test('Scenarios D & E: Student enrollment persists authoritative Class/Section/Session, section CR appointment blocks cross-section/duplicate CRs, and dashboards display real identity without Fall 2026/BSCS 3A fallbacks', async () => {
  const { adapter } = createSharedTransactionalDb();
  const studentB1: AcademicVerifiedCaller = {
    uid: 'stu-b1',
    email: 'stu.b1@awkum.edu.pk',
    emailVerified: true,
    idToken: 'stu-b1-token',
  };
  const studentB2: AcademicVerifiedCaller = {
    uid: 'stu-b2',
    email: 'stu.b2@awkum.edu.pk',
    emailVerified: true,
    idToken: 'stu-b2-token',
  };
  const studentA1: AcademicVerifiedCaller = {
    uid: 'stu-a1',
    email: 'stu.a1@awkum.edu.pk',
    emailVerified: true,
    idToken: 'stu-a1-token',
  };

  const srv = await startTestServer({
    db: adapter,
    callers: {
      'admin-token': ADMIN_CALLER,
      'stu-b1-token': studentB1,
      'stu-b2-token': studentB2,
      'stu-a1-token': studentA1,
    },
  });

  try {
    const cls = (await apiReq(srv.baseUrl, 'POST', '/api/academic/admin/classes', { name: 'BSSE', academicSession: 'Fall 2026', status: 'Active', registrationStatus: 'open' }, 'admin-token')).json.academicClass;
    const secA = (await apiReq(srv.baseUrl, 'POST', '/api/academic/admin/sections', { classId: cls.id, name: 'A', status: 'Active', registrationStatus: 'open' }, 'admin-token')).json.section;
    const secB = (await apiReq(srv.baseUrl, 'POST', '/api/academic/admin/sections', { classId: cls.id, name: 'B', status: 'Active', registrationStatus: 'open' }, 'admin-token')).json.section;
    const secClosed = (await apiReq(srv.baseUrl, 'POST', '/api/academic/admin/sections', { classId: cls.id, name: 'C', status: 'Active', registrationStatus: 'closed' }, 'admin-token')).json.section;

    // Closed section enrollment rejected
    const closedAttempt = await apiReq(
      srv.baseUrl,
      'POST',
      '/api/academic/enrollments/register',
      { classId: cls.id, sectionId: secClosed.id, fullName: 'Closed Attempt', studentId: '26SE001' },
      'stu-b1-token'
    );
    assert.equal(closedAttempt.status, 409);

    // Valid enrollments in Section B and Section A
    const enrB1 = await apiReq(
      srv.baseUrl,
      'POST',
      '/api/academic/enrollments/register',
      { classId: cls.id, sectionId: secB.id, fullName: 'Hamza Khan', studentId: '26SE101' },
      'stu-b1-token'
    );
    assert.equal(enrB1.status, 201);
    assert.equal(enrB1.json.enrollment.className, 'BSSE');
    assert.equal(enrB1.json.enrollment.sectionName, 'B');
    assert.equal(enrB1.json.enrollment.academicSession, 'Fall 2026');

    await apiReq(srv.baseUrl, 'POST', '/api/academic/enrollments/register', { classId: cls.id, sectionId: secB.id, fullName: 'Zainab Ali', studentId: '26SE102' }, 'stu-b2-token');
    await apiReq(srv.baseUrl, 'POST', '/api/academic/enrollments/register', { classId: cls.id, sectionId: secA.id, fullName: 'Usman A', studentId: '26SE009' }, 'stu-a1-token');

    // Cross-section student cannot be appointed CR of Section B
    const wrongSectionCR = await apiReq(
      srv.baseUrl,
      'POST',
      `/api/academic/admin/sections/${secB.id}/cr/appoint`,
      { studentUid: 'stu-a1' },
      'admin-token'
    );
    assert.equal(wrongSectionCR.status, 403);

    // Eligible Section B student appointed CR -> returns authoritative className & sectionName
    const crAppoint = await apiReq(
      srv.baseUrl,
      'POST',
      `/api/academic/admin/sections/${secB.id}/cr/appoint`,
      { studentUid: 'stu-b1' },
      'admin-token'
    );
    assert.equal(crAppoint.status, 201);
    assert.equal(crAppoint.json.appointment.className, 'BSSE');
    assert.equal(crAppoint.json.appointment.sectionName, 'B');

    // Second CR appointment in same section without revoke blocked 409 ACTIVE_CR_ALREADY_EXISTS
    const dupCR = await apiReq(
      srv.baseUrl,
      'POST',
      `/api/academic/admin/sections/${secB.id}/cr/appoint`,
      { studentUid: 'stu-b2' },
      'admin-token'
    );
    assert.equal(dupCR.status, 409);
    assert.equal(dupCR.json.code, 'ACTIVE_CR_ALREADY_EXISTS');

    // Static UI verification checks: zero Fall 2026 / BSCS 3A / BSSE 1A fallbacks & authoritative cards exist
    const homeSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/screens/HomeScreen.tsx'), 'utf8');
    const appSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/App.tsx'), 'utf8');
    const crAssignSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/admin/CRAssignmentsView.tsx'), 'utf8');
    const crDashSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/cr/CRDashboardView.tsx'), 'utf8');
    const crModalSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/cr/CRAccessGrantedModal.tsx'), 'utf8');

    assert.ok(homeSrc.includes('My Academic Information'));
    assert.ok(!homeSrc.includes("'Fall 2026'"));
    assert.ok(!homeSrc.includes("'BSCS 3A'"));
    assert.ok(!appSrc.includes("'BSSE 1A'"));
    assert.ok(crAssignSrc.includes('Successfully Assigned'));
    assert.ok(crDashSrc.includes('sectionNameLabel'));
    assert.ok(crModalSrc.includes('classNameLabel') && crModalSrc.includes('sectionNameLabel'));
  } finally {
    await srv.close();
  }
});

// ---------------------------------------------------------------------------
// Scenarios F & G: Multi-Class Same-Subject Teacher Switching, Selective Revocation & Firestore Rules Hardening
// ---------------------------------------------------------------------------
test('Scenarios F & G: Teacher manages PF101 in BSSE Section A and Section B independently, revoking one preserves the other, and firestore.rules enforces proof-backed teacher verification activation', async () => {
  const { store, adapter } = createSharedTransactionalDb();
  const teacherCaller: AcademicVerifiedCaller = {
    uid: 'faculty-multi-uid',
    email: 'faculty.multi@awkum.edu.pk',
    emailVerified: true,
    idToken: 'faculty-token',
  };

  const srv = await startTestServer({
    db: adapter,
    callers: { 'admin-token': ADMIN_CALLER, 'faculty-token': teacherCaller },
  });

  try {
    const cls = (await apiReq(srv.baseUrl, 'POST', '/api/academic/admin/classes', { name: 'BSSE', academicSession: 'Fall 2026' }, 'admin-token')).json.academicClass;
    const secA = (await apiReq(srv.baseUrl, 'POST', '/api/academic/admin/sections', { classId: cls.id, name: 'A' }, 'admin-token')).json.section;
    const secB = (await apiReq(srv.baseUrl, 'POST', '/api/academic/admin/sections', { classId: cls.id, name: 'B' }, 'admin-token')).json.section;

    const offA = (await apiReq(srv.baseUrl, 'POST', '/api/academic/admin/offerings', { classId: cls.id, sectionId: secA.id, customName: 'Programming Fundamentals', customCode: 'PF101' }, 'admin-token')).json.offering;
    const offB = (await apiReq(srv.baseUrl, 'POST', '/api/academic/admin/offerings', { classId: cls.id, sectionId: secB.id, customName: 'Programming Fundamentals', customCode: 'PF101' }, 'admin-token')).json.offering;

    const invA = (await apiReq(srv.baseUrl, 'POST', '/api/teacher-invitations/create', { subjectId: offA.id }, 'admin-token')).json;
    const invB = (await apiReq(srv.baseUrl, 'POST', '/api/teacher-invitations/create', { subjectId: offB.id }, 'admin-token')).json;

    // Reserve & complete A
    await apiReq(srv.baseUrl, 'POST', '/api/teacher-invitations/reserve', { invitationId: invA.invitation.id, invitationCode: invA.invitationCode, invitationPassword: invA.invitationPassword, teacherName: 'Prof. Tariq' }, 'faculty-token');
    const compA = await apiReq(srv.baseUrl, 'POST', '/api/teacher-invitations/complete-registration', { invitationId: invA.invitation.id }, 'faculty-token');
    assert.equal(compA.status, 200);

    // Redeem B as existing active teacher
    const redeemB = await apiReq(srv.baseUrl, 'POST', '/api/teacher-invitations/redeem', { invitationCode: invB.invitationCode, invitationPassword: invB.invitationPassword }, 'faculty-token');
    assert.equal(redeemB.status, 200);

    const activeAssignments = Array.from(store.get('subjectTeacherAssignments')?.values() || []).filter(
      (a) => a.teacherUid === 'faculty-multi-uid' && a.status === 'active'
    );
    assert.equal(activeAssignments.length, 2);
    assert.deepEqual(
      activeAssignments.map((a) => `${a.className} · Section ${a.sectionName}`).sort(),
      ['BSSE · Section A', 'BSSE · Section B']
    );

    // Revoke Section A assignment -> Section B stays active with zero global lockout
    const revokeA = await apiReq(
      srv.baseUrl,
      'POST',
      '/api/admin/revoke-subject-assignment',
      { assignmentId: compA.json.assignment.id, reason: 'Reassigning Section A' },
      'admin-token'
    );
    assert.equal(revokeA.status, 200);
    assert.equal(revokeA.json.remainingCount, 1);
    assert.equal(revokeA.json.subjectAccessStatus, 'active');

    const remainingActive = Array.from(store.get('subjectTeacherAssignments')?.values() || []).filter(
      (a) => a.teacherUid === 'faculty-multi-uid' && a.status === 'active'
    );
    assert.equal(remainingActive.length, 1);
    assert.equal(remainingActive[0].sectionName, 'B');
    assert.equal(computeRevocationNoticePolicy({
      globalTeacherStatus: 'active',
      subjectAccessStatus: 'active',
      activeAssignmentsCount: 1,
      isLoading: false,
      hasSyncedOnce: true,
    }), 'none');

    // Static Firestore rules & TeacherLayout checks
    const rulesSrc = fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf8');
    assert.ok(rulesSrc.includes('reservedExpiresAt'), 'firestore.rules must allow reservedExpiresAt on subjectInvitations');
    assert.ok(rulesSrc.includes("resource.data.get('teacherStatus', 'none') == 'registration_pending_verification'"));
    assert.ok(rulesSrc.includes('request.auth.token.email_verified == true'));
    assert.ok(rulesSrc.includes('existsAfter(/databases/$(database)/documents/subjectTeacherAssignments/$(request.resource.data.lastAssignmentId))'));
    assert.ok(!rulesSrc.includes('allow read, write: if true'), 'firestore.rules must never use open wildcard rules');

    const teacherLayoutSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/teacher/TeacherLayout.tsx'), 'utf8');
    assert.ok(teacherLayoutSrc.includes('formatTeacherClassSectionBadge'));
    assert.ok(teacherLayoutSrc.includes('setAssignments([])'));
  } finally {
    await srv.close();
  }
});

test('Standardized XXXX-XXXX invitation codes & xxx-xxx-xxx passwords are always formal, distinct, collision-free across same-named sections, and reject unused legacy invites', async () => {
  // 1. Validate 250 generated credential pairs for strict format and distinctness
  const generatedCodes = new Set<string>();
  for (let i = 0; i < 250; i++) {
    const code = generateSecureInvitationCode('CS-101');
    const pass = generateSecureInvitationPassword();
    assert.equal(isStandardInvitationCode(code), true, `Unexpected code format: ${code}`);
    assert.equal(isStandardInvitationPassword(pass), true, `Unexpected password format: ${pass}`);
    // Independent samples may share a segment. The paired generator below enforces distinctness.
    assert.notEqual(code, pass);
    generatedCodes.add(code);

    const pair = generateDistinctInvitationCredentials('Programming Fundamentals');
    assert.equal(isStandardInvitationCode(pair.invitationCode), true);
    assert.equal(isStandardInvitationPassword(pair.invitationPassword), true);
    assert.equal(areInvitationCredentialsDistinct(pair.invitationCode, pair.invitationPassword), true);
  }
  assert.equal(generatedCodes.size, 250, 'All 250 generated invitation codes must be unique');

  // 2. Verify distinctness guard rejects identical, case-folded, hyphen-stripped, and shared-segment pairs
  assert.equal(areInvitationCredentialsDistinct('K7M4-P9Q2', 'K7M4-P9Q2'), false);
  assert.equal(areInvitationCredentialsDistinct('K7M4-P9Q2', 'k7m4-p9q2'), false);
  assert.equal(areInvitationCredentialsDistinct('K7M4-P9Q2', 'k7m-4p9-q2x'), false);
  assert.equal(areInvitationCredentialsDistinct('K7M4-P9Q2', 'k7M-9aB-2xZ'), false);
  assert.equal(areInvitationCredentialsDistinct('K7M4-P9Q2', 'r8N-5vL-3wT'), true);

  // 3. Direct collision-retry verification via createTeacherInvitationRouter
  const { store: collisionStore, adapter: collisionAdapter } = createSharedTransactionalDb({
    admins: { [ADMIN_CALLER.uid]: { email: ADMIN_CALLER.email, role: 'master_admin', status: 'active' } },
    users: {
      [ADMIN_CALLER.uid]: { uid: ADMIN_CALLER.uid, email: ADMIN_CALLER.email, role: 'master_admin', status: 'active' },
      'teacher-uid-1': {
        uid: 'teacher-uid-1',
        email: 'faculty.one@awkum.edu.pk',
        name: 'Prof. One',
        role: 'teacher',
        roles: ['teacher'],
        teacherStatus: 'active',
        subjectAccessStatus: 'active',
        status: 'active',
        emailVerified: true,
      },
    },
    academicClasses: {
      cls_bsse: { id: 'cls_bsse', name: 'BSSE', academicSession: 'Fall 2026', status: 'Active' },
    },
    sections: {
      sec_a: { id: 'sec_a', classId: 'cls_bsse', name: 'A', status: 'Active' },
      sec_b: { id: 'sec_b', classId: 'cls_bsse', name: 'B', status: 'Active' },
    },
    subjects: {
      subj_a: {
        id: 'subj_a',
        name: 'Data Structures',
        code: 'CS-201',
        classId: 'cls_bsse',
        className: 'BSSE',
        sectionId: 'sec_a',
        sectionName: 'A',
        assignedClass: 'BSSE A',
        status: 'Unassigned',
        isArchived: false,
      },
      subj_b: {
        id: 'subj_b',
        name: 'Data Structures',
        code: 'CS-201',
        classId: 'cls_bsse',
        className: 'BSSE',
        sectionId: 'sec_b',
        sectionName: 'B',
        assignedClass: 'BSSE B',
        status: 'Unassigned',
        isArchived: false,
      },
      subj_legacy: {
        id: 'subj_legacy',
        name: 'Discrete Structures',
        code: 'CS-105',
        classId: 'cls_bsse',
        className: 'BSSE',
        sectionId: 'sec_a',
        sectionName: 'A',
        assignedClass: 'BSSE A',
        status: 'Unassigned',
        isArchived: false,
      },
    },
    subjectInvitations: {
      inv_existing_a: {
        id: 'inv_existing_a',
        subjectId: 'subj_a',
        sectionSubjectOfferingId: 'subj_a',
        subjectName: 'Data Structures',
        subjectCode: 'CS-201',
        classId: 'cls_bsse',
        sectionId: 'sec_a',
        invitationCode: 'W4R7-M9K2',
        invitationPasswordHash: hashInvitationPassword('t4K-8mP-2xR'),
        status: 'active',
        maxUses: 1,
        usedCount: 0,
        createdAt: '2026-12-01T00:00:00.000Z',
        createdBy: ADMIN_CALLER.email,
      },
      inv_legacy_unused: {
        id: 'inv_legacy_unused',
        subjectId: 'subj_legacy',
        sectionSubjectOfferingId: 'subj_legacy',
        subjectName: 'Discrete Structures',
        subjectCode: 'CS-105',
        classId: 'cls_bsse',
        sectionId: 'sec_a',
        invitationCode: 'CS10-LEGACY',
        invitationPasswordHash: hashInvitationPassword('OldPass@1234'),
        status: 'active',
        maxUses: 1,
        usedCount: 0,
        createdAt: '2026-11-01T00:00:00.000Z',
        createdBy: ADMIN_CALLER.email,
      },
    },
  });

  // Deterministic sequence: collides twice with W4R7-M9K2, then emits unique N6V3-Q8P5
  const candidateCodes = ['W4R7-M9K2', 'W4R7-M9K2', 'N6V3-Q8P5'];
  let codeIdx = 0;
  // Deterministic password sequence: first collides segment with N6V3-Q8P5 ('n6V'), second is clean
  const candidatePasswords = ['n6V-9mP-4xR', 't8M-5kQ-2wZ'];
  let passIdx = 0;

  const routerApp = express();
  routerApp.use(express.json());
  routerApp.use(
    '/api/teacher-invitations',
    createTeacherInvitationRouter({
      authenticate: async (req) => {
        const auth = String(req.headers.authorization || '');
        if (auth === 'Bearer admin-token') return { ...ADMIN_CALLER };
        if (auth === 'Bearer teacher-token') {
          return {
            uid: 'teacher-uid-1',
            email: 'faculty.one@awkum.edu.pk',
            emailVerified: true,
            idToken: 'teacher-token',
          };
        }
        return null;
      },
      db: collisionAdapter,
      generateInvitationCode: () => candidateCodes[Math.min(codeIdx++, candidateCodes.length - 1)],
      generateInvitationPassword: () =>
        candidatePasswords[Math.min(passIdx++, candidatePasswords.length - 1)],
    })
  );

  const routerSrv = http.createServer(routerApp);
  await new Promise<void>((resolve) => routerSrv.listen(0, '127.0.0.1', resolve));
  const rAddr = routerSrv.address();
  const rBaseUrl = `http://127.0.0.1:${typeof rAddr === 'object' && rAddr ? rAddr.port : 0}`;

  try {
    // Same subject name & code in Section B must skip colliding code and receive distinct credentials
    const createB = await apiReq(
      rBaseUrl,
      'POST',
      '/api/teacher-invitations/create',
      { subjectId: 'subj_b' },
      'admin-token'
    );
    assert.equal(createB.status, 201);
    assert.equal(createB.json.invitationCode, 'N6V3-Q8P5');
    assert.equal(createB.json.invitationPassword, 't8M-5kQ-2wZ');
    assert.notEqual(createB.json.invitationCode, 'W4R7-M9K2');
    assert.equal(areInvitationCredentialsDistinct(createB.json.invitationCode, createB.json.invitationPassword), true);

    // Unused legacy invitation is rejected on /verify, /reserve, and /redeem
    const legacyVerify = await apiReq(
      rBaseUrl,
      'POST',
      '/api/teacher-invitations/verify',
      { invitationCode: 'CS10-LEGACY', invitationPassword: 'OldPass@1234' }
    );
    assert.equal(legacyVerify.status, 409);
    assert.equal(legacyVerify.json.code, 'LEGACY_INVITATION_REGENERATE_REQUIRED');

    const legacyReserve = await apiReq(
      rBaseUrl,
      'POST',
      '/api/teacher-invitations/reserve',
      {
        invitationId: 'inv_legacy_unused',
        invitationCode: 'CS10-LEGACY',
        invitationPassword: 'OldPass@1234',
      },
      'teacher-token'
    );
    assert.equal(legacyReserve.status, 409);
    assert.equal(legacyReserve.json.code, 'LEGACY_INVITATION_REGENERATE_REQUIRED');

    const legacyRedeem = await apiReq(
      rBaseUrl,
      'POST',
      '/api/teacher-invitations/redeem',
      {
        invitationId: 'inv_legacy_unused',
        invitationCode: 'CS10-LEGACY',
        invitationPassword: 'OldPass@1234',
      },
      'teacher-token'
    );
    assert.equal(legacyRedeem.status, 409);
    assert.equal(legacyRedeem.json.code, 'LEGACY_INVITATION_REGENERATE_REQUIRED');

    // Regenerating the legacy subject with revokePreviousUnused supersedes the legacy invite and issues XXXX-XXXX
    candidateCodes.push('H9J2-X5T8');
    candidatePasswords.push('r4F-7cV-9nB');
    const regenLegacy = await apiReq(
      rBaseUrl,
      'POST',
      '/api/teacher-invitations/create',
      { subjectId: 'subj_legacy', revokePreviousUnused: true },
      'admin-token'
    );
    assert.equal(regenLegacy.status, 201);
    assert.equal(regenLegacy.json.revokedPreviousCount, 1);
    assert.equal(regenLegacy.json.invitationCode, 'H9J2-X5T8');
    assert.equal(regenLegacy.json.invitationPassword, 'r4F-7cV-9nB');
    assert.equal(collisionStore.get('subjectInvitations')?.get('inv_legacy_unused')?.status, 'revoked');

    const freshVerify = await apiReq(
      rBaseUrl,
      'POST',
      '/api/teacher-invitations/verify',
      { invitationCode: 'H9J2-X5T8', invitationPassword: 'r4F-7cV-9nB' },
      'teacher-token'
    );
    assert.equal(freshVerify.status, 200);
    assert.equal(freshVerify.json.success, true);

    const freshRedeem = await apiReq(
      rBaseUrl,
      'POST',
      '/api/teacher-invitations/redeem',
      { invitationCode: 'H9J2-X5T8', invitationPassword: 'r4F-7cV-9nB' },
      'teacher-token'
    );
    assert.equal(freshRedeem.status, 200);
    assert.equal(freshRedeem.json.success, true);
  } finally {
    await new Promise<void>((resolve) => routerSrv.close(() => resolve()));
  }
});
