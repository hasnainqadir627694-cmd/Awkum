import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import {
  INSTANT_HYDRATION_SCHEMA_VERSION,
  INSTANT_SESSION_STORAGE_KEY,
  INSTANT_SNAPSHOT_MAX_AGE_MS,
  LEGACY_ACTIVE_SESSION_KEY,
  STAFF_LIST_CACHE_MAX_AGE_MS,
  buildInstantPortalStorageKey,
  buildPortalNavStorageKey,
  buildInstantTeacherStorageKey,
  buildInstantCrStorageKey,
  buildInstantAdminStorageKey,
  clearAllInstantHydrationCaches,
  readInstantSessionSnapshot,
  readInstantStudentPortalSnapshot,
  readPortalNavState,
  readInstantTeacherPortalSnapshot,
  readInstantCrPortalSnapshot,
  readInstantAdminPortalSnapshot,
  saveInstantSessionSnapshot,
  saveInstantStudentPortalSnapshot,
  savePortalNavState,
  saveInstantTeacherPortalSnapshot,
  saveInstantTeacherAssignmentsSnapshot,
  saveInstantCrPortalSnapshot,
  saveInstantAdminPortalSnapshot,
  type StorageLike,
} from '../instantHydrationCache';
import {
  clearCachedPublicDeveloperProfile,
  readCachedPublicDeveloperProfile,
  writeCachedPublicDeveloperProfile,
} from '../developerProfileService';
import { INITIAL_DEVELOPER_PROFILE } from '../developerProfilePolicy';
import { attachPwaUpdateLifecycle, PWA_UPDATE_READY_EVENT } from '../pwaUpdateManager';
import {
  OFFLINE_NOTES_MAX_BYTES,
  createOfflineCacheController,
  isApprovedStudyMaterialUrl,
  planOfflineNoteEvictions,
  sanitizeCachedAssignmentsPayload,
} from '../offlineCacheService';
import { initializeAppFirestore } from '../firebase';
import type { AdminUser, UserRole } from '../../data/adminData';
import type { StudentProfile } from '../../data/portalData';

function createMemoryStorage(options?: { failFirstWriteForPrefix?: string }): StorageLike & {
  dump(): Record<string, string>;
} {
  const map = new Map<string, string>();
  let failedOnce = false;
  return {
    get length() {
      return map.size;
    },
    key(index: number) {
      return Array.from(map.keys())[index] ?? null;
    },
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null;
    },
    setItem(key: string, value: string) {
      if (
        options?.failFirstWriteForPrefix &&
        key.startsWith(options.failFirstWriteForPrefix) &&
        !failedOnce
      ) {
        failedOnce = true;
        throw new Error('QuotaExceededError');
      }
      map.set(key, value);
    },
    removeItem(key: string) {
      map.delete(key);
    },
    dump() {
      return Object.fromEntries(map.entries());
    },
  };
}

function makeUser(overrides: Partial<AdminUser> = {}): AdminUser {
  return {
    id: 'uid-student-1',
    uid: 'uid-student-1',
    name: 'Amina Khan',
    email: 'amina.khan@awkum.edu.pk',
    studentId: 'AWKUM-SE-2026-014',
    role: 'student',
    roles: ['student'],
    isCR: false,
    isGR: false,
    crStatus: 'none',
    grStatus: 'none',
    status: 'active',
    emailVerified: true,
    registeredDate: '2026-09-01',
    department: 'Software Engineering',
    semester: '1st Semester',
    classId: 'cls-se-1',
    className: 'BS Software Engineering',
    sectionId: 'sec-1a',
    sectionName: '1A',
    ...overrides,
  };
}

function makeStudentProfile(uid = 'uid-student-1'): StudentProfile {
  return {
    id: 'AWKUM-SE-2026-014',
    uid,
    name: 'Amina Khan',
    fatherName: 'Tariq Khan',
    email: 'amina.khan@awkum.edu.pk',
    department: 'Software Engineering',
    program: 'BS Software Engineering',
    university: 'Abdul Wali Khan University Mardan',
    session: '2026 – 2030',
    semester: '1st Semester',
    section: '1A',
    cgpa: 3.7,
    phone: '03001234567',
    emergencyContact: '',
    address: 'Garden Campus, Mardan',
    avatarUrl: '',
    profileImage: null,
  };
}

// ============================================================================
// 1. Instant Hydration Cache — All 4 Portals + Security & Self-Healing
// ============================================================================

