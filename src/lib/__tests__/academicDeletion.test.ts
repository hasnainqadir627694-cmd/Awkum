import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { createServerApp } from '../../../server';
import {
  AcademicDeletionCaller,
  AcademicDeletionDbAdapter,
} from '../../server/academicDeletionHandler';
import {
  MASTER_ADMIN_EMAIL_RESET_POLICY,
  REAUTH_MAX_AGE_SECONDS,
} from '../systemResetPolicy';
import {
  isArchivedSubjectRecord,
  getCachedSubjects,
  updateSubjectInCache,
  resetSubjectsCache,
} from '../subjectService';
import {
  isArchivedClassRecord,
  getCachedClasses,
  resetClassesCache,
} from '../classService';

function createAcademicTestDb(initial?: Record<string, Record<string, Record<string, any>>>): {
  data: Map<string, Map<string, Record<string, any>>>;
  adapter: AcademicDeletionDbAdapter;
} {
  const data = new Map<string, Map<string, Record<string, any>>>();
  if (initial) {
    for (const [col, docs] of Object.entries(initial)) {
      const colMap = new Map<string, Record<string, any>>();
      for (const [id, payload] of Object.entries(docs)) {
        colMap.set(id, structuredClone(payload));
      }
      data.set(col, colMap);
    }
  }

  let autoSeq = 1;
  const adapter: AcademicDeletionDbAdapter = {
    getDoc: async (col, docId) => {
      const found = data.get(col)?.get(docId);
      return found ? structuredClone(found) : null;
    },
    setDoc: async (col, docId, payload) => {
      if (!data.has(col)) data.set(col, new Map());
      data.get(col)!.set(docId, structuredClone(payload));
    },
    listDocs: async (col, _idToken, maxDocs = 2500) => {
      const colMap = data.get(col);
      if (!colMap) return [];
      const out: Array<{ id: string; data: Record<string, any> }> = [];
      for (const [id, val] of colMap.entries()) {
        if (out.length >= maxDocs) break;
        out.push({ id, data: structuredClone(val) });
      }
      return out;
    },
    deleteDoc: async (col, docId) => {
      data.get(col)?.delete(docId);
    },
    addDoc: async (col, payload) => {
      if (!data.has(col)) data.set(col, new Map());
      const id = `audit_${autoSeq++}`;
      data.get(col)!.set(id, structuredClone(payload));
      return id;
    },
  };

  return { data, adapter };
}

