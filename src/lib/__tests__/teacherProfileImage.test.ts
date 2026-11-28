import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import {
  buildProfileImageCloudinaryTarget,
  evaluateProfileImageVisibility,
  isNextVersionValid,
  isStudentAuthorizedForTeacher,
  isTargetTeacherProfile,
} from '../profileImagePolicy';
import { resolveCanonicalTeacherUid } from '../../contexts/TeacherIdentityContext';
import { getOccurrencesForDate, RecurringSchedule } from '../scheduleEngine';
import { AdminUser, ProfileImageMetadata } from '../../data/adminData';
import { SubjectInfo } from '../../data/portalData';
import { createServerApp } from '../../../server';

const teacherAliMeta: ProfileImageMetadata = {
  publicId: 'awkum_classhub/profile_images/uid_teacher_ali/avatar_2001',
  assetId: 'asset_ali_1',
  version: 2001,
  cloudinaryVersion: 1732000001,
  format: 'webp',
  bytes: 138400,
  storageProvider: 'cloudinary',
  updatedAt: '2026-11-16T00:00:00.000Z',
};

const teacherSaraMeta: ProfileImageMetadata = {
  publicId: 'awkum_classhub/profile_images/uid_teacher_sara/avatar_3001',
  assetId: 'asset_sara_1',
  version: 3001,
  cloudinaryVersion: 1732000002,
  format: 'webp',
  bytes: 141200,
  storageProvider: 'cloudinary',
  updatedAt: '2026-11-16T00:00:00.000Z',
};

const teacherAli: Partial<AdminUser> = {
  uid: 'uid_teacher_ali',
  id: 'uid_teacher_ali',
  name: 'Muhammad Ali',
  email: 'ali@awkum.edu.pk',
  role: 'teacher',
  roles: ['teacher'],
  teacherStatus: 'active',
  status: 'active',
  assignedSubjects: ['PHYS-101', 'MATH-101'],
  profileImage: teacherAliMeta,
};

const teacherSara: Partial<AdminUser> = {
  uid: 'uid_teacher_sara',
  id: 'uid_teacher_sara',
  name: 'Dr. Sara Khan',
  email: 'sara@awkum.edu.pk',
  role: 'teacher',
  roles: ['teacher'],
  teacherStatus: 'active',
  status: 'active',
  assignedSubjects: ['SE-301'],
  profileImage: teacherSaraMeta,
};

const teacherRevoked: Partial<AdminUser> = {
  uid: 'uid_teacher_revoked',
  id: 'uid_teacher_revoked',
  name: 'Revoked Instructor',
  email: 'revoked@awkum.edu.pk',
  role: 'student',
  roles: ['student'],
  teacherStatus: 'revoked',
  status: 'active',
  profileImage: {
    publicId: 'awkum_classhub/profile_images/uid_teacher_revoked/avatar_4001',
    assetId: 'asset_rev_1',
    version: 4001,
    cloudinaryVersion: 1732000003,
    format: 'webp',
    bytes: 120000,
    storageProvider: 'cloudinary',
    updatedAt: '2026-11-16T00:00:00.000Z',
  },
};

const student1B: Partial<AdminUser> = {
  uid: 'uid_student_1b',
  id: 'uid_student_1b',
  name: 'Bilal Ahmad',
  email: 'bilal@awkum.edu.pk',
  role: 'student',
  roles: ['student'],
  assignedClass: 'BSCS Semester 1 Section B',
  status: 'active',
  profileImage: {
    publicId: 'awkum_classhub/profile_images/uid_student_1b/avatar_1001',
    assetId: 'asset_stu_1b',
    version: 1001,
    cloudinaryVersion: 1732000004,
    format: 'webp',
    bytes: 98000,
    storageProvider: 'cloudinary',
    updatedAt: '2026-11-16T00:00:00.000Z',
  },
};

const student3A: Partial<AdminUser> = {
  uid: 'uid_student_3a',
  id: 'uid_student_3a',
  name: 'Ayesha Tariq',
  email: 'ayesha@awkum.edu.pk',
  role: 'student',
  roles: ['student'],
  assignedClass: 'BSSE 3A',
  status: 'active',
};