test('instantHydrationCache round-trips session snapshots for all 4 portals', () => {
  const storage = createMemoryStorage();
  const now = 1_750_000_000_000;

  const cases: Array<{ role: UserRole; portalMode: 'student' | 'cr'; user: AdminUser }> = [
    { role: 'student', portalMode: 'student', user: makeUser({ uid: 'u-stu', id: 'u-stu', role: 'student' }) },
    {
      role: 'cr',
      portalMode: 'cr',
      user: makeUser({ uid: 'u-cr', id: 'u-cr', role: 'cr', roles: ['student', 'cr'], isCR: true, crStatus: 'active' }),
    },
    {
      role: 'teacher',
      portalMode: 'student',
      user: makeUser({ uid: 'u-tch', id: 'u-tch', role: 'teacher', teacherStatus: 'active' }),
    },
    {
      role: 'master_admin',
      portalMode: 'student',
      user: makeUser({ uid: 'u-adm', id: 'u-adm', role: 'master_admin', email: 'hasnainbuilds724656@gmail.com' }),
    },
  ];

  for (const tc of cases) {
    const saved = saveInstantSessionSnapshot(
      { user: tc.user, userRole: tc.role, portalMode: tc.portalMode },
      storage,
      now
    );
    assert.ok(saved);
    const loaded = readInstantSessionSnapshot(storage, now + 1000);
    assert.ok(loaded);
    assert.equal(loaded.schemaVersion, INSTANT_HYDRATION_SCHEMA_VERSION);
    assert.equal(loaded.user.uid, tc.user.uid);
    assert.equal(loaded.userRole, tc.role);
    assert.equal(loaded.portalMode, tc.portalMode);
  }
});

test('instantHydrationCache strictly refuses revoked teachers and suspended accounts', () => {
  const storage = createMemoryStorage();
  const now = 1_750_000_000_000;

  // Seed a valid active session first
  saveInstantSessionSnapshot({ user: makeUser(), userRole: 'student' }, storage, now);
  assert.ok(readInstantSessionSnapshot(storage, now));

  // Attempting to persist a revoked teacher must return null AND wipe prior cache
  const revokedResult = saveInstantSessionSnapshot(
    {
      user: makeUser({ uid: 'u-rev', id: 'u-rev', role: 'teacher', teacherStatus: 'revoked' }),
      userRole: 'teacher',
    },
    storage,
    now
  );
  assert.equal(revokedResult, null);
  assert.equal(storage.getItem(INSTANT_SESSION_STORAGE_KEY), null);

  // Manually inject a suspended snapshot into storage -> read must reject and delete it
  storage.setItem(
    INSTANT_SESSION_STORAGE_KEY,
    JSON.stringify({
      schemaVersion: INSTANT_HYDRATION_SCHEMA_VERSION,
      user: makeUser({ status: 'suspended' }),
      userRole: 'student',
      portalMode: 'student',
      savedAt: now,
    })
  );
  assert.equal(readInstantSessionSnapshot(storage, now), null);
  assert.equal(storage.getItem(INSTANT_SESSION_STORAGE_KEY), null);
});

test('instantHydrationCache self-heals corrupted JSON, schema mismatches, and expired TTL', () => {
  const storage = createMemoryStorage();
  const now = 1_750_000_000_000;

  // Corrupt JSON
  storage.setItem(INSTANT_SESSION_STORAGE_KEY, '{not-valid-json');
  assert.equal(readInstantSessionSnapshot(storage, now), null);
  assert.equal(storage.getItem(INSTANT_SESSION_STORAGE_KEY), null);

  // Schema version mismatch
  storage.setItem(
    INSTANT_SESSION_STORAGE_KEY,
    JSON.stringify({
      schemaVersion: 999,
      user: makeUser(),
      userRole: 'student',
      portalMode: 'student',
      savedAt: now,
    })
  );
  assert.equal(readInstantSessionSnapshot(storage, now), null);
  assert.equal(storage.getItem(INSTANT_SESSION_STORAGE_KEY), null);

  // Expired TTL (> 30 days)
  saveInstantSessionSnapshot({ user: makeUser(), userRole: 'student' }, storage, now);
  assert.equal(
    readInstantSessionSnapshot(storage, now + INSTANT_SNAPSHOT_MAX_AGE_MS + 1),
    null
  );
  assert.equal(storage.getItem(INSTANT_SESSION_STORAGE_KEY), null);
});

