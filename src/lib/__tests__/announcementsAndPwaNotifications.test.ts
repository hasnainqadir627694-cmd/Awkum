import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  ANNOUNCEMENT_READ_GATE_SECONDS,
  canRolePublishAnnouncement,
  compareAnnouncementsForDisplay,
  formatAnnouncementAttribution,
  getPendingPopupAnnouncements,
  getRemainingReadGateSeconds,
  isAnnouncementTargetedToViewer,
  isCRAnnouncement,
  resolveTeacherAudienceRoles,
} from '../announcementPolicy';
import {
  DEFAULT_PWA_NOTIFICATION_PREFS,
  isCategoryEnabledForPwa,
} from '../pwaNotificationService';
import type { AnnouncementItem, SubjectConfig } from '../../data/adminData';

const SAMPLE_SUBJECTS: SubjectConfig[] = [
  {
    id: 'sub-se-1',
    name: 'Software Engineering',
    code: 'SE-301',
    creditHours: 3,
    assignedTeacher: 'Dr. Kamran Shah',
    teacherEmail: 'kamran@awkum.edu.pk',
    status: 'Assigned',
    assignedClass: 'BSSE Section A',
    classId: 'cls-bsse',
    className: 'BSSE',
    sectionId: 'sec-bsse-a',
    sectionName: 'Section A',
    description: 'Software Engineering',
    isActive: true,
  },
];

test('Only Admin, Teacher, and CR can publish live announcements; regular Students cannot', () => {
  assert.equal(canRolePublishAnnouncement('master_admin'), true);
  assert.equal(canRolePublishAnnouncement('admin'), true);
  assert.equal(canRolePublishAnnouncement('teacher'), true);
  assert.equal(canRolePublishAnnouncement('cr'), true);
  assert.equal(canRolePublishAnnouncement('student'), false);
  assert.equal(canRolePublishAnnouncement('student', ['student']), false);
  assert.equal(canRolePublishAnnouncement('student', ['student', 'cr']), true);
});

test('CR announcements are pinned strictly at the TOP ahead of newer Teacher and Admin notices', () => {
  const adminNotice: AnnouncementItem = {
    id: 'adm-1',
    title: 'Exam Schedule',
    message: 'Midterms start Monday.',
    targetAudience: 'all',
    postedBy: 'Master Admin',
    authorName: 'Master Admin',
    authorRole: 'admin',
    audienceRoles: ['student', 'cr', 'teacher'],
    pinPriority: 'normal',
    date: 'Nov 25, 2026',
    createdAtMs: 3000,
    status: 'published',
  };

  const teacherNotice: AnnouncementItem = {
    id: 'tch-1',
    title: 'Lab Submission Reminder',
    message: 'Bring printed diagrams.',
    targetAudience: 'students',
    postedBy: 'Dr. Kamran Shah',
    authorName: 'Dr. Kamran Shah',
    authorRole: 'teacher',
    audienceRoles: ['student', 'cr'],
    pinPriority: 'normal',
    date: 'Nov 25, 2026',
    createdAtMs: 2500,
    status: 'published',
  };

  const crNotice: AnnouncementItem = {
    id: 'cr-1',
    title: 'Room Changed to LT-04',
    message: 'Today lecture moved to LT-04.',
    targetAudience: 'students',
    postedBy: 'Hamza Khan (CR)',
    authorName: 'Hamza Khan',
    authorRole: 'cr',
    audienceRoles: ['student'],
    pinPriority: 'cr_top',
    date: 'Nov 24, 2026',
    createdAtMs: 1000,
    status: 'published',
  };

  const sorted = [adminNotice, teacherNotice, crNotice].sort(compareAnnouncementsForDisplay);
  assert.equal(sorted[0].id, 'cr-1');
  assert.equal(isCRAnnouncement(sorted[0]), true);
  assert.equal(sorted[1].id, 'adm-1');
  assert.equal(sorted[2].id, 'tch-1');
});

