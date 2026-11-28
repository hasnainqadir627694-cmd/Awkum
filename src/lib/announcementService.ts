import { db } from './firebase';
import {
  collection,
  addDoc,
  doc,
  setDoc,
  updateDoc,
  onSnapshot,
  query,
  where,
  serverTimestamp,
} from 'firebase/firestore';
import { NoticeItem } from '../data/portalData';
import {
  AnnouncementGenderTarget,
  AnnouncementItem,
  AnnouncementRoleTarget,
  INITIAL_ANNOUNCEMENTS,
  SubjectConfig,
} from '../data/adminData';
import { recordAuditLog } from './authService';
import {
  AnnouncementViewerContext,
  compareAnnouncementsForDisplay,
  isAnnouncementTargetedToViewer,
  normalizeAnnouncementAuthorRole,
  normalizeAnnouncementGenderTarget,
  resolveAnnouncementAudienceRoles,
  summarizeAudienceTargets,
} from './announcementPolicy';
import { triggerUnifiedNotificationBroadcast } from './pwaNotificationService';
import { formatAnnouncementMinimalPayload } from './notificationPolicy';

let inMemoryAnnouncements: AnnouncementItem[] = [...INITIAL_ANNOUNCEMENTS];

const ACK_STORAGE_PREFIX = 'awkum_acknowledged_announcements_v1_';

