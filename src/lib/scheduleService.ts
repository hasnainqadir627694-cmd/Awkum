import { db } from './firebase';
import {
  doc,
  setDoc,
  getDoc,
  deleteDoc,
  collection,
  query,
  where,
  getDocs,
  onSnapshot,
  serverTimestamp,
} from 'firebase/firestore';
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
  version: number;
  startDate: string;
  endDate: string;
  publishedAt: string;
  publishedBy: {
    uid: string;
    email: string;
    name: string;
  };
  items: RecurringScheduleEntry[];
  activeDays: WeekdayCode[];
  totalClasses: number;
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
  const docRef = doc(db, 'schedules', `schedule_${cleanId}`);

  try {
    const unsubscribe = onSnapshot(
      docRef,
      (snapshot) => {
        if (snapshot.exists()) {
          const data = snapshot.data();
          if (data.status === 'published' && Array.isArray(data.items)) {
            const normalizedItems = normalizeScheduleEntries(data.items);
            const schedule: RecurringSchedule = {
              id: snapshot.id,
              classId: data.classId || classId,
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
            onUpdate(schedule);
            return;
          }
        }
        onUpdate(null);
      },
      (error) => {
        console.info('[Schedule Service] Real-time subscription notice:', error.message);
        if (typeof navigator === 'undefined' || navigator.onLine !== false) {
          onUpdate(null);
        }
      }
    );

    return unsubscribe;
  } catch (err) {
    console.info('[Schedule Service] Subscription init notice:', err);
    if (typeof navigator === 'undefined' || navigator.onLine !== false) {
      onUpdate(null);
    }
    return () => {};
  }
}

/**
 * Subscribes in real time to date-specific overrides (cancellations and reschedules) for a class
 */
export function subscribeToScheduleOverrides(
  classId: string,
  onUpdate: (overrides: ScheduleOverrideItem[]) => void
): () => void {
  try {
    const colRef = collection(db, 'scheduleOverrides');
    const q = query(colRef, where('classId', '==', classId));

    const unsubscribe = onSnapshot(
      q,
      (snapshot) => {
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
        onUpdate(overrides);
      },
      (err) => {
        console.info('[Schedule Service] Overrides listener notice:', err.message);
        if (typeof navigator === 'undefined' || navigator.onLine !== false) {
          onUpdate([]);
        }
      }
    );

    return unsubscribe;
  } catch (err) {
    console.info('[Schedule Service] Overrides subscription init notice:', err);
    if (typeof navigator === 'undefined' || navigator.onLine !== false) {
      onUpdate([]);
    }
    return () => {};
  }
}

/**
 * Fetches one-shot published schedule for a class
 */
