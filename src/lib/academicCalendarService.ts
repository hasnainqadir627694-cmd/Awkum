import { apiFetch as fetch } from './apiFetch';
/**
 * Client-side Institutional Academic Calendar Service (Phase 3)
 *
 * All write operations go strictly through `/api/academic/calendar` where Firebase ID
 * tokens, Master Admin authorization, date/scope validation, and server-side author
 * attribution are enforced.
 *
 * Read helpers load calendar settings, institutional events, and non-urgent notices once
 * on session boot and refresh on the 6-hour heartbeat or explicit manual refresh.
 */

import { auth, db } from './firebase';
import {
  collection,
  doc,
  getDoc,
  getDocs,
  onSnapshot,
  query,
  where,
  limit,
} from 'firebase/firestore';
import {
  isSnapshotFromCache,
  recordListenerStart,
  recordOneShotRead,
} from './clientFirestoreMetrics';
import {
  ACADEMIC_CALENDAR_TIMEZONE,
  type AcademicCalendarEntry,
  type AcademicCalendarEntryType,
  type AcademicCalendarScope,
  type AcademicCalendarSettings,
  type AcademicCalendarStatus,
  compareIsoDates,
  isValidIsoDateString,
} from './academicCalendarPolicy';
import {
  type RecurringSchedule,
  extractActiveWeekdays,
  normalizeWeekday,
} from './scheduleEngine';
import {
  createSharedSubscription,
  getCachedOrFetch,
  invalidateSharedCache,
  waitForFirebaseAuthReady,
} from './firestoreSharedCache';
import { HEARTBEAT_INTERVAL_MS } from './heartbeatSync';

async function getAuthHeaders(): Promise<Record<string, string> | null> {
  const user = auth?.currentUser;
  if (!user) return null;
  try {
    const token = await user.getIdToken();
    if (!token) return null;
    return {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    };
  } catch {
    return null;
  }
}

async function parseJsonResponse(res: Response): Promise<{
  ok: boolean;
  status: number;
  isBackendUnavailable: boolean;
  data: Record<string, any>;
}> {
  const ct = (res.headers?.get?.('content-type') || '').toLowerCase();
  let text = '';
  try {
    text = await res.text();
  } catch {
    text = '';
  }
  const trimmed = text.trim();
  const isHtml = ct.includes('text/html') || trimmed.startsWith('<');
  if (trimmed && !isHtml) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object') {
        return {
          ok: res.ok,
          status: res.status,
          isBackendUnavailable: false,
          data: parsed as Record<string, any>,
        };
      }
    } catch {
      // fall through
    }
  }
  return {
    ok: false,
    status: res.status,
    isBackendUnavailable: isHtml || res.status === 404 || res.status === 502 || res.status === 503,
    data: {},
  };
}

function mapSettingsDoc(raw: Record<string, any> | null | undefined): AcademicCalendarSettings {
  const start = String(raw?.semesterStartDate || '').trim();
  const end = String(raw?.semesterEndDate || '').trim();
  return {
    id: 'default',
    timezone: ACADEMIC_CALENDAR_TIMEZONE,
    activeAcademicSession: String(raw?.activeAcademicSession || '').trim(),
    semesterStartDate: isValidIsoDateString(start) ? start : null,
    semesterEndDate: isValidIsoDateString(end) ? end : null,
    semesterHistory: Array.isArray(raw?.semesterHistory) ? raw!.semesterHistory : [],
    updatedAt: raw?.updatedAt ? String(raw.updatedAt) : undefined,
    updatedBy: raw?.updatedBy ? String(raw.updatedBy) : undefined,
    updatedByEmail: raw?.updatedByEmail ? String(raw.updatedByEmail) : undefined,
  };
}

