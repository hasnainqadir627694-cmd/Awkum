import type { NoticeItem } from '../data/portalData';
import type { RecurringSchedule, ScheduleOverrideItem } from './scheduleEngine';

export const OFFLINE_DB_NAME = 'awkum-classhub-offline-db';
export const OFFLINE_DB_VERSION = 1;
export const STORE_WEEKLY_SCHEDULES = 'weeklySchedules';
export const STORE_ANNOUNCEMENTS = 'announcements';
export const STORE_OFFLINE_META = 'offlineMeta';

export interface CachedWeeklyScheduleRecord {
  scopeKey: string;
  uid: string;
  classId: string;
  schedule: RecurringSchedule | null;
  overrides: ScheduleOverrideItem[];
  cachedAt: number;
}

export interface CachedAnnouncementsRecord {
  scopeKey: string;
  uid: string;
  classId: string;
  items: NoticeItem[];
  cachedAt: number;
}

/**
 * Strictly non-privileged read-only display metadata for restoring the Student Portal
 * cleanly after an offline page refresh. Never stores admin/teacher/CR write privileges.
 */
export interface CachedOfflineStudentSession {
  key: 'lastStudentSession';
  uid: string;
  email: string;
  name: string;
  studentId?: string;
  department?: string;
  semester?: string;
  assignedClass?: string;
  classId?: string;
  className?: string;
  sectionId?: string;
  sectionName?: string;
  academicSession?: string;
  cachedAt: number;
}

export interface OfflineRpcTransport {
  send: <T = any>(type: string, payload?: Record<string, any>) => Promise<{ ok: boolean; data?: T; error?: string }>;
}

/**
 * Builds a deterministic per-student, per-class scope key so cached schedules and
 * announcements never leak across accounts or sections on shared campus devices.
 */
export function buildOfflineScopeKey(uid: string, classId?: string | null): string {
  const cleanUid = String(uid || '').trim();
  const cleanClass = String(classId || 'default')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '') || 'default';
  return `${cleanUid}::${cleanClass}`;
}

export function sanitizeCachedSchedulePayload(
  schedule: RecurringSchedule | null
): RecurringSchedule | null {
  if (!schedule || typeof schedule !== 'object' || !Array.isArray(schedule.items)) {
    return null;
  }
  return {
    id: String(schedule.id || ''),
    classId: String(schedule.classId || ''),
    semester: String(schedule.semester || ''),
    startDate: String(schedule.startDate || ''),
    endDate: String(schedule.endDate || ''),
    status: schedule.status === 'draft' ? 'draft' : 'published',
    publishedVersion: Number(schedule.publishedVersion || 1),
    publishedAt: schedule.publishedAt ? String(schedule.publishedAt) : undefined,
    publishedBy: schedule.publishedBy
      ? {
          uid: String(schedule.publishedBy.uid || ''),
          email: String(schedule.publishedBy.email || ''),
          name: String(schedule.publishedBy.name || ''),
        }
      : undefined,
    items: schedule.items.map((item) => ({
      id: String(item.id || ''),
      subjectId: String(item.subjectId || ''),
      subjectCode: String(item.subjectCode || ''),
      subjectName: String(item.subjectName || ''),
      teacherName: String(item.teacherName || 'Faculty Instructor'),
      teacherUid: item.teacherUid ? String(item.teacherUid) : undefined,
      teacherEmail: item.teacherEmail ? String(item.teacherEmail) : undefined,
      day: item.day,
      startTime: String(item.startTime || ''),
      endTime: String(item.endTime || ''),
      room: String(item.room || 'Department Lecture Hall'),
    })),
    activeDays: Array.isArray(schedule.activeDays) ? [...schedule.activeDays] : [],
    notes: schedule.notes ? String(schedule.notes) : '',
    createdAt: String(schedule.createdAt || ''),
    updatedAt: String(schedule.updatedAt || ''),
  };
}

export function sanitizeCachedOverridesPayload(
  overrides: ScheduleOverrideItem[] | null | undefined
): ScheduleOverrideItem[] {
  if (!Array.isArray(overrides)) return [];
  return overrides.map((o) => ({
    id: String(o.id || ''),
    classId: String(o.classId || ''),
    date: String(o.date || ''),
    entryId: String(o.entryId || ''),
    type: o.type,
    rescheduledStartTime: o.rescheduledStartTime ? String(o.rescheduledStartTime) : undefined,
    rescheduledEndTime: o.rescheduledEndTime ? String(o.rescheduledEndTime) : undefined,
    rescheduledRoom: o.rescheduledRoom ? String(o.rescheduledRoom) : undefined,
    rescheduledTeacher: o.rescheduledTeacher ? String(o.rescheduledTeacher) : undefined,
    reason: o.reason ? String(o.reason) : undefined,
    createdAt: String(o.createdAt || ''),
    createdBy: o.createdBy ? String(o.createdBy) : undefined,
  }));
}

