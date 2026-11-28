import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import {
  buildOfflineScopeKey,
  createOfflineCacheController,
  formatCachedTimestamp,
  sanitizeCachedAnnouncementsPayload,
  sanitizeCachedOverridesPayload,
  sanitizeCachedSchedulePayload,
  type OfflineRpcTransport,
} from '../offlineCacheService';
import type { RecurringSchedule, ScheduleOverrideItem } from '../scheduleEngine';
import type { NoticeItem } from '../../data/portalData';

/**
 * Minimal spec-faithful in-memory IndexedDB mock that allows executing
 * the real public/sw.js Service Worker script inside Node.js without a browser.
 */
function createMockIndexedDB() {
  const databases = new Map<
    string,
    {
      version: number;
      stores: Map<
        string,
        {
          keyPath: string;
          records: Map<string, any>;
          indexes: Map<string, string>;
        }
      >;
    }
  >();

  const makeRequest = <T = any>(executor: () => T) => {
    const req: any = {
      result: undefined,
      error: null,
      onsuccess: null,
      onerror: null,
    };
    queueMicrotask(() => {
      try {
        req.result = executor();
        req.onsuccess?.({ target: req });
      } catch (err) {
        req.error = err;
        req.onerror?.({ target: req });
      }
    });
    return req;
  };

  return {
    databases,
    open(name: string, version = 1) {
      const req: any = {
        result: null,
        error: null,
        onupgradeneeded: null,
        onsuccess: null,
        onerror: null,
      };

      queueMicrotask(() => {
        try {
          let dbEntry = databases.get(name);
          const isNewOrUpgrade = !dbEntry || dbEntry.version < version;
          if (!dbEntry) {
            dbEntry = { version, stores: new Map() };
            databases.set(name, dbEntry);
          }

          const dbHandle: any = {
            name,
            version,
            onversionchange: null,
            close() {},
            objectStoreNames: {
              contains: (storeName: string) => dbEntry!.stores.has(storeName),
            },
            createObjectStore(storeName: string, opts: { keyPath: string }) {
              const storeData = {
                keyPath: opts.keyPath,
                records: new Map<string, any>(),
                indexes: new Map<string, string>(),
              };
              dbEntry!.stores.set(storeName, storeData);
              return {
                createIndex(indexName: string, keyPath: string) {
                  storeData.indexes.set(indexName, keyPath);
                },
              };
            },
            transaction(storeNames: string | string[]) {
              const names = Array.isArray(storeNames) ? storeNames : [storeNames];
              const tx: any = {
                error: null,
                oncomplete: null,
                onerror: null,
                objectStore(storeName: string) {
                  const storeData = dbEntry!.stores.get(storeName);
                  if (!storeData || !names.includes(storeName)) {
                    throw new Error(`Object store not found: ${storeName}`);
                  }
                  return {
                    indexNames: {
                      contains: (idxName: string) => storeData.indexes.has(idxName),
                    },
                    put(record: any) {
                      const key = String(record[storeData.keyPath]);
                      storeData.records.set(key, structuredClone(record));
                      return makeRequest(() => key);
                    },
                    get(key: string) {
                      return makeRequest(() => {
                        const found = storeData.records.get(String(key));
                        return found ? structuredClone(found) : undefined;
                      });
                    },
                    clear() {
                      storeData.records.clear();
                      return makeRequest(() => undefined);
                    },
                    index(indexName: string) {
                      const idxField = storeData.indexes.get(indexName);
                      if (!idxField) throw new Error(`Index not found: ${indexName}`);
                      return {
                        getAll(value: any) {
                          return makeRequest(() => {
                            const out: any[] = [];
                            for (const rec of storeData.records.values()) {
                              if (rec[idxField] === value) {
                                out.push(structuredClone(rec));
                              }
                            }
                            return out;
                          });
                        },
                      };
                    },
                  };
                },
              };
              queueMicrotask(() => {
                queueMicrotask(() => {
                  tx.oncomplete?.({ target: tx });
                });
              });
              return tx;
            },
          };

          req.result = dbHandle;
          if (isNewOrUpgrade) {
            dbEntry.version = version;
            req.onupgradeneeded?.({ target: req });
          }
          req.onsuccess?.({ target: req });
        } catch (err) {
          req.error = err;
          req.onerror?.({ target: req });
        }
      });

      return req;
    },
  };
}