function mapEntryDoc(id: string, raw: Record<string, any>): AcademicCalendarEntry | null {
  const title = String(raw?.title || '').trim();
  const startDate = String(raw?.startDate || '').trim();
  const endDate = String(raw?.endDate || raw?.startDate || '').trim();
  if (!title || !isValidIsoDateString(startDate) || !isValidIsoDateString(endDate)) return null;
  return {
    id: String(raw?.id || id),
    title,
    description: String(raw?.description ?? raw?.reason ?? '').trim(),
    reason: String(raw?.reason ?? raw?.description ?? '').trim(),
    type: String(raw?.type || 'holiday').toLowerCase() as AcademicCalendarEntryType,
    startDate,
    endDate,
    scope: String(raw?.scope || 'institution').toLowerCase() as AcademicCalendarScope,
    classId: raw?.classId ? String(raw.classId) : null,
    className: raw?.className ? String(raw.className) : null,
    sectionId: raw?.sectionId ? String(raw.sectionId) : null,
    sectionName: raw?.sectionName ? String(raw.sectionName) : null,
    assignedClass: raw?.assignedClass ? String(raw.assignedClass) : null,
    status: (String(raw?.status || 'active').toLowerCase() === 'inactive'
      ? 'inactive'
      : 'active') as AcademicCalendarStatus,
    createdBy: raw?.createdBy ? String(raw.createdBy) : undefined,
    createdByEmail: raw?.createdByEmail ? String(raw.createdByEmail) : undefined,
    createdAt: raw?.createdAt ? String(raw.createdAt) : undefined,
    updatedBy: raw?.updatedBy ? String(raw.updatedBy) : undefined,
    updatedByEmail: raw?.updatedByEmail ? String(raw.updatedByEmail) : undefined,
    updatedAt: raw?.updatedAt ? String(raw.updatedAt) : undefined,
  };
}

export async function fetchAcademicCalendarSettings(): Promise<{
  success: boolean;
  configured: boolean;
  settings: AcademicCalendarSettings;
  error?: string;
}> {
  const headers = await getAuthHeaders();
  if (headers) {
    try {
      const res = await fetch('/api/academic/calendar/settings', { method: 'GET', headers });
      const parsed = await parseJsonResponse(res);
      if (parsed.ok && parsed.data?.settings) {
        return {
          success: true,
          configured: Boolean(parsed.data.configured),
          settings: mapSettingsDoc(parsed.data.settings),
        };
      }
      if (!parsed.isBackendUnavailable) {
        return {
          success: false,
          configured: false,
          settings: mapSettingsDoc(null),
          error: parsed.data?.error || 'Failed to load academic calendar settings.',
        };
      }
    } catch {
      // fall through to Firestore read fallback
    }
  }

  try {
    const startedAt = Date.now();
    const snap = await getDoc(doc(db, 'academicCalendarSettings', 'default'));
    recordOneShotRead({
      collection: 'academicCalendarSettings',
      label: 'academic_calendar_settings_oneshot',
      source: 'academicCalendarService.fetchAcademicCalendarSettings',
      operation: 'getDoc',
      docCount: snap.exists() ? 1 : 0,
      fromCache: isSnapshotFromCache(snap),
      durationMs: Date.now() - startedAt,
      fetchMode: 'initial',
    });
    const settings = mapSettingsDoc(snap.exists() ? snap.data() : null);
    return {
      success: true,
      configured: Boolean(settings.activeAcademicSession),
      settings,
    };
  } catch (err: any) {
    return {
      success: false,
      configured: false,
      settings: mapSettingsDoc(null),
      error: err?.message || 'Unable to read academic calendar settings.',
    };
  }
}

export async function saveAcademicCalendarSettings(payload: {
  activeAcademicSession: string;
  semesterStartDate: string | null;
  semesterEndDate: string | null;
  archivePreviousSession?: boolean;
}): Promise<{ success: boolean; settings?: AcademicCalendarSettings; error?: string }> {
  const headers = await getAuthHeaders();
  if (!headers) {
    return { success: false, error: 'You must be signed in as Master Admin to update calendar settings.' };
  }

  try {
    const res = await fetch('/api/academic/calendar/settings', {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        ...payload,
        timezone: ACADEMIC_CALENDAR_TIMEZONE,
      }),
    });
    const parsed = await parseJsonResponse(res);
    if (!parsed.ok) {
      return {
        success: false,
        error: parsed.data?.error || 'Failed to save academic calendar settings.',
      };
    }
    invalidateAcademicCalendarCache();
    return {
      success: true,
      settings: mapSettingsDoc(parsed.data.settings),
    };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Network error while saving calendar settings.' };
  }
}