function extractTimestampMs(data: Record<string, any>): number {
  if (typeof data.createdAtMs === 'number' && Number.isFinite(data.createdAtMs)) {
    return data.createdAtMs;
  }
  if (data.timestamp && typeof data.timestamp.toMillis === 'function') {
    return data.timestamp.toMillis();
  }
  if (data.timestamp && typeof data.timestamp.seconds === 'number') {
    return data.timestamp.seconds * 1000;
  }
  if (typeof data.createdAt === 'string') {
    const parsed = Date.parse(data.createdAt);
    if (Number.isFinite(parsed)) return parsed;
  }
  if (typeof data.date === 'string') {
    const parsed = Date.parse(data.date);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

function formatDateFromMs(ms: number, fallbackDate?: string): string {
  if (fallbackDate && String(fallbackDate).trim()) return String(fallbackDate).trim();
  if (ms > 0) {
    return new Date(ms).toLocaleDateString('en-US', {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
    });
  }
  return new Date().toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
}

export function hydrateAnnouncementDoc(id: string, data: Record<string, any>): AnnouncementItem {
  const createdAtMs = extractTimestampMs(data);
  const authorRole = normalizeAnnouncementAuthorRole(data.authorRole || (data.targetSubjectId || data.subjectId ? 'teacher' : 'admin'));
  const audienceRoles = resolveAnnouncementAudienceRoles({
    audienceRoles: data.audienceRoles,
    teacherAudienceMode: data.teacherAudienceMode,
    targetAudience: data.targetAudience,
    authorRole,
  });
  const targetAudience =
    data.targetAudience === 'all' ||
    data.targetAudience === 'students' ||
    data.targetAudience === 'teachers' ||
    data.targetAudience === 'crs' ||
    data.targetAudience === 'grs'
      ? data.targetAudience
      : summarizeAudienceTargets(audienceRoles);

  const authorName = String(data.authorName || data.postedBy || '').trim() || (
    authorRole === 'gr'
      ? 'Girl Representative'
      : authorRole === 'cr'
        ? 'Class Representative'
        : authorRole === 'teacher'
          ? 'Subject Instructor'
          : 'Master Admin'
  );

  const targetGender = normalizeAnnouncementGenderTarget(data.targetGender);

  return {
    id,
    title: String(data.title || 'Official Announcement').trim(),
    message: String(data.message || data.content || '').trim(),
    targetAudience,
    targetGender,
    postedBy: authorName,
    date: formatDateFromMs(createdAtMs, data.date),
    urgent: Boolean(data.urgent || data.priority === 'urgent'),
    authorUid: data.authorUid ? String(data.authorUid) : undefined,
    authorName,
    authorEmail: data.authorEmail ? String(data.authorEmail) : undefined,
    authorRole,
    audienceRoles,
    teacherAudienceMode:
      data.teacherAudienceMode === 'enrolled_students' ||
      data.teacherAudienceMode === 'cr_only' ||
      data.teacherAudienceMode === 'gr_only' ||
      data.teacherAudienceMode === 'cr_and_gr_only' ||
      data.teacherAudienceMode === 'students_and_cr'
        ? data.teacherAudienceMode
        : undefined,
    pinPriority:
      data.pinPriority === 'cr_top' || authorRole === 'cr' || authorRole === 'gr' ? 'cr_top' : 'normal',
    scope:
      data.scope === 'institution' || data.scope === 'class' || data.scope === 'subject'
        ? data.scope
        : data.subjectId || data.targetSubjectId
          ? 'subject'
          : data.sectionId || data.classId || data.targetClass
            ? 'class'
            : 'institution',
    classId: data.classId || null,
    className: data.className || null,
    sectionId: data.sectionId || null,
    sectionName: data.sectionName || null,
    targetClass: data.targetClass || data.assignedClass || null,
    subjectId: data.subjectId || data.targetSubjectId || null,
    subjectName: data.subjectName || data.targetSubjectName || null,
    subjectCode: data.subjectCode || null,
    assignmentId: data.assignmentId || null,
    category: data.category || 'General',
    priority: data.priority || (data.urgent ? 'urgent' : 'normal'),
    status: data.status === 'withdrawn' ? 'withdrawn' : 'published',
    createdAtMs,
  };
}

export function announcementToNoticeItem(item: AnnouncementItem): NoticeItem {
  const authorRole = normalizeAnnouncementAuthorRole(item.authorRole);
  const department =
    authorRole === 'gr'
      ? `GR Dispatch${item.targetClass ? ` · ${item.targetClass}` : ''}`
      : authorRole === 'cr'
        ? `CR Dispatch${item.targetClass ? ` · ${item.targetClass}` : ''}`
        : authorRole === 'teacher'
          ? item.subjectName || 'Faculty Course Notice'
          : 'AWKUM Master Admin';

  return {
    id: item.id,
    title: item.title,
    subjectId: item.subjectId || undefined,
    subjectName: item.subjectName || undefined,
    subjectCode: item.subjectCode || undefined,
    assignmentId: item.assignmentId || undefined,
    classId: item.classId || undefined,
    className: item.className || undefined,
    sectionId: item.sectionId || undefined,
    sectionName: item.sectionName || undefined,
    targetClass: item.targetClass || undefined,
    department,
    date: item.date,
    urgent: Boolean(item.urgent || item.priority === 'urgent'),
    content: item.message,
    postedBy: item.authorName || item.postedBy,
    authorUid: item.authorUid,
    authorName: item.authorName || item.postedBy,
    authorRole,
    audienceRoles: item.audienceRoles,
    teacherAudienceMode: item.teacherAudienceMode,
    targetGender: item.targetGender,
    pinPriority: item.pinPriority,
    createdAtMs: item.createdAtMs,
    category: item.category,
  };
}

/**
 * Publishes an official Master Admin announcement with multi-role selection
 * and optional Class or Class + Section scoping.
 */
export async function publishAdminAnnouncement(payload: {
  title: string;
  message: string;
  audienceRoles: AnnouncementRoleTarget[];
  targetGender?: AnnouncementGenderTarget;
  classId?: string | null;
  className?: string | null;
  sectionId?: string | null;
  sectionName?: string | null;
  targetClass?: string | null;
  urgent?: boolean;
  authorUid?: string;
  authorName?: string;
  authorEmail?: string;
}): Promise<{ success: boolean; item?: AnnouncementItem; error?: string }> {
  const cleanTitle = payload.title.trim();
  const cleanMessage = payload.message.trim();
  const cleanRoles = Array.from(new Set(payload.audienceRoles)).filter(
    (r): r is AnnouncementRoleTarget => r === 'student' || r === 'cr' || r === 'gr' || r === 'teacher'
  );
  const targetGender = normalizeAnnouncementGenderTarget(payload.targetGender);

  if (!cleanTitle || !cleanMessage) {
    return { success: false, error: 'Title and announcement message are required.' };
  }
  if (cleanRoles.length === 0) {
    return { success: false, error: 'Select at least one target audience role.' };
  }

  const nowMs = Date.now();
  const nowDate = formatDateFromMs(nowMs);
  const summaryAudience = summarizeAudienceTargets(cleanRoles);
  const resolvedTargetClass =
    (payload.targetClass || '').trim() ||
    [payload.className, payload.sectionName].filter(Boolean).join(' ').trim() ||
    null;
  const scope: 'institution' | 'class' =
    payload.classId || payload.sectionId || resolvedTargetClass ? 'class' : 'institution';
  const authorName = (payload.authorName || '').trim() || 'Master Admin';

  const baseRecord: Omit<AnnouncementItem, 'id'> = {
    title: cleanTitle,
    message: cleanMessage,
    targetAudience: summaryAudience,
    targetGender,
    postedBy: authorName,
    authorName,
    authorUid: payload.authorUid || undefined,
    authorEmail: payload.authorEmail || undefined,
    authorRole: 'admin',
    audienceRoles: cleanRoles,
    pinPriority: 'normal',
    scope,
    classId: payload.classId || null,
    className: payload.className || null,
    sectionId: payload.sectionId || null,
    sectionName: payload.sectionName || null,
    targetClass: resolvedTargetClass,
    category: payload.urgent ? 'Urgent' : 'General',
    priority: payload.urgent ? 'urgent' : 'normal',
    urgent: Boolean(payload.urgent),
    date: nowDate,
    status: 'published',
    createdAtMs: nowMs,
  };

  let createdId = `anc_${nowMs}`;

  if (db) {
    try {
      const firestoreData: Record<string, any> = {
        ...baseRecord,
        content: cleanMessage,
        assignedClass: resolvedTargetClass,
        createdAt: new Date(nowMs).toISOString(),
        timestamp: serverTimestamp(),
      };
      Object.keys(firestoreData).forEach((k) => {
        if (firestoreData[k] === undefined) delete firestoreData[k];
      });
      const docRef = await addDoc(collection(db, 'announcements'), firestoreData);
      createdId = docRef.id;
    } catch (err: any) {
      return { success: false, error: err?.message || 'Failed to broadcast announcement.' };
    }
  }

  const item: AnnouncementItem = { id: createdId, ...baseRecord };
  inMemoryAnnouncements = [item, ...inMemoryAnnouncements.filter((x) => x.id !== createdId)];

  await recordAuditLog({
    action: 'Announcement Broadcasted',
    performedBy: payload.authorEmail || authorName,
    details: `Title: "${item.title}" | Roles: ${cleanRoles.join(', ').toUpperCase()}${resolvedTargetClass ? ` | Scope: ${resolvedTargetClass}` : ' | Scope: Institution-Wide'}${targetGender !== 'all' ? ` | Gender: ${targetGender}` : ''}`,
    category: 'academic',
    status: 'success',
  }).catch(() => {});

  const ancNotif = formatAnnouncementMinimalPayload({
    authorRole: 'admin',
    authorName,
    title: item.title,
    message: item.message,
  });
  triggerUnifiedNotificationBroadcast({
    category: 'announcements',
    eventType: 'announcement_published',
    title: ancNotif.title,
    body: ancNotif.body,
    url: ancNotif.url,
    actionTab: 'announcements',
    eventId: createdId,
    announcementId: createdId,
    audienceRoles: cleanRoles,
    targetGender,
    classId: item.classId,
    sectionId: item.sectionId,
    targetClass: item.targetClass,
  }).catch(() => {});

  return { success: true, item };
}

/**
 * Backward-compatible helper for creating an official Master Admin announcement.
 */
export async function createAnnouncement(
  title: string,
  message: string,
  targetAudience: 'all' | 'students' | 'teachers' | 'crs' | 'grs',
  postedBy = 'Master Admin'
): Promise<{ success: boolean; item: AnnouncementItem }> {
  const audienceRoles: AnnouncementRoleTarget[] =
    targetAudience === 'teachers'
      ? ['teacher']
      : targetAudience === 'crs'
        ? ['cr']
        : targetAudience === 'grs'
          ? ['gr']
          : targetAudience === 'students'
            ? ['student']
            : ['student', 'cr', 'gr', 'teacher'];

  const res = await publishAdminAnnouncement({
    title,
    message,
    audienceRoles,
    authorName: postedBy,
  });

  if (res.success && res.item) {
    return { success: true, item: res.item };
  }

  const fallbackItem: AnnouncementItem = {
    id: `anc-${Date.now()}`,
    title: title.trim(),
    message: message.trim(),
    targetAudience,
    audienceRoles,
    authorRole: 'admin',
    postedBy,
    authorName: postedBy,
    date: formatDateFromMs(Date.now()),
    createdAtMs: Date.now(),
    status: 'published',
  };
  return { success: false, item: fallbackItem };
}

export async function withdrawAnnouncement(
  announcementId: string
): Promise<{ success: boolean; error?: string }> {
  if (!announcementId) return { success: false, error: 'Missing announcement ID.' };
  inMemoryAnnouncements = inMemoryAnnouncements.filter((a) => a.id !== announcementId);
  if (db) {
    try {
      await updateDoc(doc(db, 'announcements', announcementId), {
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
 * Subscribes to live announcements filtered strictly for a specific viewer's portal, role, and section/class scope.
 */
export function subscribeScopedAnnouncements(
  viewer: AnnouncementViewerContext,
  enrolledSubjects: SubjectConfig[],
  onUpdate: (items: AnnouncementItem[]) => void
): () => void {
  if (!db) {
    const filtered = inMemoryAnnouncements
      .filter((a) => isAnnouncementTargetedToViewer(a, viewer, enrolledSubjects))
      .sort(compareAnnouncementsForDisplay);
    onUpdate(filtered);
    return () => {};
  }

  try {
    const unsubscribe = onSnapshot(
      collection(db, 'announcements'),
      (snapshot) => {
        const list: AnnouncementItem[] = [];
        snapshot.forEach((docSnap) => {
          if (!docSnap.exists()) return;
          const hydrated = hydrateAnnouncementDoc(docSnap.id, docSnap.data() as Record<string, any>);
          if (isAnnouncementTargetedToViewer(hydrated, viewer, enrolledSubjects)) {
            list.push(hydrated);
          }
        });
        list.sort(compareAnnouncementsForDisplay);
        onUpdate(list);
      },
      (error) => {
        console.info('[Announcement Service] Scoped listener notice:', error.message);
        onUpdate([]);
      }
    );
    return unsubscribe;
  } catch (err) {
    console.info('[Announcement Service] Scoped setup notice:', err);
    onUpdate([]);
    return () => {};
  }
}

/**
 * Subscribes to announcements formatted for Student Portal notices (legacy compatibility).
 */
export function subscribeToStudentNotices(
  targetAudience: 'all' | 'students' = 'students',
  onUpdate: (notices: NoticeItem[]) => void
): () => void {
  const mapToNoticeItems = (items: AnnouncementItem[]): NoticeItem[] => {
    return items
      .filter((i) => i.status !== 'withdrawn')
      .filter((i) => i.targetAudience === 'all' || i.targetAudience === targetAudience)
      .sort(compareAnnouncementsForDisplay)
      .map(announcementToNoticeItem);
  };

  onUpdate(mapToNoticeItems(inMemoryAnnouncements));

  if (!db) {
    return () => {};
  }

  try {
    const unsubscribe = onSnapshot(
      collection(db, 'announcements'),
      (snapshot) => {
        const remoteItems: AnnouncementItem[] = [];
        snapshot.forEach((docSnap) => {
          if (!docSnap.exists()) return;
          remoteItems.push(hydrateAnnouncementDoc(docSnap.id, docSnap.data() as Record<string, any>));
        });
        inMemoryAnnouncements = remoteItems;
        onUpdate(mapToNoticeItems(remoteItems));
      },
      (error) => {
        console.info('[Announcement Service] Listener notice:', error.message);
        onUpdate(mapToNoticeItems(inMemoryAnnouncements));
      }
    );

    return unsubscribe;
  } catch (err) {
    console.info('[Announcement Service] Setup notice:', err);
    return () => {};
  }
}

/**
 * Subscribes to all live announcements for the Master Admin console.
 */
export function subscribeToAnnouncements(
  onUpdate: (items: AnnouncementItem[]) => void
): () => void {
  if (!db) {
    onUpdate([...inMemoryAnnouncements].filter((i) => i.status !== 'withdrawn'));
    return () => {};
  }

  try {
    const unsubscribe = onSnapshot(
      collection(db, 'announcements'),
      (snapshot) => {
        const remoteItems: AnnouncementItem[] = [];
        snapshot.forEach((docSnap) => {
          if (!docSnap.exists()) return;
          const hydrated = hydrateAnnouncementDoc(docSnap.id, docSnap.data() as Record<string, any>);
          if (hydrated.status !== 'withdrawn') {
            remoteItems.push(hydrated);
          }
        });
        remoteItems.sort((a, b) => (b.createdAtMs || 0) - (a.createdAtMs || 0));
        inMemoryAnnouncements = remoteItems;
        onUpdate(remoteItems);
      },
      (error) => {
        console.info('[Announcement Service] Admin listener notice:', error.message);
        onUpdate([...inMemoryAnnouncements]);
      }
    );
    return unsubscribe;
  } catch {
    return () => {};
  }
}

function readLocalAcknowledgedIds(uid: string): Set<string> {
  if (typeof window === 'undefined' || !uid) return new Set();
  try {
    const raw = localStorage.getItem(`${ACK_STORAGE_PREFIX}${uid}`);
    const parsed = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(parsed) ? parsed.map(String) : []);
  } catch {
    return new Set();
  }
}

function writeLocalAcknowledgedId(uid: string, announcementId: string): void {
  if (typeof window === 'undefined' || !uid || !announcementId) return;
  try {
    const set = readLocalAcknowledgedIds(uid);
    set.add(announcementId);
    localStorage.setItem(`${ACK_STORAGE_PREFIX}${uid}`, JSON.stringify(Array.from(set).slice(-500)));
  } catch {
    // ignore storage errors
  }
}

/**
 * Subscribes to a user's persistent announcement read acknowledgements across devices.
 */
export function subscribeAnnouncementAcknowledgements(
  uid: string | undefined,
  onUpdate: (acknowledgedIds: Set<string>) => void
): () => void {
  if (!uid) {
    onUpdate(new Set());
    return () => {};
  }

  const localSet = readLocalAcknowledgedIds(uid);
  onUpdate(new Set(localSet));

  if (!db) {
    return () => {};
  }

  try {
    const q = query(
      collection(db, 'announcementAcknowledgements'),
      where('uid', '==', uid)
    );
    const unsubscribe = onSnapshot(
      q,
      (snapshot) => {
        const merged = readLocalAcknowledgedIds(uid);
        snapshot.forEach((docSnap) => {
          const data = docSnap.data();
          if (data?.announcementId) {
            merged.add(String(data.announcementId));
          }
        });
        onUpdate(merged);
      },
      () => {
        onUpdate(readLocalAcknowledgedIds(uid));
      }
    );
    return unsubscribe;
  } catch {
    return () => {};
  }
}

/**
 * Persists user acknowledgement after completing the mandatory 7-second read gate.
 */
export async function acknowledgeAnnouncement(
  uid: string | undefined,
  announcementId: string
): Promise<{ success: boolean }> {
  if (!uid || !announcementId) return { success: false };

  writeLocalAcknowledgedId(uid, announcementId);

  if (db) {
    try {
      const safeDocId = `${uid}_${announcementId}`.replace(/[^a-zA-Z0-9_-]/g, '_');
      await setDoc(
        doc(db, 'announcementAcknowledgements', safeDocId),
        {
          uid,
          announcementId,
          acknowledgedAt: new Date().toISOString(),
          acknowledgedAtMs: Date.now(),
          timestamp: serverTimestamp(),
        },
        { merge: true }
      );
    } catch (err) {
      console.info('[Announcement Service] Acknowledgement sync notice:', err);
    }
  }

  return { success: true };
}
