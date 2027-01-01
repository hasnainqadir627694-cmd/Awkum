import { auth, db } from './firebase';
import {
  doc,
  setDoc,
  getDoc,
  getDocFromServer,
  runTransaction,
  deleteDoc,
  collection,
  query,
  where,
  limit,
  getDocs,
  getDocsFromServer,
  onSnapshot,
  serverTimestamp,
} from 'firebase/firestore';
import { createSharedSubscription, waitForFirebaseAuthReady } from './firestoreSharedCache';
import {
  isSnapshotFromCache,
  recordListenerStart,
  recordOneShotRead,
} from './clientFirestoreMetrics';
import { recordAuditLog } from './authService';
import {
  RecurringSchedule,
  RecurringScheduleEntry,
  ScheduleOverrideItem,
  WeekdayCode,
  WEEKDAYS_ORDER,
  normalizeWeekday,
} from './scheduleEngine';
import {
  checkTeachingConflicts,
  triggerSectionScheduleSync,
  triggerUnifiedNotificationBroadcast,
} from './pwaNotificationService';
import { formatTimetableMinimalPayload } from './notificationPolicy';

// Backward-compatible interface alias for existing callers
export type WeeklySchedule = RecurringSchedule;
export type SchedulePeriodItem = RecurringScheduleEntry;

export interface ScheduleHistoryRecord {
  id: string;
  scheduleId: string;
  classId: string;
  assignedClass?: string;
  sectionId?: string;
  semester?: string;
  version: number;
  startDate: string;
  endDate: string;
  publishedAt: string;
  publishedBy: {
    uid: string;
    email: string;
    name: string;
    role?: 'cr' | 'gr';
  };
  items: RecurringScheduleEntry[];
  activeDays: WeekdayCode[];
  totalClasses: number;
}

export interface ScheduleSubjectFacultyLike {
  id: string;
  name: string;
  code?: string;
  assignedTeacher?: string | null;
  teacherName?: string | null;
  teacherUid?: string | null;
  teacherEmail?: string | null;
  status?: string | null;
}

/**
 * Synchronizes recurring timetable entries with live curriculum subject faculty metadata
 * so previously saved slots never stay stuck on "No Faculty Assigned" once a teacher is assigned.
 */
export function enrichScheduleEntriesWithSubjects(
  items: RecurringScheduleEntry[] | null | undefined,
  subjects: ScheduleSubjectFacultyLike[] | null | undefined
): { items: RecurringScheduleEntry[]; updatedCount: number } {
  if (!Array.isArray(items) || items.length === 0) {
    return { items: [], updatedCount: 0 };
  }
  if (!Array.isArray(subjects) || subjects.length === 0) {
    return { items: items.map((it) => ({ ...it })), updatedCount: 0 };
  }

  const byId = new Map<string, ScheduleSubjectFacultyLike>();
  const byCode = new Map<string, ScheduleSubjectFacultyLike>();
  const byName = new Map<string, ScheduleSubjectFacultyLike>();

  const norm = (val?: string | null) => String(val || '').trim().toLowerCase();

  for (const subj of subjects) {
    if (!subj || !subj.id) continue;
    byId.set(subj.id, subj);
    const codeKey = norm(subj.code);
    if (codeKey && !byCode.has(codeKey)) byCode.set(codeKey, subj);
    const nameKey = norm(subj.name);
    if (nameKey && !byName.has(nameKey)) byName.set(nameKey, subj);
  }

  let updatedCount = 0;
  const enriched = items.map((entry) => {
    const matched =
      (entry.subjectId && byId.get(entry.subjectId)) ||
      (norm(entry.subjectCode || entry.code) && byCode.get(norm(entry.subjectCode || entry.code))) ||
      (norm(entry.subjectName) && byName.get(norm(entry.subjectName))) ||
      null;

    if (!matched) {
      return { ...entry };
    }

    const isUnassignedStatus = norm(matched.status) === 'unassigned';
    const nextTeacherName = !isUnassignedStatus
      ? String(matched.assignedTeacher || matched.teacherName || '').trim() || undefined
      : undefined;
    const nextTeacherUid = nextTeacherName
      ? String(matched.teacherUid || '').trim() || undefined
      : undefined;
    const nextTeacherEmail = nextTeacherName
      ? String(matched.teacherEmail || '').trim() || undefined
      : undefined;

    const nextSubjectName = matched.name?.trim() || entry.subjectName;
    const nextSubjectCode = matched.code?.trim() || entry.subjectCode;

    const currTeacherName = String(entry.teacherName || '').trim() || undefined;
    const currTeacherUid = String(entry.teacherUid || '').trim() || undefined;
    const currTeacherEmail = String(entry.teacherEmail || '').trim() || undefined;

    const changed =
      nextTeacherName !== currTeacherName ||
      nextTeacherUid !== currTeacherUid ||
      nextTeacherEmail !== currTeacherEmail ||
      (nextSubjectCode && nextSubjectCode !== entry.subjectCode);

    if (!changed) {
      return { ...entry };
    }

    updatedCount += 1;
    return {
      ...entry,
      subjectId: matched.id || entry.subjectId,
      subjectName: nextSubjectName,
      subjectCode: nextSubjectCode,
      teacherName: nextTeacherName,
      teacherUid: nextTeacherUid,
      teacherEmail: nextTeacherEmail,
    };
  });

  return { items: enriched, updatedCount };
}

export interface DeleteScheduleEntriesResult {
  success: boolean;
  error?: string;
  updatedDraft?: RecurringSchedule;
  updatedPublished?: RecurringSchedule | null;
  removedFromDraftCount: number;
  removedFromPublishedCount: number;
  removedOverridesCount: number;
  publishedSynced: boolean;
  newVersion?: number;
}

export function cleanScheduleClassId(classId: string): string {
  return classId.trim().toLowerCase().replace(/[^a-z0-9]/g, '_');
}

function cleanClassId(classId: string): string {
  return cleanScheduleClassId(classId);
}

/**
 * Strips undefined values for safe Firestore mutations
 */
function sanitizePayload(obj: any): any {
  if (obj === undefined) return null;
  if (obj === null || typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) return obj.map(sanitizePayload);
  const cleaned: Record<string, any> = {};
  for (const [key, val] of Object.entries(obj)) {
    if (val !== undefined) {
      cleaned[key] = sanitizePayload(val);
    }
  }
  return cleaned;
}

/**
 * Normalizes weekday codes on schedule entries so comparisons never fail on case ('Mon' vs 'mon').
 */
export function normalizeScheduleEntries(
  items?: RecurringScheduleEntry[] | null
): RecurringScheduleEntry[] {
  if (!Array.isArray(items)) return [];
  return items.map((item) => ({
    ...item,
    day: normalizeWeekday(item.day),
  }));
}

/**
 * Extracts distinct active weekdays that have at least one scheduled class.
 */
export function extractActiveWeekdays(items: RecurringScheduleEntry[]): WeekdayCode[] {
  const set = new Set<WeekdayCode>();
  for (const item of items) {
    if (item.day) set.add(normalizeWeekday(item.day));
  }
  return WEEKDAYS_ORDER.filter((d) => set.has(d));
}

/**
 * Resolves the authoritative initial working schedule for the CR planner.
 * CRITICAL: An existing draft document with `items: []` is authoritative and MUST NOT
 * fall back to `published`, otherwise deleting the final class reactivates old classes on reload.
 */