function seedAcademicUniversityData(): Record<string, Record<string, Record<string, any>>> {
  return {
    admins: {
      fb_master_admin: {
        uid: 'fb_master_admin',
        email: MASTER_ADMIN_EMAIL_RESET_POLICY,
        role: 'master_admin',
        status: 'active',
        active: true,
        revoked: false,
      },
    },
    users: {
      fb_master_admin: {
        uid: 'fb_master_admin',
        email: MASTER_ADMIN_EMAIL_RESET_POLICY,
        role: 'master_admin',
        roles: ['master_admin'],
        emailVerified: true,
        status: 'active',
        assignedSubjects: ['subj_os_3a'],
      },
      fb_teacher_single: {
        uid: 'fb_teacher_single',
        email: 'dr.bilal@awkum.edu.pk',
        role: 'teacher',
        roles: ['teacher'],
        teacherStatus: 'active',
        emailVerified: true,
        status: 'active',
        assignedSubjects: ['subj_os_3a'],
        assignedClasses: ['BSCS 3A'],
      },
      fb_teacher_multi: {
        uid: 'fb_teacher_multi',
        email: 'prof.sana@awkum.edu.pk',
        role: 'teacher',
        roles: ['teacher'],
        teacherStatus: 'active',
        emailVerified: true,
        status: 'active',
        assignedSubjects: ['subj_db_3a', 'subj_ai_3b'],
        assignedClasses: ['BSCS 3A', 'BSCS 3B'],
      },
      fb_student_3a: {
        uid: 'fb_student_3a',
        email: 'ayesha.3a@awkum.edu.pk',
        role: 'student',
        roles: ['student'],
        emailVerified: true,
        status: 'active',
        assignedClass: 'BSCS 3A',
      },
      fb_cr_3a: {
        uid: 'fb_cr_3a',
        email: 'hamza.cr3a@awkum.edu.pk',
        role: 'cr',
        roles: ['student', 'cr'],
        crStatus: 'active',
        isCR: true,
        emailVerified: true,
        status: 'active',
        assignedClass: 'BSCS 3A',
      },
      fb_student_direct_os: {
        uid: 'fb_student_direct_os',
        email: 'guest.os@awkum.edu.pk',
        role: 'student',
        roles: ['student'],
        emailVerified: true,
        status: 'active',
        subjectId: 'subj_os_3a',
        enrolledSubjects: ['subj_os_3a'],
      },
      fb_student_3b: {
        uid: 'fb_student_3b',
        email: 'zain.3b@awkum.edu.pk',
        role: 'student',
        roles: ['student'],
        emailVerified: true,
        status: 'active',
        assignedClass: 'BSCS 3B',
      },
    },
    classes: {
      cls_bscs_3a: {
        id: 'cls_bscs_3a',
        class: 'BSCS',
        section: '3A',
        totalStudents: 2,
        assignedCR: 'Hamza CR',
        status: 'Active',
      },
      cls_bscs_3b: {
        id: 'cls_bscs_3b',
        class: 'BSCS',
        section: '3B',
        totalStudents: 1,
        assignedCR: null,
        status: 'Active',
      },
    },
    subjects: {
      subj_os_3a: {
        id: 'subj_os_3a',
        name: 'Operating Systems',
        code: 'CS-301',
        creditHours: 3,
        assignedClass: 'BSCS 3A',
        assignedTeacher: 'Dr. Bilal',
        teacherUid: 'fb_teacher_single',
        teacherEmail: 'dr.bilal@awkum.edu.pk',
        status: 'Assigned',
      },
      subj_db_3a: {
        id: 'subj_db_3a',
        name: 'Database Systems',
        code: 'CS-302',
        creditHours: 3,
        assignedClass: 'BSCS 3A',
        assignedTeacher: 'Prof. Sana',
        teacherUid: 'fb_teacher_multi',
        teacherEmail: 'prof.sana@awkum.edu.pk',
        status: 'Assigned',
      },
      subj_ai_3b: {
        id: 'subj_ai_3b',
        name: 'Artificial Intelligence',
        code: 'CS-303',
        creditHours: 3,
        assignedClass: 'BSCS 3B',
        assignedTeacher: 'Prof. Sana',
        teacherUid: 'fb_teacher_multi',
        teacherEmail: 'prof.sana@awkum.edu.pk',
        status: 'Assigned',
      },
    },
    subjectInvitations: {
      inv_os: { id: 'inv_os', subjectId: 'subj_os_3a', teacherUid: 'fb_teacher_single' },
      inv_db: { id: 'inv_db', subjectId: 'subj_db_3a', teacherUid: 'fb_teacher_multi' },
      inv_ai: { id: 'inv_ai', subjectId: 'subj_ai_3b', teacherUid: 'fb_teacher_multi' },
    },
    subjectTeacherAssignments: {
      sta_os: {
        id: 'sta_os',
        subjectId: 'subj_os_3a',
        assignedClass: 'BSCS 3A',
        teacherUid: 'fb_teacher_single',
        teacherEmail: 'dr.bilal@awkum.edu.pk',
        status: 'active',
      },
      sta_db: {
        id: 'sta_db',
        subjectId: 'subj_db_3a',
        assignedClass: 'BSCS 3A',
        teacherUid: 'fb_teacher_multi',
        teacherEmail: 'prof.sana@awkum.edu.pk',
        status: 'active',
      },
      sta_ai: {
        id: 'sta_ai',
        subjectId: 'subj_ai_3b',
        assignedClass: 'BSCS 3B',
        teacherUid: 'fb_teacher_multi',
        teacherEmail: 'prof.sana@awkum.edu.pk',
        status: 'active',
      },
    },
    invitationRedemptions: {
      red_os: { id: 'red_os', subjectId: 'subj_os_3a', teacherUid: 'fb_teacher_single' },
      red_ai: { id: 'red_ai', subjectId: 'subj_ai_3b', teacherUid: 'fb_teacher_multi' },
    },
    subjectRevocationHistory: {
      rev_os: { id: 'rev_os', subjectId: 'subj_os_3a', reason: 'Old log' },
      rev_ai: { id: 'rev_ai', subjectId: 'subj_ai_3b', reason: 'Keep me' },
    },
    teacherAssignments: {
      ta_single: {
        id: 'ta_single',
        uid: 'fb_teacher_single',
        email: 'dr.bilal@awkum.edu.pk',
        assignedSubjects: ['subj_os_3a'],
        assignedClasses: ['BSCS 3A'],
      },
      ta_multi: {
        id: 'ta_multi',
        uid: 'fb_teacher_multi',
        email: 'prof.sana@awkum.edu.pk',
        assignedSubjects: ['subj_db_3a', 'subj_ai_3b'],
        assignedClasses: ['BSCS 3A', 'BSCS 3B'],
      },
    },
    teacherProfiles: {
      fb_teacher_single: { uid: 'fb_teacher_single', name: 'Dr. Bilal', teacherStatus: 'active' },
      fb_teacher_multi: { uid: 'fb_teacher_multi', name: 'Prof. Sana', teacherStatus: 'active' },
    },
    assignments: {
      asgn_os_1: { id: 'asgn_os_1', subjectId: 'subj_os_3a', targetClass: 'BSCS 3A', title: 'OS Lab 1' },
      asgn_db_1: { id: 'asgn_db_1', subjectId: 'subj_db_3a', targetClass: 'BSCS 3A', title: 'DB Schema' },
      asgn_ai_1: { id: 'asgn_ai_1', subjectId: 'subj_ai_3b', targetClass: 'BSCS 3B', title: 'Search Lab' },
    },
    submissions: {
      sub_os_1: { id: 'sub_os_1', assignmentId: 'asgn_os_1', studentUid: 'fb_student_3a' },
      sub_ai_1: { id: 'sub_ai_1', assignmentId: 'asgn_ai_1', studentUid: 'fb_student_3b' },
    },
    documents: {
      doc_os_1: { id: 'doc_os_1', subjectId: 'subj_os_3a', targetClass: 'BSCS 3A', title: 'Kernel Slides' },
      doc_ai_1: { id: 'doc_ai_1', subjectId: 'subj_ai_3b', targetClass: 'BSCS 3B', title: 'AI Notes' },
    },
    notices: {
      not_os_1: { id: 'not_os_1', subjectId: 'subj_os_3a', targetClass: 'BSCS 3A', title: 'OS Quiz' },
      not_3a_general: { id: 'not_3a_general', targetClass: 'BSCS 3A', title: 'Class Meeting' },
      not_ai_1: { id: 'not_ai_1', subjectId: 'subj_ai_3b', targetClass: 'BSCS 3B', title: 'AI Quiz' },
    },
    announcements: {
      ann_os_1: { id: 'ann_os_1', subjectId: 'subj_os_3a', targetClass: 'BSCS 3A', title: 'OS Viva' },
      ann_ai_1: { id: 'ann_ai_1', subjectId: 'subj_ai_3b', targetClass: 'BSCS 3B', title: 'AI Viva' },
    },
    subjectQuestions: {
      q_os_1: { id: 'q_os_1', subjectId: 'subj_os_3a', targetClass: 'BSCS 3A', question: 'What is fork?' },
      q_ai_1: { id: 'q_ai_1', subjectId: 'subj_ai_3b', targetClass: 'BSCS 3B', question: 'What is A*?' },
    },
    'subjectQuestions/q_os_1/replies': {
      rep_os_1: { id: 'rep_os_1', body: 'Creates a child process' },
    },
    'subjectQuestions/q_ai_1/replies': {
      rep_ai_1: { id: 'rep_ai_1', body: 'Informed search' },
    },
    notifications: {
      notif_os_1: { id: 'notif_os_1', subjectId: 'subj_os_3a', sourceId: 'asgn_os_1' },
      notif_3a_user: { id: 'notif_3a_user', recipientUid: 'fb_student_3a', targetClass: 'BSCS 3A' },
      notif_3b_user: { id: 'notif_3b_user', recipientUid: 'fb_student_3b', targetClass: 'BSCS 3B' },
    },
    schedules: {
      BSCS_3A: {
        classId: 'BSCS 3A',
        items: [
          { id: 'slot_os', day: 'MON', subjectId: 'subj_os_3a', subjectName: 'Operating Systems' },
          { id: 'slot_db', day: 'TUE', subjectId: 'subj_db_3a', subjectName: 'Database Systems' },
        ],
        activeDays: ['MON', 'TUE'],
        totalClasses: 2,
      },
      BSCS_3B: {
        classId: 'BSCS 3B',
        items: [{ id: 'slot_ai', day: 'WED', subjectId: 'subj_ai_3b', subjectName: 'Artificial Intelligence' }],
        activeDays: ['WED'],
        totalClasses: 1,
      },
    },
    scheduleDrafts: {
      draft_BSCS_3A: {
        classId: 'BSCS 3A',
        items: [
          { id: 'dslot_os', day: 'MON', subjectId: 'subj_os_3a', subjectName: 'Operating Systems' },
          { id: 'dslot_db', day: 'THU', subjectId: 'subj_db_3a', subjectName: 'Database Systems' },
        ],
      },
    },
    scheduleOverrides: {
      ov_os: { id: 'ov_os', subjectId: 'subj_os_3a', classId: 'BSCS 3A' },
      ov_ai: { id: 'ov_ai', subjectId: 'subj_ai_3b', classId: 'BSCS 3B' },
    },
    scheduleHistory: {
      hist_3a: { id: 'hist_3a', classId: 'BSCS 3A' },
      hist_3b: { id: 'hist_3b', classId: 'BSCS 3B' },
    },
    crAssignments: {
      cr_3a: { id: 'cr_3a', uid: 'fb_cr_3a', assignedClass: 'BSCS 3A', status: 'active' },
    },
    attendanceSessions: {
      att_3a_1: { id: 'att_3a_1', classId: 'BSCS 3A', date: '2026-11-18' },
      att_3b_1: { id: 'att_3b_1', classId: 'BSCS 3B', date: '2026-11-18' },
    },
    students: {
      leg_3a: { id: 'leg_3a', assignedClass: 'BSCS 3A', name: 'Legacy Student 3A' },
      leg_3b: { id: 'leg_3b', assignedClass: 'BSCS 3B', name: 'Legacy Student 3B' },
    },
    aggregates: {
      userStats: { totalAccounts: 99 },
    },
  };
}

