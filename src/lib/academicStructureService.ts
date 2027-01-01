import { apiFetch as fetch } from './apiFetch';
import { auth, db } from './firebase';
import { onAuthStateChanged } from 'firebase/auth';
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
import { updateSubjectInCache } from './subjectService';
import { createSharedSubscription, waitForFirebaseAuthReady } from './firestoreSharedCache';
import { isSnapshotFromCache, recordListenerStart } from './clientFirestoreMetrics';
import {
  AcademicClass,
  AcademicEntityStatus,
  AcademicSection,
  ClassSection,
  RegistrationStatus,
  StudentEnrollment,
  SubjectCatalogItem,
  SubjectConfig,
} from '../data/adminData';
import {
  AcademicDependencySummary,
  buildAcademicClassId,
  formatSectionDisplayLabel,
  formatSectionHumanLabel,
  isClassEligibleForRegistration,
  isSectionEligibleForRegistration,
  normalizeAcademicCode,
  normalizeAcademicKey,
  normalizeAcademicText,
  normalizeEntityStatus,
  normalizeRegistrationStatus,
} from './academicStructurePolicy';
import { subscribeToClasses } from './classService';

export interface RegistrationClassOption {
  id: string;
  name: string;
  fullName?: string;
  classCode?: string;
  academicSession?: string;
  openSectionsCount: number;
}

export interface RegistrationSectionOption {
  id: string;
  classId: string;
  className: string;
  academicSession?: string;
  name: string;
  sectionCode?: string;
  label: string;
  humanLabel: string;
}

export interface SectionStudentRow {
  enrollmentId: string;
  uid: string;
  name: string;
  email: string;
  studentId?: string;
  isCR: boolean;
  status: string;
  enrolledAt?: string;
  sectionId: string;
  classId: string;
}

export interface SectionCRRecord {
  id: string;
  uid: string;
  email: string;
  name: string;
  studentId?: string;
  classId?: string;
  className?: string;
  sectionId?: string;
  sectionName?: string;
  assignedClass?: string;
  status: 'active' | 'revoked';
  grantedAt?: string;
  grantedBy?: string;
  revokedAt?: string | null;
  revokedBy?: string | null;
  revocationReason?: string | null;
}