export function resolveInitialWorkingSchedule(
  draft: RecurringSchedule | null,
  published: RecurringSchedule | null
): RecurringSchedule | null {
  if (draft !== null) {
    const normalizedItems = normalizeScheduleEntries(draft.items);
    return {
      ...draft,
      items: normalizedItems,
      activeDays: extractActiveWeekdays(normalizedItems),
    };
  }

  if (published !== null) {
    const normalizedItems = normalizeScheduleEntries(published.items);
    return {
      ...published,
      status: 'draft',
      items: normalizedItems,
      activeDays: extractActiveWeekdays(normalizedItems),
    };
  }

  return null;
}

/**
 * Pure computation for permanently deleting one or more schedule entry IDs.
 * Updates the draft AND selectively removes those same IDs from the live published
 * schedule (if present) without publishing unrelated draft additions.
 */
export function applyScheduleEntriesDeletion(params: {
  draft: RecurringSchedule;
  published: RecurringSchedule | null;
  entryIdsToDelete: string[];
  nowIso?: string;
}): {
  nextDraft: RecurringSchedule;
  nextPublished: RecurringSchedule | null;
  removedFromDraftCount: number;
  removedFromPublishedCount: number;
  publishedChanged: boolean;
} {
  const deleteSet = new Set(params.entryIdsToDelete.filter(Boolean));
  const nowIso = params.nowIso || new Date().toISOString();

  const currentDraftItems = normalizeScheduleEntries(params.draft.items);
  const remainingDraftItems = currentDraftItems.filter((item) => !deleteSet.has(item.id));
  const removedFromDraftCount = currentDraftItems.length - remainingDraftItems.length;

  const nextDraft: RecurringSchedule = {
    ...params.draft,
    items: remainingDraftItems,
    activeDays: extractActiveWeekdays(remainingDraftItems),
    updatedAt: nowIso,
  };

  if (!params.published) {
    return {
      nextDraft,
      nextPublished: null,
      removedFromDraftCount,
      removedFromPublishedCount: 0,
      publishedChanged: false,
    };
  }

  const currentPubItems = normalizeScheduleEntries(params.published.items);
  const remainingPubItems = currentPubItems.filter((item) => !deleteSet.has(item.id));
  const removedFromPublishedCount = currentPubItems.length - remainingPubItems.length;

  if (removedFromPublishedCount === 0) {
    return {
      nextDraft,
      nextPublished: {
        ...params.published,
        items: currentPubItems,
        activeDays: extractActiveWeekdays(currentPubItems),
      },
      removedFromDraftCount,
      removedFromPublishedCount: 0,
      publishedChanged: false,
    };
  }

  const nextVersion = (params.published.publishedVersion || 1) + 1;
  const nextPublished: RecurringSchedule = {
    ...params.published,
    status: 'published',
    publishedVersion: nextVersion,
    publishedAt: nowIso,
    items: remainingPubItems,
    activeDays: extractActiveWeekdays(remainingPubItems),
    updatedAt: nowIso,
  };

  return {
    nextDraft: {
      ...nextDraft,
      publishedVersion: nextVersion,
    },
    nextPublished,
    removedFromDraftCount,
    removedFromPublishedCount,
    publishedChanged: true,
  };
}

/**
 * Subscribes in real time to the official published recurring schedule for a specific class/section
 */
export function subscribeToPublishedSchedule(
  classId: string,
  onUpdate: (schedule: RecurringSchedule | null) => void
): () => void {
  const cleanId = cleanClassId(classId);
  if (!db || !cleanId) {
    onUpdate(null);
    return () => {};
  }

  return createSharedSubscription<RecurringSchedule | null>(
    `schedule:published:${cleanId}`,
    (emit) => {
      try {
        const tracker = recordListenerStart({
          collection: 'schedules',
          label: 'published_schedule_doc',
          source: 'scheduleService.subscribeToPublishedSchedule',
        });
        const docRef = doc(db, 'schedules', `schedule_${cleanId}`);
        const unsub = onSnapshot(
          docRef,
          (snapshot) => {
            tracker.recordSnapshot(snapshot.exists() ? 1 : 0, isSnapshotFromCache(snapshot));
            if (snapshot.exists()) {
              const data = snapshot.data();
              if (data.status === 'published' && Array.isArray(data.items)) {
                const normalizedItems = normalizeScheduleEntries(data.items);
                const schedule: RecurringSchedule = {
                  id: snapshot.id,
                  classId: data.classId || classId,
                  assignedClass: data.assignedClass || data.classId || classId,
                  sectionId: data.sectionId || undefined,
                  semester: data.semester || 'Fall 2026',
                  startDate: data.startDate || '2026-09-01',
                  endDate: data.endDate || '2027-01-31',
                  status: 'published',
                  publishedVersion: data.publishedVersion || 1,
                  publishedAt: data.publishedAt || new Date().toISOString(),
                  publishedBy: data.publishedBy || undefined,
                  items: normalizedItems,
                  activeDays: extractActiveWeekdays(normalizedItems),
                  notes: data.notes || '',
                  createdAt: data.createdAt || new Date().toISOString(),
                  updatedAt: data.updatedAt || new Date().toISOString(),
                };
                emit(schedule);
                return;
              }
            }
            emit(null);
          },
          (error) => {
            console.info('[Schedule Service] Real-time subscription notice:', error.message);
            if (typeof navigator === 'undefined' || navigator.onLine !== false) {
              emit(null);
            }
          }
        );

        return () => {
          unsub();
          tracker.recordEnd();
        };
      } catch (err) {
        console.info('[Schedule Service] Subscription init notice:', err);
        if (typeof navigator === 'undefined' || navigator.onLine !== false) {
          emit(null);
        }
        return () => {};
      }
    },
    onUpdate,
    {
      fetchOnce: async () => {
        await waitForFirebaseAuthReady(auth);
        const docRef = doc(db, 'schedules', `schedule_${cleanId}`);
        const snapshot = await getDoc(docRef);
        if (snapshot.exists()) {
          const data = snapshot.data();
          if (data.status === 'published' && Array.isArray(data.items)) {
            const normalizedItems = normalizeScheduleEntries(data.items);
            return {
              id: snapshot.id,
              classId: data.classId || classId,
              assignedClass: data.assignedClass || data.classId || classId,
              sectionId: data.sectionId || undefined,
              semester: data.semester || 'Fall 2026',
              startDate: data.startDate || '2026-09-01',
              endDate: data.endDate || '2027-01-31',
              status: 'published',
              publishedVersion: data.publishedVersion || 1,
              publishedAt: data.publishedAt || new Date().toISOString(),
              publishedBy: data.publishedBy || undefined,
              items: normalizedItems,
              activeDays: extractActiveWeekdays(normalizedItems),
              notes: data.notes || '',
              createdAt: data.createdAt || new Date().toISOString(),
              updatedAt: data.updatedAt || new Date().toISOString(),
            } as RecurringSchedule;
          }
        }
        return null;
      },
      metrics: {
        collection: 'schedules',
        label: 'published_schedule_doc',
        source: 'scheduleService.subscribeToPublishedSchedule',
      },
    }
  );
}

/**
 * Subscribes in real time to date-specific overrides (cancellations and reschedules) for a class.
 * Deduplicated via createSharedSubscription and bounded to 100 overrides.
 */
