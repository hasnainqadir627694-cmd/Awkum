import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  normalizeUserRecord,
  grantCRAccess,
  revokeCRAccess,
  grantTeacherAccess,
  revokeTeacherAccess,
  deleteUserAccountCompletely,
} from '../authService';
import {
  saveCurriculumSubject,
  assignSubjectTeacher,
  revokeSubjectTeacher,
  vacateSubjectsForTeacher,
} from '../subjectService';
import {
  generateTeacherInvitation,
  revokeTeacherInvitation,
} from '../teacherInvitationService';
import {
  normalizeClassKey,
  evaluateProfileImageVisibility,
  canViewerSeeStudentProfileImage,
} from '../profileImagePolicy';
import { AdminUser, isUserCR } from '../../data/adminData';

test('normalizeUserRecord preserves teacher revocation state and blocks Student/CR downgrade', () => {
  const uid = 'TeacherUid1234567890';
  const normalized = normalizeUserRecord(uid, {
    id: `u-${uid}`,
    uid,
    name: 'Dr. Kamran Tariq',
    email: 'kamran.tariq@awkum.edu.pk',
    role: 'student', // Even if stale data attempted to downgrade to student
    roles: ['student', 'cr'],
    isCR: true,
    crStatus: 'active',
    teacherStatus: 'revoked',
    teacherRevokedAt: '2026-11-15T12:00:00.000Z',
    teacherRevokedBy: 'hasnainbuilds724656@gmail.com',
    teacherRevocationReason: 'Term ended',
    teacherRevocationSubject: 'Data Structures & Algorithms (CS-201)',
    assignedSubjects: ['CS-201'],
    assignedClasses: ['BSSE 1A'],
    status: 'active',
  });

  assert.equal(normalized.role, 'teacher');
  assert.deepEqual(normalized.roles, ['teacher']);
  assert.equal(normalized.isCR, false);
  assert.equal(normalized.crStatus, 'none');
  assert.equal(normalized.teacherStatus, 'revoked');
  assert.equal(normalized.teacherRevokedBy, 'hasnainbuilds724656@gmail.com');
  assert.equal(normalized.teacherRevocationReason, 'Term ended');
  assert.equal(
    normalized.teacherRevocationSubject,
    'Data Structures & Algorithms (CS-201)'
  );
  assert.equal(isUserCR(normalized), false);
});

test('isUserCR blocks revoked teachers while preserving Dual-Experience CR privileges for active CRs', () => {
  const revokedTeacherWithStaleCR: AdminUser = {
    id: 'u-t-revoked',
    uid: 'uid_t_revoked',
    name: 'Revoked Faculty',
    email: 'revoked.faculty@awkum.edu.pk',
    role: 'cr',
    roles: ['student', 'cr'],
    isCR: true,
    crStatus: 'active',
    teacherStatus: 'revoked',
    status: 'active',
    registeredDate: 'Nov 15, 2026',
  };
  assert.equal(isUserCR(revokedTeacherWithStaleCR), false);

  const activeCR: AdminUser = {
    id: 'u-cr-active',
    uid: 'uid_cr_active',
    name: 'Hira Nawaz',
    email: 'hira@awkum.edu.pk',
    role: 'cr',
    roles: ['student', 'cr'],
    isCR: true,
    crStatus: 'active',
    assignedClass: 'BSSE 1A',
    status: 'active',
    registeredDate: 'Nov 15, 2026',
  };
  assert.equal(isUserCR(activeCR), true);
  assert.equal(activeCR.roles?.includes('student'), true);
  assert.equal(activeCR.roles?.includes('cr'), true);
});

