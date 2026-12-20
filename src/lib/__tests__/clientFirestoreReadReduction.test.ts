import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  getClientFirestoreMetricsSnapshot,
  isSnapshotFromCache,
  normalizeClientMetricsRole,
  recordListenerStart,
  recordOneShotRead,
  recordSharedSubscriptionHit,
  resetClientFirestoreMetrics,
  setClientMetricsRole,
} from '../clientFirestoreMetrics';
import {
  createSharedSubscription,
  getActiveSharedSubscriptionCount,
  getActiveSharedSubscriptionKeys,
  getCachedOrFetch,
  getSharedCacheUserScope,
  invalidateSharedChannels,
  resetAllSharedSubscriptions,
  setSharedCacheUserScope,
} from '../firestoreSharedCache';
import { evaluateAccountSwitchCacheHygiene } from '../firebase';
import { subscribeToUserAccount } from '../authService';

function createMemoryStorage(): Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> & {
  dump: () => Record<string, string>;
} {
  const map = new Map<string, string>();
  return {
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null;
    },
    setItem(key: string, value: string) {
      map.set(key, String(value));
    },
    removeItem(key: string) {
      map.delete(key);
    },
    dump() {
      return Object.fromEntries(map.entries());
    },
  };
}

test('clientFirestoreMetrics: marks totals estimated:true, distinguishes cache vs server reads, and tracks peak listeners', () => {
  resetClientFirestoreMetrics();
  setClientMetricsRole('student');

  const h1 = recordListenerStart({
    collection: 'subjects',
    label: 'section_subjects_60',
    source: 'subjectService.subscribeToCurriculumSubjects',
  });
  const h2 = recordListenerStart({
    collection: 'assignments',
    label: 'student_assignments_class_100',
    source: 'App.studentAssignments',
  });

  // Cache-served snapshot with 12 docs -> 0 estimated billed server reads
  h1.recordSnapshot(12, isSnapshotFromCache({ metadata: { fromCache: true } }));
  // Server-served snapshot with 6 docs -> 6 estimated billed server reads
  h1.recordSnapshot(6, isSnapshotFromCache({ metadata: { fromCache: false } }));
  // Empty server-served snapshot -> conservative 1 estimated read (Firestore minimum)
  h2.recordSnapshot(0, false);

  // One-shot read from cache vs server
  recordOneShotRead({
    collection: 'config',
    label: 'branding_doc',
    source: 'BrandService',
    operation: 'getDoc',
    docCount: 1,
    fromCache: true,
  });
  recordOneShotRead({
    collection: 'attendanceSessions',
    label: 'today_session',
    source: 'attendanceService',
    operation: 'getDoc',
    docCount: 1,
    fromCache: false,
  });

  h1.recordEnd();
  h2.recordEnd();
  // Calling recordEnd twice must be idempotent
  h2.recordEnd();

  const snap = getClientFirestoreMetricsSnapshot();
  assert.equal(snap.estimated, true);
  assert.ok(snap.disclaimer.includes('estimated: true'));
  assert.equal(snap.currentRole, 'student');
  assert.equal(snap.totalListenerStarts, 2);
  assert.equal(snap.totalListenerEnds, 2);
  assert.equal(snap.activeListenerCount, 0);
  assert.equal(snap.peakActiveListenerCount, 2);
  assert.equal(snap.totalCacheSnapshots, 2);
  assert.equal(snap.totalServerSnapshots, 3);
  // 6 (server subjects) + 1 (empty server announcements) + 1 (server getDoc) = 8
  assert.equal(snap.totalEstimatedBilledReads, 8);
});

test('clientFirestoreMetrics: strictly scrubs emails and unknown roles so PII never leaks', () => {
  resetClientFirestoreMetrics();
  assert.equal(normalizeClientMetricsRole('master_admin'), 'master_admin');
  assert.equal(normalizeClientMetricsRole('hasnain@awkum.edu.pk'), 'anonymous');

  setClientMetricsRole('teacher');
  const h = recordListenerStart({
    collection: 'users',
    label: 'user_profile_student123@awkum.edu.pk',
    source: 'authService.user_student123@awkum.edu.pk',
  });
  h.recordSnapshot(1, false);
  h.recordEnd();

  recordSharedSubscriptionHit({
    collection: 'subjects',
    label: 'for_faculty@awkum.edu.pk',
    source: 'subjectService',
  });

  const serialized = JSON.stringify(getClientFirestoreMetricsSnapshot());
  assert.equal(serialized.includes('student123@awkum.edu.pk'), false);
  assert.equal(serialized.includes('faculty@awkum.edu.pk'), false);
  assert.ok(serialized.includes('<redacted>'));
});