async function getAuthHeaders(required = true): Promise<Record<string, string> | null> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  const user = auth?.currentUser;
  if (!user) {
    return required ? null : headers;
  }
  try {
    const token = await user.getIdToken();
    if (token) headers.Authorization = `Bearer ${token}`;
    return headers;
  } catch {
    return required ? null : headers;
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

function mapAcademicClass(id: string, data: Record<string, any>): AcademicClass {
  const status = normalizeEntityStatus(data.status || (data.isArchived ? 'Archived' : 'Active'));
  const registrationStatus =
    status === 'Active' ? normalizeRegistrationStatus(data.registrationStatus) : 'closed';
  return {
    id: String(data.id || id),
    name: normalizeAcademicText(data.name),
    fullName: normalizeAcademicText(data.fullName || data.name),
    classCode: normalizeAcademicCode(data.classCode || ''),
    academicSession: normalizeAcademicText(data.academicSession || ''),
    description: normalizeAcademicText(data.description || ''),
    status,
    registrationStatus,
    createdAt: data.createdAt ? String(data.createdAt) : undefined,
    createdBy: data.createdBy ? String(data.createdBy) : undefined,
    updatedAt: data.updatedAt ? String(data.updatedAt) : undefined,
    updatedBy: data.updatedBy ? String(data.updatedBy) : undefined,
    archivedAt: data.archivedAt || null,
    archivedBy: data.archivedBy || null,
  };
}

function mapAcademicSection(id: string, data: Record<string, any>): AcademicSection {
  const status = normalizeEntityStatus(data.status || (data.isArchived ? 'Archived' : 'Active'));
  const registrationStatus =
    status === 'Active' ? normalizeRegistrationStatus(data.registrationStatus) : 'closed';
  const className = normalizeAcademicText(data.className || '');
  const name = normalizeAcademicText(data.name || '');
  return {
    id: String(data.id || id),
    classId: String(data.classId || ''),
    className,
    academicSession: normalizeAcademicText(data.academicSession || ''),
    name,
    sectionCode: normalizeAcademicCode(data.sectionCode || name.replace(/^section\s+/i, '')),
    label: normalizeAcademicText(data.label || formatSectionDisplayLabel(className, name)),
    status,
    registrationStatus,
    assignedCRUid: data.assignedCRUid || null,
    assignedCRName: data.assignedCRName || null,
    assignedCREmail: data.assignedCREmail || null,
    assignedGRUid: data.assignedGRUid || null,
    assignedGRName: data.assignedGRName || null,
    assignedGREmail: data.assignedGREmail || null,
    createdAt: data.createdAt ? String(data.createdAt) : undefined,
    createdBy: data.createdBy ? String(data.createdBy) : undefined,
    updatedAt: data.updatedAt ? String(data.updatedAt) : undefined,
    updatedBy: data.updatedBy ? String(data.updatedBy) : undefined,
    archivedAt: data.archivedAt || null,
    archivedBy: data.archivedBy || null,
  };
}

function mapCatalogSubject(id: string, data: Record<string, any>): SubjectCatalogItem {
  return {
    id: String(data.id || id),
    name: normalizeAcademicText(data.name),
    code: normalizeAcademicCode(data.code),
    creditHours: Number(data.creditHours) > 0 ? Number(data.creditHours) : 3,
    description: normalizeAcademicText(data.description || ''),
    status: normalizeEntityStatus(data.status || (data.isArchived ? 'Archived' : 'Active')),
    createdAt: data.createdAt ? String(data.createdAt) : undefined,
    createdBy: data.createdBy ? String(data.createdBy) : undefined,
    updatedAt: data.updatedAt ? String(data.updatedAt) : undefined,
    updatedBy: data.updatedBy ? String(data.updatedBy) : undefined,
    archivedAt: data.archivedAt || null,
    archivedBy: data.archivedBy || null,
  };
}

function mapEnrollment(id: string, data: Record<string, any>): StudentEnrollment {
  return {
    id: String(data.id || id),
    studentUid: String(data.studentUid || ''),
    studentEmail: String(data.studentEmail || '').trim().toLowerCase(),
    studentName: String(data.studentName || ''),
    studentId: data.studentId ? String(data.studentId) : undefined,
    classId: String(data.classId || ''),
    className: String(data.className || ''),
    sectionId: String(data.sectionId || ''),
    sectionName: String(data.sectionName || ''),
    assignedClass: String(
      data.assignedClass || formatSectionDisplayLabel(data.className || '', data.sectionName || '')
    ),
    academicSession: data.academicSession ? String(data.academicSession) : undefined,
    status: (data.status || 'active') as StudentEnrollment['status'],
    registrationStatus: data.registrationStatus === 'pending' ? 'pending' : 'approved',
    enrolledAt: String(data.enrolledAt || ''),
    approvedAt: data.approvedAt || null,
    approvedBy: data.approvedBy || null,
    transferredAt: data.transferredAt || null,
    transferredBy: data.transferredBy || null,
    previousEnrollmentId: data.previousEnrollmentId || null,
    transferReason: data.transferReason || null,
    updatedAt: data.updatedAt ? String(data.updatedAt) : undefined,
  };
}

// =========================================================================
// LOCAL CONFIRMED CACHE & AUTH-HYDRATION RESILIENCE HELPERS
// =========================================================================

const PRIMARY_ADMIN_EMAIL = 'hasnainbuilds724656@gmail.com';
const localConfirmedClasses = new Map<string, AcademicClass>();
const localConfirmedSections = new Map<string, AcademicSection>();
const localClassSyncListeners = new Set<() => void>();
const localSectionSyncListeners = new Set<() => void>();

function isMasterAdminSignedIn(): boolean {
  return String(auth?.currentUser?.email || '').trim().toLowerCase() === PRIMARY_ADMIN_EMAIL;
}

function upsertLocalAcademicClass(cls?: AcademicClass | null): void {
  if (!cls || !cls.id) return;
  localConfirmedClasses.set(cls.id, cls);
  localClassSyncListeners.forEach((cb) => {
    try {
      cb();
    } catch {
      // ignore listener errors
    }
  });
}

function upsertLocalAcademicSection(sec?: AcademicSection | null): void {
  if (!sec || !sec.id) return;
  localConfirmedSections.set(sec.id, sec);
  localSectionSyncListeners.forEach((cb) => {
    try {
      cb();
    } catch {
      // ignore listener errors
    }
  });
}

// =========================================================================
// REAL-TIME FIRESTORE SUBSCRIPTIONS
// =========================================================================

export function subscribeToAcademicClasses(
  onUpdate: (classes: AcademicClass[]) => void
): () => void {
  if (!db) {
    onUpdate([]);
    return () => {};
  }
  return createSharedSubscription<AcademicClass[]>(
    'academicClasses:all',
    (emit) => {
      let canonicalList: AcademicClass[] = [];
      let legacyClassesList: ClassSection[] = [];
      let lastEmitted: AcademicClass[] = [];
      let disposed = false;
      let unsubCanonical: (() => void) | null = null;
      let unsubAuthRetry: (() => void) | null = null;
      let hasRetriedAfterAuth = false;
      let fallbackFetched = false;

      const mergeAndEmit = () => {
        const classMap = new Map<string, AcademicClass>();
        // 1. Add canonical academic classes
        for (const cls of canonicalList) {
          classMap.set(cls.id, cls);
        }
        // 2. Overlay confirmed mutations from current session (ensures instant reflection even if listener lags/errored)
        for (const [id, cls] of localConfirmedClasses.entries()) {
          const existing = classMap.get(id);
          if (!existing || !existing.updatedAt || (cls.updatedAt && cls.updatedAt >= existing.updatedAt)) {
            classMap.set(id, cls);
          }
        }
        // 3. Synthesize missing classes from legacy classes collection
        for (const leg of legacyClassesList) {
          if (!leg.class || leg.isArchived) continue;
          const cleanName = normalizeAcademicText(leg.class);
          const canonicalId = buildAcademicClassId(cleanName, leg.academicSession || '');
          const alreadyExists = Array.from(classMap.values()).some(
            (c) =>
              c.id === leg.classId ||
              c.id === canonicalId ||
              normalizeAcademicKey(c.name) === normalizeAcademicKey(cleanName) ||
              (c.fullName && normalizeAcademicKey(c.fullName) === normalizeAcademicKey(cleanName))
          );
          if (!alreadyExists) {
            const synthesized: AcademicClass = {
              id: leg.classId || canonicalId,
              name: cleanName,
              fullName: cleanName,
              classCode: normalizeAcademicCode(cleanName.replace(/[^A-Za-z0-9]/g, '').slice(0, 12)),
              academicSession: normalizeAcademicText(leg.academicSession || ''),
              description: '',
              status: leg.status === 'Inactive' ? 'Inactive' : 'Active',
              registrationStatus:
                leg.registrationStatus || (leg.status === 'Inactive' ? 'closed' : 'open'),
            };
            classMap.set(synthesized.id, synthesized);
          }
        }
        const merged = Array.from(classMap.values()).sort((a, b) => a.name.localeCompare(b.name));
        lastEmitted = merged;
        emit(merged);
      };

      const runErrorFallbackFetch = async () => {
        if (fallbackFetched || disposed) return;
        fallbackFetched = true;
        try {
          if (isMasterAdminSignedIn()) {
            const headers = await getAuthHeaders(false);
            if (headers?.Authorization) {
              const res = await fetch('/api/academic/admin/classes', { headers });
              const parsed = await parseJsonResponse(res);
              if (!disposed && parsed.ok && Array.isArray(parsed.data.classes)) {
                canonicalList = (parsed.data.classes as AcademicClass[]).map((c) =>
                  mapAcademicClass(c.id, c)
                );
                mergeAndEmit();
                return;
              }
            }
          }
          // Public registration fallback if canonical collection is unreadable
          const reg = await fetchRegistrationClasses();
          if (!disposed && reg.success && reg.classes.length > 0 && canonicalList.length === 0) {
            canonicalList = reg.classes.map((c) => ({
              id: c.id,
              name: c.name,
              fullName: c.fullName || c.name,
              classCode: c.classCode || '',
              academicSession: c.academicSession || '',
              description: '',
              status: 'Active',
              registrationStatus: 'open',
            }));
            mergeAndEmit();
          }
        } catch {
          // keep legacy/lastEmitted state
        }
      };

      try {
        const tracker = recordListenerStart({
          collection: 'academicClasses',
          label: 'academic_classes_all_100',
          source: 'academicStructureService.subscribeToAcademicClasses',
        });

        let attachedWithUid: string | null = null;
        const attachListener = () => {
          if (disposed) return;
          attachedWithUid = auth?.currentUser?.uid || null;
          if (unsubCanonical) {
            try {
              unsubCanonical();
            } catch {
              // ignore
            }
            unsubCanonical = null;
          }
          unsubCanonical = onSnapshot(
            query(collection(db, 'academicClasses'), limit(100)),
            (snap) => {
              tracker.recordSnapshot(snap.size, isSnapshotFromCache(snap));
              const list: AcademicClass[] = [];
              snap.forEach((d) => {
                if (d.exists()) list.push(mapAcademicClass(d.id, d.data()));
              });
              canonicalList = list;
              mergeAndEmit();
            },
            (err) => {
              console.warn('[AcademicStructureService] academicClasses snapshot notice:', err?.message);
              if (lastEmitted.length > 0) {
                emit(lastEmitted);
              } else {
                mergeAndEmit();
              }
              void runErrorFallbackFetch();
              if (!hasRetriedAfterAuth && auth) {
                if (!attachedWithUid && auth.currentUser) {
                  hasRetriedAfterAuth = true;
                  fallbackFetched = false;
                  attachListener();
                } else if (!auth.currentUser && !unsubAuthRetry) {
                  unsubAuthRetry = onAuthStateChanged(auth, (user) => {
                    if (user && !disposed && !hasRetriedAfterAuth) {
                      hasRetriedAfterAuth = true;
                      fallbackFetched = false;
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

        const onLocalSync = () => {
          if (!disposed) mergeAndEmit();
        };
        localClassSyncListeners.add(onLocalSync);

        const unsubLegacy = subscribeToClasses((legList) => {
          legacyClassesList = legList || [];
          mergeAndEmit();
        });

        return () => {
          disposed = true;
          localClassSyncListeners.delete(onLocalSync);
          unsubAuthRetry?.();
          unsubCanonical?.();
          unsubLegacy();
          tracker.recordEnd();
        };
      } catch (err) {
        console.warn('[AcademicStructureService] subscribeToAcademicClasses error:', err);
        mergeAndEmit();
        return () => {};
      }
    },
    onUpdate,
    {
      metrics: {
        collection: 'academicClasses',
        label: 'academic_classes_all_100',
        source: 'academicStructureService.subscribeToAcademicClasses',
      },
    }
  );
}

export function subscribeToAcademicSections(
  onUpdate: (sections: AcademicSection[]) => void,
  classId?: string
): () => void {
  if (!db) {
    onUpdate([]);
    return () => {};
  }
  const cleanClassId = String(classId || '').trim();
  const channelKey = cleanClassId ? `sections:class:${cleanClassId}` : 'sections:all';
  const metricLabel = cleanClassId ? 'sections_by_class_100' : 'sections_all_bounded_200';
  return createSharedSubscription<AcademicSection[]>(
    channelKey,
    (emit) => {
      let canonicalSections: AcademicSection[] = [];
      let legacyClassesList: ClassSection[] = [];
      let lastEmitted: AcademicSection[] = [];
      let disposed = false;
      let unsubCanonical: (() => void) | null = null;
      let unsubAuthRetry: (() => void) | null = null;
      let hasRetriedAfterAuth = false;
      let fallbackFetched = false;

      const mergeAndEmit = () => {
        const sectionMap = new Map<string, AcademicSection>();
        // 1. Add canonical sections
        for (const sec of canonicalSections) {
          sectionMap.set(sec.id, sec);
        }
        // 2. Overlay confirmed mutations from current session
        for (const [id, sec] of localConfirmedSections.entries()) {
          const existing = sectionMap.get(id);
          if (!existing || !existing.updatedAt || (sec.updatedAt && sec.updatedAt >= existing.updatedAt)) {
            sectionMap.set(id, sec);
          }
        }
        // 3. Synthesize missing sections from legacy classes
        for (const leg of legacyClassesList) {
          if (!leg.section || leg.isArchived) continue;
          const cleanClassName = normalizeAcademicText(leg.class);
          const cleanSecName = normalizeAcademicText(leg.section);
          const boundClassId = leg.classId || buildAcademicClassId(cleanClassName, leg.academicSession || '');
          const secId = leg.sectionId || leg.id;

          const alreadyExists = Array.from(sectionMap.values()).some(
            (s) =>
              s.id === secId ||
              (normalizeAcademicKey(s.name) === normalizeAcademicKey(cleanSecName) &&
                (s.classId === boundClassId ||
                  normalizeAcademicKey(s.classId) === normalizeAcademicKey(boundClassId) ||
                  normalizeAcademicKey(s.className) === normalizeAcademicKey(cleanClassName)))
          );

          if (!alreadyExists) {
            const synthesized: AcademicSection = {
              id: secId,
              classId: boundClassId,
              className: cleanClassName,
              academicSession: normalizeAcademicText(leg.academicSession || ''),
              name: cleanSecName,
              sectionCode: normalizeAcademicCode(cleanSecName.replace(/^section\s+/i, '')),
              label: formatSectionDisplayLabel(cleanClassName, cleanSecName),
              status: leg.status === 'Inactive' ? 'Inactive' : 'Active',
              registrationStatus:
                leg.registrationStatus || (leg.status === 'Inactive' ? 'closed' : 'open'),
              assignedCRUid: leg.assignedCRUid || null,
              assignedCRName: leg.assignedCR || null,
              assignedCREmail: leg.assignedCREmail || null,
              assignedGRUid: leg.assignedGRUid || null,
              assignedGRName: leg.assignedGR || null,
              assignedGREmail: leg.assignedGREmail || null,
            };
            sectionMap.set(synthesized.id, synthesized);
          }
        }

        let merged = Array.from(sectionMap.values());
        if (cleanClassId) {
          merged = merged.filter(
            (s) =>
              s.classId === cleanClassId ||
              normalizeAcademicKey(s.classId) === normalizeAcademicKey(cleanClassId) ||
              normalizeAcademicKey(s.className) === normalizeAcademicKey(cleanClassId)
          );
        }
        merged.sort((a, b) => a.label.localeCompare(b.label));
        lastEmitted = merged;
        emit(merged);
      };

      const runErrorFallbackFetch = async () => {
        if (fallbackFetched || disposed) return;
        fallbackFetched = true;
        try {
          if (isMasterAdminSignedIn()) {
            const headers = await getAuthHeaders(false);
            if (headers?.Authorization) {
              const endpoint = cleanClassId
                ? `/api/academic/admin/sections?classId=${encodeURIComponent(cleanClassId)}`
                : '/api/academic/admin/sections';
              const res = await fetch(endpoint, { headers });
              const parsed = await parseJsonResponse(res);
              if (!disposed && parsed.ok && Array.isArray(parsed.data.sections)) {
                canonicalSections = (parsed.data.sections as AcademicSection[]).map((s) =>
                  mapAcademicSection(s.id, s)
                );
                mergeAndEmit();
                return;
              }
            }
          }
          // Bounded publicSections fallback (readable even before auth or while rules settle)
          const pubQuery = cleanClassId
            ? query(collection(db, 'publicSections'), where('classId', '==', cleanClassId), limit(100))
            : query(collection(db, 'publicSections'), limit(200));
          const pubSnap = await getDocs(pubQuery);
          if (!disposed && !pubSnap.empty && canonicalSections.length === 0) {
            const list: AcademicSection[] = [];
            pubSnap.forEach((d) => {
              if (d.exists()) list.push(mapAcademicSection(d.id, d.data()));
            });
            canonicalSections = list;
            mergeAndEmit();
          }
        } catch {
          // keep legacy/lastEmitted state
        }
      };

      try {
        const tracker = recordListenerStart({
          collection: 'sections',
          label: metricLabel,
          source: 'academicStructureService.subscribeToAcademicSections',
        });
        const q = cleanClassId
          ? query(collection(db, 'sections'), where('classId', '==', cleanClassId), limit(100))
          : query(collection(db, 'sections'), limit(200));

        let attachedWithUid: string | null = null;
        const attachListener = () => {
          if (disposed) return;
          attachedWithUid = auth?.currentUser?.uid || null;
          if (unsubCanonical) {
            try {
              unsubCanonical();
            } catch {
              // ignore
            }
            unsubCanonical = null;
          }
          unsubCanonical = onSnapshot(
            q,
            (snap) => {
              tracker.recordSnapshot(snap.size, isSnapshotFromCache(snap));
              const list: AcademicSection[] = [];
              snap.forEach((d) => {
                if (d.exists()) list.push(mapAcademicSection(d.id, d.data()));
              });
              canonicalSections = list;
              mergeAndEmit();
            },
            (err) => {
              console.warn('[AcademicStructureService] sections snapshot notice:', err?.message);
              if (lastEmitted.length > 0) {
                emit(lastEmitted);
              } else {
                mergeAndEmit();
              }
              void runErrorFallbackFetch();
              if (!hasRetriedAfterAuth && auth) {
                if (!attachedWithUid && auth.currentUser) {
                  hasRetriedAfterAuth = true;
                  fallbackFetched = false;
                  attachListener();
                } else if (!auth.currentUser && !unsubAuthRetry) {
                  unsubAuthRetry = onAuthStateChanged(auth, (user) => {
                    if (user && !disposed && !hasRetriedAfterAuth) {
                      hasRetriedAfterAuth = true;
                      fallbackFetched = false;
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

        const onLocalSync = () => {
          if (!disposed) mergeAndEmit();
        };
        localSectionSyncListeners.add(onLocalSync);

        const unsubLegacy = subscribeToClasses((legList) => {
          legacyClassesList = legList || [];
          mergeAndEmit();
        });

        return () => {
          disposed = true;
          localSectionSyncListeners.delete(onLocalSync);
          unsubAuthRetry?.();
          unsubCanonical?.();
          unsubLegacy();
          tracker.recordEnd();
        };
      } catch (err) {
        console.warn('[AcademicStructureService] subscribeToAcademicSections error:', err);
        mergeAndEmit();
        return () => {};
      }
    },
    onUpdate,
    {
      metrics: {
        collection: 'sections',
        label: metricLabel,
        source: 'academicStructureService.subscribeToAcademicSections',
      },
    }
  );
}

export function subscribeToSubjectCatalog(
  onUpdate: (items: SubjectCatalogItem[]) => void
): () => void {
  if (!db) {
    onUpdate([]);
    return () => {};
  }
  return createSharedSubscription<SubjectCatalogItem[]>(
    'subjectCatalog:all',
    (emit) => {
      let disposed = false;
      let unsub: (() => void) | null = null;
      let unsubAuthRetry: (() => void) | null = null;
      let hasRetriedAfterAuth = false;
      try {
        const tracker = recordListenerStart({
          collection: 'subjectCatalog',
          label: 'subject_catalog_all_250',
          source: 'academicStructureService.subscribeToSubjectCatalog',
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
            query(collection(db, 'subjectCatalog'), limit(250)),
            (snap) => {
              tracker.recordSnapshot(snap.size, isSnapshotFromCache(snap));
              const list: SubjectCatalogItem[] = [];
              snap.forEach((d) => {
                if (d.exists()) list.push(mapCatalogSubject(d.id, d.data()));
              });
              list.sort((a, b) => a.name.localeCompare(b.name));
              emit(list);
            },
            (err) => {
              console.warn('[AcademicStructureService] subjectCatalog snapshot notice:', err?.message);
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
      } catch {
        return () => {};
      }
    },
    onUpdate,
    {
      fetchOnce: async () => {
        await waitForFirebaseAuthReady(auth);
        const snap = await getDocs(query(collection(db, 'subjectCatalog'), limit(250)));
        const list: SubjectCatalogItem[] = [];
        snap.forEach((d) => {
          if (d.exists()) list.push(mapCatalogSubject(d.id, d.data()));
        });
        list.sort((a, b) => a.name.localeCompare(b.name));
        return list;
      },
      metrics: {
        collection: 'subjectCatalog',
        label: 'subject_catalog_all_250',
        source: 'academicStructureService.subscribeToSubjectCatalog',
      },
    }
  );
}

export function subscribeToStudentEnrollments(
  onUpdate: (enrollments: StudentEnrollment[]) => void,
  sectionId?: string
): () => void {
  if (!db) {
    onUpdate([]);
    return () => {};
  }
  const cleanSectionId = String(sectionId || '').trim();
  const channelKey = cleanSectionId
    ? `studentEnrollments:section:${cleanSectionId}`
    : 'studentEnrollments:all_bounded300';
  const metricLabel = cleanSectionId
    ? 'student_enrollments_by_section'
    : 'student_enrollments_all_bounded_300';
  return createSharedSubscription<StudentEnrollment[]>(
    channelKey,
    (emit) => {
      let disposed = false;
      let unsub: (() => void) | null = null;
      let unsubAuthRetry: (() => void) | null = null;
      let hasRetriedAfterAuth = false;
      try {
        const tracker = recordListenerStart({
          collection: 'studentEnrollments',
          label: metricLabel,
          source: 'academicStructureService.subscribeToStudentEnrollments',
        });
        const q = cleanSectionId
          ? query(collection(db, 'studentEnrollments'), where('sectionId', '==', cleanSectionId), limit(250))
          : query(collection(db, 'studentEnrollments'), limit(300));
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
            q,
            (snap) => {
              tracker.recordSnapshot(snap.size, isSnapshotFromCache(snap));
              const list: StudentEnrollment[] = [];
              snap.forEach((d) => {
                if (d.exists()) list.push(mapEnrollment(d.id, d.data()));
              });
              emit(list);
            },
            (err) => {
              console.warn('[AcademicStructureService] studentEnrollments snapshot notice:', err?.message);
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
      } catch {
        return () => {};
      }
    },
    onUpdate,
    {
      fetchOnce: async () => {
        await waitForFirebaseAuthReady(auth);
        const qEnr = cleanSectionId
          ? query(collection(db, 'studentEnrollments'), where('sectionId', '==', cleanSectionId), limit(250))
          : query(collection(db, 'studentEnrollments'), limit(300));
        const snap = await getDocs(qEnr);
        const list: StudentEnrollment[] = [];
        snap.forEach((d) => {
          if (d.exists()) list.push(mapEnrollment(d.id, d.data()));
        });
        return list;
      },
      metrics: {
        collection: 'studentEnrollments',
        label: metricLabel,
        source: 'academicStructureService.subscribeToStudentEnrollments',
      },
    }
  );
}

export function subscribeToStudentActiveEnrollment(
  studentUid: string | undefined,
  onUpdate: (enrollment: StudentEnrollment | null) => void
): () => void {
  if (!db || !studentUid) {
    onUpdate(null);
    return () => {};
  }
  return createSharedSubscription<StudentEnrollment | null>(
    `studentActiveEnrollment:${studentUid}`,
    (emit) => {
      try {
        const tracker = recordListenerStart({
          collection: 'studentEnrollments',
          label: 'student_active_enrollment',
          source: 'academicStructureService.subscribeToStudentActiveEnrollment',
        });
        const q = query(
          collection(db, 'studentEnrollments'),
          where('studentUid', '==', studentUid),
          where('status', '==', 'active'),
          limit(5)
        );
        const unsub = onSnapshot(
          q,
          (snap) => {
            tracker.recordSnapshot(snap.size, isSnapshotFromCache(snap));
            if (snap.empty) {
              emit(null);
              return;
            }
            const first = snap.docs[0];
            emit(mapEnrollment(first.id, first.data()));
          },
          () => emit(null)
        );
        return () => {
          unsub();
          tracker.recordEnd();
        };
      } catch {
        emit(null);
        return () => {};
      }
    },
    onUpdate,
    {
      userScoped: true,
      fetchOnce: async () => {
        await waitForFirebaseAuthReady(auth);
        const qActiveEnr = query(
          collection(db, 'studentEnrollments'),
          where('studentUid', '==', studentUid),
          where('status', '==', 'active'),
          limit(5)
        );
        const snap = await getDocs(qActiveEnr);
        if (snap.empty) return null;
        const first = snap.docs[0];
        return mapEnrollment(first.id, first.data());
      },
      metrics: {
        collection: 'studentEnrollments',
        label: 'student_active_enrollment',
        source: 'academicStructureService.subscribeToStudentActiveEnrollment',
      },
    }
  );
}

// =========================================================================
// PUBLIC DYNAMIC REGISTRATION LOADERS (Zero Hardcoded Fallbacks)
// =========================================================================

export async function fetchRegistrationClasses(): Promise<{
  success: boolean;
  classes: RegistrationClassOption[];
  error?: string;
}> {
  try {
    const headers = (await getAuthHeaders(false)) || { 'Content-Type': 'application/json' };
    const res = await fetch('/api/academic/registration/classes', { headers });
    const parsed = await parseJsonResponse(res);
    if (parsed.ok && Array.isArray(parsed.data.classes)) {
      return { success: true, classes: parsed.data.classes as RegistrationClassOption[] };
    }
    if (!parsed.isBackendUnavailable && !parsed.ok) {
      // Fall through to Firestore direct read if unauthenticated REST failed
    }
  } catch {
    // Fall through to direct Firestore read
  }

  if (!db) {
    return { success: false, classes: [], error: 'Unable to reach academic directory.' };
  }

  try {
    const [clsSnap, secSnap] = await Promise.all([
      getDocs(
        query(
          collection(db, 'academicClasses'),
          where('status', '==', 'Active'),
          where('registrationStatus', '==', 'open')
        )
      ),
      getDocs(
        query(
          collection(db, 'publicSections'),
          where('status', '==', 'Active'),
          where('registrationStatus', '==', 'open')
        )
      ),
    ]);

    const allSections: AcademicSection[] = [];
    secSnap.forEach((d) => {
      if (d.exists()) allSections.push(mapAcademicSection(d.id, d.data()));
    });

    const eligibleClasses: RegistrationClassOption[] = [];
    clsSnap.forEach((d) => {
      if (!d.exists()) return;
      const cls = mapAcademicClass(d.id, d.data());
      if (!isClassEligibleForRegistration(cls)) return;
      const openSections = allSections.filter((s) => isSectionEligibleForRegistration(s, cls));
      eligibleClasses.push({
        id: cls.id,
        name: cls.name,
        fullName: cls.fullName,
        classCode: cls.classCode,
        academicSession: cls.academicSession,
        openSectionsCount: openSections.length,
      });
    });

    eligibleClasses.sort((a, b) => a.name.localeCompare(b.name));
    return { success: true, classes: eligibleClasses };
  } catch (err: any) {
    return {
      success: false,
      classes: [],
      error: err?.message || 'Unable to load available academic classes.',
    };
  }
}

export async function fetchRegistrationSections(classId: string): Promise<{
  success: boolean;
  sections: RegistrationSectionOption[];
  error?: string;
}> {
  const cleanClassId = String(classId || '').trim();
  if (!cleanClassId) {
    return { success: true, sections: [] };
  }

  try {
    const headers = (await getAuthHeaders(false)) || { 'Content-Type': 'application/json' };
    const res = await fetch(
      `/api/academic/registration/sections?classId=${encodeURIComponent(cleanClassId)}`,
      { headers }
    );
    const parsed = await parseJsonResponse(res);
    if (parsed.ok && Array.isArray(parsed.data.sections)) {
      return { success: true, sections: parsed.data.sections as RegistrationSectionOption[] };
    }
    if (!parsed.isBackendUnavailable && parsed.status === 409) {
      return { success: false, sections: [], error: parsed.data.error };
    }
  } catch {
    // Fall through to direct Firestore read
  }

  if (!db) {
    return { success: false, sections: [], error: 'Unable to load sections for this class.' };
  }

  try {
    const [clsSnap, secSnap] = await Promise.all([
      getDoc(doc(db, 'academicClasses', cleanClassId)),
      getDocs(
        query(
          collection(db, 'publicSections'),
          where('classId', '==', cleanClassId),
          where('status', '==', 'Active'),
          where('registrationStatus', '==', 'open')
        )
      ),
    ]);

    if (!clsSnap.exists()) {
      return { success: false, sections: [], error: 'Selected academic class not found.' };
    }
    const parentClass = mapAcademicClass(clsSnap.id, clsSnap.data());
    if (!isClassEligibleForRegistration(parentClass)) {
      return { success: false, sections: [], error: 'Registration is closed for this class.' };
    }

    const sections: RegistrationSectionOption[] = [];
    secSnap.forEach((d) => {
      if (!d.exists()) return;
      const sec = mapAcademicSection(d.id, d.data());
      if (!isSectionEligibleForRegistration(sec, parentClass)) return;
      sections.push({
        id: sec.id,
        classId: sec.classId,
        className: parentClass.name,
        academicSession: parentClass.academicSession || sec.academicSession || '',
        name: sec.name,
        sectionCode: sec.sectionCode,
        label: formatSectionDisplayLabel(parentClass.name, sec.name),
        humanLabel: formatSectionHumanLabel(parentClass.name, sec.name),
      });
    });

    sections.sort((a, b) => a.name.localeCompare(b.name));
    return { success: true, sections };
  } catch (err: any) {
    return {
      success: false,
      sections: [],
      error: err?.message || 'Unable to load sections for the selected class.',
    };
  }
}

// =========================================================================
// STUDENT ENROLLMENT REGISTRATION API
// =========================================================================

export async function registerStudentSectionEnrollment(payload: {
  classId: string;
  sectionId: string;
  fullName?: string;
  fatherName?: string;
  studentId?: string;
  gender?: 'male' | 'female';
}): Promise<{ success: boolean; enrollment?: StudentEnrollment; error?: string; code?: string }> {
  const headers = await getAuthHeaders(true);
  if (!headers) {
    return { success: false, error: 'Authenticated session required to complete enrollment.' };
  }

  try {
    const res = await fetch('/api/academic/enrollments/register', {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
    });
    const parsed = await parseJsonResponse(res);
    if (!parsed.ok) {
      return {
        success: false,
        error: parsed.data.error || 'Failed to register section enrollment.',
        code: parsed.data.code,
      };
    }
    return {
      success: true,
      enrollment: parsed.data.enrollment as StudentEnrollment,
    };
  } catch (err: any) {
    return {
      success: false,
      error: err?.message || 'Network error while completing enrollment.',
    };
  }
}

// =========================================================================
// MASTER ADMIN CRUD & LIFECYCLE APIS
// =========================================================================

export async function createAcademicClass(payload: {
  name: string;
  fullName?: string;
  classCode?: string;
  academicSession?: string;
  description?: string;
  registrationStatus?: RegistrationStatus;
}): Promise<{ success: boolean; academicClass?: AcademicClass; error?: string }> {
  const headers = await getAuthHeaders(true);
  if (!headers) return { success: false, error: 'Master Admin authentication required.' };
  try {
    const res = await fetch('/api/academic/admin/classes', {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
    });
    const parsed = await parseJsonResponse(res);
    if (!parsed.ok) {
      return { success: false, error: parsed.data.error || 'Failed to create academic class.' };
    }
    if (parsed.data.academicClass) {
      upsertLocalAcademicClass(parsed.data.academicClass as AcademicClass);
    }
    return { success: true, academicClass: parsed.data.academicClass };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Network error creating class.' };
  }
}

export async function updateAcademicClass(
  classId: string,
  payload: Partial<{
    name: string;
    fullName: string;
    classCode: string;
    academicSession: string;
    description: string;
    registrationStatus: RegistrationStatus;
  }>
): Promise<{ success: boolean; academicClass?: AcademicClass; error?: string }> {
  const headers = await getAuthHeaders(true);
  if (!headers) return { success: false, error: 'Master Admin authentication required.' };
  try {
    const res = await fetch(`/api/academic/admin/classes/${encodeURIComponent(classId)}`, {
      method: 'PUT',
      headers,
      body: JSON.stringify(payload),
    });
    const parsed = await parseJsonResponse(res);
    if (!parsed.ok) {
      return { success: false, error: parsed.data.error || 'Failed to update academic class.' };
    }
    if (parsed.data.academicClass) {
      upsertLocalAcademicClass(parsed.data.academicClass as AcademicClass);
    }
    return { success: true, academicClass: parsed.data.academicClass };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Network error updating class.' };
  }
}

export async function transitionAcademicClassStatus(
  classId: string,
  status: AcademicEntityStatus,
  confirmWithDependencies = false
): Promise<{
  success: boolean;
  academicClass?: AcademicClass;
  dependencies?: AcademicDependencySummary;
  requiresConfirmation?: boolean;
  error?: string;
}> {
  const headers = await getAuthHeaders(true);
  if (!headers) return { success: false, error: 'Master Admin authentication required.' };
  try {
    const res = await fetch(`/api/academic/admin/classes/${encodeURIComponent(classId)}/status`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ status, confirmWithDependencies }),
    });
    const parsed = await parseJsonResponse(res);
    if (parsed.status === 409 && parsed.data.code === 'DEPENDENCIES_REQUIRE_CONFIRMATION') {
      return {
        success: false,
        requiresConfirmation: true,
        dependencies: parsed.data.dependencies,
        error: parsed.data.error,
      };
    }
    if (!parsed.ok) {
      return { success: false, error: parsed.data.error || 'Failed to update class status.' };
    }
    if (parsed.data.academicClass) {
      upsertLocalAcademicClass(parsed.data.academicClass as AcademicClass);
    }
    return {
      success: true,
      academicClass: parsed.data.academicClass,
      dependencies: parsed.data.dependencies,
    };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Network error changing class status.' };
  }
}

export async function createAcademicSection(payload: {
  classId: string;
  className?: string;
  name: string;
  sectionCode?: string;
  registrationStatus?: RegistrationStatus;
}): Promise<{ success: boolean; section?: AcademicSection; error?: string }> {
  const headers = await getAuthHeaders(true);
  if (!headers) return { success: false, error: 'Master Admin authentication required.' };
  try {
    const res = await fetch('/api/academic/admin/sections', {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
    });
    const parsed = await parseJsonResponse(res);
    if (!parsed.ok) {
      return { success: false, error: parsed.data.error || 'Failed to create section.' };
    }
    if (parsed.data.section) {
      upsertLocalAcademicSection(parsed.data.section as AcademicSection);
    }
    return { success: true, section: parsed.data.section };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Network error creating section.' };
  }
}

export async function updateAcademicSection(
  sectionId: string,
  payload: Partial<{
    name: string;
    sectionCode: string;
    registrationStatus: RegistrationStatus;
  }>
): Promise<{ success: boolean; section?: AcademicSection; error?: string }> {
  const headers = await getAuthHeaders(true);
  if (!headers) return { success: false, error: 'Master Admin authentication required.' };
  try {
    const res = await fetch(`/api/academic/admin/sections/${encodeURIComponent(sectionId)}`, {
      method: 'PUT',
      headers,
      body: JSON.stringify(payload),
    });
    const parsed = await parseJsonResponse(res);
    if (!parsed.ok) {
      return { success: false, error: parsed.data.error || 'Failed to update section.' };
    }
    if (parsed.data.section) {
      upsertLocalAcademicSection(parsed.data.section as AcademicSection);
    }
    return { success: true, section: parsed.data.section };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Network error updating section.' };
  }
}

export async function transitionAcademicSectionStatus(
  sectionId: string,
  status: AcademicEntityStatus,
  confirmWithDependencies = false
): Promise<{
  success: boolean;
  section?: AcademicSection;
  dependencies?: AcademicDependencySummary;
  requiresConfirmation?: boolean;
  error?: string;
}> {
  const headers = await getAuthHeaders(true);
  if (!headers) return { success: false, error: 'Master Admin authentication required.' };
  try {
    const res = await fetch(
      `/api/academic/admin/sections/${encodeURIComponent(sectionId)}/status`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ status, confirmWithDependencies }),
      }
    );
    const parsed = await parseJsonResponse(res);
    if (parsed.status === 409 && parsed.data.code === 'DEPENDENCIES_REQUIRE_CONFIRMATION') {
      return {
        success: false,
        requiresConfirmation: true,
        dependencies: parsed.data.dependencies,
        error: parsed.data.error,
      };
    }
    if (!parsed.ok) {
      return { success: false, error: parsed.data.error || 'Failed to update section status.' };
    }
    if (parsed.data.section) {
      upsertLocalAcademicSection(parsed.data.section as AcademicSection);
    }
    return {
      success: true,
      section: parsed.data.section,
      dependencies: parsed.data.dependencies,
    };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Network error updating section status.' };
  }
}

export async function createCatalogSubject(payload: {
  name: string;
  code: string;
  creditHours: number;
  description?: string;
}): Promise<{ success: boolean; subject?: SubjectCatalogItem; error?: string }> {
  const headers = await getAuthHeaders(true);
  if (!headers) return { success: false, error: 'Master Admin authentication required.' };
  try {
    const res = await fetch('/api/academic/admin/subject-catalog', {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
    });
    const parsed = await parseJsonResponse(res);
    if (!parsed.ok) {
      return { success: false, error: parsed.data.error || 'Failed to add catalogue subject.' };
    }
    return { success: true, subject: parsed.data.subject };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Network error creating catalogue subject.' };
  }
}

export async function updateCatalogSubject(
  catalogId: string,
  payload: Partial<{
    name: string;
    code: string;
    creditHours: number;
    description: string;
    status: AcademicEntityStatus;
  }>
): Promise<{ success: boolean; subject?: SubjectCatalogItem; error?: string }> {
  const headers = await getAuthHeaders(true);
  if (!headers) return { success: false, error: 'Master Admin authentication required.' };
  try {
    const res = await fetch(`/api/academic/admin/subject-catalog/${encodeURIComponent(catalogId)}`, {
      method: 'PUT',
      headers,
      body: JSON.stringify(payload),
    });
    const parsed = await parseJsonResponse(res);
    if (!parsed.ok) {
      return { success: false, error: parsed.data.error || 'Failed to update catalogue subject.' };
    }
    return { success: true, subject: parsed.data.subject };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Network error updating catalogue subject.' };
  }
}

export async function createSectionOffering(payload: {
  classId: string;
  sectionId: string;
  className?: string;
  sectionName?: string;
  catalogSubjectId?: string;
  customName?: string;
  customCode?: string;
  creditHours?: number;
  description?: string;
}): Promise<{ success: boolean; offering?: SubjectConfig; error?: string }> {
  const headers = await getAuthHeaders(true);
  if (!headers) return { success: false, error: 'Master Admin authentication required.' };
  try {
    const res = await fetch('/api/academic/admin/offerings', {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
    });
    const parsed = await parseJsonResponse(res);
    if (!parsed.ok) {
      return { success: false, error: parsed.data.error || 'Failed to add subject to section.' };
    }
    if (parsed.data.offering) {
      updateSubjectInCache(parsed.data.offering as SubjectConfig);
    }
    return { success: true, offering: parsed.data.offering };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Network error adding subject to section.' };
  }
}

export async function transitionSectionOfferingStatus(
  offeringId: string,
  status: AcademicEntityStatus
): Promise<{ success: boolean; offering?: SubjectConfig; error?: string }> {
  const headers = await getAuthHeaders(true);
  if (!headers) return { success: false, error: 'Master Admin authentication required.' };
  try {
    const res = await fetch(
      `/api/academic/admin/offerings/${encodeURIComponent(offeringId)}/status`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ status }),
      }
    );
    const parsed = await parseJsonResponse(res);
    if (!parsed.ok) {
      return { success: false, error: parsed.data.error || 'Failed to update offering status.' };
    }
    if (parsed.data.offering) {
      updateSubjectInCache(parsed.data.offering as SubjectConfig);
    }
    return { success: true, offering: parsed.data.offering };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Network error updating offering status.' };
  }
}

export async function fetchSectionStudents(sectionId: string): Promise<{
  success: boolean;
  students: SectionStudentRow[];
  error?: string;
}> {
  const headers = await getAuthHeaders(true);
  if (!headers) return { success: false, students: [], error: 'Authentication required.' };
  try {
    const res = await fetch(
      `/api/academic/admin/sections/${encodeURIComponent(sectionId)}/students`,
      { headers }
    );
    const parsed = await parseJsonResponse(res);
    if (!parsed.ok) {
      return { success: false, students: [], error: parsed.data.error || 'Failed to load students.' };
    }
    return { success: true, students: (parsed.data.students || []) as SectionStudentRow[] };
  } catch (err: any) {
    return { success: false, students: [], error: err?.message || 'Network error loading students.' };
  }
}

export async function transferStudentSection(payload: {
  studentUid: string;
  targetClassId: string;
  targetSectionId: string;
  reason?: string;
}): Promise<{
  success: boolean;
  enrollment?: StudentEnrollment;
  crRevokedOnTransfer?: boolean;
  error?: string;
}> {
  const headers = await getAuthHeaders(true);
  if (!headers) return { success: false, error: 'Master Admin authentication required.' };
  try {
    const res = await fetch('/api/academic/admin/enrollments/transfer', {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
    });
    const parsed = await parseJsonResponse(res);
    if (!parsed.ok) {
      return { success: false, error: parsed.data.error || 'Failed to transfer student.' };
    }
    return {
      success: true,
      enrollment: parsed.data.enrollment,
      crRevokedOnTransfer: Boolean(parsed.data.crRevokedOnTransfer),
    };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Network error transferring student.' };
  }
}

export async function fetchSectionCRDetails(sectionId: string): Promise<{
  success: boolean;
  activeCR: SectionCRRecord | null;
  history: SectionCRRecord[];
  error?: string;
}> {
  const headers = await getAuthHeaders(true);
  if (!headers) return { success: false, activeCR: null, history: [], error: 'Authentication required.' };
  try {
    const res = await fetch(
      `/api/academic/admin/sections/${encodeURIComponent(sectionId)}/cr`,
      { headers }
    );
    const parsed = await parseJsonResponse(res);
    if (!parsed.ok) {
      return {
        success: false,
        activeCR: null,
        history: [],
        error: parsed.data.error || 'Failed to load section CR details.',
      };
    }
    return {
      success: true,
      activeCR: (parsed.data.activeCR || null) as SectionCRRecord | null,
      history: (parsed.data.history || []) as SectionCRRecord[],
    };
  } catch (err: any) {
    return {
      success: false,
      activeCR: null,
      history: [],
      error: err?.message || 'Network error loading section CR.',
    };
  }
}

export async function appointSectionCR(
  sectionId: string,
  studentUid: string
): Promise<{
  success: boolean;
  appointment?: SectionCRRecord;
  code?: string;
  error?: string;
}> {
  const headers = await getAuthHeaders(true);
  if (!headers) return { success: false, error: 'Master Admin authentication required.' };
  try {
    const res = await fetch(
      `/api/academic/admin/sections/${encodeURIComponent(sectionId)}/cr/appoint`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ studentUid }),
      }
    );
    const parsed = await parseJsonResponse(res);
    if (!parsed.ok) {
      return {
        success: false,
        code: parsed.data.code,
        error: parsed.data.error || 'Failed to appoint section CR.',
      };
    }
    return {
      success: true,
      appointment: parsed.data.appointment,
    };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Network error appointing section CR.' };
  }
}

export async function revokeSectionCR(
  sectionId: string,
  reason?: string
): Promise<{ success: boolean; revokedCount?: number; error?: string }> {
  const headers = await getAuthHeaders(true);
  if (!headers) return { success: false, error: 'Master Admin authentication required.' };
  try {
    const res = await fetch(
      `/api/academic/admin/sections/${encodeURIComponent(sectionId)}/cr/revoke`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ reason: reason || 'Revoked by Master Administrator' }),
      }
    );
    const parsed = await parseJsonResponse(res);
    if (!parsed.ok) {
      return { success: false, error: parsed.data.error || 'Failed to revoke section CR.' };
    }
    return { success: true, revokedCount: parsed.data.revokedCount || 0 };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Network error revoking section CR.' };
  }
}

export async function fetchSectionGRDetails(sectionId: string): Promise<{
  success: boolean;
  activeGR: SectionCRRecord | null;
  history: SectionCRRecord[];
  error?: string;
}> {
  const headers = await getAuthHeaders(true);
  if (!headers) return { success: false, activeGR: null, history: [], error: 'Authentication required.' };
  try {
    const res = await fetch(
      `/api/academic/admin/sections/${encodeURIComponent(sectionId)}/gr`,
      { headers }
    );
    const parsed = await parseJsonResponse(res);
    if (!parsed.ok) {
      return {
        success: false,
        activeGR: null,
        history: [],
        error: parsed.data.error || 'Failed to load section GR details.',
      };
    }
    return {
      success: true,
      activeGR: (parsed.data.activeGR || null) as SectionCRRecord | null,
      history: (parsed.data.history || []) as SectionCRRecord[],
    };
  } catch (err: any) {
    return {
      success: false,
      activeGR: null,
      history: [],
      error: err?.message || 'Network error loading section GR.',
    };
  }
}

export async function appointSectionGR(
  sectionId: string,
  studentUid: string
): Promise<{
  success: boolean;
  appointment?: SectionCRRecord;
  code?: string;
  error?: string;
}> {
  const headers = await getAuthHeaders(true);
  if (!headers) return { success: false, error: 'Master Admin authentication required.' };
  try {
    const res = await fetch(
      `/api/academic/admin/sections/${encodeURIComponent(sectionId)}/gr/appoint`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ studentUid }),
      }
    );
    const parsed = await parseJsonResponse(res);
    if (!parsed.ok) {
      return {
        success: false,
        code: parsed.data.code,
        error: parsed.data.error || 'Failed to appoint section GR.',
      };
    }
    return {
      success: true,
      appointment: parsed.data.appointment,
    };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Network error appointing section GR.' };
  }
}

export async function revokeSectionGR(
  sectionId: string,
  reason?: string
): Promise<{ success: boolean; revokedCount?: number; error?: string }> {
  const headers = await getAuthHeaders(true);
  if (!headers) return { success: false, error: 'Master Admin authentication required.' };
  try {
    const res = await fetch(
      `/api/academic/admin/sections/${encodeURIComponent(sectionId)}/gr/revoke`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ reason: reason || 'Revoked by Master Administrator' }),
      }
    );
    const parsed = await parseJsonResponse(res);
    if (!parsed.ok) {
      return { success: false, error: parsed.data.error || 'Failed to revoke section GR.' };
    }
    return { success: true, revokedCount: parsed.data.revokedCount || 0 };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Network error revoking section GR.' };
  }
}