export async function getPublishedSchedule(classId: string): Promise<RecurringSchedule | null> {
  const cleanId = cleanClassId(classId);
  try {
    const docRef = doc(db, 'schedules', `schedule_${cleanId}`);
    const snap = await getDoc(docRef);
    if (snap.exists()) {
      const data = snap.data();
      if (data.status === 'published') {
        const normalizedItems = normalizeScheduleEntries(data.items);
        return {
          id: snap.id,
          classId: data.classId || classId,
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
      }
    }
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
  crUser: { uid: string; email: string; name: string }
): Promise<{ success: boolean; version?: number; error?: string }> {
  const cleanId = cleanClassId(schedule.classId);
  const scheduleDocId = `schedule_${cleanId}`;

  try {
    // 1. Get current version if schedule doc exists
    let newVersion = 1;
    const currentSnap = await getDoc(doc(db, 'schedules', scheduleDocId));
    if (currentSnap.exists()) {
      const currData = currentSnap.data();
      if (currData.publishedVersion && typeof currData.publishedVersion === 'number') {
        newVersion = currData.publishedVersion + 1;
      }
    }

    const publishedAt = new Date().toISOString();
    const normalizedItems = normalizeScheduleEntries(schedule.items);
    const activeDays = extractActiveWeekdays(normalizedItems);

    const publishedPayload = sanitizePayload({
      id: scheduleDocId,
      classId: schedule.classId,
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
      },
      items: normalizedItems,
      activeDays,
      notes: schedule.notes || '',
      createdAt: schedule.createdAt || publishedAt,
      updatedAt: publishedAt,
      serverUpdatedAt: serverTimestamp(),
    });

    // 2. Persist authoritative published schedule document
    await setDoc(doc(db, 'schedules', scheduleDocId), publishedPayload);

    // 3. Archive version in scheduleHistory for rollbacks and auditability
    const historyDocId = `${cleanId}_v${newVersion}`;
    const historyPayload = sanitizePayload({
      id: historyDocId,
      scheduleId: scheduleDocId,
      classId: schedule.classId,
      version: newVersion,
      startDate: schedule.startDate,
      endDate: schedule.endDate,
      publishedAt,
      publishedBy: {
        uid: crUser.uid,
        email: crUser.email,
        name: crUser.name,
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
      details: `CR ${crUser.name} published Weekly Timetable v${newVersion} for ${schedule.classId} (${normalizedItems.length} classes across ${activeDays.length} days; Valid: ${schedule.startDate} to ${schedule.endDate})`,
      category: 'academic',
      status: 'success',
    });

    // 6. Sync server schedule config for 7:30 AM PKT & T-30m reminders + notify section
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
    crUser: { uid: string; email: string; name: string };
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

      const draftToPersist: RecurringSchedule = {
        ...nextDraft,
        id: draftDocId,
        classId,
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
          version: newVersion,
          startDate: publishedToPersist.startDate || '2026-09-01',
          endDate: publishedToPersist.endDate || '2027-01-31',
          publishedAt: nowIso,
          publishedBy: {
            uid: params.crUser.uid,
            email: params.crUser.email,
            name: params.crUser.name,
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
          details: `CR ${params.crUser.name} permanently deleted ${removedFromDraftCount || uniqueIds.length} class entry(ies) for ${classId}${params.reasonLabel ? ` (${params.reasonLabel})` : ''}. Live student schedule synced: ${publishedChanged ? `Yes (v${newVersion})` : 'No live entries affected'}. Linked exceptions removed: ${linkedOverrides.length}.`,
          category: 'academic',
          status: 'success',
        });
      } catch (auditErr) {
        console.info('[Schedule Service] Non-fatal audit log notice after delete:', auditErr);
      }

      if (publishedChanged && nextPublished) {
        triggerSectionScheduleSync({
          ...nextPublished,
          id: scheduleDocId,
          classId,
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
    const payload = sanitizePayload({
      ...override,
      id: docId,
      updatedAt: new Date().toISOString(),
      serverUpdatedAt: serverTimestamp(),
    });

    await setDoc(doc(db, 'scheduleOverrides', docId), payload);

    await recordAuditLog({
      action: override.type === 'cancelled' ? 'Schedule Exception: Class Cancelled' : 'Schedule Exception: Class Rescheduled',
      performedBy: override.createdBy.email,
      details: `CR ${override.createdBy.name} marked class ${override.entryId} on ${override.date} as ${override.type}. Reason: ${override.reason || 'None specified'}.`,
      category: 'academic',
      status: 'success',
    });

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
  userEmail: string
): Promise<{ success: boolean; error?: string }> {
  try {
    await deleteDoc(doc(db, 'scheduleOverrides', overrideId));

    await recordAuditLog({
      action: 'Schedule Exception Removed',
      performedBy: userEmail,
      details: `Schedule override ${overrideId} removed, restoring default recurring schedule.`,
      category: 'academic',
      status: 'success',
    });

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
        version: data.version || 1,
        startDate: data.startDate || '',
        endDate: data.endDate || '',
        publishedAt: data.publishedAt || '',
        publishedBy: data.publishedBy || { uid: '', email: '', name: 'System' },
        items: data.items || [],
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
  crUser: { uid: string; email: string; name: string }
): Promise<{ success: boolean; error?: string }> {
  const scheduleToRestore: RecurringSchedule = {
    id: `schedule_${cleanClassId(classId)}`,
    classId,
    startDate: versionRecord.startDate,
    endDate: versionRecord.endDate,
    status: 'published',
    publishedVersion: versionRecord.version,
    items: versionRecord.items,
    activeDays: versionRecord.activeDays,
    notes: `Restored from version ${versionRecord.version}`,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  return publishSchedule(scheduleToRestore, crUser);
}