test('Offline users receive unread popup announcements sequentially, newest first, excluding self-authored notices', () => {
  const announcements: AnnouncementItem[] = [
    {
      id: 'a-old',
      title: 'Old CR Notice',
      message: 'First message',
      targetAudience: 'students',
      postedBy: 'Hamza',
      authorUid: 'cr-uid',
      authorRole: 'cr',
      pinPriority: 'cr_top',
      date: 'Nov 23, 2026',
      createdAtMs: 1000,
      status: 'published',
    },
    {
      id: 'a-newest',
      title: 'Newest Admin Notice',
      message: 'Most recent update',
      targetAudience: 'all',
      postedBy: 'Master Admin',
      authorUid: 'admin-uid',
      authorRole: 'admin',
      date: 'Nov 25, 2026',
      createdAtMs: 5000,
      status: 'published',
    },
    {
      id: 'a-mid',
      title: 'Teacher Update',
      message: 'Middle update',
      targetAudience: 'students',
      postedBy: 'Dr. Kamran',
      authorUid: 'teacher-uid',
      authorRole: 'teacher',
      date: 'Nov 24, 2026',
      createdAtMs: 3000,
      status: 'published',
    },
    {
      id: 'a-self',
      title: 'My Own Notice',
      message: 'Should not popup for author',
      targetAudience: 'all',
      postedBy: 'Student Viewer',
      authorUid: 'viewer-uid',
      authorRole: 'cr',
      date: 'Nov 25, 2026',
      createdAtMs: 6000,
      status: 'published',
    },
    {
      id: 'a-ack',
      title: 'Already Read',
      message: 'Already acknowledged',
      targetAudience: 'all',
      postedBy: 'Admin',
      authorUid: 'admin-uid',
      authorRole: 'admin',
      date: 'Nov 25, 2026',
      createdAtMs: 7000,
      status: 'published',
    },
  ];

  const queue = getPendingPopupAnnouncements(
    announcements,
    new Set(['a-ack']),
    'viewer-uid',
    'viewer@awkum.edu.pk'
  );

  assert.deepEqual(
    queue.map((a) => a.id),
    ['a-newest', 'a-mid', 'a-old']
  );
});

test('Mandatory 7-second read-gate countdown locks dismissal until 0 seconds remain', () => {
  assert.equal(ANNOUNCEMENT_READ_GATE_SECONDS, 7);
  const start = 1_700_000_000_000;
  assert.equal(getRemainingReadGateSeconds(start, start), 7);
  assert.equal(getRemainingReadGateSeconds(start, start + 2500), 5);
  assert.equal(getRemainingReadGateSeconds(start, start + 6100), 1);
  assert.equal(getRemainingReadGateSeconds(start, start + 7000), 0);
  assert.equal(getRemainingReadGateSeconds(start, start + 9500), 0);
});