test('instantHydrationCache round-trips full Student portal snapshot with UID isolation & quota fallback', () => {
  const storage = createMemoryStorage({ failFirstWriteForPrefix: 'awkum_instant_portal_v1::' });
  const now = 1_750_000_000_000;

  const saved = saveInstantStudentPortalSnapshot(
    {
      uid: 'uid-student-1',
      student: makeStudentProfile('uid-student-1'),
      activeEnrollment: null,
      curriculumSubjects: [
        {
          id: 'subj-1',
          code: 'SE-101',
          name: 'Programming Fundamentals',
          fullName: 'Programming Fundamentals',
          creditHours: '3+1',
          teacher: 'Dr. Salman',
          teacherEmail: 'salman@awkum.edu.pk',
          room: 'Lab 2',
          iconName: 'code',
          color: '#493222',
          totalNotes: 4,
          totalAssignments: 2,
        },
      ],
      publishedSchedule: null,
      publishedScheduleItems: [
        {
          id: 'slot-1',
          subjectId: 'subj-1',
          subjectName: 'Programming Fundamentals',
          time: '09:00 - 10:00',
          startTime: '09:00',
          endTime: '10:00',
          room: 'Lab 2',
          day: 'Mon',
          dateNum: 22,
          teacher: 'Dr. Salman',
          status: 'upcoming',
        },
      ],
      scheduleOverrides: [],
      assignments: [
        {
          id: 'asgn-1',
          subjectId: 'subj-1',
          subjectName: 'Programming Fundamentals',
          teacher: 'Dr. Salman',
          title: 'Lab 04 Arrays',
          questionPreview: 'Implement dynamic array.',
          fullInstructions: 'Implement dynamic array in C++.',
          dueDate: 'Tomorrow',
          dueTime: '23:59',
          status: 'todo',
          totalMarks: 10,
        },
      ],
      documents: [
        {
          id: 'doc-1',
          subjectId: 'subj-1',
          subjectName: 'Programming Fundamentals',
          title: 'Week 4 Slides',
          category: 'Slides',
          fileType: 'pdf',
          fileSize: '2 MB',
          uploadDate: 'Yesterday',
          uploader: 'Dr. Salman',
          description: 'Week 4 lecture slides',
          previewSnippet: ['Arrays and Pointers'],
        },
      ],
      attendanceRecords: [
        {
          date: '2026-11-20',
          dayOfWeek: 'Fri',
          status: 'present',
          finalized: true,
        },
      ],
      subjectAttendanceSummary: null,
      studentSubmissions: [],
    },
    storage,
    now
  );

  // First write triggered QuotaExceededError -> compact fallback succeeded (documents dropped, rest kept)
  assert.ok(saved);
  assert.equal(saved.documents.length, 0);
  assert.equal(saved.publishedScheduleItems.length, 1);
  assert.equal(saved.assignments.length, 1);
  assert.equal(saved.attendanceRecords.length, 1);

  const loaded = readInstantStudentPortalSnapshot('uid-student-1', storage, now + 5000);
  assert.ok(loaded);
  assert.equal(loaded.uid, 'uid-student-1');
  assert.equal(loaded.curriculumSubjects[0].name, 'Programming Fundamentals');
  assert.equal(loaded.publishedScheduleItems[0].room, 'Lab 2');

  // Strict UID isolation: another UID must NOT receive uid-student-1's data
  assert.equal(readInstantStudentPortalSnapshot('uid-student-2', storage, now + 5000), null);

  // clearAllInstantHydrationCaches wipes session, legacy key, and every per-UID portal snapshot
  storage.setItem(LEGACY_ACTIVE_SESSION_KEY, '{"uid":"uid-student-1"}');
  saveInstantSessionSnapshot({ user: makeUser(), userRole: 'student' }, storage, now);
  clearAllInstantHydrationCaches(storage);
  assert.equal(storage.getItem(INSTANT_SESSION_STORAGE_KEY), null);
  assert.equal(storage.getItem(LEGACY_ACTIVE_SESSION_KEY), null);
  assert.equal(storage.getItem(buildInstantPortalStorageKey('uid-student-1')), null);
});

// ============================================================================
// 2. Firestore Persistence Layer — Layered IndexedDB Fallback
// ============================================================================

test('initializeAppFirestore prefers multi-tab persistent cache in browser and degrades safely', () => {
  const dummyApp = {} as any;
  const fakeDb = { __db: true } as any;

  // Case A: Browser -> persistent_multi_tab + auto-detect long polling
  const capturedSettings: any[] = [];
  const resMulti = initializeAppFirestore(dummyApp, {
    isBrowser: true,
    initializeFn: ((_app: any, settings: any) => {
      capturedSettings.push(settings);
      return fakeDb;
    }) as any,
    getExistingFn: (() => fakeDb) as any,
  });
  assert.equal(resMulti.cacheMode, 'persistent_multi_tab');
  assert.equal(resMulti.db, fakeDb);
  assert.equal(capturedSettings[0].experimentalAutoDetectLongPolling, true);

  // Case B: Multi-tab throws -> falls back to persistent_single_tab
  let callCount = 0;
  const resSingle = initializeAppFirestore(dummyApp, {
    isBrowser: true,
    initializeFn: (() => {
      callCount += 1;
      if (callCount === 1) throw new Error('Multi-tab failed');
      return fakeDb;
    }) as any,
    getExistingFn: (() => fakeDb) as any,
  });
  assert.equal(resSingle.cacheMode, 'persistent_single_tab');
  assert.equal(callCount, 2);

  // Case C: IndexedDB blocked (both persistent attempts throw) -> memory fallback
  let failPersistent = 0;
  const resMemFallback = initializeAppFirestore(dummyApp, {
    isBrowser: true,
    initializeFn: (() => {
      failPersistent += 1;
      if (failPersistent <= 2) throw new Error('IndexedDB unavailable');
      return fakeDb;
    }) as any,
    getExistingFn: (() => fakeDb) as any,
  });
  assert.equal(resMemFallback.cacheMode, 'memory');
  assert.equal(failPersistent, 3);

  // Case D: Non-browser Node runtime -> memory immediately
  const resNode = initializeAppFirestore(dummyApp, {
    isBrowser: false,
    initializeFn: (() => fakeDb) as any,
    getExistingFn: (() => fakeDb) as any,
  });
  assert.equal(resNode.cacheMode, 'memory');
});