test('firestoreSharedCache: deduplicates 6 concurrent subscribers into 1 underlying listener and replays cached value', () => {
  resetAllSharedSubscriptions();
  resetClientFirestoreMetrics();
  setSharedCacheUserScope('uid-student-1');

  let underlyingStarts = 0;
  let underlyingStops = 0;
  const emitter: { emit: ((items: string[]) => void) | null } = { emit: null };

  const received: string[][] = [];
  const unsubs: Array<() => void> = [];

  for (let i = 0; i < 6; i++) {
    const unsub = createSharedSubscription<string[]>(
      'subjects:section:se-1a',
      (emit) => {
        underlyingStarts += 1;
        emitter.emit = emit;
        return () => {
          underlyingStops += 1;
        };
      },
      (items) => {
        received.push(items);
      },
      {
        gracePeriodMs: 0,
        userScoped: true,
        exemptFromAcademicHours: true,
        metrics: {
          collection: 'subjects',
          label: 'section_subjects_60',
          source: 'test.dedup',
        },
      }
    );
    unsubs.push(unsub);
    if (i === 0 && emitter.emit) {
      emitter.emit(['SE-101', 'SE-102']);
    }
  }

  assert.equal(underlyingStarts, 1, '6 subscribers must share exactly 1 underlying listener');
  assert.equal(getActiveSharedSubscriptionCount(), 1);
  assert.equal(received.length, 6, 'all 6 subscribers should receive initial or replayed value');
  assert.deepEqual(received[5], ['SE-101', 'SE-102']);

  const metrics = getClientFirestoreMetricsSnapshot();
  assert.equal(metrics.deduplicatedListenerHits, 5, '5 subsequent subscribers must be counted as deduplicated hits');

  // Unsubscribing first 5 must NOT tear down the single listener
  for (let i = 0; i < 5; i++) {
    unsubs[i]();
  }
  assert.equal(underlyingStops, 0);

  // Unsubscribing last subscriber tears down immediately (gracePeriodMs: 0)
  unsubs[5]();
  assert.equal(underlyingStops, 1);
  assert.equal(getActiveSharedSubscriptionCount(), 0);
});

test('firestoreSharedCache: enforces strict user-scope isolation and immediate teardown on account switch & logout', async () => {
  resetAllSharedSubscriptions();
  setSharedCacheUserScope(null);

  // User A signs in
  setSharedCacheUserScope('uid-alice');
  assert.equal(getSharedCacheUserScope(), 'uid-alice');

  let aliceTeardowns = 0;
  const aliceEmitter: { emit: ((v: string) => void) | null } = { emit: null };
  const aliceUpdates: string[] = [];

  createSharedSubscription<string>(
    'student:submissions',
    (emit) => {
      aliceEmitter.emit = emit;
      return () => {
        aliceTeardowns += 1;
      };
    },
    (val) => aliceUpdates.push(val),
    { gracePeriodMs: 3000, userScoped: true, exemptFromAcademicHours: true }
  );
  aliceEmitter.emit?.('alice-grade-A');
  assert.deepEqual(aliceUpdates, ['alice-grade-A']);
  assert.ok(getActiveSharedSubscriptionKeys().some((k) => k.startsWith('u:uid-alice:')));

  // Populate TTL cache for User A
  let fetchCount = 0;
  const firstFetch = await getCachedOrFetch('profile-meta', async () => {
    fetchCount += 1;
    return 'alice-meta';
  });
  assert.equal(firstFetch, 'alice-meta');
  assert.equal(fetchCount, 1);

  // Switch to User B without manual unmount
  const changed = setSharedCacheUserScope('uid-bob');
  assert.equal(changed, true);
  assert.equal(aliceTeardowns, 1, 'User A listener must be torn down immediately on account switch');
  assert.equal(getActiveSharedSubscriptionCount(), 0);

  // Late emission from User A's old callback must be ignored
  aliceEmitter.emit?.('stale-alice-data');
  assert.deepEqual(aliceUpdates, ['alice-grade-A']);

  // User B must NOT receive User A's TTL-cached metadata
  const bobFetch = await getCachedOrFetch('profile-meta', async () => {
    fetchCount += 1;
    return 'bob-meta';
  });
  assert.equal(bobFetch, 'bob-meta');
  assert.equal(fetchCount, 2);

  // User B creates a channel, then logs out
  let bobTeardowns = 0;
  createSharedSubscription<string>(
    'student:submissions',
    () => () => {
      bobTeardowns += 1;
    },
    () => {},
    { gracePeriodMs: 3000, userScoped: true, exemptFromAcademicHours: true }
  );
  assert.equal(getActiveSharedSubscriptionCount(), 1);

  setSharedCacheUserScope(null);
  assert.equal(bobTeardowns, 1, 'Logout must immediately tear down active user-scoped listeners');
  assert.equal(getActiveSharedSubscriptionCount(), 0);
});

test('firebase account-switch cache hygiene detects cross-user switch without storing raw UIDs', () => {
  const storage = createMemoryStorage();
  const uidA = 'firebase-uid-secret-student-A';
  const uidB = 'firebase-uid-secret-student-B';

  // First login on device
  const r1 = evaluateAccountSwitchCacheHygiene(uidA, {
    cacheMode: 'persistent_multi_tab',
    storage,
  });
  assert.equal(r1.switchedAccount, false);
  assert.equal(r1.persistentIndexedDbActive, true);
  assert.equal(r1.requiresReloadForFullIndexedDbPurge, false);

  // Repeat login of same user
  const r2 = evaluateAccountSwitchCacheHygiene(uidA, {
    cacheMode: 'persistent_multi_tab',
    storage,
  });
  assert.equal(r2.switchedAccount, false);
  assert.equal(r2.requiresReloadForFullIndexedDbPurge, false);

  // Verify raw UID is NOT stored in localStorage
  const storedRaw = JSON.stringify(storage.dump());
  assert.equal(storedRaw.includes(uidA), false, 'Raw UID must never be written to localStorage');

  // Different user logs in on same persistent-cache browser
  const r3 = evaluateAccountSwitchCacheHygiene(uidB, {
    cacheMode: 'persistent_multi_tab',
    storage,
  });
  assert.equal(r3.switchedAccount, true);
  assert.equal(r3.requiresReloadForFullIndexedDbPurge, true);

  // Memory-only cache does not require IndexedDB purge on switch
  const r4 = evaluateAccountSwitchCacheHygiene(uidA, {
    cacheMode: 'memory',
    storage,
  });
  assert.equal(r4.switchedAccount, true);
  assert.equal(r4.persistentIndexedDbActive, false);
  assert.equal(r4.requiresReloadForFullIndexedDbPurge, false);
});