const masterAdmin: Partial<AdminUser> = {
  uid: 'uid_admin',
  id: 'uid_admin',
  email: 'hasnainbuilds724656@gmail.com',
  role: 'master_admin',
  roles: ['master_admin'],
  status: 'active',
};

test('Test A & C: Teacher UID target paths, version monotonicity, and multi-subject canonical resolution', () => {
  const targetPath = buildProfileImageCloudinaryTarget('uid_teacher_ali', 2001);
  assert.equal(targetPath.folder, 'awkum_classhub/profile_images/uid_teacher_ali');
  assert.equal(targetPath.publicId, 'avatar_2001');
  assert.equal(isNextVersionValid(2001, 2002), true);
  assert.equal(isNextVersionValid(2001, 2001), false);
  assert.equal(isNextVersionValid(2001, 1999), false);

  // Two subjects managed by the same teacher UID resolve to the exact same canonical UID
  const subjects: SubjectInfo[] = [
    {
      id: 'PHYS-101',
      name: 'Physics',
      fullName: 'Applied Physics',
      code: 'PHYS-101',
      creditHours: '3 Credit Hours',
      teacher: 'Muhammad Ali',
      teacherEmail: 'ali@awkum.edu.pk',
      teacherUid: 'uid_teacher_ali',
      assignedClass: 'BSCS Semester 1 Section B',
      room: 'Room 204',
      iconName: 'atom',
      color: '#493222',
      totalNotes: 0,
      totalAssignments: 0,
    },
    {
      id: 'MATH-101',
      name: 'Mathematics',
      fullName: 'Calculus & Analytical Geometry',
      code: 'MATH-101',
      creditHours: '3 Credit Hours',
      teacher: 'Muhammad Ali',
      teacherEmail: 'ali@awkum.edu.pk',
      teacherUid: 'uid_teacher_ali',
      assignedClass: 'BSCS Semester 1 Section B',
      room: 'Room 205',
      iconName: 'calculator',
      color: '#668064',
      totalNotes: 0,
      totalAssignments: 0,
    },
  ];

  const subMap = new Map<string, SubjectInfo>();
  const emailMap = new Map<string, string>();
  for (const s of subjects) {
    subMap.set(s.id, s);
    if (s.teacherUid && s.teacherEmail) {
      emailMap.set(s.teacherEmail, s.teacherUid);
    }
  }

  // Matches explicitly by teacherUid or subjectId
  assert.equal(
    resolveCanonicalTeacherUid({ teacherUid: 'uid_teacher_ali', teacherName: 'Different Alias' }, subMap, emailMap),
    'uid_teacher_ali'
  );
  assert.equal(
    resolveCanonicalTeacherUid({ subjectId: 'MATH-101', teacherName: 'Wrong Name' }, subMap, emailMap),
    'uid_teacher_ali'
  );
  // Display name alone must NEVER resolve a UID
  assert.equal(
    resolveCanonicalTeacherUid({ teacherName: 'Muhammad Ali' }, subMap, emailMap),
    ''
  );
});

