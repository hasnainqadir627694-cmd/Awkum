import { apiFetch as fetch } from './apiFetch';
import { db, auth } from './firebase';
import { onAuthStateChanged } from 'firebase/auth';
import {
  collection,
  doc,
  documentId,
  getDoc,
  setDoc,
  deleteDoc,
  getDocs,
  query,
  where,
  limit,
  onSnapshot,
  serverTimestamp,
  addDoc,
  writeBatch,
  FieldValue,
} from 'firebase/firestore';
import {
  createSharedSubscription,
  getCachedOrFetch,
  invalidateSharedCache,
  waitForFirebaseAuthReady,
} from './firestoreSharedCache';
import { isSnapshotFromCache, recordListenerStart, recordOneShotRead } from './clientFirestoreMetrics';
import { SubjectConfig, SubjectInvitation, SubjectTeacherAssignment } from '../data/adminData';
import { recordAuditLog, MASTER_ADMIN_EMAIL } from './authService';
import { generateTeacherInvitation } from './teacherInvitationService';
import { parseClassAndSection, sanitizeAssignmentToSubjectConfig } from './multiSubjectTeachingPolicy';
import {
  auditSubjectDeletion,
  executePermanentSubjectDeletion,
} from './academicDeletionService';

export function isArchivedSubjectRecord(data?: Record<string, any> | null): boolean {
  if (!data) return false;
  return (
    data.isArchived === true ||
    data.deactivated === true ||
    String(data.status || '').trim().toLowerCase() === 'archived' ||
    String(data.offeringStatus || '').trim().toLowerCase() === 'archived'
  );
}

function isMasterAdminActor(adminEmail?: string): boolean {
  const cleanAdmin = (adminEmail || '').trim().toLowerCase();
  if (!cleanAdmin || cleanAdmin !== MASTER_ADMIN_EMAIL.toLowerCase()) {
    return false;
  }
  const currentAuthEmail = auth?.currentUser?.email?.trim().toLowerCase();
  if (currentAuthEmail && currentAuthEmail !== MASTER_ADMIN_EMAIL.toLowerCase()) {
    return false;
  }
  return true;
}

// In-memory cache for zero-latency retrieval (Starts completely empty)
let subjectsCache: SubjectConfig[] = [];
const subjectSubscribers = new Set<(subjects: SubjectConfig[]) => void>();

function deduplicateSubjectsById(list: SubjectConfig[]): SubjectConfig[] {
  const seen = new Map<string, SubjectConfig>();
  for (const item of list) {
    if (!item || !item.id || isArchivedSubjectRecord(item)) continue;
    const cleanId = String(item.id).trim();
    if (!cleanId) continue;
    seen.set(cleanId, { ...item, id: cleanId });
  }
  return Array.from(seen.values());
}

function notifySubjectSubscribers() {
  subjectsCache = deduplicateSubjectsById(subjectsCache);
  const current = [...subjectsCache];
  subjectSubscribers.forEach((cb) => {
    try {
      cb(current);
    } catch (e) {}
  });
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('classhub_subjects_changed', { detail: current }));
  }
}

export function getCachedSubjects(): SubjectConfig[] {
  return deduplicateSubjectsById(subjectsCache);
}

export function resetSubjectsCache(): void {
  subjectsCache = [];
  notifySubjectSubscribers();
}

export function removeSubjectFromCache(subjectId: string): void {
  const cleanId = subjectId.trim();
  subjectsCache = subjectsCache.filter((s) => s.id !== cleanId);
  notifySubjectSubscribers();
}

/**
 * Immediately updates a subject in memory cache and notifies all listeners,
 * guaranteeing zero-latency UI reflection when a teacher claims or is assigned a subject.
 * Always matches strictly by unique document `id` so multi-section offerings sharing a
 * course code (e.g., PF100 in BSSE Sec-A and Sec-B) never collide or duplicate keys.
 */
export function updateSubjectInCache(subject: Partial<SubjectConfig> & { id: string }): void {
  const cleanId = subject.id.trim();
  if (!cleanId) return;
  if (isArchivedSubjectRecord(subject)) {
    removeSubjectFromCache(cleanId);
    return;
  }
  const existingIdx = subjectsCache.findIndex((s) => s.id === cleanId);
  if (existingIdx >= 0) {
    subjectsCache[existingIdx] = { ...subjectsCache[existingIdx], ...subject, id: cleanId } as SubjectConfig;
  } else {
    subjectsCache.push({ ...subject, id: cleanId } as SubjectConfig);
  }
  notifySubjectSubscribers();
}

export function buildSanitizedPublicSubjectOfferingProjection(
  offering: Record<string, any>,
  id: string
): Record<string, any> {
  const status = offering.status || (offering.assignedTeacher ? 'Assigned' : 'Unassigned');
  const isArchived =
    offering.isArchived === true ||
    String(status).trim().toLowerCase() === 'archived' ||
    String(offering.offeringStatus || '').trim().toLowerCase() === 'archived';
  return {
    id,
    catalogSubjectId: offering.catalogSubjectId || null,
    name: offering.name || 'Subject',
    code: offering.code || '',
    creditHours: Number(offering.creditHours) || 3,
    description: offering.description ? String(offering.description).trim() : null,
    assignedClass: offering.assignedClass || null,
    classId: offering.classId || null,
    className: offering.className || null,
    sectionId: offering.sectionId || null,
    sectionName: offering.sectionName || null,
    academicSession: offering.academicSession || null,
    assignedTeacher: offering.assignedTeacher || null,
    teacherUid: offering.teacherUid || null,
    status,
    offeringStatus: offering.offeringStatus || (isArchived ? 'archived' : 'active'),
    isActive: isArchived ? false : offering.isActive !== false,
    isArchived,
  };
}

export const SUBJECTS_SECTION_LIVE_LIMIT = 60;
export const SUBJECTS_CATALOG_LIVE_LIMIT = 250;

/**
 * Direct bounded one-shot fetch for curriculum subjects from Cloud Firestore.
 */
export async function getAllSubjectsFromFirestore(): Promise<SubjectConfig[]> {
  if (!db) return [...subjectsCache];
  try {
    const startedAtMs = Date.now();
    const targetCol = isMasterAdminActor(auth?.currentUser?.email || undefined) ? 'subjects' : 'publicSubjectOfferings';
    const boundedQuery = query(collection(db, targetCol), limit(SUBJECTS_CATALOG_LIVE_LIMIT));
    const snap = await Promise.race([
      getDocs(boundedQuery),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 2500)),
    ]);
    if (!snap) {
      return [...subjectsCache];
    }
    recordOneShotRead({
      collection: 'subjects',
      label: `subjects_all_bounded_${SUBJECTS_CATALOG_LIVE_LIMIT}`,
      source: 'subjectService.getAllSubjectsFromFirestore',
      operation: 'getDocs',
      docCount: snap.size,
      fromCache: isSnapshotFromCache(snap),
      durationMs: Date.now() - startedAtMs,
    });
    const list: SubjectConfig[] = [];
    snap.forEach((d) => {
      if (d.exists()) {
        const data = d.data();
        if (isArchivedSubjectRecord(data)) {
          return;
        }
        list.push({
          id: d.id,
          name: data.name || 'Subject',
          code: data.code || '',
          creditHours: Number(data.creditHours) || 3,
          assignedTeacher: data.assignedTeacher || null,
          teacherEmail: data.teacherEmail || undefined,
          teacherUid: data.teacherUid || undefined,
          status: data.status || (data.assignedTeacher ? 'Assigned' : 'Unassigned'),
          assignedClass: data.assignedClass || undefined,
          classId: data.classId || undefined,
          className: data.className || undefined,
          sectionId: data.sectionId || undefined,
          sectionName: data.sectionName || undefined,
          catalogSubjectId: data.catalogSubjectId || undefined,
          academicSession: data.academicSession || undefined,
          description: data.description || undefined,
          isActive: data.isActive !== false,
          isArchived: false,
          invitationId: data.invitationId || undefined,
          invitationCode: data.invitationCode || undefined,
          invitationStatus: data.invitationStatus || undefined,
        });
      }
    });
    list.sort((a, b) => a.name.localeCompare(b.name));
    subjectsCache = deduplicateSubjectsById(list);
    notifySubjectSubscribers();
    return [...subjectsCache];
  } catch (err) {
    console.info('[Subject Service] Direct fetch error:', err);
    return getCachedSubjects();
  }
}

/**
 * Subscribes to real-time curriculum subjects from Cloud Firestore.
 * Excludes any legacy archived records so only active curriculum subjects are rendered.
 * Multiplexed via `createSharedSubscription` (eliminates duplicate listeners across views)
 * and supports optional `sectionId` scoping so Student Portal only reads its enrolled section.
 */
function mapFirestoreDocToSubject(id: string, data: Record<string, any>): SubjectConfig {
  return {
    id,
    name: data.name || 'Subject',
    code: data.code || '',
    creditHours: Number(data.creditHours) || 3,
    assignedTeacher: data.assignedTeacher || null,
    teacherEmail: data.teacherEmail || undefined,
    teacherUid: data.teacherUid || undefined,
    status: data.status || (data.assignedTeacher ? 'Assigned' : 'Unassigned'),
    assignedClass: data.assignedClass || undefined,
    classId: data.classId || undefined,
    className: data.className || undefined,
    sectionId: data.sectionId || undefined,
    sectionName: data.sectionName || undefined,
    catalogSubjectId: data.catalogSubjectId || undefined,
    academicSession: data.academicSession || undefined,
    institutionId: data.institutionId || undefined,
    institutionName: data.institutionName || undefined,
    description: data.description || undefined,
    isActive: data.isActive !== false,
    isArchived: false,
    teacherAssignedAt: data.teacherAssignedAt || undefined,
    assignmentId: data.assignmentId || undefined,
    lastConfirmedActiveAt: data.lastConfirmedActiveAt || undefined,
    invitationId: data.invitationId || undefined,
    invitationCode: data.invitationCode || undefined,
    invitationStatus: data.invitationStatus || undefined,
  };
}

