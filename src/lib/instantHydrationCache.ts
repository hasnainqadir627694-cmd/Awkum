import type {
  AdminUser,
  AuditLogItem,
  StudentEnrollment,
  SubjectConfig,
  SubjectTeacherAssignment,
  UserRole,
} from '../data/adminData';
import type {
  AssignmentItem,
  DailyAttendanceRecord,
  DocumentItem,
  ScheduleItem,
  StudentProfile,
  SubjectInfo,
} from '../data/portalData';
import type { ClassStudentItem } from '../data/classRosterData';
import type { AttendanceSession } from './attendanceService';
import type { TeacherAlertRecord } from './teacherAlertService';
import type { StudentSubjectAttendanceSummary } from './attendanceService';
import type { RecurringSchedule, ScheduleOverrideItem } from './scheduleEngine';
import type { TeacherSubmissionItem } from './teacherService';

export const INSTANT_HYDRATION_SCHEMA_VERSION = 1;
export const INSTANT_SESSION_STORAGE_KEY = 'awkum_instant_session_v1';
export const INSTANT_PORTAL_STORAGE_PREFIX = 'awkum_instant_portal_v1::';
export const INSTANT_NAV_STORAGE_PREFIX = 'awkum_nav_state_v1::';
export const INSTANT_TEACHER_STORAGE_PREFIX = 'awkum_instant_teacher_v1::';
export const INSTANT_ADMIN_STORAGE_PREFIX = 'awkum_instant_admin_v1::';
export const INSTANT_CR_STORAGE_PREFIX = 'awkum_instant_cr_v1::';
export const LEGACY_ACTIVE_SESSION_KEY = 'awkum_active_session';

/** Maximum age for an instant-hydration snapshot (30 days). */
export const INSTANT_SNAPSHOT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
/** Maximum age for Teacher/Admin operational list caches (7 days). */
export const STAFF_LIST_CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export type InstantPortalMode = 'student' | 'cr';

export interface InstantSessionSnapshot {
  schemaVersion: number;
  user: AdminUser;
  userRole: UserRole;
  portalMode: InstantPortalMode;
  savedAt: number;
}

export interface InstantStudentPortalSnapshot {
  schemaVersion: number;
  uid: string;
  student: StudentProfile;
  activeEnrollment: StudentEnrollment | null;
  curriculumSubjects: SubjectInfo[];
  publishedSchedule: RecurringSchedule | null;
  publishedScheduleItems: ScheduleItem[];
  scheduleOverrides: ScheduleOverrideItem[];
  assignments: AssignmentItem[];
  documents: DocumentItem[];
  attendanceRecords: DailyAttendanceRecord[];
  subjectAttendanceSummary: StudentSubjectAttendanceSummary | null;
  studentSubmissions: TeacherSubmissionItem[];
  assignmentsRefreshedAt?: number | null;
  documentsRefreshedAt?: number | null;
  assignmentsSyncVersionMs?: number | null;
  documentsSyncVersionMs?: number | null;
  scheduleRefreshedAt?: number | null;
  savedAt: number;
}

export interface PortalNavCacheState {
  schemaVersion: number;
  uid: string;
  studentTab?: string;
  selectedSubjectId?: string | null;
  crTab?: string;
  teacherTab?: string;
  adminView?: string;
  developerTeamTab?: 'lead_developer' | 'my_team';
  savedAt: number;
}

export interface InstantTeacherPortalSnapshot {
  schemaVersion: number;
  uid: string;
  assignmentId: string;
  activeAssignments?: SubjectTeacherAssignment[];
  activeSubjects?: SubjectConfig[];
  assignments: AssignmentItem[];
  documents: DocumentItem[];
  roster: ClassStudentItem[];
  sectionAttendanceSessions: AttendanceSession[];
  incomingAlerts: TeacherAlertRecord[];
  savedAt: number;
}

export interface InstantCrPortalSnapshot {
  schemaVersion: number;
  uid: string;
  roster: ClassStudentItem[];
  todaySession: AttendanceSession | null;
  allSessions: AttendanceSession[];
  savedAt: number;
}

export interface InstantAdminPortalSnapshot {
  schemaVersion: number;
  uid: string;
  users: AdminUser[];
  auditLogs: AuditLogItem[];
  savedAt: number;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  readonly length?: number;
  key?(index: number): string | null;
}