test('Test B, D, G, H, J: Student-to-assigned-teacher visibility, different teachers isolation, revocation & staff-only student photos', () => {
  const scopedFor1B = [
    {
      id: 'PHYS-101',
      name: 'Physics',
      assignedClass: 'BSCS Semester 1 Section B',
      teacherUid: 'uid_teacher_ali',
      teacherEmail: 'ali@awkum.edu.pk',
      status: 'Assigned',
    },
    {
      id: 'MATH-101',
      name: 'Mathematics',
      assignedClass: 'BSCS Semester 1 Section B',
      teacherUid: 'uid_teacher_ali',
      teacherEmail: 'ali@awkum.edu.pk',
      status: 'Assigned',
    },
  ];

  // Test B & C: Student 1B sees Muhammad Ali across both Physics and Mathematics
  assert.equal(isTargetTeacherProfile(teacherAli), true);
  assert.deepEqual(
    evaluateProfileImageVisibility({
      viewer: student1B,
      target: teacherAli,
      portalContext: 'student_portal',
      studentScopedSubjects: scopedFor1B,
    }),
    { allowed: true, reason: 'student_teacher_scoped' }
  );

  // Test D & G: Student 1B CANNOT view Dr. Sara Khan (assigned only to BSSE 3A)
  assert.deepEqual(
    evaluateProfileImageVisibility({
      viewer: student1B,
      target: teacherSara,
      portalContext: 'student_portal',
      studentScopedSubjects: scopedFor1B,
    }),
    { allowed: false, reason: 'denied_out_of_scope' }
  );

  // Test D: Student 3A scoped to SE-301 sees Dr. Sara Khan, NOT Muhammad Ali
  const scopedFor3A = [
    {
      id: 'SE-301',
      name: 'Software Design',
      assignedClass: 'BSSE 3A',
      teacherUid: 'uid_teacher_sara',
      teacherEmail: 'sara@awkum.edu.pk',
      status: 'Assigned',
    },
  ];
  assert.deepEqual(
    evaluateProfileImageVisibility({
      viewer: student3A,
      target: teacherSara,
      portalContext: 'student_portal',
      studentScopedSubjects: scopedFor3A,
    }),
    { allowed: true, reason: 'student_teacher_scoped' }
  );
  assert.deepEqual(
    evaluateProfileImageVisibility({
      viewer: student3A,
      target: teacherAli,
      portalContext: 'student_portal',
      studentScopedSubjects: scopedFor3A,
    }),
    { allowed: false, reason: 'denied_out_of_scope' }
  );

  // Test H: Revoked teacher is denied for students even if stale schedule entry references them
  assert.deepEqual(
    isStudentAuthorizedForTeacher({
      viewer: student1B,
      target: teacherRevoked,
      studentScopedSubjects: [
        {
          id: 'OLD-101',
          assignedClass: 'BSCS Semester 1 Section B',
          teacherUid: 'uid_teacher_revoked',
          status: 'Assigned',
        },
      ],
    }),
    { allowed: false, reason: 'denied_revoked_staff' }
  );

  // Unassigned / archived subject status does not grant visibility
  assert.deepEqual(
    isStudentAuthorizedForTeacher({
      viewer: student1B,
      target: teacherAli,
      studentScopedSubjects: [
        {
          id: 'PHYS-101',
          assignedClass: 'BSCS Semester 1 Section B',
          teacherUid: 'uid_teacher_ali',
          status: 'Unassigned',
        },
      ],
    }),
    { allowed: false, reason: 'denied_out_of_scope' }
  );

  // Test J: Student-to-student privacy remains strictly blocked
  assert.deepEqual(
    evaluateProfileImageVisibility({
      viewer: student3A,
      target: student1B,
      portalContext: 'student_portal',
      studentScopedSubjects: scopedFor3A,
    }),
    { allowed: false, reason: 'denied_student_to_student' }
  );

  // Teacher owner & Master Admin always allowed
  assert.deepEqual(
    evaluateProfileImageVisibility({
      viewer: teacherAli,
      target: teacherAli,
      portalContext: 'teacher_portal',
    }),
    { allowed: true, reason: 'owner' }
  );
  assert.deepEqual(
    evaluateProfileImageVisibility({
      viewer: masterAdmin,
      target: teacherAli,
      portalContext: 'admin_portal',
    }),
    { allowed: true, reason: 'admin' }
  );
});

test('Schedule engine propagates teacherUid cleanly without storing duplicate image URLs', () => {
  const schedule: RecurringSchedule = {
    id: 'schedule_BSCS_1B',
    classId: 'BSCS Semester 1 Section B',
    items: [
      {
        id: 'entry_1',
        day: 'mon',
        startTime: '10:00 AM',
        endTime: '11:00 AM',
        subjectId: 'PHYS-101',
        subjectName: 'Physics',
        subjectCode: 'PHYS-101',
        room: 'Room 204',
        teacherUid: 'uid_teacher_ali',
        teacherName: 'Muhammad Ali',
        teacherEmail: 'ali@awkum.edu.pk',
      },
    ],
  };

  // 2026-11-16 is a Monday
  const occurrences = getOccurrencesForDate(schedule, '2026-11-16', []);
  assert.equal(occurrences.length, 1);
  assert.equal(occurrences[0].teacherUid, 'uid_teacher_ali');
  assert.equal('profileImage' in occurrences[0], false);
  assert.equal('avatarUrl' in occurrences[0], false);
});

