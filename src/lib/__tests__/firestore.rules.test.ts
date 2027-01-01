import { readFileSync } from 'node:fs';
import test from 'node:test';
import assert from 'node:assert';
import {
  initializeTestEnvironment,
  RulesTestEnvironment,
  assertSucceeds,
  assertFails,
} from '@firebase/rules-unit-testing';

let testEnv: RulesTestEnvironment;

test.before(async () => {
  testEnv = await initializeTestEnvironment({
    projectId: 'demo-awkum-classhub',
    firestore: {
      host: '127.0.0.1',
      port: Number(process.env.TEST_FIRESTORE_PORT || 8080),
      rules: readFileSync('firestore.rules', 'utf8'),
    },
  });
  await testEnv.clearFirestore();

  // Seed authoritative prerequisite records with security rules disabled
  await testEnv.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();

    // Admins
    await db.doc('admins/admin_active').set({
      uid: 'admin_active',
      email: 'admin@awkum.edu.pk',
      role: 'master_admin',
      status: 'active',
    });
    await db.doc('admins/admin_suspended').set({
      uid: 'admin_suspended',
      email: 'suspended@awkum.edu.pk',
      role: 'master_admin',
      status: 'suspended',
    });
    await db.doc('admins/admin_revoked').set({
      uid: 'admin_revoked',
      email: 'revoked@awkum.edu.pk',
      role: 'master_admin',
      status: 'revoked',
    });
    await db.doc('admins/bootstrap_active').set({
      uid: 'bootstrap_active',
      email: 'hasnainbuilds724656@gmail.com',
      role: 'master_admin',
      status: 'active',
    });
    await db.doc('admins/bootstrap_revoked').set({
      uid: 'bootstrap_revoked',
      email: 'hasnainbuilds724656@gmail.com',
      role: 'master_admin',
      status: 'revoked',
    });
    await db.doc('admins/bootstrap_suspended').set({
      uid: 'bootstrap_suspended',
      email: 'hasnainbuilds724656@gmail.com',
      role: 'master_admin',
      status: 'suspended',
    });

    // Users
    await db.doc('users/student_a').set({
      id: 'student_a',
      uid: 'student_a',
      email: 'studenta@awkum.edu.pk',
      role: 'student',
      status: 'active',
      sectionId: 'sec_a',
      assignedClass: 'sec_a',
    });
    await db.doc('users/student_b').set({
      id: 'student_b',
      uid: 'student_b',
      email: 'studentb@awkum.edu.pk',
      role: 'student',
      status: 'active',
      sectionId: 'sec_b',
      assignedClass: 'sec_b',
    });
    await db.doc('users/cr_a').set({
      id: 'cr_a',
      uid: 'cr_a',
      email: 'cra@awkum.edu.pk',
      role: 'student',
      isCR: true,
      crStatus: 'active',
      status: 'active',
      sectionId: 'sec_a',
      assignedClass: 'sec_a',
    });
    await db.doc('users/gr_a').set({
      id: 'gr_a',
      uid: 'gr_a',
      email: 'gra@awkum.edu.pk',
      role: 'student',
      isGR: true,
      grStatus: 'active',
      status: 'active',
      sectionId: 'sec_a',
      assignedClass: 'sec_a',
    });
    await db.doc('users/teacher_1').set({
      id: 'teacher_1',
      uid: 'teacher_1',
      email: 'teacher1@awkum.edu.pk',
      role: 'teacher',
      teacherStatus: 'active',
      status: 'active',
      assignedSubjects: ['subj_cs101'],
    });
    await db.doc('users/teacher_2').set({
      id: 'teacher_2',
      uid: 'teacher_2',
      email: 'teacher2@awkum.edu.pk',
      role: 'teacher',
      teacherStatus: 'active',
      status: 'active',
      assignedSubjects: ['subj_cs102'],
    });

    // Enrollments
    await db.doc('studentEnrollments/enr_a').set({
      studentUid: 'student_a',
      sectionId: 'sec_a',
      classId: 'cls_bsse',
      status: 'active',
    });
    await db.doc('studentEnrollments/enr_b').set({
      studentUid: 'student_b',
      sectionId: 'sec_b',
      classId: 'cls_bsse',
      status: 'active',
    });

    // Attendance Sessions
    await db.doc('attendanceSessions/att_a').set({
      sectionId: 'sec_a',
      classId: 'sec_a',
      subjectId: 'subj_cs101',
      subject: 'CS101',
    });
    await db.doc('attendanceSessions/att_b').set({
      sectionId: 'sec_b',
      classId: 'sec_b',
      subjectId: 'subj_cs102',
      subject: 'CS102',
    });

    // Assignments
    await db.doc('assignments/asg_cs101').set({
      id: 'asg_cs101',
      subjectId: 'subj_cs101',
      subject: 'CS101',
      allowOnlineSubmission: true,
      submissionMode: 'online',
    });
    await db.doc('assignments/asg_cs102').set({
      id: 'asg_cs102',
      subjectId: 'subj_cs102',
      subject: 'CS102',
      allowOnlineSubmission: true,
      submissionMode: 'online',
    });

    // Submissions
    await db.doc('submissions/sub_a').set({
      uid: 'student_a',
      studentUid: 'student_a',
      studentEmail: 'studenta@awkum.edu.pk',
      assignmentId: 'asg_cs101',
      subjectId: 'subj_cs101',
      submissionType: 'online',
      status: 'submitted',
    });
    await db.doc('submissions/sub_b').set({
      uid: 'student_b',
      studentUid: 'student_b',
      studentEmail: 'studentb@awkum.edu.pk',
      assignmentId: 'asg_cs102',
      subjectId: 'subj_cs102',
      submissionType: 'online',
      status: 'submitted',
    });

    // Notifications
    await db.doc('notifications/notif_priv_a').set({
      recipientUid: 'student_a',
      recipientEmail: 'studenta@awkum.edu.pk',
      title: 'Private A',
    });
    await db.doc('notifications/notif_priv_b').set({
      recipientUid: 'student_b',
      recipientEmail: 'studentb@awkum.edu.pk',
      title: 'Private B',
    });
    await db.doc('notifications/notif_class_a').set({
      recipientUid: 'class_sec_a',
      title: 'Broadcast A',
    });
    await db.doc('notifications/notif_class_b').set({
      recipientUid: 'class_sec_b',
      title: 'Broadcast B',
    });

    // Developer Profile
    await db.doc('appConfig/developerProfile').set({
      fullName: 'Software Architect',
      professionalTitle: 'Lead Engineer',
      published: false,
      updatedAt: new Date().toISOString(),
      updatedBy: 'bootstrap',
    });

    // Legacy Class Catalog (contains sensitive CR/GR assignments -> private)
    await db.doc('classes/cls_bsse').set({
      id: 'cls_bsse',
      name: 'BS Software Engineering',
      sectionId: 'sec_a',
      assignedCRUid: 'cr_a',
      assignedCREmail: 'cra@awkum.edu.pk',
      assignedGRUid: 'gr_a',
      assignedGREmail: 'gra@awkum.edu.pk',
    });

    // Academic Classes, Sections (private) & Public Sanitized Sections
    await db.doc('academicClasses/cls_bsse').set({
      id: 'cls_bsse',
      name: 'BS Software Engineering',
      classCode: 'BSSE',
      academicSession: 'Fall 2026',
      status: 'Active',
      registrationStatus: 'open',
    });
    await db.doc('sections/sec_a').set({
      id: 'sec_a',
      classId: 'cls_bsse',
      sectionId: 'sec_a',
      name: 'Section A',
      fullName: 'BSSE Fall 2026 (Section A)',
      status: 'Active',
      registrationStatus: 'open',
      assignedCRUid: 'cr_a',
      assignedCREmail: 'cra@awkum.edu.pk',
      assignedGRUid: 'gr_a',
      assignedGREmail: 'gra@awkum.edu.pk',
    });
    await db.doc('sections/sec_b').set({
      id: 'sec_b',
      classId: 'cls_bsse',
      sectionId: 'sec_b',
      name: 'Section B',
      fullName: 'BSSE Fall 2026 (Section B)',
      status: 'Active',
      registrationStatus: 'open',
      assignedCRUid: 'cr_b',
      assignedCREmail: 'crb@awkum.edu.pk',
      assignedGRUid: 'gr_b',
      assignedGREmail: 'grb@awkum.edu.pk',
    });
    await db.doc('publicSections/sec_a').set({
      id: 'sec_a',
      classId: 'cls_bsse',
      name: 'Section A',
      fullName: 'BSSE Fall 2026 (Section A)',
      status: 'Active',
      registrationStatus: 'open',
    });
    await db.doc('publicSections/sec_b').set({
      id: 'sec_b',
      classId: 'cls_bsse',
      name: 'Section B',
      fullName: 'BSSE Fall 2026 (Section B)',
      status: 'Active',
      registrationStatus: 'open',
    });

    // Subject Catalog (sanitized), Private Subjects & Sanitized Public Subject Offerings
    await db.doc('subjectCatalog/cat_cs101').set({
      id: 'cat_cs101',
      name: 'Programming Fundamentals',
      code: 'CS101',
      creditHours: 3,
      status: 'Active',
    });
    await db.doc('subjects/subj_cs101').set({
      id: 'subj_cs101',
      name: 'Programming Fundamentals',
      code: 'CS101',
      creditHours: 3,
      classId: 'cls_bsse',
      sectionId: 'sec_a',
      assignedClass: 'sec_a',
      status: 'Assigned',
      assignedTeacher: 'Dr. Teacher One',
      teacherUid: 'teacher_1',
      teacherEmail: 'teacher1@awkum.edu.pk',
      assignedTeacherEmail: 'teacher1@awkum.edu.pk',
      teacherWhatsappNumber: '+923001112233',
      invitationId: 'inv_secret_101',
      assignmentId: 'sta_cs101',
    });
    await db.doc('subjects/subj_cs102').set({
      id: 'subj_cs102',
      name: 'Object Oriented Programming',
      code: 'CS102',
      creditHours: 3,
      classId: 'cls_bsse',
      sectionId: 'sec_b',
      assignedClass: 'sec_b',
      status: 'Assigned',
      assignedTeacher: 'Dr. Teacher Two',
      teacherUid: 'teacher_2',
      teacherEmail: 'teacher2@awkum.edu.pk',
      assignedTeacherEmail: 'teacher2@awkum.edu.pk',
      teacherWhatsappNumber: '+923009998877',
      invitationId: 'inv_secret_102',
      assignmentId: 'sta_cs102',
    });
    await db.doc('publicSubjectOfferings/subj_cs101').set({
      id: 'subj_cs101',
      name: 'Programming Fundamentals',
      code: 'CS101',
      creditHours: 3,
      classId: 'cls_bsse',
      sectionId: 'sec_a',
      assignedClass: 'sec_a',
      status: 'Assigned',
      assignedTeacher: 'Dr. Teacher One',
      teacherUid: 'teacher_1',
    });
    await db.doc('publicSubjectOfferings/subj_cs102').set({
      id: 'subj_cs102',
      name: 'Object Oriented Programming',
      code: 'CS102',
      creditHours: 3,
      classId: 'cls_bsse',
      sectionId: 'sec_b',
      assignedClass: 'sec_b',
      status: 'Assigned',
      assignedTeacher: 'Dr. Teacher Two',
      teacherUid: 'teacher_2',
    });

    // Role & Teacher Assignments
    await db.doc('crAssignments/cr_sec_a').set({
      uid: 'cr_a',
      email: 'cra@awkum.edu.pk',
      sectionId: 'sec_a',
      assignedClass: 'sec_a',
      status: 'active',
    });
    await db.doc('crAssignments/cr_sec_b').set({
      uid: 'cr_b',
      email: 'crb@awkum.edu.pk',
      sectionId: 'sec_b',
      assignedClass: 'sec_b',
      status: 'active',
    });
    await db.doc('grAssignments/gr_sec_a').set({
      uid: 'gr_a',
      email: 'gra@awkum.edu.pk',
      sectionId: 'sec_a',
      assignedClass: 'sec_a',
      status: 'active',
    });
    await db.doc('grAssignments/gr_sec_b').set({
      uid: 'gr_b',
      email: 'grb@awkum.edu.pk',
      sectionId: 'sec_b',
      assignedClass: 'sec_b',
      status: 'active',
    });
    await db.doc('teacherAssignments/ta_teacher_1').set({
      uid: 'teacher_1',
      email: 'teacher1@awkum.edu.pk',
      status: 'active',
      assignedSubjects: ['subj_cs101'],
    });
    await db.doc('teacherAssignments/ta_teacher_2').set({
      uid: 'teacher_2',
      email: 'teacher2@awkum.edu.pk',
      status: 'active',
      assignedSubjects: ['subj_cs102'],
    });
    await db.doc('subjectTeacherAssignments/sta_cs101').set({
      id: 'sta_cs101',
      subjectId: 'subj_cs101',
      teacherUid: 'teacher_1',
      teacherEmail: 'teacher1@awkum.edu.pk',
      teacherWhatsappNumber: '+923001112233',
      invitationId: 'inv_secret_101',
      status: 'active',
    });
    await db.doc('subjectTeacherAssignments/sta_cs102').set({
      id: 'sta_cs102',
      subjectId: 'subj_cs102',
      teacherUid: 'teacher_2',
      teacherEmail: 'teacher2@awkum.edu.pk',
      teacherWhatsappNumber: '+923009998877',
      invitationId: 'inv_secret_102',
      status: 'active',
    });
  });
});