test('Master-Admin-only governance guards reject non-admin callers across all role and subject operations', async () => {
  const nonAdminActors = ['student@awkum.edu.pk', 'teacher@awkum.edu.pk', 'cr@awkum.edu.pk', ''];

  for (const actor of nonAdminActors) {
    const crGrant = await grantCRAccess(actor, 'student@awkum.edu.pk', 'BSSE 1A');
    assert.equal(crGrant.success, false);
    assert.match(crGrant.error || '', /Unauthorized/i);

    const crRevoke = await revokeCRAccess(actor, 'cr@awkum.edu.pk', 'Attempt');
    assert.equal(crRevoke.success, false);
    assert.match(crRevoke.error || '', /Unauthorized/i);

    const teacherGrant = await grantTeacherAccess(actor, 'user@awkum.edu.pk', ['CS-101'], 'BSSE 1A');
    assert.equal(teacherGrant.success, false);
    assert.match(teacherGrant.error || '', /Unauthorized/i);

    const teacherRevoke = await revokeTeacherAccess(actor, 'teacher@awkum.edu.pk', 'Attempt');
    assert.equal(teacherRevoke.success, false);
    assert.match(teacherRevoke.error || '', /Unauthorized/i);

    const deleteUser = await deleteUserAccountCompletely(actor, {
      id: 'u-1',
      uid: 'uid_1',
      name: 'User',
      email: 'user@awkum.edu.pk',
      role: 'student',
      status: 'active',
      registeredDate: 'Nov 15, 2026',
    });
    assert.equal(deleteUser.success, false);
    assert.match(deleteUser.error || '', /Unauthorized/i);

    const subjSave = await saveCurriculumSubject(
      {
        id: 'subj_test',
        name: 'Operating Systems',
        code: 'CS-301',
        assignedTeacher: null,
        status: 'Unassigned',
        creditHours: 3,
      },
      actor
    );
    assert.equal(subjSave.success, false);
    assert.match(subjSave.error || '', /Unauthorized/i);

    const subjAssign = await assignSubjectTeacher({
      subjectId: 'subj_test',
      teacher: { name: 'Teacher', email: 't@awkum.edu.pk', uid: 'RealFirebaseUid12345' },
      adminEmail: actor,
    });
    assert.equal(subjAssign.success, false);
    assert.match(subjAssign.error || '', /Unauthorized/i);

    const subjRevoke = await revokeSubjectTeacher({
      subjectId: 'subj_test',
      adminEmail: actor,
      reason: 'Attempt',
    });
    assert.equal(subjRevoke.success, false);
    assert.match(subjRevoke.error || '', /Unauthorized/i);

    const vacate = await vacateSubjectsForTeacher({
      teacherEmail: 'teacher@awkum.edu.pk',
      adminEmail: actor,
    });
    assert.equal(vacate.success, false);
    assert.match(vacate.error || '', /Unauthorized/i);

    const invGen = await generateTeacherInvitation({
      subjectId: 'subj_test',
      adminEmail: actor,
    });
    assert.equal(invGen.success, false);
    assert.match(invGen.error || '', /Unauthorized/i);

    const invRevoke = await revokeTeacherInvitation({
      subjectId: 'subj_test',
      adminEmail: actor,
    });
    assert.equal(invRevoke.success, false);
    assert.match(invRevoke.error || '', /Unauthorized/i);
  }
});

test('Active scoped Teacher sees student profile images across normalized section formats; unassigned/archived/revoked denied', () => {
  assert.equal(normalizeClassKey('BSSE 1A'), 'bsse1a');
  assert.equal(normalizeClassKey('BSSE-1A'), 'bsse1a');
  assert.equal(normalizeClassKey('BSSE Section 1A'), 'bsse1a');

  const activeTeacher: Partial<AdminUser> = {
    uid: 'uid_teacher_1',
    email: 'sana@awkum.edu.pk',
    role: 'teacher',
    roles: ['teacher'],
    teacherStatus: 'active',
    assignedSubjects: ['subj_pf', 'Programming Fundamentals'],
    assignedClasses: ['BSSE-1A'],
    status: 'active',
  };

  const studentInSection = {
    uid: 'uid_student_1a',
    email: 'ali@awkum.edu.pk',
    assignedClass: 'BSSE Section 1A',
  };

  const studentInOtherSection = {
    uid: 'uid_student_3a',
    email: 'omar@awkum.edu.pk',
    assignedClass: 'BSCS 3A',
  };

  // Active teacher with assigned subject for BSSE 1A can see BSSE Section 1A student avatar
  const allowedDecision = evaluateProfileImageVisibility({
    viewer: activeTeacher,
    target: studentInSection,
    portalContext: 'teacher_portal',
    teacherSubjects: [
      {
        id: 'subj_pf',
        name: 'Programming Fundamentals',
        code: 'CS-101',
        assignedClass: 'BSSE 1A',
        teacherUid: 'uid_teacher_1',
        status: 'Assigned',
      },
    ],
  });
  assert.equal(allowedDecision.allowed, true);
  assert.equal(allowedDecision.reason, 'teacher_scoped');

  // Out-of-scope section is denied
  assert.equal(
    canViewerSeeStudentProfileImage({
      viewer: activeTeacher,
      target: studentInOtherSection,
      portalContext: 'teacher_portal',
      teacherSubjects: [
        {
          id: 'subj_pf',
          name: 'Programming Fundamentals',
          code: 'CS-101',
          assignedClass: 'BSSE 1A',
          teacherUid: 'uid_teacher_1',
          status: 'Assigned',
        },
      ],
    }),
    false
  );

  // Unassigned or archived subject entries never grant profile image visibility
  const unassignedSubjectDecision = evaluateProfileImageVisibility({
    viewer: { ...activeTeacher, assignedSubjects: [] },
    target: studentInSection,
    portalContext: 'teacher_portal',
    teacherSubjects: [
      {
        id: 'subj_old',
        name: 'Archived Course',
        assignedClass: 'All',
        teacherUid: 'uid_teacher_1',
        status: 'Archived',
      },
      {
        id: 'subj_vacant',
        name: 'Unassigned Course',
        assignedClass: 'BSSE 1A',
        teacherUid: 'uid_teacher_1',
        status: 'Unassigned',
      },
    ],
  });
  assert.equal(unassignedSubjectDecision.allowed, false);
  assert.equal(unassignedSubjectDecision.reason, 'denied_out_of_scope');

  // Revoked teacher is strictly denied
  const revokedDecision = evaluateProfileImageVisibility({
    viewer: { ...activeTeacher, teacherStatus: 'revoked', assignedSubjects: [] },
    target: studentInSection,
    portalContext: 'teacher_portal',
    teacherSubjects: [
      {
        id: 'subj_pf',
        name: 'Programming Fundamentals',
        assignedClass: 'BSSE 1A',
        teacherUid: 'uid_teacher_1',
        status: 'Assigned',
      },
    ],
  });
  assert.equal(revokedDecision.allowed, false);
  assert.equal(revokedDecision.reason, 'denied_revoked_staff');
});