export function subscribeToCurriculumSubjects(
  onUpdate: (subjects: SubjectConfig[]) => void,
  options?: { sectionId?: string }
): () => void {
  const scopedSectionId = String(options?.sectionId || '').trim();
  const initialCached = scopedSectionId
    ? getCachedSubjects().filter((s) => s.sectionId === scopedSectionId)
    : getCachedSubjects();

  if (!scopedSectionId) {
    subjectSubscribers.add(onUpdate);
  }
  if (initialCached.length > 0 || !db) {
    onUpdate(initialCached);
  }

  if (!db) {
    return () => {
      if (!scopedSectionId) subjectSubscribers.delete(onUpdate);
    };
  }

  let disposed = false;
  let currentTargetCol: 'subjects' | 'publicSubjectOfferings' | null = null;
  let activeUnsubShared: (() => void) | null = null;
  let unsubAuthWatcher: (() => void) | null = null;

  const subscribeForCollection = (targetCol: 'subjects' | 'publicSubjectOfferings') => {
    if (disposed || !db) return;
    currentTargetCol = targetCol;
    if (activeUnsubShared) {
      try {
        activeUnsubShared();
      } catch {
        // ignore
      }
      activeUnsubShared = null;
    }

    const channelKey = scopedSectionId
      ? `${targetCol}:section:${scopedSectionId}`
      : `${targetCol}:all`;
    const metricLabel = scopedSectionId
      ? `subjects_section_${SUBJECTS_SECTION_LIVE_LIMIT}`
      : `subjects_all_bounded_${SUBJECTS_CATALOG_LIVE_LIMIT}`;

    activeUnsubShared = createSharedSubscription<SubjectConfig[]>(
      channelKey,
      (emit) => {
        let localDisposed = false;
        let fallbackDone = false;
        let unsub: (() => void) | null = null;
        let unsubAuthRetry: (() => void) | null = null;
        let hasRetriedAfterAuth = false;
        let attachedWithUid: string | null = null;
        try {
          const tracker = recordListenerStart({
            collection: 'subjects',
            label: metricLabel,
            source: 'subjectService.subscribeToCurriculumSubjects',
          });
          const subjectsQuery = scopedSectionId
            ? query(
                collection(db, targetCol),
                where('sectionId', '==', scopedSectionId),
                limit(SUBJECTS_SECTION_LIVE_LIMIT)
              )
            : query(collection(db, targetCol), limit(SUBJECTS_CATALOG_LIVE_LIMIT));

          const attachListener = () => {
            if (localDisposed) return;
            attachedWithUid = auth?.currentUser?.uid || null;
            if (unsub) {
              try {
                unsub();
              } catch {
                // ignore
              }
              unsub = null;
            }
            unsub = onSnapshot(
              subjectsQuery,
              (snapshot) => {
                tracker.recordSnapshot(snapshot.size, isSnapshotFromCache(snapshot));
                const list: SubjectConfig[] = [];
                snapshot.forEach((d) => {
                  if (d.exists()) {
                    const data = d.data();
                    if (isArchivedSubjectRecord(data)) {
                      return;
                    }
                    list.push(mapFirestoreDocToSubject(d.id, data));
                  }
                });

                list.sort((a, b) => a.name.localeCompare(b.name));
                if (!scopedSectionId) {
                  subjectsCache = list;
                }
                emit(list);
              },
              (error) => {
                console.info('[Subject Service] Subjects listener notice:', error.message);
                const cached = scopedSectionId
                  ? getCachedSubjects().filter((s) => s.sectionId === scopedSectionId)
                  : [...subjectsCache];
                if (cached.length > 0) {
                  emit(cached);
                }
                if (!hasRetriedAfterAuth && auth) {
                  if (!attachedWithUid && auth.currentUser) {
                    hasRetriedAfterAuth = true;
                    attachListener();
                    return;
                  } else if (!auth.currentUser && !unsubAuthRetry) {
                    unsubAuthRetry = onAuthStateChanged(auth, (user) => {
                      if (user && !localDisposed && !hasRetriedAfterAuth) {
                        hasRetriedAfterAuth = true;
                        unsubAuthRetry?.();
                        unsubAuthRetry = null;
                        attachListener();
                      }
                    });
                    return;
                  }
                }
                if (targetCol === 'subjects' && !fallbackDone && !localDisposed) {
                  fallbackDone = true;
                  const fallbackQuery = scopedSectionId
                    ? query(
                        collection(db, 'publicSubjectOfferings'),
                        where('sectionId', '==', scopedSectionId),
                        limit(SUBJECTS_SECTION_LIVE_LIMIT)
                      )
                    : query(collection(db, 'publicSubjectOfferings'), limit(SUBJECTS_CATALOG_LIVE_LIMIT));
                  void getDocs(fallbackQuery)
                    .then((snap) => {
                      if (localDisposed) return;
                      const fallbackList: SubjectConfig[] = [];
                      snap.forEach((d) => {
                        if (d.exists()) {
                          const data = d.data();
                          if (!isArchivedSubjectRecord(data)) {
                            fallbackList.push(mapFirestoreDocToSubject(d.id, data));
                          }
                        }
                      });
                      fallbackList.sort((a, b) => a.name.localeCompare(b.name));
                      if (!scopedSectionId && subjectsCache.length === 0) {
                        subjectsCache = fallbackList;
                      }
                      if (fallbackList.length > 0 || cached.length === 0) {
                        emit(fallbackList);
                      }
                    })
                    .catch(() => {
                      // keep cached state
                    });
                }
              }
            );
          };

          attachListener();

          return () => {
            localDisposed = true;
            unsubAuthRetry?.();
            unsub?.();
            tracker.recordEnd();
          };
        } catch (err) {
          console.info('[Subject Service] Subscribe notice:', err);
          return () => {};
        }
      },
      (list) => {
        if (!disposed) {
          if (!scopedSectionId && list.length > 0) {
            subjectsCache = list;
          }
          onUpdate([...list]);
        }
      },
      {
        fetchOnce: async () => {
          await waitForFirebaseAuthReady(auth);
          const mapSnapToSubjects = (snap: any) => {
            const items: SubjectConfig[] = [];
            snap.forEach((d: any) => {
              if (d.exists()) {
                const data = d.data();
                if (!isArchivedSubjectRecord(data)) {
                  items.push(mapFirestoreDocToSubject(d.id, data));
                }
              }
            });
            items.sort((a, b) => a.name.localeCompare(b.name));
            return items;
          };
          const primaryQuery = scopedSectionId
            ? query(
                collection(db, targetCol),
                where('sectionId', '==', scopedSectionId),
                limit(SUBJECTS_SECTION_LIVE_LIMIT)
              )
            : query(collection(db, targetCol), limit(SUBJECTS_CATALOG_LIVE_LIMIT));
          try {
            const snap = await getDocs(primaryQuery);
            const items = mapSnapToSubjects(snap);
            if (!scopedSectionId) subjectsCache = items;
            return items;
          } catch (err) {
            if (targetCol === 'subjects') {
              const fallbackQuery = scopedSectionId
                ? query(
                    collection(db, 'publicSubjectOfferings'),
                    where('sectionId', '==', scopedSectionId),
                    limit(SUBJECTS_SECTION_LIVE_LIMIT)
                  )
                : query(collection(db, 'publicSubjectOfferings'), limit(SUBJECTS_CATALOG_LIVE_LIMIT));
              const snap = await getDocs(fallbackQuery);
              const items = mapSnapToSubjects(snap);
              if (!scopedSectionId) subjectsCache = items;
              return items;
            }
            throw err;
          }
        },
        metrics: {
          collection: 'subjects',
          label: metricLabel,
          source: 'subjectService.subscribeToCurriculumSubjects',
        },
      }
    );
  };

  const resolveDesiredTargetCol = (email?: string | null): 'subjects' | 'publicSubjectOfferings' =>
    isMasterAdminActor(email || undefined) ? 'subjects' : 'publicSubjectOfferings';

  const startWithAuthReady = () => {
    if (disposed) return;
    const initialTarget = resolveDesiredTargetCol(auth?.currentUser?.email || null);
    subscribeForCollection(initialTarget);

    // Watch auth transitions so if Master Admin finishes hydrating after initial attach,
    // both scoped and unscoped listeners upgrade cleanly from publicSubjectOfferings -> subjects.
    if (auth && !unsubAuthWatcher) {
      unsubAuthWatcher = onAuthStateChanged(auth, (user) => {
        if (disposed) return;
        const desired = resolveDesiredTargetCol(user?.email || null);
        if (desired !== currentTargetCol) {
          subscribeForCollection(desired);
        }
        if (desired === 'subjects') {
          unsubAuthWatcher?.();
          unsubAuthWatcher = null;
        }
      });
    }
  };

  if (auth && !auth.currentUser) {
    void waitForFirebaseAuthReady(auth).then(() => {
      if (!disposed) startWithAuthReady();
    });
  } else {
    startWithAuthReady();
  }

  return () => {
    disposed = true;
    unsubAuthWatcher?.();
    if (!scopedSectionId) {
      subjectSubscribers.delete(onUpdate);
    }
    activeUnsubShared?.();
  };
}

/**
 * Strips any undefined fields and recursively converts undefined or omits them,
 * guaranteeing Firestore setDoc never throws: 'Unsupported field value: undefined'.
 */
function cleanPayloadForFirestore<T extends Record<string, any>>(obj: T): Record<string, any> {
  const cleaned: Record<string, any> = {};
  for (const [key, val] of Object.entries(obj)) {
    if (val === undefined) {
      continue;
    }
    const isFieldValueSentinel =
      val instanceof FieldValue ||
      val?.constructor?.name === 'FieldValue' ||
      (val !== null && typeof val === 'object' && '_methodName' in val);
    if (
      val !== null &&
      typeof val === 'object' &&
      !Array.isArray(val) &&
      !(val instanceof Date) &&
      !isFieldValueSentinel
    ) {
      cleaned[key] = cleanPayloadForFirestore(val);
    } else {
      cleaned[key] = val;
    }
  }
  return cleaned;
}

/**
 * Creates or updates an official curriculum subject in Firestore
 */
export async function saveCurriculumSubject(
  subject: SubjectConfig,
  adminEmail: string
): Promise<{
  success: boolean;
  error?: string;
  invitationId?: string;
  invitationCode?: string;
  invitationPassword?: string;
  invitation?: SubjectInvitation;
  invitationError?: string;
}> {
  if (!isMasterAdminActor(adminEmail)) {
    return { success: false, error: 'Unauthorized: Only Master Administrator can configure curriculum subjects.' };
  }

  const cleanName = subject.name.trim();
  const cleanCode = subject.code.toUpperCase().trim();

  if (!cleanName || !cleanCode) {
    return { success: false, error: 'Subject name and course code are required.' };
  }

  const docId = subject.id || `subj_${cleanCode.toLowerCase().replace(/[^a-z0-9]/g, '_')}_${Date.now()}`;

  const itemToSave: SubjectConfig = {
    id: docId,
    name: cleanName,
    code: cleanCode,
    creditHours: Number(subject.creditHours) || 3,
    status: subject.assignedTeacher ? 'Assigned' : 'Unassigned',
    assignedTeacher: subject.assignedTeacher || null,
    teacherEmail: subject.teacherEmail || undefined,
    teacherUid: subject.teacherUid || undefined,
    assignedClass: subject.assignedClass || undefined,
    description: subject.description ? subject.description.trim() : undefined,
    isActive: subject.isActive !== false,
  };

  // Update memory cache
  const existingIdx = subjectsCache.findIndex((s) => s.id === docId);
  if (existingIdx >= 0) {
    subjectsCache[existingIdx] = itemToSave;
  } else {
    subjectsCache.push(itemToSave);
  }
  notifySubjectSubscribers();

  if (db) {
    try {
      // Build an explicit Firestore payload where no property is undefined
      const firestorePayload = cleanPayloadForFirestore({
        id: docId,
        name: cleanName,
        code: cleanCode,
        creditHours: Number(subject.creditHours) || 3,
        status: subject.assignedTeacher ? 'Assigned' : 'Unassigned',
        assignedTeacher: subject.assignedTeacher || null,
        teacherEmail: subject.teacherEmail || null,
        teacherUid: subject.teacherUid || null,
        assignedClass: subject.assignedClass || null,
        description: subject.description ? subject.description.trim() : null,
        isActive: subject.isActive !== false,
        updatedAt: serverTimestamp(),
      });

      const publicProjection = buildSanitizedPublicSubjectOfferingProjection(
        {
          id: docId,
          name: cleanName,
          code: cleanCode,
          creditHours: Number(subject.creditHours) || 3,
          status: subject.assignedTeacher ? 'Assigned' : 'Unassigned',
          assignedTeacher: subject.assignedTeacher || null,
          teacherUid: subject.teacherUid || null,
          assignedClass: subject.assignedClass || null,
          classId: subject.classId || null,
          className: subject.className || null,
          sectionId: subject.sectionId || null,
          sectionName: subject.sectionName || null,
          catalogSubjectId: subject.catalogSubjectId || null,
          academicSession: subject.academicSession || null,
          description: subject.description ? subject.description.trim() : null,
          isActive: subject.isActive !== false,
          isArchived: false,
          offeringStatus: 'active',
        },
        docId
      );

      const batch = writeBatch(db);
      batch.set(doc(db, 'subjects', docId), firestorePayload, { merge: true });
      batch.set(
        doc(db, 'publicSubjectOfferings', docId),
        cleanPayloadForFirestore({
          ...publicProjection,
          updatedAt: serverTimestamp(),
        }),
        { merge: true }
      );
      await batch.commit();

      await recordAuditLog({
        action: 'Curriculum Subject Configured',
        performedBy: adminEmail,
        details: `Subject ${itemToSave.name} (${itemToSave.code}) configured - ${itemToSave.creditHours} Credit Hours`,
        category: 'academic',
        status: 'success',
      });

      // If subject is unassigned, automatically generate teacher invitation credentials!
      let invitationId: string | undefined = undefined;
      let invitationCode: string | undefined = undefined;
      let invitationPassword: string | undefined = undefined;
      let invitation: SubjectInvitation | undefined = undefined;
      let invitationError: string | undefined = undefined;

      if (!itemToSave.assignedTeacher) {
        try {
          const invResult = await generateTeacherInvitation({
            subjectId: docId,
            adminEmail,
            subjectName: cleanName,
            subjectCode: cleanCode,
            creditHours: Number(subject.creditHours) || 3,
            assignedClass: subject.assignedClass,
          });
          if (invResult.success && invResult.invitationCode && invResult.invitationPassword) {
            invitationId = invResult.invitationId;
            invitationCode = invResult.invitationCode;
            invitationPassword = invResult.invitationPassword;
            invitation = invResult.invitation;
            updateSubjectInCache({
              id: docId,
              invitationId,
              invitationCode,
              invitationStatus: 'active',
            });
          } else {
            invitationError = invResult.error || 'Failed to generate teacher invitation credentials.';
          }
        } catch (invErr: any) {
          invitationError = invErr?.message || 'Failed to generate teacher invitation credentials.';
          console.info('[Subject Service] Auto-invitation generation notice:', invErr);
        }
      }

      return {
        success: true,
        invitationId,
        invitationCode,
        invitationPassword,
        invitation,
        invitationError,
      };
    } catch (err: any) {
      console.info('[Subject Service] Save error:', err?.message || err);
      return { success: false, error: err?.message || 'Failed to save subject to Firestore.' };
    }
  }

  // Fallback offline cache save auto-invitation
  let fallbackInvId: string | undefined = undefined;
  let fallbackInvCode: string | undefined = undefined;
  let fallbackInvPass: string | undefined = undefined;
  let fallbackInv: SubjectInvitation | undefined = undefined;
  let fallbackInvError: string | undefined = undefined;
  if (!itemToSave.assignedTeacher) {
    try {
      const invResult = await generateTeacherInvitation({
        subjectId: docId,
        adminEmail,
        subjectName: cleanName,
        subjectCode: cleanCode,
        creditHours: Number(subject.creditHours) || 3,
        assignedClass: subject.assignedClass,
      });
      if (invResult.success && invResult.invitationCode && invResult.invitationPassword) {
        fallbackInvId = invResult.invitationId;
        fallbackInvCode = invResult.invitationCode;
        fallbackInvPass = invResult.invitationPassword;
        fallbackInv = invResult.invitation;
      } else {
        fallbackInvError = invResult.error || 'Failed to generate teacher invitation credentials.';
      }
    } catch (e: any) {
      fallbackInvError = e?.message || 'Failed to generate teacher invitation credentials.';
    }
  }

  return {
    success: true,
    invitationId: fallbackInvId,
    invitationCode: fallbackInvCode,
    invitationPassword: fallbackInvPass,
    invitation: fallbackInv,
    invitationError: fallbackInvError,
  };
}

