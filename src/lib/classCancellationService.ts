import { apiFetch as fetch } from './apiFetch';
/**
 * Client service for Teacher Class Cancellation, Controlled Restoration,
 * Outbox Notification Retry, and Real-Time Student In-App Notification Sync.
 */

import {
  collection,
  doc,
  getDocs,
  onSnapshot,
  orderBy,
  limit,
  query,
  updateDoc,
  where,
} from 'firebase/firestore';
import { createSharedSubscription, waitForFirebaseAuthReady } from './firestoreSharedCache';
import { isSnapshotFromCache, recordListenerStart } from './clientFirestoreMetrics';
import { auth, db } from './firebase';
import type {
  ClassScheduleExceptionDoc,
  NotificationDeliverySummary,
  TeacherScheduledClassItem,
} from './classCancellationPolicy';

export interface TeachingDay {
  date: string;
  classes: Array<Pick<TeacherScheduledClassItem, 'subjectId' | 'subjectName' | 'assignedClass' | 'startTime' | 'endTime' | 'room'> & { cancelled: boolean }>;
}

export interface TeacherTodaysClassesResponse {
  week?: TeachingDay[];
  success: boolean;
  serverDate: string;
  requestedDate: string;
  dayOfWeek: string;
  serverTimeKarachi: string;
  timezone: string;
  activeAssignmentCount: number;
  classes: TeacherScheduledClassItem[];
  summary: {
    total: number;
    upcoming: number;
    live: number;
    completed: number;
    cancelled: number;
    restored: number;
  };
  todayHistory: ClassScheduleExceptionDoc[];
}

export interface CancelClassResponse {
  success: boolean;
  idempotent?: boolean;
  cancellationCommitted?: boolean;
  message?: string;
  code?: string;
  error?: string;
  exception?: ClassScheduleExceptionDoc;
  notificationDelivery?: NotificationDeliverySummary | null;
  attendanceActionTaken?: string | null;
}

export interface RestoreClassResponse {
  success: boolean;
  idempotent?: boolean;
  restorationCommitted?: boolean;
  message?: string;
  code?: string;
  error?: string;
  exception?: ClassScheduleExceptionDoc;
  notificationDelivery?: NotificationDeliverySummary | null;
}

export interface RetryOutboxResponse {
  success: boolean;
  message?: string;
  error?: string;
  notificationDelivery?: NotificationDeliverySummary;
}

export interface ManualCancellationAlertResponse {
  success: boolean;
  message?: string;
  error?: string;
  inAppSent?: number;
  inAppFailed?: number;
  pushSent?: number;
  pushConfigured?: boolean;
  manualAlertCount?: number;
  totalRecipients?: number;
  exception?: ClassScheduleExceptionDoc;
  notificationDelivery?: NotificationDeliverySummary | null;
}

export interface StudentFirestoreNotification {
  id: string;
  recipientUid: string;
  title: string;
  message: string;
  category:
    | 'assignment'
    | 'material'
    | 'schedule'
    | 'attendance'
    | 'marks'
    | 'system';
  eventType?: 'class_cancelled' | 'class_restored' | 'class_cancellation_manual' | string;
  exceptionId?: string;
  subjectName?: string;
  subjectCode?: string;
  className?: string;
  sectionName?: string;
  assignedClass?: string;
  occurrenceDate?: string;
  displayTime?: string;
  room?: string;
  teacherName?: string;
  senderRole?: 'cr' | 'gr' | 'teacher' | 'admin' | string;
  senderName?: string;
  senderUid?: string;
  classCount?: number;
  cancellationReason?: string | null;
  cancellationNote?: string | null;
  read: boolean;
  timestamp: string;
  createdAt: string;
  actionTarget?: {
    tab?: string;
    occurrenceDate?: string;
    exceptionId?: string;
    subjectId?: string;
  };
}

export type PortalFirestoreNotification = StudentFirestoreNotification;