test.after(async () => {
  if (testEnv) {
    await testEnv.cleanup();
  }
});

// Group 1: Student Role Boundary & Isolation Tests
test('1. Student Role Isolation Tests', async () => {
  const studentADb = testEnv.authenticatedContext('student_a', {
    email: 'studenta@awkum.edu.pk',
    email_verified: true,
  }).firestore();

  // Assertion 1: Student A can read own user record (ALLOW)
  await assertSucceeds(studentADb.doc('users/student_a').get());

  // Assertion 2: Student A cannot read Student B user record (DENY)
  await assertFails(studentADb.doc('users/student_b').get());

  // Assertion 3: Student A cannot read Section B enrollment (DENY)
  await assertFails(studentADb.doc('studentEnrollments/enr_b').get());

  // Assertion 4: Student A can read own enrollment (ALLOW)
  await assertSucceeds(studentADb.doc('studentEnrollments/enr_a').get());

  // Assertion 5: Student A cannot read Section B attendance (DENY)
  await assertFails(studentADb.doc('attendanceSessions/att_b').get());

  // Assertion 6: Student A can read own section attendance (ALLOW)
  await assertSucceeds(studentADb.doc('attendanceSessions/att_a').get());

  // Assertion 7: Student A cannot read Student B private submission (DENY)
  await assertFails(studentADb.doc('submissions/sub_b').get());

  // Assertion 8: Student A can read own submission (ALLOW)
  await assertSucceeds(studentADb.doc('submissions/sub_a').get());

  // Assertion 9: Student A cannot create notification impersonating another sender (DENY)
  await assertFails(
    studentADb.collection('notifications').add({
      senderUid: 'admin_active',
      recipientRole: 'teacher',
      recipientUid: 'teacher_1',
      sourceType: 'question',
      title: 'Impersonated Question',
      createdAt: new Date().toISOString(),
    })
  );

  // Assertion 10: Student A cannot forge audit log actorUid (DENY)
  await assertFails(
    studentADb.collection('auditLogs').add({
      action: 'LOGIN',
      actorUid: 'admin_active',
      performedBy: 'studenta@awkum.edu.pk',
      category: 'security',
      status: 'success',
      timestamp: new Date().toISOString(),
    })
  );

  // Assertion 11: Student A cannot forge audit log actorRole as master_admin (DENY)
  await assertFails(
    studentADb.collection('auditLogs').add({
      action: 'ACCESS_ATTEMPT',
      actorUid: 'student_a',
      actorRole: 'master_admin',
      performedBy: 'studenta@awkum.edu.pk',
      category: 'security',
      status: 'success',
      timestamp: new Date().toISOString(),
    })
  );

  // Assertion 12: Student A self-attributed audit log succeeds (ALLOW)
  await assertSucceeds(
    studentADb.collection('auditLogs').add({
      action: 'LOGIN',
      actorUid: 'student_a',
      actorRole: 'student',
      performedBy: 'studenta@awkum.edu.pk',
      category: 'security',
      status: 'success',
      timestamp: new Date().toISOString(),
    })
  );
});