/**
 * Explicitly assigns a verified faculty teacher to a specific custom subject
/**
 * Explicitly assigns a verified faculty teacher to a specific custom subject.
 * Creates an authoritative SubjectTeacherAssignment record, updates the Subject doc,
 * sets active teacher status, and updates user roles while preserving existing roles.
 */
export async function assignSubjectTeacher(payload: {
  subjectId: string;
  teacher: {
    name: string;
    email: string;
    uid: string;
    department?: string;
    studentId?: string;
  };
  adminEmail: string;
}): Promise<{ success: boolean; error?: string; assignmentId?: string }> {
  const { subjectId, teacher, adminEmail } = payload;
  if (!isMasterAdminActor(adminEmail)) {
    return { success: false, error: 'Unauthorized: Only Master Administrator can assign subject teachers.' };
  }
  let subject = subjectsCache.find((s) => s.id === subjectId);

  // If not in cache, try fetching from Firestore
  if (!subject && db) {
    try {
      const snap = await getDocs(query(collection(db, 'subjects'), where('__name__', '==', subjectId)));
      if (!snap.empty) {
        const d = snap.docs[0];
        subject = { id: d.id, ...d.data() } as SubjectConfig;
      }
    } catch (e) {}
  }

  if (!subject) {
    return { success: false, error: 'Subject not found in curriculum registry.' };
  }

  const cleanTeacherEmail = teacher.email.trim().toLowerCase();
  const cleanTeacherName = teacher.name.trim();
  const cleanTeacherUid = teacher.uid.trim();

  if (!cleanTeacherUid || cleanTeacherUid.startsWith('uid_')) {
    return { success: false, error: 'Target teacher must have a verified Firebase Authentication UID.' };
  }

  const assignmentDocId = `sta_${subject.id}_${cleanTeacherUid}_${Date.now()}`;
  const nowIso = new Date().toISOString();

  const newAssignment: SubjectTeacherAssignment = {
    id: assignmentDocId,
    subjectId: subject.id,
    subjectName: subject.name,
    subjectCode: subject.code,
    assignedClass: subject.assignedClass || '',
    teacherUid: cleanTeacherUid,
    teacherEmail: cleanTeacherEmail,
    teacherName: cleanTeacherName,
    status: 'active',
    assignedBy: adminEmail,
    assignedAt: nowIso,
    revokedAt: null,
    revokedBy: null,
    revocationReason: null,
    lastConfirmedActiveAt: nowIso,
  };

  const updatedSubject: SubjectConfig = {
    ...subject,
    assignedTeacher: cleanTeacherName,
    teacherEmail: cleanTeacherEmail,
    teacherUid: cleanTeacherUid,
    status: 'Assigned',
    teacherAssignedAt: nowIso,
    assignmentId: assignmentDocId,
    lastConfirmedActiveAt: nowIso,
  };

  // Update memory cache immediately
  const idx = subjectsCache.findIndex((s) => s.id === subjectId);
  if (idx >= 0) {
    subjectsCache[idx] = updatedSubject;
  }
  notifySubjectSubscribers();

  if (db) {
    try {
      // 1. Revoke any prior active assignment for this exact subject
      try {
        const prevSnap = await getDocs(
          query(
            collection(db, 'subjectTeacherAssignments'),
            where('subjectId', '==', subjectId),
            where('status', '==', 'active')
          )
        );
        for (const prevDoc of prevSnap.docs) {
          await setDoc(
            doc(db, 'subjectTeacherAssignments', prevDoc.id),
            {
              status: 'revoked',
              revokedAt: nowIso,
              revokedBy: adminEmail,
              revocationReason: `Replaced by ${cleanTeacherName}`,
            },
            { merge: true }
          );
        }
      } catch (prevErr) {
        console.info('[Subject Service] Notice revoking prior assignment:', prevErr);
      }

      // 2 & 3. Atomically persist assignment, canonical Subject document, and sanitized public projection
      const assignBatch = writeBatch(db);
      assignBatch.set(doc(db, 'subjectTeacherAssignments', assignmentDocId), newAssignment);
      assignBatch.set(
        doc(db, 'subjects', subjectId),
        cleanPayloadForFirestore({
          assignedTeacher: cleanTeacherName,
          teacherEmail: cleanTeacherEmail,
          teacherUid: cleanTeacherUid,
          status: 'Assigned',
          teacherAssignedAt: nowIso,
          assignmentId: assignmentDocId,
          lastConfirmedActiveAt: nowIso,
          updatedAt: serverTimestamp(),
        }),
        { merge: true }
      );
      assignBatch.set(
        doc(db, 'publicSubjectOfferings', subjectId),
        cleanPayloadForFirestore({
          ...buildSanitizedPublicSubjectOfferingProjection(
            {
              ...subject,
              assignedTeacher: cleanTeacherName,
              teacherUid: cleanTeacherUid,
              status: 'Assigned',
              isArchived: false,
            },
            subjectId
          ),
          updatedAt: serverTimestamp(),
        }),
        { merge: true }
      );
      await assignBatch.commit();

      // 4. Update Teacher's user profile: maintain role array and sync assignedSubjects/assignedClasses for scope enforcement
      const userRefUid = doc(db, 'users', cleanTeacherUid);
      const userRefEmail = doc(db, 'users', cleanTeacherEmail.replace(/[@.]/g, '_'));

      let syncedSubjectIds = [subject.id];
      let syncedClasses = subject.assignedClass ? [subject.assignedClass] : [];
      try {
        const activeTeacherSnap = await getDocs(
          query(
            collection(db, 'subjectTeacherAssignments'),
            where('teacherUid', '==', cleanTeacherUid),
            where('status', '==', 'active')
          )
        );
        const subjSet = new Set<string>([subject.id]);
        const clsSet = new Set<string>(subject.assignedClass ? [subject.assignedClass] : []);
        activeTeacherSnap.forEach((docSnap) => {
          const data = docSnap.data();
          if (data.subjectId) subjSet.add(data.subjectId);
          if (data.assignedClass) clsSet.add(data.assignedClass);
        });
        syncedSubjectIds = Array.from(subjSet);
        syncedClasses = Array.from(clsSet);
      } catch {}

      const userUpdatePayload = {
        role: 'teacher',
        roles: ['teacher'],
        teacherStatus: 'active',
        subjectAccessStatus: 'active',
        assignedSubjects: syncedSubjectIds,
        assignedClasses: syncedClasses,
        teacherAssignedAt: nowIso,
        teacherAssignedBy: adminEmail,
        updatedAt: serverTimestamp(),
      };

      await setDoc(userRefUid, userUpdatePayload, { merge: true }).catch(() => {});
      await setDoc(userRefEmail, userUpdatePayload, { merge: true }).catch(() => {});
      await setDoc(
        doc(db, 'teacherProfiles', cleanTeacherUid),
        {
          uid: cleanTeacherUid,
          name: cleanTeacherName,
          teacherStatus: 'active',
          subjectAccessStatus: 'active',
          updatedAt: nowIso,
        },
        { merge: true }
      ).catch(() => {});

      // 5. Record immutable security audit log
      await recordAuditLog({
        action: 'Subject Teacher Assigned',
        performedBy: adminEmail,
        details: `Assigned faculty member ${cleanTeacherName} (${cleanTeacherEmail}, UID: ${cleanTeacherUid.slice(0, 8)}...) to subject ${subject.name} (${subject.code})`,
        category: 'academic',
        status: 'success',
      });

      return { success: true, assignmentId: assignmentDocId };
    } catch (err: any) {
      console.error('[Subject Service] Assign subject teacher error:', err);
      return { success: false, error: err?.message || 'Failed to persist subject teacher assignment.' };
    }
  }

  return { success: true, assignmentId: assignmentDocId };
}

/**
 * Backward compatibility alias for existing callers
 */
export async function assignTeacherToSubject(
  subjectId: string,
  teacher: { name: string; email: string; uid?: string },
  adminEmail: string
): Promise<{ success: boolean; error?: string }> {
  return assignSubjectTeacher({
    subjectId,
    teacher: {
      name: teacher.name,
      email: teacher.email,
      uid: teacher.uid || '',
    },
    adminEmail,
  });
}

/**
 * Explicitly revokes teacher access from a specific subject.
 * Preserves the subject, student enrollments, attendance history, assignments, documents, and submissions.
 */