async function getAuthHeaders(): Promise<Record<string, string>> {
  const user = auth.currentUser;
  if (!user) {
    throw new Error('Your session has expired. Please sign in again.');
  }
  const token = await user.getIdToken();
  return {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  };
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const headers = await getAuthHeaders();
  const res = await fetch(url, {
    ...init,
    headers: {
      ...headers,
      ...(init?.headers || {}),
    },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data?.error || `Request failed (${res.status})`) as Error & {
      code?: string;
      status?: number;
    };
    err.code = data?.code;
    err.status = res.status;
    throw err;
  }
  return data as T;
}

export async function fetchTeacherTodaysClasses(params?: {
  date?: string;
  teacherUid?: string;
  refresh?: boolean;
}): Promise<TeacherTodaysClassesResponse> {
  const search = new URLSearchParams();
  search.set('week', '1');
  if (params?.date) search.set('date', params.date);
  if (params?.teacherUid) search.set('teacherUid', params.teacherUid);
  if (params?.refresh) search.set('refresh', '1');
  const qs = search.toString();
  return requestJson<TeacherTodaysClassesResponse>(
    `/api/class-cancellations/teacher/today${qs ? `?${qs}` : ''}`
  );
}

export async function fetchScheduledOccurrenceDetails(
  exceptionId: string,
  date?: string
): Promise<{ success: boolean; occurrence: TeacherScheduledClassItem }> {
  const qs = date ? `?date=${encodeURIComponent(date)}` : '';
  return requestJson(`/api/class-cancellations/occurrence/${encodeURIComponent(exceptionId)}${qs}`);
}

export async function cancelScheduledClassOccurrence(params: {
  recurringScheduleId: string;
  classId: string;
  entryId: string;
  subjectId: string;
  occurrenceDate: string;
  reason?: string | null;
  note?: string | null;
}): Promise<CancelClassResponse> {
  return requestJson<CancelClassResponse>('/api/class-cancellations/cancel', {
    method: 'POST',
    body: JSON.stringify(params),
  });
}

export async function restoreScheduledClassOccurrence(params: {
  exceptionId: string;
  reason?: string | null;
}): Promise<RestoreClassResponse> {
  return requestJson<RestoreClassResponse>('/api/class-cancellations/restore', {
    method: 'POST',
    body: JSON.stringify(params),
  });
}

export async function retryNotificationOutbox(eventId: string): Promise<RetryOutboxResponse> {
  return requestJson<RetryOutboxResponse>(
    `/api/class-cancellations/outbox/${encodeURIComponent(eventId)}/retry`,
    {
      method: 'POST',
      body: JSON.stringify({}),
    }
  );
}

export async function sendManualCancellationAlert(params: {
  exceptionId: string;
  customNote?: string | null;
}): Promise<ManualCancellationAlertResponse> {
  return requestJson<ManualCancellationAlertResponse>(
    '/api/class-cancellations/notify-manual',
    {
      method: 'POST',
      body: JSON.stringify(params),
    }
  );
}

export async function fetchCancellationHistory(): Promise<{
  success: boolean;
  history: ClassScheduleExceptionDoc[];
}> {
  return requestJson('/api/class-cancellations/history');
}

/**
 * Real-time subscription to per-user Firestore `notifications` documents (including
 * class cancellation & restoration alerts) for the authenticated Student / CR.
 */