// Group 2: CR Section A Isolation Tests
test('2. CR Section A Boundary & Isolation Tests', async () => {
  const crDb = testEnv.authenticatedContext('cr_a', {
    email: 'cra@awkum.edu.pk',
    email_verified: true,
  }).firestore();

  // Assertion 13: CR Section A can read permitted Section A student record (ALLOW)
  await assertSucceeds(crDb.doc('users/student_a').get());

  // Assertion 14: CR Section A cannot read Section B student record (DENY)
  await assertFails(crDb.doc('users/student_b').get());

  // Assertion 15: CR Section A can read Section A enrollment (ALLOW)
  await assertSucceeds(crDb.doc('studentEnrollments/enr_a').get());

  // Assertion 16: CR Section A cannot read Section B enrollment (DENY)
  await assertFails(crDb.doc('studentEnrollments/enr_b').get());

  // Assertion 17: CR Section A can read Section A attendance session (ALLOW)
  await assertSucceeds(crDb.doc('attendanceSessions/att_a').get());

  // Assertion 18: CR Section A cannot read Section B attendance session (DENY)
  await assertFails(crDb.doc('attendanceSessions/att_b').get());

  // Assertion 19: CR Section A cannot read Section B submission (DENY)
  await assertFails(crDb.doc('submissions/sub_b').get());

  // Assertion 20: CR Section A cannot modify Section B attendance session (DENY)
  await assertFails(
    crDb.doc('attendanceSessions/att_b').update({
      notes: 'Unauthorized CR update',
    })
  );

  // Assertion 21: CR Section A cannot modify Section B student profile (DENY)
  await assertFails(
    crDb.doc('users/student_b').update({
      notes: 'Unauthorized profile update',
    })
  );
});

// Group 3: GR Section A Isolation Tests
test('3. GR Section A Boundary & Isolation Tests', async () => {
  const grDb = testEnv.authenticatedContext('gr_a', {
    email: 'gra@awkum.edu.pk',
    email_verified: true,
  }).firestore();

  // Assertion 22: GR Section A can access permitted Section A student record (ALLOW)
  await assertSucceeds(grDb.doc('users/student_a').get());

  // Assertion 23: GR Section A cannot access Section B student record (DENY)
  await assertFails(grDb.doc('users/student_b').get());

  // Assertion 24: GR Section A can access Section A attendance (ALLOW)
  await assertSucceeds(grDb.doc('attendanceSessions/att_a').get());

  // Assertion 25: GR Section A cannot access Section B attendance (DENY)
  await assertFails(grDb.doc('attendanceSessions/att_b').get());
});

// Group 4: Teacher Subject & Section Assignment Isolation Tests
test('4. Teacher Subject & Section Assignment Isolation Tests', async () => {
  const teacher1Db = testEnv.authenticatedContext('teacher_1', {
    email: 'teacher1@awkum.edu.pk',
    email_verified: true,
  }).firestore();

  // Assertion 26: Teacher 1 can access assigned subject CS101 attendance (ALLOW)
  await assertSucceeds(teacher1Db.doc('attendanceSessions/att_a').get());

  // Assertion 27: Teacher 1 cannot access unassigned subject CS102 attendance (DENY)
  await assertFails(teacher1Db.doc('attendanceSessions/att_b').get());

  // Assertion 28: Teacher 1 can access submission for assigned subject CS101 (ALLOW)
  await assertSucceeds(teacher1Db.doc('submissions/sub_a').get());

  // Assertion 29: Teacher 1 cannot access submission for unassigned subject CS102 (DENY)
  await assertFails(teacher1Db.doc('submissions/sub_b').get());

  // Assertion 30: Teacher 1 can grade submission for assigned subject CS101 (ALLOW)
  await assertSucceeds(
    teacher1Db.doc('submissions/sub_a').update({
      grade: 9,
      gradedBy: 'teacher_1',
      gradedAt: new Date().toISOString(),
      status: 'graded',
    })
  );

  // Assertion 31: Teacher 1 cannot grade submission for unassigned subject CS102 (DENY)
  await assertFails(
    teacher1Db.doc('submissions/sub_b').update({
      grade: 10,
      gradedBy: 'teacher_1',
      gradedAt: new Date().toISOString(),
      status: 'graded',
    })
  );

  // Assertion 32: Teacher 1 cannot read unrelated student private user profile (DENY)
  await assertFails(teacher1Db.doc('users/student_b').get());
});

// Group 5: Master Admin Authoritative Status Matrix Tests
test('5. Master Admin Authoritative Status Matrix Tests', async () => {
  const activeAdminDb = testEnv.authenticatedContext('admin_active', {
    email: 'admin@awkum.edu.pk',
    email_verified: true,
  }).firestore();
  const suspendedAdminDb = testEnv.authenticatedContext('admin_suspended', {
    email: 'suspended@awkum.edu.pk',
    email_verified: true,
  }).firestore();
  const revokedAdminDb = testEnv.authenticatedContext('admin_revoked', {
    email: 'revoked@awkum.edu.pk',
    email_verified: true,
  }).firestore();
  const missingAdminDb = testEnv.authenticatedContext('admin_missing', {
    email: 'missing@awkum.edu.pk',
    email_verified: true,
  }).firestore();
  const unverifiedAdminDb = testEnv.authenticatedContext('admin_unverified', {
    email: 'adminunverified@awkum.edu.pk',
    email_verified: false,
  }).firestore();
  const bootstrapAdminDb = testEnv.authenticatedContext('bootstrap', {
    email: 'hasnainbuilds724656@gmail.com',
    email_verified: true,
  }).firestore();

  for (const path of ['config/branding', 'config/loginPhoto', 'branding/settings', 'pages/branding_settings']) {
    await assertFails(testEnv.unauthenticatedContext().firestore().doc(path).get());
    await assertFails(activeAdminDb.doc(path).get());
    await assertFails(activeAdminDb.doc(path).set({ logoUrl: 'blocked' }));
  }
  await assertFails(activeAdminDb.collection('config').get());

  // Assertion 33: Active authoritative admins/{uid} permits administrative write (ALLOW)
  await assertSucceeds(
    activeAdminDb.doc('config/portalSettings').set({
      appName: 'AWKUM ClassHub',
      updatedAt: new Date().toISOString(),
    })
  );

  // Assertion 34: Inactive/suspended admin is denied administrative write (DENY)
  await assertFails(
    suspendedAdminDb.doc('config/portalSettings').set({
      appName: 'Hacked Branding',
      updatedAt: new Date().toISOString(),
    })
  );

  // Assertion 35: Revoked admin is denied administrative write (DENY)
  await assertFails(
    revokedAdminDb.doc('config/portalSettings').set({
      appName: 'Hacked Branding',
      updatedAt: new Date().toISOString(),
    })
  );

  // Assertion 36: Missing admin record is denied administrative write (DENY)
  await assertFails(
    missingAdminDb.doc('config/portalSettings').set({
      appName: 'Hacked Branding',
      updatedAt: new Date().toISOString(),
    })
  );

  // Assertion 37: Unverified email is denied administrative write (DENY)
  await assertFails(
    unverifiedAdminDb.doc('config/portalSettings').set({
      appName: 'Hacked Branding',
      updatedAt: new Date().toISOString(),
    })
  );

  // Assertion 38: Active authoritative bootstrap admin succeeds, while missing admins/{uid} without active recovery fails closed
  await assertSucceeds(
    testEnv
      .authenticatedContext('bootstrap_active', {
        email: 'hasnainbuilds724656@gmail.com',
        email_verified: true,
      })
      .firestore()
      .doc('config/portalSettings')
      .set({
        appName: 'AWKUM ClassHub Verified',
        updatedAt: new Date().toISOString(),
      })
  );
  await assertFails(
    bootstrapAdminDb.doc('config/portalSettings').set({
      appName: 'Should Fail Closed Without Bootstrap Recovery',
      updatedAt: new Date().toISOString(),
    })
  );
});

// Group 6: Public & Shared Data Policy Tests
test('6. Public & Shared Data Policy Tests', async () => {
  const unauthDb = testEnv.unauthenticatedContext().firestore();
  const studentADb = testEnv.authenticatedContext('student_a', {
    email: 'studenta@awkum.edu.pk',
    email_verified: true,
  }).firestore();
  const activeAdminDb = testEnv.authenticatedContext('admin_active', {
    email: 'admin@awkum.edu.pk',
    email_verified: true,
  }).firestore();

  // Assertion 39: Unauthenticated read of user record is denied (DENY)
  await assertFails(unauthDb.doc('users/student_a').get());

  // Assertion 40: Unauthenticated read of submission is denied (DENY)
  await assertFails(unauthDb.doc('submissions/sub_a').get());

  // Assertion 41: Unauthenticated read of private classes/sections is denied (DENY)
  await assertFails(unauthDb.doc('classes/cls_bsse').get());
  await assertFails(unauthDb.doc('sections/sec_a').get());

  // Assertion 42: Signed-in student cannot read private classes/sections, but CAN read sanitized publicSections & academicClasses (ALLOW)
  await assertFails(studentADb.doc('classes/cls_bsse').get());
  await assertFails(studentADb.doc('sections/sec_a').get());
  await assertSucceeds(studentADb.doc('publicSections/sec_a').get());
  await assertSucceeds(studentADb.doc('academicClasses/cls_bsse').get());

  // Assertion 43: Unpublished Developer Profile is inaccessible to student (DENY)
  await assertFails(studentADb.doc('appConfig/developerProfile').get());

  // Assertion 44: Ordinary student cannot modify Developer Profile (DENY)
  await assertFails(
    studentADb.doc('appConfig/developerProfile').set({
      fullName: 'Tampered Dev',
      professionalTitle: 'Hacker',
      published: true,
      updatedAt: new Date().toISOString(),
      updatedBy: 'student_a',
    })
  );

  // Assertion 45: Master Admin publishes Developer Profile (ALLOW)
  await assertSucceeds(
    activeAdminDb.doc('appConfig/developerProfile').update({
      published: true,
    })
  );

  // Assertion 46: Published Developer Profile is readable by student (ALLOW)
  await assertSucceeds(studentADb.doc('appConfig/developerProfile').get());
});