function createServiceWorkerSandbox() {
  const swPath = path.resolve(process.cwd(), 'public/sw.js');
  const swCode = fs.readFileSync(swPath, 'utf8');
  const mockIdb = createMockIndexedDB();
  const listeners = new Map<string, Array<(event: any) => void>>();
  const cacheStorage = new Map<string, Map<string, Response>>();
  const broadcastedMessages: any[] = [];

  const mockCaches = {
    async open(name: string) {
      if (!cacheStorage.has(name)) cacheStorage.set(name, new Map());
      const bucket = cacheStorage.get(name)!;
      return {
        async addAll(urls: string[]) {
          for (const u of urls) {
            bucket.set(u, new Response(`cached:${u}`, { status: 200 }));
          }
        },
        async put(req: string | Request, res: Response) {
          const key = typeof req === 'string' ? req : new URL(req.url).pathname;
          bucket.set(key, res);
        },
      };
    },
    async keys() {
      return Array.from(cacheStorage.keys());
    },
    async delete(key: string) {
      return cacheStorage.delete(key);
    },
    async match(req: string | Request) {
      const key = typeof req === 'string' ? req : new URL(req.url).pathname;
      for (const bucket of cacheStorage.values()) {
        if (bucket.has(key)) return bucket.get(key)!.clone();
      }
      return undefined;
    },
  };

  const sandboxSelf: any = {
    indexedDB: mockIdb,
    caches: mockCaches,
    location: new URL('https://classhub.awkum.edu.pk/sw.js'),
    skipWaiting: () => Promise.resolve(),
    clients: {
      claim: () => Promise.resolve(),
      matchAll: async () => [
        {
          postMessage: (msg: any) => broadcastedMessages.push(msg),
        },
      ],
    },
    addEventListener(type: string, handler: (event: any) => void) {
      const arr = listeners.get(type) || [];
      arr.push(handler);
      listeners.set(type, arr);
    },
    fetch: async () => {
      throw new Error('Simulated offline campus network');
    },
  };

  const context = vm.createContext({
    self: sandboxSelf,
    caches: mockCaches,
    fetch: sandboxSelf.fetch,
    URL,
    Response,
    Request,
    Headers,
    Promise,
    Date,
    Number,
    String,
    Array,
    console,
  });

  vm.runInContext(swCode, context, { filename: 'public/sw.js' });

  const dispatchLifecycle = async (type: 'install' | 'activate') => {
    const handlers = listeners.get(type) || [];
    for (const h of handlers) {
      const waits: Promise<any>[] = [];
      h({
        waitUntil(p: Promise<any>) {
          waits.push(p);
        },
      });
      await Promise.all(waits);
    }
  };

  const sendMessage = async <T = any>(
    type: string,
    payload?: Record<string, any>
  ): Promise<{ ok: boolean; data?: T; error?: string }> => {
    const handlers = listeners.get('message') || [];
    assert.ok(handlers.length > 0, 'SW must register a message listener');

    return new Promise((resolve, reject) => {
      const waits: Promise<any>[] = [];
      let replied = false;
      const port = {
        postMessage(msg: any) {
          replied = true;
          resolve(msg);
        },
      };
      for (const h of handlers) {
        h({
          data: { type, payload },
          ports: [port],
          waitUntil(p: Promise<any>) {
            waits.push(p);
          },
        });
      }
      Promise.all(waits)
        .then(() => {
          if (!replied) reject(new Error(`SW did not reply to message ${type}`));
        })
        .catch(reject);
    });
  };

  const dispatchFetch = async (urlStr: string, mode: 'navigate' | 'cors' = 'cors'): Promise<Response> => {
    const handlers = listeners.get('fetch') || [];
    let responded: Promise<Response> | null = null;
    const req = {
      url: urlStr,
      method: 'GET',
      mode,
    };
    for (const h of handlers) {
      h({
        request: req,
        respondWith(p: Promise<Response> | Response) {
          responded = Promise.resolve(p);
        },
      });
    }
    assert.ok(responded, `SW did not respond to fetch ${urlStr}`);
    return responded;
  };

  const transport: OfflineRpcTransport = {
    send: sendMessage,
  };

  return {
    mockIdb,
    broadcastedMessages,
    dispatchLifecycle,
    sendMessage,
    dispatchFetch,
    transport,
  };
}