test('Teacher audience mode supports enrolled students and preserves legacy CR-only isolation', () => {
  assert.deepEqual(resolveTeacherAudienceRoles('enrolled_students'), ['student']);
  assert.deepEqual(resolveTeacherAudienceRoles('students_and_cr'), ['student']);
  assert.deepEqual(resolveTeacherAudienceRoles('cr_only'), ['cr']);
  assert.deepEqual(resolveTeacherAudienceRoles('gr_only'), ['gr']);
  assert.deepEqual(resolveTeacherAudienceRoles('cr_and_gr_only'), ['cr', 'gr']);

  const crOnlyAnnouncement: AnnouncementItem = {
    id: 'tch-cr-only',
    title: 'CR Coordination Checklist',
    message: 'Collect assignment sheets before 11 AM.',
    targetAudience: 'crs',
    postedBy: 'Dr. Kamran Shah',
    authorName: 'Dr. Kamran Shah',
    authorRole: 'teacher',
    audienceRoles: ['cr'],
    teacherAudienceMode: 'cr_only',
    scope: 'subject',
    subjectId: 'sub-se-1',
    subjectName: 'Software Engineering',
    classId: 'cls-bsse',
    sectionId: 'sec-bsse-a',
    targetClass: 'BSSE Section A',
    date: 'Nov 25, 2026',
    createdAtMs: 4000,
    status: 'published',
  };

  const regularStudentViewer = {
    portalContext: 'student' as const,
    uid: 'stu-1',
    role: 'student' as const,
    roles: ['student'],
    isCR: false,
    classId: 'cls-bsse',
    sectionId: 'sec-bsse-a',
    assignedClass: 'BSSE Section A',
  };

  const crStudentViewer = {
    portalContext: 'student' as const,
    uid: 'cr-1',
    role: 'cr' as const,
    roles: ['student', 'cr'],
    isCR: true,
    classId: 'cls-bsse',
    sectionId: 'sec-bsse-a',
    assignedClass: 'BSSE Section A',
  };

  const crWorkspaceViewer = {
    portalContext: 'cr' as const,
    uid: 'cr-1',
    role: 'cr' as const,
    roles: ['student', 'cr'],
    isCR: true,
    classId: 'cls-bsse',
    sectionId: 'sec-bsse-a',
    assignedClass: 'BSSE Section A',
  };

  assert.equal(isAnnouncementTargetedToViewer(crOnlyAnnouncement, regularStudentViewer, SAMPLE_SUBJECTS), false);
  assert.equal(isAnnouncementTargetedToViewer(crOnlyAnnouncement, crStudentViewer, SAMPLE_SUBJECTS), true);
  assert.equal(isAnnouncementTargetedToViewer(crOnlyAnnouncement, crWorkspaceViewer, SAMPLE_SUBJECTS), true);
});

test('Master Admin multi-role and optional class/section filters target recipients accurately', () => {
  const teachersOnly: AnnouncementItem = {
    id: 'adm-teachers',
    title: 'Faculty Grading Deadline',
    message: 'Submit final grades by Friday.',
    targetAudience: 'teachers',
    postedBy: 'Master Admin',
    authorRole: 'admin',
    audienceRoles: ['teacher'],
    scope: 'institution',
    date: 'Nov 25, 2026',
    createdAtMs: 5000,
    status: 'published',
  };

  const bsseSectionAStudents: AnnouncementItem = {
    id: 'adm-bsse-a',
    title: 'BSSE Section A Seminar',
    message: 'Attend auditorium briefing.',
    targetAudience: 'students',
    postedBy: 'Master Admin',
    authorRole: 'admin',
    audienceRoles: ['student', 'cr'],
    scope: 'class',
    classId: 'cls-bsse',
    className: 'BSSE',
    sectionId: 'sec-bsse-a',
    sectionName: 'Section A',
    targetClass: 'BSSE Section A',
    date: 'Nov 25, 2026',
    createdAtMs: 5100,
    status: 'published',
  };

  const teacherViewer = {
    portalContext: 'teacher' as const,
    uid: 'tch-1',
    role: 'teacher' as const,
    roles: ['teacher'],
  };
  const studentA = {
    portalContext: 'student' as const,
    uid: 'stu-a',
    role: 'student' as const,
    roles: ['student'],
    isCR: false,
    classId: 'cls-bsse',
    sectionId: 'sec-bsse-a',
    assignedClass: 'BSSE Section A',
  };
  const studentB = {
    portalContext: 'student' as const,
    uid: 'stu-b',
    role: 'student' as const,
    roles: ['student'],
    isCR: false,
    classId: 'cls-bsse',
    sectionId: 'sec-bsse-b',
    assignedClass: 'BSSE Section B',
  };

  assert.equal(isAnnouncementTargetedToViewer(teachersOnly, teacherViewer, []), true);
  assert.equal(isAnnouncementTargetedToViewer(teachersOnly, studentA, SAMPLE_SUBJECTS), false);
  assert.equal(isAnnouncementTargetedToViewer(bsseSectionAStudents, studentA, SAMPLE_SUBJECTS), true);
  assert.equal(isAnnouncementTargetedToViewer(bsseSectionAStudents, studentB, []), false);
  assert.equal(isAnnouncementTargetedToViewer(bsseSectionAStudents, teacherViewer, []), false);
});