test('static regression guardrails: zero bare unbounded collection listeners and no App.tsx re-subscription storm', () => {
  const root = process.cwd();
  const read = (rel: string) => fs.readFileSync(path.join(root, rel), 'utf8');

  const auditedFiles = [
    'src/App.tsx',
    'src/lib/authService.ts',
    'src/lib/subjectService.ts',
    'src/lib/teacherService.ts',
    'src/lib/attendanceService.ts',
    'src/lib/academicStructureService.ts',
    'src/lib/academicCalendarService.ts',
    'src/lib/classService.ts',
    'src/lib/scheduleService.ts',
    'src/lib/teacherInvitationService.ts',
    'src/lib/classCancellationService.ts',
    'src/lib/attendanceAssistantService.ts',
    'src/lib/teacherAlertService.ts',
    'src/components/admin/AdminLayout.tsx',
    'src/components/admin/AdminDashboardOverview.tsx',
    'src/components/admin/AssignmentsOverviewView.tsx',
    'src/components/cr/CRLayout.tsx',
  ];

  for (const rel of auditedFiles) {
    const content = read(rel);
    assert.equal(
      /onSnapshot\(\s*collection\s*\(/.test(content),
      false,
      `${rel} must not contain a bare unbounded onSnapshot(collection(...)) listener`
    );
  }

  // Verify App.tsx guards curriculumSubjects listener for non-student portals and isolates Effect 6A from derived arrays
  const appSrc = read('src/App.tsx');
  assert.ok(appSrc.includes('if (!isStudentOrCR) return;'), 'App.tsx must guard Effect #4 for non-student roles');
  assert.ok(appSrc.includes('setSharedCacheUserScope(null);'), 'App.tsx handleLogout must clear shared cache user scope');
  assert.ok(appSrc.includes('evaluateAccountSwitchCacheHygiene(user.uid)'), 'App.tsx handleLoginSuccess must check account-switch cache hygiene');

  const effect6aMatch = appSrc.match(/\/\/ 6A\.[\s\S]*?\/\/ 6B\./);
  assert.ok(effect6aMatch, 'App.tsx must split Effect #6 into 6A (controlled fetches) and 6B (in-memory derivation)');
  assert.equal(
    effect6aMatch[0].includes('onSnapshot'),
    false,
    'App.tsx Effect 6A must NOT open real-time onSnapshot listeners for student assignments or documents'
  );
  assert.ok(
    effect6aMatch[0].includes('fetchStudentAssignmentsOnce') &&
      effect6aMatch[0].includes('fetchStudentDocumentsOnce'),
    'App.tsx Effect 6A must use controlled one-shot fetchers for student assignments and documents'
  );
  const effect6aDepsMatch = effect6aMatch[0].match(/},\s*\[([^\]]*)\]\s*\);/);
  if (effect6aDepsMatch) {
    assert.equal(
      effect6aDepsMatch[1].includes('curriculumSubjects'),
      false,
      'App.tsx Effect 6A dependencies must not include curriculumSubjects'
    );
    assert.equal(
      effect6aDepsMatch[1].includes('studentSubmissions'),
      false,
      'App.tsx Effect 6A dependencies must not include studentSubmissions'
    );
  }

  // Verify AdminLayout uses bounded on-demand audit/role fetches gated to dashboard and logs views (no live listener)
  const adminLayoutSrc = read('src/components/admin/AdminLayout.tsx');
  assert.equal(
    adminLayoutSrc.includes('subscribeToAuditLogs'),
    false,
    'AdminLayout must not open a real-time subscribeToAuditLogs listener'
  );
  assert.ok(
    adminLayoutSrc.includes("if (activeView !== 'dashboard' && activeView !== 'logs') return;"),
    'AdminLayout must gate on-demand fetchAuditLogs to dashboard and logs views'
  );
  assert.ok(
    adminLayoutSrc.includes('fetchAuditLogs(') && adminLayoutSrc.includes('fetchRoleAuditLogs('),
    'AdminLayout must fetch auditLogs and roleAuditLogs on demand'
  );

  // Verify AdminDashboardOverview removes redundant getAllSubjectsFromFirestore double-scan
  const adminDashSrc = read('src/components/admin/AdminDashboardOverview.tsx');
  assert.equal(
    adminDashSrc.includes('getAllSubjectsFromFirestore'),
    false,
    'AdminDashboardOverview must not double-scan subjects with getAllSubjectsFromFirestore on mount'
  );

  // Verify CRLayout does not depend on whole `currentUser` object in its roster/attendance effect
  const crLayoutSrc = read('src/components/cr/CRLayout.tsx');
  assert.equal(
    /,\s*\n\s*currentUser,\s*\n\s*currentUser\.sectionId/.test(crLayoutSrc),
    false,
    'CRLayout must not include whole currentUser object reference in roster/attendance effect deps'
  );

  // Verify synchronous frame-0 shared cache scope & role bootstrap on instant hydration
  assert.ok(
    appSrc.includes('setSharedCacheUserScope(INITIAL_INSTANT_SESSION.user.uid || null);'),
    'App.tsx must set shared cache user scope synchronously during INITIAL_INSTANT_SESSION bootstrap'
  );
  assert.ok(
    appSrc.includes('currentUserSeedRef.current'),
    'App.tsx must pass currentUserSeedRef.current as initialSeedUser to subscribeToUserAccount'
  );

  // Verify Effect 4 separates Firestore subjects subscription from in-memory section filtering
  const effect4Match = appSrc.match(/\/\/ 4\. Real-time Curriculum Subjects[\s\S]*?\/\/ 4B\./);
  assert.ok(effect4Match, 'App.tsx must split Effect #4 into subscription (4) and pure filtering (4B)');
  const effect4DepsMatch = effect4Match[0].match(/},\s*\[([\s\S]*?)\]\s*\);/);
  assert.ok(effect4DepsMatch, 'App.tsx Effect #4 subscription must have a dependency array');
  assert.equal(
    effect4DepsMatch[1].includes('student.department') || effect4DepsMatch[1].includes('student.section'),
    false,
    'App.tsx Effect #4 subjects listener must not re-subscribe on student profile metadata changes'
  );

  // Verify studentContentRefreshService uses canonical bounded metric labels & zero onSnapshot
  const refreshServiceSrc = read('src/lib/studentContentRefreshService.ts');
  assert.ok(
    refreshServiceSrc.includes('buildStudentContentMetricLabel') &&
      refreshServiceSrc.includes('STUDENT_ASSIGNMENTS_PAGE_LIMIT = 100') &&
      refreshServiceSrc.includes('STUDENT_DOCUMENTS_PAGE_LIMIT = 120'),
    'studentContentRefreshService must compute canonical bounded metric labels'
  );
  assert.equal(
    refreshServiceSrc.includes('onSnapshot'),
    false,
    'studentContentRefreshService must never open onSnapshot listeners'
  );
  assert.equal(appSrc.includes('subscribeToPublishedSchedule'), false, 'Student Portal App.tsx must not subscribe in real time to publishedSchedule');

  // Verify App.tsx has completely removed announcement listeners from Effect 6A
  assert.equal(appSrc.includes('subscribeAnnouncementAcknowledgements'), false);
  assert.equal(appSrc.includes('subscribeToSharedAnnouncementsRaw'), false);

  // Verify subjectService bounds getAllSubjectsFromFirestore with numeric limit & emits numeric telemetry labels
  const subjectServiceSrc = read('src/lib/subjectService.ts');
  assert.equal(
    /getDocs\(\s*collection\(\s*db\s*,\s*['"]subjects['"]\s*\)\s*\)/.test(subjectServiceSrc),
    false,
    'subjectService.getAllSubjectsFromFirestore must not perform an unbounded getDocs(collection(db, "subjects")) scan'
  );
  assert.ok(
    subjectServiceSrc.includes('limit(SUBJECTS_CATALOG_LIVE_LIMIT)'),
    'subjectService must apply SUBJECTS_CATALOG_LIVE_LIMIT to catalog-wide queries'
  );
  assert.ok(
    subjectServiceSrc.includes('subjects_section_${SUBJECTS_SECTION_LIVE_LIMIT}') &&
      subjectServiceSrc.includes('subjects_all_bounded_${SUBJECTS_CATALOG_LIVE_LIMIT}'),
    'subjectService must include numeric limit suffixes in bounded query telemetry labels'
  );

  // Verify CRSchedulePlannerView no longer double-scans subjects on mount
  const crPlannerSrc = read('src/components/cr/CRSchedulePlannerView.tsx');
  const crPlannerMountEffect = crPlannerSrc.match(
    /useEffect\(\(\)\s*=>\s*\{[\s\S]*?subscribeToCurriculumSubjects[\s\S]*?\},\s*\[/
  );
  assert.ok(crPlannerMountEffect, 'CRSchedulePlannerView should subscribe to curriculum subjects');
  assert.equal(
    crPlannerMountEffect[0].includes('getAllSubjectsFromFirestore'),
    false,
    'CRSchedulePlannerView mount effect must not double-scan subjects via getAllSubjectsFromFirestore'
  );
});

test('clientFirestoreMetrics: numeric bounded labels produce 0 unbounded warnings while genuinely unbounded labels still warn', () => {
  resetClientFirestoreMetrics();
  setClientMetricsRole('student');

  // Bounded subjects & academic structure labels with numeric limits
  const boundedPairs = [
    { collection: 'subjects', label: 'subjects_section_60', source: 'subjectService.subscribeToCurriculumSubjects' },
    { collection: 'subjects', label: 'subjects_all_bounded_250', source: 'subjectService.subscribeToCurriculumSubjects' },
    { collection: 'academicClasses', label: 'academic_classes_all_100', source: 'academicStructureService.subscribeToAcademicClasses' },
    { collection: 'academicSections', label: 'sections_all_bounded_200', source: 'academicStructureService.subscribeToAcademicSections' },
    { collection: 'subjectCatalog', label: 'subject_catalog_all_250', source: 'academicStructureService.subscribeToSubjectCatalog' },
    { collection: 'assignments', label: 'student_assignments_class_100', source: 'App.studentAssignments' },
    { collection: 'documents', label: 'student_documents_class_120', source: 'App.studentDocuments' },
    { collection: 'attendance', label: 'student_attendance_30', source: 'attendanceService.subscribeToStudentPersonalAttendance' },
  ];

  for (const pair of boundedPairs) {
    const h = recordListenerStart(pair);
    h.recordSnapshot(8, true);
    h.recordEnd();
  }

  const cleanSnap = getClientFirestoreMetricsSnapshot();
  assert.equal(cleanSnap.unboundedQueryWarnings.length, 0, 'Numeric bounded labels must not emit false unbounded warnings');
  assert.equal(cleanSnap.repeatedQueryWarnings.length, 0, 'Single-start listeners must not emit repeated query warnings');

  // Verify the heuristic itself remains intact and still flags genuinely unbounded labels
  const bad = recordListenerStart({
    collection: 'subjects',
    label: 'subjects_all_unbounded',
    source: 'test.unboundedCheck',
  });
  bad.recordSnapshot(5, false);
  bad.recordEnd();

  const flaggedSnap = getClientFirestoreMetricsSnapshot();
  assert.equal(flaggedSnap.unboundedQueryWarnings.length, 1, 'Heuristic must still warn on non-numeric _all/unbounded labels');
});

test('firestoreSharedCache: synchronous initial user scope prevents un-namespaced-to-namespaced triple start churn', () => {
  resetAllSharedSubscriptions();
  resetClientFirestoreMetrics();

  // Simulate frame-0 synchronous bootstrap scope alignment
  setSharedCacheUserScope('uid-student-42');

  let assignmentsStarts = 0;
  let documentsStarts = 0;
  let acksStarts = 0;

  const u1 = createSharedSubscription(
    'student:assignments:class:bsse 1a',
    (emit) => {
      assignmentsStarts += 1;
      const t = recordListenerStart({
        collection: 'assignments',
        label: 'student_assignments_class_100',
        source: 'App.studentAssignments',
      });
      emit([]);
      return () => t.recordEnd();
    },
    () => {},
    {
      userScoped: true,
      exemptFromAcademicHours: true,
      metrics: {
        collection: 'assignments',
        label: 'student_assignments_class_100',
        source: 'App.studentAssignments',
      },
    }
  );

  const u2 = createSharedSubscription(
    'student:documents:class:bsse 1a',
    (emit) => {
      documentsStarts += 1;
      const t = recordListenerStart({
        collection: 'documents',
        label: 'student_documents_class_120',
        source: 'App.studentDocuments',
      });
      emit([]);
      return () => t.recordEnd();
    },
    () => {},
    {
      userScoped: true,
      exemptFromAcademicHours: true,
      metrics: {
        collection: 'documents',
        label: 'student_documents_class_120',
        source: 'App.studentDocuments',
      },
    }
  );

  const u3 = createSharedSubscription(
    'studentAttendance:uid-student-42',
    (emit) => {
      acksStarts += 1;
      const t = recordListenerStart({
        collection: 'attendance',
        label: 'student_attendance_30',
        source: 'attendanceService.subscribeToStudentPersonalAttendance',
      });
      emit([]);
      return () => t.recordEnd();
    },
    () => {},
    {
      userScoped: true,
      exemptFromAcademicHours: true,
      metrics: {
        collection: 'attendance',
        label: 'student_attendance_30',
        source: 'attendanceService.subscribeToStudentPersonalAttendance',
      },
    }
  );

  // Re-calling setSharedCacheUserScope with the same uid after Firebase Auth hydration must be a no-op
  const scopeChanged = setSharedCacheUserScope('uid-student-42');
  assert.equal(scopeChanged, false);

  // A second subscriber to the same channel must deduplicate rather than restart
  const u3Dup = createSharedSubscription(
    'studentAttendance:uid-student-42',
    () => {
      acksStarts += 1;
      return () => {};
    },
    () => {},
    {
      userScoped: true,
      exemptFromAcademicHours: true,
      metrics: {
        collection: 'attendance',
        label: 'student_attendance_30',
        source: 'attendanceService.subscribeToStudentPersonalAttendance',
      },
    }
  );

  assert.equal(assignmentsStarts, 1);
  assert.equal(documentsStarts, 1);
  assert.equal(acksStarts, 1);

  const snap = getClientFirestoreMetricsSnapshot();
  assert.equal(snap.repeatedQueryWarnings.length, 0);
  assert.equal(snap.deduplicatedListenerHits, 1);

  u1();
  u2();
  u3();
  u3Dup();
  resetAllSharedSubscriptions();
});

test('authService.subscribeToUserAccount: never emits a synchronous uid-less placeholder when seeded from instant session', () => {
  const emissions: Array<{ uid?: string; sectionId?: string; assignedClass?: string }> = [];
  const unsub = subscribeToUserAccount(
    'cold.student.test@awkum.edu.pk',
    (user) => {
      emissions.push({
        uid: user.uid,
        sectionId: user.sectionId,
        assignedClass: user.assignedClass,
      });
    },
    {
      id: 'uid-real-student-99',
      uid: 'uid-real-student-99',
      name: 'Cold Student',
      email: 'cold.student.test@awkum.edu.pk',
      role: 'student',
      roles: ['student'],
      status: 'active',
      registeredDate: '2026-11-01',
      department: 'Software Engineering',
      assignedClass: 'BSSE 1A',
      sectionId: 'sec_bsse_1a',
    }
  );

  // Must NOT synchronously fire a placeholder that strips uid/sectionId/assignedClass
  assert.equal(emissions.length, 0, 'subscribeToUserAccount must not emit a synchronous placeholder when initialSeedUser is provided');
  unsub();

  // Even without a seed user on an unpooled email, it must NOT synchronously emit a uid-less placeholder
  const unseededEmissions: Array<{ uid?: string }> = [];
  const unsubUnseeded = subscribeToUserAccount('brandnew.unpooled@awkum.edu.pk', (user) => {
    unseededEmissions.push({ uid: user.uid });
  });
  assert.equal(unseededEmissions.length, 0, 'subscribeToUserAccount must not synchronously emit a synthetic uid-less placeholder');
  unsubUnseeded();
});

test('firestoreSharedCache: shared assignments, documents, and acks reuse listeners, propagate realtime updates, and replace section listeners on switch', () => {
  resetAllSharedSubscriptions();
  resetClientFirestoreMetrics();
  setSharedCacheUserScope('uid-student-multi');

  // 1. Shared assignment & document listeners across multiple consumers + realtime updates
  let asgStarts = 0;
  let asgStops = 0;
  const asgEmitter: { emit: ((rows: string[]) => void) | null } = { emit: null };
  const asgConsumerA: string[][] = [];
  const asgConsumerB: string[][] = [];

  const unsubAsgA = createSharedSubscription<string[]>(
    'student:assignments:section:sec_1a',
    (emit) => {
      asgStarts += 1;
      asgEmitter.emit = emit;
      return () => {
        asgStops += 1;
      };
    },
    (rows) => asgConsumerA.push(rows),
    {
      gracePeriodMs: 0,
      userScoped: true,
      exemptFromAcademicHours: true,
      metrics: { collection: 'assignments', label: 'student_assignments_section_100', source: 'App.studentAssignments' },
    }
  );
  asgEmitter.emit?.(['asg-1']);
  const unsubAsgB = createSharedSubscription<string[]>(
    'student:assignments:section:sec_1a',
    () => {
      asgStarts += 1;
      return () => {};
    },
    (rows) => asgConsumerB.push(rows),
    {
      gracePeriodMs: 0,
      userScoped: true,
      exemptFromAcademicHours: true,
      metrics: { collection: 'assignments', label: 'student_assignments_section_100', source: 'App.studentAssignments' },
    }
  );
  // Realtime update propagates to all active subscribers
  asgEmitter.emit?.(['asg-1', 'asg-2']);
  assert.equal(asgStarts, 1);
  assert.deepEqual(asgConsumerA.at(-1), ['asg-1', 'asg-2']);
  assert.deepEqual(asgConsumerB.at(-1), ['asg-1', 'asg-2']);

  // Switching sections tears down old section listener and opens new section listener cleanly
  unsubAsgA();
  unsubAsgB();
  assert.equal(asgStops, 1, 'unmounting all sec_1a assignment subscribers must clean up old listener');

  let sec1BStarts = 0;
  let sec1BStops = 0;
  const unsubAsg1B = createSharedSubscription<string[]>(
    'student:assignments:section:sec_1b',
    (emit) => {
      sec1BStarts += 1;
      emit(['asg-1b-only']);
      return () => {
        sec1BStops += 1;
      };
    },
    () => {},
    {
      gracePeriodMs: 0,
      userScoped: true,
      exemptFromAcademicHours: true,
      metrics: { collection: 'assignments', label: 'student_assignments_section_100', source: 'App.studentAssignments' },
    }
  );
  assert.equal(sec1BStarts, 1);
  assert.ok(getActiveSharedSubscriptionKeys().includes('u:uid-student-multi:student:assignments:section:sec_1b'));
  assert.equal(getActiveSharedSubscriptionKeys().includes('u:uid-student-multi:student:assignments:section:sec_1a'), false);
  unsubAsg1B();
  assert.equal(sec1BStops, 1);

  // 2. Shared document listeners reuse and propagate realtime updates
  let docStarts = 0;
  const docsEmitter: { emit: ((rows: string[]) => void) | null } = { emit: null };
  const docReceivedA: string[][] = [];
  const docReceivedB: string[][] = [];
  const uDocA = createSharedSubscription<string[]>(
    'student:documents:section:sec_1a',
    (emit) => {
      docStarts += 1;
      docsEmitter.emit = emit;
      return () => {};
    },
    (rows) => docReceivedA.push(rows),
    {
      gracePeriodMs: 0,
      userScoped: true,
      exemptFromAcademicHours: true,
      metrics: { collection: 'documents', label: 'student_documents_section_120', source: 'App.studentDocuments' },
    }
  );
  const uDocB = createSharedSubscription<string[]>(
    'student:documents:section:sec_1a',
    () => {
      docStarts += 1;
      return () => {};
    },
    (rows) => docReceivedB.push(rows),
    {
      gracePeriodMs: 0,
      userScoped: true,
      exemptFromAcademicHours: true,
      metrics: { collection: 'documents', label: 'student_documents_section_120', source: 'App.studentDocuments' },
    }
  );
  docsEmitter.emit?.(['doc-slides-week1']);
  assert.equal(docStarts, 1);
  assert.deepEqual(docReceivedA.at(-1), ['doc-slides-week1']);
  assert.deepEqual(docReceivedB.at(-1), ['doc-slides-week1']);
  uDocA();
  uDocB();
  resetAllSharedSubscriptions();
});

test('clientFirestoreMetrics & App/CRSchedulePlannerView static invariants: high doc count warns even with bounded label and no whole-object effect deps', () => {
  resetClientFirestoreMetrics();
  setClientMetricsRole('student');

  // A query claiming a bounded label that still returns >= 500 docs in a single delivery must still trigger unbounded_query warning
  const highVol = recordListenerStart({
    collection: 'subjects',
    label: 'subjects_section_60',
    source: 'test.highVolume',
  });
  highVol.recordSnapshot(550, false);
  highVol.recordEnd();
  const snap = getClientFirestoreMetricsSnapshot();
  assert.equal(snap.unboundedQueryWarnings.length, 1);
  assert.ok(snap.unboundedQueryWarnings[0].message.includes('550 docs'));

  const root = process.cwd();
  const appSrc = fs.readFileSync(path.join(root, 'src/App.tsx'), 'utf8');
  const crPlannerSrc = fs.readFileSync(path.join(root, 'src/components/cr/CRSchedulePlannerView.tsx'), 'utf8');

  // App.tsx Effect 6A must rely on primitive scope keys & one-shot fetches, never whole objects or onSnapshot
  const effect6a1Match = appSrc.match(/\/\/ 6A\.[\s\S]*?\/\/ 6B\./);
  assert.ok(effect6a1Match, 'App.tsx must contain Effect 6A block before 6B');
  const effect6a1Deps = effect6a1Match[0].match(/},\s*\[([\s\S]*?)\]\s*\);/);
  assert.ok(effect6a1Deps);
  assert.equal(
    /\b(currentUser|activeEnrollment|student)\s*(,|\])/.test(effect6a1Deps[1]),
    false,
    'App.tsx Effect 6A deps must use primitives, not whole objects'
  );
  assert.equal(
    effect6a1Match[0].includes('onSnapshot'),
    false,
    'App.tsx Effect 6A must not use onSnapshot'
  );

  // CRSchedulePlannerView must pass sectionId to subscribeToCurriculumSubjects and clean up all subscriptions + heartbeat
  assert.ok(
    crPlannerSrc.includes("cleanSectionId ? { sectionId: cleanSectionId } : undefined"),
    'CRSchedulePlannerView must scope subscribeToCurriculumSubjects to sectionId when present'
  );
  assert.ok(
    crPlannerSrc.includes('unsubPublished();') &&
      crPlannerSrc.includes('unsubOverrides();') &&
      crPlannerSrc.includes('unsubSubjects();') &&
      crPlannerSrc.includes('unsubHeartbeat();'),
    'CRSchedulePlannerView cleanup must unsubscribe all live listeners and heartbeat on unmount'
  );
  assert.ok(
    crPlannerSrc.includes('doesOfferingMatchStudentSection'),
    'CRSchedulePlannerView must enforce doesOfferingMatchStudentSection when sectionId is present'
  );
});