// Group 7: Notifications Isolation & Class Broadcast Tests
test('7. Notifications Isolation & Class Broadcast Tests', async () => {
  const studentADb = testEnv.authenticatedContext('student_a', {
    email: 'studenta@awkum.edu.pk',
    email_verified: true,
  }).firestore();

  // Assertion 47: Student A can read private notification addressed to them (ALLOW)
  await assertSucceeds(studentADb.doc('notifications/notif_priv_a').get());

  // Assertion 48: Student A cannot read Student B private notification (DENY)
  await assertFails(studentADb.doc('notifications/notif_priv_b').get());

  // Assertion 49: Student A can read class broadcast for their class (ALLOW)
  await assertSucceeds(studentADb.doc('notifications/notif_class_a').get());

  // Assertion 50: Student A cannot read class broadcast for another class (DENY)
  await assertFails(studentADb.doc('notifications/notif_class_b').get());
});

// Group 8: Actual Collection Query Tests (Testing query constraints against Rules)
test('8. Actual Firestore Collection Query Tests', async () => {
  const studentADb = testEnv.authenticatedContext('student_a', {
    email: 'studenta@awkum.edu.pk',
    email_verified: true,
  }).firestore();
  const crDb = testEnv.authenticatedContext('cr_a', {
    email: 'cra@awkum.edu.pk',
    email_verified: true,
  }).firestore();

  // Assertion 51: Student query scoped to own notifications & class broadcast succeeds (ALLOW)
  await assertSucceeds(
    studentADb
      .collection('notifications')
      .where('recipientUid', 'in', ['student_a', 'class_sec_a'])
      .get()
  );

  // Assertion 52: Student query attempting to include other student notifications fails (DENY)
  await assertFails(
    studentADb
      .collection('notifications')
      .where('recipientUid', 'in', ['student_a', 'student_b'])
      .get()
  );

  // Assertion 53: Student query attempting to include other class broadcast fails (DENY)
  await assertFails(
    studentADb
      .collection('notifications')
      .where('recipientUid', 'in', ['student_a', 'class_sec_b'])
      .get()
  );

  // Assertion 54: CR Section A query on Section A student enrollments succeeds (ALLOW)
  await assertSucceeds(
    crDb
      .collection('studentEnrollments')
      .where('sectionId', '==', 'sec_a')
      .get()
  );

  // Assertion 55: CR Section A query on Section B student enrollments fails (DENY)
  await assertFails(
    crDb
      .collection('studentEnrollments')
      .where('sectionId', '==', 'sec_b')
      .get()
  );
});

// Group 9: Inconsistent Notification Sender Identity, Conflicting Fields & Authoritative Role Tests
test('9. Notification Sender Identity & Authoritative Role Tests', async () => {
  const studentADb = testEnv.authenticatedContext('student_a', {
    email: 'studenta@awkum.edu.pk',
    email_verified: true,
  }).firestore();
  const teacher1Db = testEnv.authenticatedContext('teacher_1', {
    email: 'teacher1@awkum.edu.pk',
    email_verified: true,
  }).firestore();
  const crDb = testEnv.authenticatedContext('cr_a', {
    email: 'cra@awkum.edu.pk',
    email_verified: true,
  }).firestore();

  // Assertion 56: Conflicting identity: senderUid='admin_active' with actorUid='student_a' (DENY)
  await assertFails(
    studentADb.collection('notifications').add({
      senderUid: 'admin_active',
      actorUid: 'student_a',
      sourceType: 'question',
      recipientRole: 'teacher',
      recipientUid: 'teacher_1',
      title: 'Spoofed Question',
      createdAt: new Date().toISOString(),
    })
  );

  // Assertion 57: Conflicting identity: senderUid='student_a' with actorUid='admin_active' (DENY)
  await assertFails(
    studentADb.collection('notifications').add({
      senderUid: 'student_a',
      actorUid: 'admin_active',
      sourceType: 'question',
      recipientRole: 'teacher',
      recipientUid: 'teacher_1',
      title: 'Spoofed Question',
      createdAt: new Date().toISOString(),
    })
  );

  // Assertion 58: Student attempting to claim senderRole='master_admin' (DENY)
  await assertFails(
    studentADb.collection('notifications').add({
      senderUid: 'student_a',
      senderRole: 'master_admin',
      sourceType: 'question',
      recipientRole: 'teacher',
      recipientUid: 'teacher_1',
      title: 'Forged Role',
      createdAt: new Date().toISOString(),
    })
  );

  // Assertion 59: Student attempting to claim senderRole='teacher' (DENY)
  await assertFails(
    studentADb.collection('notifications').add({
      senderUid: 'student_a',
      senderRole: 'teacher',
      sourceType: 'question',
      recipientRole: 'teacher',
      recipientUid: 'teacher_1',
      title: 'Forged Role',
      createdAt: new Date().toISOString(),
    })
  );

  // Assertion 60: Student attempting to claim senderRole='cr' (DENY)
  await assertFails(
    studentADb.collection('notifications').add({
      senderUid: 'student_a',
      senderRole: 'cr',
      sourceType: 'question',
      recipientRole: 'teacher',
      recipientUid: 'teacher_1',
      title: 'Forged Role',
      createdAt: new Date().toISOString(),
    })
  );

  // Assertion 61: Student with valid self-identity and senderRole='student' asking question (ALLOW)
  await assertSucceeds(
    studentADb.collection('notifications').add({
      senderUid: 'student_a',
      senderRole: 'student',
      sourceType: 'question',
      recipientRole: 'teacher',
      recipientUid: 'teacher_1',
      title: 'Valid Question',
      createdAt: new Date().toISOString(),
    })
  );

  // Assertion 62: Active Teacher 1 creating notification with valid role (ALLOW)
  await assertSucceeds(
    teacher1Db.collection('notifications').add({
      senderUid: 'teacher_1',
      senderRole: 'teacher',
      sourceType: 'announcement',
      recipientRole: 'student',
      recipientUid: 'student_a',
      title: 'Teacher Assignment Notice',
      createdAt: new Date().toISOString(),
    })
  );

  // Assertion 63: Teacher 1 attempting to claim senderRole='master_admin' (DENY)
  await assertFails(
    teacher1Db.collection('notifications').add({
      senderUid: 'teacher_1',
      senderRole: 'master_admin',
      sourceType: 'announcement',
      recipientRole: 'student',
      recipientUid: 'student_a',
      title: 'Spoofed Notice',
      createdAt: new Date().toISOString(),
    })
  );

  // Assertion 64: Active CR Section A creating class notification with valid role (ALLOW)
  await assertSucceeds(
    crDb.collection('notifications').add({
      senderUid: 'cr_a',
      senderRole: 'cr',
      sourceType: 'announcement',
      recipientRole: 'student',
      recipientUid: 'class_sec_a',
      title: 'CR Class Announcement',
      createdAt: new Date().toISOString(),
    })
  );

  // Assertion 65: CR Section A attempting to claim senderRole='master_admin' (DENY)
  await assertFails(
    crDb.collection('notifications').add({
      senderUid: 'cr_a',
      senderRole: 'master_admin',
      sourceType: 'announcement',
      recipientRole: 'student',
      recipientUid: 'class_sec_a',
      title: 'Spoofed Announcement',
      createdAt: new Date().toISOString(),
    })
  );
});