export async function revokeSubjectTeacher(payload: {
  subjectId: string;
  adminEmail: string;
  reason?: string;
}): Promise<{ success: boolean; error?: string }> {
  const { subjectId, adminEmail, reason } = payload;
  if (!isMasterAdminActor(adminEmail)) {
    return { success: false, error: 'Unauthorized: Only Master Administrator can revoke subject teacher access.' };
  }
  const subject = subjectsCache.find((s) => s.id === subjectId);
  const nowIso = new Date().toISOString();
  const revocationReason = reason || 'Revoked by Master Administrator';

  const updatedSubject: SubjectConfig = {
    ...(subject || { id: subjectId, name: 'Subject', code: 'SUBJ', creditHours: 3 }),
    assignedTeacher: null,
    teacherEmail: null,
    teacherUid: null,
    status: 'Unassigned',
    teacherAssignedAt: null,
    assignmentId: null,
  };

  const idx = subjectsCache.findIndex((s) => s.id === subjectId);
  if (idx >= 0) {
    subjectsCache[idx] = updatedSubject;
  }
  notifySubjectSubscribers();

  if (db) {
    try {
      // 1. Mark active assignments in subjectTeacherAssignments as revoked (preferring authoritative backend transaction)
      const snap = await getDocs(
        query(
          collection(db, 'subjectTeacherAssignments'),
          where('subjectId', '==', subjectId),
          where('status', '==', 'active')
        )
      );

      if (!snap.empty && auth?.currentUser) {
        let lastBackendError: string | undefined;
        let lastRemainingCount = 0;
        let allSucceeded = true;
        for (const d of snap.docs) {
          const backendRes = await revokeSingleSubjectAssignment({
            assignmentId: d.id,
            adminEmail,
            reason: revocationReason,
          });
          if (!backendRes.success) {
            allSucceeded = false;
            lastBackendError = backendRes.error;
            break;
          }
          lastRemainingCount = backendRes.remainingCount ?? 0;
        }
        if (allSucceeded) {
          return { success: true };
        }
        // Revert optimistic cache if backend rejected
        if (idx >= 0 && subject) {
          subjectsCache[idx] = subject;
          notifySubjectSubscribers();
        }
        return {
          success: false,
          error: lastBackendError || 'Failed to revoke subject teacher assignment on server.',
        };
      }

      let revokedTeacherUid = '';
      let revokedTeacherEmail = '';
      let revokedTeacherName = '';

      const revokeBatch = writeBatch(db);
      for (const d of snap.docs) {
        const data = d.data();
        revokedTeacherUid = data.teacherUid || '';
        revokedTeacherEmail = data.teacherEmail || '';
        revokedTeacherName = data.teacherName || '';

        revokeBatch.set(
          doc(db, 'subjectTeacherAssignments', d.id),
          {
            status: 'revoked',
            revokedAt: nowIso,
            revokedBy: adminEmail,
            revocationReason,
          },
          { merge: true }
        );
      }

      // Fallback to subject document properties if assignment doc was absent
      if (!revokedTeacherUid && subject?.teacherUid) {
        revokedTeacherUid = subject.teacherUid;
      }
      if (!revokedTeacherEmail && subject?.teacherEmail) {
        revokedTeacherEmail = subject.teacherEmail;
      }
      if (!revokedTeacherName && subject?.assignedTeacher) {
        revokedTeacherName = subject.assignedTeacher;
      }

      // 2. Atomically update canonical Subject doc and sanitized public projection to unassigned
      revokeBatch.set(
        doc(db, 'subjects', subjectId),
        {
          assignedTeacher: null,
          teacherEmail: null,
          teacherUid: null,
          status: 'Unassigned',
          teacherAssignedAt: null,
          assignmentId: null,
          updatedAt: serverTimestamp(),
        },
        { merge: true }
      );
      revokeBatch.set(
        doc(db, 'publicSubjectOfferings', subjectId),
        {
          assignedTeacher: null,
          teacherUid: null,
          status: 'Unassigned',
          updatedAt: serverTimestamp(),
        },
        { merge: true }
      );
      await revokeBatch.commit();

      // 3. Update teacher user doc: check if they have any other active subjects
      if (revokedTeacherUid || revokedTeacherEmail) {
        // Record in subjectRevocationHistory
        await addDoc(collection(db, 'subjectRevocationHistory'), {
          subjectId,
          subjectName: subject?.name || 'Subject',
          subjectCode: subject?.code || 'SUBJ',
          teacherUid: revokedTeacherUid,
          teacherName: revokedTeacherName || 'Faculty Instructor',
          teacherEmail: revokedTeacherEmail,
          revokedAt: nowIso,
          revokedBy: adminEmail,
          reason: revocationReason,
          operationType: 'single_subject_assignment_revocation',
          operationId: `op_${Date.now()}`,
        }).catch(() => {});
        invalidateSharedCache('subjectRevocationHistory:');

        const otherSnap = revokedTeacherUid
          ? await getDocs(
              query(
                collection(db, 'subjectTeacherAssignments'),
                where('teacherUid', '==', revokedTeacherUid),
                where('status', '==', 'active')
              )
            )
          : revokedTeacherEmail
          ? await getDocs(
              query(
                collection(db, 'subjectTeacherAssignments'),
                where('teacherEmail', '==', revokedTeacherEmail.toLowerCase()),
                where('status', '==', 'active')
              )
            )
          : null;

        const hasRemainingSubjects = Boolean(
          otherSnap && otherSnap.docs.some((osDoc) => osDoc.data().subjectId !== subjectId)
        );

        if (!hasRemainingSubjects) {
          const revokedSubjectTitle = subject?.name || subject?.code || subjectId;
          // Subject-level revocation preserves teacher role (teacherStatus: 'active') while marking subjectAccessStatus: 'revoked'
          const userRevokePayload = {
            teacherStatus: 'active',
            subjectAccessStatus: 'revoked',
            lastSubjectRevokedAt: nowIso,
            lastSubjectRevokedBy: adminEmail,
            lastSubjectRevocationReason: revocationReason,
            lastRevokedSubjectName: revokedSubjectTitle,
            role: 'teacher',
            roles: ['teacher'],
            isCR: false,
            crStatus: 'none',
            assignedSubjects: [],
            assignedClasses: [],
            updatedAt: serverTimestamp(),
          };

          if (revokedTeacherUid) {
            await setDoc(doc(db, 'users', revokedTeacherUid), userRevokePayload, { merge: true }).catch(() => {});
            await setDoc(
              doc(db, 'teacherProfiles', revokedTeacherUid),
              {
                uid: revokedTeacherUid,
                name: revokedTeacherName || 'Faculty Instructor',
                teacherStatus: 'active',
                subjectAccessStatus: 'revoked',
                updatedAt: nowIso,
              },
              { merge: true }
            ).catch(() => {});
          }

          if (revokedTeacherEmail) {
            const slugRef = doc(db, 'users', revokedTeacherEmail.replace(/[@.]/g, '_'));
            const slugSnap = await getDoc(slugRef).catch(() => null);
            if (slugSnap?.exists() || !revokedTeacherUid) {
              await setDoc(
                slugRef,
                {
                  ...userRevokePayload,
                  email: revokedTeacherEmail,
                  ...(revokedTeacherUid ? { uid: revokedTeacherUid } : {}),
                },
                { merge: true }
              ).catch(() => {});
            }

            const teacherDocId = `teacher_${revokedTeacherEmail.replace(/[@.]/g, '_')}`;
            await setDoc(
              doc(db, 'teacherAssignments', teacherDocId),
              {
                status: 'active',
                subjectAccessStatus: 'revoked',
                lastSubjectRevokedAt: nowIso,
                lastSubjectRevokedBy: adminEmail,
                lastSubjectRevocationReason: revocationReason,
                assignedSubjects: [],
              },
              { merge: true }
            ).catch(() => {});
          }
        } else if (otherSnap) {
          // If they still have other active subjects, filter this revoked subject out of their profile
          const remainingSubjIds: string[] = [];
          const remainingClassSet = new Set<string>();
          otherSnap.docs.forEach((osDoc) => {
            const osData = osDoc.data();
            if (osData.subjectId && osData.subjectId !== subjectId) {
              remainingSubjIds.push(osData.subjectId);
              if (osData.assignedClass) remainingClassSet.add(osData.assignedClass);
            }
          });
          const updateRemaining = {
            teacherStatus: 'active',
            subjectAccessStatus: 'active',
            assignedSubjects: remainingSubjIds,
            assignedClasses: Array.from(remainingClassSet),
            updatedAt: serverTimestamp(),
          };
          if (revokedTeacherUid) {
            await setDoc(doc(db, 'users', revokedTeacherUid), updateRemaining, { merge: true }).catch(() => {});
          }
          if (revokedTeacherEmail) {
            const slugRef = doc(db, 'users', revokedTeacherEmail.replace(/[@.]/g, '_'));
            const slugSnap = await getDoc(slugRef).catch(() => null);
            if (slugSnap?.exists() || !revokedTeacherUid) {
              await setDoc(
                slugRef,
                {
                  ...updateRemaining,
                  email: revokedTeacherEmail,
                  ...(revokedTeacherUid ? { uid: revokedTeacherUid } : {}),
                },
                { merge: true }
              ).catch(() => {});
            }
          }
        }
      }

      // 4. Record audit log
      await recordAuditLog({
        action: 'Subject Teacher Access Revoked',
        performedBy: adminEmail,
        details: `Revoked teacher access from subject ${subject?.name || subjectId} (${subject?.code || ''}) - Teacher: ${revokedTeacherName || revokedTeacherEmail || 'None'} - Reason: ${revocationReason}`,
        category: 'academic',
        status: 'warning',
      });

      return { success: true };
    } catch (err: any) {
      console.error('[Subject Service] Revoke subject teacher error:', err);
      return { success: false, error: err?.message || 'Failed to revoke subject teacher access.' };
    }
  }

  return { success: true };
}

export interface SubjectRevocationHistoryItem {
  id: string;
  assignmentId?: string | null;
  subjectId: string;
  subjectName?: string;
  subjectCode?: string;
  assignedClass?: string;
  teacherUid: string;
  teacherName: string;
  teacherEmail: string;
  revokedAt: string;
  revokedBy: string;
  reason: string;
  operationId: string;
}

function mapSubjectRevocationDoc(
  id: string,
  data: Record<string, any>
): SubjectRevocationHistoryItem {
  return {
    id,
    assignmentId: data.assignmentId ?? null,
    subjectId: String(data.subjectId || ''),
    subjectName: String(data.subjectName || ''),
    subjectCode: String(data.subjectCode || ''),
    assignedClass: String(data.assignedClass || ''),
    teacherUid: String(data.teacherUid || ''),
    teacherName: String(data.teacherName || ''),
    teacherEmail: String(data.teacherEmail || ''),
    revokedAt: String(data.revokedAt || ''),
    revokedBy: String(data.revokedBy || ''),
    reason: String(data.reason || ''),
    operationId: String(data.operationId || ''),
  };
}

/**
 * On-demand bounded fetch of teacher revocation history for a specific subject.
 * Replaces continuous live listeners on `subjectRevocationHistory`.
 */
export async function getSubjectRevocationHistory(
  subjectId: string,
  options?: { forceRefresh?: boolean }
): Promise<SubjectRevocationHistoryItem[]> {
  const cleanSubjectId = String(subjectId || '').trim();
  if (!db || !cleanSubjectId) return [];

  if (options?.forceRefresh) {
    invalidateSharedCache(`subjectRevocationHistory:subject:${cleanSubjectId}`);
  }

  return getCachedOrFetch<SubjectRevocationHistoryItem[]>(
    `subjectRevocationHistory:subject:${cleanSubjectId}`,
    async () => {
      try {
        const startedAt = Date.now();
        const q = query(
          collection(db, 'subjectRevocationHistory'),
          where('subjectId', '==', cleanSubjectId),
          limit(100)
        );
        const snap = await getDocs(q);
        recordOneShotRead({
          collection: 'subjectRevocationHistory',
          label: 'subject_revocation_history_ondemand_100',
          source: 'subjectService.getSubjectRevocationHistory',
          operation: 'getDocs',
          docCount: snap.size,
          fromCache: isSnapshotFromCache(snap),
          durationMs: Date.now() - startedAt,
          fetchMode: options?.forceRefresh ? 'manual' : 'initial',
        });

        const list: SubjectRevocationHistoryItem[] = [];
        snap.forEach((d) => {
          if (d.exists()) {
            list.push(mapSubjectRevocationDoc(d.id, d.data()));
          }
        });
        list.sort((a, b) => Date.parse(b.revokedAt || '') - Date.parse(a.revokedAt || ''));
        return list;
      } catch {
        return [];
      }
    },
    60 * 1000
  );
}

/**
 * On-demand bounded fetch of revocation history for a teacher's workload/profile drawer.
 */
export async function getTeacherRevocationHistory(params: {
  teacherUid?: string | null;
  teacherEmail?: string | null;
  forceRefresh?: boolean;
}): Promise<SubjectRevocationHistoryItem[]> {
  const cleanUid = String(params.teacherUid || '').trim();
  const cleanEmail = String(params.teacherEmail || '').trim().toLowerCase();
  if (!db || (!cleanUid && !cleanEmail)) return [];

  const scopeKey = cleanUid ? `uid:${cleanUid}` : `email:${cleanEmail}`;
  if (params.forceRefresh) {
    invalidateSharedCache(`subjectRevocationHistory:teacher:${scopeKey}`);
  }

  return getCachedOrFetch<SubjectRevocationHistoryItem[]>(
    `subjectRevocationHistory:teacher:${scopeKey}`,
    async () => {
      try {
        const startedAt = Date.now();
        const q = cleanUid
          ? query(
              collection(db, 'subjectRevocationHistory'),
              where('teacherUid', '==', cleanUid),
              limit(60)
            )
          : query(
              collection(db, 'subjectRevocationHistory'),
              where('teacherEmail', '==', cleanEmail),
              limit(60)
            );
        const snap = await getDocs(q);
        recordOneShotRead({
          collection: 'subjectRevocationHistory',
          label: 'teacher_revocation_history_ondemand_60',
          source: 'subjectService.getTeacherRevocationHistory',
          operation: 'getDocs',
          docCount: snap.size,
          fromCache: isSnapshotFromCache(snap),
          durationMs: Date.now() - startedAt,
          fetchMode: params.forceRefresh ? 'manual' : 'initial',
        });

        const list: SubjectRevocationHistoryItem[] = [];
        snap.forEach((d) => {
          if (d.exists()) {
            list.push(mapSubjectRevocationDoc(d.id, d.data()));
          }
        });
        list.sort((a, b) => Date.parse(b.revokedAt || '') - Date.parse(a.revokedAt || ''));
        return list;
      } catch {
        return [];
      }
    },
    60 * 1000
  );
}

/**
 * Vacates all subjects occupied by a specific teacher when their account is deleted or faculty role revoked.
 * Sets subjects to 'Unassigned' while PRESERVING 100% of curriculum documents, lecture notes, assignments,
 * student submissions, and attendance history.
 */