test('firestoreSharedCache: cached_ttl skips live onSnapshot, reuses TTL cache across remounts, and refetches active subscribers on invalidation', async () => {
  resetAllSharedSubscriptions();
  resetClientFirestoreMetrics();
  setSharedCacheUserScope('uid-teacher-1');

  let liveStarts = 0;
  let fetchCalls = 0;
  let currentDocs = ['doc-1', 'doc-2'];
  const updates: string[][] = [];

  const attachCachedDocs = () =>
    createSharedSubscription<string[]>(
      'teacherDocs:uid-teacher-1:subj_1',
      () => {
        liveStarts += 1;
        return () => {};
      },
      (rows) => updates.push(rows),
      {
        mode: 'cached_ttl',
        fetchOnceTtlMs: 12 * 60 * 1000,
        gracePeriodMs: 0,
        userScoped: true,
        exemptFromAcademicHours: true,
        fetchOnce: async () => {
          fetchCalls += 1;
          return [...currentDocs];
        },
        metrics: {
          collection: 'documents',
          label: 'teacher_documents_cached_ttl_120',
          source: 'test.cached_ttl',
        },
      }
    );

  // Mount 1 -> 1 fetchOnce, 0 live starts
  const u1 = attachCachedDocs();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(liveStarts, 0, 'cached_ttl must not open live onSnapshot');
  assert.equal(fetchCalls, 1);
  assert.deepEqual(updates.at(-1), ['doc-1', 'doc-2']);

  // Unmount and immediate remount -> still 1 fetchOnce (served from TTL cache!)
  u1();
  const u2 = attachCachedDocs();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(liveStarts, 0);
  assert.equal(fetchCalls, 1, 'remount within TTL must reuse cached result without another Firestore fetch');

  // Teacher edits -> invalidateSharedChannels triggers 1 immediate background refetch for mounted listener
  currentDocs = ['doc-1', 'doc-2', 'doc-3'];
  invalidateSharedChannels('teacherDocs:uid-teacher-1:subj_1');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(fetchCalls, 2);
  assert.deepEqual(updates.at(-1), ['doc-1', 'doc-2', 'doc-3']);

  u2();
  resetAllSharedSubscriptions();
});