export function subscribeToStudentInAppNotifications(
  recipientUid: string,
  onUpdate: (items: StudentFirestoreNotification[]) => void
): () => void {
  if (!recipientUid) {
    onUpdate([]);
    return () => {};
  }

  return createSharedSubscription<StudentFirestoreNotification[]>(
    `notifications:recipient:${recipientUid}`,
    (emit) => {
      let activeUnsub: (() => void) | null = null;
      let stopped = false;

      const attach = (useOrderedIndex: boolean) => {
        if (stopped) return;
        const tracker = recordListenerStart({
          collection: 'notifications',
          label: useOrderedIndex ? 'student_notifications_indexed_60' : 'student_notifications_fallback_60',
          source: 'classCancellationService.subscribeToStudentInAppNotifications',
        });
        // Uses enabled composite index: notifications (recipientUid ASC, timestamp DESC)
        const q = useOrderedIndex
          ? query(
              collection(db, 'notifications'),
              where('recipientUid', '==', recipientUid),
              orderBy('timestamp', 'desc'),
              limit(60)
            )
          : query(
              collection(db, 'notifications'),
              where('recipientUid', '==', recipientUid),
              limit(60)
            );

        const unsub = onSnapshot(
          q,
          (snapshot) => {
            tracker.recordSnapshot(snapshot.size, isSnapshotFromCache(snapshot));
            const items: StudentFirestoreNotification[] = [];
            snapshot.forEach((docSnap) => {
              const data = docSnap.data();
              const rawCat = String(data.category || 'schedule').toLowerCase();
              const category: StudentFirestoreNotification['category'] =
                rawCat === 'assignment' ||
                rawCat === 'material' ||
                rawCat === 'schedule' ||
                rawCat === 'attendance' ||
                rawCat === 'marks' ||
                rawCat === 'system'
                  ? rawCat
                  : 'schedule';

              items.push({
                id: docSnap.id,
                recipientUid: String(data.recipientUid || recipientUid),
                title: String(data.title || 'Class Update'),
                message: String(data.message || ''),
                category,
                eventType: data.eventType || data.sourceType,
                exceptionId: data.exceptionId || data.sourceId,
                subjectName: data.subjectName,
                subjectCode: data.subjectCode,
                className: data.className,
                sectionName: data.sectionName,
                assignedClass: data.assignedClass,
                occurrenceDate: data.occurrenceDate,
                displayTime: data.displayTime,
                room: data.room,
                teacherName: data.teacherName,
                senderRole: data.senderRole,
                senderName: data.senderName,
                senderUid: data.senderUid,
                classCount: typeof data.classCount === 'number' ? data.classCount : undefined,
                cancellationReason: data.cancellationReason ?? null,
                cancellationNote: data.cancellationNote ?? null,
                read: Boolean(data.read),
                timestamp: String(data.timestamp || data.createdAt || new Date().toISOString()),
                createdAt: String(data.createdAt || data.timestamp || new Date().toISOString()),
                actionTarget: data.actionTarget || undefined,
              });
            });

            items.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
            emit(items);
          },
          (error) => {
            console.info('[ClassCancellationService] Notification listener notice:', error.message);
            if (useOrderedIndex && !stopped) {
              try {
                unsub();
              } catch {}
              tracker.recordEnd();
              attach(false);
            }
          }
        );

        activeUnsub = () => {
          try {
            unsub();
          } catch {}
          tracker.recordEnd();
        };
      };

      try {
        attach(true);
      } catch {
        attach(false);
      }

      return () => {
        stopped = true;
        if (activeUnsub) {
          activeUnsub();
          activeUnsub = null;
        }
      };
    },
    onUpdate,
    {
      userScoped: true,
      fetchOnce: async () => {
        await waitForFirebaseAuthReady(auth);
        let snap;
        try {
          snap = await getDocs(
            query(
              collection(db, 'notifications'),
              where('recipientUid', '==', recipientUid),
              orderBy('timestamp', 'desc'),
              limit(60)
            )
          );
        } catch {
          snap = await getDocs(
            query(
              collection(db, 'notifications'),
              where('recipientUid', '==', recipientUid),
              limit(60)
            )
          );
        }
        const items: StudentFirestoreNotification[] = [];
        snap.forEach((docSnap) => {
          const data = docSnap.data();
          const rawCat = String(data.category || 'schedule').toLowerCase();
          const category: StudentFirestoreNotification['category'] =
            rawCat === 'assignment' ||
            rawCat === 'material' ||
            rawCat === 'schedule' ||
            rawCat === 'attendance' ||
            rawCat === 'marks' ||
            rawCat === 'system'
              ? rawCat
              : 'schedule';
          items.push({
            id: docSnap.id,
            recipientUid: String(data.recipientUid || recipientUid),
            title: String(data.title || 'Class Update'),
            message: String(data.message || ''),
            category,
            eventType: data.eventType || data.sourceType,
            exceptionId: data.exceptionId || data.sourceId,
            subjectName: data.subjectName,
            subjectCode: data.subjectCode,
            className: data.className,
            sectionName: data.sectionName,
            assignedClass: data.assignedClass,
            occurrenceDate: data.occurrenceDate,
            displayTime: data.displayTime,
            room: data.room,
            teacherName: data.teacherName,
            senderRole: data.senderRole,
            senderName: data.senderName,
            senderUid: data.senderUid,
            classCount: typeof data.classCount === 'number' ? data.classCount : undefined,
            cancellationReason: data.cancellationReason ?? null,
            cancellationNote: data.cancellationNote ?? null,
            read: Boolean(data.read),
            timestamp: String(data.timestamp || data.createdAt || new Date().toISOString()),
            createdAt: String(data.createdAt || data.timestamp || new Date().toISOString()),
            actionTarget: data.actionTarget || undefined,
          });
        });
        items.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
        return items;
      },
      metrics: {
        collection: 'notifications',
        label: 'student_notifications_indexed_60',
        source: 'classCancellationService.subscribeToStudentInAppNotifications',
      },
    }
  );
}