const VALID_USER_ROLES = new Set<UserRole>(['student', 'cr', 'gr', 'teacher', 'master_admin']);

function getDefaultStorage(): StorageLike | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function buildInstantPortalStorageKey(uid: string): string {
  return `${INSTANT_PORTAL_STORAGE_PREFIX}${String(uid || '').trim()}`;
}

export function buildPortalNavStorageKey(uid: string): string {
  return `${INSTANT_NAV_STORAGE_PREFIX}${String(uid || '').trim()}`;
}

export function buildInstantTeacherStorageKey(uid: string): string {
  return `${INSTANT_TEACHER_STORAGE_PREFIX}${String(uid || '').trim()}`;
}

export function buildInstantAdminStorageKey(uid: string): string {
  return `${INSTANT_ADMIN_STORAGE_PREFIX}${String(uid || '').trim()}`;
}

export function buildInstantCrStorageKey(uid: string): string {
  return `${INSTANT_CR_STORAGE_PREFIX}${String(uid || '').trim()}`;
}

function isValidRole(value: unknown): value is UserRole {
  return typeof value === 'string' && VALID_USER_ROLES.has(value as UserRole);
}

/**
 * Sanitizes an AdminUser object so only clean, serializable display/routing fields
 * are saved in the synchronous hydration snapshot.
 */
export function sanitizeSessionUser(user: AdminUser): AdminUser {
  return {
    id: String(user.id || user.uid || ''),
    uid: String(user.uid || user.id || ''),
    name: String(user.name || 'AWKUM Member'),
    email: String(user.email || '').trim().toLowerCase(),
    studentId: user.studentId ? String(user.studentId) : undefined,
    fatherName: user.fatherName ? String(user.fatherName) : undefined,
    phone: user.phone ? String(user.phone) : undefined,
    gender: user.gender,
    role: isValidRole(user.role) ? user.role : 'student',
    roles: Array.isArray(user.roles) ? user.roles.filter(isValidRole) : undefined,
    isCR: Boolean(user.isCR),
    isGR: Boolean(user.isGR),
    crStatus: user.crStatus,
    grStatus: user.grStatus,
    crAcknowledged: user.crAcknowledged,
    grAcknowledged: user.grAcknowledged,
    teacherStatus: user.teacherStatus,
    teacherRevokedAt: user.teacherRevokedAt,
    teacherRevokedBy: user.teacherRevokedBy,
    teacherRevocationReason: user.teacherRevocationReason,
    teacherRevocationSubject: user.teacherRevocationSubject,
    status: user.status || 'active',
    emailVerified: user.emailVerified,
    registeredDate: String(user.registeredDate || ''),
    department: user.department ? String(user.department) : undefined,
    semester: user.semester ? String(user.semester) : undefined,
    assignedClass: user.assignedClass ? String(user.assignedClass) : undefined,
    classId: user.classId ? String(user.classId) : undefined,
    className: user.className ? String(user.className) : undefined,
    sectionId: user.sectionId ? String(user.sectionId) : undefined,
    sectionName: user.sectionName ? String(user.sectionName) : undefined,
    academicSession: user.academicSession ? String(user.academicSession) : undefined,
    assignedSubjects: Array.isArray(user.assignedSubjects)
      ? user.assignedSubjects.map((s) => String(s))
      : undefined,
    avatarUrl:
      user.avatarUrl && !user.avatarUrl.includes('images.unsplash.com')
        ? String(user.avatarUrl)
        : undefined,
    profileImage: user.profileImage ?? null,
  };
}

/**
 * Synchronously reads the last verified session snapshot for zero-loading-screen frame-0 hydration.
 * Never returns revoked/suspended accounts or malformed/expired payloads.
 */