export async function resolveSectionIdForRepresentative(params: {
  uid?: string | null;
  email?: string | null;
  assignedClass?: string | null;
  repRole?: 'cr' | 'gr';
}): Promise<string | null> {
  const uid = String(params.uid || '').trim();
  const email = normalizeAcademicKey(params.email);
  const classKey = normalizeAcademicKey(params.assignedClass).replace(/\s+/g, '');
  const role = params.repRole || 'gr';

  if (!db) return null;

  try {
    const assignmentCollection = role === 'gr' ? 'grAssignments' : 'crAssignments';
    if (uid) {
      const snap = await getDocs(
        query(
          collection(db, assignmentCollection),
          where('uid', '==', uid),
          where('status', '==', 'active'),
          limit(5)
        )
      );
      if (!snap.empty) {
        const sid = String((snap.docs[0].data() as any)?.sectionId || '').trim();
        if (sid) return sid;
      }
    }

    const secSnap = await getDocs(query(collection(db, 'academicSections'), limit(200)));
    for (const d of secSnap.docs) {
      const data = d.data() as AcademicSection;
      if (data.status === 'Archived') continue;
      if (role === 'gr') {
        if (uid && data.assignedGRUid === uid) return d.id;
        if (email && normalizeAcademicKey(data.assignedGREmail) === email) return d.id;
      } else {
        if (uid && data.assignedCRUid === uid) return d.id;
        if (email && normalizeAcademicKey(data.assignedCREmail) === email) return d.id;
      }
      if (classKey) {
        const secLabelKey = normalizeAcademicKey(data.label).replace(/\s+/g, '');
        const formattedKey = normalizeAcademicKey(`${data.className} ${data.name}`).replace(/\s+/g, '');
        if (secLabelKey === classKey || formattedKey === classKey) {
          return d.id;
        }
      }
    }
  } catch (err) {
    console.warn('[AcademicStructureService] resolveSectionIdForRepresentative fallback failed:', err);
  }
  return null;
}