// ============================================================================
// 3. Service Worker v7 — Stale-While-Revalidate Shell & Pre-Warm Safety
// ============================================================================

test('public/sw.js serves cached HTML instantly via SWR and pre-warms updated assets in background', async () => {
  const swPath = path.resolve(process.cwd(), 'public/sw.js');
  const swSource = fs.readFileSync(swPath, 'utf8');

  assert.match(swSource, /const CACHE_NAME = 'awkum-classhub-cache-v11';/);
  assert.match(swSource, /const NOTES_CACHE_NAME = 'awkum-classhub-notes-v1';/);
  assert.match(swSource, /const OFFLINE_DB_VERSION = 2;/);
  assert.match(swSource, /const STORE_PENDING_ASSIGNMENTS = 'pendingAssignments';/);
  assert.match(swSource, /const STORE_DOWNLOADED_NOTES = 'downloadedNotes';/);
  assert.match(swSource, /function extractSameOriginShellAssets\(/);
  assert.match(swSource, /async function revalidateAppShellInBackground\(/);
  assert.match(swSource, /function isGoogleFontAsset\(/);
  assert.match(swSource, /isDynamicPwaBrandingRequest\(url\)/);

  // Spin up an isolated VM sandbox to verify actual runtime navigation SWR behavior
  const listeners = new Map<string, Function>();
  const cacheStore = new Map<string, { body: string; status: number; headers: Record<string, string> }>();
  const fetchedUrls: string[] = [];

  const makeResponse = (body: string, status = 200, contentType = 'text/html') => ({
    ok: status >= 200 && status < 300,
    status,
    type: 'basic',
    headers: {
      get(name: string) {
        return name.toLowerCase() === 'content-type' ? contentType : null;
      },
    },
    clone() {
      return makeResponse(body, status, contentType);
    },
    async text() {
      return body;
    },
  });

  // Seed cache with v1 index.html
  cacheStore.set('/index.html', {
    body: '<!doctype html><script type="module" src="/assets/index-old.js"></script>',
    status: 200,
    headers: { 'content-type': 'text/html' },
  });

  const fakeCache = {
    async match(key: any) {
      const k = typeof key === 'string' ? key : key?.url ? new URL(key.url).pathname : String(key);
      const entry = cacheStore.get(k);
      return entry ? makeResponse(entry.body, entry.status, entry.headers['content-type']) : undefined;
    },
    async put(key: any, resp: any) {
      const k = typeof key === 'string' ? key : key?.url ? new URL(key.url).pathname : String(key);
      const body = await resp.text();
      cacheStore.set(k, {
        body,
        status: resp.status,
        headers: { 'content-type': resp.headers.get('content-type') || 'text/plain' },
      });
    },
    async addAll() {},
  };

  const sandbox: any = {
    URL,
    console,
    self: {
      location: { origin: 'https://classhub.awkum.edu.pk' },
      addEventListener(type: string, cb: Function) {
        listeners.set(type, cb);
      },
      skipWaiting() {},
      clients: { claim: async () => {}, matchAll: async () => [] },
      registration: { showNotification: async () => {} },
    },
    caches: {
      async open() {
        return fakeCache;
      },
      async match(key: any) {
        return fakeCache.match(key);
      },
      async keys() {
        return ['awkum-classhub-cache-v7'];
      },
      async delete() {
        return true;
      },
    },
    fetch: async (input: any) => {
      const url = typeof input === 'string' ? input : input.url;
      const pathname = new URL(url, 'https://classhub.awkum.edu.pk').pathname;
      fetchedUrls.push(pathname);
      if (pathname === '/home' || pathname === '/index.html') {
        return makeResponse(
          '<!doctype html><link rel="stylesheet" href="/assets/app-new.css"><script type="module" src="/assets/index-new.js"></script>',
          200,
          'text/html'
        );
      }
      if (pathname === '/assets/app-new.css') {
        return makeResponse('body{}', 200, 'text/css');
      }
      if (pathname === '/assets/index-new.js') {
        return makeResponse('console.log("v2")', 200, 'application/javascript');
      }
      return makeResponse('not found', 404, 'text/plain');
    },
  };

  vm.createContext(sandbox);
  vm.runInContext(swSource, sandbox);

  const fetchHandler = listeners.get('fetch');
  assert.ok(fetchHandler, 'SW must register fetch listener');

  let respondedPromise: Promise<any> | undefined;
  const waitUntilPromises: Promise<any>[] = [];

  fetchHandler({
    request: {
      method: 'GET',
      mode: 'navigate',
      url: 'https://classhub.awkum.edu.pk/home',
    },
    respondWith(p: Promise<any>) {
      respondedPromise = p;
    },
    waitUntil(p: Promise<any>) {
      waitUntilPromises.push(p);
    },
  });

  assert.ok(respondedPromise);
  const immediateResponse: any = await respondedPromise;
  const immediateHtml = await immediateResponse.text();
  // Immediate return MUST be the cached v1 shell (zero wait for network)
  assert.match(immediateHtml, /index-old\.js/);

  // Wait for silent background revalidation to finish
  await Promise.all(waitUntilPromises);
  assert.ok(fetchedUrls.includes('/assets/app-new.css'), 'New CSS chunk must be pre-warmed');
  assert.ok(fetchedUrls.includes('/assets/index-new.js'), 'New JS chunk must be pre-warmed');
  assert.match(
    cacheStore.get('/index.html')?.body || '',
    /index-new\.js/,
    'Cached /index.html must be atomically updated for next launch after assets are warmed'
  );
});

// ============================================================================
// 4. App.tsx Integration Contract
// ============================================================================

test('App.tsx hydrates synchronously on frame 0 and clears instant caches on logout/revocation', () => {
  const appPath = path.resolve(process.cwd(), 'src/App.tsx');
  const appSource = fs.readFileSync(appPath, 'utf8');

  assert.match(appSource, /INITIAL_INSTANT_SESSION\s*=/);
  assert.match(appSource, /INITIAL_STUDENT_SNAPSHOT\s*=/);
  assert.match(appSource, /useState<boolean>\(\(\)\s*=>\s*!INITIAL_INSTANT_SESSION\)/);
  assert.match(appSource, /preloadPortalBundleForRole\(/);
  assert.match(appSource, /saveInstantStudentPortalSnapshot\(/);
  assert.match(appSource, /saveInstantSessionSnapshot\(/);
  // Ensure clearAllInstantHydrationCaches is invoked across logout, revocation, and unauthenticated online boot
  const clearCalls = appSource.match(/clearAllInstantHydrationCaches\(\)/g) || [];
  assert.ok(
    clearCalls.length >= 6,
    `Expected at least 6 clearAllInstantHydrationCaches() calls in App.tsx, found ${clearCalls.length}`
  );
});

// ============================================================================
// 5. Offline Notes 100 MB LRU Eviction, URL Safety & Pending Assignments Cache
// ============================================================================

test('planOfflineNoteEvictions enforces 100 MB limit and evicts unpinned LRU notes before pinned notes', () => {
  const MB = 1024 * 1024;
  // Oversized single file > 100 MB must be rejected without evicting existing notes
  const oversized = planOfflineNoteEvictions(
    [{ noteKey: 'u1::d1', fileSizeBytes: 5 * MB, pinnedOffline: false, lastAccessedAt: 100 }],
    105 * MB,
    'u1::huge',
    OFFLINE_NOTES_MAX_BYTES
  );
  assert.equal(oversized.allowed, false);
  assert.equal(oversized.evict.length, 0);

  // When over budget, evict oldest unpinned files first and preserve pinned notes unless unavoidable
  const existing = [
    { noteKey: 'u1::pinned-old', fileSizeBytes: 50 * MB, pinnedOffline: true, lastAccessedAt: 10 },
    { noteKey: 'u1::auto-oldest', fileSizeBytes: 30 * MB, pinnedOffline: false, lastAccessedAt: 20 },
    { noteKey: 'u1::auto-newer', fileSizeBytes: 15 * MB, pinnedOffline: false, lastAccessedAt: 50 },
  ];
  const plan = planOfflineNoteEvictions(existing, 20 * MB, 'u1::new-doc', OFFLINE_NOTES_MAX_BYTES);
  assert.equal(plan.allowed, true);
  assert.deepEqual(
    plan.evict.map((e) => e.noteKey),
    ['u1::auto-oldest']
  );
  assert.equal(plan.projectedTotalBytes, 85 * MB);
});

test('isApprovedStudyMaterialUrl permits approved study CDNs and rejects sensitive internal or insecure URLs', () => {
  assert.equal(isApprovedStudyMaterialUrl('https://res.cloudinary.com/demo/raw/upload/v1/notes.pdf'), true);
  assert.equal(
    isApprovedStudyMaterialUrl('https://firebasestorage.googleapis.com/v0/b/awku-mardan.appspot.com/o/lab1.pdf'),
    true
  );
  assert.equal(isApprovedStudyMaterialUrl('/materials/syllabus.pdf'), true);

  // Blocked routes & non-HTTPS external hosts
  assert.equal(isApprovedStudyMaterialUrl('/api/auth/session'), false);
  assert.equal(isApprovedStudyMaterialUrl('/api/admin/developer-profile'), false);
  assert.equal(isApprovedStudyMaterialUrl('/api/profile-image?uid=123'), false);
  assert.equal(isApprovedStudyMaterialUrl('http://res.cloudinary.com/demo/raw/upload/notes.pdf'), false);
  assert.equal(isApprovedStudyMaterialUrl('https://evil.example.com/payload.pdf'), false);
});

test('offlineCacheController round-trips pending assignments via SW RPC transport and enforces UID isolation', async () => {
  const rpcStore = new Map<string, any>();
  const controller = createOfflineCacheController(
    {
      async send(type, payload) {
        if (type === 'CACHE_PENDING_ASSIGNMENTS') {
          rpcStore.set(payload!.scopeKey, payload);
          return { ok: true, data: payload };
        }
        if (type === 'GET_PENDING_ASSIGNMENTS') {
          return { ok: true, data: rpcStore.get(payload!.scopeKey) || null };
        }
        return { ok: false, error: 'Unsupported' };
      },
    },
    () => 1_750_000_000_000
  );

  const sanitized = sanitizeCachedAssignmentsPayload([
    {
      id: 'asg-1',
      subjectId: 'subj-1',
      subjectName: 'Software Engineering',
      teacher: 'Dr. Ali',
      title: 'SRS Draft',
      questionPreview: 'Prepare SRS',
      fullInstructions: 'Upload PDF',
      dueDate: '2026-12-20',
      dueTime: '23:59',
      status: 'todo',
      totalMarks: 20,
    },
  ]);
  assert.equal(sanitized.length, 1);

  await controller.cachePendingAssignments({
    uid: 'stu-1',
    classId: 'BSSE 3A',
    assignments: sanitized,
  });

  const hit = await controller.getCachedPendingAssignments({ uid: 'stu-1', classId: 'BSSE 3A' });
  assert.ok(hit);
  assert.equal(hit.assignments.length, 1);
  assert.equal(hit.assignments[0].title, 'SRS Draft');

  const missOtherStudent = await controller.getCachedPendingAssignments({
    uid: 'stu-2',
    classId: 'BSSE 3A',
  });
  assert.equal(missOtherStudent, null);
});

// ============================================================================
// 6. Multi-Role Navigation & Operational List Caching (Teacher, Admin, CR, Student)
// ============================================================================

test('instantHydrationCache caches UID-scoped nav state and Teacher/Admin operational lists and wipes on logout', () => {
  const storage = createMemoryStorage();
  const now = 1_750_000_000_000;

  // Navigation cache per UID
  savePortalNavState(
    'uid-t1',
    { teacherTab: 'documents', studentTab: 'classes', selectedSubjectId: 'subj-9' },
    storage,
    now
  );
  savePortalNavState('uid-adm1', { adminView: 'developer-team', developerTeamTab: 'my_team' }, storage, now);

  const tNav = readPortalNavState('uid-t1', storage, now + 1000);
  assert.equal(tNav?.teacherTab, 'documents');
  assert.equal(tNav?.selectedSubjectId, 'subj-9');
  assert.equal(readPortalNavState('uid-adm1', storage, now + 1000)?.adminView, 'developer-team');
  assert.equal(readPortalNavState('uid-adm1', storage, now + 1000)?.developerTeamTab, 'my_team');

  // Teacher list cache scoped by UID + assignmentId
  saveInstantTeacherPortalSnapshot(
    {
      uid: 'uid-t1',
      assignmentId: 'assign-sec-a',
      assignments: [],
      documents: [],
      roster: [],
      sectionAttendanceSessions: [],
      incomingAlerts: [],
    },
    storage,
    now
  );
  assert.ok(readInstantTeacherPortalSnapshot('uid-t1', 'assign-sec-a', storage, now + 500));
  assert.equal(readInstantTeacherPortalSnapshot('uid-t1', 'assign-sec-b', storage, now + 500), null);
  assert.equal(readInstantTeacherPortalSnapshot('uid-other', 'assign-sec-a', storage, now + 500), null);

  // Admin list cache scoped by UID with 7-day TTL
  saveInstantAdminPortalSnapshot(
    {
      uid: 'uid-adm1',
      users: [makeUser({ uid: 'uid-adm1', role: 'master_admin' })],
      auditLogs: [],
    },
    storage,
    now
  );
  assert.equal(readInstantAdminPortalSnapshot('uid-adm1', storage, now + 1000)?.users.length, 1);
  assert.equal(
    readInstantAdminPortalSnapshot('uid-adm1', storage, now + STAFF_LIST_CACHE_MAX_AGE_MS + 1),
    null
  );

  // Full purge on logout clears nav, teacher, admin, cr, and student keys
  saveInstantAdminPortalSnapshot({ uid: 'uid-adm1', users: [], auditLogs: [] }, storage, now);
  saveInstantCrPortalSnapshot(
    { uid: 'uid-cr1', roster: [], todaySession: null, allSessions: [] },
    storage,
    now
  );
  clearAllInstantHydrationCaches(storage);
  assert.equal(storage.getItem(buildPortalNavStorageKey('uid-t1')), null);
  assert.equal(storage.getItem(buildPortalNavStorageKey('uid-adm1')), null);
  assert.equal(storage.getItem(buildInstantTeacherStorageKey('uid-t1')), null);
  assert.equal(storage.getItem(buildInstantCrStorageKey('uid-cr1')), null);
  assert.equal(storage.getItem(buildInstantAdminStorageKey('uid-adm1')), null);
});

test('instantHydrationCache persists Teacher assigned subjects & CR roster/sessions and clears on purge', () => {
  const storage = createMemoryStorage();
  const now = 1_750_000_000_000;

  saveInstantTeacherAssignmentsSnapshot(
    {
      uid: 'uid-t1',
      assignmentId: 'assign-sec-a',
      activeAssignments: [
        {
          id: 'assign-sec-a',
          teacherUid: 'uid-t1',
          teacherEmail: 'teacher@awkum.edu.pk',
          teacherName: 'Dr. Khan',
          subjectId: 'subj-1',
          subjectCode: 'SE-301',
          subjectName: 'Software Design',
          classId: 'cls-se',
          className: 'BSSE',
          sectionId: 'sec-a',
          sectionName: '3A',
          assignedClass: 'BSSE 3A',
          status: 'active',
          assignedAt: '2026-09-01',
          assignedBy: 'admin',
        },
      ],
      activeSubjects: [],
    },
    storage,
    now
  );

  const hydratedTeacher = readInstantTeacherPortalSnapshot('uid-t1', 'assign-sec-a', storage, now + 1000);
  assert.ok(hydratedTeacher);
  assert.equal(hydratedTeacher.activeAssignments?.length, 1);
  assert.equal(hydratedTeacher.activeAssignments?.[0].id, 'assign-sec-a');

  saveInstantCrPortalSnapshot(
    {
      uid: 'uid-cr1',
      roster: [],
      todaySession: null,
      allSessions: [],
    },
    storage,
    now
  );
  const crHit = readInstantCrPortalSnapshot('uid-cr1', storage, now + 1000);
  assert.ok(crHit);
  assert.equal(crHit.uid, 'uid-cr1');
  assert.equal(readInstantCrPortalSnapshot('uid-cr2', storage, now + 1000), null);
});

test('developerProfileService caches public developer profile cleanly in localStorage', () => {
  const prevWindowDesc = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const prevStorageDesc = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const mem = createMemoryStorage();
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, writable: true, value: mem });
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    writable: true,
    value: { localStorage: mem },
  });
  try {
    writeCachedPublicDeveloperProfile(INITIAL_DEVELOPER_PROFILE);
    const cached = readCachedPublicDeveloperProfile();
    assert.ok(cached);
    assert.equal(cached.fullName, INITIAL_DEVELOPER_PROFILE.fullName);

    clearCachedPublicDeveloperProfile();
    assert.equal(readCachedPublicDeveloperProfile(), null);
  } finally {
    if (prevWindowDesc) {
      Object.defineProperty(globalThis, 'window', prevWindowDesc);
    } else {
      delete (globalThis as any).window;
    }
    if (prevStorageDesc) {
      Object.defineProperty(globalThis, 'localStorage', prevStorageDesc);
    } else {
      delete (globalThis as any).localStorage;
    }
  }
});

test('public/sw.js precaches full /app-precache-manifest.json and serves immutable hashed assets cache-first', async () => {
  const swPath = path.resolve(process.cwd(), 'public/sw.js');
  const swSource = fs.readFileSync(swPath, 'utf8');

  assert.match(swSource, /PRECACHE_FULL_APP/);
  assert.match(swSource, /isImmutableHashedAsset/);
  assert.match(swSource, /app-precache-manifest\.json/);

  const viteCfg = fs.readFileSync(path.resolve(process.cwd(), 'vite.config.ts'), 'utf8');
  assert.match(viteCfg, /app-precache-manifest\.json/);
  const serverSrc = fs.readFileSync(path.resolve(process.cwd(), 'server.ts'), 'utf8');
  assert.match(serverSrc, /app-precache-manifest\.json/);

  const listeners = new Map<string, Function>();
  const cacheStore = new Map<string, { body: string; status: number; headers: Record<string, string> }>();
  const fetchedUrls: string[] = [];

  const makeResponse = (body: string, status = 200, contentType = 'text/plain') => ({
    status,
    ok: status >= 200 && status < 300,
    type: 'basic',
    headers: {
      get(k: string) {
        return k.toLowerCase() === 'content-type' ? contentType : null;
      },
    },
    clone() {
      return makeResponse(body, status, contentType);
    },
    async text() {
      return body;
    },
    async json() {
      return JSON.parse(body);
    },
  });

  // Pre-seed hashed JS chunk inside cache so fetch handler must serve it without hitting network
  cacheStore.set('/assets/chunk-abc123.js', {
    body: 'export const ok = true;',
    status: 200,
    headers: { 'content-type': 'application/javascript' },
  });

  const fakeCache = {
    async match(key: any) {
      const k = typeof key === 'string' ? key : key?.url ? new URL(key.url).pathname : String(key);
      const entry = cacheStore.get(k);
      return entry ? makeResponse(entry.body, entry.status, entry.headers['content-type']) : undefined;
    },
    async put(key: any, resp: any) {
      const k = typeof key === 'string' ? key : key?.url ? new URL(key.url).pathname : String(key);
      const body = await resp.text();
      cacheStore.set(k, {
        body,
        status: resp.status,
        headers: { 'content-type': resp.headers.get('content-type') || 'text/plain' },
      });
    },
    async addAll() {},
  };

  const sandbox: any = {
    URL,
    console,
    self: {
      location: { origin: 'https://classhub.awkum.edu.pk' },
      addEventListener(type: string, cb: Function) {
        listeners.set(type, cb);
      },
      skipWaiting() {},
      clients: { claim: async () => {}, matchAll: async () => [] },
      registration: { showNotification: async () => {} },
    },
    caches: {
      async open() {
        return fakeCache;
      },
      async match(key: any) {
        return fakeCache.match(key);
      },
      async keys() {
        return [];
      },
      async delete() {
        return true;
      },
    },
    fetch: async (input: any) => {
      const url = typeof input === 'string' ? input : input.url;
      const pathname = new URL(url, 'https://classhub.awkum.edu.pk').pathname;
      fetchedUrls.push(pathname);
      if (pathname === '/app-precache-manifest.json') {
        return makeResponse(
          JSON.stringify({
            version: 'v-test',
            assets: ['/assets/lazy-tab-123.js', '/assets/styles-123.css'],
          }),
          200,
          'application/json'
        );
      }
      if (pathname === '/assets/lazy-tab-123.js') {
        return makeResponse('export const lazyTab = 1;', 200, 'application/javascript');
      }
      if (pathname === '/assets/styles-123.css') {
        return makeResponse('body{}', 200, 'text/css');
      }
      return makeResponse('ok', 200, 'text/plain');
    },
  };

  vm.createContext(sandbox);
  vm.runInContext(swSource, sandbox);

  // 1. Trigger PRECACHE_FULL_APP message and confirm all manifest assets get cached
  const msgHandler = listeners.get('message');
  assert.ok(msgHandler, 'SW must handle PRECACHE_FULL_APP message');
  const waitPromises: Promise<any>[] = [];
  msgHandler({
    data: { type: 'PRECACHE_FULL_APP' },
    waitUntil(p: Promise<any>) {
      waitPromises.push(p);
    },
  });
  await Promise.all(waitPromises);
  assert.ok(cacheStore.has('/assets/lazy-tab-123.js'), 'Full manifest precache must cache lazy JS chunks');
  assert.ok(cacheStore.has('/assets/styles-123.css'), 'Full manifest precache must cache CSS assets');

  // 2. Fetch hashed chunk -> served from cache with ZERO network fetches
  const fetchCountBefore = fetchedUrls.length;
  let respondedPromise: Promise<any> | undefined;
  const fetchHandler = listeners.get('fetch')!;
  fetchHandler({
    request: {
      method: 'GET',
      mode: 'cors',
      url: 'https://classhub.awkum.edu.pk/assets/chunk-abc123.js',
    },
    respondWith(p: Promise<any>) {
      respondedPromise = p;
    },
    waitUntil() {},
  });
  const cachedRes = await respondedPromise!;
  assert.equal(await cachedRes.text(), 'export const ok = true;');
  assert.equal(fetchedUrls.length, fetchCountBefore, 'Immutable hashed chunks must never re-fetch once cached');
});

test('pwaUpdateManager notifies UI banner instead of reloading on background updates', () => {
  let dispatchedDetail: any = null;
  let reloadCalled = false;
  let swMessageListener: ((evt: any) => void) | null = null;

  const mockWin = {
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent(evt: any) {
      if (evt?.type === PWA_UPDATE_READY_EVENT) {
        dispatchedDetail = evt.detail;
      }
      return true;
    },
    location: {
      reload() {
        reloadCalled = true;
      },
    },
  };
  const mockSwContainer: any = {
    controller: {},
    addEventListener(type: string, cb: any) {
      if (type === 'message') swMessageListener = cb;
    },
    removeEventListener() {},
  };

  if (typeof (globalThis as any).CustomEvent === 'undefined') {
    (globalThis as any).CustomEvent = class {
      type: string;
      detail: any;
      constructor(type: string, init?: { detail?: any }) {
        this.type = type;
        this.detail = init?.detail;
      }
    };
  }

  const detach = attachPwaUpdateLifecycle({
    swContainer: mockSwContainer,
    registerRootSw: async () => null,
    win: mockWin as any,
    doc: {
      visibilityState: 'visible',
      addEventListener() {},
      removeEventListener() {},
      querySelector: () => null,
      querySelectorAll: () => [] as any,
      activeElement: null,
    },
    storage: createMemoryStorage(),
    isOnlineFn: () => true,
  });

  try {
    const listener = swMessageListener as ((evt: any) => void) | null;
    assert.ok(listener);
    listener({ data: { type: 'APP_UPDATE_AVAILABLE', signature: 'build-999' } });
    assert.equal(reloadCalled, false, 'Background updates must never force window.location.reload()');
    assert.ok(dispatchedDetail);
    assert.equal(dispatchedDetail.versionToken, 'build-999');
    assert.equal(dispatchedDetail.reason, 'app_update_available');
  } finally {
    detach();
  }
});