test('Firestore rules & systemResetPolicy protect teacherProfiles while preserving /users restrictions', () => {
  const root = process.cwd();
  const rules = fs.readFileSync(path.join(root, 'firestore.rules'), 'utf8');
  const resetPolicy = fs.readFileSync(path.join(root, 'src/lib/systemResetPolicy.ts'), 'utf8');
  const blueprint = fs.readFileSync(path.join(root, 'firebase-blueprint.json'), 'utf8');

  assert.match(rules, /match \/teacherProfiles\/\{teacherUid\}/);
  assert.match(rules, /allow get, list:\s*if isSignedIn\(\);/);
  assert.match(rules, /request\.auth\.uid == teacherUid/);
  assert.match(rules, /validProfileImageValue\(request\.resource\.data\.get\('profileImage', null\), teacherUid\)/);
  // /users list must stay restricted away from plain students
  assert.match(
    rules,
    /allow list:\s*if isSignedIn\(\) && \(\s*isAdmin\(\) \|\|\s*isActiveTeacher\(\) \|\|\s*isActiveRep\(\) \|\|\s*resource\.data\.uid == request\.auth\.uid/
  );

  assert.match(resetPolicy, /'teacherProfiles'/);
  assert.match(blueprint, /TeacherProfile/);
  assert.match(blueprint, /\/teacherProfiles\/\{teacherUid\}/);
});

test('Test B, E, F, G, J: Express API delivers authorized teacher photos, updates on replace/remove, and blocks out-of-scope students (403)', async () => {
  const mutableUsers: Record<string, Partial<AdminUser>> = {
    uid_student_1b: { ...student1B },
    uid_student_3a: { ...student3A },
    uid_teacher_ali: { ...teacherAli },
    uid_teacher_sara: { ...teacherSara },
    uid_teacher_revoked: { ...teacherRevoked },
  };

  let activeCallerUid: string | null = null;
  const app = await createServerApp({
    skipVite: true,
    verifyCallerOverride: async (req) => {
      if (!activeCallerUid) return null;
      const authHeader = req.headers.authorization;
      if (!authHeader?.startsWith('Bearer ')) return null;
      const u = mutableUsers[activeCallerUid];
      return {
        uid: activeCallerUid,
        email: u?.email || `${activeCallerUid}@awkum.edu.pk`,
        idToken: 'test-token',
      };
    },
    fetchUserOverride: async (uid) => mutableUsers[uid] || null,
    fetchSubjectsOverride: async () => [
      { id: 'PHYS-101', assignedClass: 'BSCS Semester 1 Section B', status: 'Assigned' },
    ],
    fetchStudentSubjectsOverride: async (viewer) => {
      if (viewer.uid === 'uid_student_1b') {
        return [
          {
            id: 'PHYS-101',
            name: 'Physics',
            assignedClass: 'BSCS Semester 1 Section B',
            teacherUid: 'uid_teacher_ali',
            teacherEmail: 'ali@awkum.edu.pk',
            status: 'Assigned',
          },
          {
            id: 'MATH-101',
            name: 'Mathematics',
            assignedClass: 'BSCS Semester 1 Section B',
            teacherUid: 'uid_teacher_ali',
            teacherEmail: 'ali@awkum.edu.pk',
            status: 'Assigned',
          },
        ];
      }
      if (viewer.uid === 'uid_student_3a') {
        return [
          {
            id: 'SE-301',
            name: 'Software Design',
            assignedClass: 'BSSE 3A',
            teacherUid: 'uid_teacher_sara',
            teacherEmail: 'sara@awkum.edu.pk',
            status: 'Assigned',
          },
        ];
      }
      return [];
    },
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const prevKey = process.env.CLOUDINARY_API_KEY;
  const prevSecret = process.env.CLOUDINARY_API_SECRET;
  const prevCloud = process.env.CLOUDINARY_CLOUD_NAME;
  const origFetch = globalThis.fetch;

  process.env.CLOUDINARY_API_KEY = 'demo_api_key';
  process.env.CLOUDINARY_API_SECRET = 'demo_api_secret_do_not_expose';
  process.env.CLOUDINARY_CLOUD_NAME = 'ehc1fewm';

  let lastUpstreamUrl = '';
  globalThis.fetch = (async (input: any, init?: any) => {
    const urlStr = typeof input === 'string' ? input : input?.url || '';
    if (urlStr.startsWith('https://res.cloudinary.com/')) {
      lastUpstreamUrl = urlStr;
      return new Response(new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x24, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]), {
        status: 200,
        headers: { 'content-type': 'image/webp' },
      });
    }
    return origFetch(input, init);
  }) as typeof fetch;

  try {
    // 1. Test B: Student 1B retrieves Teacher Ali's photo -> 200 WebP bytes
    activeCallerUid = 'uid_student_1b';
    const okRes = await fetch(
      `${baseUrl}/api/profile-image/view/uid_teacher_ali?portal=student_portal&v=2001`,
      { headers: { Authorization: 'Bearer test-token' } }
    );
    assert.equal(okRes.status, 200);
    assert.equal(okRes.headers.get('content-type'), 'image/webp');
    assert.match(lastUpstreamUrl, /avatar_2001/);

    // 2. Test G: Student 1B CANNOT retrieve Teacher Sara's photo (out of scope) -> 403
    const forbiddenRes = await fetch(
      `${baseUrl}/api/profile-image/view/uid_teacher_sara?portal=student_portal&v=3001`,
      { headers: { Authorization: 'Bearer test-token' } }
    );
    assert.equal(forbiddenRes.status, 403);

    // 3. Test H: Revoked teacher's photo is denied (403)
    const revokedRes = await fetch(
      `${baseUrl}/api/profile-image/view/uid_teacher_revoked?portal=student_portal&v=4001`,
      { headers: { Authorization: 'Bearer test-token' } }
    );
    assert.equal(revokedRes.status, 403);

    // 4. Test J: Student 3A still blocked from Student 1B's photo (403)
    activeCallerUid = 'uid_student_3a';
    const studentToStudentRes = await fetch(
      `${baseUrl}/api/profile-image/view/uid_student_1b?portal=student_portal&v=1001`,
      { headers: { Authorization: 'Bearer test-token' } }
    );
    assert.equal(studentToStudentRes.status, 403);

    // 5. Test E: Teacher Ali replaces photo -> new version 2002 served cleanly
    mutableUsers.uid_teacher_ali.profileImage = {
      ...teacherAliMeta,
      publicId: 'awkum_classhub/profile_images/uid_teacher_ali/avatar_2002',
      version: 2002,
      cloudinaryVersion: 1732000099,
    };
    activeCallerUid = 'uid_student_1b';
    const replacedRes = await fetch(
      `${baseUrl}/api/profile-image/view/uid_teacher_ali?portal=student_portal&v=2002`,
      { headers: { Authorization: 'Bearer test-token' } }
    );
    assert.equal(replacedRes.status, 200);
    assert.match(lastUpstreamUrl, /avatar_2002/);

    // 6. Test F: Teacher Ali removes photo -> 404 (UserAvatar displays initials fallback)
    mutableUsers.uid_teacher_ali.profileImage = null;
    const removedRes = await fetch(
      `${baseUrl}/api/profile-image/view/uid_teacher_ali?portal=student_portal&v=2002`,
      { headers: { Authorization: 'Bearer test-token' } }
    );
    assert.equal(removedRes.status, 404);
  } finally {
    globalThis.fetch = origFetch;
    if (prevKey === undefined) delete process.env.CLOUDINARY_API_KEY;
    else process.env.CLOUDINARY_API_KEY = prevKey;
    if (prevSecret === undefined) delete process.env.CLOUDINARY_API_SECRET;
    else process.env.CLOUDINARY_API_SECRET = prevSecret;
    if (prevCloud === undefined) delete process.env.CLOUDINARY_CLOUD_NAME;
    else process.env.CLOUDINARY_CLOUD_NAME = prevCloud;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Test I & UI Integration: Shared TeacherIdentityContext & Teacher/Student components use UserAvatar without per-avatar Firestore listeners', () => {
  const root = process.cwd();
  const contextSrc = fs.readFileSync(path.join(root, 'src/contexts/TeacherIdentityContext.tsx'), 'utf8');
  const avatarSrc = fs.readFileSync(path.join(root, 'src/components/common/UserAvatar.tsx'), 'utf8');
  const teacherProfileSrc = fs.readFileSync(path.join(root, 'src/components/teacher/TeacherProfileView.tsx'), 'utf8');
  const homeSrc = fs.readFileSync(path.join(root, 'src/components/screens/HomeScreen.tsx'), 'utf8');
  const scheduleSrc = fs.readFileSync(path.join(root, 'src/components/screens/ScheduleScreen.tsx'), 'utf8');
  const classesSrc = fs.readFileSync(path.join(root, 'src/components/screens/ClassesScreen.tsx'), 'utf8');
  const subjectDetailSrc = fs.readFileSync(path.join(root, 'src/components/screens/SubjectDetailView.tsx'), 'utf8');

  // Shared context batches Firestore listener in chunks of 30; UserAvatar itself never opens Firestore listeners
  assert.match(contextSrc, /where\('uid', 'in', chunk\)/);
  assert.doesNotMatch(avatarSrc, /onSnapshot|getDoc|firebase\/firestore/);

  // Teacher portal uses shared ProfileImageModal + UserAvatar
  assert.match(teacherProfileSrc, /ProfileImageModal/);
  assert.match(teacherProfileSrc, /portalContext="teacher_portal"/);
  assert.match(teacherProfileSrc, /Change Photo/);
  assert.match(teacherProfileSrc, /Remove Photo/);

  // Student portal screens render shared UserAvatar with teacher identity resolution
  for (const screenSrc of [homeSrc, scheduleSrc, classesSrc, subjectDetailSrc]) {
    assert.match(screenSrc, /UserAvatar/);
    assert.match(screenSrc, /useOptionalTeacherIdentity/);
    assert.match(screenSrc, /portalContext="student_portal"/);
  }
});

test('Regression: profileImageService decouples teacherProfiles sync from users/{authUid} transaction', () => {
  const root = process.cwd();
  const serviceSrc = fs.readFileSync(path.join(root, 'src/lib/profileImageService.ts'), 'utf8');
  const rulesSrc = fs.readFileSync(path.join(root, 'firestore.rules'), 'utf8');
  const contextSrc = fs.readFileSync(path.join(root, 'src/contexts/TeacherIdentityContext.tsx'), 'utf8');

  // Helper syncTeacherProfileDirectory exists outside uploadProfileImage / removeProfileImage primary transactions
  assert.match(serviceSrc, /async function syncTeacherProfileDirectory\(/);

  // Primary uploadProfileImage transaction must read/write userDocRef only (never teacherProfileRef inside the users transaction)
  const uploadStart = serviceSrc.indexOf('export async function uploadProfileImage(');
  const uploadEnd = serviceSrc.indexOf('export const uploadStudentProfileImage');
  assert.ok(uploadStart !== -1 && uploadEnd > uploadStart);
  const uploadBody = serviceSrc.slice(uploadStart, uploadEnd);
  const uploadTxMatch = uploadBody.match(/runTransaction\(db,\s*async \(tx\) => \{[\s\S]*?\n\s*\}\)/);
  assert.ok(uploadTxMatch, 'Expected primary runTransaction block in uploadProfileImage');
  assert.equal(uploadTxMatch[0].includes('teacherProfileRef'), false);
  assert.equal(uploadTxMatch[0].includes('teacherProfiles'), false);

  // Primary removeProfileImage transaction must also read/write userDocRef only
  const removeStart = serviceSrc.indexOf('export async function removeProfileImage(');
  const removeEnd = serviceSrc.indexOf('export const removeStudentProfileImage');
  assert.ok(removeStart !== -1 && removeEnd > removeStart);
  const removeBody = serviceSrc.slice(removeStart, removeEnd);
  const removeTxMatch = removeBody.match(/runTransaction\(db,\s*async \(tx\) => \{[\s\S]*?\n\s*\}\)/);
  assert.ok(removeTxMatch, 'Expected primary runTransaction block in removeProfileImage');
  assert.equal(removeTxMatch[0].includes('teacherProfileRef'), false);
  assert.equal(removeTxMatch[0].includes('teacherProfiles'), false);

  // Firestore rules guard getAfter(users/{uid}) with existsAfter, and TeacherIdentityContext uses ::v cache keys
  assert.match(rulesSrc, /existsAfter\(\/databases\/\$\(database\)\/documents\/users\/\$\(request\.auth\.uid\)\)/);
  assert.match(contextSrc, /\$\{uid\}::v\$\{profileImage\.version \|\| 1\}::\$\{profileImage\.publicId\}/);
});

