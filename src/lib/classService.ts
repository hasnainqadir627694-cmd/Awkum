import { auth, db } from './firebase';
import { onAuthStateChanged } from 'firebase/auth';
import {
  collection,
  doc,
  setDoc,
  getDocs,
  query,
  where,
  limit,
  onSnapshot,
  serverTimestamp,
  writeBatch,
} from 'firebase/firestore';
import { createSharedSubscription, waitForFirebaseAuthReady } from './firestoreSharedCache';
import { isSnapshotFromCache, recordListenerStart } from './clientFirestoreMetrics';
import { ClassSection } from '../data/adminData';
import { MASTER_ADMIN_EMAIL, recordAuditLog } from './authService';
import {
  auditClassDeletion,
  executePermanentClassDeletion,
} from './academicDeletionService';
import { removeSubjectFromCache } from './subjectService';

let classesCache: ClassSection[] = [];

export function isArchivedClassRecord(data?: Record<string, any> | null): boolean {
  if (!data) return false;
  return data.isArchived === true || data.status === 'Archived' || data.deactivated === true;
}

export function getCachedClasses(): ClassSection[] {
  return classesCache.filter((c) => !isArchivedClassRecord(c));
}

export function resetClassesCache(): void {
  classesCache = [];
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('classhub_classes_changed', { detail: [] }));
  }
}

export function removeClassFromCache(classId: string): void {
  const cleanId = classId.trim();
  classesCache = classesCache.filter((c) => c.id !== cleanId);
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('classhub_classes_changed', { detail: [...classesCache] }));
  }
}

/**
 * Subscribes to real-time academic classes and sections from Cloud Firestore.
 * Does NOT auto-seed default classes; begins with an empty array if none exist.
 */