export function readInstantSessionSnapshot(
  storage: StorageLike | null = getDefaultStorage(),
  nowMs: number = Date.now()
): InstantSessionSnapshot | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(INSTANT_SESSION_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      parsed.schemaVersion !== INSTANT_HYDRATION_SCHEMA_VERSION ||
      !parsed.user ||
      typeof parsed.user !== 'object'
    ) {
      storage.removeItem(INSTANT_SESSION_STORAGE_KEY);
      return null;
    }

    const uid = String(parsed.user.uid || parsed.user.id || '').trim();
    const email = String(parsed.user.email || '').trim().toLowerCase();
    const userRole = parsed.userRole;
    const savedAt = Number(parsed.savedAt || 0);

    if (!uid || !email || !isValidRole(userRole) || !Number.isFinite(savedAt) || savedAt <= 0) {
      storage.removeItem(INSTANT_SESSION_STORAGE_KEY);
      return null;
    }

    if (nowMs - savedAt > INSTANT_SNAPSHOT_MAX_AGE_MS) {
      storage.removeItem(INSTANT_SESSION_STORAGE_KEY);
      return null;
    }

    // Never auto-hydrate a revoked or suspended account into an active portal
    if (parsed.user.teacherStatus === 'revoked' || parsed.user.status === 'suspended') {
      storage.removeItem(INSTANT_SESSION_STORAGE_KEY);
      return null;
    }

    const portalMode: InstantPortalMode = parsed.portalMode === 'cr' ? 'cr' : 'student';
    return {
      schemaVersion: INSTANT_HYDRATION_SCHEMA_VERSION,
      user: sanitizeSessionUser(parsed.user as AdminUser),
      userRole,
      portalMode,
      savedAt,
    };
  } catch {
    try {
      storage.removeItem(INSTANT_SESSION_STORAGE_KEY);
    } catch {}
    return null;
  }
}

export function saveInstantSessionSnapshot(
  params: {
    user: AdminUser;
    userRole: UserRole;
    portalMode?: InstantPortalMode;
  },
  storage: StorageLike | null = getDefaultStorage(),
  nowMs: number = Date.now()
): InstantSessionSnapshot | null {
  if (!storage || !params.user?.email || !isValidRole(params.userRole)) return null;
  const uid = String(params.user.uid || params.user.id || '').trim();
  if (!uid) return null;

  // Never persist revoked or suspended accounts as active hydration snapshots
  if (params.user.teacherStatus === 'revoked' || params.user.status === 'suspended') {
    clearAllInstantHydrationCaches(storage);
    return null;
  }

  const snapshot: InstantSessionSnapshot = {
    schemaVersion: INSTANT_HYDRATION_SCHEMA_VERSION,
    user: sanitizeSessionUser(params.user),
    userRole: params.userRole,
    portalMode: params.portalMode === 'cr' ? 'cr' : 'student',
    savedAt: nowMs,
  };

  try {
    storage.setItem(INSTANT_SESSION_STORAGE_KEY, JSON.stringify(snapshot));
    return snapshot;
  } catch {
    return null;
  }
}

/**
 * Reads the UID-scoped Student portal operational data snapshot synchronously on frame 0
 * so Home, Schedule, Classes, Assignments, and Progress populate immediately with zero flash.
 */