export async function vacateSubjectsForTeacher(payload: {
  teacherUid?: string;
  teacherEmail?: string;
  adminEmail: string;
  reason?: string;
}): Promise<{ success: boolean; vacatedSubjectIds: string[]; error?: string }> {
  const { teacherUid, teacherEmail, adminEmail, reason = 'Teacher Account Deletion / Vacancy' } = payload;
  if (!isMasterAdminActor(adminEmail)) {
    return {
      success: false,
      vacatedSubjectIds: [],
      error: 'Unauthorized: Only Master Administrator can vacate teacher subjects.',
    };
  }
  const cleanUid = (teacherUid || '').trim();
  const cleanEmail = (teacherEmail || '').trim().toLowerCase();
  const nowIso = new Date().toISOString();
  const vacatedSubjectIds: string[] = [];
  const vacatedSubjectNames = new Set<string>();

  // Update in-memory subjects cache immediately
  subjectsCache = subjectsCache.map((subj) => {
    const matches =
      (cleanUid && (subj.teacherUid === cleanUid || subj.assignedTeacherId === cleanUid)) ||
      (cleanEmail && (subj.teacherEmail?.toLowerCase() === cleanEmail || subj.assignedTeacherEmail?.toLowerCase() === cleanEmail));

    if (matches) {
      vacatedSubjectIds.push(subj.id);
      if (subj.name) vacatedSubjectNames.add(subj.name);
      return {
        ...subj,
        assignedTeacher: null,
        assignedTeacherId: null,
        assignedTeacherEmail: null,
        teacherEmail: null,
        teacherUid: null,
        assignmentId: null,
        status: 'Unassigned',
        teacherAssignedAt: null,
      };
    }
    return subj;
  });
  notifySubjectSubscribers();
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('classhub_subjects_changed', { detail: subjectsCache }));
  }

  if (db) {
    try {
      // 1. Find all subjects in Firestore matching teacherUid or teacherEmail (bounded)
      const subjectsCol = query(collection(db, 'subjects'), limit(SUBJECTS_CATALOG_LIVE_LIMIT));
      const allSubjectsSnap = await getDocs(subjectsCol);
      recordOneShotRead({
        collection: 'subjects',
        label: `subjects_all_bounded_${SUBJECTS_CATALOG_LIVE_LIMIT}`,
        source: 'subjectService.vacateSubjectsForTeacher',
        operation: 'getDocs',
        docCount: allSubjectsSnap.size,
        fromCache: isSnapshotFromCache(allSubjectsSnap),
      });

      for (const subjDoc of allSubjectsSnap.docs) {
        const d = subjDoc.data();
        const matches =
          (cleanUid && (d.teacherUid === cleanUid || d.assignedTeacherUid === cleanUid || d.assignedTeacherId === cleanUid)) ||
          (cleanEmail && (d.teacherEmail?.toLowerCase() === cleanEmail || d.assignedTeacherEmail?.toLowerCase() === cleanEmail));

        if (matches) {
          if (!vacatedSubjectIds.includes(subjDoc.id)) {
            vacatedSubjectIds.push(subjDoc.id);
          }
          if (d.name) vacatedSubjectNames.add(d.name);
          const vacateBatch = writeBatch(db);
          vacateBatch.set(
            doc(db, 'subjects', subjDoc.id),
            {
              assignedTeacher: null,
              assignedTeacherId: null,
              assignedTeacherEmail: null,
              teacherEmail: null,
              teacherUid: null,
              assignedTeacherUid: null,
              status: 'Unassigned',
              assignmentId: null,
              teacherAssignedAt: null,
              updatedAt: serverTimestamp(),
            },
            { merge: true }
          );
          vacateBatch.set(
            doc(db, 'publicSubjectOfferings', subjDoc.id),
            {
              assignedTeacher: null,
              teacherUid: null,
              status: 'Unassigned',
              updatedAt: serverTimestamp(),
            },
            { merge: true }
          );
          await vacateBatch.commit();
        }
      }

      // 2. Revoke any active assignments in subjectTeacherAssignments
      const staCol = collection(db, 'subjectTeacherAssignments');
      const staSnap = await getDocs(staCol);
      for (const staDoc of staSnap.docs) {
        const d = staDoc.data();
        if (d.status === 'active') {
          const matches =
            (cleanUid && d.teacherUid === cleanUid) ||
            (cleanEmail && d.teacherEmail?.toLowerCase() === cleanEmail);
          if (matches) {
            await setDoc(
              doc(db, 'subjectTeacherAssignments', staDoc.id),
              {
                status: 'revoked',
                revokedAt: nowIso,
                revokedBy: adminEmail,
                revocationReason: reason,
              },
              { merge: true }
            );
          }
        }
      }

      // 2b. Write to subjectRevocationHistory and revoke invitations for each vacated subject
      for (const sId of vacatedSubjectIds) {
        const targetSubj = subjectsCache.find((s) => s.id === sId);
        await addDoc(collection(db, 'subjectRevocationHistory'), {
          subjectId: sId,
          subjectName: targetSubj?.name || 'Subject',
          subjectCode: targetSubj?.code || 'SUBJ',
          teacherUid: cleanUid,
          teacherName: targetSubj?.assignedTeacher || 'Faculty Instructor',
          teacherEmail: cleanEmail,
          revokedAt: nowIso,
          revokedBy: adminEmail,
          reason,
          operationId: `op_vacate_${Date.now()}`,
        }).catch(() => {});
        invalidateSharedCache('subjectRevocationHistory:');

        const invSnap = await getDocs(
          query(collection(db, 'subjectInvitations'), where('subjectId', '==', sId))
        );
        for (const iDoc of invSnap.docs) {
          await setDoc(iDoc.ref, { status: 'revoked', revokedAt: nowIso, revokedBy: adminEmail }, { merge: true }).catch(() => {});
        }
      }

      // 2c. Update user record to revoked teacher status (strictly blocks Student Portal fallback)
      const userRevokePayload = {
        teacherStatus: 'revoked',
        teacherRevokedAt: nowIso,
        teacherRevokedBy: adminEmail,
        teacherRevocationReason: reason,
        ...(vacatedSubjectNames.size > 0
          ? { teacherRevocationSubject: Array.from(vacatedSubjectNames).join(', ') }
          : {}),
        role: 'teacher',
        roles: ['teacher'],
        isCR: false,
        crStatus: 'none',
        assignedSubjects: [],
        assignedClasses: [],
        updatedAt: serverTimestamp(),
      };
      if (cleanUid) {
        await setDoc(doc(db, 'users', cleanUid), userRevokePayload, { merge: true }).catch(() => {});
      }
      if (cleanEmail) {
        const slugRef = doc(db, 'users', cleanEmail.replace(/[@.]/g, '_'));
        const slugSnap = await getDoc(slugRef).catch(() => null);
        if (slugSnap?.exists() || !cleanUid) {
          await setDoc(
            slugRef,
            {
              ...userRevokePayload,
              email: cleanEmail,
              ...(cleanUid ? { uid: cleanUid } : {}),
            },
            { merge: true }
          ).catch(() => {});
        }
        const teacherDocId = `teacher_${cleanEmail.replace(/[@.]/g, '_')}`;
        await setDoc(doc(db, 'teacherAssignments', teacherDocId), {
          status: 'revoked',
          revokedAt: nowIso,
          revokedBy: adminEmail,
          revocationReason: reason,
          assignedSubjects: [],
        }, { merge: true }).catch(() => {});
      }

      // 3. Record audit log
      if (vacatedSubjectIds.length > 0) {
        await recordAuditLog({
          action: 'Subjects Vacated on Faculty Deletion',
          performedBy: adminEmail,
          details: `Vacated ${vacatedSubjectIds.length} subjects (${vacatedSubjectIds.join(', ')}) due to teacher account deletion/revocation (${cleanEmail || cleanUid}). All academic documents, assignments, and submissions preserved.`,
          category: 'academic',
          status: 'warning',
        });
      }

      return { success: true, vacatedSubjectIds };
    } catch (err: any) {
      console.error('[Subject Service] Vacate subjects error:', err);
      return { success: false, vacatedSubjectIds, error: err?.message || 'Failed to vacate subjects.' };
    }
  }

  return { success: true, vacatedSubjectIds };
}

/**
 * Confirms and keeps the current teacher active without recreating the assignment.
 */
export async function keepSubjectTeacherActive(payload: {
  subjectId: string;
  adminEmail: string;
}): Promise<{ success: boolean; error?: string }> {
  const { subjectId, adminEmail } = payload;
  if (!isMasterAdminActor(adminEmail)) {
    return { success: false, error: 'Unauthorized: Only Master Administrator can confirm active faculty status.' };
  }
  const subject = subjectsCache.find((s) => s.id === subjectId);
  const nowIso = new Date().toISOString();

  if (subject) {
    subject.lastConfirmedActiveAt = nowIso;
    notifySubjectSubscribers();
  }

  if (db) {
    try {
      await setDoc(
        doc(db, 'subjects', subjectId),
        {
          lastConfirmedActiveAt: nowIso,
          updatedAt: serverTimestamp(),
        },
        { merge: true }
      );

      const snap = await getDocs(
        query(
          collection(db, 'subjectTeacherAssignments'),
          where('subjectId', '==', subjectId),
          where('status', '==', 'active')
        )
      );

      for (const d of snap.docs) {
        await setDoc(
          doc(db, 'subjectTeacherAssignments', d.id),
          {
            lastConfirmedActiveAt: nowIso,
          },
          { merge: true }
        );
      }

      await recordAuditLog({
        action: 'Subject Teacher Kept Active',
        performedBy: adminEmail,
        details: `Master Admin confirmed active teacher status for ${subject?.name || subjectId} (${subject?.code || ''}) - Teacher: ${subject?.assignedTeacher || 'Active'}`,
        category: 'academic',
        status: 'success',
      });

      return { success: true };
    } catch (err: any) {
      return { success: false, error: err?.message || 'Failed to confirm active teacher status.' };
    }
  }

  return { success: true };
}

/**
 * Subscribes to real-time active assignment for a given subject
 */
export function subscribeToSubjectTeacherAssignment(
  subjectId: string,
  onUpdate: (assignment: SubjectTeacherAssignment | null) => void,
  scope?: { sectionId?: string; assignedClass?: string }
): () => void {
  if (!db || !subjectId) {
    onUpdate(null);
    return () => {};
  }

  try {
    const constraints: any[] = [
      where('subjectId', '==', subjectId),
      where('status', '==', 'active'),
    ];
    const cleanSectionId = String(scope?.sectionId || '').trim();
    const cleanAssignedClass = String(scope?.assignedClass || '').trim();
    if (cleanSectionId) {
      constraints.push(where('sectionId', '==', cleanSectionId));
    } else if (cleanAssignedClass) {
      constraints.push(where('assignedClass', '==', cleanAssignedClass));
    }
    const q = query(collection(db, 'subjectTeacherAssignments'), ...constraints);

    const unsubscribe = onSnapshot(
      q,
      (snap) => {
        if (!snap.empty) {
          const docData = snap.docs[0].data() as SubjectTeacherAssignment;
          onUpdate(docData);
        } else {
          onUpdate(null);
        }
      },
      (err) => {
        console.info('[Subject Service] Subject teacher assignment notice:', err.message);
        onUpdate(null);
      }
    );

    return unsubscribe;
  } catch (e) {
    onUpdate(null);
    return () => {};
  }
}

/**
 * Subscribes to all subjects assigned to a given teacher by UID or Email
 */
/**
 * Idempotent self-healing utility: Scans subjects, subjectTeacherAssignments, and subjectInvitations
 * to construct complete active subject-teacher assignments and automatically repair any missing database records.
 */