// Group 10: Bootstrap Master Admin Lifecycle & Revocation Parity Tests
test('10. Bootstrap Master Admin Lifecycle & Revocation Parity Tests', async () => {
  const coldStartBootstrapDb = testEnv.authenticatedContext('bootstrap_cold_start', {
    email: 'hasnainbuilds724656@gmail.com',
    email_verified: true,
  }).firestore();
  const activeBootstrapDb = testEnv.authenticatedContext('bootstrap_active', {
    email: 'hasnainbuilds724656@gmail.com',
    email_verified: true,
  }).firestore();
  const revokedBootstrapDb = testEnv.authenticatedContext('bootstrap_revoked', {
    email: 'hasnainbuilds724656@gmail.com',
    email_verified: true,
  }).firestore();
  const suspendedBootstrapDb = testEnv.authenticatedContext('bootstrap_suspended', {
    email: 'hasnainbuilds724656@gmail.com',
    email_verified: true,
  }).firestore();
  const unverifiedBootstrapDb = testEnv.authenticatedContext('bootstrap_unverified', {
    email: 'hasnainbuilds724656@gmail.com',
    email_verified: false,
  }).firestore();

  // Assertion 66: Missing appConfig/bootstrap fails CLOSED (DENY), then explicit recovery_enabled with future expiry permits initial setup (ALLOW)
  await assertFails(
    coldStartBootstrapDb.doc('config/portalSettings').set({
      appName: 'Should Fail Closed When Bootstrap Doc Missing',
      updatedAt: new Date().toISOString(),
    })
  );
  await testEnv.withSecurityRulesDisabled(async (context) => {
    await context.firestore().doc('appConfig/bootstrap').set({
      status: 'recovery_enabled',
      expiresAtMs: Date.now() + 5 * 60 * 1000,
      updatedAt: new Date().toISOString(),
    });
  });
  await assertSucceeds(
    coldStartBootstrapDb.doc('config/portalSettings').set({
      appName: 'AWKUM ClassHub Recovery Window',
      updatedAt: new Date().toISOString(),
    })
  );

  // Assertion 67: Active authoritative admins/{uid} record permits administrative write (ALLOW)
  await assertSucceeds(
    activeBootstrapDb.doc('config/portalSettings').set({
      appName: 'AWKUM ClassHub Active Bootstrap',
      updatedAt: new Date().toISOString(),
    })
  );

  // Assertion 68: REVOKED admins/{uid} record strictly DENIES administrative write (DENY)
  await assertFails(
    revokedBootstrapDb.doc('config/portalSettings').set({
      appName: 'Hacked Branding Revoked',
      updatedAt: new Date().toISOString(),
    })
  );

  // Assertion 69: SUSPENDED admins/{uid} record strictly DENIES administrative write (DENY)
  await assertFails(
    suspendedBootstrapDb.doc('config/portalSettings').set({
      appName: 'Hacked Branding Suspended',
      updatedAt: new Date().toISOString(),
    })
  );

  // Assertion 70: UNVERIFIED email strictly DENIES administrative write (DENY)
  await assertFails(
    unverifiedBootstrapDb.doc('config/portalSettings').set({
      appName: 'Hacked Branding Unverified',
      updatedAt: new Date().toISOString(),
    })
  );
});

// Group 11: Master Admin Bootstrap Strict Security Matrix & Lifecycle Edge Cases
test('11. Master Admin Bootstrap Strict Security Matrix & Lifecycle Edge Cases', async () => {
  const bootstrapEmail = 'hasnainbuilds724656@gmail.com';

  const missingStatusAdmin = testEnv.authenticatedContext('admin_missing_status', {
    email: bootstrapEmail,
    email_verified: true,
  }).firestore();
  const missingRoleAdmin = testEnv.authenticatedContext('admin_missing_role', {
    email: bootstrapEmail,
    email_verified: true,
  }).firestore();
  const invalidRoleAdmin = testEnv.authenticatedContext('admin_invalid_role', {
    email: bootstrapEmail,
    email_verified: true,
  }).firestore();
  const suspendedAdmin = testEnv.authenticatedContext('admin_suspended_strict', {
    email: bootstrapEmail,
    email_verified: true,
  }).firestore();
  const revokedAdmin = testEnv.authenticatedContext('admin_revoked_strict', {
    email: bootstrapEmail,
    email_verified: true,
  }).firestore();
  const normalUserBootstrapDisabled = testEnv.authenticatedContext('normal_user_no_bootstrap', {
    email: bootstrapEmail,
    email_verified: true,
  }).firestore();

  // Seed edge case admin docs using disabled rules
  await testEnv.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    await db.doc('admins/admin_missing_status').set({
      uid: 'admin_missing_status',
      email: bootstrapEmail,
      role: 'master_admin',
      // status omitted
    });
    await db.doc('admins/admin_missing_role').set({
      uid: 'admin_missing_role',
      email: bootstrapEmail,
      status: 'active',
      // role omitted
    });
    await db.doc('admins/admin_invalid_role').set({
      uid: 'admin_invalid_role',
      email: bootstrapEmail,
      role: 'student',
      status: 'active',
    });
    await db.doc('admins/admin_suspended_strict').set({
      uid: 'admin_suspended_strict',
      email: bootstrapEmail,
      role: 'master_admin',
      status: 'suspended',
    });
    await db.doc('admins/admin_revoked_strict').set({
      uid: 'admin_revoked_strict',
      email: bootstrapEmail,
      role: 'master_admin',
      status: 'revoked',
    });
    // Set bootstrap status to disabled (recovery disabled)
    await db.doc('appConfig/bootstrap').set({
      status: 'disabled',
      updatedAt: new Date().toISOString(),
    });
  });

  // Assertion 71: Missing status field strictly DENIES privilege (DENY)
  await assertFails(
    missingStatusAdmin.doc('config/portalSettings').set({
      appName: 'Hacked Missing Status',
      updatedAt: new Date().toISOString(),
    })
  );

  // Assertion 72: Missing role field strictly DENIES privilege (DENY)
  await assertFails(
    missingRoleAdmin.doc('config/portalSettings').set({
      appName: 'Hacked Missing Role',
      updatedAt: new Date().toISOString(),
    })
  );

  // Assertion 73: Invalid role ('student') strictly DENIES privilege (DENY)
  await assertFails(
    invalidRoleAdmin.doc('config/portalSettings').set({
      appName: 'Hacked Invalid Role',
      updatedAt: new Date().toISOString(),
    })
  );

  // Assertion 74: Suspended admin document strictly DENIES privilege (DENY)
  await assertFails(
    suspendedAdmin.doc('config/portalSettings').set({
      appName: 'Hacked Suspended Admin',
      updatedAt: new Date().toISOString(),
    })
  );

  // Assertion 75: Revoked admin document strictly DENIES privilege (DENY)
  await assertFails(
    revokedAdmin.doc('config/portalSettings').set({
      appName: 'Hacked Revoked Admin',
      updatedAt: new Date().toISOString(),
    })
  );

  // Assertion 76: When bootstrap is explicitly disabled and admin record is deleted, bootstrap recovery is blocked (DENY)
  await testEnv.withSecurityRulesDisabled(async (context) => {
    await context.firestore().doc('admins/admin_missing_status').delete();
  });
  await assertFails(
    missingStatusAdmin.doc('config/portalSettings').set({
      appName: 'Hacked Deleted Record with Bootstrap Disabled',
      updatedAt: new Date().toISOString(),
    })
  );
});

