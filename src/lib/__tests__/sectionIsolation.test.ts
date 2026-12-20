import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { AdminUser, StudentEnrollment } from '../../data/adminData';
import {
  deduplicateCanonicalUserRecords,
  doesStudentBelongToSection,
  filterStudentsStrictlyForSection,
  isActiveStudentAccount,
  isStudentEligibleForSectionCR,
} from '../academicStructurePolicy';
import { getEnrolledStudentsForClass } from '../../data/classRosterData';

function makeStudent(overrides: Partial<AdminUser> = {}): AdminUser {
  return {
    id: overrides.uid || overrides.id || 'stu_1',
    uid: overrides.uid || overrides.id || 'stu_1',
    name: 'Student One',
    email: 'stu1@awkum.edu.pk',
    studentId: 'AWKUM-001',
    role: 'student',
    roles: ['student'],
    status: 'active',
    registeredDate: '2026-01-01',
    ...overrides,
  };
}

function makeEnrollment(overrides: Partial<StudentEnrollment> = {}): StudentEnrollment {
  return {
    id: 'enr_1',
    studentUid: 'stu_1',
    studentEmail: 'stu1@awkum.edu.pk',
    studentName: 'Student One',
    classId: 'acls_bsse',
    className: 'BSSE',
    sectionId: 'sec_bsse_a',
    sectionName: 'A',
    assignedClass: 'BSSE A',
    status: 'active',
    registrationStatus: 'approved',
    enrolledAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

test('Strict 3-Tier Membership Policy: Tier 1 active studentEnrollments overrides stale profile labels & sectionId', () => {
  const targetA = {
    sectionId: 'sec_bsse_a',
    classId: 'acls_bsse',
    className: 'BSSE',
    sectionName: 'A',
    sectionLabel: 'BSSE A',
  };
  const targetB = {
    sectionId: 'sec_bsse_b',
    classId: 'acls_bsse',
    className: 'BSSE',
    sectionName: 'B',
    sectionLabel: 'BSSE B',
  };

  // Student has stale user.assignedClass = 'BSSE A' and stale user.sectionId = 'sec_bsse_a',
  // but authoritative active enrollment places them in Section B.
  const transferredStudent = makeStudent({
    uid: 'stu_transferred',
    id: 'stu_transferred',
    email: 'transferred@awkum.edu.pk',
    sectionId: 'sec_bsse_a',
    assignedClass: 'BSSE A',
  });
  const activeEnrInB = makeEnrollment({
    id: 'enr_b',
    studentUid: 'stu_transferred',
    studentEmail: 'transferred@awkum.edu.pk',
    sectionId: 'sec_bsse_b',
    sectionName: 'B',
    assignedClass: 'BSSE B',
    status: 'active',
  });

  assert.equal(
    doesStudentBelongToSection({
      user: transferredStudent,
      activeEnrollment: activeEnrInB,
      targetSection: targetA,
    }),
    false
  );
  assert.equal(
    doesStudentBelongToSection({
      user: transferredStudent,
      activeEnrollment: activeEnrInB,
      targetSection: targetB,
    }),
    true
  );
});

test('Strict 3-Tier Membership Policy: Tier 2 user.sectionId overrides stale assignedClass label without label fallback', () => {
  const targetA = {
    sectionId: 'sec_bsse_a',
    className: 'BSSE',
    sectionName: 'A',
    sectionLabel: 'BSSE A',
  };
  const targetB = {
    sectionId: 'sec_bsse_b',
    className: 'BSSE',
    sectionName: 'B',
    sectionLabel: 'BSSE B',
  };

  const stu = makeStudent({
    uid: 'stu_tier2',
    sectionId: 'sec_bsse_b',
    assignedClass: 'BSSE A', // stale label
  });

  assert.equal(
    doesStudentBelongToSection({
      user: stu,
      activeEnrollment: null,
      targetSection: targetA,
    }),
    false
  );
  assert.equal(
    doesStudentBelongToSection({
      user: stu,
      activeEnrollment: null,
      targetSection: targetB,
    }),
    true
  );

  // CR eligibility must also strictly reject Section A when user.sectionId is sec_bsse_b
  assert.equal(isStudentEligibleForSectionCR(stu, null, 'sec_bsse_a', 'BSSE A').eligible, false);
  assert.equal(isStudentEligibleForSectionCR(stu, null, 'sec_bsse_b', 'BSSE B').eligible, true);
});

test('Strict 3-Tier Membership Policy: Tier 3 legacy fallback bans substring .includes() and All wildcard leakage', () => {
  const stuBsse1 = makeStudent({ uid: 'u1', email: 'u1@awkum.edu.pk', assignedClass: 'BSSE 1' });
  const stuBsse10 = makeStudent({ uid: 'u10', email: 'u10@awkum.edu.pk', assignedClass: 'BSSE 10' });
  const stuBsseA = makeStudent({ uid: 'ua', email: 'ua@awkum.edu.pk', assignedClass: 'BSSE - Sec-A' });
  const stuBsseAB = makeStudent({ uid: 'uab', email: 'uab@awkum.edu.pk', assignedClass: 'BSSE AB' });
  const stuClassOnly = makeStudent({ uid: 'uall', email: 'uall@awkum.edu.pk', assignedClass: 'BSSE' });
  const stuWildcard = makeStudent({ uid: 'uw', email: 'uw@awkum.edu.pk', assignedClass: 'All' });

  const sec1 = { className: 'BSSE', sectionName: '1', sectionLabel: 'BSSE 1' };
  const sec10 = { className: 'BSSE', sectionName: '10', sectionLabel: 'BSSE 10' };
  const secA = { className: 'BSSE', sectionName: 'A', sectionLabel: 'BSSE A' };
  const wildcardTarget = { sectionLabel: 'All' };

  const allStudents = [stuBsse1, stuBsse10, stuBsseA, stuBsseAB, stuClassOnly, stuWildcard];

  assert.deepEqual(
    filterStudentsStrictlyForSection({ users: allStudents, targetSection: sec1 }).map((u) => u.uid),
    ['u1']
  );
  assert.deepEqual(
    filterStudentsStrictlyForSection({ users: allStudents, targetSection: sec10 }).map((u) => u.uid),
    ['u10']
  );
  assert.deepEqual(
    filterStudentsStrictlyForSection({ users: allStudents, targetSection: secA }).map((u) => u.uid),
    ['ua']
  );
  assert.deepEqual(
    filterStudentsStrictlyForSection({ users: allStudents, targetSection: wildcardTarget }),
    []
  );
  assert.deepEqual(
    getEnrolledStudentsForClass('All', allStudents),
    []
  );
});

test('Strict Account Exclusions & Deduplication: excludes teachers, admins, deleted accounts, and stale email-slug duplicates', () => {
  const validStudent = makeStudent({
    id: 'uid_valid',
    uid: 'uid_valid',
    email: 'ali@awkum.edu.pk',
    sectionId: 'sec_a',
    assignedClass: 'BSSE A',
  });
  const staleEmailSlugDup = makeStudent({
    id: 'ali_awkum_edu_pk',
    uid: 'uid_valid',
    email: 'ali@awkum.edu.pk',
    sectionId: 'sec_b',
    assignedClass: 'BSSE B',
  });
  const dualCRStudent = makeStudent({
    id: 'uid_cr',
    uid: 'uid_cr',
    email: 'cr@awkum.edu.pk',
    role: 'cr',
    roles: ['student', 'cr'],
    isCR: true,
    crStatus: 'active',
    sectionId: 'sec_a',
    assignedClass: 'BSSE A',
  });
  const teacherWithStudentRole = makeStudent({
    id: 'uid_teacher',
    uid: 'uid_teacher',
    email: 'prof@awkum.edu.pk',
    role: 'teacher',
    roles: ['student', 'teacher'],
    teacherStatus: 'active',
    sectionId: 'sec_a',
  });
  const revokedTeacher = makeStudent({
    id: 'uid_rev_t',
    uid: 'uid_rev_t',
    email: 'revprof@awkum.edu.pk',
    role: 'student',
    roles: ['student'],
    teacherStatus: 'revoked',
    sectionId: 'sec_a',
  });
  const deletedStudent = makeStudent({
    id: 'uid_del',
    uid: 'uid_del',
    email: 'del@awkum.edu.pk',
    status: 'deleted' as any,
    sectionId: 'sec_a',
  });
  const adminAccount = makeStudent({
    id: 'uid_admin',
    uid: 'uid_admin',
    email: 'admin@awkum.edu.pk',
    role: 'master_admin',
    roles: ['master_admin'],
    sectionId: 'sec_a',
  });

  assert.equal(isActiveStudentAccount(validStudent), true);
  assert.equal(isActiveStudentAccount(dualCRStudent), true);
  assert.equal(isActiveStudentAccount(teacherWithStudentRole), false);
  assert.equal(isActiveStudentAccount(revokedTeacher), false);
  assert.equal(isActiveStudentAccount(deletedStudent), false);
  assert.equal(isActiveStudentAccount(adminAccount), false);

  const deduped = deduplicateCanonicalUserRecords([staleEmailSlugDup, validStudent]);
  assert.equal(deduped.length, 1);
  assert.equal(deduped[0].id, 'uid_valid');

  const secARoster = filterStudentsStrictlyForSection({
    users: [
      staleEmailSlugDup,
      validStudent,
      dualCRStudent,
      teacherWithStudentRole,
      revokedTeacher,
      deletedStudent,
      adminAccount,
    ],
    targetSection: { sectionId: 'sec_a', className: 'BSSE', sectionName: 'A', sectionLabel: 'BSSE A' },
  });
  assert.deepEqual(
    secARoster.map((u) => u.uid).sort(),
    ['uid_cr', 'uid_valid']
  );

  // Stale email-slug doc must NEVER leak into Section B
  const secBRoster = filterStudentsStrictlyForSection({
    users: [staleEmailSlugDup, validStudent],
    targetSection: { sectionId: 'sec_b', className: 'BSSE', sectionName: 'B', sectionLabel: 'BSSE B' },
  });
  assert.equal(secBRoster.length, 0);
});

test('Static Regression Guards: zero global search in CRAssignmentsView and zero wildcard/substring leaks in attendance & teacher rosters', () => {
  const root = process.cwd();
  const crView = fs.readFileSync(path.join(root, 'src/components/admin/CRAssignmentsView.tsx'), 'utf8');
  const attService = fs.readFileSync(path.join(root, 'src/lib/attendanceService.ts'), 'utf8');
  const teacherLayout = fs.readFileSync(path.join(root, 'src/components/teacher/TeacherLayout.tsx'), 'utf8');
  const teacherSubs = fs.readFileSync(path.join(root, 'src/components/teacher/TeacherSubmissionsView.tsx'), 'utf8');
  const crLayout = fs.readFileSync(path.join(root, 'src/components/cr/CRLayout.tsx'), 'utf8');

  // CRAssignmentsView: strictly 3-level section-scoped governance, no global directory search or #3A7BD5 blue
  assert.equal(crView.includes('searchUsersInFirestoreOrServer'), false);
  assert.equal(crView.includes('Or Search All Registered Student Accounts'), false);
  assert.equal(crView.includes('#3A7BD5'), false);
  assert.ok(crView.includes('appointSectionCR'));
  assert.ok(crView.includes('revokeSectionCR'));
  assert.ok(crView.includes('filterStudentsStrictlyForSection'));

  // Zero substring/All wildcards in attendanceService, TeacherLayout, TeacherSubmissionsView, CRLayout
  assert.equal(attService.includes("targetClassKey === 'all'"), false);
  assert.equal(attService.includes('targetClassKey.includes('), false);
  assert.equal(teacherSubs.includes("targetKey === 'all'"), false);
  assert.equal(teacherSubs.includes('targetKey.includes('), false);
  assert.equal(teacherLayout.includes("|| 'All'"), false);
  assert.equal(crLayout.includes("|| 'BSCS 3A'"), false);
});

test('Strict Section Roster Persistence: active enrollment without sectionId matches targetSection via canonical label and prevents student disappearance', () => {
  const targetSecA = {
    sectionId: 'sec_firestore_custom_123',
    className: 'BSSE',
    sectionName: '2B',
    sectionLabel: 'BSSE 2B',
  };
  const targetSecB = {
    sectionId: 'sec_firestore_custom_456',
    className: 'BSSE',
    sectionName: '2A',
    sectionLabel: 'BSSE 2A',
  };

  const studentWithLegacyEnrollment = makeStudent({
    uid: 'stu_legacy_enr',
    email: 'legacy@awkum.edu.pk',
    assignedClass: 'BSSE 2B',
  });

  // Enrollment doc created with assignedClass and className/sectionName, but empty sectionId
  const legacyEnr = makeEnrollment({
    id: 'enr_legacy_1',
    studentUid: 'stu_legacy_enr',
    studentEmail: 'legacy@awkum.edu.pk',
    sectionId: '',
    className: 'BSSE',
    sectionName: '2B',
    assignedClass: 'BSSE 2B',
    status: 'active',
  });

  // Must belong to targetSecA (BSSE 2B) despite targetSecA having a custom sectionId
  assert.equal(
    doesStudentBelongToSection({
      user: studentWithLegacyEnrollment,
      activeEnrollment: legacyEnr,
      targetSection: targetSecA,
    }),
    true
  );

  // Must strictly NOT belong to targetSecB (BSSE 2A)
  assert.equal(
    doesStudentBelongToSection({
      user: studentWithLegacyEnrollment,
      activeEnrollment: legacyEnr,
      targetSection: targetSecB,
    }),
    false
  );
});

test('Strict Section Roster Persistence: synthetic vs Firestore sectionId differences resolve via canonical label matching', () => {
  const targetSec = {
    sectionId: 'firestore_sec_doc_999',
    className: 'BSCS',
    sectionName: 'Morning A',
    sectionLabel: 'BSCS Morning A',
  };

  const studentWithSyntheticIdEnr = makeStudent({
    uid: 'stu_synth',
    email: 'synth@awkum.edu.pk',
    assignedClass: 'BSCS Morning A',
  });

  const syntheticEnr = makeEnrollment({
    id: 'enr_synth_1',
    studentUid: 'stu_synth',
    studentEmail: 'synth@awkum.edu.pk',
    sectionId: 'sec_bscs_morning_a', // synthetic ID differs from firestore_sec_doc_999
    className: 'BSCS',
    sectionName: 'Morning A',
    assignedClass: 'BSCS Morning A',
    status: 'active',
  });

  assert.equal(
    doesStudentBelongToSection({
      user: studentWithSyntheticIdEnr,
      activeEnrollment: syntheticEnr,
      targetSection: targetSec,
    }),
    true
  );
});