const SAMPLE_SCHEDULE: RecurringSchedule = {
  id: 'schedule_bsse_b',
  classId: 'BSSE B',
  semester: 'Fall 2026',
  startDate: '2026-09-01',
  endDate: '2027-01-31',
  status: 'published',
  publishedVersion: 3,
  publishedAt: '2026-11-20T08:00:00.000Z',
  items: [
    {
      id: 'slot-1',
      subjectId: 'pf101',
      subjectCode: 'PF101',
      subjectName: 'Programming Fundamentals',
      teacherName: 'Dr. Kamran',
      teacherUid: 'teacher-1',
      day: 'Mon',
      startTime: '09:00',
      endTime: '10:30',
      room: 'CS Lab 2',
    },
  ],
  activeDays: ['Mon'],
  notes: 'Bring lab manual',
  createdAt: '2026-09-01T00:00:00.000Z',
  updatedAt: '2026-11-20T08:00:00.000Z',
};

const SAMPLE_OVERRIDES: ScheduleOverrideItem[] = [
  {
    id: 'ovr-1',
    classId: 'BSSE B',
    date: '2026-11-23',
    entryId: 'slot-1',
    type: 'rescheduled',
    rescheduledRoom: 'Auditorium 1',
    reason: 'Lab maintenance',
    createdAt: '2026-11-21T06:00:00.000Z',
  },
];

const SAMPLE_ANNOUNCEMENTS: NoticeItem[] = [
  {
    id: 'ann-1',
    title: 'Midterm Date Sheet Published',
    content: 'BSSE Section B midterm exams begin next Monday at 9:00 AM.',
    department: 'Abdul Wali Khan University Mardan',
    date: 'Nov 21, 2026',
    urgent: true,
  },
  {
    id: 'ann-2',
    title: 'Campus Wi-Fi Maintenance Window',
    content: 'Wi-Fi in Garden Campus Block C will undergo maintenance from 1 PM to 3 PM.',
    department: 'Abdul Wali Khan University Mardan',
    date: 'Nov 20, 2026',
    urgent: false,
  },
];

test('SW IndexedDB layer persists Weekly Schedule & Latest Announcements across simulated page refreshes and serves virtual /__sw_cache__ endpoints offline', async () => {
  const sw = createServiceWorkerSandbox();
  await sw.dispatchLifecycle('install');
  await sw.dispatchLifecycle('activate');

  const nowMs = Date.UTC(2026, 10, 21, 10, 30, 0);
  // First "page session" writes live Firestore data into SW IndexedDB
  const sessionOneClient = createOfflineCacheController(sw.transport, () => nowMs);

  const savedSchedule = await sessionOneClient.cacheWeeklySchedule({
    uid: 'student-uid-1',
    classId: 'BSSE B',
    schedule: SAMPLE_SCHEDULE,
    overrides: SAMPLE_OVERRIDES,
  });
  assert.ok(savedSchedule);
  assert.equal(savedSchedule!.cachedAt, nowMs);

  const savedAnnouncements = await sessionOneClient.cacheLatestAnnouncements({
    uid: 'student-uid-1',
    classId: 'BSSE B',
    items: SAMPLE_ANNOUNCEMENTS,
  });
  assert.ok(savedAnnouncements);
  assert.equal(savedAnnouncements!.items.length, 2);

  // Simulate full browser page refresh while OFFLINE (brand new client controller instance!)
  const refreshedOfflineClient = createOfflineCacheController(sw.transport);

  const restoredSchedule = await refreshedOfflineClient.getCachedWeeklySchedule({
    uid: 'student-uid-1',
    classId: 'BSSE B',
  });
  assert.ok(restoredSchedule);
  assert.equal(restoredSchedule!.schedule?.id, 'schedule_bsse_b');
  assert.equal(restoredSchedule!.schedule?.items[0].subjectName, 'Programming Fundamentals');
  assert.equal(restoredSchedule!.overrides.length, 1);
  assert.equal(restoredSchedule!.overrides[0].rescheduledRoom, 'Auditorium 1');

  const restoredAnnouncements = await refreshedOfflineClient.getCachedLatestAnnouncements({
    uid: 'student-uid-1',
    classId: 'BSSE B',
  });
  assert.ok(restoredAnnouncements);
  assert.equal(restoredAnnouncements!.items.length, 2);
  assert.equal(restoredAnnouncements!.items[0].title, 'Midterm Date Sheet Published');

  // Verify virtual SW fetch endpoints return IndexedDB records directly while offline
  const scopeKey = buildOfflineScopeKey('student-uid-1', 'BSSE B');
  const scheduleHttp = await sw.dispatchFetch(
    `https://classhub.awkum.edu.pk/__sw_cache__/weekly-schedule?scopeKey=${encodeURIComponent(scopeKey)}`
  );
  assert.equal(scheduleHttp.status, 200);
  assert.equal(scheduleHttp.headers.get('X-AWKUM-Cache-Source'), 'service-worker-indexeddb');
  const scheduleJson = await scheduleHttp.json();
  assert.equal(scheduleJson.ok, true);
  assert.equal(scheduleJson.data.schedule.items[0].subjectCode, 'PF101');

  const announcementsHttp = await sw.dispatchFetch(
    `https://classhub.awkum.edu.pk/__sw_cache__/announcements?scopeKey=${encodeURIComponent(scopeKey)}`
  );
  assert.equal(announcementsHttp.status, 200);
  const announcementsJson = await announcementsHttp.json();
  assert.equal(announcementsJson.ok, true);
  assert.equal(announcementsJson.data.items.length, 2);

  // Verify offline page refresh navigation serves cached /index.html cleanly
  const navResponse = await sw.dispatchFetch('https://classhub.awkum.edu.pk/schedule', 'navigate');
  assert.equal(navResponse.status, 200);
  assert.equal(await navResponse.text(), 'cached:/index.html');
});

