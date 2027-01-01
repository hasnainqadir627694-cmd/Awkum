import { apiFetch as fetch } from './apiFetch';
import type { RecurringSchedule, ScheduleOverrideItem } from './scheduleEngine';
import type { ProfileImageMetadata } from '../data/adminData';
import type { AssignmentItem } from '../data/portalData';

export const OFFLINE_DB_NAME = 'awkum-classhub-offline-db';
export const OFFLINE_DB_VERSION = 2;
export const NOTES_CACHE_NAME = 'awkum-classhub-notes-v1';
export const OFFLINE_NOTES_MAX_BYTES = 100 * 1024 * 1024; // 100 MB
export const STORE_WEEKLY_SCHEDULES = 'weeklySchedules';
export const STORE_PENDING_ASSIGNMENTS = 'pendingAssignments';
export const STORE_DOWNLOADED_NOTES = 'downloadedNotes';
export const STORE_OFFLINE_META = 'offlineMeta';

export interface CachedWeeklyScheduleRecord {
  scopeKey: string;
  uid: string;
  classId: string;
  schedule: RecurringSchedule | null;
  overrides: ScheduleOverrideItem[];
  cachedAt: number;
}

export interface CachedPendingAssignmentsRecord {
  scopeKey: string;
  uid: string;
  classId: string;
  assignments: AssignmentItem[];
  cachedAt: number;
}

export interface CachedOfflineNoteRecord {
  noteKey: string;
  uid: string;
  docId: string;
  subjectId: string;
  subjectName: string;
  title: string;
  fileName: string;
  fileType: string;
  fileUrl: string;
  cacheUrl: string;
  contentType: string;
  fileSizeBytes: number;
  sourceType: 'document' | 'assignment_attachment';
  pinnedOffline: boolean;
  cachedAt: number;
  lastAccessedAt: number;
}

export interface OfflineNotesUsageSummary {
  entries: CachedOfflineNoteRecord[];
  usedBytes: number;
  maxBytes: number;
  count: number;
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
  profileImage?: ProfileImageMetadata | null;
  cachedAt: number;
}

export interface OfflineRpcTransport {
  send: <T = any>(type: string, payload?: Record<string, any>) => Promise<{ ok: boolean; data?: T; error?: string }>;
}

/**
 * Builds a deterministic per-student, per-class scope key so cached schedules
 * and assignments never leak across accounts or sections on shared campus devices.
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

export function buildOfflineNoteKey(uid: string, docId: string): string {
  return `${String(uid || '').trim()}::${String(docId || '').trim()}`;
}

export function buildVirtualNoteCacheUrl(uid: string, docId: string): string {
  const origin =
    typeof window !== 'undefined' && window.location?.origin
      ? window.location.origin
      : 'https://classhub.awkum.edu.pk';
  const safeUid = encodeURIComponent(String(uid || '').trim());
  const safeDocId = encodeURIComponent(String(docId || '').trim());
  return `${origin}/__sw_cache__/note-file?uid=${safeUid}&docId=${safeDocId}`;
}

export function isApprovedStudyMaterialUrl(rawUrl: string): boolean {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
  try {
    const origin =
      typeof window !== 'undefined' && window.location?.origin
        ? window.location.origin
        : 'https://classhub.awkum.edu.pk';
    const parsed = new URL(rawUrl, origin);
    if (parsed.origin === origin) {
      if (
        parsed.pathname.startsWith('/api/admin') ||
        parsed.pathname.startsWith('/api/auth') ||
        parsed.pathname.startsWith('/api/profile-image')
      ) {
        return false;
      }
      return true;
    }
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return (
      host === 'res.cloudinary.com' ||
      host.endsWith('.cloudinary.com') ||
      host === 'firebasestorage.googleapis.com' ||
      host === 'storage.googleapis.com'
    );
  } catch {
    return false;
  }
}

/**
 * Pure LRU eviction planner:
 * - Rejects files larger than the total 100 MB budget.
 * - Evicts unpinned auto-cached entries oldest-first before touching user-pinned notes.
 */
export function planOfflineNoteEvictions<
  T extends { noteKey: string; fileSizeBytes: number; pinnedOffline?: boolean; lastAccessedAt?: number; cachedAt?: number }