test('firestoreSharedCache: pauseOnHidden tears down idle hidden live listeners and resumes automatically when visible again', async () => {
  resetAllSharedSubscriptions();
  setSharedCacheUserScope('uid-teacher-2');

  const listeners = new Set<() => void>();
  const prevDoc = (globalThis as any).document;
  const mockDoc: any = {
    visibilityState: 'visible',
    addEventListener(type: string, cb: () => void) {
      if (type === 'visibilitychange') listeners.add(cb);
    },
    removeEventListener(type: string, cb: () => void) {
      if (type === 'visibilitychange') listeners.delete(cb);
    },
  };
  (globalThis as any).document = mockDoc;

  try {
    let starts = 0;
    let stops = 0;
    const received: number[] = [];

    const unsub = createSharedSubscription<number>(
      'teacherAlerts:uid-teacher-2',
      (emit) => {
        starts += 1;
        emit(starts);
        return () => {
          stops += 1;
        };
      },
      (v) => received.push(v),
      {
        gracePeriodMs: 0,
        userScoped: true,
        exemptFromAcademicHours: true,
        pauseOnHidden: true,
        hiddenPauseDelayMs: 20,
      }
    );

    assert.equal(starts, 1);
    assert.equal(stops, 0);

    // Tab becomes hidden -> listener tears down after idle delay
    mockDoc.visibilityState = 'hidden';
    for (const cb of listeners) cb();
    await new Promise((r) => setTimeout(r, 45));
    assert.equal(stops, 1, 'hidden idle live listener must be torn down');

    // Tab becomes visible again -> listener automatically resumes for still-mounted subscriber
    mockDoc.visibilityState = 'visible';
    for (const cb of listeners) cb();
    assert.equal(starts, 2, 'visible transition must re-attach paused listener automatically');
    assert.deepEqual(received, [1, 2]);

    unsub();
    assert.equal(stops, 2);
  } finally {
    if (prevDoc === undefined) {
      delete (globalThis as any).document;
    } else {
      (globalThis as any).document = prevDoc;
    }
    resetAllSharedSubscriptions();
  }
});