export function subscribeToScheduleOverrides(
  classId: string,
  onUpdate: (overrides: ScheduleOverrideItem[]) => void
): () => void {
  const trimmedClass = String(classId || '').trim();
  if (!db || !trimmedClass) {
    onUpdate([]);
    return () => {};
  }

  return createSharedSubscription<ScheduleOverrideItem[]>(
    `scheduleOverrides:${trimmedClass.toLowerCase()}`,
    (emit) => {
      try {
        const tracker = recordListenerStart({
          collection: 'scheduleOverrides',
          label: 'schedule_overrides_by_class',
          source: 'scheduleService.subscribeToScheduleOverrides',
        });
        const colRef = collection(db, 'scheduleOverrides');
        const q = query(colRef, where('classId', '==', trimmedClass), limit(100));

        const unsub = onSnapshot(
          q,
          (snapshot) => {
            tracker.recordSnapshot(snapshot.size, isSnapshotFromCache(snapshot));
            const overrides: ScheduleOverrideItem[] = [];
            snapshot.forEach((docSnap) => {
              const data = docSnap.data();
              overrides.push({
                id: docSnap.id,
                classId: data.classId,
                date: data.date,
                entryId: data.entryId,
                type: data.type,
                rescheduledStartTime: data.rescheduledStartTime,
                rescheduledEndTime: data.rescheduledEndTime,
                rescheduledRoom: data.rescheduledRoom,
                rescheduledTeacher: data.rescheduledTeacher,
                reason: data.reason,
                cancellationReason: data.cancellationReason ?? data.reason ?? null,
                cancellationNote: data.cancellationNote ?? null,
                cancelledByUid: data.cancelledByUid,
                cancelledByName: data.cancelledByName,
                cancelledAt: data.cancelledAt,
                restoredAt: data.restoredAt ?? null,
                restoredByName: data.restoredByName ?? null,
                exceptionId: data.exceptionId || docSnap.id,
                sectionId: data.sectionId,
                academicClassId: data.academicClassId,
                subjectId: data.subjectId,
                createdAt: data.createdAt || new Date().toISOString(),
                createdBy: data.createdBy,
              });
            });
            emit(overrides);
          },
          (err) => {
            console.info('[Schedule Service] Overrides listener notice:', err.message);
            if (typeof navigator === 'undefined' || navigator.onLine !== false) {
              emit([]);
            }
          }
        );

        return () => {
          unsub();
          tracker.recordEnd();
        };
      } catch (err) {
        console.info('[Schedule Service] Overrides subscription init notice:', err);
        if (typeof navigator === 'undefined' || navigator.onLine !== false) {
          emit([]);
        }
        return () => {};
      }
    },
    onUpdate,
    {
      metrics: {
        collection: 'scheduleOverrides',
        label: 'schedule_overrides_by_class',
        source: 'scheduleService.subscribeToScheduleOverrides',
      },
    }
  );
}

export type ScheduleValidationFailureReason =
  | 'missing'
  | 'draft'
  | 'invalid'
  | 'class_mismatch';

export interface ValidatePublishedScheduleResult {
  valid: boolean;
  schedule: RecurringSchedule | null;
  reason?: ScheduleValidationFailureReason;
}

/**
 * Validates and normalizes a Firestore `schedules/schedule_*` document before applying
 * it to the Student Portal. Rejects drafts, malformed records, or wrong-class documents.
 */
export function validateAndNormalizePublishedSchedule(
  rawDoc: {
    exists: boolean;
    id: string;
    data: Record<string, any> | undefined | null;
  },
  expectedClassId: string
): ValidatePublishedScheduleResult {
  if (!rawDoc.exists || !rawDoc.data || typeof rawDoc.data !== 'object') {
    return { valid: false, schedule: null, reason: 'missing' };
  }

  const data = rawDoc.data;
  const rawStatus = String(data.status || '').trim().toLowerCase();
  if (rawStatus === 'draft') {
    return { valid: false, schedule: null, reason: 'draft' };
  }
  if (rawStatus !== 'published' || !Array.isArray(data.items)) {
    return { valid: false, schedule: null, reason: 'invalid' };
  }

  if (data.classId && expectedClassId) {
    if (cleanClassId(String(data.classId)) !== cleanClassId(expectedClassId)) {
      return { valid: false, schedule: null, reason: 'class_mismatch' };
    }
  }

  const validRawItems = data.items.filter(
    (entry: any) =>
      entry &&
      typeof entry === 'object' &&
      typeof entry.subjectName === 'string' &&
      entry.subjectName.trim().length > 0 &&
      typeof entry.startTime === 'string' &&
      typeof entry.endTime === 'string'
  );

  if (data.items.length > 0 && validRawItems.length === 0) {
    return { valid: false, schedule: null, reason: 'invalid' };
  }

  const normalizedItems = normalizeScheduleEntries(validRawItems);
  const rawVersion = Number(data.publishedVersion);
  const publishedVersion =
    Number.isFinite(rawVersion) && rawVersion > 0 ? Math.floor(rawVersion) : 1;

  const schedule: RecurringSchedule = {
    id: rawDoc.id,
    classId: String(data.classId || expectedClassId),
    semester: String(data.semester || 'Fall 2026'),
    startDate: String(data.startDate || '2026-09-01'),
    endDate: String(data.endDate || '2027-01-31'),
    status: 'published',
    publishedVersion,
    publishedAt: String(data.publishedAt || data.updatedAt || ''),
    publishedBy: data.publishedBy || undefined,
    items: normalizedItems,
    activeDays: extractActiveWeekdays(normalizedItems),
    notes: String(data.notes || ''),
    createdAt: String(data.createdAt || data.publishedAt || ''),
    updatedAt: String(data.updatedAt || data.publishedAt || ''),
  };

  return { valid: true, schedule };
}

export function buildScheduleContentSignature(schedule: RecurringSchedule | null | undefined): string {
  if (!schedule) return 'none';
  const sortedItems = normalizeScheduleEntries(schedule.items)
    .map((it) => ({
      id: it.id,
      subjectId: it.subjectId,
      subjectName: it.subjectName,
      day: it.day,
      startTime: it.startTime,
      endTime: it.endTime,
      room: it.room || '',
      teacherName: it.teacherName || '',
    }))
    .sort((a, b) => `${a.day}|${a.startTime}|${a.id}`.localeCompare(`${b.day}|${b.startTime}|${b.id}`));

  return JSON.stringify({
    classId: cleanClassId(schedule.classId || ''),
    semester: schedule.semester || '',
    startDate: schedule.startDate || '',
    endDate: schedule.endDate || '',
    notes: schedule.notes || '',
    items: sortedItems,
  });
}

export interface EvaluateScheduleUpdateResult {
  status:
    | 'applied'
    | 'up_to_date'
    | 'ignored_draft'
    | 'ignored_invalid'
    | 'no_published_schedule';
  changed: boolean;
  schedule: RecurringSchedule | null;
  message: string;
}

/**
 * Compares a newly fetched published schedule against the currently displayed schedule.
 * Atomically approves replacement ONLY when the fetched schedule is valid, published,
 * and newer (higher `publishedVersion`, or newer timestamp with changed content on matching version).
 * Never downgrades or wipes an existing valid schedule.
 */