export async function fetchAcademicCalendarEntries(filters?: {
  status?: 'active' | 'inactive' | 'all';
  type?: AcademicCalendarEntryType | '';
  scope?: AcademicCalendarScope | '';
  classId?: string;
  sectionId?: string;
  fromDate?: string;
  toDate?: string;
  pageSize?: number;
  cursor?: string;
}): Promise<{
  success: boolean;
  entries: AcademicCalendarEntry[];
  totalCount: number;
  nextCursor: string | null;
  hasMore: boolean;
  error?: string;
}> {
  const headers = await getAuthHeaders();
  if (headers) {
    try {
      const qs = new URLSearchParams();
      if (filters?.status) qs.set('status', filters.status);
      if (filters?.type) qs.set('type', filters.type);
      if (filters?.scope) qs.set('scope', filters.scope);
      if (filters?.classId) qs.set('classId', filters.classId);
      if (filters?.sectionId) qs.set('sectionId', filters.sectionId);
      if (filters?.fromDate) qs.set('fromDate', filters.fromDate);
      if (filters?.toDate) qs.set('toDate', filters.toDate);
      if (filters?.pageSize) qs.set('pageSize', String(filters.pageSize));
      if (filters?.cursor) qs.set('cursor', filters.cursor);

      const url = `/api/academic/calendar${qs.toString() ? `?${qs.toString()}` : ''}`;
      const res = await fetch(url, { method: 'GET', headers });
      const parsed = await parseJsonResponse(res);
      if (parsed.ok && Array.isArray(parsed.data?.entries)) {
        const entries = parsed.data.entries
          .map((e: any) => mapEntryDoc(e.id || '', e))
          .filter((e: AcademicCalendarEntry | null): e is AcademicCalendarEntry => Boolean(e));
        return {
          success: true,
          entries,
          totalCount: Number(parsed.data.totalCount ?? entries.length),
          nextCursor: parsed.data.nextCursor ?? null,
          hasMore: Boolean(parsed.data.hasMore),
        };
      }
      if (!parsed.isBackendUnavailable) {
        return {
          success: false,
          entries: [],
          totalCount: 0,
          nextCursor: null,
          hasMore: false,
          error: parsed.data?.error || 'Failed to load academic calendar entries.',
        };
      }
    } catch {
      // fall through to Firestore read fallback
    }
  }

  try {
    const startedAt = Date.now();
    const boundedLimit = Math.max(1, Math.min(150, Number(filters?.pageSize || 150)));
    const snap = await getDocs(query(collection(db, 'academicCalendar'), limit(boundedLimit)));
    recordOneShotRead({
      collection: 'academicCalendar',
      label: 'academic_calendar_entries_oneshot_150',
      source: 'academicCalendarService.fetchAcademicCalendarEntries',
      operation: 'getDocs',
      docCount: snap.size,
      fromCache: isSnapshotFromCache(snap),
      durationMs: Date.now() - startedAt,
      fetchMode: 'initial',
    });
    const list: AcademicCalendarEntry[] = [];
    snap.forEach((docSnap) => {
      const mapped = mapEntryDoc(docSnap.id, docSnap.data());
      if (mapped) list.push(mapped);
    });
    list.sort((a, b) => compareIsoDates(a.startDate, b.startDate));
    return {
      success: true,
      entries: list,
      totalCount: list.length,
      nextCursor: null,
      hasMore: false,
    };
  } catch (err: any) {
    return {
      success: false,
      entries: [],
      totalCount: 0,
      nextCursor: null,
      hasMore: false,
      error: err?.message || 'Unable to load academic calendar entries.',
    };
  }
}

export async function createAcademicCalendarEntry(payload: {
  title: string;
  description?: string;
  type: AcademicCalendarEntryType;
  startDate: string;
  endDate: string;
  scope: AcademicCalendarScope;
  classId?: string | null;
  sectionId?: string | null;
  status?: AcademicCalendarStatus;
}): Promise<{ success: boolean; entry?: AcademicCalendarEntry; error?: string }> {
  const headers = await getAuthHeaders();
  if (!headers) {
    return { success: false, error: 'You must be signed in as Master Admin to create calendar entries.' };
  }

  try {
    const res = await fetch('/api/academic/calendar', {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
    });
    const parsed = await parseJsonResponse(res);
    if (!parsed.ok) {
      return {
        success: false,
        error: parsed.data?.error || 'Failed to create calendar entry.',
      };
    }
    invalidateAcademicCalendarCache();
    const mapped = parsed.data?.entry ? mapEntryDoc(parsed.data.entry.id, parsed.data.entry) : null;
    return { success: true, entry: mapped || undefined };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Network error while creating calendar entry.' };
  }
}

