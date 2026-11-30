import { db } from './firebase';
import {
  collection,
  doc,
  addDoc,
  setDoc,
  getDoc,
  getDocs,
  updateDoc,
  deleteDoc,
  query,
  where,
  orderBy,
  limit,
  onSnapshot,
  serverTimestamp,
  Timestamp,
} from 'firebase/firestore';
import { createSharedSubscription } from './firestoreSharedCache';
import { recordAuditLog } from './authService';
import type { AnnouncementGenderTarget, AnnouncementRoleTarget, TeacherAudienceMode } from '../data/adminData';
import {
  normalizeAnnouncementGenderTarget,
  resolveTeacherAudienceRoles,
  summarizeAudienceTargets,
  resolveAnnouncementAudienceRoles,
} from './announcementPolicy';
import {
  triggerServerPushBroadcast,
  triggerUnifiedNotificationBroadcast,
} from './pwaNotificationService';
import { formatAnnouncementMinimalPayload } from './notificationPolicy';

// ---------------------------------------------------------------------------
// 1. DATA MODELS & TYPES
// ---------------------------------------------------------------------------

export type AnnouncementCategory =
  | 'General'
  | 'Schedule'
  | 'Urgent'
  | 'Academic'
  | 'Attendance'
  | 'Assignments';

export type AnnouncementPriority = 'normal' | 'important' | 'urgent';

export interface CoordinationAnnouncement {
  id: string;
  title: string;
  content: string;
  category: AnnouncementCategory;
  priority: AnnouncementPriority;
  scope: 'institution' | 'class' | 'subject';
  targetClass?: string; // e.g. 'BSCS 3A', 'BSSE 1A', or 'all'
  classId?: string;
  className?: string;
  sectionId?: string;
  sectionName?: string;
  subjectCode?: string;
  assignmentId?: string;
  targetSubjectId?: string;
  targetSubjectName?: string;
  authorUid: string;
  authorName: string;
  authorRole: 'admin' | 'teacher' | 'cr' | 'gr';
  authorEmail: string;
  audienceRoles?: AnnouncementRoleTarget[];
  teacherAudienceMode?: TeacherAudienceMode;
  targetGender?: AnnouncementGenderTarget;
  pinPriority?: 'cr_top' | 'normal';
  attachmentUrl?: string;
  attachmentName?: string;
  createdAt: string;
  createdAtMs?: number;
  updatedAt?: string;
  isEdited?: boolean;
  status: 'published' | 'withdrawn';
}

export interface QuestionReply {
  id: string;
  questionId: string;
  authorUid: string;
  authorName: string;
  authorRole: 'student' | 'teacher' | 'admin';
  authorEmail?: string;
  messageText: string;
  attachmentUrl?: string;
  attachmentName?: string;
  createdAt: string;
}

export interface SubjectQuestion {
  id: string;
  subjectId: string;
  subjectName: string;
  subjectCode?: string;
  targetClass?: string;
  studentUid: string;
  studentName: string;
  studentRollNumber: string;
  studentEmail: string;
  title: string;
  questionText: string;
  attachmentUrl?: string;
  attachmentName?: string;
  status: 'open' | 'answered' | 'closed';
  replyCount: number;
  replies?: QuestionReply[];
  createdAt: string;
  updatedAt?: string;
  lastRepliedAt?: string;
  lastRepliedByName?: string;
  isPublicAnswer?: boolean;
}

export type NotificationCategory =
  | 'Official Announcements'
  | 'Subject Announcements'
  | 'Schedule'
  | 'Upcoming Class'
  | 'Attendance'
  | 'Assignments'
  | 'Deadlines'
  | 'Submissions'
  | 'Teacher Replies'
  | 'Grading';

export interface SmartNotification {
  id: string;
  recipientUid: string; // User UID or student roll or 'all'
  recipientEmail?: string;
  recipientRole?: 'student' | 'teacher' | 'cr' | 'admin' | 'all';
  title: string;
  message: string;
  category: NotificationCategory;
  sourceType: 'announcement' | 'question' | 'schedule' | 'attendance' | 'assignment' | 'submission';
  sourceId?: string;
  actionTarget?: {
    tab?: string; // 'home' | 'schedule' | 'classes' | 'assignments' | 'progress' | 'notifications' | 'coordination'
    subTab?: string;
    itemId?: string;
    subjectId?: string;
  };
  read: boolean;
  createdAt: string;
  timestamp?: any;
  idempotencyKey?: string;
}

// In-memory idempotency deduplication cache
const recentNotificationKeys = new Set<string>();

// ---------------------------------------------------------------------------
// 2. SMART NOTIFICATION ENGINE
// ---------------------------------------------------------------------------

/**
 * Sends a single targeted notification with idempotency protection.
 */