export function sanitizeCachedAnnouncementsPayload(items: NoticeItem[] | null | undefined): NoticeItem[] {
  if (!Array.isArray(items)) return [];
  return items.map((item) => ({
    id: String(item.id || ''),
    title: String(item.title || 'Official University Notice'),
    content: String(item.content || ''),
    department: String(item.department || 'Abdul Wali Khan University Mardan'),
    date: String(item.date || 'Recent'),
    urgent: Boolean(item.urgent),
  }));
}

export function formatCachedTimestamp(cachedAt: number | null | undefined): string {
  if (!cachedAt || !Number.isFinite(cachedAt)) return '';
  try {
    const date = new Date(cachedAt);
    const now = new Date();
    const isSameDay =
      date.getFullYear() === now.getFullYear() &&
      date.getMonth() === now.getMonth() &&
      date.getDate() === now.getDate();

    const timeText = date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    if (isSameDay) {
      return `Today, ${timeText}`;
    }
    const dayText = date.toLocaleDateString([], { month: 'short', day: 'numeric' });
    return `${dayText}, ${timeText}`;
  } catch {
    return '';
  }
}

// ---------------------------------------------------------------------------
// Direct IndexedDB fallback targeting the EXACT same database as public/sw.js
// (used seamlessly if the SW has not yet claimed the very first page load).
// ---------------------------------------------------------------------------
let directDbPromise: Promise<IDBDatabase> | null = null;

function openDirectOfflineDb(): Promise<IDBDatabase> {
  if (typeof indexedDB === 'undefined') {
    return Promise.reject(new Error('IndexedDB is unavailable in this environment.'));
  }
  if (directDbPromise) return directDbPromise;
  directDbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(OFFLINE_DB_NAME, OFFLINE_DB_VERSION);
    req.onupgradeneeded = (event) => {
      const db = (event.target as IDBOpenDBRequest).result;
      if (!db.objectStoreNames.contains(STORE_WEEKLY_SCHEDULES)) {
        const s = db.createObjectStore(STORE_WEEKLY_SCHEDULES, { keyPath: 'scopeKey' });
        s.createIndex('byUid', 'uid', { unique: false });
        s.createIndex('byCachedAt', 'cachedAt', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_ANNOUNCEMENTS)) {
        const a = db.createObjectStore(STORE_ANNOUNCEMENTS, { keyPath: 'scopeKey' });
        a.createIndex('byUid', 'uid', { unique: false });
        a.createIndex('byCachedAt', 'cachedAt', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_OFFLINE_META)) {
        db.createObjectStore(STORE_OFFLINE_META, { keyPath: 'key' });
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => {
        db.close();
        directDbPromise = null;
      };
      resolve(db);
    };
    req.onerror = () => {
      directDbPromise = null;
      reject(req.error || new Error('Failed to open direct IndexedDB'));
    };
  });
  return directDbPromise;
}

async function directIdbPut<T>(storeName: string, record: T): Promise<T> {
  const db = await openDirectOfflineDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite');
    tx.objectStore(storeName).put(record);
    tx.oncomplete = () => resolve(record);
    tx.onerror = () => reject(tx.error || new Error(`Direct IDB write failed for ${storeName}`));
  });
}

async function directIdbGet<T>(storeName: string, key: string): Promise<T | null> {
  const db = await openDirectOfflineDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readonly');
    const req = tx.objectStore(storeName).get(key);
    req.onsuccess = () => resolve((req.result as T) || null);
    req.onerror = () => reject(req.error || new Error(`Direct IDB read failed for ${storeName}`));
  });
}

async function directIdbGetLatestByUid<T extends { cachedAt?: number }>(
  storeName: string,
  uid: string
): Promise<T | null> {
  if (!uid) return null;
  const db = await openDirectOfflineDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readonly');
    const store = tx.objectStore(storeName);
    if (!store.indexNames.contains('byUid')) {
      resolve(null);
      return;
    }
    const req = store.index('byUid').getAll(uid);
    req.onsuccess = () => {
      const items = Array.isArray(req.result) ? (req.result as T[]) : [];
      if (items.length === 0) {
        resolve(null);
        return;
      }
      items.sort((a, b) => Number(b.cachedAt || 0) - Number(a.cachedAt || 0));
      resolve(items[0]);
    };
    req.onerror = () => reject(req.error || new Error(`Direct IDB query failed for ${storeName}`));
  });
}