export function evaluatePublishedScheduleUpdate(
  current: RecurringSchedule | null,
  validation: ValidatePublishedScheduleResult
): EvaluateScheduleUpdateResult {
  if (!validation.valid || !validation.schedule) {
    if (validation.reason === 'draft') {
      return {
        status: 'ignored_draft',
        changed: false,
        schedule: current,
        message: 'Draft schedule ignored. Keeping your published timetable.',
      };
    }
    if (validation.reason === 'invalid' || validation.reason === 'class_mismatch') {
      return {
        status: 'ignored_invalid',
        changed: false,
        schedule: current,
        message: 'Received invalid schedule data. Kept your existing timetable.',
      };
    }
    if (current) {
      return {
        status: 'up_to_date',
        changed: false,
        schedule: current,
        message: 'Already up to date',
      };
    }
    return {
      status: 'no_published_schedule',
      changed: false,
      schedule: null,
      message: 'No published timetable found yet for your class.',
    };
  }

  const fetched = validation.schedule;
  if (!current) {
    return {
      status: 'applied',
      changed: true,
      schedule: fetched,
      message: `New schedule published and applied (v${fetched.publishedVersion})`,
    };
  }

  const currentVer = Number(current.publishedVersion || 1);
  const fetchedVer = Number(fetched.publishedVersion || 1);

  if (fetchedVer > currentVer) {
    return {
      status: 'applied',
      changed: true,
      schedule: fetched,
      message: `New schedule published and applied (v${fetchedVer})`,
    };
  }

  if (fetchedVer < currentVer) {
    return {
      status: 'up_to_date',
      changed: false,
      schedule: current,
      message: 'Already up to date',
    };
  }

  // Same version number: verify whether structural content changed with a >= timestamp
  const currentSig = buildScheduleContentSignature(current);
  const fetchedSig = buildScheduleContentSignature(fetched);
  const currentTs = Date.parse(current.updatedAt || current.publishedAt || '') || 0;
  const fetchedTs = Date.parse(fetched.updatedAt || fetched.publishedAt || '') || 0;

  if (fetchedSig !== currentSig && (fetchedTs === 0 || currentTs === 0 || fetchedTs >= currentTs)) {
    return {
      status: 'applied',
      changed: true,
      schedule: fetched,
      message: `New schedule published and applied (v${fetchedVer})`,
    };
  }

  return {
    status: 'up_to_date',
    changed: false,
    schedule: current,
    message: 'Already up to date',
  };
}

export interface FetchPublishedScheduleOnceParams {
  classId: string;
  uid?: string;
  mode: 'initial' | 'manual';
  currentSchedule?: RecurringSchedule | null;
  includeOverridesOnManual?: boolean;
  isCancelled?: () => boolean;
  isOnline?: () => boolean;
  fetchScheduleDoc?: (classId: string, mode: 'initial' | 'manual') => Promise<{
    exists: boolean;
    id: string;
    data: Record<string, any> | null;
    fromCache: boolean;
  }>;
  fetchOverridesDocs?: (classId: string) => Promise<{
    overrides: ScheduleOverrideItem[];
    fromCache: boolean;
  }>;
}

export interface FetchPublishedScheduleOnceResult {
  ok: boolean;
  outcome:
    | 'applied'
    | 'up_to_date'
    | 'ignored_draft'
    | 'ignored_invalid'
    | 'no_published_schedule'
    | 'offline'
    | 'error'
    | 'cancelled';
  changed: boolean;
  schedule: RecurringSchedule | null;
  overrides?: ScheduleOverrideItem[];
  fromCache: boolean;
  checkedAtMs: number;
  deduplicated: boolean;
  preservedExisting: boolean;
  message: string;
  error?: string;
}

let activeScheduleSessionEpoch = 1;
const inFlightScheduleFetches = new Map<string, Promise<FetchPublishedScheduleOnceResult>>();

export function clearInFlightScheduleFetches(): void {
  activeScheduleSessionEpoch += 1;
  inFlightScheduleFetches.clear();
}

export function getActiveInFlightScheduleFetchCount(): number {
  return inFlightScheduleFetches.size;
}

async function defaultFetchScheduleDoc(
  classId: string,
  mode: 'initial' | 'manual'
): Promise<{
  exists: boolean;
  id: string;
  data: Record<string, any> | null;
  fromCache: boolean;
}> {
  if (!db) {
    throw new Error('Firestore database client is not initialized.');
  }
  const cleanId = cleanClassId(classId);
  const docRef = doc(db, 'schedules', `schedule_${cleanId}`);
  const snap =
    mode === 'manual'
      ? await getDocFromServer(docRef)
      : await getDocFromServer(docRef).catch(() => getDoc(docRef));

  return {
    exists: snap.exists(),
    id: snap.id,
    data: snap.exists() ? (snap.data() as Record<string, any>) : null,
    fromCache: isSnapshotFromCache(snap),
  };
}

async function defaultFetchOverridesDocs(classId: string): Promise<{
  overrides: ScheduleOverrideItem[];
  fromCache: boolean;
}> {
  if (!db) return { overrides: [], fromCache: false };
  const trimmedClass = String(classId || '').trim();
  const q = query(collection(db, 'scheduleOverrides'), where('classId', '==', trimmedClass), limit(100));
  const snap = await getDocsFromServer(q);
  const overrides: ScheduleOverrideItem[] = [];
  snap.forEach((docSnap) => {
    const data = docSnap.data();
    overrides.push({
      id: docSnap.id,
      classId: data.classId,
      date: data.date,
      entryId: data.entryId,
      type: data.type,
      rescheduledStartTime: data.rescheduledStartTime,
      rescheduledEndTime: data.rescheduledEndTime,
      rescheduledRoom: data.rescheduledRoom,
      rescheduledTeacher: data.rescheduledTeacher,
      reason: data.reason,
      cancellationReason: data.cancellationReason ?? data.reason ?? null,
      cancellationNote: data.cancellationNote ?? null,
      cancelledByUid: data.cancelledByUid,
      cancelledByName: data.cancelledByName,
      cancelledAt: data.cancelledAt,
      restoredAt: data.restoredAt ?? null,
      restoredByName: data.restoredByName ?? null,
      exceptionId: data.exceptionId || docSnap.id,
      sectionId: data.sectionId,
      academicClassId: data.academicClassId,
      subjectId: data.subjectId,
      createdAt: data.createdAt || new Date().toISOString(),
      createdBy: data.createdBy,
    });
  });
  return {
    overrides,
    fromCache: isSnapshotFromCache(snap),
  };
}

/**
 * Performs a bounded, server-backed one-shot check for a class's published schedule,
 * validating schema/status/class and comparing `publishedVersion` before applying updates.
 */