async function startAcademicTestServer(initialData = seedAcademicUniversityData()) {
  const { data, adapter } = createAcademicTestDb(initialData);
  let nowMs = 1_760_000_000_000;
  let activeCaller: AcademicDeletionCaller | null = null;
  const deletedAuthUids: string[] = [];

  const app = await createServerApp({
    skipVite: true,
    verifyCallerOverride: async (req) => {
      if (!activeCaller) return null;
      const authHeader = req.headers.authorization;
      if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
      return activeCaller;
    },
    academicDeletionDbOverride: adapter,
    academicDeletionAuthDeleteOverride: async (uid: string) => {
      deletedAuthUids.push(uid);
    },
    academicDeletionNowOverride: () => nowMs,
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${address.port}`;

  return {
    baseUrl,
    data,
    deletedAuthUids,
    getNowMs: () => nowMs,
    setNowMs: (v: number) => {
      nowMs = v;
    },
    setCaller: (c: AcademicDeletionCaller | null) => {
      activeCaller = c;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test('Security Gates: rejects unauthenticated, non-admin, unverified, revoked, stale re-auth, and confirmation mismatch', async () => {
  const srv = await startAcademicTestServer();
  try {
    const jsonHeaders = { 'Content-Type': 'application/json', Authorization: 'Bearer tok' };

    // 1. Unauthenticated -> 401
    srv.setCaller(null);
    const unauthAudit = await fetch(`${srv.baseUrl}/api/admin/academic/audit-subject`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ subjectId: 'subj_os_3a' }),
    });
    assert.equal(unauthAudit.status, 401);

    // 2. Non-master-admin (Student, Teacher, CR) -> 403
    for (const nonAdmin of [
      { uid: 'fb_student_3a', email: 'ayesha.3a@awkum.edu.pk' },
      { uid: 'fb_teacher_single', email: 'dr.bilal@awkum.edu.pk' },
      { uid: 'fb_cr_3a', email: 'hamza.cr3a@awkum.edu.pk' },
    ]) {
      srv.setCaller({
        uid: nonAdmin.uid,
        email: nonAdmin.email,
        emailVerified: true,
        authTime: Math.floor(srv.getNowMs() / 1000),
        idToken: 'tok',
      });
      const r = await fetch(`${srv.baseUrl}/api/admin/academic/delete-subject`, {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({ subjectId: 'subj_os_3a', confirmName: 'Operating Systems' }),
      });
      assert.equal(r.status, 403);
    }

    // 3. Unverified Master Admin -> 403
    srv.setCaller({
      uid: 'fb_master_admin',
      email: MASTER_ADMIN_EMAIL_RESET_POLICY,
      emailVerified: false,
      authTime: Math.floor(srv.getNowMs() / 1000),
      idToken: 'tok',
    });
    assert.equal(
      (
        await fetch(`${srv.baseUrl}/api/admin/academic/audit-class`, {
          method: 'POST',
          headers: jsonHeaders,
          body: JSON.stringify({ classId: 'cls_bscs_3a' }),
        })
      ).status,
      403
    );

    // 4. Revoked Master Admin -> 403 AUTHORIZATION_REVOKED
    srv.data.get('admins')!.set('fb_master_admin', {
      uid: 'fb_master_admin',
      email: MASTER_ADMIN_EMAIL_RESET_POLICY,
      revoked: true,
    });
    srv.setCaller({
      uid: 'fb_master_admin',
      email: MASTER_ADMIN_EMAIL_RESET_POLICY,
      emailVerified: true,
      authTime: Math.floor(srv.getNowMs() / 1000),
      idToken: 'tok',
    });
    const revRes = await fetch(`${srv.baseUrl}/api/admin/academic/delete-class`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ classId: 'cls_bscs_3a', confirmName: 'BSCS 3A' }),
    });
    assert.equal(revRes.status, 403);
    srv.data.get('admins')!.set('fb_master_admin', {
      uid: 'fb_master_admin',
      email: MASTER_ADMIN_EMAIL_RESET_POLICY,
      role: 'master_admin',
      status: 'active',
      active: true,
      revoked: false,
    });

    // 5. Missing authTime -> 401 REAUTH_REQUIRED
    srv.setCaller({
      uid: 'fb_master_admin',
      email: MASTER_ADMIN_EMAIL_RESET_POLICY,
      emailVerified: true,
      idToken: 'tok',
    });
    const noReauth = await fetch(`${srv.baseUrl}/api/admin/academic/delete-subject`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ subjectId: 'subj_os_3a', confirmName: 'Operating Systems' }),
    });
    assert.equal(noReauth.status, 401);
    assert.equal(((await noReauth.json()) as any).code, 'REAUTH_REQUIRED');

    // 6. Stale authTime -> 401 REAUTH_EXPIRED
    srv.setCaller({
      uid: 'fb_master_admin',
      email: MASTER_ADMIN_EMAIL_RESET_POLICY,
      emailVerified: true,
      authTime: Math.floor(srv.getNowMs() / 1000) - (REAUTH_MAX_AGE_SECONDS + 10),
      idToken: 'tok',
    });
    const staleReauth = await fetch(`${srv.baseUrl}/api/admin/academic/delete-class`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ classId: 'cls_bscs_3a', confirmName: 'BSCS 3A' }),
    });
    assert.equal(staleReauth.status, 401);
    assert.equal(((await staleReauth.json()) as any).code, 'REAUTH_EXPIRED');

    // 7. Confirmation name mismatch -> 400 CONFIRMATION_MISMATCH (no records touched)
    srv.setCaller({
      uid: 'fb_master_admin',
      email: MASTER_ADMIN_EMAIL_RESET_POLICY,
      emailVerified: true,
      authTime: Math.floor(srv.getNowMs() / 1000),
      idToken: 'tok',
    });
    const mismatchSubj = await fetch(`${srv.baseUrl}/api/admin/academic/delete-subject`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ subjectId: 'subj_os_3a', confirmName: 'Wrong Subject Name' }),
    });
    assert.equal(mismatchSubj.status, 400);
    assert.equal(((await mismatchSubj.json()) as any).code, 'CONFIRMATION_MISMATCH');
    assert.ok(srv.data.get('subjects')?.has('subj_os_3a'));

    const mismatchClass = await fetch(`${srv.baseUrl}/api/admin/academic/delete-class`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ classId: 'cls_bscs_3a', confirmName: 'BSCS 9Z' }),
    });
    assert.equal(mismatchClass.status, 400);
    assert.equal(((await mismatchClass.json()) as any).code, 'CONFIRMATION_MISMATCH');
    assert.ok(srv.data.get('classes')?.has('cls_bscs_3a'));
  } finally {
    await srv.close();
  }
});

test('Audit endpoints return accurate blast-radius dependency counts for subjects and classes', async () => {
  const srv = await startAcademicTestServer();
  try {
    srv.setCaller({
      uid: 'fb_master_admin',
      email: MASTER_ADMIN_EMAIL_RESET_POLICY,
      emailVerified: true,
      authTime: Math.floor(srv.getNowMs() / 1000),
      idToken: 'tok',
    });

    const subjAuditRes = await fetch(`${srv.baseUrl}/api/admin/academic/audit-subject`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok' },
      body: JSON.stringify({ subjectId: 'subj_os_3a' }),
    });
    assert.equal(subjAuditRes.status, 200);
    const subjReport: any = await subjAuditRes.json();
    assert.equal(subjReport.subjectId, 'subj_os_3a');
    assert.equal(subjReport.assignmentsCount, 1);
    assert.equal(subjReport.submissionsCount, 1);
    assert.equal(subjReport.documentsCount, 1);
    assert.equal(subjReport.noticesCount, 1);
    assert.equal(subjReport.announcementsCount, 1);
    assert.equal(subjReport.questionsCount, 1);
    assert.equal(subjReport.schedulesCount, 3); // schedule + draft + override
    assert.equal(subjReport.invitationsCount, 1);
    assert.equal(subjReport.activeTeacherAssignmentsCount, 1);
    assert.equal(subjReport.affectedTeachersCount, 1);
    assert.equal(subjReport.affectedRegisteredStudentsCount, 3); // 3A student + 3A CR + direct-OS student
    assert.equal(subjReport.hasDependencies, true);

    const clsAuditRes = await fetch(`${srv.baseUrl}/api/admin/academic/audit-class`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok' },
      body: JSON.stringify({ classId: 'cls_bscs_3a' }),
    });
    assert.equal(clsAuditRes.status, 200);
    const clsReport: any = await clsAuditRes.json();
    assert.equal(clsReport.classId, 'cls_bscs_3a');
    assert.equal(clsReport.classLabel, 'BSCS 3A');
    assert.equal(clsReport.subjectsInClassCount, 2);
    assert.equal(clsReport.enrolledStudentsCount, 2); // student_3a + cr_3a
    assert.equal(clsReport.attendanceSessionsCount, 1);
    assert.equal(clsReport.schedulesCount, 2); // schedule + draft
    assert.equal(clsReport.activeCRCount, 1);
    assert.equal(clsReport.assignmentsCount, 2); // asgn_os_1 + asgn_db_1
    assert.equal(clsReport.legacyStudentsCount, 1);
    assert.equal(clsReport.hasDependencies, true);
  } finally {
    await srv.close();
  }
});

test('Subject Permanent Cascade: purges all linked data, protects multi-subject teachers and Master Admin, removes single-subject teacher', async () => {
  const srv = await startAcademicTestServer();
  try {
    srv.setCaller({
      uid: 'fb_master_admin',
      email: MASTER_ADMIN_EMAIL_RESET_POLICY,
      emailVerified: true,
      authTime: Math.floor(srv.getNowMs() / 1000),
      idToken: 'tok',
    });

    // 1. Delete single-teacher subject: Operating Systems (subj_os_3a)
    const delOsRes = await fetch(`${srv.baseUrl}/api/admin/academic/delete-subject`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok' },
      body: JSON.stringify({ subjectId: 'subj_os_3a', confirmName: 'Operating Systems' }),
    });
    assert.equal(delOsRes.status, 200);
    const osSummary: any = await delOsRes.json();
    assert.equal(osSummary.success, true);
    assert.equal(osSummary.isArchived, false);
    assert.equal(osSummary.isPermanentlyDeleted, true);
    assert.deepEqual(osSummary.deletedSubjectIds, ['subj_os_3a']);

    // Verify complete removal across collections
    assert.equal(srv.data.get('subjects')?.has('subj_os_3a'), false);
    assert.equal(srv.data.get('subjectInvitations')?.has('inv_os'), false);
    assert.equal(srv.data.get('subjectTeacherAssignments')?.has('sta_os'), false);
    assert.equal(srv.data.get('invitationRedemptions')?.has('red_os'), false);
    assert.equal(srv.data.get('subjectRevocationHistory')?.has('rev_os'), false);
    assert.equal(srv.data.get('assignments')?.has('asgn_os_1'), false);
    assert.equal(srv.data.get('submissions')?.has('sub_os_1'), false);
    assert.equal(srv.data.get('documents')?.has('doc_os_1'), false);
    assert.equal(srv.data.get('notices')?.has('not_os_1'), false);
    assert.equal(srv.data.get('announcements')?.has('ann_os_1'), false);
    assert.equal(srv.data.get('subjectQuestions')?.has('q_os_1'), false);
    assert.equal(srv.data.get('subjectQuestions/q_os_1/replies')?.size, 0);
    assert.equal(srv.data.get('notifications')?.has('notif_os_1'), false);
    assert.equal(srv.data.get('scheduleOverrides')?.has('ov_os'), false);

    // Schedule & draft slots for subj_os_3a removed while subj_db_3a slots remain intact
    const sch3a = srv.data.get('schedules')?.get('BSCS_3A');
    assert.equal(sch3a?.items.length, 1);
    assert.equal(sch3a?.items[0].subjectId, 'subj_db_3a');
    const draft3a = srv.data.get('scheduleDrafts')?.get('draft_BSCS_3A');
    assert.equal(draft3a?.items.length, 1);
    assert.equal(draft3a?.items[0].subjectId, 'subj_db_3a');

    // Single-subject teacher & direct subject-registered user removed (+ Auth delete called)
    assert.equal(srv.data.get('users')?.has('fb_teacher_single'), false);
    assert.equal(srv.data.get('teacherAssignments')?.has('ta_single'), false);
    assert.equal(srv.data.get('teacherProfiles')?.has('fb_teacher_single'), false);
    assert.equal(srv.data.get('users')?.has('fb_student_direct_os'), false);
    assert.ok(srv.deletedAuthUids.includes('fb_teacher_single'));
    assert.ok(srv.deletedAuthUids.includes('fb_student_direct_os'));

    // Master Admin NEVER deleted, only pruned subj_os_3a from assignedSubjects
    const masterDoc = srv.data.get('users')?.get('fb_master_admin');
    assert.ok(masterDoc);
    assert.deepEqual(masterDoc?.assignedSubjects, []);
    assert.equal(srv.deletedAuthUids.includes('fb_master_admin'), false);

    // 2. Delete Database Systems (subj_db_3a), taught by multi-subject teacher Prof. Sana
    const delDbRes = await fetch(`${srv.baseUrl}/api/admin/academic/delete-subject`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok' },
      body: JSON.stringify({ subjectId: 'subj_db_3a', confirmName: 'Database Systems' }),
    });
    assert.equal(delDbRes.status, 200);
    const dbSummary: any = await delDbRes.json();
    assert.ok(dbSummary.preservedMultiSubjectTeacherIds.includes('fb_teacher_multi'));

    // Multi-subject teacher retains account, teacherProfiles, and teacherAssignments with subj_ai_3b intact
    const multiTeacherUser = srv.data.get('users')?.get('fb_teacher_multi');
    assert.ok(multiTeacherUser);
    assert.deepEqual(multiTeacherUser?.assignedSubjects, ['subj_ai_3b']);
    assert.ok(srv.data.get('teacherProfiles')?.has('fb_teacher_multi'));
    const multiTa = srv.data.get('teacherAssignments')?.get('ta_multi');
    assert.ok(multiTa);
    assert.deepEqual(multiTa?.assignedSubjects, ['subj_ai_3b']);
    assert.equal(srv.deletedAuthUids.includes('fb_teacher_multi'), false);

    // Other class subjects & nested replies remain untouched
    assert.ok(srv.data.get('subjects')?.has('subj_ai_3b'));
    assert.ok(srv.data.get('subjectQuestions/q_ai_1/replies')?.has('rep_ai_1'));
    assert.ok((srv.data.get('auditLogs')?.size || 0) >= 2);
  } finally {
    await srv.close();
  }
});

test('Class/Section Permanent Cascade: removes class, class-scoped subjects, CR, students, attendance, schedules while preserving other classes and Master Admin', async () => {
  const srv = await startAcademicTestServer();
  try {
    srv.setCaller({
      uid: 'fb_master_admin',
      email: MASTER_ADMIN_EMAIL_RESET_POLICY,
      emailVerified: true,
      authTime: Math.floor(srv.getNowMs() / 1000),
      idToken: 'tok',
    });

    const delClassRes = await fetch(`${srv.baseUrl}/api/admin/academic/delete-class`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok' },
      body: JSON.stringify({ classId: 'cls_bscs_3a', confirmName: 'BSCS 3A' }),
    });
    assert.equal(delClassRes.status, 200);
    const summary: any = await delClassRes.json();
    assert.equal(summary.success, true);
    assert.equal(summary.isArchived, false);
    assert.equal(summary.isPermanentlyDeleted, true);
    assert.ok(summary.deletedSubjectIds.includes('subj_os_3a'));
    assert.ok(summary.deletedSubjectIds.includes('subj_db_3a'));
    assert.equal(summary.deletedSubjectIds.includes('subj_ai_3b'), false);

    // Class BSCS 3A and all dependent data completely deleted
    assert.equal(srv.data.get('classes')?.has('cls_bscs_3a'), false);
    assert.equal(srv.data.get('subjects')?.has('subj_os_3a'), false);
    assert.equal(srv.data.get('subjects')?.has('subj_db_3a'), false);
    assert.equal(srv.data.get('crAssignments')?.has('cr_3a'), false);
    assert.equal(srv.data.get('attendanceSessions')?.has('att_3a_1'), false);
    assert.equal(srv.data.get('schedules')?.has('BSCS_3A'), false);
    assert.equal(srv.data.get('scheduleDrafts')?.has('draft_BSCS_3A'), false);
    assert.equal(srv.data.get('scheduleOverrides')?.has('ov_os'), false);
    assert.equal(srv.data.get('scheduleHistory')?.has('hist_3a'), false);
    assert.equal(srv.data.get('notices')?.has('not_3a_general'), false);
    assert.equal(srv.data.get('students')?.has('leg_3a'), false);
    assert.equal(srv.data.get('users')?.has('fb_student_3a'), false);
    assert.equal(srv.data.get('users')?.has('fb_cr_3a'), false);
    assert.equal(srv.data.get('notifications')?.has('notif_3a_user'), false);
    assert.ok(srv.deletedAuthUids.includes('fb_student_3a'));
    assert.ok(srv.deletedAuthUids.includes('fb_cr_3a'));
    assert.ok(srv.deletedAuthUids.includes('fb_teacher_single'));

    // Class BSCS 3B, its students, its subjects, and multi-class teacher Prof. Sana are preserved
    assert.ok(srv.data.get('classes')?.has('cls_bscs_3b'));
    assert.ok(srv.data.get('subjects')?.has('subj_ai_3b'));
    assert.ok(srv.data.get('users')?.has('fb_student_3b'));
    assert.ok(srv.data.get('attendanceSessions')?.has('att_3b_1'));
    assert.ok(srv.data.get('schedules')?.has('BSCS_3B'));
    assert.ok(srv.data.get('scheduleOverrides')?.has('ov_ai'));
    assert.ok(srv.data.get('scheduleHistory')?.has('hist_3b'));
    assert.ok(srv.data.get('students')?.has('leg_3b'));
    assert.ok(srv.data.get('notifications')?.has('notif_3b_user'));
    assert.ok(srv.data.get('users')?.has('fb_teacher_multi'));
    assert.deepEqual(srv.data.get('users')?.get('fb_teacher_multi')?.assignedSubjects, ['subj_ai_3b']);
    assert.ok(srv.data.get('users')?.has('fb_master_admin'));
  } finally {
    await srv.close();
  }
});

test('Archived records exclusion & Archived UI removal checks', () => {
  // 1. Archive predicate filters all legacy archived representations
  assert.equal(isArchivedSubjectRecord({ isArchived: true }), true);
  assert.equal(isArchivedSubjectRecord({ status: 'Archived' }), true);
  assert.equal(isArchivedSubjectRecord({ deactivated: true }), true);
  assert.equal(isArchivedSubjectRecord({ status: 'Assigned', isArchived: false }), false);

  assert.equal(isArchivedClassRecord({ isArchived: true }), true);
  assert.equal(isArchivedClassRecord({ status: 'Archived' }), true);
  assert.equal(isArchivedClassRecord({ deactivated: true }), true);
  assert.equal(isArchivedClassRecord({ status: 'Active', isArchived: false }), false);

  // 2. Cache automatically drops any record marked archived
  resetSubjectsCache();
  updateSubjectInCache({ id: 's_active', name: 'Algorithms', code: 'CS-201', creditHours: 3, status: 'Unassigned' });
  updateSubjectInCache({ id: 's_legacy', name: 'Legacy', code: 'CS-001', creditHours: 3, isArchived: true });
  assert.deepEqual(
    getCachedSubjects().map((s) => s.id),
    ['s_active']
  );
  resetSubjectsCache();
  resetClassesCache();
  assert.deepEqual(getCachedClasses(), []);

  // 3. Static checks: Archived UI tabs, Restore actions, and soft-archive helpers are gone
  const root = process.cwd();
  const subjView = fs.readFileSync(path.join(root, 'src/components/admin/SubjectsManagementView.tsx'), 'utf8');
  const clsView = fs.readFileSync(path.join(root, 'src/components/admin/ClassesSectionsView.tsx'), 'utf8');
  const subjService = fs.readFileSync(path.join(root, 'src/lib/subjectService.ts'), 'utf8');
  const clsService = fs.readFileSync(path.join(root, 'src/lib/classService.ts'), 'utf8');

  assert.equal(subjView.includes('restoreCurriculumSubject'), false);
  assert.equal(subjView.includes('Archive Subject'), false);
  assert.equal(subjView.includes("filterTab === 'Archived'"), false);
  assert.ok(subjView.includes('Permanently Delete Everything'));

  assert.equal(clsView.includes('restoreClassSection'), false);
  assert.equal(clsView.includes('Archive Class'), false);
  assert.equal(clsView.includes("filterTab === 'Archived'"), false);
  assert.ok(clsView.includes('Permanently Delete Class & Everything'));

  assert.equal(subjService.includes('restoreCurriculumSubject'), false);
  assert.equal(clsService.includes('restoreClassSection'), false);

  const structureView = fs.readFileSync(path.join(root, 'src/components/admin/AcademicStructureView.tsx'), 'utf8');
  assert.equal(structureView.includes('Subject Catalog'), false);
  assert.equal(structureView.includes("filterTab === 'Archived'"), false);
  assert.equal(structureView.includes('Archive Class'), false);
  assert.ok(structureView.includes('executePermanentAcademicClassDeletion'));
  assert.ok(structureView.includes('executePermanentSectionDeletion'));
});

test('Hierarchical Academic Class & Section Permanent Cascade: audits and purges academicClasses, academicSections, section offerings, enrollments, and students', async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const { data, adapter } = createAcademicTestDb({
    admins: {
      fb_master_admin: {
        uid: 'fb_master_admin',
        email: MASTER_ADMIN_EMAIL_RESET_POLICY,
        role: 'master_admin',
        status: 'active',
        active: true,
        revoked: false,
      },
    },
    users: {
      fb_master_admin: {
        uid: 'fb_master_admin',
        email: MASTER_ADMIN_EMAIL_RESET_POLICY,
        role: 'master_admin',
        roles: ['master_admin'],
        emailVerified: true,
        status: 'active',
      },
      stu_bsse_a: {
        uid: 'stu_bsse_a',
        email: 'stu.a@awkum.edu.pk',
        role: 'student',
        roles: ['student'],
        classId: 'cls_bsse',
        sectionId: 'sec_bsse_a',
        assignedClass: 'BSSE - Sec-A',
        status: 'active',
      },
      stu_bsse_b: {
        uid: 'stu_bsse_b',
        email: 'stu.b@awkum.edu.pk',
        role: 'student',
        roles: ['student'],
        classId: 'cls_bsse',
        sectionId: 'sec_bsse_b',
        assignedClass: 'BSSE - Sec-B',
        status: 'active',
      },
    },
    academicClasses: {
      cls_bsse: {
        id: 'cls_bsse',
        name: 'BSSE',
        department: 'Software Engineering',
        academicSession: 'Fall 2026',
        status: 'active',
        registrationOpen: true,
      },
    },
    sections: {
      sec_bsse_a: {
        id: 'sec_bsse_a',
        classId: 'cls_bsse',
        className: 'BSSE',
        name: 'A',
        label: 'BSSE - Sec-A',
        status: 'active',
        registrationOpen: true,
      },
      sec_bsse_b: {
        id: 'sec_bsse_b',
        classId: 'cls_bsse',
        className: 'BSSE',
        name: 'B',
        label: 'BSSE - Sec-B',
        status: 'active',
        registrationOpen: true,
      },
    },
    subjects: {
      off_se_a: {
        id: 'off_se_a',
        name: 'Software Engineering',
        code: 'SE-201',
        classId: 'cls_bsse',
        className: 'BSSE',
        sectionId: 'sec_bsse_a',
        sectionName: 'A',
        assignedClass: 'BSSE - Sec-A',
      },
      off_se_b: {
        id: 'off_se_b',
        name: 'Software Engineering',
        code: 'SE-201',
        classId: 'cls_bsse',
        className: 'BSSE',
        sectionId: 'sec_bsse_b',
        sectionName: 'B',
        assignedClass: 'BSSE - Sec-B',
      },
    },
    studentEnrollments: {
      enr_a: { id: 'enr_a', classId: 'cls_bsse', sectionId: 'sec_bsse_a', studentUid: 'stu_bsse_a', status: 'active' },
      enr_b: { id: 'enr_b', classId: 'cls_bsse', sectionId: 'sec_bsse_b', studentUid: 'stu_bsse_b', status: 'active' },
    },
  });

  const adminCaller: AcademicDeletionCaller = {
    uid: 'fb_master_admin',
    email: MASTER_ADMIN_EMAIL_RESET_POLICY,
    emailVerified: true,
    authTime: nowSec - 10,
    idToken: 'tok_master',
  };

  const app = await createServerApp({
    skipVite: true,
    academicDeletionDbOverride: adapter,
    academicDeletionAuthDeleteOverride: async () => {},
    verifyCallerOverride: async (req) => {
      const auth = String(req.headers.authorization || '');
      return auth === 'Bearer tok_master' ? adminCaller : null;
    },
  });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Audit Section A
    const secAuditRes = await fetch(`${baseUrl}/api/admin/academic/audit-section`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok_master' },
      body: JSON.stringify({ sectionId: 'sec_bsse_a' }),
    });
    assert.equal(secAuditRes.status, 200);
    const secAudit = await secAuditRes.json();
    assert.equal(secAudit.subjectsCount, 1);
    assert.equal(secAudit.enrollmentsCount, 1);

    // 2. Delete Section A -> Section B remains completely intact
    const secDelRes = await fetch(`${baseUrl}/api/admin/academic/delete-section`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok_master' },
      body: JSON.stringify({ sectionId: 'sec_bsse_a', confirmName: 'BSSE - Sec-A' }),
    });
    assert.equal(secDelRes.status, 200);
    assert.equal(data.get('sections')?.has('sec_bsse_a'), false);
    assert.equal(data.get('sections')?.has('sec_bsse_b'), true);
    assert.equal(data.get('subjects')?.has('off_se_a'), false);
    assert.equal(data.get('subjects')?.has('off_se_b'), true);
    assert.equal(data.get('users')?.has('stu_bsse_a'), false);
    assert.equal(data.get('users')?.has('stu_bsse_b'), true);

    // 3. Audit & Delete Academic Class BSSE -> purges remaining Section B, offering, student, and class itself
    const clsAuditRes = await fetch(`${baseUrl}/api/admin/academic/audit-academic-class`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok_master' },
      body: JSON.stringify({ classId: 'cls_bsse' }),
    });
    assert.equal(clsAuditRes.status, 200);
    const clsAudit = await clsAuditRes.json();
    assert.equal(clsAudit.sectionsCount, 1);
    assert.equal(clsAudit.subjectsCount, 1);

    const clsDelRes = await fetch(`${baseUrl}/api/admin/academic/delete-academic-class`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok_master' },
      body: JSON.stringify({ classId: 'cls_bsse', confirmName: 'BSSE' }),
    });
    assert.equal(clsDelRes.status, 200);
    assert.equal(data.get('academicClasses')?.has('cls_bsse'), false);
    assert.equal(data.get('sections')?.size ?? 0, 0);
    assert.equal(data.get('subjects')?.size ?? 0, 0);
    assert.equal(data.get('users')?.has('stu_bsse_b'), false);
    assert.equal(data.get('users')?.has('fb_master_admin'), true);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Safe Subject Removal / Archive: audits, revokes unclaimed invitations, safely archives legacy PF (PF100) and ENGLISH (ENG1000), protects active teachers and Section Subject Offerings', async () => {
  const { data, adapter } = createAcademicTestDb({
    admins: {
      fb_master_admin: {
        uid: 'fb_master_admin',
        email: MASTER_ADMIN_EMAIL_RESET_POLICY,
        role: 'master_admin',
        status: 'active',
        active: true,
        revoked: false,
      },
    },
    users: {
      fb_master_admin: {
        uid: 'fb_master_admin',
        email: MASTER_ADMIN_EMAIL_RESET_POLICY,
        role: 'master_admin',
        roles: ['master_admin'],
        emailVerified: true,
        status: 'active',
      },
      gbj22OWZzyeTf6eDHr1rsclCXHm2: {
        uid: 'gbj22OWZzyeTf6eDHr1rsclCXHm2',
        email: 'safiaqadir59500@gmail.com',
        name: 'Danish',
        role: 'teacher',
        roles: ['teacher'],
        teacherStatus: 'active',
        assignedSubjects: ['off_bsse_fall_2026_2b_pf1'],
        status: 'active',
      },
    },
    subjects: {
      // Target Legacy #1: PF (PF100)
      subj_pf100_1794972358607: {
        id: 'subj_pf100_1794972358607',
        name: 'PF',
        code: 'PF100',
        creditHours: 3,
        assignedClass: null,
        status: 'Unassigned',
        isActive: true,
        assignedTeacher: null,
        teacherUid: null,
        teacherEmail: null,
      },
      // Target Legacy #2: ENGLISH (ENG1000)
      subj_eng1000_1794809922869: {
        id: 'subj_eng1000_1794809922869',
        name: 'ENGLISH',
        code: 'ENG1000',
        creditHours: 3,
        assignedClass: null,
        status: 'Unassigned',
        isActive: true,
        assignedTeacher: null,
        teacherUid: null,
        teacherEmail: null,
      },
      // Newer Class-Wise Offering sharing code PF100 — MUST NOT BE AFFECTED
      off_bsse_fall_2026_1a_pf100: {
        id: 'off_bsse_fall_2026_1a_pf100',
        name: 'Programming Fundamental',
        code: 'PF100',
        creditHours: 3,
        assignedClass: 'BSSE 1A',
        classId: 'acls_bsse_fall_2026',
        sectionId: 'sec_bsse_fall_2026_1a',
        catalogSubjectId: 'cat_pf100',
        status: 'Unassigned',
        offeringStatus: 'active',
        isArchived: false,
        isActive: true,
        invitationCode: 'PF10-JB952W',
      },
      // Newer Class-Wise Offering with active teacher — MUST BE PROTECTED
      off_bsse_fall_2026_2b_pf1: {
        id: 'off_bsse_fall_2026_2b_pf1',
        name: 'Programing',
        code: 'PF1',
        creditHours: 3,
        assignedClass: 'BSSE 2B',
        classId: 'acls_bsse_fall_2026',
        sectionId: 'sec_bsse_fall_2026_2b',
        catalogSubjectId: 'cat_pf1',
        status: 'Assigned',
        offeringStatus: 'active',
        isArchived: false,
        isActive: true,
        assignedTeacher: 'Danish',
        teacherUid: 'gbj22OWZzyeTf6eDHr1rsclCXHm2',
        teacherEmail: 'safiaqadir59500@gmail.com',
      },
      // Unused legacy subject with zero invitations or dependencies -> eligible for clean delete
      subj_unused_clean: {
        id: 'subj_unused_clean',
        name: 'Draft Subject',
        code: 'TMP101',
        creditHours: 3,
        assignedClass: null,
        status: 'Unassigned',
        isActive: true,
      },
    },
    subjectInvitations: {
      inv_subj_pf100_1794972358607_2a8dbb6e6e70: {
        id: 'inv_subj_pf100_1794972358607_2a8dbb6e6e70',
        subjectId: 'subj_pf100_1794972358607',
        subjectName: 'PF',
        subjectCode: 'PF100',
        invitationCode: 'PF10-5AW8WZ',
        status: 'active',
        maxUses: 1,
        usedCount: 0,
        redemptions: [],
      },
      inv_subj_eng1000_1794809922869_99b93821c3f5: {
        id: 'inv_subj_eng1000_1794809922869_99b93821c3f5',
        subjectId: 'subj_eng1000_1794809922869',
        subjectName: 'ENGLISH',
        subjectCode: 'ENG1000',
        invitationCode: 'ENG1-EK6FK9',
        status: 'active',
        maxUses: 1,
        usedCount: 0,
        redemptions: [],
      },
      inv_off_pf100_bsse_1a: {
        id: 'inv_off_pf100_bsse_1a',
        subjectId: 'off_bsse_fall_2026_1a_pf100',
        subjectName: 'Programming Fundamental',
        subjectCode: 'PF100',
        invitationCode: 'PF10-JB952W',
        status: 'active',
        maxUses: 1,
        usedCount: 0,
        redemptions: [],
      },
    },
    subjectTeacherAssignments: {
      sta_off_bsse_fall_2026_2b_pf1: {
        id: 'sta_off_bsse_fall_2026_2b_pf1',
        subjectId: 'off_bsse_fall_2026_2b_pf1',
        teacherUid: 'gbj22OWZzyeTf6eDHr1rsclCXHm2',
        teacherEmail: 'safiaqadir59500@gmail.com',
        status: 'active',
      },
    },
    documents: {
      // Name-matched document scoped to BSSE 1A must NEVER cross-match legacy PF (assignedClass: null)
      doc_bsse_1a_pf: {
        id: 'doc_bsse_1a_pf',
        subjectName: 'PF',
        assignedClass: 'BSSE 1A',
        title: 'BSSE 1A Lecture 1',
      },
    },
  });

  let activeCaller: AcademicDeletionCaller | null = null;
  const app = await createServerApp({
    skipVite: true,
    academicDeletionDbOverride: adapter,
    academicDeletionNowOverride: () => 1_765_000_000_000,
    verifyCallerOverride: async (req) => {
      if (!activeCaller) return null;
      const auth = String(req.headers.authorization || '');
      return auth.startsWith('Bearer ') ? activeCaller : null;
    },
  });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const headers = { 'Content-Type': 'application/json', Authorization: 'Bearer tok' };

  try {
    // 1. Authorization gates: unauthenticated -> 401, non-admin teacher -> 403
    activeCaller = null;
    const unauthRes = await fetch(`${baseUrl}/api/admin/academic/safe-remove-subject`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ subjectId: 'subj_pf100_1794972358607', mode: 'auto' }),
    });
    assert.equal(unauthRes.status, 401);

    activeCaller = {
      uid: 'gbj22OWZzyeTf6eDHr1rsclCXHm2',
      email: 'safiaqadir59500@gmail.com',
      emailVerified: true,
      idToken: 'tok',
    };
    const teacherRes = await fetch(`${baseUrl}/api/admin/academic/safe-remove-subject`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ subjectId: 'subj_pf100_1794972358607', mode: 'auto' }),
    });
    assert.equal(teacherRes.status, 403);

    // Switch to authorized Master Admin
    activeCaller = {
      uid: 'fb_master_admin',
      email: MASTER_ADMIN_EMAIL_RESET_POLICY,
      emailVerified: true,
      idToken: 'tok',
    };

    // 2. Audit legacy PF (PF100): sees 1 unclaimed invitation, 0 cross-matched BSSE 1A docs, recommends 'archive'
    const auditPfRes = await fetch(`${baseUrl}/api/admin/academic/audit-subject`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ subjectId: 'subj_pf100_1794972358607' }),
    });
    assert.equal(auditPfRes.status, 200);
    const auditPf: any = await auditPfRes.json();
    assert.equal(auditPf.isLegacySubject, true);
    assert.equal(auditPf.hasActiveTeacher, false);
    assert.equal(auditPf.invitationsCount, 1);
    assert.equal(auditPf.unclaimedInvitationsCount, 1);
    assert.equal(auditPf.documentsCount, 0); // BSSE 1A doc did NOT cross-match!
    assert.equal(auditPf.recommendedAction, 'archive');

    // 3. Refuses destructive delete when invitations exist (409 DEPENDENCIES_EXIST)
    const blockedDeleteRes = await fetch(`${baseUrl}/api/admin/academic/safe-remove-subject`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ subjectId: 'subj_pf100_1794972358607', mode: 'delete' }),
    });
    assert.equal(blockedDeleteRes.status, 409);
    assert.equal(((await blockedDeleteRes.json()) as any).code, 'DEPENDENCIES_EXIST');
    assert.equal(data.get('subjects')?.get('subj_pf100_1794972358607')?.status, 'Unassigned');

    // 4. Blocks removal of active-teacher offering off_bsse_fall_2026_2b_pf1 (409 ACTIVE_TEACHER_ASSIGNED)
    const blockedTeacherRes = await fetch(`${baseUrl}/api/admin/academic/safe-remove-subject`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ subjectId: 'off_bsse_fall_2026_2b_pf1', mode: 'archive' }),
    });
    assert.equal(blockedTeacherRes.status, 409);
    assert.equal(((await blockedTeacherRes.json()) as any).code, 'ACTIVE_TEACHER_ASSIGNED');

    // 5. Safely archive legacy PF (PF100) and ENGLISH (ENG1000)
    const archivePfRes = await fetch(`${baseUrl}/api/admin/academic/safe-remove-subject`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        subjectId: 'subj_pf100_1794972358607',
        mode: 'auto',
        reason: 'Remove legacy pre-offering PF100 subject',
      }),
    });
    assert.equal(archivePfRes.status, 200);
    const archivePf: any = await archivePfRes.json();
    assert.equal(archivePf.actionTaken, 'archived');
    assert.equal(archivePf.isArchived, true);
    assert.deepEqual(archivePf.revokedInvitationIds, ['inv_subj_pf100_1794972358607_2a8dbb6e6e70']);

    const archiveEngRes = await fetch(`${baseUrl}/api/admin/academic/safe-remove-subject`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        subjectId: 'subj_eng1000_1794809922869',
        mode: 'auto',
        reason: 'Remove legacy pre-offering ENG1000 subject',
      }),
    });
    assert.equal(archiveEngRes.status, 200);
    const archiveEng: any = await archiveEngRes.json();
    assert.equal(archiveEng.actionTaken, 'archived');
    assert.equal(archiveEng.isArchived, true);
    assert.deepEqual(archiveEng.revokedInvitationIds, ['inv_subj_eng1000_1794809922869_99b93821c3f5']);

    // Verify archived Firestore state & revoked invitations
    const pfDoc = data.get('subjects')?.get('subj_pf100_1794972358607');
    assert.equal(pfDoc?.isArchived, true);
    assert.equal(pfDoc?.isActive, false);
    assert.equal(pfDoc?.status, 'Archived');
    assert.equal(pfDoc?.offeringStatus, 'archived');
    assert.equal(isArchivedSubjectRecord(pfDoc), true);
    assert.equal(
      data.get('subjectInvitations')?.get('inv_subj_pf100_1794972358607_2a8dbb6e6e70')?.status,
      'revoked'
    );

    const engDoc = data.get('subjects')?.get('subj_eng1000_1794809922869');
    assert.equal(engDoc?.isArchived, true);
    assert.equal(engDoc?.status, 'Archived');
    assert.equal(engDoc?.offeringStatus, 'archived');
    assert.equal(
      data.get('subjectInvitations')?.get('inv_subj_eng1000_1794809922869_99b93821c3f5')?.status,
      'revoked'
    );

    // Idempotent retry on already archived subject returns success without side effects
    const retryRes = await fetch(`${baseUrl}/api/admin/academic/safe-remove-subject`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ subjectId: 'subj_pf100_1794972358607', mode: 'auto' }),
    });
    assert.equal(retryRes.status, 200);
    assert.equal(((await retryRes.json()) as any).alreadyArchived, true);

    // 6. Clean permanent delete succeeds ONLY when zero dependencies & zero invitations exist
    const delCleanRes = await fetch(`${baseUrl}/api/admin/academic/safe-remove-subject`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ subjectId: 'subj_unused_clean', mode: 'delete' }),
    });
    assert.equal(delCleanRes.status, 200);
    const delClean: any = await delCleanRes.json();
    assert.equal(delClean.actionTaken, 'deleted');
    assert.equal(delClean.isPermanentlyDeleted, true);
    assert.equal(data.get('subjects')?.has('subj_unused_clean'), false);

    // 7. Verify newer Section Subject Offerings, active teacher, and unrelated invitations are 100% untouched
    const offPf100 = data.get('subjects')?.get('off_bsse_fall_2026_1a_pf100');
    assert.equal(offPf100?.status, 'Unassigned');
    assert.equal(offPf100?.offeringStatus, 'active');
    assert.equal(offPf100?.isArchived, false);
    assert.equal(data.get('subjectInvitations')?.get('inv_off_pf100_bsse_1a')?.status, 'active');

    const offPf1 = data.get('subjects')?.get('off_bsse_fall_2026_2b_pf1');
    assert.equal(offPf1?.status, 'Assigned');
    assert.equal(offPf1?.assignedTeacher, 'Danish');
    assert.equal(data.get('subjectTeacherAssignments')?.get('sta_off_bsse_fall_2026_2b_pf1')?.status, 'active');
    assert.ok(data.get('documents')?.has('doc_bsse_1a_pf'));
    assert.ok((data.get('auditLogs')?.size || 0) >= 3);

    // 8. Archive predicate & Firestore rules hardening checks
    assert.equal(isArchivedSubjectRecord({ offeringStatus: 'archived' }), true);
    assert.equal(isArchivedSubjectRecord({ status: 'archived' }), true);
    const rulesContent = fs.readFileSync(path.join(process.cwd(), 'firestore.rules'), 'utf8');
    assert.ok(
      rulesContent.includes("get('offeringStatus', 'active') != 'archived'"),
      'firestore.rules must block non-admin writes against archived subjects'
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});