// Group 12: Private Metadata Separation & Least-Privilege Catalog Access Tests
test('12. Private Metadata Protection & Public Catalog Isolation Tests', async () => {
  const unauthDb = testEnv.unauthenticatedContext().firestore();
  const studentADb = testEnv.authenticatedContext('student_a', {
    email: 'studenta@awkum.edu.pk',
    email_verified: true,
  }).firestore();
  const teacher1Db = testEnv.authenticatedContext('teacher_1', {
    email: 'teacher1@awkum.edu.pk',
    email_verified: true,
  }).firestore();
  const crDb = testEnv.authenticatedContext('cr_a', {
    email: 'cra@awkum.edu.pk',
    email_verified: true,
  }).firestore();
  const grDb = testEnv.authenticatedContext('gr_a', {
    email: 'gra@awkum.edu.pk',
    email_verified: true,
  }).firestore();
  const activeAdminDb = testEnv.authenticatedContext('admin_active', {
    email: 'admin@awkum.edu.pk',
    email_verified: true,
  }).firestore();

  // A. Student can read sanitized subjectCatalog & publicSubjectOfferings
  await assertSucceeds(studentADb.doc('subjectCatalog/cat_cs101').get());
  await assertSucceeds(studentADb.doc('publicSubjectOfferings/subj_cs101').get());
  await assertSucceeds(studentADb.collection('publicSubjectOfferings').get());

  // B & E. Student cannot read private subjects, teacherAssignments, or subjectTeacherAssignments
  await assertFails(studentADb.doc('subjects/subj_cs101').get());
  await assertFails(studentADb.collection('subjects').get());
  await assertFails(studentADb.doc('subjectTeacherAssignments/sta_cs101').get());
  await assertFails(studentADb.collection('subjectTeacherAssignments').get());
  await assertFails(studentADb.doc('teacherAssignments/ta_teacher_1').get());

  // C. Assigned teacher accesses ONLY their own subjects/assignments, NOT other teachers' records
  await assertSucceeds(teacher1Db.doc('subjects/subj_cs101').get());
  await assertSucceeds(teacher1Db.collection('subjects').where('teacherUid', '==', 'teacher_1').get());
  await assertSucceeds(teacher1Db.doc('subjectTeacherAssignments/sta_cs101').get());
  await assertSucceeds(teacher1Db.doc('teacherAssignments/ta_teacher_1').get());
  await assertFails(teacher1Db.collection('subjects').get());
  await assertFails(teacher1Db.doc('subjects/subj_cs102').get());
  await assertFails(teacher1Db.doc('subjectTeacherAssignments/sta_cs102').get());
  await assertFails(teacher1Db.doc('teacherAssignments/ta_teacher_2').get());

  // D & E. CR and GR read ONLY their own role/section coordination records & sanitized catalog
  await assertSucceeds(crDb.doc('crAssignments/cr_sec_a').get());
  await assertSucceeds(crDb.doc('sections/sec_a').get());
  await assertSucceeds(crDb.doc('publicSubjectOfferings/subj_cs101').get());
  await assertFails(crDb.doc('crAssignments/cr_sec_b').get());
  await assertFails(crDb.doc('grAssignments/gr_sec_a').get());
  await assertFails(crDb.doc('sections/sec_b').get());
  await assertFails(crDb.doc('subjects/subj_cs101').get());
  await assertFails(crDb.doc('subjectTeacherAssignments/sta_cs101').get());

  await assertSucceeds(grDb.doc('grAssignments/gr_sec_a').get());
  await assertSucceeds(grDb.doc('sections/sec_a').get());
  await assertSucceeds(grDb.doc('publicSubjectOfferings/subj_cs101').get());
  await assertFails(grDb.doc('grAssignments/gr_sec_b').get());
  await assertFails(grDb.doc('crAssignments/cr_sec_a').get());
  await assertFails(grDb.doc('sections/sec_b').get());
  await assertFails(grDb.doc('subjects/subj_cs101').get());
  await assertFails(grDb.doc('subjectTeacherAssignments/sta_cs101').get());

  // F. Unauthenticated/student cannot read CR/GR fields in sections/classes, while publicSections is open & PII-free
  await assertFails(unauthDb.doc('sections/sec_a').get());
  await assertFails(unauthDb.doc('classes/cls_bsse').get());
  await assertSucceeds(unauthDb.doc('publicSections/sec_a').get());
  await assertSucceeds(studentADb.doc('publicSections/sec_a').get());
  await assertFails(studentADb.doc('sections/sec_a').get());
  await assertFails(studentADb.doc('classes/cls_bsse').get());

  // Schema guard prevents polluting sanitized public collections with private contact/assignment fields
  await assertFails(
    activeAdminDb.doc('publicSubjectOfferings/subj_leak_test').set({
      name: 'Leak Test',
      code: 'LT100',
      teacherEmail: 'secret@awkum.edu.pk',
      teacherWhatsappNumber: '+923000000000',
    })
  );
  await assertFails(
    activeAdminDb.doc('publicSections/sec_leak_test').set({
      name: 'Section Leak',
      status: 'Active',
      assignedCREmail: 'crsecret@awkum.edu.pk',
      assignedCRUid: 'cr_a',
    })
  );
});

// Group 13: Bootstrap Fail-Closed, Expiry & Self-Creation Prevention Matrix
test('13. Bootstrap Fail-Closed, Expiry & Self-Creation Prevention Tests', async () => {
  const bootstrapEmail = 'hasnainbuilds724656@gmail.com';
  const recoveryCandidateDb = testEnv.authenticatedContext('bootstrap_recovery_candidate', {
    email: bootstrapEmail,
    email_verified: true,
  }).firestore();
  const unverifiedBootstrapDb = testEnv.authenticatedContext('bootstrap_recovery_unverified', {
    email: bootstrapEmail,
    email_verified: false,
  }).firestore();
  const deletedAdminCandidateDb = testEnv.authenticatedContext('bootstrap_deleted_admin', {
    email: bootstrapEmail,
    email_verified: true,
  }).firestore();
  const authoritativeAdminDb = testEnv.authenticatedContext('admin_active', {
    email: 'admin@awkum.edu.pk',
    email_verified: true,
  }).firestore();

  // 1. Missing appConfig/bootstrap MUST fail closed
  await testEnv.withSecurityRulesDisabled(async (context) => {
    await context.firestore().doc('appConfig/bootstrap').delete();
    await context.firestore().doc('admins/bootstrap_deleted_admin').set({
      uid: 'bootstrap_deleted_admin',
      email: bootstrapEmail,
      role: 'master_admin',
      status: 'active',
    });
  });
  await assertFails(
    recoveryCandidateDb.doc('config/portalSettings').set({ appName: 'Blocked Missing Bootstrap' })
  );

  // 2. Cold-start/unprivileged client CANNOT read, create, or update appConfig/bootstrap (even when missing)
  await assertFails(recoveryCandidateDb.doc('appConfig/bootstrap').get());
  await assertFails(
    recoveryCandidateDb.doc('appConfig/bootstrap').set({
      status: 'recovery_enabled',
      expiresAtMs: Date.now() + 600_000,
    })
  );

  // 3. Explicit status: 'disabled' DENIES bootstrap
  await testEnv.withSecurityRulesDisabled(async (context) => {
    await context.firestore().doc('appConfig/bootstrap').set({
      status: 'disabled',
      expiresAtMs: Date.now() + 600_000,
    });
  });
  await assertFails(
    recoveryCandidateDb.doc('config/portalSettings').set({ appName: 'Blocked Disabled Bootstrap' })
  );

  // 4. Explicit recovery_enabled with PAST expiry DENIES bootstrap
  await testEnv.withSecurityRulesDisabled(async (context) => {
    await context.firestore().doc('appConfig/bootstrap').set({
      status: 'recovery_enabled',
      expiresAtMs: Date.now() - 60_000,
    });
  });
  await assertFails(
    recoveryCandidateDb.doc('config/portalSettings').set({ appName: 'Blocked Expired Bootstrap' })
  );

  // 5. Explicit recovery_enabled with FUTURE expiry ALLOWS verified bootstrap master admin, but DENIES unverified token
  await testEnv.withSecurityRulesDisabled(async (context) => {
    await context.firestore().doc('appConfig/bootstrap').set({
      status: 'recovery_enabled',
      expiresAtMs: Date.now() + 600_000,
    });
  });
  await assertSucceeds(
    recoveryCandidateDb.doc('config/portalSettings').set({ appName: 'Allowed Recovery Window' })
  );
  await assertFails(
    unverifiedBootstrapDb.doc('config/portalSettings').set({ appName: 'Blocked Unverified Recovery' })
  );

  // 6. Active authoritative admins/{uid} works AFTER bootstrap is disabled/completed
  await assertSucceeds(
    authoritativeAdminDb.doc('appConfig/bootstrap').set({
      status: 'disabled',
      completedAt: new Date().toISOString(),
    })
  );
  await assertSucceeds(
    authoritativeAdminDb.doc('config/portalSettings').set({ appName: 'Active Authoritative After Disabled' })
  );

  // 7. Deleting admins/{uid} NEVER automatically re-enables bootstrap when bootstrap is disabled or missing
  await testEnv.withSecurityRulesDisabled(async (context) => {
    await context.firestore().doc('admins/bootstrap_deleted_admin').delete();
  });
  await assertFails(
    deletedAdminCandidateDb.doc('config/portalSettings').set({ appName: 'Blocked After Admin Deleted Disabled' })
  );
  await testEnv.withSecurityRulesDisabled(async (context) => {
    await context.firestore().doc('appConfig/bootstrap').delete();
  });
  await assertFails(
    deletedAdminCandidateDb.doc('config/portalSettings').set({ appName: 'Blocked After Admin Deleted Missing' })
  );
});