export async function fetchPublishedScheduleOnce(
  params: FetchPublishedScheduleOnceParams
): Promise<FetchPublishedScheduleOnceResult> {
  const cleanId = cleanClassId(params.classId || '');
  const cleanUid = String(params.uid || '').trim();
  const currentSchedule = params.currentSchedule ?? null;

  if (!cleanId) {
    return {
      ok: false,
      outcome: 'error',
      changed: false,
      schedule: currentSchedule,
      fromCache: false,
      checkedAtMs: Date.now(),
      deduplicated: false,
      preservedExisting: true,
      message: 'Class assignment is not ready yet.',
      error: 'Missing classId.',
    };
  }

  const online = params.isOnline
    ? params.isOnline()
    : typeof navigator === 'undefined' || navigator.onLine !== false;

  if (!online) {
    return {
      ok: false,
      outcome: 'offline',
      changed: false,
      schedule: currentSchedule,
      fromCache: true,
      checkedAtMs: Date.now(),
      deduplicated: false,
      preservedExisting: true,
      message: 'You are offline. Showing your last saved schedule.',
      error: 'Device is offline.',
    };
  }

  const requestKey = `${cleanUid || 'anon'}::${cleanId}::${params.mode}`;
  const existingPromise = inFlightScheduleFetches.get(requestKey);
  if (existingPromise) {
    const shared = await existingPromise;
    if (params.isCancelled?.()) {
      return {
        ...shared,
        ok: false,
        outcome: 'cancelled',
        deduplicated: true,
        preservedExisting: true,
      };
    }
    return {
      ...shared,
      deduplicated: true,
    };
  }

  const capturedEpoch = activeScheduleSessionEpoch;
  let runnerPromise: Promise<FetchPublishedScheduleOnceResult> | undefined;
  runnerPromise = (async () => {
    const startedAt = Date.now();
    try {
      const fetchDoc = params.fetchScheduleDoc || defaultFetchScheduleDoc;
      const rawDoc = await fetchDoc(params.classId, params.mode);
      const finishedAt = Date.now();

      recordOneShotRead({
        collection: 'schedules',
        label: 'published_schedule_doc',
        source: 'scheduleService.fetchPublishedScheduleOnce',
        operation: 'getDoc',
        docCount: rawDoc.exists ? 1 : 0,
        fromCache: rawDoc.fromCache,
        durationMs: finishedAt - startedAt,
        fetchMode: params.mode,
      });

      if (capturedEpoch !== activeScheduleSessionEpoch || params.isCancelled?.()) {
        return {
          ok: false,
          outcome: 'cancelled',
          changed: false,
          schedule: currentSchedule,
          fromCache: rawDoc.fromCache,
          checkedAtMs: finishedAt,
          deduplicated: false,
          preservedExisting: true,
          message: 'Schedule check cancelled after navigation or account switch.',
        };
      }

      const validation = validateAndNormalizePublishedSchedule(rawDoc, params.classId);
      const evaluation = evaluatePublishedScheduleUpdate(currentSchedule, validation);

      // Optionally also refresh bounded overrides on manual check
      let refreshedOverrides: ScheduleOverrideItem[] | undefined;
      if (params.includeOverridesOnManual && params.mode === 'manual') {
        try {
          const ovFetcher = params.fetchOverridesDocs || defaultFetchOverridesDocs;
          const ovStartedAt = Date.now();
          const ovRes = await ovFetcher(params.classId);
          recordOneShotRead({
            collection: 'scheduleOverrides',
            label: 'schedule_overrides_by_class',
            source: 'scheduleService.fetchPublishedScheduleOnce',
            operation: 'getDocs',
            docCount: ovRes.overrides.length,
            fromCache: ovRes.fromCache,
            durationMs: Date.now() - ovStartedAt,
            fetchMode: 'manual',
          });
          refreshedOverrides = ovRes.overrides;
        } catch {
          // Non-fatal: keep existing overrides if override refresh fails
        }
      }

      return {
        ok: true,
        outcome: evaluation.status,
        changed: evaluation.changed,
        schedule: evaluation.schedule,
        overrides: refreshedOverrides,
        fromCache: rawDoc.fromCache,
        checkedAtMs: finishedAt,
        deduplicated: false,
        preservedExisting: !evaluation.changed,
        message: evaluation.message,
      };
    } catch (err: any) {
      const failedAt = Date.now();
      if (capturedEpoch !== activeScheduleSessionEpoch || params.isCancelled?.()) {
        return {
          ok: false,
          outcome: 'cancelled',
          changed: false,
          schedule: currentSchedule,
          fromCache: false,
          checkedAtMs: failedAt,
          deduplicated: false,
          preservedExisting: true,
          message: 'Schedule check cancelled.',
        };
      }
      const friendly =
        'Unable to reach server for schedule updates. Showing your existing timetable.';
      return {
        ok: false,
        outcome: 'error',
        changed: false,
        schedule: currentSchedule,
        fromCache: false,
        checkedAtMs: failedAt,
        deduplicated: false,
        preservedExisting: true,
        message: friendly,
        error: err?.message || friendly,
      };
    } finally {
      if (runnerPromise && inFlightScheduleFetches.get(requestKey) === runnerPromise) {
        inFlightScheduleFetches.delete(requestKey);
      }
    }
  })();

  inFlightScheduleFetches.set(requestKey, runnerPromise);
  return runnerPromise;
}

/**
 * Fetches one-shot published schedule for a class
 */
export async function getPublishedSchedule(classId: string): Promise<RecurringSchedule | null> {
  const cleanId = cleanClassId(classId);
  try {
    const docRef = doc(db, 'schedules', `schedule_${cleanId}`);
    const snap = await getDoc(docRef);
    const validation = validateAndNormalizePublishedSchedule(
      {
        exists: snap.exists(),
        id: snap.id,
        data: snap.exists() ? (snap.data() as Record<string, any>) : null,
      },
      classId
    );
    return validation.valid ? validation.schedule : null;
  } catch (err) {
    console.info('[Schedule Service] Fetch published notice:', err);
  }
  return null;
}

/**
 * Fetches current draft schedule for CR review
 */
export async function getScheduleDraft(classId: string): Promise<RecurringSchedule | null> {
  const cleanId = cleanClassId(classId);
  try {
    const docRef = doc(db, 'scheduleDrafts', `draft_${cleanId}`);
    const snap = await getDoc(docRef);
    if (snap.exists()) {
      const data = snap.data();
      const normalizedItems = normalizeScheduleEntries(data.items);
      return {
        id: snap.id,
        classId: data.classId || classId,
        assignedClass: data.assignedClass || data.classId || classId,
        sectionId: data.sectionId || undefined,
        semester: data.semester || 'Fall 2026',
        startDate: data.startDate || '2026-09-01',
        endDate: data.endDate || '2027-01-31',
        status: 'draft',
        publishedVersion: data.publishedVersion || 0,
        items: normalizedItems,
        activeDays: extractActiveWeekdays(normalizedItems),
        notes: data.notes || '',
        createdAt: data.createdAt || new Date().toISOString(),
        updatedAt: data.updatedAt || new Date().toISOString(),
      };
    }
  } catch (err) {
    console.info('[Schedule Service] Fetch draft notice:', err);
  }
  return null;
}

/**
 * Saves or updates a recurring schedule draft in Firestore
 */
export async function saveScheduleDraft(
  draft: RecurringSchedule
): Promise<{ success: boolean; error?: string }> {
  const cleanId = cleanClassId(draft.classId);
  const docId = `draft_${cleanId}`;

  try {
    const normalizedItems = normalizeScheduleEntries(draft.items);
    const activeDays = extractActiveWeekdays(normalizedItems);

    const payload = sanitizePayload({
      ...draft,
      id: docId,
      assignedClass: draft.assignedClass || draft.classId,
      sectionId: draft.sectionId || undefined,
      status: 'draft',
      items: normalizedItems,
      activeDays,
      updatedAt: new Date().toISOString(),
      serverUpdatedAt: serverTimestamp(),
    });

    await setDoc(doc(db, 'scheduleDrafts', docId), payload);
    return { success: true };
  } catch (err: any) {
    console.error('[Schedule Service] Save draft error:', err);
    return { success: false, error: err?.message || 'Failed to save schedule draft.' };
  }
}