export function readInstantStudentPortalSnapshot(
  uid: string | null | undefined,
  storage: StorageLike | null = getDefaultStorage(),
  nowMs: number = Date.now()
): InstantStudentPortalSnapshot | null {
  const cleanUid = String(uid || '').trim();
  if (!storage || !cleanUid) return null;

  const key = buildInstantPortalStorageKey(cleanUid);
  try {
    const raw = storage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      parsed.schemaVersion !== INSTANT_HYDRATION_SCHEMA_VERSION ||
      String(parsed.uid || '').trim() !== cleanUid
    ) {
      storage.removeItem(key);
      return null;
    }

    const savedAt = Number(parsed.savedAt || 0);
    if (!Number.isFinite(savedAt) || savedAt <= 0 || nowMs - savedAt > INSTANT_SNAPSHOT_MAX_AGE_MS) {
      storage.removeItem(key);
      return null;
    }

    if (!parsed.student || typeof parsed.student !== 'object') {
      storage.removeItem(key);
      return null;
    }

    return {
      schemaVersion: INSTANT_HYDRATION_SCHEMA_VERSION,
      uid: cleanUid,
      student: parsed.student as StudentProfile,
      activeEnrollment:
        parsed.activeEnrollment && typeof parsed.activeEnrollment === 'object'
          ? (parsed.activeEnrollment as StudentEnrollment)
          : null,
      curriculumSubjects: Array.isArray(parsed.curriculumSubjects)
        ? (parsed.curriculumSubjects as SubjectInfo[])
        : [],
      publishedSchedule:
        parsed.publishedSchedule && typeof parsed.publishedSchedule === 'object'
          ? (parsed.publishedSchedule as RecurringSchedule)
          : null,
      publishedScheduleItems: Array.isArray(parsed.publishedScheduleItems)
        ? (parsed.publishedScheduleItems as ScheduleItem[])
        : [],
      scheduleOverrides: Array.isArray(parsed.scheduleOverrides)
        ? (parsed.scheduleOverrides as ScheduleOverrideItem[])
        : [],
      assignments: Array.isArray(parsed.assignments)
        ? (parsed.assignments as AssignmentItem[])
        : [],
      documents: Array.isArray(parsed.documents) ? (parsed.documents as DocumentItem[]) : [],
      attendanceRecords: Array.isArray(parsed.attendanceRecords)
        ? (parsed.attendanceRecords as DailyAttendanceRecord[])
        : [],
      subjectAttendanceSummary:
        parsed.subjectAttendanceSummary && typeof parsed.subjectAttendanceSummary === 'object'
          ? (parsed.subjectAttendanceSummary as StudentSubjectAttendanceSummary)
          : null,
      studentSubmissions: Array.isArray(parsed.studentSubmissions)
        ? (parsed.studentSubmissions as TeacherSubmissionItem[])
        : [],
      assignmentsRefreshedAt:
        typeof parsed.assignmentsRefreshedAt === 'number' && Number.isFinite(parsed.assignmentsRefreshedAt)
          ? parsed.assignmentsRefreshedAt
          : null,
      documentsRefreshedAt:
        typeof parsed.documentsRefreshedAt === 'number' && Number.isFinite(parsed.documentsRefreshedAt)
          ? parsed.documentsRefreshedAt
          : null,
      assignmentsSyncVersionMs:
        typeof parsed.assignmentsSyncVersionMs === 'number' && Number.isFinite(parsed.assignmentsSyncVersionMs)
          ? parsed.assignmentsSyncVersionMs
          : null,
      documentsSyncVersionMs:
        typeof parsed.documentsSyncVersionMs === 'number' && Number.isFinite(parsed.documentsSyncVersionMs)
          ? parsed.documentsSyncVersionMs
          : null,
      scheduleRefreshedAt:
        typeof parsed.scheduleRefreshedAt === 'number' && Number.isFinite(parsed.scheduleRefreshedAt)
          ? parsed.scheduleRefreshedAt
          : null,
      savedAt,
    };
  } catch {
    try {
      storage.removeItem(key);
    } catch {}
    return null;
  }
}

/**
 * Persists a bounded, sanitized per-UID Student portal snapshot into localStorage.
 * Caps array sizes so storage quota is never exceeded even for long-running accounts.
 */
export function saveInstantStudentPortalSnapshot(
  params: Omit<InstantStudentPortalSnapshot, 'schemaVersion' | 'savedAt'>,
  storage: StorageLike | null = getDefaultStorage(),
  nowMs: number = Date.now()
): InstantStudentPortalSnapshot | null {
  const cleanUid = String(params.uid || '').trim();
  if (!storage || !cleanUid) return null;

  const snapshot: InstantStudentPortalSnapshot = {
    schemaVersion: INSTANT_HYDRATION_SCHEMA_VERSION,
    uid: cleanUid,
    student: params.student,
    activeEnrollment: params.activeEnrollment || null,
    curriculumSubjects: (params.curriculumSubjects || []).slice(0, 40),
    publishedSchedule: params.publishedSchedule || null,
    publishedScheduleItems: (params.publishedScheduleItems || []).slice(0, 120),
    scheduleOverrides: (params.scheduleOverrides || []).slice(0, 80),
    assignments: (params.assignments || []).slice(0, 80),
    documents: (params.documents || []).slice(0, 100),
    attendanceRecords: (params.attendanceRecords || []).slice(0, 180),
    subjectAttendanceSummary: params.subjectAttendanceSummary || null,
    studentSubmissions: (params.studentSubmissions || []).slice(0, 80),
    assignmentsRefreshedAt: params.assignmentsRefreshedAt ?? null,
    documentsRefreshedAt: params.documentsRefreshedAt ?? null,
    assignmentsSyncVersionMs: params.assignmentsSyncVersionMs ?? null,
    documentsSyncVersionMs: params.documentsSyncVersionMs ?? null,
    scheduleRefreshedAt: params.scheduleRefreshedAt ?? null,
    savedAt: nowMs,
  };

  const key = buildInstantPortalStorageKey(cleanUid);
  try {
    storage.setItem(key, JSON.stringify(snapshot));
    return snapshot;
  } catch {
    // If quota is tight, retry with a lighter copy omitting documents & older records
    try {
      const compact: InstantStudentPortalSnapshot = {
        ...snapshot,
        documents: [],
        attendanceRecords: snapshot.attendanceRecords.slice(0, 60),
      };
      storage.setItem(key, JSON.stringify(compact));
      return compact;
    } catch {
      return null;
    }
  }
}