test('Teacher Portal Read Reduction static invariants: cached_ttl, scoped subjects, 2-day live attendance, zero quiz readers, and zero server full-scans', () => {
  const root = process.cwd();
  const read = (rel: string) => fs.readFileSync(path.join(root, rel), 'utf8');

  const subjectSvc = read('src/lib/subjectService.ts');
  const teacherSvc = read('src/lib/teacherService.ts');
  const attendanceSvc = read('src/lib/attendanceService.ts');
  const teacherLayout = read('src/components/teacher/TeacherLayout.tsx');
  const teacherSubmissions = read('src/components/teacher/TeacherSubmissionsView.tsx');
  const appSrc = read('src/App.tsx');
  const serverSrc = read('server.ts');
  const cancellationHandler = read('src/server/classCancellationHandler.ts');

  // 1. subscribeToTeacherSubjectAssignments no longer streams 250-doc curriculum catalog
  const teacherAsgBlock = subjectSvc.match(
    /export function subscribeToTeacherSubjectAssignments[\s\S]*?\n\}/
  );
  assert.ok(teacherAsgBlock);
  assert.equal(
    teacherAsgBlock[0].includes('subscribeToCurriculumSubjects'),
    false,
    'subscribeToTeacherSubjectAssignments must not stream all curriculumSubjects'
  );
  assert.ok(subjectSvc.includes('documentId()'), 'subjectService must fetch only active offering IDs');

  // 2. Teacher documents and assignments use cached_ttl + invalidation helpers
  assert.ok(teacherSvc.includes("mode: 'cached_ttl'"));
  assert.ok(teacherSvc.includes('refreshTeacherDocumentsCache'));
  assert.ok(teacherSvc.includes('refreshTeacherAssignmentsCache'));

  // 3. Teacher roster & attendance optimizations do not alter CR defaults
  assert.ok(attendanceSvc.includes('liveWindowDays'));
  assert.ok(attendanceSvc.includes('teacherScoped'));
  assert.ok(teacherLayout.includes('liveWindowDays: 2'));
  assert.ok(teacherLayout.includes('teacherScoped: true'));
  assert.ok(teacherSubmissions.includes('teacherScoped: true'));

  // 4. Quiz logic and its student/teacher readers are completely removed
  assert.equal(fs.existsSync(path.join(root, 'src/lib/quizService.ts')), false);
  assert.equal(fs.existsSync(path.join(root, 'src/server/quizHandler.ts')), false);
  assert.equal(appSrc.includes('quizMarkEntryTasks'), false);
  assert.equal(teacherLayout.includes('TeacherQuizzesView'), false);
  assert.equal(serverSrc.includes('/api/quizzes'), false);

  // 5. Server handlers eliminate 1000/2000-doc unscoped listDocs scans on users & studentEnrollments
  assert.equal(
    /\.listDocs\(\s*['"](users|studentEnrollments|publicSubjectOfferings)['"]/.test(cancellationHandler),
    false,
    'classCancellationHandler must not call unscoped listDocs on users, studentEnrollments, or publicSubjectOfferings'
  );
});