/**
 * Confirms and publishes a verified recurring weekly timetable for a class/section.
 * Immediately makes it authoritative for all students in real time.
 */
export async function publishSchedule(
  schedule: RecurringSchedule,
  crUser: { uid: string; email: string; name: string; role?: 'cr' | 'gr' }
): Promise<{ success: boolean; version?: number; error?: string }> {
  const cleanId = cleanClassId(schedule.classId);
  const scheduleDocId = `schedule_${cleanId}`;
  const repRoleLabel = crUser.role === 'gr' ? 'GR' : 'CR';

  try {
    const checked = schedule.items.length ? await checkTeachingConflicts(schedule) : { conflicts: [], guards: [] };
    if (!checked) return { success: false, error: 'Teacher availability could not be verified. Save your draft and retry.' };
    if (checked.conflicts.length) {
      const slots = schedule.items.filter(i => checked.conflicts.includes(i.id))
        .map(i => [i.teacherName, i.subjectName, i.day, i.startTime + ' – ' + i.endTime].filter(Boolean).join(' · '));
      return { success: false, error: 'Teacher already booked in another section. Change the time before publishing.\n' + slots.join('\n') };
    }
    // 1. Get current version if schedule doc exists
    let newVersion = 1;
    let existingSectionId = schedule.sectionId;
    const currentSnap = await getDoc(doc(db, 'schedules', scheduleDocId));
    if (currentSnap.exists()) {
      const currData = currentSnap.data();
      if (currData.publishedVersion && typeof currData.publishedVersion === 'number') {
        newVersion = currData.publishedVersion + 1;
      }
      if (!existingSectionId && currData.sectionId) {
        existingSectionId = currData.sectionId;
      }
    }

    const publishedAt = new Date().toISOString();
    const normalizedItems = normalizeScheduleEntries(schedule.items);
    const activeDays = extractActiveWeekdays(normalizedItems);

    const publishedPayload = sanitizePayload({
      id: scheduleDocId,
      classId: schedule.classId,
      assignedClass: schedule.assignedClass || schedule.classId,
      sectionId: existingSectionId || undefined,
      semester: schedule.semester || 'Fall 2026',
      startDate: schedule.startDate,
      endDate: schedule.endDate,
      status: 'published',
      publishedVersion: newVersion,
      publishedAt,
      publishedBy: {
        uid: crUser.uid,
        email: crUser.email,
        name: crUser.name,
        role: crUser.role || 'cr',
      },
      items: normalizedItems,
      activeDays,
      notes: schedule.notes || '',
      createdAt: schedule.createdAt || publishedAt,
      updatedAt: publishedAt,
      serverUpdatedAt: serverTimestamp(),
    });

    // 2. Persist authoritative published schedule document
    await runTransaction(db, async tx => {
      const snapshots = await Promise.all(checked.guards.map(g => tx.get(doc(db, 'schedules', g.id))));
      for (const [index, snap] of snapshots.entries()) {
        const record = snap.data();
        const version = record ? String(record.updatedAt || record.publishedAt || '').trim() : null;
        if (version !== checked.guards[index].version) {
          throw new Error('Another timetable changed. Retry to check teacher availability again.');
        }
      }
      tx.set(doc(db, 'schedules', scheduleDocId), publishedPayload);
    });

    // 3. Archive version in scheduleHistory for rollbacks and auditability
    const historyDocId = `${cleanId}_v${newVersion}`;
    const historyPayload = sanitizePayload({
      id: historyDocId,
      scheduleId: scheduleDocId,
      classId: schedule.classId,
      assignedClass: schedule.assignedClass || schedule.classId,
      sectionId: existingSectionId || undefined,
      semester: schedule.semester || 'Fall 2026',
      version: newVersion,
      startDate: schedule.startDate,
      endDate: schedule.endDate,
      publishedAt,
      publishedBy: {
        uid: crUser.uid,
        email: crUser.email,
        name: crUser.name,
        role: crUser.role || 'cr',
      },
      items: normalizedItems,
      activeDays,
      totalClasses: normalizedItems.length,
      serverCreatedAt: serverTimestamp(),
    });
    await setDoc(doc(db, 'scheduleHistory', historyDocId), historyPayload);

    // 4. Mirror authoritative published items & metadata into draft so draft never drifts on reload/restore
    const draftDocId = `draft_${cleanId}`;
    await setDoc(
      doc(db, 'scheduleDrafts', draftDocId),
      sanitizePayload({
        id: draftDocId,
        classId: schedule.classId,
        assignedClass: schedule.assignedClass || schedule.classId,
        sectionId: existingSectionId || undefined,
        semester: schedule.semester || 'Fall 2026',
        status: 'published',
        publishedVersion: newVersion,
        items: normalizedItems,
        activeDays,
        notes: schedule.notes || '',
        createdAt: schedule.createdAt || publishedAt,
        updatedAt: publishedAt,
        startDate: schedule.startDate,
        endDate: schedule.endDate,
        serverUpdatedAt: serverTimestamp(),
      })
    );

    // 5. Record audit log
    await recordAuditLog({
      action: 'Weekly Schedule Published',
      performedBy: crUser.email,
      details: `${repRoleLabel} ${crUser.name} published Weekly Timetable v${newVersion} for ${schedule.classId} (${normalizedItems.length} classes across ${activeDays.length} days; Valid: ${schedule.startDate} to ${schedule.endDate})`,
      category: 'academic',
      status: 'success',
    });

    // 6. Sync server schedule config for 7:00 AM PKT & T-30m reminders + notify section
    triggerSectionScheduleSync(publishedPayload).catch(() => {});
    const ttNotif = formatTimetableMinimalPayload({
      assignedClass: schedule.classId,
      classCount: normalizedItems.length,
      dayCount: activeDays.length,
      startDate: schedule.startDate,
      endDate: schedule.endDate,
    });
    triggerUnifiedNotificationBroadcast({
      category: 'scheduleReminders',
      eventType: 'timetable_published',
      title: ttNotif.title,
      body: ttNotif.body,
      url: ttNotif.url,
      eventId: `tt_${cleanId}_v${newVersion}`,
      audienceRoles: ['student', 'cr', 'gr'],
      targetClass: schedule.classId,
      actionTab: 'schedule',
    }).catch(() => {});

    return { success: true, version: newVersion };
  } catch (err: any) {
    console.error('[Schedule Service] Publish error:', err);
    return { success: false, error: err?.message || 'Failed to publish official schedule.' };
  }
}

export interface ScheduleEntriesDeletionDeps {
  getPublishedSchedule: (classId: string) => Promise<RecurringSchedule | null>;
  saveDraftDocument: (draftDocId: string, draft: RecurringSchedule) => Promise<void>;
  savePublishedDocument: (scheduleDocId: string, published: RecurringSchedule) => Promise<void>;
  saveHistoryDocument: (historyDocId: string, history: ScheduleHistoryRecord) => Promise<void>;
  listClassOverrides: (classId: string) => Promise<ScheduleOverrideItem[]>;
  deleteOverrideDocument: (overrideId: string) => Promise<void>;
  recordAudit: (entry: {
    action: string;
    performedBy: string;
    details: string;
    category: 'academic';
    status: 'success';
  }) => Promise<void>;
  now?: () => string;
}