async function directIdbClearAll(): Promise<void> {
  const db = await openDirectOfflineDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(
      [STORE_WEEKLY_SCHEDULES, STORE_ANNOUNCEMENTS, STORE_OFFLINE_META],
      'readwrite'
    );
    tx.objectStore(STORE_WEEKLY_SCHEDULES).clear();
    tx.objectStore(STORE_ANNOUNCEMENTS).clear();
    tx.objectStore(STORE_OFFLINE_META).clear();
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('Direct IDB clear failed'));
  });
}

// ---------------------------------------------------------------------------
// Primary Service Worker MessageChannel RPC Transport
// ---------------------------------------------------------------------------
async function getActiveServiceWorker(): Promise<ServiceWorker | null> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
    return null;
  }
  if (navigator.serviceWorker.controller) {
    return navigator.serviceWorker.controller;
  }
  try {
    const registration = await Promise.race([
      navigator.serviceWorker.ready,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 1200)),
    ]);
    return registration?.active || null;
  } catch {
    return null;
  }
}

async function sendToServiceWorker<T = any>(
  type: string,
  payload?: Record<string, any>,
  timeoutMs = 2500
): Promise<{ ok: boolean; data?: T; error?: string } | null> {
  const worker = await getActiveServiceWorker();
  if (!worker || typeof MessageChannel === 'undefined') {
    return null;
  }

  return new Promise((resolve) => {
    const channel = new MessageChannel();
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve(null);
      }
    }, timeoutMs);

    channel.port1.onmessage = (event) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve(event.data || { ok: false, error: 'Empty response from Service Worker' });
      }
    };

    try {
      worker.postMessage({ type, payload }, [channel.port2]);
    } catch {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve(null);
      }
    }
  });
}

/**
 * Injectable controller factory used by both runtime browser execution and automated tests.
 */