/**
 * Reads & persists UID-scoped portal navigation preferences (active tab/view & selected subject)
 * so Student, CR, Teacher, and Admin portals restore smoothly on reload or workspace switches.
 */
export function readPortalNavState(
  uid: string | null | undefined,
  storage: StorageLike | null = getDefaultStorage(),
  nowMs: number = Date.now()
): PortalNavCacheState | null {
  const cleanUid = String(uid || '').trim();
  if (!storage || !cleanUid) return null;
  const key = buildPortalNavStorageKey(cleanUid);
  try {
    const raw = storage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      parsed.schemaVersion !== INSTANT_HYDRATION_SCHEMA_VERSION ||
      String(parsed.uid || '').trim() !== cleanUid
    ) {
      storage.removeItem(key);
      return null;
    }
    const savedAt = Number(parsed.savedAt || 0);
    if (!Number.isFinite(savedAt) || savedAt <= 0 || nowMs - savedAt > INSTANT_SNAPSHOT_MAX_AGE_MS) {
      storage.removeItem(key);
      return null;
    }
    return {
      schemaVersion: INSTANT_HYDRATION_SCHEMA_VERSION,
      uid: cleanUid,
      studentTab: typeof parsed.studentTab === 'string' ? parsed.studentTab : undefined,
      selectedSubjectId:
        typeof parsed.selectedSubjectId === 'string' || parsed.selectedSubjectId === null
          ? parsed.selectedSubjectId
          : undefined,
      crTab: typeof parsed.crTab === 'string' ? parsed.crTab : undefined,
      teacherTab: typeof parsed.teacherTab === 'string' ? parsed.teacherTab : undefined,
      adminView: typeof parsed.adminView === 'string' ? parsed.adminView : undefined,
      developerTeamTab:
        parsed.developerTeamTab === 'my_team' || parsed.developerTeamTab === 'lead_developer'
          ? parsed.developerTeamTab
          : undefined,
      savedAt,
    };
  } catch {
    try {
      storage.removeItem(key);
    } catch {}
    return null;
  }
}

export function savePortalNavState(
  uid: string | null | undefined,
  patch: Partial<Omit<PortalNavCacheState, 'schemaVersion' | 'uid' | 'savedAt'>>,
  storage: StorageLike | null = getDefaultStorage(),
  nowMs: number = Date.now()
): PortalNavCacheState | null {
  const cleanUid = String(uid || '').trim();
  if (!storage || !cleanUid) return null;
  const existing = readPortalNavState(cleanUid, storage, nowMs);
  const next: PortalNavCacheState = {
    schemaVersion: INSTANT_HYDRATION_SCHEMA_VERSION,
    uid: cleanUid,
    studentTab: patch.studentTab !== undefined ? patch.studentTab : existing?.studentTab,
    selectedSubjectId:
      patch.selectedSubjectId !== undefined ? patch.selectedSubjectId : existing?.selectedSubjectId,
    crTab: patch.crTab !== undefined ? patch.crTab : existing?.crTab,
    teacherTab: patch.teacherTab !== undefined ? patch.teacherTab : existing?.teacherTab,
    adminView: patch.adminView !== undefined ? patch.adminView : existing?.adminView,
    developerTeamTab:
      patch.developerTeamTab !== undefined ? patch.developerTeamTab : existing?.developerTeamTab,
    savedAt: nowMs,
  };
  try {
    storage.setItem(buildPortalNavStorageKey(cleanUid), JSON.stringify(next));
    return next;
  } catch {
    return null;
  }
}

/**
 * UID & assignment-scoped Teacher operational cache for instant navigation across
 * Dashboard, Students, Documents, and Assignments while live listeners sync in background.
 */