test('Announcement attribution clearly labels who announced each notice', () => {
  const label = formatAnnouncementAttribution({
    authorName: 'Dr. Kamran Shah',
    authorRole: 'teacher',
    subjectName: 'Software Engineering',
    targetClass: 'BSSE Section A',
  });
  assert.equal(
    label,
    'Announced by Dr. Kamran Shah · Subject Teacher · Software Engineering · BSSE Section A'
  );
});

test('PWA notification category filtering honors master toggle and per-event toggles', () => {
  assert.equal(isCategoryEnabledForPwa(DEFAULT_PWA_NOTIFICATION_PREFS, 'announcements'), false);

  const enabled = {
    ...DEFAULT_PWA_NOTIFICATION_PREFS,
    enabled: true,
    assignments: false,
  };
  assert.equal(isCategoryEnabledForPwa(enabled, 'announcements'), true);
  assert.equal(isCategoryEnabledForPwa(enabled, 'cancellations'), true);
  assert.equal(isCategoryEnabledForPwa(enabled, 'marks'), true);
  assert.equal(isCategoryEnabledForPwa(enabled, 'assignments'), false);
});

test('PWA install & notification controls are mounted ONLY in Profile Settings and OS push-only rules hold across portals', () => {
  const root = process.cwd();
  const approvedFiles = [
    'src/components/screens/ProfileScreen.tsx',
    'src/components/teacher/TeacherProfileView.tsx',
    'src/components/cr/CRProfileView.tsx',
  ];
  const forbiddenFiles = [
    'src/components/common/SideDrawer.tsx',
    'src/components/cr/CRSideDrawer.tsx',
    'src/components/screens/LoginScreen.tsx',
    'src/components/common/Header.tsx',
  ];

  for (const rel of approvedFiles) {
    const src = fs.readFileSync(path.join(root, rel), 'utf8');
    assert.ok(
      src.includes('PwaNotificationSetupCard'),
      `Expected ${rel} to mount PwaNotificationSetupCard`
    );
  }

  for (const rel of forbiddenFiles) {
    const src = fs.readFileSync(path.join(root, rel), 'utf8');
    assert.equal(
      src.includes('PwaNotificationSetupCard'),
      false,
      `${rel} must NOT mount PwaNotificationSetupCard`
    );
    assert.equal(
      src.includes('PWAInstallModal'),
      false,
      `${rel} must NOT mount standalone PWAInstallModal`
    );
  }

  // Dead in-app notification UI files must remain deleted
  assert.equal(
    fs.existsSync(path.join(root, 'src/components/screens/NotificationsScreen.tsx')),
    false,
    'NotificationsScreen.tsx must remain deleted'
  );
  assert.equal(
    fs.existsSync(path.join(root, 'src/components/teacher/TeacherNotificationBellPopover.tsx')),
    false,
    'TeacherNotificationBellPopover.tsx must remain deleted'
  );

  // Student, Teacher, CR, and Admin chrome must not render notification bells, inbox links, or floating alert toasts
  const noBellChecks: Array<{ file: string; forbiddenTokens: string[] }> = [
    {
      file: 'src/components/common/Header.tsx',
      forbiddenTokens: ['unreadCount', 'onOpenNotifications', 'Notifications & Alerts'],
    },
    {
      file: 'src/components/common/SideDrawer.tsx',
      forbiddenTokens: ['unreadCount', 'onOpenNotifications', 'Notifications & Alerts'],
    },
    {
      file: 'src/components/common/StudentDesktopSidebar.tsx',
      forbiddenTokens: ['unreadCount', 'showNotifications', 'onOpenNotifications', 'Notifications & Alerts'],
    },
    {
      file: 'src/components/teacher/TeacherLayout.tsx',
      forbiddenTokens: ['TeacherNotificationBellPopover', 'activeArrivalAlert', 'playTeacherArrivalAlarmAndVibration', 'dispatchClientAppNotification'],
    },
    {
      file: 'src/components/admin/AdminLayout.tsx',
      forbiddenTokens: ['Bell'],
    },
    {
      file: 'src/App.tsx',
      forbiddenTokens: ['NotificationsScreen', 'showNotifications', 'liveAlertToast', 'dispatchClientAppNotification'],
    },
    {
      file: 'src/components/cr/CRLayout.tsx',
      forbiddenTokens: ['dispatchClientAppNotification'],
    },
  ];

  for (const check of noBellChecks) {
    const src = fs.readFileSync(path.join(root, check.file), 'utf8');
    for (const token of check.forbiddenTokens) {
      assert.equal(
        src.includes(token),
        false,
        `${check.file} must NOT include removed in-app notification token "${token}"`
      );
    }
  }

  // One-tap permission banner & silent push subscription self-healing must be wired across Student, Teacher, and CR portals
  for (const rel of [
    'src/App.tsx',
    'src/components/teacher/TeacherLayout.tsx',
    'src/components/cr/CRLayout.tsx',
  ]) {
    const src = fs.readFileSync(path.join(root, rel), 'utf8');
    assert.ok(src.includes('PushPermissionBanner'), `Expected ${rel} to mount PushPermissionBanner`);
    assert.ok(src.includes('syncExistingPushSubscription'), `Expected ${rel} to call syncExistingPushSubscription`);
  }

  // Service worker must normalize stale /notifications click URLs to /home and renotify
  const swSrc = fs.readFileSync(path.join(root, 'public/sw.js'), 'utf8');
  assert.ok(swSrc.includes("normalizeNotificationTargetUrl"), 'Service worker should normalize notification click URLs');
  assert.ok(swSrc.includes("renotify: true"), 'Service worker should set renotify: true for OS push alerts');
});