export async function sendNotification(
  payload: Omit<SmartNotification, 'id' | 'createdAt' | 'read'> & { id?: string }
): Promise<{ success: boolean; id?: string }> {
  const idemKey = payload.idempotencyKey || `${payload.recipientUid}_${payload.sourceType}_${payload.sourceId}_${payload.category}`;
  if (recentNotificationKeys.has(idemKey)) {
    return { success: true };
  }
  recentNotificationKeys.add(idemKey);

  const notificationId = payload.id || `notif_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const now = new Date().toISOString();

  const record: SmartNotification = {
    ...payload,
    id: notificationId,
    createdAt: now,
    read: false,
    idempotencyKey: idemKey,
  };

  if (db) {
    try {
      await setDoc(doc(db, 'notifications', notificationId), {
        ...record,
        timestamp: serverTimestamp(),
      });
      return { success: true, id: notificationId };
    } catch (err) {
      console.info('[Coordination Engine] Send notification notice:', err);
    }
  }

  return { success: true, id: notificationId };
}

/**
 * Broadcasts a notification to all members of a class.
 */
export async function broadcastClassNotification(params: {
  targetClass: string;
  title: string;
  message: string;
  category: NotificationCategory;
  sourceType: SmartNotification['sourceType'];
  sourceId?: string;
  actionTarget?: SmartNotification['actionTarget'];
}): Promise<void> {
  const { targetClass, title, message, category, sourceType, sourceId, actionTarget } = params;

  // We write a class-scoped notification record or broadcast token
  const notifId = `broadcast_${targetClass.replace(/\s+/g, '_')}_${sourceType}_${sourceId || Date.now()}`;
  await sendNotification({
    id: notifId,
    recipientUid: `class_${targetClass.toLowerCase().replace(/\s+/g, '_')}`,
    recipientRole: 'student',
    title,
    message,
    category,
    sourceType,
    sourceId,
    actionTarget,
    idempotencyKey: notifId,
  });
}

/**
 * Subscribes to smart notifications for the authenticated user in real-time.
 *
 * Read Optimization:
 * - Scopes the Firestore query to the user's explicit `recipientUid` targets
 *   (`uid`, `'all'`, and `class_<normalizedClass>`) with `limit(80)` instead of
 *   streaming the entire university-wide `notifications` collection.
 * - Multiplexes concurrent subscribers for the same user via `createSharedSubscription`.
 * - Automatically falls back to an unordered scoped `where('recipientUid', 'in', targets)`
 *   query sorted in memory if the `(recipientUid ASC, timestamp DESC)` composite index
 *   is not yet built.
 */
export function subscribeToUserNotifications(
  user: { uid?: string; email?: string; role?: string; assignedClass?: string },
  onUpdate: (notifications: SmartNotification[]) => void
): () => void {
  if (!db) {
    onUpdate([]);
    return () => {};
  }

  const rawUid = String(user.uid || '').trim();
  const cleanUid = rawUid.toLowerCase();
  const cleanEmail = String(user.email || '').trim().toLowerCase();
  const cleanClass = String(user.assignedClass || '').trim().toLowerCase().replace(/\s+/g, '_');
  const classTarget = cleanClass ? `class_${cleanClass}` : '';

  const recipientTargets = Array.from(
    new Set(
      [rawUid, cleanUid !== rawUid ? cleanUid : '', 'all', classTarget]
        .map((v) => v.trim())
        .filter(Boolean)
    )
  ).slice(0, 10);

  if (recipientTargets.length === 0) {
    onUpdate([]);
    return () => {};
  }

  const channelKey = `notifications:${recipientTargets.join('|')}:${cleanEmail}`;

  return createSharedSubscription<SmartNotification[]>(
    channelKey,
    (emit) => {
      let activeUnsub: (() => void) | null = null;
      let fallbackActivated = false;

      const mapSnapshot = (snapshot: any): SmartNotification[] => {
        const list: SmartNotification[] = [];
        snapshot.forEach((d: any) => {
          if (!d.exists()) return;
          const data = d.data() as SmartNotification;
          const recUid = (data.recipientUid || '').trim().toLowerCase();
          const recEmail = (data.recipientEmail || '').trim().toLowerCase();

          const matchesUser =
            recUid === cleanUid ||
            (cleanEmail && recEmail === cleanEmail) ||
            recUid === 'all' ||
            (Boolean(cleanClass) && recUid === classTarget);

          if (matchesUser) {
            list.push({
              ...data,
              id: d.id,
              createdAt:
                data.createdAt ||
                (data.timestamp?.toDate ? data.timestamp.toDate().toLocaleString() : 'Recently'),
            });
          }
        });
        list.sort((a, b) => {
          const aMs =
            typeof a.timestamp?.toMillis === 'function'
              ? a.timestamp.toMillis()
              : Date.parse(a.createdAt || '') || 0;
          const bMs =
            typeof b.timestamp?.toMillis === 'function'
              ? b.timestamp.toMillis()
              : Date.parse(b.createdAt || '') || 0;
          return bMs - aMs;
        });
        return list.slice(0, 80);
      };

      const startScopedUnorderedFallback = () => {
        if (fallbackActivated) return;
        fallbackActivated = true;
        try {
          const fallbackQuery = query(
            collection(db, 'notifications'),
            where('recipientUid', 'in', recipientTargets),
            limit(80)
          );
          activeUnsub = onSnapshot(
            fallbackQuery,
            (snapshot) => emit(mapSnapshot(snapshot)),
            (err) => {
              console.info('[Coordination Engine] Notifications fallback listener notice:', err.message);
              emit([]);
            }
          );
        } catch {
          emit([]);
        }
      };

      try {
        const indexedQuery = query(
          collection(db, 'notifications'),
          where('recipientUid', 'in', recipientTargets),
          orderBy('timestamp', 'desc'),
          limit(80)
        );
        activeUnsub = onSnapshot(
          indexedQuery,
          (snapshot) => emit(mapSnapshot(snapshot)),
          (error) => {
            const msg = String(error?.message || '').toLowerCase();
            if (error?.code === 'failed-precondition' || msg.includes('index')) {
              console.info(
                '[Coordination Engine] Notifications composite index pending; using scoped fallback query.'
              );
              if (activeUnsub) {
                try {
                  activeUnsub();
                } catch {
                  // ignore
                }
              }
              startScopedUnorderedFallback();
              return;
            }
            console.info('[Coordination Engine] Notifications listener notice:', error.message);
            emit([]);
          }
        );
      } catch (err) {
        console.info('[Coordination Engine] Notifications subscription error:', err);
        emit([]);
      }

      return () => {
        if (activeUnsub) {
          try {
            activeUnsub();
          } catch {
            // ignore
          }
        }
      };
    },
    onUpdate
  );
}

/**
 * Marks a notification as read.
 */
export async function markNotificationAsRead(notificationId: string): Promise<void> {
  if (db && notificationId) {
    try {
      const docRef = doc(db, 'notifications', notificationId);
      await updateDoc(docRef, { read: true, updatedAt: serverTimestamp() });
    } catch (e) {
      console.info('[Coordination Engine] Mark read notice:', e);
    }
  }
}

/**
 * Marks all notifications as read for a user.
 */
export async function markAllNotificationsAsRead(notifications: SmartNotification[]): Promise<void> {
  if (!db || notifications.length === 0) return;
  const unreadList = notifications.filter((n) => !n.read);
  await Promise.all(
    unreadList.map((n) => markNotificationAsRead(n.id))
  );
}

/**
 * Deletes a notification from user view.
 */
export async function deleteNotificationRecord(notificationId: string): Promise<void> {
  if (db && notificationId) {
    try {
      await deleteDoc(doc(db, 'notifications', notificationId));
    } catch (e) {
      console.info('[Coordination Engine] Delete notification notice:', e);
    }
  }
}

// ---------------------------------------------------------------------------
// 3. ANNOUNCEMENT LIFECYCLE & DELIVERY
// ---------------------------------------------------------------------------

/**
 * Publishes an authoritative announcement.
 * Enforces strict role-based author constraints.
 */
export async function publishCoordinationAnnouncement(payload: {
  title: string;
  content: string;
  category: AnnouncementCategory;
  priority?: AnnouncementPriority;
  scope: 'institution' | 'class' | 'subject';
  targetClass?: string;
  classId?: string;
  className?: string;
  sectionId?: string;
  sectionName?: string;
  subjectCode?: string;
  assignmentId?: string;
  targetSubjectId?: string;
  targetSubjectName?: string;
  authorUid: string;
  authorName: string;
  authorRole: 'admin' | 'teacher' | 'cr' | 'gr';
  authorEmail: string;
  audienceRoles?: AnnouncementRoleTarget[];
  teacherAudienceMode?: TeacherAudienceMode;
  targetGender?: AnnouncementGenderTarget;
  attachmentUrl?: string;
  attachmentName?: string;
}): Promise<{ success: boolean; id?: string; error?: string }> {
  // Authorization validation
  if (payload.authorRole === 'cr' || payload.authorRole === 'gr') {
    const repTitle = payload.authorRole === 'gr' ? 'GR' : 'CR';
    if (!payload.targetClass && !payload.sectionId) {
      return { success: false, error: `${repTitle} announcements must be scoped to their assigned class and section.` };
    }
    if (payload.scope === 'institution') {
      return { success: false, error: `${repTitle}s are not permitted to publish institution-wide announcements.` };
    }
  }

  if (payload.authorRole === 'teacher') {
    if (!payload.targetSubjectId) {
      return { success: false, error: 'Teacher announcements must be associated with an authorized subject.' };
    }
    if (!payload.sectionId) {
      return { success: false, error: 'Teacher announcements must target a specific assigned section.' };
    }
    if (payload.scope === 'institution') {
      return {
        success: false,
        error: 'Teachers cannot publish institution-wide announcements.',
      };
    }
    if (
      Array.isArray(payload.audienceRoles) &&
      payload.audienceRoles.some((r) => {
        const lower = String(r).toLowerCase();
        return lower !== 'student' && lower !== 'students';
      })
    ) {
      return {
        success: false,
        error: 'Teachers can send announcements only to students enrolled in their authorized class and section.',
      };
    }
  }

  const nowMs = Date.now();
  const announcementId = `ann_${nowMs}_${Math.random().toString(36).slice(2, 7)}`;
  const nowIso = new Date(nowMs).toISOString();

  const teacherAudienceMode: TeacherAudienceMode | undefined =
    payload.authorRole === 'teacher' ? 'enrolled_students' : undefined;

  const targetGender = normalizeAnnouncementGenderTarget(payload.targetGender);

  const audienceRoles: AnnouncementRoleTarget[] =
    payload.authorRole === 'teacher'
      ? resolveTeacherAudienceRoles(teacherAudienceMode)
      : payload.authorRole === 'cr' || payload.authorRole === 'gr'
        ? ['student', 'cr', 'gr']
        : Array.isArray(payload.audienceRoles) && payload.audienceRoles.length > 0
          ? Array.from(new Set(payload.audienceRoles))
          : ['student', 'cr', 'gr', 'teacher'];

  const pinPriority: 'cr_top' | 'normal' =
    payload.authorRole === 'cr' || payload.authorRole === 'gr' ? 'cr_top' : 'normal';

  const record: CoordinationAnnouncement = {
    id: announcementId,
    title: payload.title.trim(),
    content: payload.content.trim(),
    category: payload.category || 'General',
    priority: payload.priority || 'normal',
    scope: payload.scope,
    targetClass: payload.targetClass || undefined,
    classId: payload.classId || undefined,
    className: payload.className || undefined,
    sectionId: payload.sectionId || undefined,
    sectionName: payload.sectionName || undefined,
    subjectCode: payload.subjectCode || undefined,
    assignmentId: payload.assignmentId || undefined,
    targetSubjectId: payload.targetSubjectId || undefined,
    targetSubjectName: payload.targetSubjectName || undefined,
    authorUid: payload.authorUid,
    authorName: payload.authorName,
    authorRole: payload.authorRole,
    authorEmail: payload.authorEmail,
    audienceRoles,
    teacherAudienceMode,
    targetGender,
    pinPriority,
    attachmentUrl: payload.attachmentUrl || undefined,
    attachmentName: payload.attachmentName || undefined,
    createdAt: nowIso,
    createdAtMs: nowMs,
    status: 'published',
  };

  if (db) {
    try {
      const firestorePayload: Record<string, any> = {
        ...record,
        subjectId: record.targetSubjectId || undefined,
        subjectName: record.targetSubjectName || undefined,
        assignedClass: record.targetClass || undefined,
        urgent: record.priority === 'urgent',
        message: record.content,
        targetAudience: summarizeAudienceTargets(audienceRoles),
        date: new Date(nowMs).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }),
        postedBy: record.authorName,
        timestamp: serverTimestamp(),
      };
      Object.keys(firestorePayload).forEach((key) => {
        if (firestorePayload[key] === undefined) {
          delete firestorePayload[key];
        }
      });

      await setDoc(doc(db, 'announcements', announcementId), firestorePayload);

      await recordAuditLog({
        action: 'Announcement Published',
        performedBy: `${record.authorName} (${record.authorEmail})`,
        details: `[${record.scope.toUpperCase()}] ${record.title} | Roles: ${audienceRoles.join(',')} | Target: ${record.targetClass || record.targetSubjectName || 'All'}${targetGender !== 'all' ? ` | Gender: ${targetGender}` : ''}`,
        category: 'academic',
        status: 'success',
      }).catch(() => {});

      // Single authoritative server-side fan-out (in-app notifications + Web Push)
      // Eliminates duplicate client-side + server-side dispatch paths.
      const coordNotif = formatAnnouncementMinimalPayload({
        authorRole: record.authorRole,
        authorName: record.authorName,
        title: record.title,
        message: record.content,
      });
      triggerUnifiedNotificationBroadcast({
        category: 'announcements',
        eventType: 'announcement_published',
        title: coordNotif.title,
        body: coordNotif.body,
        url: coordNotif.url,
        actionTab: 'coordination',
        eventId: announcementId,
        announcementId,
        teacherAudienceMode: teacherAudienceMode || null,
        audienceRoles,
        targetGender,
        classId: record.classId || null,
        sectionId: record.sectionId || null,
        targetClass: record.targetClass || null,
        subjectId: record.targetSubjectId || null,
        subjectName: record.targetSubjectName || null,
        subjectCode: record.subjectCode || null,
      }).catch(() => {});

      return { success: true, id: announcementId };
    } catch (err: any) {
      console.info('[Coordination Engine] Announcement publish notice:', err);
      return { success: false, error: err?.message || 'Failed to publish announcement.' };
    }
  }

  return { success: true, id: announcementId };
}

/**
 * Updates an existing announcement (preserves ID, sets isEdited: true).
 */
export async function updateCoordinationAnnouncement(
  announcementId: string,
  updates: {
    title?: string;
    content?: string;
    category?: AnnouncementCategory;
    priority?: AnnouncementPriority;
  }
): Promise<{ success: boolean; error?: string }> {
  if (db && announcementId) {
    try {
      const docRef = doc(db, 'announcements', announcementId);
      await updateDoc(docRef, {
        ...updates,
        isEdited: true,
        updatedAt: new Date().toISOString(),
        message: updates.content || undefined,
      });
      return { success: true };
    } catch (err: any) {
      return { success: false, error: err?.message || 'Failed to update announcement.' };
    }
  }
  return { success: true };
}

/**
 * Withdraws an announcement without deleting historical audit logs.
 */
export async function withdrawCoordinationAnnouncement(
  announcementId: string
): Promise<{ success: boolean; error?: string }> {
  if (db && announcementId) {
    try {
      const docRef = doc(db, 'announcements', announcementId);
      await updateDoc(docRef, {
        status: 'withdrawn',
        updatedAt: new Date().toISOString(),
      });
      return { success: true };
    } catch (err: any) {
      return { success: false, error: err?.message || 'Failed to withdraw announcement.' };
    }
  }
  return { success: true };
}

/**
 * Subscribes to coordination announcements visible to the current user.
 */
export function subscribeToCoordinationAnnouncements(
  context: { role?: string; assignedClass?: string; sectionId?: string; subjectIds?: string[] },
  onUpdate: (announcements: CoordinationAnnouncement[]) => void
): () => void {
  if (!db) {
    onUpdate([]);
    return () => {};
  }

  // Share ONE bounded live listener (limit 60) across all mounted views/tabs,
  // then apply per-consumer role/section/subject isolation in memory.
  return createSharedSubscription<Array<{ id: string; data: any }>>(
    'announcements:latest60',
    (emit) => {
      try {
        const q = query(collection(db, 'announcements'), orderBy('timestamp', 'desc'), limit(60));
        return onSnapshot(
          q,
          (snapshot) => {
            const rawDocs: Array<{ id: string; data: any }> = [];
            snapshot.forEach((d) => {
              if (!d.exists()) return;
              rawDocs.push({ id: d.id, data: d.data() });
            });
            emit(rawDocs);
          },
          (error) => {
            console.info('[Coordination Engine] Announcements listener notice:', error.message);
            emit([]);
          }
        );
      } catch (err) {
        console.info('[Coordination Engine] Announcements setup error:', err);
        emit([]);
        return () => {};
      }
    },
    (rawDocs) => {
      const list: CoordinationAnnouncement[] = [];
      const userClass = (context.assignedClass || '').trim().toLowerCase();
      const userSectionId = (context.sectionId || '').trim().toLowerCase();
      const allowedSubjectIds = Array.isArray(context.subjectIds)
        ? context.subjectIds.map((id) => String(id || '').trim().toLowerCase()).filter(Boolean)
        : [];

      for (const { id: docId, data } of rawDocs) {
        if (data.status === 'withdrawn') continue;

          const itemSubjectId = String(data.targetSubjectId || data.subjectId || '').trim().toLowerCase();
          const itemSectionId = String(data.sectionId || '').trim().toLowerCase();
          const scope =
            data.scope ||
            (itemSubjectId ? 'subject' : data.targetAudience === 'all' ? 'institution' : 'class');
          const itemClass = String(data.targetClass || data.assignedClass || '').trim().toLowerCase();

          // Filtering visibility strictly enforcing class/section/subject isolation
          let isVisible = false;
          if (context.role === 'admin') {
            isVisible = true;
          } else if (scope === 'institution' || (!itemSubjectId && !itemSectionId && data.targetAudience === 'all')) {
            isVisible = true;
          } else if (scope === 'class') {
            if (itemSectionId && userSectionId) {
              isVisible = itemSectionId === userSectionId;
            } else {
              isVisible = !itemClass || itemClass === 'all' || (Boolean(userClass) && itemClass === userClass);
            }
          } else if (scope === 'subject') {
            const sectionConflict = Boolean(itemSectionId && userSectionId && itemSectionId !== userSectionId);
            const classConflict = Boolean(
              !itemSectionId && itemClass && itemClass !== 'all' && userClass && itemClass !== userClass
            );
            if (!sectionConflict && !classConflict) {
              if (allowedSubjectIds.length > 0) {
                isVisible = Boolean(itemSubjectId && allowedSubjectIds.includes(itemSubjectId));
              } else {
                isVisible = Boolean(
                  (itemSectionId && userSectionId && itemSectionId === userSectionId) ||
                    (itemClass && userClass && itemClass === userClass)
                );
              }
            }
          }

          const resolvedAudienceRoles = resolveAnnouncementAudienceRoles(data);
          // Block CR-only announcements from regular non-CR students
          if (
            context.role === 'student' &&
            !resolvedAudienceRoles.includes('student')
          ) {
            isVisible = false;
          }

          if (isVisible) {
            list.push({
              id: docId,
              title: data.title || 'Announcement',
              content: data.content || data.message || '',
              category: data.category || 'General',
              priority: data.priority || (data.urgent ? 'urgent' : 'normal'),
              scope: scope as any,
              targetClass: data.targetClass || data.assignedClass,
              classId: data.classId,
              className: data.className,
              sectionId: data.sectionId,
              sectionName: data.sectionName,
              subjectCode: data.subjectCode,
              assignmentId: data.assignmentId,
              targetSubjectId: data.targetSubjectId || data.subjectId,
              targetSubjectName: data.targetSubjectName || data.subjectName,
              authorUid: data.authorUid || '',
              authorName: data.authorName || data.postedBy || 'Faculty',
              authorRole: data.authorRole || 'teacher',
              audienceRoles: resolvedAudienceRoles,
              teacherAudienceMode: data.teacherAudienceMode,
              targetGender: normalizeAnnouncementGenderTarget(data.targetGender),
              pinPriority:
                data.pinPriority ||
                (data.authorRole === 'cr' || data.authorRole === 'gr' ? 'cr_top' : 'normal'),
              createdAtMs: typeof data.createdAtMs === 'number' ? data.createdAtMs : undefined,
              authorEmail: data.authorEmail || '',
              attachmentUrl: data.attachmentUrl,
              attachmentName: data.attachmentName,
              createdAt: data.createdAt || data.date || 'Recently',
              updatedAt: data.updatedAt,
              isEdited: !!data.isEdited,
              status: data.status || 'published',
            });
          }
      }

      onUpdate(list);
    }
  );
}

// ---------------------------------------------------------------------------
// 4. SUBJECT QUESTIONS & TEACHER REPLIES (Private Student <-> Teacher)
// ---------------------------------------------------------------------------

/**
 * Creates a student question addressed to the assigned subject teacher.
 */
export async function createSubjectQuestion(payload: {
  subjectId: string;
  subjectName: string;
  subjectCode?: string;
  targetClass?: string;
  studentUid: string;
  studentName: string;
  studentRollNumber: string;
  studentEmail: string;
  title: string;
  questionText: string;
  attachmentUrl?: string;
  attachmentName?: string;
  teacherEmail?: string;
}): Promise<{ success: boolean; id?: string; error?: string }> {
  const questionId = `q_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const nowIso = new Date().toISOString();

  const record: SubjectQuestion = {
    id: questionId,
    subjectId: payload.subjectId,
    subjectName: payload.subjectName,
    subjectCode: payload.subjectCode,
    targetClass: payload.targetClass,
    studentUid: payload.studentUid,
    studentName: payload.studentName,
    studentRollNumber: payload.studentRollNumber,
    studentEmail: payload.studentEmail,
    title: payload.title.trim(),
    questionText: payload.questionText.trim(),
    attachmentUrl: payload.attachmentUrl,
    attachmentName: payload.attachmentName,
    status: 'open',
    replyCount: 0,
    createdAt: nowIso,
  };

  if (db) {
    try {
      await setDoc(doc(db, 'subjectQuestions', questionId), {
        ...record,
        timestamp: serverTimestamp(),
      });

      // Notify the teacher
      if (payload.teacherEmail) {
        await sendNotification({
          recipientEmail: payload.teacherEmail,
          recipientUid: `teacher_${payload.subjectId}`,
          recipientRole: 'teacher',
          title: `New Student Question: ${payload.subjectName}`,
          message: `${payload.studentName} asked: "${payload.title}"`,
          category: 'Subject Announcements',
          sourceType: 'question',
          sourceId: questionId,
          actionTarget: { tab: 'coordination', itemId: questionId, subjectId: payload.subjectId },
        });
      }

      return { success: true, id: questionId };
    } catch (err: any) {
      console.info('[Coordination Engine] Create question notice:', err);
      return { success: false, error: err?.message || 'Failed to submit question.' };
    }
  }

  return { success: true, id: questionId };
}