export function readInstantTeacherPortalSnapshot(
  uid: string | null | undefined,
  expectedAssignmentId?: string | null,
  storage: StorageLike | null = getDefaultStorage(),
  nowMs: number = Date.now()
): InstantTeacherPortalSnapshot | null {
  const cleanUid = String(uid || '').trim();
  if (!storage || !cleanUid) return null;
  const key = buildInstantTeacherStorageKey(cleanUid);
  try {
    const raw = storage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      parsed.schemaVersion !== INSTANT_HYDRATION_SCHEMA_VERSION ||
      String(parsed.uid || '').trim() !== cleanUid
    ) {
      storage.removeItem(key);
      return null;
    }
    const savedAt = Number(parsed.savedAt || 0);
    if (!Number.isFinite(savedAt) || savedAt <= 0 || nowMs - savedAt > STAFF_LIST_CACHE_MAX_AGE_MS) {
      storage.removeItem(key);
      return null;
    }
    const cachedAssignmentId = String(parsed.assignmentId || '').trim();
    if (expectedAssignmentId && cachedAssignmentId && cachedAssignmentId !== String(expectedAssignmentId).trim()) {
      return null;
    }
    return {
      schemaVersion: INSTANT_HYDRATION_SCHEMA_VERSION,
      uid: cleanUid,
      assignmentId: cachedAssignmentId,
      activeAssignments: Array.isArray(parsed.activeAssignments)
        ? (parsed.activeAssignments as SubjectTeacherAssignment[])
        : undefined,
      activeSubjects: Array.isArray(parsed.activeSubjects)
        ? (parsed.activeSubjects as SubjectConfig[])
        : undefined,
      assignments: Array.isArray(parsed.assignments) ? (parsed.assignments as AssignmentItem[]) : [],
      documents: Array.isArray(parsed.documents) ? (parsed.documents as DocumentItem[]) : [],
      roster: Array.isArray(parsed.roster) ? (parsed.roster as ClassStudentItem[]) : [],
      sectionAttendanceSessions: Array.isArray(parsed.sectionAttendanceSessions)
        ? (parsed.sectionAttendanceSessions as AttendanceSession[])
        : [],
      incomingAlerts: Array.isArray(parsed.incomingAlerts)
        ? (parsed.incomingAlerts as TeacherAlertRecord[])
        : [],
      savedAt,
    };
  } catch {
    try {
      storage.removeItem(key);
    } catch {}
    return null;
  }
}

export function saveInstantTeacherPortalSnapshot(
  params: Omit<InstantTeacherPortalSnapshot, 'schemaVersion' | 'savedAt'>,
  storage: StorageLike | null = getDefaultStorage(),
  nowMs: number = Date.now()
): InstantTeacherPortalSnapshot | null {
  const cleanUid = String(params.uid || '').trim();
  const cleanAssignmentId = String(params.assignmentId || '').trim();
  if (!storage || !cleanUid || !cleanAssignmentId) return null;

  const existing = readInstantTeacherPortalSnapshot(cleanUid, cleanAssignmentId, storage, nowMs);
  const resolvedActiveAssignments =
    params.activeAssignments !== undefined
      ? params.activeAssignments
      : existing?.activeAssignments;
  const resolvedActiveSubjects =
    params.activeSubjects !== undefined ? params.activeSubjects : existing?.activeSubjects;

  const snapshot: InstantTeacherPortalSnapshot = {
    schemaVersion: INSTANT_HYDRATION_SCHEMA_VERSION,
    uid: cleanUid,
    assignmentId: cleanAssignmentId,
    ...(resolvedActiveAssignments
      ? { activeAssignments: resolvedActiveAssignments.slice(0, 40) }
      : {}),
    ...(resolvedActiveSubjects
      ? { activeSubjects: resolvedActiveSubjects.slice(0, 40) }
      : {}),
    assignments: (params.assignments || []).slice(0, 80),
    documents: (params.documents || []).slice(0, 100),
    roster: (params.roster || []).slice(0, 140),
    sectionAttendanceSessions: (params.sectionAttendanceSessions || []).slice(0, 40),
    incomingAlerts: (params.incomingAlerts || []).slice(0, 40),
    savedAt: nowMs,
  };
  const key = buildInstantTeacherStorageKey(cleanUid);
  try {
    storage.setItem(key, JSON.stringify(snapshot));
    return snapshot;
  } catch {
    try {
      const compact: InstantTeacherPortalSnapshot = {
        ...snapshot,
        documents: snapshot.documents.slice(0, 30),
        sectionAttendanceSessions: [],
      };
      storage.setItem(key, JSON.stringify(compact));
      return compact;
    } catch {
      return null;
    }
  }
}