test('Security rules and service files enforce Master-Admin-only role governance and single-invitation scoping', () => {
  const root = process.cwd();
  const rulesText = fs.readFileSync(path.join(root, 'firestore.rules'), 'utf8');
  const invServiceText = fs.readFileSync(
    path.join(root, 'src/lib/teacherInvitationService.ts'),
    'utf8'
  );
  const authServiceText = fs.readFileSync(
    path.join(root, 'src/lib/authService.ts'),
    'utf8'
  );
  const appText = fs.readFileSync(path.join(root, 'src/App.tsx'), 'utf8');

  // 1. Firestore rules lock role collections and user privilege fields to Master Admin
  assert.equal(rulesText.includes('match /crAssignments/{assignmentId}'), true);
  assert.equal(rulesText.includes('match /teacherAssignments/{assignmentId}'), true);
  assert.equal(rulesText.includes('match /subjectTeacherAssignments/{assignmentId}'), true);
  assert.equal(rulesText.includes('match /subjectInvitations/{invitationId}'), true);
  assert.equal(rulesText.includes("'teacherStatus'"), true);
  assert.equal(rulesText.includes("'crStatus'"), true);
  assert.equal(rulesText.includes("'assignedSubjects'"), true);

  // 2. Invitation validation, registration, and claiming never fall back to subjects collection course-code guessing
  const validateIdx = invServiceText.indexOf('export async function validateInvitationCredentials');
  const resolveIdx = invServiceText.indexOf('export async function resolveTeacherForSubject');
  assert.ok(validateIdx > -1 && resolveIdx > validateIdx);
  const invLifecycleSlice = invServiceText.slice(validateIdx, resolveIdx);
  assert.equal(
    invLifecycleSlice.includes("collection(db, 'subjects'), where('code'"),
    false,
    'Uninvited subjects course-code lookup fallback must remain removed from invitation validation & claiming'
  );

  // 3. authService.revokeTeacherAccess keeps role: 'teacher' instead of downgrading to 'student'
  const revokeTeacherIdx = authServiceText.indexOf('export async function revokeTeacherAccess');
  assert.ok(revokeTeacherIdx > -1);
  const revokeSection = authServiceText.slice(revokeTeacherIdx, revokeTeacherIdx + 4200);
  assert.equal(revokeSection.includes("role: 'teacher'"), true);
  assert.equal(revokeSection.includes("role: 'student'"), false);

  // 4. App.tsx renders TeacherAccessRevokedScreen when teacher is revoked
  assert.equal(appText.includes('TeacherAccessRevokedScreen'), true);
  assert.equal(appText.includes('isRevokedTeacher'), true);
});