export async function markStudentFirestoreNotificationRead(notificationId: string): Promise<void> {
  if (!notificationId) return;
  try {
    await updateDoc(doc(db, 'notifications', notificationId), {
      read: true,
      readAt: new Date().toISOString(),
    });
  } catch {
    // Non-fatal if doc is local-only or already removed
  }
}

export async function markAllFirestoreNotificationsRead(notificationIds: string[]): Promise<void> {
  const uniqueIds = Array.from(new Set(notificationIds.filter(Boolean)));
  if (uniqueIds.length === 0) return;
  await Promise.allSettled(uniqueIds.map((id) => markStudentFirestoreNotificationRead(id)));
}

/**
 * Real-time subscription to a teacher's `classScheduleExceptions` so Today's Classes
 * updates immediately if modified from another device or by Master Admin.
 */
export function subscribeToTeacherClassExceptions(
  teacherUid: string,
  onUpdate: (exceptions: ClassScheduleExceptionDoc[]) => void
): () => void {
  if (!teacherUid) {
    onUpdate([]);
    return () => {};
  }
  return createSharedSubscription<ClassScheduleExceptionDoc[]>(
    `classScheduleExceptions:teacher:${teacherUid}`,
    (emit) => {
      try {
        const tracker = recordListenerStart({
          collection: 'classScheduleExceptions',
          label: 'teacher_class_exceptions_60',
          source: 'classCancellationService.subscribeToTeacherClassExceptions',
        });
        const q = query(
          collection(db, 'classScheduleExceptions'),
          where('teacherUid', '==', teacherUid),
          limit(60)
        );
        const unsub = onSnapshot(
          q,
          (snapshot) => {
            tracker.recordSnapshot(snapshot.size, isSnapshotFromCache(snapshot));
            const list: ClassScheduleExceptionDoc[] = [];
            snapshot.forEach((docSnap) => {
              list.push({ ...(docSnap.data() as ClassScheduleExceptionDoc), id: docSnap.id });
            });
            emit(list);
          },
          (error) => {
            console.info('[ClassCancellationService] Teacher exceptions listener notice:', error.message);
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
      userScoped: true,
      pauseOnHidden: true,
      fetchOnce: async () => {
        await waitForFirebaseAuthReady(auth);
        const qEx = query(
          collection(db, 'classScheduleExceptions'),
          where('teacherUid', '==', teacherUid),
          limit(60)
        );
        const snap = await getDocs(qEx);
        const list: ClassScheduleExceptionDoc[] = [];
        snap.forEach((docSnap) => {
          list.push({ ...(docSnap.data() as ClassScheduleExceptionDoc), id: docSnap.id });
        });
        return list;
      },
      metrics: {
        collection: 'classScheduleExceptions',
        label: 'teacher_class_exceptions_60',
        source: 'classCancellationService.subscribeToTeacherClassExceptions',
      },
    }
  );
}

export type TeacherSlot = { subjectName: string; sectionLabel: string; startTime: string; room?: string };
export const fetchTeacherSlots = () => requestJson<{ slots: TeacherSlot[] }>('/api/class-cancellations/teacher/today?next=1');