/**
 * Updates cached Teacher active assignments/subjects without clobbering operational lists
 * for the active assignmentId.
 */
export function saveInstantTeacherAssignmentsSnapshot(
  params: {
    uid: string;
    assignmentId: string;
    activeAssignments: SubjectTeacherAssignment[];
    activeSubjects: SubjectConfig[];
  },
  storage: StorageLike | null = getDefaultStorage(),
  nowMs: number = Date.now()
): InstantTeacherPortalSnapshot | null {
  const cleanUid = String(params.uid || '').trim();
  const cleanAssignmentId = String(params.assignmentId || '').trim();
  if (!storage || !cleanUid || !cleanAssignmentId) return null;

  const existing = readInstantTeacherPortalSnapshot(cleanUid, cleanAssignmentId, storage, nowMs);
  return saveInstantTeacherPortalSnapshot(
    {
      uid: cleanUid,
      assignmentId: cleanAssignmentId,
      activeAssignments: params.activeAssignments,
      activeSubjects: params.activeSubjects,
      assignments: existing?.assignments ?? [],
      documents: existing?.documents ?? [],
      roster: existing?.roster ?? [],
      sectionAttendanceSessions: existing?.sectionAttendanceSessions ?? [],
      incomingAlerts: existing?.incomingAlerts ?? [],
    },
    storage,
    nowMs
  );
}

/**
 * UID-scoped CR/GR operational cache for instant navigation across Dashboard,
 * Attendance Marking, Roster, History, and Reports while live listeners sync in background.
 */
export function readInstantCrPortalSnapshot(
  uid: string | null | undefined,
  storage: StorageLike | null = getDefaultStorage(),
  nowMs: number = Date.now()
): InstantCrPortalSnapshot | null {
  const cleanUid = String(uid || '').trim();
  if (!storage || !cleanUid) return null;
  const key = buildInstantCrStorageKey(cleanUid);
  try {
    const raw = storage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      parsed.schemaVersion !== INSTANT_HYDRATION_SCHEMA_VERSION ||
      String(parsed.uid || '').trim() !== cleanUid
    ) {
      storage.removeItem(key);
      return null;
    }
    const savedAt = Number(parsed.savedAt || 0);
    if (!Number.isFinite(savedAt) || savedAt <= 0 || nowMs - savedAt > STAFF_LIST_CACHE_MAX_AGE_MS) {
      storage.removeItem(key);
      return null;
    }
    return {
      schemaVersion: INSTANT_HYDRATION_SCHEMA_VERSION,
      uid: cleanUid,
      roster: Array.isArray(parsed.roster) ? (parsed.roster as ClassStudentItem[]) : [],
      todaySession:
        parsed.todaySession && typeof parsed.todaySession === 'object'
          ? (parsed.todaySession as AttendanceSession)
          : null,
      allSessions: Array.isArray(parsed.allSessions)
        ? (parsed.allSessions as AttendanceSession[])
        : [],
      savedAt,
    };
  } catch {
    try {
      storage.removeItem(key);
    } catch {}
    return null;
  }
}

export function saveInstantCrPortalSnapshot(
  params: Omit<InstantCrPortalSnapshot, 'schemaVersion' | 'savedAt'>,
  storage: StorageLike | null = getDefaultStorage(),
  nowMs: number = Date.now()
): InstantCrPortalSnapshot | null {
  const cleanUid = String(params.uid || '').trim();
  if (!storage || !cleanUid) return null;

  const snapshot: InstantCrPortalSnapshot = {
    schemaVersion: INSTANT_HYDRATION_SCHEMA_VERSION,
    uid: cleanUid,
    roster: (params.roster || []).slice(0, 160),
    todaySession: params.todaySession || null,
    allSessions: (params.allSessions || []).slice(0, 90),
    savedAt: nowMs,
  };
  const key = buildInstantCrStorageKey(cleanUid);
  try {
    storage.setItem(key, JSON.stringify(snapshot));
    return snapshot;
  } catch {
    try {
      const compact: InstantCrPortalSnapshot = {
        ...snapshot,
        allSessions: snapshot.allSessions.slice(0, 25),
      };
      storage.setItem(key, JSON.stringify(compact));
      return compact;
    } catch {
      return null;
    }
  }
}