>(
  existingEntries: T[],
  incomingBytes: number,
  incomingNoteKey: string,
  maxBytes: number = OFFLINE_NOTES_MAX_BYTES
): { allowed: boolean; evict: T[]; projectedTotalBytes: number } {
  const safeIncoming = Math.max(0, Number(incomingBytes || 0));
  if (safeIncoming > maxBytes) {
    return { allowed: false, evict: [], projectedTotalBytes: 0 };
  }

  const others = existingEntries.filter((e) => e.noteKey !== incomingNoteKey);
  let total = others.reduce((sum, item) => sum + Math.max(0, Number(item.fileSizeBytes || 0)), 0);

  if (total + safeIncoming <= maxBytes) {
    return { allowed: true, evict: [], projectedTotalBytes: total + safeIncoming };
  }

  const ordered = [...others].sort((a, b) => {
    const pinA = a.pinnedOffline ? 1 : 0;
    const pinB = b.pinnedOffline ? 1 : 0;
    if (pinA !== pinB) return pinA - pinB;
    return Number(a.lastAccessedAt || a.cachedAt || 0) - Number(b.lastAccessedAt || b.cachedAt || 0);
  });

  const evict: T[] = [];
  for (const candidate of ordered) {
    if (total + safeIncoming <= maxBytes) break;
    evict.push(candidate);
    total -= Math.max(0, Number(candidate.fileSizeBytes || 0));
  }

  return {
    allowed: total + safeIncoming <= maxBytes,
    evict,
    projectedTotalBytes: total + safeIncoming,
  };
}