export async function backfillLegacyStudentsGender(): Promise<{
  success: boolean;
  updatedUsersCount?: number;
  updatedEnrollmentsCount?: number;
  skippedAlreadySetCount?: number;
  error?: string;
}> {
  const headers = await getAuthHeaders(true);
  if (!headers) return { success: false, error: 'Master Admin authentication required.' };
  try {
    const res = await fetch('/api/academic/admin/students/backfill-gender', {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    const parsed = await parseJsonResponse(res);
    if (!parsed.ok) {
      return {
        success: false,
        error: parsed.data.error || 'Failed to backfill legacy student genders.',
      };
    }
    return {
      success: true,
      updatedUsersCount: parsed.data.updatedUsersCount ?? 0,
      updatedEnrollmentsCount: parsed.data.updatedEnrollmentsCount ?? 0,
      skippedAlreadySetCount: parsed.data.skippedAlreadySetCount ?? 0,
    };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Network error during gender backfill.' };
  }
}

export async function updateStudentGenderByAdmin(
  uid: string,
  gender: 'male' | 'female'
): Promise<{
  success: boolean;
  code?: string;
  error?: string;
}> {
  const headers = await getAuthHeaders(true);
  if (!headers) return { success: false, error: 'Master Admin authentication required.' };
  try {
    const res = await fetch(`/api/academic/admin/users/${encodeURIComponent(uid)}/gender`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ gender }),
    });
    const parsed = await parseJsonResponse(res);
    if (!parsed.ok) {
      return {
        success: false,
        code: parsed.data.code,
        error: parsed.data.error || 'Failed to update student gender.',
      };
    }
    return { success: true };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Network error updating student gender.' };
  }
}