export function subscribeToClasses(
  onUpdate: (classes: ClassSection[]) => void
): () => void {
  const initialCached = getCachedClasses();
  if (initialCached.length > 0 || !db) {
    onUpdate(initialCached);
  }

  if (!db) {
    return () => {};
  }

  return createSharedSubscription<ClassSection[]>(
    'classes:all_bounded150',
    (emit) => {
      let disposed = false;
      let unsub: (() => void) | null = null;
      let unsubAuthRetry: (() => void) | null = null;
      let hasRetriedAfterAuth = false;
      try {
        const tracker = recordListenerStart({
          collection: 'classes',
          label: 'classes_all_bounded_150',
          source: 'classService.subscribeToClasses',
        });
        let attachedWithUid: string | null = null;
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
            query(collection(db, 'classes'), limit(150)),
            (snapshot) => {
              tracker.recordSnapshot(snapshot.size, isSnapshotFromCache(snapshot));
              const list: ClassSection[] = [];
              snapshot.forEach((d) => {
                if (d.exists()) {
                  const data = d.data();
                  if (isArchivedClassRecord(data)) {
                    return;
                  }
                  list.push({
                    id: d.id,
                    class: data.class || '',
                    section: data.section || '',
                    classId: data.classId || undefined,
                    sectionId: data.sectionId || undefined,
                    academicSession: data.academicSession || undefined,
                    registrationStatus:
                      data.registrationStatus === 'closed'
                        ? 'closed'
                        : data.registrationStatus === 'open'
                          ? 'open'
                          : undefined,
                    totalStudents: Number(data.totalStudents) || 0,
                    assignedCR: data.assignedCR || null,
                    assignedCREmail: data.assignedCREmail || undefined,
                    assignedCRUid: data.assignedCRUid || null,
                    assignedGR: data.assignedGR || null,
                    assignedGREmail: data.assignedGREmail || undefined,
                    assignedGRUid: data.assignedGRUid || null,
                    status: data.status === 'Inactive' ? 'Inactive' : 'Active',
                    isArchived: false,
                  });
                }
              });
              list.sort((a, b) => `${a.class} ${a.section}`.localeCompare(`${b.class} ${b.section}`));
              classesCache = list;
              emit(list);
            },
            (error) => {
              console.info('[Class Service] Classes listener notice:', error.message);
              const cached = getCachedClasses();
              if (cached.length > 0) emit(cached);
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
      } catch (err) {
        console.info('[Class Service] Subscribe notice:', err);
        return () => {};
      }
    },
    (list) => {
      classesCache = list;
      onUpdate([...list]);
    },
    {
      fetchOnce: async () => {
        await waitForFirebaseAuthReady(auth);
        const snap = await getDocs(query(collection(db, 'classes'), limit(150)));
        const list: ClassSection[] = [];
        snap.forEach((d) => {
          if (d.exists()) {
            const data = d.data();
            if (isArchivedClassRecord(data)) return;
            list.push({
              id: d.id,
              class: data.class || '',
              section: data.section || '',
              classId: data.classId || undefined,
              sectionId: data.sectionId || undefined,
              academicSession: data.academicSession || undefined,
              registrationStatus:
                data.registrationStatus === 'closed'
                  ? 'closed'
                  : data.registrationStatus === 'open'
                    ? 'open'
                    : undefined,
              totalStudents: Number(data.totalStudents) || 0,
              assignedCR: data.assignedCR || null,
              assignedCREmail: data.assignedCREmail || undefined,
              assignedCRUid: data.assignedCRUid || null,
              assignedGR: data.assignedGR || null,
              assignedGREmail: data.assignedGREmail || undefined,
              assignedGRUid: data.assignedGRUid || null,
              status: data.status === 'Inactive' ? 'Inactive' : 'Active',
              isArchived: false,
            });
          }
        });
        list.sort((a, b) => `${a.class} ${a.section}`.localeCompare(`${b.class} ${b.section}`));
        classesCache = list;
        return list;
      },
      metrics: {
        collection: 'classes',
        label: 'classes_all_bounded_150',
        source: 'classService.subscribeToClasses',
      },
    }
  );
}

/**
 * Strips any undefined fields, guaranteeing Firestore setDoc never throws:
 * 'Unsupported field value: undefined'.
 */
function cleanPayloadForFirestore<T extends Record<string, any>>(obj: T): Record<string, any> {
  const cleaned: Record<string, any> = {};
  for (const [key, val] of Object.entries(obj)) {
    if (val === undefined) {
      continue;
    }
    cleaned[key] = val;
  }
  return cleaned;
}

/**
 * Creates or updates an official academic Class/Section in Cloud Firestore
 */
export async function saveClassSection(
  classItem: ClassSection,
  adminEmail: string
): Promise<{ success: boolean; error?: string }> {
  const cleanClass = classItem.class.trim().toUpperCase();
  const cleanSection = classItem.section.trim().toUpperCase();

  if (!cleanClass || !cleanSection) {
    return { success: false, error: 'Class name and section code are required.' };
  }

  const docId = classItem.id || `cls_${cleanClass.toLowerCase()}_${cleanSection.toLowerCase()}`;
  const itemToSave: ClassSection = {
    id: docId,
    class: cleanClass,
    section: cleanSection,
    totalStudents: Number(classItem.totalStudents) || 0,
    assignedCR: classItem.assignedCR || null,
    assignedCREmail: classItem.assignedCREmail || undefined,
    status: classItem.status === 'Inactive' ? 'Inactive' : 'Active',
    isArchived: false,
  };

  // Update memory cache immediately
  const existingIdx = classesCache.findIndex((c) => c.id === docId);
  if (existingIdx >= 0) {
    classesCache[existingIdx] = itemToSave;
  } else {
    classesCache.push(itemToSave);
  }

  if (db) {
    try {
      const firestorePayload = cleanPayloadForFirestore({
        id: docId,
        class: cleanClass,
        section: cleanSection,
        totalStudents: Number(classItem.totalStudents) || 0,
        assignedCR: classItem.assignedCR || null,
        assignedCREmail: classItem.assignedCREmail || null,
        status: itemToSave.status,
        isArchived: false,
        updatedAt: serverTimestamp(),
      });

      const batch = writeBatch(db);
      batch.set(doc(db, 'classes', docId), firestorePayload, { merge: true });
      batch.set(
        doc(db, 'publicSections', docId),
        cleanPayloadForFirestore({
          id: docId,
          className: cleanClass,
          name: cleanSection,
          sectionCode: cleanSection,
          label: `${cleanClass} ${cleanSection}`.trim(),
          status: itemToSave.status,
          registrationStatus: itemToSave.status === 'Active' ? 'open' : 'closed',
          updatedAt: serverTimestamp(),
        }),
        { merge: true }
      );
      await batch.commit();

      await recordAuditLog({
        action: 'Academic Class Configured',
        performedBy: adminEmail,
        details: `Configured class ${cleanClass} Section ${cleanSection} (${itemToSave.status})`,
        category: 'academic',
        status: 'success',
      });

      return { success: true };
    } catch (err: any) {
      console.info('[Class Service] Save class error:', err?.message || err);
      return { success: false, error: err?.message || 'Failed to persist class to database.' };
    }
  }

  return { success: true };
}

export interface ClassDependencyReport {
  hasDependencies: boolean;
  subjectsInClassCount: number;
  enrolledStudentsCount: number;
  attendanceSessionsCount: number;
  schedulesCount: number;
  activeCRCount: number;
  assignmentsCount: number;
  documentsCount: number;
  noticesCount: number;
  announcementsCount: number;
  questionsCount: number;
  legacyStudentsCount: number;
  totalDependencies: number;
}

/**
 * Authoritatively audits all dependencies in the permanent deletion blast radius for a class/section.
 */
export async function checkClassDependencies(
  classId: string,
  className?: string,
  section?: string
): Promise<ClassDependencyReport> {
  const result: ClassDependencyReport = {
    hasDependencies: false,
    subjectsInClassCount: 0,
    enrolledStudentsCount: 0,
    attendanceSessionsCount: 0,
    schedulesCount: 0,
    activeCRCount: 0,
    assignmentsCount: 0,
    documentsCount: 0,
    noticesCount: 0,
    announcementsCount: 0,
    questionsCount: 0,
    legacyStudentsCount: 0,
    totalDependencies: 0,
  };

  if (!classId) return result;

  if (auth?.currentUser) {
    try {
      const serverReport = await auditClassDeletion(classId);
      return {
        hasDependencies: serverReport.hasDependencies,
        subjectsInClassCount: serverReport.subjectsInClassCount,
        enrolledStudentsCount: serverReport.enrolledStudentsCount,
        attendanceSessionsCount: serverReport.attendanceSessionsCount,
        schedulesCount: serverReport.schedulesCount,
        activeCRCount: serverReport.activeCRCount,
        assignmentsCount: serverReport.assignmentsCount,
        documentsCount: serverReport.documentsCount,
        noticesCount: serverReport.noticesCount,
        announcementsCount: serverReport.announcementsCount,
        questionsCount: serverReport.questionsCount,
        legacyStudentsCount: serverReport.legacyStudentsCount,
        totalDependencies: serverReport.totalDependencies,
      };
    } catch (err) {
      console.info('[Class Service] Server audit fallback notice:', err);
    }
  }

  if (!db) return result;

  const targetClass = classesCache.find((c) => c.id === classId);
  const resolvedClass = (className || targetClass?.class || '').trim();
  const resolvedSection = (section || targetClass?.section || '').trim();
  const classKey = `${resolvedClass} ${resolvedSection}`.trim();

  try {
    const [usersSnap, attSnap, schedSnap, crSnap] = await Promise.all([
      getDocs(collection(db, 'users')),
      getDocs(collection(db, 'attendanceSessions')),
      getDocs(collection(db, 'schedules')),
      getDocs(query(collection(db, 'crAssignments'), where('status', '==', 'active'))),
    ]);

    let studentMatches = 0;
    usersSnap.forEach((d) => {
      const data = d.data();
      if (data.status !== 'deleted' && data.deleted !== true) {
        const uClass = (data.assignedClass || '').trim().toLowerCase();
        if (
          uClass === classKey.toLowerCase() ||
          uClass === classKey.toLowerCase().replace(/\s+/g, '') ||
          uClass === classId.toLowerCase()
        ) {
          studentMatches++;
        }
      }
    });
    result.enrolledStudentsCount = studentMatches;

    let attMatches = 0;
    attSnap.forEach((d) => {
      const data = d.data();
      const aClass = (data.classId || '').trim().toLowerCase();
      if (
        aClass === classKey.toLowerCase() ||
        aClass === classKey.toLowerCase().replace(/\s+/g, '') ||
        aClass === classId.toLowerCase()
      ) {
        attMatches++;
      }
    });
    result.attendanceSessionsCount = attMatches;

    let schedMatches = 0;
    schedSnap.forEach((d) => {
      const sId = d.id.toLowerCase();
      if (
        sId === classKey.toLowerCase() ||
        sId === classKey.toLowerCase().replace(/\s+/g, '') ||
        sId === classId.toLowerCase()
      ) {
        schedMatches++;
      }
    });
    result.schedulesCount = schedMatches;

    let crMatches = 0;
    crSnap.forEach((d) => {
      const data = d.data();
      const cClass = (data.assignedClass || '').trim().toLowerCase();
      if (
        cClass === classKey.toLowerCase() ||
        cClass === classKey.toLowerCase().replace(/\s+/g, '') ||
        cClass === classId.toLowerCase()
      ) {
        crMatches++;
      }
    });
    result.activeCRCount = crMatches;

    result.totalDependencies =
      result.enrolledStudentsCount +
      result.attendanceSessionsCount +
      result.schedulesCount +
      result.activeCRCount;

    result.hasDependencies = result.totalDependencies > 0;
    return result;
  } catch (err) {
    console.info('[Class Service] Dependency audit notice:', err);
    return result;
  }
}

/**
 * Permanently deletes an academic class/section and everything linked to it
 * (class-scoped subjects, enrolled student & CR accounts, CR assignments,
 * attendance sessions, timetables, assignments, documents, notices, and Q&A)
 * after typed confirmation and Master Admin password re-authentication.
 */
export async function deleteClassSection(
  classId: string,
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
  deletedSubjectIds?: string[];
  removedUserIds?: string[];
  authUsersDeletedCount?: number;
  error?: string;
}> {
  const cleanAdmin = (adminEmail || '').trim().toLowerCase();
  if (!cleanAdmin || cleanAdmin !== MASTER_ADMIN_EMAIL.toLowerCase()) {
    return { success: false, error: 'Unauthorized: Only Master Administrator can delete academic classes.' };
  }

  try {
    const res = await executePermanentClassDeletion({
      classId,
      confirmName: securityConfirmation.confirmName,
      adminPassword: securityConfirmation.adminPassword,
      useGoogleReauth: securityConfirmation.useGoogleReauth,
    });

    removeClassFromCache(classId);
    for (const subjId of res.deletedSubjectIds || []) {
      removeSubjectFromCache(subjId);
    }

    return {
      success: true,
      isPermanentlyDeleted: true,
      deletedDocumentsCount: res.deletedDocumentsCount,
      deletedSubjectIds: res.deletedSubjectIds,
      removedUserIds: res.removedUserIds,
      authUsersDeletedCount: res.authUsersDeletedCount,
    };
  } catch (err: any) {
    return {
      success: false,
      error: err?.message || 'Failed to permanently delete class section.',
    };
  }
}

export const removeClassSection = deleteClassSection;
