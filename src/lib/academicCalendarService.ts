/**
 * Client-side Institutional Academic Calendar Service (Phase 3)
 *
 * All write operations go strictly through `/api/academic/calendar` where Firebase ID
 * tokens, Master Admin authorization, date/scope validation, and server-side author
 * attribution are enforced.
 *
 * Read subscriptions provide real-time Firestore updates for Master Admin, CR Panel
 * (read-only conflict context), and Student Portal live schedule state.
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
} from 'firebase/firestore';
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
import { createSharedSubscription } from './firestoreSharedCache';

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
    const snap = await getDoc(doc(db, 'academicCalendarSettings', 'default'));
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
    const snap = await getDocs(collection(db, 'academicCalendar'));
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
    return { success: true };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Network error while deleting calendar entry.' };
  }
}

export function subscribeToAcademicCalendarSettings(
  onUpdate: (settings: AcademicCalendarSettings | null) => void
): () => void {
  return createSharedSubscription<AcademicCalendarSettings | null>(
    'academicCalendarSettings:default',
    (emit) => {
      try {
        const ref = doc(db, 'academicCalendarSettings', 'default');
        return onSnapshot(
          ref,
          (snap) => {
            if (!snap.exists()) {
              emit(null);
              return;
            }
            emit(mapSettingsDoc(snap.data()));
          },
          (err) => {
            console.info('[Academic Calendar] Settings listener notice:', err.message);
          }
        );
      } catch {
        return () => {};
      }
    },
    onUpdate
  );
}

export function subscribeToAcademicCalendarEntries(
  onUpdate: (entries: AcademicCalendarEntry[]) => void
): () => void {
  return createSharedSubscription<AcademicCalendarEntry[]>(
    'academicCalendar:entries',
    (emit) => {
      try {
        const colRef = collection(db, 'academicCalendar');
        return onSnapshot(
          colRef,
          (snap) => {
            const list: AcademicCalendarEntry[] = [];
            snap.forEach((docSnap) => {
              const mapped = mapEntryDoc(docSnap.id, docSnap.data());
              if (mapped) list.push(mapped);
            });
            list.sort((a, b) => compareIsoDates(a.startDate, b.startDate));
            emit(list);
          },
          (err) => {
            console.info('[Academic Calendar] Entries listener notice:', err.message);
          }
        );
      } catch {
        return () => {};
      }
    },
    onUpdate
  );
}

/**
 * Read-only subscription to CR-published weekly schedules so the Admin Academic Calendar
 * can display section schedules as read-only context (never as an editor).
 */
export function subscribeToPublishedSchedulesReadOnly(
  onUpdate: (schedules: RecurringSchedule[]) => void
): () => void {
  try {
    const q = query(collection(db, 'schedules'), where('status', '==', 'published'));
    return onSnapshot(
      q,
      (snap) => {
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
        onUpdate(list);
      },
      (err) => {
        console.info('[Academic Calendar] Read-only published schedules listener notice:', err.message);
      }
    );
  } catch {
    return () => {};
  }
}