export async function updateAcademicCalendarEntry(
  entryId: string,
  payload: Partial<{
    title: string;
    description: string;
    type: AcademicCalendarEntryType;
    startDate: string;
    endDate: string;
    scope: AcademicCalendarScope;
    classId: string | null;
    sectionId: string | null;
    status: AcademicCalendarStatus;
  }>
): Promise<{ success: boolean; entry?: AcademicCalendarEntry; error?: string }> {
  const headers = await getAuthHeaders();
  if (!headers) {
    return { success: false, error: 'You must be signed in as Master Admin to update calendar entries.' };
  }

  try {
    const res = await fetch(`/api/academic/calendar/${encodeURIComponent(entryId)}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify(payload),
    });
    const parsed = await parseJsonResponse(res);
    if (!parsed.ok) {
      return {
        success: false,
        error: parsed.data?.error || 'Failed to update calendar entry.',
      };
    }
    invalidateAcademicCalendarCache();
    const mapped = parsed.data?.entry ? mapEntryDoc(parsed.data.entry.id, parsed.data.entry) : null;
    return { success: true, entry: mapped || undefined };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Network error while updating calendar entry.' };
  }
}

export async function deleteAcademicCalendarEntry(
  entryId: string
): Promise<{ success: boolean; error?: string }> {
  const headers = await getAuthHeaders();
  if (!headers) {
    return { success: false, error: 'You must be signed in as Master Admin to delete calendar entries.' };
  }

  try {
    const res = await fetch(`/api/academic/calendar/${encodeURIComponent(entryId)}`, {
      method: 'DELETE',
      headers,
    });
    const parsed = await parseJsonResponse(res);
    if (!parsed.ok) {
      return {
        success: false,
        error: parsed.data?.error || 'Failed to delete calendar entry.',
      };
    }
    invalidateAcademicCalendarCache();
    return { success: true };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Network error while deleting calendar entry.' };
  }
}

const ACADEMIC_CALENDAR_BUNDLE_CACHE_KEY = 'academicCalendar:bundle';
const INSTITUTIONAL_NOTICES_CACHE_KEY = 'institutionalNotices:list';

export interface AcademicCalendarBundle {
  success: boolean;
  configured: boolean;
  settings: AcademicCalendarSettings | null;
  entries: AcademicCalendarEntry[];
  syncedAt: number;
  error?: string;
}

export interface InstitutionalNoticeItem {
  id: string;
  title: string;
  body: string;
  category?: string;
  createdAt?: string;
  createdBy?: string;
  status?: string;
}

export function invalidateAcademicCalendarCache(): void {
  invalidateSharedCache('academicCalendar:');
}

export function invalidateInstitutionalNoticesCache(): void {
  invalidateSharedCache('institutionalNotices:');
}

/**
 * Loads institutional calendar settings and entries once on boot and caches them
 * for the 6-hour heartbeat sync interval. Pass `{ forceRefresh: true }` on heartbeat
 * checkpoints or explicit manual Refresh actions.
 */
export async function fetchAcademicCalendarBundle(options?: {
  forceRefresh?: boolean;
}): Promise<AcademicCalendarBundle> {
  if (options?.forceRefresh) {
    invalidateAcademicCalendarCache();
  }

  return getCachedOrFetch<AcademicCalendarBundle>(
    ACADEMIC_CALENDAR_BUNDLE_CACHE_KEY,
    async () => {
      const [settingsRes, entriesRes] = await Promise.all([
        fetchAcademicCalendarSettings(),
        fetchAcademicCalendarEntries({ status: 'all', pageSize: 150 }),
      ]);
      const ok = settingsRes.success || entriesRes.success;
      return {
        success: ok,
        configured: settingsRes.configured,
        settings: settingsRes.success ? settingsRes.settings : null,
        entries: entriesRes.success ? entriesRes.entries : [],
        syncedAt: Date.now(),
        error: settingsRes.error || entriesRes.error,
      };
    },
    HEARTBEAT_INTERVAL_MS
  );
}

/**
 * Loads non-urgent institutional notices once on boot and refreshes via the
 * 6-hour heartbeat sync (never via a persistent onSnapshot listener).
 */
export async function fetchInstitutionalNoticesOnce(options?: {
  forceRefresh?: boolean;
}): Promise<InstitutionalNoticeItem[]> {
  if (!db) return [];
  if (options?.forceRefresh) {
    invalidateInstitutionalNoticesCache();
  }

  return getCachedOrFetch<InstitutionalNoticeItem[]>(
    INSTITUTIONAL_NOTICES_CACHE_KEY,
    async () => {
      try {
        const startedAt = Date.now();
        const snap = await getDocs(query(collection(db, 'notices'), limit(30)));
        recordOneShotRead({
          collection: 'notices',
          label: 'institutional_notices_oneshot_30',
          source: 'academicCalendarService.fetchInstitutionalNoticesOnce',
          operation: 'getDocs',
          docCount: snap.size,
          fromCache: isSnapshotFromCache(snap),
          durationMs: Date.now() - startedAt,
          fetchMode: options?.forceRefresh ? 'manual' : 'initial',
        });
        const items: InstitutionalNoticeItem[] = [];
        snap.forEach((docSnap) => {
          const data = docSnap.data();
          const title = String(data?.title || '').trim();
          const body = String(data?.body || data?.message || '').trim();
          if (!title && !body) return;
          items.push({
            id: docSnap.id,
            title,
            body,
            category: data?.category ? String(data.category) : undefined,
            createdAt: data?.createdAt ? String(data.createdAt) : undefined,
            createdBy: data?.createdBy ? String(data.createdBy) : undefined,
            status: data?.status ? String(data.status) : undefined,
          });
        });
        items.sort((a, b) => Date.parse(b.createdAt || '') - Date.parse(a.createdAt || ''));
        return items;
      } catch {
        return [];
      }
    },
    HEARTBEAT_INTERVAL_MS
  );
}

/**
 * Read-only subscription to CR-published weekly schedules so the Admin Academic Calendar
 * can display section schedules as read-only context (never as an editor).
 */
export function subscribeToPublishedSchedulesReadOnly(
  onUpdate: (schedules: RecurringSchedule[]) => void
): () => void {
  return createSharedSubscription<RecurringSchedule[]>(
    'schedules:published_readonly_bounded60',
    (emit) => {
      try {
        const tracker = recordListenerStart({
          collection: 'schedules',
          label: 'published_schedules_readonly_60',
          source: 'academicCalendarService.subscribeToPublishedSchedulesReadOnly',
        });
        const q = query(
          collection(db, 'schedules'),
          where('status', '==', 'published'),
          limit(60)
        );
        const unsub = onSnapshot(
          q,
          (snap) => {
            tracker.recordSnapshot(snap.size, isSnapshotFromCache(snap));
            const list: RecurringSchedule[] = [];
            snap.forEach((docSnap) => {
              const data = docSnap.data();
              if (data?.status !== 'published' || !Array.isArray(data?.items)) return;
              const items = data.items.map((it: any) => ({
                ...it,
                day: normalizeWeekday(it.day),
              }));
              list.push({
                id: docSnap.id,
                classId: String(data.classId || docSnap.id.replace(/^schedule_/, '')),
                semester: data.semester || undefined,
                startDate: data.startDate || undefined,
                endDate: data.endDate || undefined,
                status: 'published',
                publishedVersion: data.publishedVersion || 1,
                publishedAt: data.publishedAt || undefined,
                publishedBy: data.publishedBy || undefined,
                items,
                activeDays: extractActiveWeekdays(items),
              });
            });
            list.sort((a, b) => a.classId.localeCompare(b.classId));
            emit(list);
          },
          (err) => {
            console.info('[Academic Calendar] Read-only published schedules listener notice:', err.message);
          }
        );
        return () => {
          unsub();
          tracker.recordEnd();
        };
      } catch {
        return () => {};
      }
    },
    onUpdate,
    {
      fetchOnce: async () => {
        await waitForFirebaseAuthReady(auth);
        const qSched = query(
          collection(db, 'schedules'),
          where('status', '==', 'published'),
          limit(60)
        );
        const snap = await getDocs(qSched);
        const list: RecurringSchedule[] = [];
        snap.forEach((docSnap) => {
          const data = docSnap.data();
          if (data?.status !== 'published' || !Array.isArray(data?.items)) return;
          const items = data.items.map((it: any) => ({
            ...it,
            day: normalizeWeekday(it.day),
          }));
          list.push({
            id: docSnap.id,
            classId: String(data.classId || docSnap.id.replace(/^schedule_/, '')),
            semester: data.semester || undefined,
            startDate: data.startDate || undefined,
            endDate: data.endDate || undefined,
            status: 'published',
            publishedVersion: data.publishedVersion || 1,
            publishedAt: data.publishedAt || undefined,
            publishedBy: data.publishedBy || undefined,
            items,
            activeDays: extractActiveWeekdays(items),
          });
        });
        list.sort((a, b) => a.classId.localeCompare(b.classId));
        return list;
      },
      metrics: {
        collection: 'schedules',
        label: 'published_schedules_readonly_60',
        source: 'academicCalendarService.subscribeToPublishedSchedulesReadOnly',
      },
    }
  );
}