export function buildScheduleEntriesDeletionExecutor(deps: ScheduleEntriesDeletionDeps) {
  return async function executeDeleteScheduleEntries(params: {
    workingDraft: RecurringSchedule;
    entryIdsToDelete: string[];
    crUser: { uid: string; email: string; name: string; role?: 'cr' | 'gr' };
    reasonLabel?: string;
  }): Promise<DeleteScheduleEntriesResult> {
    const uniqueIds = Array.from(new Set(params.entryIdsToDelete.filter(Boolean)));
    if (uniqueIds.length === 0) {
      return {
        success: false,
        error: 'No schedule class entries were selected for deletion.',
        removedFromDraftCount: 0,
        removedFromPublishedCount: 0,
        removedOverridesCount: 0,
        publishedSynced: false,
      };
    }

    const classId = params.workingDraft.classId;
    const sectionId = params.workingDraft.sectionId;
    const assignedClass = params.workingDraft.assignedClass || classId;
    const repRoleLabel = params.crUser.role === 'gr' ? 'GR' : 'CR';
    const cleanId = cleanClassId(classId);
    const draftDocId = `draft_${cleanId}`;
    const scheduleDocId = `schedule_${cleanId}`;
    const nowIso = deps.now ? deps.now() : new Date().toISOString();

    try {
      // 1. Read authoritative live published schedule from Firestore (never trust stale client state)
      const authoritativePublished = await deps.getPublishedSchedule(classId);

      // 2. Compute updated draft & selective live published schedule updates
      const {
        nextDraft,
        nextPublished,
        removedFromDraftCount,
        removedFromPublishedCount,
        publishedChanged,
      } = applyScheduleEntriesDeletion({
        draft: params.workingDraft,
        published: authoritativePublished,
        entryIdsToDelete: uniqueIds,
        nowIso,
      });

      const resolvedSectionId = sectionId || authoritativePublished?.sectionId;

      const draftToPersist: RecurringSchedule = {
        ...nextDraft,
        id: draftDocId,
        classId,
        assignedClass,
        ...(resolvedSectionId ? { sectionId: resolvedSectionId } : {}),
        status: 'draft',
      };

      // 3. Persist updated live published schedule first when applicable so students sync immediately
      // and authorization failures abort before mutating the draft.
      let newVersion: number | undefined;
      if (publishedChanged && nextPublished) {
        newVersion = nextPublished.publishedVersion || 1;
        const publishedToPersist: RecurringSchedule = {
          ...nextPublished,
          id: scheduleDocId,
          classId,
          assignedClass,
          ...(resolvedSectionId ? { sectionId: resolvedSectionId } : {}),
          status: 'published',
          publishedBy: {
            uid: params.crUser.uid,
            email: params.crUser.email,
            name: params.crUser.name,
          },
        };

        await deps.savePublishedDocument(scheduleDocId, publishedToPersist);

        const historyDocId = `${cleanId}_v${newVersion}`;
        await deps.saveHistoryDocument(historyDocId, {
          id: historyDocId,
          scheduleId: scheduleDocId,
          classId,
          assignedClass,
          ...(resolvedSectionId ? { sectionId: resolvedSectionId } : {}),
          semester: publishedToPersist.semester || 'Fall 2026',
          version: newVersion,
          startDate: publishedToPersist.startDate || '2026-09-01',
          endDate: publishedToPersist.endDate || '2027-01-31',
          publishedAt: nowIso,
          publishedBy: {
            uid: params.crUser.uid,
            email: params.crUser.email,
            name: params.crUser.name,
            role: params.crUser.role || 'cr',
          },
          items: publishedToPersist.items,
          activeDays: publishedToPersist.activeDays || [],
          totalClasses: publishedToPersist.items.length,
        });
      }

      // 4. Persist authoritative draft document (explicitly overwriting items, including empty [])
      await deps.saveDraftDocument(draftDocId, draftToPersist);

      // 5. Automatically delete any date-specific overrides linked to the deleted entryIds
      const deleteIdSet = new Set(uniqueIds);
      const classOverrides = await deps.listClassOverrides(classId);
      const linkedOverrides = classOverrides.filter((ov) => deleteIdSet.has(ov.entryId));
      for (const ov of linkedOverrides) {
        await deps.deleteOverrideDocument(ov.id);
      }

      // 6. Append audit log (non-blocking if logging fails after verified primary mutations)
      try {
        await deps.recordAudit({
          action:
            uniqueIds.length > 1
              ? 'Weekly Schedule Day Cleared'
              : 'Weekly Schedule Class Deleted',
          performedBy: params.crUser.email,
          details: `${repRoleLabel} ${params.crUser.name} permanently deleted ${removedFromDraftCount || uniqueIds.length} class entry(ies) for ${classId}${params.reasonLabel ? ` (${params.reasonLabel})` : ''}. Live student schedule synced: ${publishedChanged ? `Yes (v${newVersion})` : 'No live entries affected'}. Linked exceptions removed: ${linkedOverrides.length}.`,
          category: 'academic',
          status: 'success',
        });
      } catch (auditErr) {
        console.info('[Schedule Service] Non-fatal audit log notice after delete:', auditErr);
      }

      if (publishedChanged && nextPublished) {
        triggerSectionScheduleSync({
          id: scheduleDocId,
          classId,
          semester: nextPublished.semester,
          startDate: nextPublished.startDate,
          endDate: nextPublished.endDate,
          items: nextPublished.items || [],
          status: 'published',
        }).catch(() => {});
      }

      return {
        success: true,
        updatedDraft: draftToPersist,
        updatedPublished: publishedChanged ? nextPublished : authoritativePublished,
        removedFromDraftCount,
        removedFromPublishedCount,
        removedOverridesCount: linkedOverrides.length,
        publishedSynced: publishedChanged,
        newVersion,
      };
    } catch (err: any) {
      console.error('[Schedule Service] Delete schedule entries error:', err);
      return {
        success: false,
        error:
          err?.message ||
          'Failed to permanently delete schedule class(es). Please check your connection and CR permissions.',
        removedFromDraftCount: 0,
        removedFromPublishedCount: 0,
        removedOverridesCount: 0,
        publishedSynced: false,
      };
    }
  };
}

/**
 * Permanently deletes one or more weekly schedule entries from the CR draft,
 * immediately updates the live published student schedule when affected,
 * archives a version snapshot, and removes linked date-specific exceptions.
 */