export async function repairTeacherSubjectAssignments(
  teacherUid?: string,
  teacherEmail?: string
): Promise<SubjectConfig[]> {
  const rawUid = (teacherUid || '').trim();
  const cleanUid = rawUid.toLowerCase();
  const cleanEmail = (teacherEmail || '').trim().toLowerCase();
  if (!db || (!rawUid && !cleanEmail)) return [];

  // 0. Explicit check: if teacher is marked 'revoked', NEVER repair or resurrect assignments!
  try {
    if (cleanUid) {
      const uSnap = await getDoc(doc(db, 'users', cleanUid));
      if (uSnap.exists() && uSnap.data().teacherStatus === 'revoked') {
        return [];
      }
    }
    if (cleanEmail) {
      const eSnap = await getDoc(doc(db, 'users', cleanEmail.replace(/[@.]/g, '_')));
      if (eSnap.exists() && eSnap.data().teacherStatus === 'revoked') {
        return [];
      }
      const tSnap = await getDoc(doc(db, 'teacherAssignments', `teacher_${cleanEmail.replace(/[@.]/g, '_')}`));
      if (tSnap.exists() && tSnap.data().status === 'revoked') {
        return [];
      }
    }
  } catch {}

  const repairedSubjectsMap = new Map<string, SubjectConfig>();

  try {
    // 1. Fetch sanitized curriculum offerings (bounded)
    const subjectsSnap = await getDocs(
      query(collection(db, 'publicSubjectOfferings'), limit(SUBJECTS_CATALOG_LIVE_LIMIT))
    );
    recordOneShotRead({
      collection: 'subjects',
      label: `subjects_all_bounded_${SUBJECTS_CATALOG_LIVE_LIMIT}`,
      source: 'subjectService.reconcileTeacherSubjects',
      operation: 'getDocs',
      docCount: subjectsSnap.size,
      fromCache: isSnapshotFromCache(subjectsSnap),
    });
    const allSubjects: (SubjectConfig & { id: string })[] = [];
    subjectsSnap.forEach((d) => {
      if (d.exists()) {
        const data = d.data();
        allSubjects.push({
          id: d.id,
          name: data.name || 'Subject',
          code: data.code || '',
          creditHours: Number(data.creditHours) || 3,
          assignedTeacher: data.assignedTeacher || null,
          teacherEmail: data.teacherEmail || undefined,
          teacherUid: data.teacherUid || undefined,
          status: data.status || (data.assignedTeacher ? 'Assigned' : 'Unassigned'),
          assignedClass: data.assignedClass || undefined,
          description: data.description || undefined,
          isActive: data.isActive !== false,
          invitationId: data.invitationId || undefined,
          invitationCode: data.invitationCode || undefined,
          invitationStatus: data.invitationStatus || undefined,
        });
      }
    });

    // Match direct subjects doc
    for (const subj of allSubjects) {
      const sUid = (subj.teacherUid || '').trim().toLowerCase();
      const sEmail = (subj.teacherEmail || '').trim().toLowerCase();
      if (
        subj.status === 'Assigned' &&
        ((cleanUid && sUid === cleanUid) || (cleanEmail && sEmail === cleanEmail))
      ) {
        repairedSubjectsMap.set(subj.id, subj);
      }
    }

    // 2. Query subjectTeacherAssignments scoped strictly to this teacher's UID or email
    const staQueries = [];
    if (rawUid) {
      staQueries.push(query(collection(db, 'subjectTeacherAssignments'), where('teacherUid', '==', rawUid)));
    }
    if (cleanEmail) {
      staQueries.push(query(collection(db, 'subjectTeacherAssignments'), where('teacherEmail', '==', cleanEmail)));
    }
    const staSnaps = await Promise.all(staQueries.map((q) => getDocs(q).catch(() => null)));
    const seenStaIds = new Set<string>();
    for (const staSnap of staSnaps) {
      if (!staSnap) continue;
      staSnap.forEach((d) => {
        if (!d.exists() || seenStaIds.has(d.id)) return;
        seenStaIds.add(d.id);
        const data = d.data();
        if (data.status === 'active') {
          const tUid = (data.teacherUid || '').trim().toLowerCase();
          const tEmail = (data.teacherEmail || '').trim().toLowerCase();
          if ((cleanUid && tUid === cleanUid) || (cleanEmail && tEmail === cleanEmail)) {
            const matchedSubj =
              (data.subjectId ? allSubjects.find((s) => s.id === data.subjectId) : undefined) ||
              (!data.subjectId
                ? allSubjects.find(
                    (s) =>
                      s.code.toLowerCase() === (data.subjectCode || '').toLowerCase() ||
                      s.name.toLowerCase() === (data.subjectName || '').toLowerCase()
                  )
                : undefined) || {
              id: data.subjectId || `subj_${data.subjectCode || 'custom'}`,
              name: data.subjectName || 'Assigned Subject',
              code: data.subjectCode || 'SUBJ',
              creditHours: 3,
              assignedTeacher: data.teacherName || 'Faculty Instructor',
              teacherEmail: data.teacherEmail,
              teacherUid: data.teacherUid,
              status: 'Assigned' as const,
              assignedClass: data.assignedClass || undefined,
            };

            const fullSubj: SubjectConfig = {
              ...matchedSubj,
              assignedTeacher: data.teacherName || matchedSubj.assignedTeacher || 'Faculty Instructor',
              teacherEmail: data.teacherEmail || matchedSubj.teacherEmail || cleanEmail,
              teacherUid: data.teacherUid || matchedSubj.teacherUid || rawUid,
              status: 'Assigned',
            };

            repairedSubjectsMap.set(fullSubj.id, fullSubj);
          }
        }
      });
    }

    // 3. Query subjectInvitations scoped strictly to this teacher's UID or email
    const invQueries = [];
    if (rawUid) {
      invQueries.push(query(collection(db, 'subjectInvitations'), where('claimedByUid', '==', rawUid)));
    }
    if (cleanEmail) {
      invQueries.push(query(collection(db, 'subjectInvitations'), where('claimedByEmail', '==', cleanEmail)));
    }
    const invSnaps = await Promise.all(invQueries.map((q) => getDocs(q).catch(() => null)));
    const seenInvIds = new Set<string>();
    for (const invSnap of invSnaps) {
      if (!invSnap) continue;
      invSnap.forEach((d) => {
        if (!d.exists() || seenInvIds.has(d.id)) return;
        seenInvIds.add(d.id);
        const data = d.data();
        const cEmail = (data.claimedByEmail || '').trim().toLowerCase();
        const cUid = (data.claimedByUid || '').trim().toLowerCase();
        const uidMatches = Boolean(cleanUid && cUid && cUid === cleanUid);
        const emailMatches = Boolean(!cUid && cleanEmail && cEmail === cleanEmail);
        if (data.status === 'claimed' && (uidMatches || emailMatches)) {
          const matchedSubj = allSubjects.find((s) => s.id === data.subjectId);
          if (matchedSubj && matchedSubj.status !== 'Archived') {
            const fullSubj: SubjectConfig = {
              ...matchedSubj,
              assignedTeacher: data.claimedByName || matchedSubj.assignedTeacher || 'Faculty Instructor',
              teacherEmail: cEmail || matchedSubj.teacherEmail || cleanEmail,
              teacherUid: cUid || matchedSubj.teacherUid || rawUid,
              status: 'Assigned',
            };
            repairedSubjectsMap.set(fullSubj.id, fullSubj);
            updateSubjectInCache(fullSubj);
          }
        }
      });
    }
  } catch (err) {
    console.info('[Subject Service] Auto-repair execution notice:', err);
  }

  const repairedList = Array.from(repairedSubjectsMap.values());
  return repairedList;
}

export function subscribeToTeacherSubjectAssignments(
  teacherIdentifier: string | { uid?: string; email?: string; name?: string },
  onUpdate: (assignments: SubjectTeacherAssignment[], subjects: SubjectConfig[]) => void,
  onError?: (errorMessage: string) => void
): () => void {
  const rawUid =
    (typeof teacherIdentifier === 'object' ? teacherIdentifier.uid : teacherIdentifier)?.trim() || '';
  const cleanEmail =
    (typeof teacherIdentifier === 'object' ? teacherIdentifier.email : '')?.trim().toLowerCase() || '';

  if (!db || (!rawUid && !cleanEmail)) {
    onUpdate([], []);
    return () => {};
  }

  let disposed = false;
  let uidAssignments: Array<{ id: string; data: Record<string, any> }> = [];
  let emailAssignments: Array<{ id: string; data: Record<string, any> }> = [];
  const latestSubjects = new Map<string, SubjectConfig>();
  let gotUidAssignments = !rawUid;
  let gotEmailAssignments = !cleanEmail || Boolean(rawUid);
  let gotSubjects = false;
  let didFallbackEmailLookup = false;
  let fetchedOfferingIdsKey = '';

  const hydrateScopedOfferings = async (subjectIds: string[]) => {
    const cleanIds = Array.from(new Set(subjectIds.map((id) => String(id || '').trim()).filter(Boolean))).sort();
    const nextKey = cleanIds.join(',');
    if (gotSubjects && nextKey === fetchedOfferingIdsKey) {
      return;
    }
    fetchedOfferingIdsKey = nextKey;

    try {
      if (cleanIds.length > 0 && db) {
        const chunks: string[][] = [];
        for (let i = 0; i < cleanIds.length; i += 10) {
          chunks.push(cleanIds.slice(i, i + 10));
        }
        const fetchedOfferings = await getCachedOrFetch<SubjectConfig[]>(
          `teacher_scoped_offerings:${nextKey}`,
          async () => {
            if (!db) return [];
            const out: SubjectConfig[] = [];
            await Promise.all(
              chunks.map(async (chunk) => {
                try {
                  const snap = await getDocs(
                    query(collection(db!, 'publicSubjectOfferings'), where(documentId(), 'in', chunk))
                  );
                  snap.forEach((d) => {
                    if (d.exists() && !isArchivedSubjectRecord(d.data())) {
                      out.push(mapFirestoreDocToSubject(d.id, d.data()));
                    }
                  });
                } catch {
                  // Individual subject lookup errors fall back cleanly to assignment metadata
                }
              })
            );
            return out;
          },
          15 * 60 * 1000
        );
        if (disposed) return;
        for (const item of fetchedOfferings) {
          latestSubjects.set(item.id, item);
        }
      }

      // Check legacy direct-assigned subjects for this teacher once (15m TTL) instead of 250-doc catalog listener
      if (rawUid && db) {
        const legacyDirect = await getCachedOrFetch<SubjectConfig[]>(
          `teacher_legacy_subjects:${rawUid}`,
          async () => {
            if (!db) return [];
            try {
              const snap = await getDocs(
                query(collection(db!, 'subjects'), where('teacherUid', '==', rawUid), limit(30))
              );
              const out: SubjectConfig[] = [];
              snap.forEach((d) => {
                if (d.exists() && !isArchivedSubjectRecord(d.data())) {
                  out.push(mapFirestoreDocToSubject(d.id, d.data()));
                }
              });
              return out;
            } catch {
              return [];
            }
          },
          15 * 60 * 1000
        );
        if (disposed) return;
        for (const item of legacyDirect) {
          if (!latestSubjects.has(item.id)) {
            latestSubjects.set(item.id, item);
          }
        }
      }
    } finally {
      if (!disposed) {
        gotSubjects = true;
        emit();
      }
    }
  };

  const emit = () => {
    if (disposed) return;
    // Wait until assignment listener + scoped offerings hydration have delivered initial snapshots
    if (!gotUidAssignments || !gotEmailAssignments || !gotSubjects) return;

    const dedupedMap = new Map<string, Record<string, any>>();
    for (const item of uidAssignments) {
      dedupedMap.set(item.id, item.data);
    }
    for (const item of emailAssignments) {
      if (!dedupedMap.has(item.id)) {
        dedupedMap.set(item.id, item.data);
      }
    }

    const activeAssignments: SubjectTeacherAssignment[] = [];
    const revokedSubjectIds = new Set<string>();
    const activeAssignmentSubjectIds = new Set<string>();

    dedupedMap.forEach((d, itemId) => {
      const dUid = String(d.teacherUid || '').trim();
      const dEmail = String(d.teacherEmail || '').trim().toLowerCase();
      const ownsRecord =
        (rawUid && dUid === rawUid) ||
        (cleanEmail && dEmail && dEmail === cleanEmail);
      if (!ownsRecord) return;

      if (d.status === 'revoked') {
        if (d.subjectId) revokedSubjectIds.add(String(d.subjectId));
        return;
      }
      if (d.status !== 'active') return;

      const subjId = String(d.subjectId || '').trim();
      const catalog = subjId ? latestSubjects.get(subjId) : undefined;
      if (catalog && (catalog.isArchived || catalog.status === 'Archived')) return;

      const parsed = parseClassAndSection(
        d.assignedClass || catalog?.assignedClass,
        d.className || catalog?.className,
        d.sectionName || catalog?.sectionName
      );

      activeAssignmentSubjectIds.add(subjId);
      activeAssignments.push({
        id: itemId,
        subjectId: subjId,
        subjectName: String(d.subjectName || catalog?.name || 'Untitled Subject'),
        subjectCode: String(d.subjectCode || catalog?.code || ''),
        assignedClass: parsed.displayClass,
        classId: d.classId || catalog?.classId,
        className: parsed.className,
        sectionId: d.sectionId || catalog?.sectionId,
        sectionName: parsed.sectionName,
        institutionId: d.institutionId || catalog?.institutionId,
        institutionName: d.institutionName || catalog?.institutionName,
        creditHours: typeof d.creditHours === 'number' ? d.creditHours : catalog?.creditHours ?? 3,
        invitationId: d.invitationId,
        invitationCode: d.invitationCode,
        teacherUid: dUid || rawUid,
        teacherEmail: dEmail || cleanEmail,
        teacherName: String(d.teacherName || catalog?.assignedTeacher || 'Faculty Instructor'),
        status: 'active',
        assignedBy: String(d.assignedBy || 'Master Admin'),
        assignedAt: String(d.assignedAt || new Date().toISOString()),
        lastConfirmedActiveAt: d.lastConfirmedActiveAt || d.assignedAt || null,
      });
    });

    // Legacy compatibility: include directly-admin-assigned subjects only when not revoked in subjectTeacherAssignments
    latestSubjects.forEach((subj, subjId) => {
      if (subj.status !== 'Assigned' || subj.isArchived) return;
      if (activeAssignmentSubjectIds.has(subjId) || revokedSubjectIds.has(subjId)) return;
      const sUid = String(subj.teacherUid || '').trim();
      const sEmail = String(subj.teacherEmail || '').trim().toLowerCase();
      const matches = sUid ? Boolean(rawUid && sUid === rawUid) : Boolean(cleanEmail && sEmail === cleanEmail);
      if (!matches) return;

      const parsed = parseClassAndSection(subj.assignedClass, subj.className, subj.sectionName);
      activeAssignments.push({
        id: subj.assignmentId || `legacy_${subj.id}_${rawUid || cleanEmail}`,
        subjectId: subj.id,
        subjectName: subj.name,
        subjectCode: subj.code,
        assignedClass: parsed.displayClass,
        classId: subj.classId,
        className: parsed.className,
        sectionId: subj.sectionId,
        sectionName: parsed.sectionName,
        institutionId: subj.institutionId,
        institutionName: subj.institutionName,
        creditHours: subj.creditHours ?? 3,
        invitationId: subj.invitationId || undefined,
        invitationCode: subj.invitationCode || undefined,
        teacherUid: sUid || rawUid,
        teacherEmail: sEmail || cleanEmail,
        teacherName: subj.assignedTeacher || 'Faculty Instructor',
        status: 'active',
        assignedBy: 'Master Admin',
        assignedAt: subj.teacherAssignedAt || new Date().toISOString(),
        lastConfirmedActiveAt: subj.lastConfirmedActiveAt || null,
      });
    });

    activeAssignments.sort((a, b) => {
      const nameCmp = (a.subjectName || '').localeCompare(b.subjectName || '');
      if (nameCmp !== 0) return nameCmp;
      return (a.assignedClass || '').localeCompare(b.assignedClass || '');
    });

    const mappedSubjects = activeAssignments.map((a) =>
      sanitizeAssignmentToSubjectConfig(a, latestSubjects.get(a.subjectId) || null)
    );
    onUpdate(activeAssignments, mappedSubjects);
  };

  try {
    const unsubs: Array<() => void> = [];

    const collectSubjectIds = () =>
      [...uidAssignments, ...emailAssignments]
        .map((d) => String(d.data?.subjectId || '').trim())
        .filter(Boolean);

    if (rawUid) {
      const uidQuery = query(
        collection(db, 'subjectTeacherAssignments'),
        where('teacherUid', '==', rawUid),
        limit(50)
      );
      unsubs.push(
        onSnapshot(
          uidQuery,
          (snap) => {
            gotUidAssignments = true;
            uidAssignments = snap.docs.map((d) => ({ id: d.id, data: d.data() }));
            if (uidAssignments.length === 0 && cleanEmail && !didFallbackEmailLookup && db) {
              didFallbackEmailLookup = true;
              void getDocs(
                query(
                  collection(db, 'subjectTeacherAssignments'),
                  where('teacherEmail', '==', cleanEmail),
                  limit(30)
                )
              )
                .then((emailSnap) => {
                  if (disposed) return;
                  emailAssignments = emailSnap.docs.map((d) => ({ id: d.id, data: d.data() }));
                  void hydrateScopedOfferings(collectSubjectIds());
                })
                .catch(() => {
                  if (!disposed) void hydrateScopedOfferings(collectSubjectIds());
                });
            } else {
              void hydrateScopedOfferings(collectSubjectIds());
            }
            emit();
          },
          (err) => {
            console.info('[Subject Service] Teacher UID assignments listener notice:', err.message);
            onError?.(err.message || 'Unable to synchronize teaching assignments.');
          }
        )
      );
    } else if (cleanEmail) {
      const emailQuery = query(
        collection(db, 'subjectTeacherAssignments'),
        where('teacherEmail', '==', cleanEmail),
        limit(50)
      );
      unsubs.push(
        onSnapshot(
          emailQuery,
          (snap) => {
            gotEmailAssignments = true;
            emailAssignments = snap.docs.map((d) => ({ id: d.id, data: d.data() }));
            void hydrateScopedOfferings(collectSubjectIds());
            emit();
          },
          (err) => {
            console.info('[Subject Service] Teacher email assignments listener notice:', err.message);
            onError?.(err.message || 'Unable to synchronize teaching assignments.');
          }
        )
      );
    }

    return () => {
      disposed = true;
      unsubs.forEach((u) => {
        try {
          u();
        } catch {}
      });
    };
  } catch (err: any) {
    onError?.(err?.message || 'Unable to initialize subject assignment listener.');
    return () => {};
  }
}