test('SW IndexedDB strictly isolates students/sections, keeps offline session non-privileged, and wipes all stores on logout', async () => {
  const sw = createServiceWorkerSandbox();
  await sw.dispatchLifecycle('install');
  await sw.dispatchLifecycle('activate');

  const client = createOfflineCacheController(sw.transport);

  await client.cacheWeeklySchedule({
    uid: 'student-a',
    classId: 'BSSE A',
    schedule: { ...SAMPLE_SCHEDULE, id: 'schedule_bsse_a', classId: 'BSSE A' },
    overrides: [],
  });
  await client.cacheLatestAnnouncements({
    uid: 'student-a',
    classId: 'BSSE A',
    items: [SAMPLE_ANNOUNCEMENTS[0]],
  });
  await client.cacheOfflineStudentSession({
    uid: 'student-a',
    email: 'student.a@awkum.edu.pk',
    name: 'Ayesha Student',
    className: 'BSSE',
    sectionName: 'A',
    assignedClass: 'BSSE A',
    academicSession: 'Fall 2026',
  });

  // Different student cannot read Student A's cached schedule, announcements, or offline session
  assert.equal(await client.getCachedWeeklySchedule({ uid: 'student-b', classId: 'BSSE A' }), null);
  assert.equal(await client.getCachedLatestAnnouncements({ uid: 'student-b', classId: 'BSSE A' }), null);
  assert.equal(await client.getCachedOfflineStudentSession('student-b'), null);

  // Matching student reads read-only session metadata (zero admin/CR privilege fields stored)
  const restoredSession = await client.getCachedOfflineStudentSession('student-a');
  assert.ok(restoredSession);
  assert.equal(restoredSession!.uid, 'student-a');
  assert.equal((restoredSession as any).isCR, undefined);
  assert.equal((restoredSession as any).role, undefined);

  // Logout wipes all IndexedDB object stores
  await client.clearOfflineCache();
  assert.equal(await client.getCachedWeeklySchedule({ uid: 'student-a', classId: 'BSSE A' }), null);
  assert.equal(await client.getCachedLatestAnnouncements({ uid: 'student-a', classId: 'BSSE A' }), null);
  assert.equal(await client.getCachedOfflineStudentSession('student-a'), null);
});

test('Offline sanitization helpers, scheduleService offline guard, App.tsx logout cleanup & manifest compliance', () => {
  assert.equal(buildOfflineScopeKey('uid-1', 'BSSE  Section B'), 'uid-1::bsse_section_b');
  assert.equal(sanitizeCachedSchedulePayload(null), null);
  assert.equal(sanitizeCachedOverridesPayload(undefined).length, 0);
  assert.equal(sanitizeCachedAnnouncementsPayload(SAMPLE_ANNOUNCEMENTS).length, 2);
  assert.ok(formatCachedTimestamp(Date.now()).length > 0);

  const scheduleServiceSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/lib/scheduleService.ts'), 'utf8');
  assert.ok(scheduleServiceSrc.includes('navigator.onLine !== false'));

  const appSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/App.tsx'), 'utf8');
  assert.ok(appSrc.includes('clearOfflineCacheInSW'));
  assert.ok(appSrc.includes('cacheWeeklyScheduleInSW'));
  assert.ok(appSrc.includes('cacheLatestAnnouncementsInSW'));
  assert.ok(appSrc.includes('<OfflineBanner'));

  const manifestJson = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'public/manifest.json'), 'utf8'));
  const maskableIcon = manifestJson.icons.find((i: any) => i.src === '/pwa-maskable-512x512.png');
  assert.equal(maskableIcon?.purpose, 'maskable');
});