// Group 14: Notification Identity Consistency & Spoofing Prevention Tests
test('14. Notification Identity Consistency & Spoofing Prevention Tests', async () => {
  const studentADb = testEnv.authenticatedContext('student_a', {
    email: 'studenta@awkum.edu.pk',
    email_verified: true,
  }).firestore();
  const teacher1Db = testEnv.authenticatedContext('teacher_1', {
    email: 'teacher1@awkum.edu.pk',
    email_verified: true,
  }).firestore();
  const crDb = testEnv.authenticatedContext('cr_a', {
    email: 'cra@awkum.edu.pk',
    email_verified: true,
  }).firestore();
  const activeAdminDb = testEnv.authenticatedContext('admin_active', {
    email: 'admin@awkum.edu.pk',
    email_verified: true,
  }).firestore();

  // Spoofing createdBy alongside valid senderUid -> DENY
  await assertFails(
    studentADb.collection('notifications').add({
      senderUid: 'student_a',
      createdBy: 'admin_active',
      senderRole: 'student',
      sourceType: 'question',
      recipientRole: 'teacher',
      recipientUid: 'teacher_1',
      title: 'Conflicting CreatedBy',
    })
  );

  // Omitted senderUid with spoofed createdBy -> DENY
  await assertFails(
    studentADb.collection('notifications').add({
      actorUid: 'student_a',
      createdBy: 'admin_active',
      sourceType: 'question',
      recipientRole: 'teacher',
      recipientUid: 'teacher_1',
      title: 'Conflicting Actor vs CreatedBy',
    })
  );

  // Mismatched actorEmail -> DENY
  await assertFails(
    studentADb.collection('notifications').add({
      senderUid: 'student_a',
      senderEmail: 'studenta@awkum.edu.pk',
      actorEmail: 'teacher1@awkum.edu.pk',
      senderRole: 'student',
      sourceType: 'question',
      recipientRole: 'teacher',
      recipientUid: 'teacher_1',
      title: 'Mismatched ActorEmail',
    })
  );

  // Conflicting senderRole vs actorRole (even from valid teacher!) -> DENY
  await assertFails(
    teacher1Db.collection('notifications').add({
      senderUid: 'teacher_1',
      actorUid: 'teacher_1',
      createdBy: 'teacher_1',
      senderRole: 'teacher',
      actorRole: 'student',
      sourceType: 'announcement',
      recipientRole: 'student',
      recipientUid: 'student_a',
      title: 'Conflicting Roles',
    })
  );

  // Consistent Student question -> ALLOW
  await assertSucceeds(
    studentADb.collection('notifications').add({
      senderUid: 'student_a',
      actorUid: 'student_a',
      createdBy: 'student_a',
      senderEmail: 'studenta@awkum.edu.pk',
      actorEmail: 'studenta@awkum.edu.pk',
      senderRole: 'student',
      actorRole: 'student',
      sourceType: 'question',
      recipientRole: 'teacher',
      recipientUid: 'teacher_1',
      title: 'Consistent Student Question',
    })
  );

  // Consistent Teacher cancellation/announcement -> ALLOW
  await assertSucceeds(
    teacher1Db.collection('notifications').add({
      senderUid: 'teacher_1',
      createdBy: 'teacher_1',
      senderEmail: 'teacher1@awkum.edu.pk',
      senderRole: 'teacher',
      sourceType: 'class_cancelled',
      recipientRole: 'student',
      recipientUid: 'class_sec_a',
      title: 'Class Cancelled Today',
    })
  );

  // Consistent CR broadcast -> ALLOW
  await assertSucceeds(
    crDb.collection('notifications').add({
      senderUid: 'cr_a',
      createdBy: 'cr_a',
      senderEmail: 'cra@awkum.edu.pk',
      senderRole: 'cr',
      sourceType: 'announcement',
      recipientRole: 'student',
      recipientUid: 'class_sec_a',
      title: 'CR Schedule Update',
    })
  );

  // Active Master Admin notification -> ALLOW
  await assertSucceeds(
    activeAdminDb.collection('notifications').add({
      senderUid: 'admin_active',
      createdBy: 'admin_active',
      senderRole: 'master_admin',
      sourceType: 'system_notice',
      recipientRole: 'all',
      recipientUid: 'all',
      title: 'Admin Broadcast',
    })
  );
});

// Group 15: Release Readiness — First-Time Provisioning, Public Projection Update Privacy & Cached Old-Client Queries
test('15. Release Readiness — First-Time Provisioning, Public Projection Privacy & Old-Client Matrix', async () => {
  const bootstrapEmail = 'hasnainbuilds724656@gmail.com';
  const activeAdminDb = testEnv.authenticatedContext('admin_active', {
    email: 'admin@awkum.edu.pk',
    email_verified: true,
  }).firestore();
  const studentADb = testEnv.authenticatedContext('student_a', {
    email: 'studenta@awkum.edu.pk',
    email_verified: true,
  }).firestore();
  const crDb = testEnv.authenticatedContext('cr_a', {
    email: 'cra@awkum.edu.pk',
    email_verified: true,
  }).firestore();
  const teacher1Db = testEnv.authenticatedContext('teacher_1', {
    email: 'teacher1@awkum.edu.pk',
    email_verified: true,
  }).firestore();
  const newBootstrapAdminDb = testEnv.authenticatedContext('bootstrap_new_admin', {
    email: bootstrapEmail,
    email_verified: true,
  }).firestore();

  // 15A. Public collection privacy on UPDATE as well as CREATE
  await assertSucceeds(
    activeAdminDb.doc('publicSubjectOfferings/subj_update_check').set({
      id: 'subj_update_check',
      name: 'Clean Course',
      code: 'CS201',
      status: 'Unassigned',
    })
  );
  await assertFails(
    activeAdminDb.doc('publicSubjectOfferings/subj_update_check').update({
      teacherWhatsappNumber: '+923001112233',
    })
  );
  await assertFails(
    activeAdminDb.doc('publicSubjectOfferings/subj_update_check').update({
      assignedTeacherEmail: 'private@awkum.edu.pk',
    })
  );
  await assertFails(
    activeAdminDb.doc('publicSubjectOfferings/subj_update_check').update({
      invitationPasswordHash: 'hash_abc',
    })
  );

  await assertSucceeds(
    activeAdminDb.doc('publicSections/sec_update_check').set({
      id: 'sec_update_check',
      classId: 'cls_bsse',
      className: 'BSSE',
      name: 'Section C',
      label: 'BSSE — Section C',
      status: 'Active',
      registrationStatus: 'open',
    })
  );
  await assertFails(
    activeAdminDb.doc('publicSections/sec_update_check').update({
      assignedCREmail: 'cra@awkum.edu.pk',
    })
  );
  await assertFails(
    activeAdminDb.doc('publicSections/sec_update_check').update({
      assignedGRUid: 'gr_a',
    })
  );

  // 15B. Non-admin callers cannot modify or delete public projections
  await assertFails(
    studentADb.doc('publicSections/sec_a').update({ registrationStatus: 'closed' })
  );
  await assertFails(crDb.doc('publicSections/sec_a').delete());
  await assertFails(
    studentADb.doc('publicSubjectOfferings/subj_cs101').update({ assignedTeacher: 'Spoofed' })
  );
  await assertFails(teacher1Db.doc('publicSubjectOfferings/subj_cs101').delete());
  await assertFails(
    teacher1Db.doc('publicSubjectOfferings/subj_cs102').set({
      id: 'subj_cs102',
      teacherUid: 'teacher_1',
      status: 'Assigned',
    })
  );

  // 15C. Master Admin first-record provisioning lifecycle & immediate revocation
  await testEnv.withSecurityRulesDisabled(async (context) => {
    await context.firestore().doc('admins/bootstrap_new_admin').delete();
    await context.firestore().doc('appConfig/bootstrap').set({
      status: 'recovery_enabled',
      expiresAtMs: Date.now() + 600_000,
    });
  });

  // Bootstrap Master Admin can provision their authoritative admins/{uid} doc during open recovery window
  await assertSucceeds(
    newBootstrapAdminDb.doc('admins/bootstrap_new_admin').set({
      uid: 'bootstrap_new_admin',
      email: bootstrapEmail,
      role: 'master_admin',
      status: 'active',
    })
  );

  // Newly provisioned authoritative Master Admin can immediately disable bootstrap & operate without recovery window
  await assertSucceeds(
    newBootstrapAdminDb.doc('appConfig/bootstrap').set({
      status: 'disabled',
      completedAt: new Date().toISOString(),
    })
  );
  await assertSucceeds(
    newBootstrapAdminDb.doc('config/portalSettings').set({ appName: 'Authoritative After Provisioning' })
  );

  // Revoking admins/bootstrap_new_admin immediately denies privileged access even though bootstrap was previously completed
  await testEnv.withSecurityRulesDisabled(async (context) => {
    await context.firestore().doc('admins/bootstrap_new_admin').set({
      uid: 'bootstrap_new_admin',
      email: bootstrapEmail,
      role: 'master_admin',
      status: 'revoked',
    });
  });
  await assertFails(
    newBootstrapAdminDb.doc('config/portalSettings').set({ appName: 'Blocked After Admin Revoked' })
  );

  // 15D. Cached old-client query matrix vs updated public-collection queries
  await assertFails(studentADb.collection('sections').get());
  await assertFails(studentADb.collection('classes').get());
  await assertFails(studentADb.collection('subjects').get());
  await assertFails(studentADb.collection('subjectTeacherAssignments').get());
  await assertFails(teacher1Db.collection('sections').get());

  await assertSucceeds(studentADb.collection('publicSections').get());
  await assertSucceeds(studentADb.collection('academicClasses').get());
  await assertSucceeds(studentADb.collection('publicSubjectOfferings').get());
  await assertSucceeds(teacher1Db.collection('publicSections').get());
});