export const deleteScheduleEntries = buildScheduleEntriesDeletionExecutor({
  getPublishedSchedule,
  saveDraftDocument: async (draftDocId, draft) => {
    const payload = sanitizePayload({
      ...draft,
      id: draftDocId,
      status: 'draft',
      items: normalizeScheduleEntries(draft.items),
      activeDays: extractActiveWeekdays(draft.items),
      serverUpdatedAt: serverTimestamp(),
    });
    await setDoc(doc(db, 'scheduleDrafts', draftDocId), payload);
  },
  savePublishedDocument: async (scheduleDocId, published) => {
    const payload = sanitizePayload({
      ...published,
      id: scheduleDocId,
      status: 'published',
      items: normalizeScheduleEntries(published.items),
      activeDays: extractActiveWeekdays(published.items),
      serverUpdatedAt: serverTimestamp(),
    });
    await setDoc(doc(db, 'schedules', scheduleDocId), payload);
  },
  saveHistoryDocument: async (historyDocId, history) => {
    const payload = sanitizePayload({
      ...history,
      id: historyDocId,
      serverCreatedAt: serverTimestamp(),
    });
    await setDoc(doc(db, 'scheduleHistory', historyDocId), payload);
  },
  listClassOverrides: async (classId) => {
    const colRef = collection(db, 'scheduleOverrides');
    const q = query(colRef, where('classId', '==', classId));
    const snap = await getDocs(q);
    const results: ScheduleOverrideItem[] = [];
    snap.forEach((docSnap) => {
      const data = docSnap.data();
      results.push({
        id: docSnap.id,
        classId: data.classId,
        date: data.date,
        entryId: data.entryId,
        type: data.type,
        rescheduledStartTime: data.rescheduledStartTime,
        rescheduledEndTime: data.rescheduledEndTime,
        rescheduledRoom: data.rescheduledRoom,
        rescheduledTeacher: data.rescheduledTeacher,
        reason: data.reason,
        createdAt: data.createdAt,
        createdBy: data.createdBy,
      });
    });
    return results;
  },
  deleteOverrideDocument: async (overrideId) => {
    await deleteDoc(doc(db, 'scheduleOverrides', overrideId));
  },
  recordAudit: async (entry) => {
    await recordAuditLog(entry);
  },
});

/**
 * Saves a date-specific override (class cancellation or rescheduling) without altering future weeks
 */
export async function saveScheduleOverride(
  override: ScheduleOverrideItem
): Promise<{ success: boolean; error?: string }> {
  try {
    const docId = override.id || `${cleanClassId(override.classId)}_${override.date}_${override.entryId}`;
    const actorRoleLabel = override.createdBy?.role === 'gr' ? 'GR' : 'CR';
    const payload = sanitizePayload({
      ...override,
      id: docId,
      assignedClass: override.classId,
      updatedAt: new Date().toISOString(),
      serverUpdatedAt: serverTimestamp(),
    });

    await setDoc(doc(db, 'scheduleOverrides', docId), payload);
    void triggerSectionScheduleSync({ classId: override.classId, exceptionDate: override.date });

    await recordAuditLog({
      action: override.type === 'cancelled' ? 'Schedule Exception: Class Cancelled' : 'Schedule Exception: Class Rescheduled',
      performedBy: override.createdBy?.email || '',
      details: `${actorRoleLabel} ${override.createdBy?.name || 'Representative'} marked class ${override.entryId} on ${override.date} as ${override.type}. Reason: ${override.reason || 'None specified'}.`,
      category: 'academic',
      status: 'success',
    });

    const isCancelled = override.type === 'cancelled' || override.type === 'cancel';
    triggerUnifiedNotificationBroadcast({
      category: isCancelled ? 'cancellations' : 'scheduleReminders',
      eventType: isCancelled ? 'class_cancelled' : 'class_rescheduled',
      title: isCancelled ? 'Class Cancelled' : 'Class Rescheduled',
      body: isCancelled
        ? `${override.classId} class on ${override.date} has been cancelled.${override.reason ? ` (${override.reason})` : ''}`
        : `${override.classId} class on ${override.date} rescheduled to ${override.rescheduledStartTime || ''}–${override.rescheduledEndTime || ''}${override.rescheduledRoom ? ` (${override.rescheduledRoom})` : ''}.`,
      url: '/#schedule',
      eventId: `ov_${docId}_${Date.now()}`,
      audienceRoles: ['student', 'cr', 'gr'],
      targetClass: override.classId,
      actionTab: 'schedule',
    }).catch(() => {});

    return { success: true };
  } catch (err: any) {
    console.error('[Schedule Service] Save override error:', err);
    return { success: false, error: err?.message || 'Failed to save date-specific schedule exception.' };
  }
}

/**
 * Removes a date-specific override, restoring the default recurring timetable for that date
 */
export async function deleteScheduleOverride(
  overrideId: string,
  userEmail: string,
  classId?: string,
  exceptionDate?: string
): Promise<{ success: boolean; error?: string }> {
  try {
    await deleteDoc(doc(db, 'scheduleOverrides', overrideId));
    if (classId && exceptionDate) void triggerSectionScheduleSync({ classId, exceptionDate });

    await recordAuditLog({
      action: 'Schedule Exception Removed',
      performedBy: userEmail,
      details: `Schedule override ${overrideId} removed, restoring default recurring schedule.`,
      category: 'academic',
      status: 'success',
    });

    if (classId) {
      triggerUnifiedNotificationBroadcast({
        category: 'scheduleReminders',
        eventType: 'class_restored',
        title: 'Class Restored',
        body: `Regular recurring schedule restored for ${classId}.`,
        url: '/#schedule',
        eventId: `ov_del_${overrideId}_${Date.now()}`,
        audienceRoles: ['student', 'cr', 'gr'],
        targetClass: classId,
        actionTab: 'schedule',
      }).catch(() => {});
    }

    return { success: true };
  } catch (err: any) {
    console.error('[Schedule Service] Delete override error:', err);
    return { success: false, error: err?.message || 'Failed to delete schedule exception.' };
  }
}

/**
 * Retrieves the published version history for a class/section
 */
export async function getScheduleHistory(classId: string): Promise<ScheduleHistoryRecord[]> {
  try {
    const colRef = collection(db, 'scheduleHistory');
    const q = query(colRef, where('classId', '==', classId));
    const snap = await getDocs(q);

    const history: ScheduleHistoryRecord[] = [];
    snap.forEach((docSnap) => {
      const data = docSnap.data();
      history.push({
        id: docSnap.id,
        scheduleId: data.scheduleId,
        classId: data.classId,
        assignedClass: data.assignedClass || data.classId,
        sectionId: data.sectionId || undefined,
        semester: data.semester || 'Fall 2026',
        version: data.version || 1,
        startDate: data.startDate || '',
        endDate: data.endDate || '',
        publishedAt: data.publishedAt || '',
        publishedBy: data.publishedBy || { uid: '', email: '', name: 'System' },
        items: normalizeScheduleEntries(data.items || []),
        activeDays: data.activeDays || [],
        totalClasses: data.totalClasses || (data.items?.length || 0),
      });
    });

    // Sort descending by version
    history.sort((a, b) => b.version - a.version);
    return history;
  } catch (err) {
    console.info('[Schedule Service] Get history notice:', err);
    return [];
  }
}

/**
 * Restores a historical schedule version and publishes it as the new active version
 */
export async function restoreScheduleVersion(
  classId: string,
  versionRecord: ScheduleHistoryRecord,
  crUser: { uid: string; email: string; name: string; role?: 'cr' | 'gr' }
): Promise<{ success: boolean; version?: number; error?: string }> {
  const scheduleToRestore: RecurringSchedule = {
    id: `schedule_${cleanClassId(classId)}`,
    classId,
    assignedClass: versionRecord.assignedClass || classId,
    sectionId: versionRecord.sectionId,
    semester: versionRecord.semester || 'Fall 2026',
    startDate: versionRecord.startDate,
    endDate: versionRecord.endDate,
    status: 'published',
    publishedVersion: versionRecord.version,
    items: normalizeScheduleEntries(versionRecord.items),
    activeDays: versionRecord.activeDays,
    notes: `Restored from version ${versionRecord.version}`,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  return publishSchedule(scheduleToRestore, crUser);
}