/**
 * UID-scoped Master Admin directory & activity list cache for smooth tab navigation.
 * Strictly a non-authoritative display cache; RBAC stays governed by Firebase Auth + Firestore.
 */
export function readInstantAdminPortalSnapshot(
  uid: string | null | undefined,
  storage: StorageLike | null = getDefaultStorage(),
  nowMs: number = Date.now()
): InstantAdminPortalSnapshot | null {
  const cleanUid = String(uid || '').trim();
  if (!storage || !cleanUid) return null;
  const key = buildInstantAdminStorageKey(cleanUid);
  try {
    const raw = storage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      parsed.schemaVersion !== INSTANT_HYDRATION_SCHEMA_VERSION ||
      String(parsed.uid || '').trim() !== cleanUid
    ) {
      storage.removeItem(key);
      return null;
    }
    const savedAt = Number(parsed.savedAt || 0);
    if (!Number.isFinite(savedAt) || savedAt <= 0 || nowMs - savedAt > STAFF_LIST_CACHE_MAX_AGE_MS) {
      storage.removeItem(key);
      return null;
    }
    return {
      schemaVersion: INSTANT_HYDRATION_SCHEMA_VERSION,
      uid: cleanUid,
      users: Array.isArray(parsed.users)
        ? (parsed.users as AdminUser[]).map(sanitizeSessionUser)
        : [],
      auditLogs: Array.isArray(parsed.auditLogs) ? (parsed.auditLogs as AuditLogItem[]) : [],
      savedAt,
    };
  } catch {
    try {
      storage.removeItem(key);
    } catch {}
    return null;
  }
}

export function saveInstantAdminPortalSnapshot(
  params: Omit<InstantAdminPortalSnapshot, 'schemaVersion' | 'savedAt'>,
  storage: StorageLike | null = getDefaultStorage(),
  nowMs: number = Date.now()
): InstantAdminPortalSnapshot | null {
  const cleanUid = String(params.uid || '').trim();
  if (!storage || !cleanUid) return null;

  const snapshot: InstantAdminPortalSnapshot = {
    schemaVersion: INSTANT_HYDRATION_SCHEMA_VERSION,
    uid: cleanUid,
    users: (params.users || []).slice(0, 250).map(sanitizeSessionUser),
    auditLogs: (params.auditLogs || []).slice(0, 60),
    savedAt: nowMs,
  };
  const key = buildInstantAdminStorageKey(cleanUid);
  try {
    storage.setItem(key, JSON.stringify(snapshot));
    return snapshot;
  } catch {
    try {
      const compact: InstantAdminPortalSnapshot = {
        ...snapshot,
        users: snapshot.users.slice(0, 120),
        auditLogs: [],
      };
      storage.setItem(key, JSON.stringify(compact));
      return compact;
    } catch {
      return null;
    }
  }
}

/**
 * Atomically wipes all instant-hydration session, navigation & portal snapshots plus legacy active session key.
 * Must be called on Sign Out, account switch, or online auth rejection/revocation.
 */
export function clearAllInstantHydrationCaches(
  storage: StorageLike | null = getDefaultStorage()
): void {
  if (!storage) return;
  try {
    storage.removeItem(INSTANT_SESSION_STORAGE_KEY);
    storage.removeItem(LEGACY_ACTIVE_SESSION_KEY);

    if (typeof storage.length === 'number' && typeof storage.key === 'function') {
      const keysToDelete: string[] = [];
      for (let i = 0; i < storage.length; i += 1) {
        const k = storage.key(i);
        if (
          k &&
          (k.startsWith(INSTANT_PORTAL_STORAGE_PREFIX) ||
            k.startsWith(INSTANT_NAV_STORAGE_PREFIX) ||
            k.startsWith(INSTANT_TEACHER_STORAGE_PREFIX) ||
            k.startsWith(INSTANT_ADMIN_STORAGE_PREFIX) ||
            k.startsWith(INSTANT_CR_STORAGE_PREFIX))
        ) {
          keysToDelete.push(k);
        }
      }
      for (const k of keysToDelete) {
        storage.removeItem(k);
      }
    }
  } catch {
    // Non-fatal storage cleanup error
  }
}