export function createOfflineCacheController(transport?: OfflineRpcTransport, nowFn: () => number = () => Date.now()) {
  const invoke = async <T = any>(
    type: string,
    payload: Record<string, any> | undefined,
    fallback: () => Promise<T>
  ): Promise<T> => {
    if (transport) {
      const res = await transport.send<T>(type, payload);
      if (res && res.ok) {
        return res.data as T;
      }
      throw new Error(res?.error || `Offline cache transport failed for ${type}`);
    }

    const swRes = await sendToServiceWorker<T>(type, payload);
    if (swRes && swRes.ok) {
      return swRes.data as T;
    }

    return fallback();
  };

  return {
    async cacheWeeklySchedule(params: {
      uid: string;
      classId: string;
      schedule: RecurringSchedule | null;
      overrides?: ScheduleOverrideItem[];
    }): Promise<CachedWeeklyScheduleRecord | null> {
      if (!params.uid || !params.classId) return null;
      const scopeKey = buildOfflineScopeKey(params.uid, params.classId);
      const record: CachedWeeklyScheduleRecord = {
        scopeKey,
        uid: params.uid.trim(),
        classId: params.classId.trim(),
        schedule: sanitizeCachedSchedulePayload(params.schedule),
        overrides: sanitizeCachedOverridesPayload(params.overrides),
        cachedAt: nowFn(),
      };
      try {
        return await invoke<CachedWeeklyScheduleRecord>(
          'CACHE_WEEKLY_SCHEDULE',
          record,
          () => directIdbPut(STORE_WEEKLY_SCHEDULES, record)
        );
      } catch {
        return null;
      }
    },

    async getCachedWeeklySchedule(params: {
      uid: string;
      classId?: string | null;
    }): Promise<CachedWeeklyScheduleRecord | null> {
      if (!params.uid) return null;
      const scopeKey = params.classId ? buildOfflineScopeKey(params.uid, params.classId) : '';
      try {
        return await invoke<CachedWeeklyScheduleRecord | null>(
          'GET_WEEKLY_SCHEDULE',
          { scopeKey, uid: params.uid.trim() },
          async () => {
            const exact = scopeKey
              ? await directIdbGet<CachedWeeklyScheduleRecord>(STORE_WEEKLY_SCHEDULES, scopeKey)
              : null;
            if (exact) return exact;
            return directIdbGetLatestByUid<CachedWeeklyScheduleRecord>(
              STORE_WEEKLY_SCHEDULES,
              params.uid.trim()
            );
          }
        );
      } catch {
        return null;
      }
    },

    async cacheLatestAnnouncements(params: {
      uid: string;
      classId?: string | null;
      items: NoticeItem[];
    }): Promise<CachedAnnouncementsRecord | null> {
      if (!params.uid) return null;
      const cleanClassId = String(params.classId || 'default').trim();
      const scopeKey = buildOfflineScopeKey(params.uid, cleanClassId);
      const record: CachedAnnouncementsRecord = {
        scopeKey,
        uid: params.uid.trim(),
        classId: cleanClassId,
        items: sanitizeCachedAnnouncementsPayload(params.items),
        cachedAt: nowFn(),
      };
      try {
        return await invoke<CachedAnnouncementsRecord>(
          'CACHE_ANNOUNCEMENTS',
          record,
          () => directIdbPut(STORE_ANNOUNCEMENTS, record)
        );
      } catch {
        return null;
      }
    },

    async getCachedLatestAnnouncements(params: {
      uid: string;
      classId?: string | null;
    }): Promise<CachedAnnouncementsRecord | null> {
      if (!params.uid) return null;
      const scopeKey = params.classId ? buildOfflineScopeKey(params.uid, params.classId) : '';
      try {
        return await invoke<CachedAnnouncementsRecord | null>(
          'GET_ANNOUNCEMENTS',
          { scopeKey, uid: params.uid.trim() },
          async () => {
            const exact = scopeKey
              ? await directIdbGet<CachedAnnouncementsRecord>(STORE_ANNOUNCEMENTS, scopeKey)
              : null;
            if (exact) return exact;
            return directIdbGetLatestByUid<CachedAnnouncementsRecord>(
              STORE_ANNOUNCEMENTS,
              params.uid.trim()
            );
          }
        );
      } catch {
        return null;
      }
    },

    async cacheOfflineStudentSession(
      session: Omit<CachedOfflineStudentSession, 'key' | 'cachedAt'>
    ): Promise<CachedOfflineStudentSession | null> {
      if (!session.uid || !session.email) return null;
      const record: CachedOfflineStudentSession = {
        key: 'lastStudentSession',
        uid: String(session.uid).trim(),
        email: String(session.email).trim().toLowerCase(),
        name: String(session.name || 'Student').trim(),
        studentId: session.studentId ? String(session.studentId).trim() : '',
        department: session.department ? String(session.department).trim() : '',
        semester: session.semester ? String(session.semester).trim() : '',
        assignedClass: session.assignedClass ? String(session.assignedClass).trim() : '',
        classId: session.classId ? String(session.classId).trim() : '',
        className: session.className ? String(session.className).trim() : '',
        sectionId: session.sectionId ? String(session.sectionId).trim() : '',
        sectionName: session.sectionName ? String(session.sectionName).trim() : '',
        academicSession: session.academicSession ? String(session.academicSession).trim() : '',
        cachedAt: nowFn(),
      };
      try {
        return await invoke<CachedOfflineStudentSession>(
          'CACHE_OFFLINE_SESSION',
          record,
          () => directIdbPut(STORE_OFFLINE_META, record)
        );
      } catch {
        return null;
      }
    },

    async getCachedOfflineStudentSession(
      expectedUid?: string | null
    ): Promise<CachedOfflineStudentSession | null> {
      try {
        const record = await invoke<CachedOfflineStudentSession | null>(
          'GET_OFFLINE_SESSION',
          {},
          () => directIdbGet<CachedOfflineStudentSession>(STORE_OFFLINE_META, 'lastStudentSession')
        );
        if (!record) return null;
        if (expectedUid && record.uid !== expectedUid.trim()) {
          return null;
        }
        return record;
      } catch {
        return null;
      }
    },

    async clearOfflineCache(): Promise<void> {
      try {
        await invoke<void>('CLEAR_OFFLINE_CACHE', {}, () => directIdbClearAll());
      } catch {
        // Also best-effort direct clear so logout always purges local device cache
        await directIdbClearAll().catch(() => {});
      }
    },
  };
}

const defaultOfflineCache = createOfflineCacheController();

export const cacheWeeklyScheduleInSW = defaultOfflineCache.cacheWeeklySchedule;
export const getCachedWeeklyScheduleFromSW = defaultOfflineCache.getCachedWeeklySchedule;
export const cacheLatestAnnouncementsInSW = defaultOfflineCache.cacheLatestAnnouncements;
export const getCachedLatestAnnouncementsFromSW = defaultOfflineCache.getCachedLatestAnnouncements;
export const cacheOfflineStudentSessionInSW = defaultOfflineCache.cacheOfflineStudentSession;
export const getCachedOfflineStudentSessionFromSW = defaultOfflineCache.getCachedOfflineStudentSession;
export const clearOfflineCacheInSW = defaultOfflineCache.clearOfflineCache;
