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
  AcademicClass,
  AcademicEntityStatus,
  AcademicSection,
  RegistrationStatus,
  StudentEnrollment,
  SubjectCatalogItem,
  SubjectConfig,
} from '../data/adminData';
import {
  AcademicDependencySummary,
  formatSectionDisplayLabel,
  formatSectionHumanLabel,
  isClassEligibleForRegistration,
  isSectionEligibleForRegistration,
  normalizeAcademicCode,
  normalizeAcademicText,
  normalizeEntityStatus,
  normalizeRegistrationStatus,
} from './academicStructurePolicy';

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
// REAL-TIME FIRESTORE SUBSCRIPTIONS
// =========================================================================

export function subscribeToAcademicClasses(
  onUpdate: (classes: AcademicClass[]) => void
): () => void {
  if (!db) {
    onUpdate([]);
    return () => {};
  }
  try {
    return onSnapshot(
      collection(db, 'academicClasses'),
      (snap) => {
        const list: AcademicClass[] = [];
        snap.forEach((d) => {
          if (d.exists()) list.push(mapAcademicClass(d.id, d.data()));
        });
        list.sort((a, b) => a.name.localeCompare(b.name));
        onUpdate(list);
      },
      () => onUpdate([])
    );
  } catch {
    onUpdate([]);
    return () => {};
  }
}

export function subscribeToAcademicSections(
  onUpdate: (sections: AcademicSection[]) => void,
  classId?: string
): () => void {
  if (!db) {
    onUpdate([]);
    return () => {};
  }
  try {
    const q = classId
      ? query(collection(db, 'sections'), where('classId', '==', classId))
      : collection(db, 'sections');
    return onSnapshot(
      q,
      (snap) => {
        const list: AcademicSection[] = [];
        snap.forEach((d) => {
          if (d.exists()) list.push(mapAcademicSection(d.id, d.data()));
        });
        list.sort((a, b) => a.label.localeCompare(b.label));
        onUpdate(list);
      },
      () => onUpdate([])
    );
  } catch {
    onUpdate([]);
    return () => {};
  }
}

export function subscribeToSubjectCatalog(
  onUpdate: (items: SubjectCatalogItem[]) => void
): () => void {
  if (!db) {
    onUpdate([]);
    return () => {};
  }
  try {
    return onSnapshot(
      collection(db, 'subjectCatalog'),
      (snap) => {
        const list: SubjectCatalogItem[] = [];
        snap.forEach((d) => {
          if (d.exists()) list.push(mapCatalogSubject(d.id, d.data()));
        });
        list.sort((a, b) => a.name.localeCompare(b.name));
        onUpdate(list);
      },
      () => onUpdate([])
    );
  } catch {
    onUpdate([]);
    return () => {};
  }
}

export function subscribeToStudentEnrollments(
  onUpdate: (enrollments: StudentEnrollment[]) => void,
  sectionId?: string
): () => void {
  if (!db) {
    onUpdate([]);
    return () => {};
  }
  try {
    const q = sectionId
      ? query(collection(db, 'studentEnrollments'), where('sectionId', '==', sectionId))
      : collection(db, 'studentEnrollments');
    return onSnapshot(
      q,
      (snap) => {
        const list: StudentEnrollment[] = [];
        snap.forEach((d) => {
          if (d.exists()) list.push(mapEnrollment(d.id, d.data()));
        });
        onUpdate(list);
      },
      () => onUpdate([])
    );
  } catch {
    onUpdate([]);
    return () => {};
  }
}

export function subscribeToStudentActiveEnrollment(
  studentUid: string | undefined,
  onUpdate: (enrollment: StudentEnrollment | null) => void
): () => void {
  if (!db || !studentUid) {
    onUpdate(null);
    return () => {};
  }
  try {
    const q = query(
      collection(db, 'studentEnrollments'),
      where('studentUid', '==', studentUid),
      where('status', '==', 'active')
    );
    return onSnapshot(
      q,
      (snap) => {
        if (snap.empty) {
          onUpdate(null);
          return;
        }
        const first = snap.docs[0];
        onUpdate(mapEnrollment(first.id, first.data()));
      },
      () => onUpdate(null)
    );
  } catch {
    onUpdate(null);
    return () => {};
  }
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
          collection(db, 'sections'),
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
          collection(db, 'sections'),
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