test('VAPID_SUBJECT normalizes bare emails to mailto: URLs and configures web-push without throwing', async () => {
  const {
    normalizeVapidSubject,
    getVapidKeyBundle,
    resetVapidKeyBundleCache,
  } = await import('../../server/pushNotificationHandler');

  assert.equal(
    normalizeVapidSubject('hasnainbuilds724656@gmail.com'),
    'mailto:hasnainbuilds724656@gmail.com'
  );
  assert.equal(
    normalizeVapidSubject('  "hasnainbuilds724656@gmail.com"  '),
    'mailto:hasnainbuilds724656@gmail.com'
  );
  assert.equal(
    normalizeVapidSubject('MAILTO:admin@awkum.edu.pk'),
    'mailto:admin@awkum.edu.pk'
  );
  assert.equal(
    normalizeVapidSubject('https://classhub.awkum.edu.pk'),
    'https://classhub.awkum.edu.pk'
  );
  assert.equal(
    normalizeVapidSubject(''),
    'mailto:classhub-notifications@awkum.edu.pk'
  );
  assert.equal(
    normalizeVapidSubject('not a valid subject'),
    'mailto:classhub-notifications@awkum.edu.pk'
  );

  const prevSubject = process.env.VAPID_SUBJECT;
  const prevPub = process.env.VAPID_PUBLIC_KEY;
  const prevPriv = process.env.VAPID_PRIVATE_KEY;
  try {
    process.env.VAPID_SUBJECT = 'hasnainbuilds724656@gmail.com';
    delete process.env.VAPID_PUBLIC_KEY;
    delete process.env.VAPID_PRIVATE_KEY;
    resetVapidKeyBundleCache();

    const bundle = getVapidKeyBundle();
    assert.equal(bundle.subject, 'mailto:hasnainbuilds724656@gmail.com');
    assert.ok(bundle.publicKey.length > 20);
    assert.ok(bundle.privateKey.length > 20);
  } finally {
    if (prevSubject === undefined) delete process.env.VAPID_SUBJECT;
    else process.env.VAPID_SUBJECT = prevSubject;
    if (prevPub === undefined) delete process.env.VAPID_PUBLIC_KEY;
    else process.env.VAPID_PUBLIC_KEY = prevPub;
    if (prevPriv === undefined) delete process.env.VAPID_PRIVATE_KEY;
    else process.env.VAPID_PRIVATE_KEY = prevPriv;
    resetVapidKeyBundleCache();
  }
});
