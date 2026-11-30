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
  buildInstantPortalStorageKey,
  clearAllInstantHydrationCaches,
  readInstantSessionSnapshot,
  readInstantStudentPortalSnapshot,
  saveInstantSessionSnapshot,
  saveInstantStudentPortalSnapshot,
  type StorageLike,
} from '../instantHydrationCache';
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
      notices: [
        {
          id: 'notice-1',
          title: 'Midterm Schedule Released',
          content: 'Check the noticeboard.',
          department: 'Software Engineering',
          date: 'Today',
          urgent: false,
          postedBy: 'Admin',
        },
      ],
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
  assert.equal(saved.notices.length, 1);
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

  assert.match(swSource, /const CACHE_NAME = 'awkum-classhub-cache-v8';/);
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