// Group 16: Developer Team Members Private Collection & Public Projection Security Rules
test('16. Developer Team Members Private Collection & Public Projection Security Rules', async () => {
  const unauthDb = testEnv.unauthenticatedContext().firestore();
  const studentADb = testEnv.authenticatedContext('student_a', {
    email: 'studenta@awkum.edu.pk',
    email_verified: true,
  }).firestore();
  const teacher1Db = testEnv.authenticatedContext('teacher_1', {
    email: 'teacher1@awkum.edu.pk',
    email_verified: true,
  }).firestore();
  const crDb = testEnv.authenticatedContext('cr_a', {
    email: 'cra@awkum.edu.pk',
    email_verified: true,
  }).firestore();
  const grDb = testEnv.authenticatedContext('gr_a', {
    email: 'gra@awkum.edu.pk',
    email_verified: true,
  }).firestore();
  const revokedAdminDb = testEnv.authenticatedContext('admin_revoked', {
    email: 'revoked@awkum.edu.pk',
    email_verified: true,
  }).firestore();
  const suspendedAdminDb = testEnv.authenticatedContext('admin_suspended', {
    email: 'suspended@awkum.edu.pk',
    email_verified: true,
  }).firestore();
  const activeAdminDb = testEnv.authenticatedContext('admin_active', {
    email: 'admin@awkum.edu.pk',
    email_verified: true,
  }).firestore();

  const validCloudinaryUrl =
    'https://res.cloudinary.com/demo/image/upload/v1/awkum_classhub/team_members/member_a.webp';

  await testEnv.withSecurityRulesDisabled(async (context) => {
    await context.firestore().doc('developerTeamMembers/tm_draft_secret').set({
      id: 'tm_draft_secret',
      name: 'Secret Draft Member',
      role: 'UI Contributor',
      bio: 'Internal draft note.',
      photoUrl: validCloudinaryUrl,
      altText: 'Secret Draft Member',
      socialUrl: '',
      displayOrder: 0,
      status: 'draft',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      createdBy: 'admin@awkum.edu.pk',
      updatedBy: 'admin@awkum.edu.pk',
    });
  });

  // 16A. Non-admins and inactive/revoked admins CANNOT read or list developerTeamMembers
  await assertFails(unauthDb.doc('developerTeamMembers/tm_draft_secret').get());
  await assertFails(studentADb.doc('developerTeamMembers/tm_draft_secret').get());
  await assertFails(studentADb.collection('developerTeamMembers').get());
  await assertFails(teacher1Db.doc('developerTeamMembers/tm_draft_secret').get());
  await assertFails(crDb.doc('developerTeamMembers/tm_draft_secret').get());
  await assertFails(grDb.doc('developerTeamMembers/tm_draft_secret').get());
  await assertFails(revokedAdminDb.doc('developerTeamMembers/tm_draft_secret').get());
  await assertFails(suspendedAdminDb.doc('developerTeamMembers/tm_draft_secret').get());

  // 16B. Non-admins CANNOT create, update, or delete developerTeamMembers
  await assertFails(
    studentADb.doc('developerTeamMembers/tm_spoof').set({
      id: 'tm_spoof',
      name: 'Spoofed',
      role: 'Hacker',
      displayOrder: 0,
      status: 'published',
    })
  );

  // 16C. Active verified Master Admin CAN read, create, and update valid developerTeamMembers docs, but CANNOT hard-delete
  await assertSucceeds(activeAdminDb.doc('developerTeamMembers/tm_draft_secret').get());
  await assertSucceeds(activeAdminDb.collection('developerTeamMembers').get());
  await assertSucceeds(
    activeAdminDb.doc('developerTeamMembers/tm_valid_pub').set({
      id: 'tm_valid_pub',
      name: 'Valid Contributor',
      role: 'QA Lead',
      bio: 'Verifies every release.',
      photoUrl: validCloudinaryUrl,
      altText: 'Valid Contributor portrait',
      socialUrl: 'https://github.com/valid-contributor',
      displayOrder: 1,
      status: 'published',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      createdBy: 'admin@awkum.edu.pk',
      updatedBy: 'admin@awkum.edu.pk',
    })
  );
  await assertFails(activeAdminDb.doc('developerTeamMembers/tm_valid_pub').delete());

  // 16D. Schema rules reject invalid Cloudinary / unsafe URLs or mismatched IDs even from Master Admin
  await assertFails(
    activeAdminDb.doc('developerTeamMembers/tm_bad_url').set({
      id: 'tm_bad_url',
      name: 'Bad Photo',
      role: 'Tester',
      photoUrl: 'https://evil.example.com/pic.png',
      displayOrder: 0,
      status: 'published',
    })
  );
  await assertFails(
    activeAdminDb.doc('developerTeamMembers/tm_bad_status').set({
      id: 'tm_bad_status',
      name: 'Bad Status',
      role: 'Tester',
      photoUrl: validCloudinaryUrl,
      displayOrder: 0,
      status: 'superadmin',
    })
  );

  // 16E. Published appConfig/developerProfile with sanitized teamMembers array is readable by signed-in student
  await assertSucceeds(
    activeAdminDb.doc('appConfig/developerProfile').set({
      fullName: 'HASNAIN QADIR',
      professionalTitle: 'Developer',
      profileImage: null,
      published: true,
      teamMembers: [
        {
          id: 'tm_valid_pub',
          name: 'Valid Contributor',
          role: 'QA Lead',
          bio: 'Verifies every release.',
          photoUrl: validCloudinaryUrl,
          altText: 'Valid Contributor portrait',
          displayOrder: 1,
        },
      ],
      updatedAt: new Date().toISOString(),
      updatedBy: 'admin@awkum.edu.pk',
    })
  );
  await assertSucceeds(studentADb.doc('appConfig/developerProfile').get());
});

// Group 17: Legacy Quiz & Quiz Mark-Entry Collections Lockdown Tests
test('17. Legacy Quiz & Quiz Mark-Entry Collections Lockdown Tests', async () => {
  const studentADb = testEnv.authenticatedContext('student_a', {
    email: 'studenta@awkum.edu.pk',
    email_verified: true,
  }).firestore();
  const crDb = testEnv.authenticatedContext('cr_a', {
    email: 'cra@awkum.edu.pk',
    email_verified: true,
  }).firestore();
  const teacher1Db = testEnv.authenticatedContext('teacher_1', {
    email: 'teacher1@awkum.edu.pk',
    email_verified: true,
  }).firestore();
  const activeAdminDb = testEnv.authenticatedContext('admin_active', {
    email: 'admin@awkum.edu.pk',
    email_verified: true,
  }).firestore();

  await testEnv.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    await db.doc('quizzes/quiz_legacy_1').set({
      id: 'quiz_legacy_1',
      createdByTeacherUid: 'teacher_1',
      currentAssistantUid: 'student_a',
      currentAssistantStatus: 'assigned',
      status: 'in_progress',
      totalMarks: 20,
    });
    await db.doc('quizzes/quiz_legacy_1/students/student_a').set({
      studentUid: 'student_a',
      obtainedMarks: 15,
    });
    await db.doc('quizzes/quiz_legacy_1/auditEvents/evt_1').set({
      id: 'evt_1',
      eventType: 'created',
    });
    await db.doc('quizMarkEntryTasks/task_legacy_1').set({
      id: 'task_legacy_1',
      quizId: 'quiz_legacy_1',
      teacherUid: 'teacher_1',
      helperUid: 'student_a',
      status: 'assigned',
      expiresAtMs: Date.now() + 3600_000,
    });
  });

  for (const db of [studentADb, crDb, teacher1Db, activeAdminDb]) {
    await assertFails(db.doc('quizzes/quiz_legacy_1').get());
    await assertFails(db.collection('quizzes').where('createdByTeacherUid', '==', 'teacher_1').get());
    await assertFails(db.doc('quizzes/quiz_legacy_1').set({ quizName: 'Blocked', totalMarks: 10 }));
    await assertFails(db.doc('quizzes/quiz_legacy_1/students/student_a').get());
    await assertFails(db.collection('quizzes/quiz_legacy_1/students').get());
    await assertFails(db.doc('quizzes/quiz_legacy_1/students/student_a').update({ obtainedMarks: 20 }));
    await assertFails(db.doc('quizzes/quiz_legacy_1/auditEvents/evt_1').get());
    await assertFails(db.doc('quizMarkEntryTasks/task_legacy_1').get());
    await assertFails(db.collection('quizMarkEntryTasks').where('helperUid', '==', 'student_a').get());
    await assertFails(db.doc('quizMarkEntryTasks/task_legacy_1').update({ status: 'submitted' }));
  }
});