export function formatBytesCompact(bytes: number): string {
  const safe = Math.max(0, Number(bytes || 0));
  if (safe < 1024) return `${safe} B`;
  if (safe < 1024 * 1024) return `${(safe / 1024).toFixed(1)} KB`;
  return `${(safe / (1024 * 1024)).toFixed(1)} MB`;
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

export function sanitizeCachedAssignmentsPayload(
  assignments: AssignmentItem[] | null | undefined
): AssignmentItem[] {
  if (!Array.isArray(assignments)) return [];
  return assignments.slice(0, 100).map((item) => ({
    ...item,
    id: String(item.id || ''),
    subjectId: String(item.subjectId || ''),
    subjectName: String(item.subjectName || ''),
    teacher: String(item.teacher || 'Faculty'),
    title: String(item.title || 'Assignment'),
    questionPreview: String(item.questionPreview || ''),
    fullInstructions: String(item.fullInstructions || ''),
    dueDate: String(item.dueDate || ''),
    dueTime: String(item.dueTime || ''),
    status: item.status || 'todo',
    totalMarks: Number(item.totalMarks || 0),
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

let persistentStorageAttempted = false;
/**
 * Requests durable browser storage (`navigator.storage.persist()`) so desktop Chrome/Edge/Safari
 * does not evict CacheStorage app shells or IndexedDB data when PC disk space fluctuates.
 */
export async function requestPersistentOfflineStorage(): Promise<boolean> {
  if (typeof navigator === 'undefined') return false;
  try {
    const storageApi = (navigator as unknown as {
      storage?: {
        persisted?: () => Promise<boolean>;
        persist?: () => Promise<boolean>;
      };
    }).storage;
    if (!storageApi || typeof storageApi.persist !== 'function') {
      return false;
    }
    if (typeof storageApi.persisted === 'function') {
      const alreadyPersisted = await storageApi.persisted().catch(() => false);
      if (alreadyPersisted) return true;
    }
    if (persistentStorageAttempted) return false;
    persistentStorageAttempted = true;
    return await storageApi.persist().catch(() => false);
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Direct IndexedDB + CacheStorage fallback targeting the EXACT same database &
// bucket as public/sw.js (used seamlessly if SW has not yet claimed first load).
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
      if (!db.objectStoreNames.contains(STORE_PENDING_ASSIGNMENTS)) {
        const a = db.createObjectStore(STORE_PENDING_ASSIGNMENTS, { keyPath: 'scopeKey' });
        a.createIndex('byUid', 'uid', { unique: false });
        a.createIndex('byCachedAt', 'cachedAt', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_DOWNLOADED_NOTES)) {
        const n = db.createObjectStore(STORE_DOWNLOADED_NOTES, { keyPath: 'noteKey' });
        n.createIndex('byUid', 'uid', { unique: false });
        n.createIndex('byCachedAt', 'cachedAt', { unique: false });
        n.createIndex('byLastAccessedAt', 'lastAccessedAt', { unique: false });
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

async function directIdbDelete(storeName: string, key: string): Promise<void> {
  const db = await openDirectOfflineDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite');
    tx.objectStore(storeName).delete(key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error(`Direct IDB delete failed for ${storeName}`));
  });
}

async function directIdbGetAll<T>(storeName: string): Promise<T[]> {
  const db = await openDirectOfflineDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readonly');
    const req = tx.objectStore(storeName).getAll();
    req.onsuccess = () => resolve(Array.isArray(req.result) ? (req.result as T[]) : []);
    req.onerror = () => reject(req.error || new Error(`Direct IDB list failed for ${storeName}`));
  });
}

async function directIdbGetAllByUid<T>(storeName: string, uid: string): Promise<T[]> {
  if (!uid) return [];
  const db = await openDirectOfflineDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readonly');
    const store = tx.objectStore(storeName);
    if (!store.indexNames.contains('byUid')) {
      resolve([]);
      return;
    }
    const req = store.index('byUid').getAll(uid);
    req.onsuccess = () => resolve(Array.isArray(req.result) ? (req.result as T[]) : []);
    req.onerror = () => reject(req.error || new Error(`Direct IDB query failed for ${storeName}`));
  });
}

async function directIdbGetLatestByUid<T extends { cachedAt?: number }>(
  storeName: string,
  uid: string
): Promise<T | null> {
  const items = await directIdbGetAllByUid<T>(storeName, uid);
  if (items.length === 0) return null;
  items.sort((a, b) => Number(b.cachedAt || 0) - Number(a.cachedAt || 0));
  return items[0];
}

async function directComputeNotesSummary(uid: string): Promise<OfflineNotesUsageSummary> {
  const entries = await directIdbGetAllByUid<CachedOfflineNoteRecord>(STORE_DOWNLOADED_NOTES, uid);
  const usedBytes = entries.reduce((sum, item) => sum + Math.max(0, Number(item.fileSizeBytes || 0)), 0);
  entries.sort(
    (a, b) => Number(b.lastAccessedAt || b.cachedAt || 0) - Number(a.lastAccessedAt || a.cachedAt || 0)
  );
  return {
    entries,
    usedBytes,
    maxBytes: OFFLINE_NOTES_MAX_BYTES,
    count: entries.length,
  };
}

async function directSaveNoteForOffline(
  payload: {
    uid: string;
    docId: string;
    fileUrl: string;
    fileName?: string;
    fileType?: string;
    subjectId?: string;
    subjectName?: string;
    title?: string;
    sourceType?: 'document' | 'assignment_attachment';
    pinnedOffline?: boolean;
    estimatedBytes?: number;
  },
  nowFn: () => number
): Promise<{ record: CachedOfflineNoteRecord; stats: OfflineNotesUsageSummary }> {
  const uid = String(payload.uid || '').trim();
  const docId = String(payload.docId || '').trim();
  const fileUrl = String(payload.fileUrl || '').trim();
  if (!uid || !docId || !fileUrl) {
    throw new Error('Missing file metadata for offline saving.');
  }
  if (!isApprovedStudyMaterialUrl(fileUrl)) {
    throw new Error('This file source cannot be cached offline.');
  }
  if (typeof caches === 'undefined') {
    throw new Error('Offline file cache storage is unavailable in this browser.');
  }

  const res = await fetch(fileUrl, { mode: 'cors', credentials: 'omit' });
  if (!res || !res.ok) {
    throw new Error(`Unable to download study file (HTTP ${res?.status || 'network'}).`);
  }

  const blob = await res.clone().blob();
  const actualBytes = blob.size || Math.max(0, Number(payload.estimatedBytes || 0));
  const noteKey = buildOfflineNoteKey(uid, docId);
  const cacheUrl = buildVirtualNoteCacheUrl(uid, docId);
  const existing = await directIdbGet<CachedOfflineNoteRecord>(STORE_DOWNLOADED_NOTES, noteKey);

  const allEntries = await directIdbGetAll<CachedOfflineNoteRecord>(STORE_DOWNLOADED_NOTES);
  const evictionPlan = planOfflineNoteEvictions(allEntries, actualBytes, noteKey, OFFLINE_NOTES_MAX_BYTES);
  if (!evictionPlan.allowed) {
    throw new Error('File exceeds the 100 MB offline cache limit.');
  }

  const notesCache = await caches.open(NOTES_CACHE_NAME);
  for (const victim of evictionPlan.evict) {
    await directIdbDelete(STORE_DOWNLOADED_NOTES, victim.noteKey).catch(() => {});
    if (victim.cacheUrl) {
      await notesCache.delete(victim.cacheUrl).catch(() => {});
    }
  }

  const rawContentType = (res.headers.get('Content-Type') || blob.type || '').split(';')[0].trim().toLowerCase();
  const { inferMimeTypeFromFileName } = await import('./documentFiles');
  const contentType =
    !rawContentType || rawContentType === 'application/octet-stream'
      ? inferMimeTypeFromFileName(payload.fileName, payload.fileType, rawContentType)
      : rawContentType;
  const typedBlob = blob.type === contentType ? blob : new Blob([blob], { type: contentType });
  const headers = new Headers();
  headers.set('Content-Type', contentType);
  headers.set('Content-Length', String(typedBlob.size));
  headers.set('Cache-Control', 'private, max-age=31536000');

  await notesCache.put(cacheUrl, new Response(typedBlob, { status: 200, headers }));

  const now = nowFn();
  const record: CachedOfflineNoteRecord = {
    noteKey,
    uid,
    docId,
    subjectId: String(payload.subjectId || ''),
    subjectName: String(payload.subjectName || ''),
    title: String(payload.title || 'Course Material'),
    fileName: String(payload.fileName || ''),
    fileType: String(payload.fileType || 'pdf'),
    fileUrl,
    cacheUrl,
    contentType,
    fileSizeBytes: actualBytes,
    sourceType: payload.sourceType === 'assignment_attachment' ? 'assignment_attachment' : 'document',
    pinnedOffline:
      typeof payload.pinnedOffline === 'boolean'
        ? payload.pinnedOffline
        : Boolean(existing?.pinnedOffline),
    cachedAt: existing?.cachedAt || now,
    lastAccessedAt: now,
  };

  await directIdbPut(STORE_DOWNLOADED_NOTES, record);
  const stats = await directComputeNotesSummary(uid);
  return { record, stats };
}

async function directIdbClearAll(): Promise<void> {
  if (typeof caches !== 'undefined') {
    await caches.delete(NOTES_CACHE_NAME).catch(() => {});
  }
  const db = await openDirectOfflineDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(
      [STORE_WEEKLY_SCHEDULES, STORE_PENDING_ASSIGNMENTS, STORE_DOWNLOADED_NOTES, STORE_OFFLINE_META],
      'readwrite'
    );
    tx.objectStore(STORE_WEEKLY_SCHEDULES).clear();
    tx.objectStore(STORE_PENDING_ASSIGNMENTS).clear();
    tx.objectStore(STORE_DOWNLOADED_NOTES).clear();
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
  timeoutMs = 15000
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
    fallback: () => Promise<T>,
    timeoutMs = 2500
  ): Promise<T> => {
    if (transport) {
      const res = await transport.send<T>(type, payload);
      if (res && res.ok) {
        return res.data as T;
      }
      throw new Error(res?.error || `Offline cache transport failed for ${type}`);
    }

    const swRes = await sendToServiceWorker<T>(type, payload, timeoutMs);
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
      const requestedClassId = String(params.classId || '').trim();
      const scopeKey = requestedClassId ? buildOfflineScopeKey(params.uid, requestedClassId) : '';
      try {
        return await invoke<CachedWeeklyScheduleRecord | null>(
          'GET_WEEKLY_SCHEDULE',
          { scopeKey, uid: params.uid.trim(), classId: requestedClassId },
          async () => {
            const exact = scopeKey
              ? await directIdbGet<CachedWeeklyScheduleRecord>(STORE_WEEKLY_SCHEDULES, scopeKey)
              : null;
            if (exact) return exact;
            if (requestedClassId) return null;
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

    async cachePendingAssignments(params: {
      uid: string;
      classId: string;
      assignments: AssignmentItem[];
    }): Promise<CachedPendingAssignmentsRecord | null> {
      if (!params.uid || !params.classId) return null;
      const scopeKey = buildOfflineScopeKey(params.uid, params.classId);
      const record: CachedPendingAssignmentsRecord = {
        scopeKey,
        uid: params.uid.trim(),
        classId: params.classId.trim(),
        assignments: sanitizeCachedAssignmentsPayload(params.assignments),
        cachedAt: nowFn(),
      };
      try {
        return await invoke<CachedPendingAssignmentsRecord>(
          'CACHE_PENDING_ASSIGNMENTS',
          record,
          () => directIdbPut(STORE_PENDING_ASSIGNMENTS, record)
        );
      } catch {
        return null;
      }
    },

    async getCachedPendingAssignments(params: {
      uid: string;
      classId?: string | null;
    }): Promise<CachedPendingAssignmentsRecord | null> {
      if (!params.uid) return null;
      const requestedClassId = String(params.classId || '').trim();
      const scopeKey = requestedClassId ? buildOfflineScopeKey(params.uid, requestedClassId) : '';
      try {
        return await invoke<CachedPendingAssignmentsRecord | null>(
          'GET_PENDING_ASSIGNMENTS',
          { scopeKey, uid: params.uid.trim(), classId: requestedClassId },
          async () => {
            const exact = scopeKey
              ? await directIdbGet<CachedPendingAssignmentsRecord>(STORE_PENDING_ASSIGNMENTS, scopeKey)
              : null;
            if (exact) return exact;
            if (requestedClassId) return null;
            return directIdbGetLatestByUid<CachedPendingAssignmentsRecord>(
              STORE_PENDING_ASSIGNMENTS,
              params.uid.trim()
            );
          }
        );
      } catch {
        return null;
      }
    },

    async saveNoteForOffline(params: {
      uid: string;
      docId: string;
      fileUrl: string;
      fileName?: string;
      fileType?: string;
      subjectId?: string;
      subjectName?: string;
      title?: string;
      sourceType?: 'document' | 'assignment_attachment';
      pinnedOffline?: boolean;
      estimatedBytes?: number;
    }): Promise<{ record: CachedOfflineNoteRecord; stats: OfflineNotesUsageSummary } | null> {
      if (!params.uid || !params.docId || !params.fileUrl) return null;
      void requestPersistentOfflineStorage();
      return invoke<{ record: CachedOfflineNoteRecord; stats: OfflineNotesUsageSummary }>(
        'CACHE_NOTE_FILE',
        params,
        () => directSaveNoteForOffline(params, nowFn),
        20000
      );
    },

    async listDownloadedNotes(uid: string): Promise<OfflineNotesUsageSummary> {
      const empty: OfflineNotesUsageSummary = {
        entries: [],
        usedBytes: 0,
        maxBytes: OFFLINE_NOTES_MAX_BYTES,
        count: 0,
      };
      if (!uid) return empty;
      try {
        return await invoke<OfflineNotesUsageSummary>(
          'LIST_DOWNLOADED_NOTES',
          { uid: uid.trim() },
          () => directComputeNotesSummary(uid.trim())
        );
      } catch {
        return empty;
      }
    },

    async getDownloadedNoteMeta(uid: string, docId: string): Promise<CachedOfflineNoteRecord | null> {
      if (!uid || !docId) return null;
      try {
        return await invoke<CachedOfflineNoteRecord | null>(
          'GET_NOTE_FILE_META',
          { uid: uid.trim(), docId: docId.trim() },
          () => directIdbGet<CachedOfflineNoteRecord>(STORE_DOWNLOADED_NOTES, buildOfflineNoteKey(uid, docId))
        );
      } catch {
        return null;
      }
    },

    async removeDownloadedNote(uid: string, docId: string): Promise<OfflineNotesUsageSummary | null> {
      if (!uid || !docId) return null;
      const cleanUid = uid.trim();
      const cleanDocId = docId.trim();
      try {
        return await invoke<OfflineNotesUsageSummary>(
          'REMOVE_DOWNLOADED_NOTE',
          { uid: cleanUid, docId: cleanDocId },
          async () => {
            const noteKey = buildOfflineNoteKey(cleanUid, cleanDocId);
            const existing = await directIdbGet<CachedOfflineNoteRecord>(STORE_DOWNLOADED_NOTES, noteKey);
            await directIdbDelete(STORE_DOWNLOADED_NOTES, noteKey);
            if (typeof caches !== 'undefined') {
              const notesCache = await caches.open(NOTES_CACHE_NAME);
              await notesCache.delete(existing?.cacheUrl || buildVirtualNoteCacheUrl(cleanUid, cleanDocId));
            }
            return directComputeNotesSummary(cleanUid);
          }
        );
      } catch {
        return null;
      }
    },

    async clearDownloadedNotes(uid?: string): Promise<OfflineNotesUsageSummary | null> {
      const cleanUid = String(uid || '').trim();
      try {
        return await invoke<OfflineNotesUsageSummary>(
          'CLEAR_DOWNLOADED_NOTES',
          { uid: cleanUid },
          async () => {
            const entries = cleanUid
              ? await directIdbGetAllByUid<CachedOfflineNoteRecord>(STORE_DOWNLOADED_NOTES, cleanUid)
              : await directIdbGetAll<CachedOfflineNoteRecord>(STORE_DOWNLOADED_NOTES);
            const notesCache = typeof caches !== 'undefined' ? await caches.open(NOTES_CACHE_NAME) : null;
            for (const item of entries) {
              await directIdbDelete(STORE_DOWNLOADED_NOTES, item.noteKey).catch(() => {});
              if (notesCache && item.cacheUrl) {
                await notesCache.delete(item.cacheUrl).catch(() => {});
              }
            }
            return {
              entries: [],
              usedBytes: 0,
              maxBytes: OFFLINE_NOTES_MAX_BYTES,
              count: 0,
            };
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
        profileImage:
          session.profileImage && session.profileImage.publicId
            ? {
                publicId: String(session.profileImage.publicId),
                assetId: String(session.profileImage.assetId || ''),
                version: Number(session.profileImage.version || 1),
                cloudinaryVersion: session.profileImage.cloudinaryVersion
                  ? Number(session.profileImage.cloudinaryVersion)
                  : undefined,
                format: session.profileImage.format || 'webp',
                bytes: Number(session.profileImage.bytes || 0),
                storageProvider: 'cloudinary',
                updatedAt: String(session.profileImage.updatedAt || ''),
              }
            : null,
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

/**
 * Resolves a cached note/attachment response from CacheStorage as an in-memory Blob URL
 * for instant offline viewing inside DocumentPreviewModal or local file downloads.
 */
export async function resolveOfflineNoteBlobUrl(
  uid: string,
  docId: string
): Promise<{ objectUrl: string; contentType: string; fileName: string; revoke: () => void } | null> {
  if (!uid || !docId || typeof caches === 'undefined') return null;
  try {
    const notesCache = await caches.open(NOTES_CACHE_NAME);
    const virtualUrl = buildVirtualNoteCacheUrl(uid, docId);
    const cachedResponse = await notesCache.match(virtualUrl);
    if (!cachedResponse) return null;

    const blob = await cachedResponse.blob();
    if (!blob || blob.size === 0 || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
      return null;
    }

    const meta = await defaultOfflineCache.getDownloadedNoteMeta(uid, docId).catch(() => null);
    if (meta) {
      directIdbPut(STORE_DOWNLOADED_NOTES, { ...meta, lastAccessedAt: Date.now() }).catch(() => {});
    }

    const rawMime = (cachedResponse.headers.get('Content-Type') || blob.type || '').split(';')[0].trim().toLowerCase();
    const { inferMimeTypeFromFileName } = await import('./documentFiles');
    const resolvedContentType =
      !rawMime || rawMime === 'application/octet-stream'
        ? inferMimeTypeFromFileName(meta?.fileName, meta?.fileType, rawMime)
        : rawMime;
    const typedBlob = blob.type === resolvedContentType ? blob : new Blob([blob], { type: resolvedContentType });
    const objectUrl = URL.createObjectURL(typedBlob);
    return {
      objectUrl,
      contentType: resolvedContentType,
      fileName: meta?.fileName || '',
      revoke: () => {
        try {
          URL.revokeObjectURL(objectUrl);
        } catch {}
      },
    };
  } catch {
    return null;
  }
}

const defaultOfflineCache = createOfflineCacheController();

export const cacheWeeklyScheduleInSW = defaultOfflineCache.cacheWeeklySchedule;
export const getCachedWeeklyScheduleFromSW = defaultOfflineCache.getCachedWeeklySchedule;
export const cachePendingAssignmentsInSW = defaultOfflineCache.cachePendingAssignments;
export const getCachedPendingAssignmentsFromSW = defaultOfflineCache.getCachedPendingAssignments;
export const saveNoteForOfflineInSW = defaultOfflineCache.saveNoteForOffline;
export const listDownloadedNotesFromSW = defaultOfflineCache.listDownloadedNotes;
export const getDownloadedNoteMetaFromSW = defaultOfflineCache.getDownloadedNoteMeta;
export const removeDownloadedNoteFromSW = defaultOfflineCache.removeDownloadedNote;
export const clearDownloadedNotesFromSW = defaultOfflineCache.clearDownloadedNotes;
export const cacheOfflineStudentSessionInSW = defaultOfflineCache.cacheOfflineStudentSession;
export const getCachedOfflineStudentSessionFromSW = defaultOfflineCache.getCachedOfflineStudentSession;
export const clearOfflineCacheInSW = defaultOfflineCache.clearOfflineCache;