/**
 * Adds a reply to a question thread (from either Teacher or Student).
 */
export async function addQuestionReply(payload: {
  questionId: string;
  authorUid: string;
  authorName: string;
  authorRole: 'student' | 'teacher' | 'admin';
  authorEmail?: string;
  messageText: string;
  attachmentUrl?: string;
  attachmentName?: string;
  recipientEmail?: string;
  recipientUid?: string;
  subjectName?: string;
}): Promise<{ success: boolean; error?: string }> {
  const replyId = `rep_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const nowIso = new Date().toISOString();

  const replyRecord: QuestionReply = {
    id: replyId,
    questionId: payload.questionId,
    authorUid: payload.authorUid,
    authorName: payload.authorName,
    authorRole: payload.authorRole,
    authorEmail: payload.authorEmail,
    messageText: payload.messageText.trim(),
    attachmentUrl: payload.attachmentUrl,
    attachmentName: payload.attachmentName,
    createdAt: nowIso,
  };

  if (db) {
    try {
      // 1. Add reply document
      await setDoc(doc(db, 'subjectQuestions', payload.questionId, 'replies', replyId), {
        ...replyRecord,
        timestamp: serverTimestamp(),
      });

      // 2. Update parent question metadata
      const qRef = doc(db, 'subjectQuestions', payload.questionId);
      const isTeacherReply = payload.authorRole === 'teacher';

      await updateDoc(qRef, {
        status: isTeacherReply ? 'answered' : 'open',
        lastRepliedAt: nowIso,
        lastRepliedByName: payload.authorName,
        updatedAt: nowIso,
      });

      // 3. Dispatch smart notification + OS Web Push to the student when teacher replies
      if (payload.recipientUid || payload.recipientEmail) {
        await sendNotification({
          recipientUid: payload.recipientUid || '',
          recipientEmail: payload.recipientEmail,
          recipientRole: isTeacherReply ? 'student' : 'teacher',
          title: isTeacherReply ? `Faculty Response from ${payload.authorName}` : `Student Reply from ${payload.authorName}`,
          message: payload.messageText.slice(0, 120),
          category: 'Teacher Replies',
          sourceType: 'question',
          sourceId: payload.questionId,
          actionTarget: { tab: 'coordination', itemId: payload.questionId },
        });
        if (isTeacherReply && payload.recipientUid) {
          triggerServerPushBroadcast({
            category: 'announcements',
            title: `Faculty Response from ${payload.authorName}`,
            body: payload.messageText.slice(0, 140),
            url: '/home',
            eventId: `qreply_${replyId}`,
            recipientUids: [payload.recipientUid],
          }).catch(() => {});
        }
      }

      return { success: true };
    } catch (err: any) {
      console.info('[Coordination Engine] Add reply notice:', err);
      return { success: false, error: err?.message || 'Failed to post reply.' };
    }
  }

  return { success: true };
}

/**
 * Subscribes to questions relevant to a student (their own questions).
 */
export function subscribeToStudentQuestions(
  studentIdentifier: string,
  onUpdate: (questions: SubjectQuestion[]) => void
): () => void {
  if (!db || !studentIdentifier) {
    onUpdate([]);
    return () => {};
  }

  try {
    const cleanId = studentIdentifier.trim().toLowerCase();
    const q = query(collection(db, 'subjectQuestions'), orderBy('timestamp', 'desc'));

    const unsubscribe = onSnapshot(
      q,
      (snapshot) => {
        const list: SubjectQuestion[] = [];
        snapshot.forEach((d) => {
          if (!d.exists()) return;
          const data = d.data() as any;
          const matchStudent =
            data.studentUid === studentIdentifier ||
            (data.studentEmail && data.studentEmail.toLowerCase() === cleanId) ||
            (data.studentRollNumber && data.studentRollNumber.toLowerCase() === cleanId);

          if (matchStudent) {
            list.push({
              id: d.id,
              subjectId: data.subjectId,
              subjectName: data.subjectName,
              subjectCode: data.subjectCode,
              targetClass: data.targetClass,
              studentUid: data.studentUid,
              studentName: data.studentName,
              studentRollNumber: data.studentRollNumber,
              studentEmail: data.studentEmail,
              title: data.title,
              questionText: data.questionText,
              attachmentUrl: data.attachmentUrl,
              attachmentName: data.attachmentName,
              status: data.status || 'open',
              replyCount: data.replyCount || 0,
              createdAt: data.createdAt || 'Recently',
              updatedAt: data.updatedAt,
              lastRepliedAt: data.lastRepliedAt,
              lastRepliedByName: data.lastRepliedByName,
              isPublicAnswer: data.isPublicAnswer,
            });
          }
        });
        onUpdate(list);
      },
      (error) => {
        console.info('[Coordination Engine] Student questions notice:', error.message);
        onUpdate([]);
      }
    );

    return unsubscribe;
  } catch (err) {
    console.info('[Coordination Engine] Student questions setup error:', err);
    onUpdate([]);
    return () => {};
  }
}

/**
 * Subscribes to questions for subjects assigned to a Teacher.
 */
export function subscribeToTeacherSubjectQuestions(
  subjectIds: string[],
  onUpdate: (questions: SubjectQuestion[]) => void
): () => void {
  if (!db || subjectIds.length === 0) {
    onUpdate([]);
    return () => {};
  }

  try {
    const q = query(collection(db, 'subjectQuestions'), orderBy('timestamp', 'desc'));

    const unsubscribe = onSnapshot(
      q,
      (snapshot) => {
        const list: SubjectQuestion[] = [];
        snapshot.forEach((d) => {
          if (!d.exists()) return;
          const data = d.data() as any;
          if (subjectIds.includes(data.subjectId)) {
            list.push({
              id: d.id,
              subjectId: data.subjectId,
              subjectName: data.subjectName,
              subjectCode: data.subjectCode,
              targetClass: data.targetClass,
              studentUid: data.studentUid,
              studentName: data.studentName,
              studentRollNumber: data.studentRollNumber,
              studentEmail: data.studentEmail,
              title: data.title,
              questionText: data.questionText,
              attachmentUrl: data.attachmentUrl,
              attachmentName: data.attachmentName,
              status: data.status || 'open',
              replyCount: data.replyCount || 0,
              createdAt: data.createdAt || 'Recently',
              updatedAt: data.updatedAt,
              lastRepliedAt: data.lastRepliedAt,
              lastRepliedByName: data.lastRepliedByName,
              isPublicAnswer: data.isPublicAnswer,
            });
          }
        });
        onUpdate(list);
      },
      (error) => {
        console.info('[Coordination Engine] Teacher questions notice:', error.message);
        onUpdate([]);
      }
    );

    return unsubscribe;
  } catch (err) {
    console.info('[Coordination Engine] Teacher questions setup error:', err);
    onUpdate([]);
    return () => {};
  }
}

/**
 * Subscribes to replies within a specific question thread.
 */
export function subscribeToQuestionReplies(
  questionId: string,
  onUpdate: (replies: QuestionReply[]) => void
): () => void {
  if (!db || !questionId) {
    onUpdate([]);
    return () => {};
  }

  try {
    const q = query(collection(db, 'subjectQuestions', questionId, 'replies'), orderBy('timestamp', 'asc'));
    const unsubscribe = onSnapshot(
      q,
      (snapshot) => {
        const list: QuestionReply[] = [];
        snapshot.forEach((d) => {
          if (!d.exists()) return;
          const data = d.data() as any;
          list.push({
            id: d.id,
            questionId,
            authorUid: data.authorUid,
            authorName: data.authorName,
            authorRole: data.authorRole,
            authorEmail: data.authorEmail,
            messageText: data.messageText,
            attachmentUrl: data.attachmentUrl,
            attachmentName: data.attachmentName,
            createdAt: data.createdAt || 'Recently',
          });
        });
        onUpdate(list);
      },
      (error) => {
        console.info('[Coordination Engine] Thread replies notice:', error.message);
        onUpdate([]);
      }
    );

    return unsubscribe;
  } catch (err) {
    console.info('[Coordination Engine] Thread replies setup error:', err);
    onUpdate([]);
    return () => {};
  }
}

/**
 * Closes or reopens a question thread.
 */
export async function setQuestionStatus(
  questionId: string,
  newStatus: 'open' | 'answered' | 'closed'
): Promise<{ success: boolean }> {
  if (db && questionId) {
    try {
      const qRef = doc(db, 'subjectQuestions', questionId);
      await updateDoc(qRef, { status: newStatus, updatedAt: new Date().toISOString() });
      return { success: true };
    } catch (e) {
      console.info('[Coordination Engine] Set status notice:', e);
    }
  }
  return { success: true };
}

// ---------------------------------------------------------------------------
// 5. SCHEDULE & ATTENDANCE COORDINATION HELPERS
// ---------------------------------------------------------------------------

/**
 * Determines whether a scheduled class occurrence is:
 * - 'upcoming': Current time is before class start time
 * - 'pending': Current time is at or past start time, attendance not yet finalized
 * - 'done': Attendance has been finalized by CR
 */
export function getSubjectSessionStatus(
  scheduledStartTime: string, // e.g. "09:00 AM" or "09:00"
  finalized: boolean
): 'upcoming' | 'pending' | 'done' {
  if (finalized) return 'done';

  try {
    const now = new Date();
    // Parse scheduled start time (institutional Asia/Karachi time)
    const [time, modifier] = scheduledStartTime.trim().split(' ');
    let [hours, minutes] = time.split(':').map(Number);
    if (modifier === 'PM' && hours < 12) hours += 12;
    if (modifier === 'AM' && hours === 12) hours = 0;

    const classStart = new Date();
    classStart.setHours(hours, minutes, 0, 0);

    if (now.getTime() < classStart.getTime()) {
      return 'upcoming';
    } else {
      return 'pending';
    }
  } catch {
    return finalized ? 'done' : 'pending';
  }
}