export function subscribeToSubjectActiveAssignments(
  subjectId: string,
  onUpdate: (assignments: SubjectTeacherAssignment[]) => void
): () => void {
  if (!db || !subjectId) {
    onUpdate([]);
    return () => {};
  }
  try {
    const q = query(
      collection(db, 'subjectTeacherAssignments'),
      where('subjectId', '==', subjectId.trim())
    );
    return onSnapshot(
      q,
      (snap) => {
        const list = snap.docs
          .map((d) => ({ ...d.data(), id: d.id } as SubjectTeacherAssignment))
          .filter((a) => a.status === 'active')
          .sort((a, b) => Date.parse(b.assignedAt || '') - Date.parse(a.assignedAt || ''));
        onUpdate(list);
      },
      () => {
        onUpdate([]);
      }
    );
  } catch {
    onUpdate([]);
    return () => {};
  }
}

export async function revokeSingleSubjectAssignment(payload: {
  assignmentId: string;
  adminEmail: string;
  reason?: string;
}): Promise<{
  success: boolean;
  alreadyRevoked?: boolean;
  remainingCount?: number;
  remainingAssignments?: SubjectTeacherAssignment[];
  teacherStatus?: string;
  subjectAccessStatus?: 'active' | 'revoked';
  error?: string;
}> {
  if (!isMasterAdminActor(payload.adminEmail)) {
    return {
      success: false,
      error: 'Unauthorized: Only Master Administrator can revoke subject assignments.',
    };
  }
  const cleanId = (payload.assignmentId || '').trim();
  if (!cleanId) {
    return { success: false, error: 'Assignment ID is required.' };
  }

  const currentUser = auth?.currentUser;
  if (!currentUser) {
    return { success: false, error: 'Authenticated Master Admin session required.' };
  }

  try {
    const idToken = await currentUser.getIdToken();
    const res = await fetch('/api/admin/revoke-subject-assignment', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${idToken}`,
      },
      body: JSON.stringify({
        assignmentId: cleanId,
        reason: payload.reason || 'Revoked by Master Administrator',
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data?.success) {
      return { success: false, error: data?.error || 'Failed to revoke subject assignment.' };
    }
    return {
      success: true,
      alreadyRevoked: Boolean(data.alreadyRevoked),
      remainingCount: data.remainingCount,
      remainingAssignments: Array.isArray(data.remainingAssignments) ? data.remainingAssignments : undefined,
      teacherStatus: data.teacherStatus,
      subjectAccessStatus: data.subjectAccessStatus,
    };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Network error revoking assignment.' };
  }
}

export interface ReactivateSubjectAssignmentResult {
  success: boolean;
  code?: string;
  error?: string;
  reactivatedAssignment?: SubjectTeacherAssignment;
  activeCount?: number;
  activeAssignments?: SubjectTeacherAssignment[];
  teacherStatus?: 'active';
  subjectAccessStatus?: 'active';
  activeTeacher?: {
    uid: string;
    name: string;
    email: string;
    assignmentId: string | null;
  };
}

/**
 * Authoritatively reactivates a previously revoked teacher for a specific subject via Master Admin backend transaction.
 * Rejects with code 'ACTIVE_TEACHER_EXISTS' (HTTP 409) whenever another active teacher already holds the subject.
 */
export async function reactivateSubjectAssignment(payload: {
  assignmentId?: string | null;
  subjectId?: string | null;
  teacherUid?: string | null;
  teacherEmail?: string | null;
  teacherName?: string | null;
  adminEmail: string;
  reason?: string;
}): Promise<ReactivateSubjectAssignmentResult> {
  if (!isMasterAdminActor(payload.adminEmail)) {
    return {
      success: false,
      code: 'UNAUTHORIZED',
      error: 'Unauthorized: Only Master Administrator can reactivate teacher subject assignments.',
    };
  }

  const cleanAssignmentId = String(payload.assignmentId || '').trim();
  const cleanSubjectId = String(payload.subjectId || '').trim();
  const cleanTeacherUid = String(payload.teacherUid || '').trim();
  const cleanTeacherEmail = String(payload.teacherEmail || '').trim().toLowerCase();

  if (!cleanAssignmentId && (!cleanSubjectId || (!cleanTeacherUid && !cleanTeacherEmail))) {
    return {
      success: false,
      code: 'MISSING_REACTIVATION_TARGET',
      error: 'Target assignment or subject and teacher details are required.',
    };
  }

  const currentUser = auth?.currentUser;
  if (!currentUser) {
    return {
      success: false,
      code: 'UNAUTHENTICATED',
      error: 'Authenticated Master Admin session required.',
    };
  }

  try {
    const idToken = await currentUser.getIdToken();
    const res = await fetch('/api/admin/reactivate-subject-assignment', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${idToken}`,
      },
      body: JSON.stringify({
        assignmentId: cleanAssignmentId || undefined,
        subjectId: cleanSubjectId || undefined,
        teacherUid: cleanTeacherUid || undefined,
        teacherEmail: cleanTeacherEmail || undefined,
        teacherName: payload.teacherName || undefined,
        reason: payload.reason || 'Subject assignment reactivated by Master Admin',
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data?.success) {
      return {
        success: false,
        code: data?.code || (res.status === 409 ? 'ACTIVE_TEACHER_EXISTS' : 'REACTIVATE_FAILED'),
        error: data?.error || 'Failed to reactivate subject assignment.',
        activeTeacher: data?.activeTeacher,
      };
    }

    return {
      success: true,
      reactivatedAssignment: data.reactivatedAssignment,
      activeCount: data.activeCount,
      activeAssignments: Array.isArray(data.activeAssignments) ? data.activeAssignments : undefined,
      teacherStatus: data.teacherStatus,
      subjectAccessStatus: data.subjectAccessStatus,
    };
  } catch (err: any) {
    return {
      success: false,
      code: 'NETWORK_ERROR',
      error: err?.message || 'Network error while reactivating teacher assignment.',
    };
  }
}

/**
 * Subscribes to all subjects assigned to a given teacher by UID or Email.
 * Reconciles across subjects and subjectTeacherAssignments.
 */
export function subscribeToTeacherAssignedSubjects(
  teacherIdentifier: string | { uid?: string; email?: string },
  onUpdate: (subjects: SubjectConfig[]) => void
): () => void {
  return subscribeToTeacherSubjectAssignments(teacherIdentifier, (_assignments, subjects) => {
    onUpdate(subjects);
  });
}

function mapSnapshotDocToAssignment(docId: string, data: Record<string, any>): SubjectTeacherAssignment {
  const parsed = parseClassAndSection(data.assignedClass, data.className, data.sectionName);
  const toIso = (val: any): string | undefined => {
    if (!val) return undefined;
    if (typeof val === 'string') return val;
    if (typeof val?.toDate === 'function') return val.toDate().toISOString();
    return undefined;
  };
  return {
    id: docId,
    subjectId: String(data.subjectId || ''),
    subjectName: String(data.subjectName || ''),
    subjectCode: String(data.subjectCode || ''),
    creditHours: Number(data.creditHours || 3),
    assignedClass: parsed.displayClass,
    classId: data.classId || undefined,
    className: parsed.className,
    sectionId: data.sectionId || undefined,
    sectionName: parsed.sectionName,
    academicSession: data.academicSession || undefined,
    institutionId: data.institutionId || undefined,
    institutionName: data.institutionName || undefined,
    teacherUid: String(data.teacherUid || ''),
    teacherEmail: String(data.teacherEmail || ''),
    teacherName: String(data.teacherName || 'Faculty Instructor'),
    assignedBy: String(data.assignedBy || 'Master Admin'),
    invitationId: data.invitationId || undefined,
    invitationCode: data.invitationCode || undefined,
    status: data.status === 'revoked' ? 'revoked' : 'active',
    assignedAt: toIso(data.assignedAt) || new Date().toISOString(),
    revokedBy: data.revokedBy ?? null,
    revokedAt: toIso(data.revokedAt) ?? null,
    revocationReason: data.revocationReason ?? null,
    reactivatedBy: data.reactivatedBy ?? null,
    reactivatedByUid: data.reactivatedByUid ?? null,
    reactivatedAt: toIso(data.reactivatedAt) ?? null,
    reactivationReason: data.reactivationReason ?? null,
    lastConfirmedActiveAt: toIso(data.lastConfirmedActiveAt),
  };
}

/**
 * Subscribes in real time to ALL `subjectTeacherAssignments` (both active and revoked) across all classes and sections.
 * Used by Master Admin views to detect active-teacher conflicts and display reactivable revoked instructors.
 */
export function subscribeToAllSubjectAssignments(
  onUpdate: (assignments: SubjectTeacherAssignment[]) => void
): () => void {
  if (!db) {
    onUpdate([]);
    return () => {};
  }

  return createSharedSubscription<SubjectTeacherAssignment[]>(
    'subjectTeacherAssignments:all_bounded250',
    (emit) => {
      let disposed = false;
      let unsub: (() => void) | null = null;
      let unsubAuthRetry: (() => void) | null = null;
      let hasRetriedAfterAuth = false;
      let attachedWithUid: string | null = null;
      const tracker = recordListenerStart({
        collection: 'subjectTeacherAssignments',
        label: 'all_subject_assignments_bounded_250',
        source: 'subjectService.subscribeToAllSubjectAssignments',
      });
      const attachListener = () => {
        if (disposed) return;
        attachedWithUid = auth?.currentUser?.uid || null;
        if (unsub) {
          try {
            unsub();
          } catch {
            // ignore
          }
          unsub = null;
        }
        unsub = onSnapshot(
          query(collection(db, 'subjectTeacherAssignments'), limit(250)),
          (snapshot) => {
            tracker.recordSnapshot(snapshot.size, isSnapshotFromCache(snapshot));
            const list: SubjectTeacherAssignment[] = [];
            snapshot.forEach((docSnap) => {
              const data = docSnap.data();
              if (data.status !== 'active' && data.status !== 'revoked') return;
              list.push(mapSnapshotDocToAssignment(docSnap.id, data));
            });
            list.sort((a, b) => String(a.assignedAt || '').localeCompare(String(b.assignedAt || '')));
            emit(list);
          },
          (err) => {
            console.info('[Subject Service] All subject assignments subscription notice:', err?.message || err);
            if (!hasRetriedAfterAuth && auth) {
              if (!attachedWithUid && auth.currentUser) {
                hasRetriedAfterAuth = true;
                attachListener();
              } else if (!auth.currentUser && !unsubAuthRetry) {
                unsubAuthRetry = onAuthStateChanged(auth, (user) => {
                  if (user && !disposed && !hasRetriedAfterAuth) {
                    hasRetriedAfterAuth = true;
                    unsubAuthRetry?.();
                    unsubAuthRetry = null;
                    attachListener();
                  }
                });
              }
            }
          }
        );
      };
      if (auth && !auth.currentUser) {
        void waitForFirebaseAuthReady(auth).then(() => {
          if (!disposed) attachListener();
        });
      } else {
        attachListener();
      }
      return () => {
        disposed = true;
        unsubAuthRetry?.();
        unsub?.();
        tracker.recordEnd();
      };
    },
    onUpdate,
    {
      fetchOnce: async () => {
        await waitForFirebaseAuthReady(auth);
        const snap = await getDocs(query(collection(db, 'subjectTeacherAssignments'), limit(250)));
        const list: SubjectTeacherAssignment[] = [];
        snap.forEach((docSnap) => {
          const data = docSnap.data();
          if (data.status !== 'active' && data.status !== 'revoked') return;
          list.push(mapSnapshotDocToAssignment(docSnap.id, data));
        });
        list.sort((a, b) => String(a.assignedAt || '').localeCompare(String(b.assignedAt || '')));
        return list;
      },
      metrics: {
        collection: 'subjectTeacherAssignments',
        label: 'all_subject_assignments_bounded_250',
        source: 'subjectService.subscribeToAllSubjectAssignments',
      },
    }
  );
}

/**
 * Subscribes in real time to ALL active `subjectTeacherAssignments` across all classes and sections.
 * Multiplexed via `createSharedSubscription` so multiple Admin views share a single bounded listener.
 */
export function subscribeToAllActiveSubjectAssignments(
  onUpdate: (assignments: SubjectTeacherAssignment[]) => void
): () => void {
  if (!db) {
    onUpdate([]);
    return () => {};
  }

  return createSharedSubscription<SubjectTeacherAssignment[]>(
    'subjectTeacherAssignments:active_bounded250',
    (emit) => {
      let disposed = false;
      let unsub: (() => void) | null = null;
      let unsubAuthRetry: (() => void) | null = null;
      let hasRetriedAfterAuth = false;
      let attachedWithUid: string | null = null;
      const tracker = recordListenerStart({
        collection: 'subjectTeacherAssignments',
        label: 'active_subject_assignments_bounded_250',
        source: 'subjectService.subscribeToAllActiveSubjectAssignments',
      });
      const q = query(
        collection(db, 'subjectTeacherAssignments'),
        where('status', '==', 'active'),
        limit(250)
      );
      const attachListener = () => {
        if (disposed) return;
        attachedWithUid = auth?.currentUser?.uid || null;
        if (unsub) {
          try {
            unsub();
          } catch {
            // ignore
          }
          unsub = null;
        }
        unsub = onSnapshot(
          q,
          (snapshot) => {
            tracker.recordSnapshot(snapshot.size, isSnapshotFromCache(snapshot));
            const list: SubjectTeacherAssignment[] = [];
            snapshot.forEach((docSnap) => {
              const data = docSnap.data();
              if (data.status !== 'active') return;
              list.push(mapSnapshotDocToAssignment(docSnap.id, data));
            });
            list.sort((a, b) => String(a.assignedAt || '').localeCompare(String(b.assignedAt || '')));
            emit(list);
          },
          (err) => {
            console.info('[Subject Service] Active assignments subscription notice:', err?.message || err);
            if (!hasRetriedAfterAuth && auth) {
              if (!attachedWithUid && auth.currentUser) {
                hasRetriedAfterAuth = true;
                attachListener();
              } else if (!auth.currentUser && !unsubAuthRetry) {
                unsubAuthRetry = onAuthStateChanged(auth, (user) => {
                  if (user && !disposed && !hasRetriedAfterAuth) {
                    hasRetriedAfterAuth = true;
                    unsubAuthRetry?.();
                    unsubAuthRetry = null;
                    attachListener();
                  }
                });
              }
            }
          }
        );
      };
      if (auth && !auth.currentUser) {
        void waitForFirebaseAuthReady(auth).then(() => {
          if (!disposed) attachListener();
        });
      } else {
        attachListener();
      }
      return () => {
        disposed = true;
        unsubAuthRetry?.();
        unsub?.();
        tracker.recordEnd();
      };
    },
    onUpdate,
    {
      fetchOnce: async () => {
        await waitForFirebaseAuthReady(auth);
        const qActive = query(
          collection(db, 'subjectTeacherAssignments'),
          where('status', '==', 'active'),
          limit(250)
        );
        const snap = await getDocs(qActive);
        const list: SubjectTeacherAssignment[] = [];
        snap.forEach((docSnap) => {
          const data = docSnap.data();
          if (data.status !== 'active') return;
          list.push(mapSnapshotDocToAssignment(docSnap.id, data));
        });
        list.sort((a, b) => String(a.assignedAt || '').localeCompare(String(b.assignedAt || '')));
        return list;
      },
      metrics: {
        collection: 'subjectTeacherAssignments',
        label: 'active_subject_assignments_bounded_250',
        source: 'subjectService.subscribeToAllActiveSubjectAssignments',
      },
    }
  );
}

export interface SubjectDependencyReport {
  hasDependencies: boolean;
  assignmentsCount: number;
  submissionsCount: number;
  documentsCount: number;
  noticesCount: number;
  announcementsCount: number;
  questionsCount: number;
  schedulesCount: number;
  invitationsCount: number;
  activeTeacherAssignmentsCount: number;
  affectedTeachersCount: number;
  affectedRegisteredStudentsCount: number;
  totalDependencies: number;
}

/**
 * Authoritatively audits all dependencies in the permanent deletion blast radius for a subject.
 */
export async function checkSubjectDependencies(subjectId: string): Promise<SubjectDependencyReport> {
  const result: SubjectDependencyReport = {
    hasDependencies: false,
    assignmentsCount: 0,
    submissionsCount: 0,
    documentsCount: 0,
    noticesCount: 0,
    announcementsCount: 0,
    questionsCount: 0,
    schedulesCount: 0,
    invitationsCount: 0,
    activeTeacherAssignmentsCount: 0,
    affectedTeachersCount: 0,
    affectedRegisteredStudentsCount: 0,
    totalDependencies: 0,
  };

  if (!subjectId) {
    return result;
  }

  if (auth?.currentUser) {
    try {
      const serverReport = await auditSubjectDeletion(subjectId);
      return {
        hasDependencies: serverReport.hasDependencies,
        assignmentsCount: serverReport.assignmentsCount,
        submissionsCount: serverReport.submissionsCount,
        documentsCount: serverReport.documentsCount,
        noticesCount: serverReport.noticesCount,
        announcementsCount: serverReport.announcementsCount,
        questionsCount: serverReport.questionsCount,
        schedulesCount: serverReport.schedulesCount,
        invitationsCount: serverReport.invitationsCount,
        activeTeacherAssignmentsCount: serverReport.activeTeacherAssignmentsCount,
        affectedTeachersCount: serverReport.affectedTeachersCount,
        affectedRegisteredStudentsCount: serverReport.affectedRegisteredStudentsCount,
        totalDependencies: serverReport.totalDependencies,
      };
    } catch (err) {
      console.info('[Subject Service] Server audit fallback notice:', err);
    }
  }

  if (!db) return result;

  try {
    const [asgSnap, docSnap, staSnap, schedSnap, invSnap] = await Promise.all([
      getDocs(query(collection(db, 'assignments'), where('subjectId', '==', subjectId))),
      getDocs(query(collection(db, 'documents'), where('subjectId', '==', subjectId))),
      getDocs(query(collection(db, 'subjectTeacherAssignments'), where('subjectId', '==', subjectId), where('status', '==', 'active'))),
      getDocs(collection(db, 'schedules')),
      getDocs(query(collection(db, 'subjectInvitations'), where('subjectId', '==', subjectId))),
    ]);

    result.assignmentsCount = asgSnap.size;
    result.documentsCount = docSnap.size;
    result.activeTeacherAssignmentsCount = staSnap.size;
    result.invitationsCount = invSnap.size;
    result.affectedTeachersCount = staSnap.size;

    let schedMatches = 0;
    schedSnap.forEach((d) => {
      const data = d.data();
      if (Array.isArray(data.items)) {
        if (data.items.some((item: any) => item.subjectId === subjectId)) {
          schedMatches++;
        }
      }
    });
    result.schedulesCount = schedMatches;

    result.totalDependencies =
      result.assignmentsCount +
      result.documentsCount +
      result.activeTeacherAssignmentsCount +
      result.schedulesCount +
      result.invitationsCount;

    result.hasDependencies = result.totalDependencies > 0;
    return result;
  } catch (err) {
    console.info('[Subject Service] Dependency audit notice:', err);
    return result;
  }
}

/**
 * Permanently deletes a subject and all linked records (invitations, teacher bindings,
 * assignments, submissions, documents, notices, announcements, Q&A, schedule slots,
 * and orphaned teacher/subject-bound accounts) after typed confirmation and
 * Master Admin password re-authentication.
 */
export async function deleteCurriculumSubject(
  subjectId: string,
  adminEmail: string,
  securityConfirmation: {
    confirmName: string;
    adminPassword?: string;
    useGoogleReauth?: boolean;
  }
): Promise<{
  success: boolean;
  isPermanentlyDeleted?: boolean;
  deletedDocumentsCount?: number;
  removedUserIds?: string[];
  preservedMultiSubjectTeacherIds?: string[];
  authUsersDeletedCount?: number;
  error?: string;
}> {
  if (!isMasterAdminActor(adminEmail)) {
    return { success: false, error: 'Unauthorized: Only Master Administrator can delete subjects.' };
  }

  const subject = subjectsCache.find((s) => s.id === subjectId);
  const expectedName = (subject?.name || securityConfirmation?.confirmName || '').trim();
  if (!expectedName) {
    return { success: false, error: 'Subject name confirmation is required.' };
  }

  try {
    const res = await executePermanentSubjectDeletion({
      subjectId,
      confirmName: securityConfirmation.confirmName,
      adminPassword: securityConfirmation.adminPassword,
      useGoogleReauth: securityConfirmation.useGoogleReauth,
    });

    removeSubjectFromCache(subjectId);

    return {
      success: true,
      isPermanentlyDeleted: true,
      deletedDocumentsCount: res.deletedDocumentsCount,
      removedUserIds: res.removedUserIds,
      preservedMultiSubjectTeacherIds: res.preservedMultiSubjectTeacherIds,
      authUsersDeletedCount: res.authUsersDeletedCount,
    };
  } catch (err: any) {
    return {
      success: false,
      error: err?.message || 'Failed to permanently delete subject.',
    };
  }
}

export const removeCurriculumSubject = deleteCurriculumSubject;
