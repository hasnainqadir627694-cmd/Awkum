import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { getRouteStateFromPath, getPathFromRouteState } from '../routeService';
import { DEFAULT_PWA_NOTIFICATION_PREFS, isCategoryEnabledForPwa } from '../pwaNotificationService';
import { saveInstantStudentPortalSnapshot, type InstantStudentPortalSnapshot } from '../instantHydrationCache';

const ROOT = process.cwd();

function readSrc(relPath: string): string {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

test('Announcement feature files remain completely deleted', () => {
  const deletedFiles = [
    'src/components/admin/AnnouncementsView.tsx',
    'src/components/common/AnnouncementReadGateModal.tsx',
    'src/components/cr/CRAnnouncementsView.tsx',
    'src/components/screens/AllAnnouncementsScreen.tsx',
    'src/components/teacher/TeacherNoticesView.tsx',
    'src/lib/announcementService.ts',
    'src/lib/announcementPolicy.ts',
    'src/lib/__tests__/phase2TargetedAnnouncements.test.ts',
    'src/components/common/CoordinationHubView.tsx',
    'src/lib/coordinationService.ts',
  ];

  for (const rel of deletedFiles) {
    assert.equal(fs.existsSync(path.join(ROOT, rel)), false, `${rel} must be deleted`);
  }
});

test('All 5 portals (Student, CR, GR, Teacher, Master Admin) have zero announcement UI, routes, listeners, or read-gate modals', () => {
  const portalFiles = [
    'src/App.tsx',
    'src/components/screens/HomeScreen.tsx',
    'src/components/screens/ClassesScreen.tsx',
    'src/components/screens/SubjectDetailView.tsx',
    'src/components/common/SideDrawer.tsx',
    'src/components/common/StudentDesktopSidebar.tsx',
    'src/components/cr/CRLayout.tsx',
    'src/components/cr/CRSideDrawer.tsx',
    'src/components/cr/CRDashboardView.tsx',
    'src/components/cr/CRAccessGrantedModal.tsx',
    'src/components/teacher/TeacherLayout.tsx',
    'src/components/teacher/TeacherDashboardView.tsx',
    'src/components/admin/AdminLayout.tsx',
  ];

  const forbiddenTokens = [
    'AnnouncementReadGateModal',
    'AllAnnouncementsScreen',
    'CRAnnouncementsView',
    'TeacherNoticesView',
    'AnnouncementsView',
    'subscribeAnnouncementAcknowledgements',
    'subscribeToSharedAnnouncementsRaw',
    'subscribeToCRNotices',
    'subscribeToTeacherNotices',
    'subscribeToCoordinationAnnouncements',
    'publishCoordinationAnnouncement',
    'acknowledgeAnnouncement',
    'getPendingPopupAnnouncements',
    'announcementToNoticeItem',
    'isOpenCreateAnnouncementModal',
    'showAllAnnouncements',
    'onOpenAllAnnouncements',
    'onOpenCreateNotice',
    'unreadAnnouncementsCount',
    'CoordinationHubView',
    'Coordination Hub',
    'subscribeToStudentQuestions',
    'subscribeToTeacherSubjectQuestions',
    'subscribeToUserNotifications',
    'subscribeToQuestionReplies',
  ];

  for (const rel of portalFiles) {
    const src = readSrc(rel);
    for (const token of forbiddenTokens) {
      assert.equal(
        src.includes(token),
        false,
        `${rel} must not contain removed announcement token "${token}"`
      );
    }
  }
});

test('Routing, Service Worker, Cache, and Push Notification surfaces exclude announcements while preserving core PWA & Schedule features', () => {
  // 1. /announcements route is removed from VALID_STUDENT_ROUTES (returns null), while /notifications maps cleanly to home
  assert.equal(getRouteStateFromPath('/announcements'), null);
  assert.deepEqual(getRouteStateFromPath('/notifications'), { activeTab: 'home', showProfile: false });
  assert.equal(getPathFromRouteState('home', false), '/home');

  // 2. Service Worker preserves offline schedule caching & push click normalization, zero announcement stores
  const swSrc = readSrc('public/sw.js');
  assert.equal(swSrc.includes('latestAnnouncements'), false);
  assert.equal(swSrc.includes('/__sw_cache__/announcements'), false);
  assert.ok(swSrc.includes('/__sw_cache__/weekly-schedule'));
  assert.equal(swSrc.includes('/announcements'), false);
  assert.ok(swSrc.includes('normalizeNotificationTargetUrl'));

  // 3. Manifest excludes Announcements completely
  const manifestJson = JSON.parse(readSrc('public/manifest.json'));
  const shortcutUrls = (manifestJson.shortcuts || []).map((s: any) => s.url);
  assert.equal(shortcutUrls.includes('/announcements'), false);
  assert.equal(JSON.stringify(manifestJson).toLowerCase().includes('announcement'), false);
  assert.equal(manifestJson.name, 'AWKUM ClassHub');

  // 4. InstantStudentPortalSnapshot omits notices field cleanly
  const store = new Map<string, string>();
  const memStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      store.set(k, v);
    },
    removeItem: (k: string) => {
      store.delete(k);
    },
  };
  const snap: InstantStudentPortalSnapshot | null = saveInstantStudentPortalSnapshot(
    {
      uid: 'u1',
      student: {
        id: '1',
        uid: 'u1',
        name: 'Test Student',
        fatherName: 'Father',
        email: 'u1@awkum.edu.pk',
        department: 'SE',
        program: 'BS SE',
        university: 'AWKUM',
        session: '2026-2030',
        semester: '1st',
        section: 'A',
        cgpa: 0,
        phone: '',
        emergencyContact: '',
        address: 'Mardan',
        avatarUrl: '',
      },
      activeEnrollment: null,
      curriculumSubjects: [],
      publishedSchedule: null,
      publishedScheduleItems: [],
      scheduleOverrides: [],
      assignments: [],
      documents: [],
      attendanceRecords: [],
      subjectAttendanceSummary: null,
      studentSubmissions: [],
    },
    memStorage,
    1700000000000
  );
  assert.ok(snap);
  assert.equal('notices' in snap, false);

  // 5. Push notification categories exclude 'announcements' while keeping all system categories
  assert.equal('announcements' in DEFAULT_PWA_NOTIFICATION_PREFS, false);
  assert.equal(isCategoryEnabledForPwa({ ...DEFAULT_PWA_NOTIFICATION_PREFS, enabled: true }, 'scheduleReminders'), true);
  assert.equal(isCategoryEnabledForPwa({ ...DEFAULT_PWA_NOTIFICATION_PREFS, enabled: true }, 'cancellations'), true);
  assert.equal(isCategoryEnabledForPwa({ ...DEFAULT_PWA_NOTIFICATION_PREFS, enabled: true }, 'assignments'), true);
  assert.equal(isCategoryEnabledForPwa({ ...DEFAULT_PWA_NOTIFICATION_PREFS, enabled: true }, 'marks'), true);
  assert.equal(isCategoryEnabledForPwa({ ...DEFAULT_PWA_NOTIFICATION_PREFS, enabled: true }, 'attendance'), true);

  // 6. CoordinationHubView & its listeners are completely removed while PwaNotificationSetupCard stays intact
  assert.equal(fs.existsSync(path.join(ROOT, 'src/components/common/CoordinationHubView.tsx')), false);
  assert.equal(fs.existsSync(path.join(ROOT, 'src/lib/coordinationService.ts')), false);

  const pushCardSrc = readSrc('src/components/common/PwaNotificationSetupCard.tsx');
  assert.ok(pushCardSrc.includes('scheduleReminders'));
  assert.ok(pushCardSrc.includes('cancellations'));
  assert.ok(pushCardSrc.includes('assignments'));
  assert.ok(pushCardSrc.includes('marks'));
  assert.ok(pushCardSrc.includes('attendance'));
  assert.equal(pushCardSrc.includes('announcements'), false);

  // 7. Firestore rules & indexes files remain untouched in structure check (notificationLogs & subjects still exist)
  const rulesSrc = readSrc('firestore.rules');
  assert.ok(rulesSrc.includes('match /notificationLogs/{logId}'));
});
