import type {
  AdminUser,
  StudentEnrollment,
  UserRole,
} from '../data/adminData';
import type {
  AssignmentItem,
  DailyAttendanceRecord,
  DocumentItem,
  NoticeItem,
  ScheduleItem,
  StudentProfile,
  SubjectInfo,
} from '../data/portalData';
import type { StudentSubjectAttendanceSummary } from './attendanceService';
import type { RecurringSchedule, ScheduleOverrideItem } from './scheduleEngine';
import type { TeacherSubmissionItem } from './teacherService';

export const INSTANT_HYDRATION_SCHEMA_VERSION = 1;
export const INSTANT_SESSION_STORAGE_KEY = 'awkum_instant_session_v1';
export const INSTANT_PORTAL_STORAGE_PREFIX = 'awkum_instant_portal_v1::';
export const LEGACY_ACTIVE_SESSION_KEY = 'awkum_active_session';

/** Maximum age for an instant-hydration snapshot (30 days). */
export const INSTANT_SNAPSHOT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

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
  notices: NoticeItem[];
  assignments: AssignmentItem[];
  documents: DocumentItem[];
  attendanceRecords: DailyAttendanceRecord[];
  subjectAttendanceSummary: StudentSubjectAttendanceSummary | null;
  studentSubmissions: TeacherSubmissionItem[];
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
      notices: Array.isArray(parsed.notices) ? (parsed.notices as NoticeItem[]) : [],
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
    notices: (params.notices || []).slice(0, 60),
    assignments: (params.assignments || []).slice(0, 80),
    documents: (params.documents || []).slice(0, 100),
    attendanceRecords: (params.attendanceRecords || []).slice(0, 180),
    subjectAttendanceSummary: params.subjectAttendanceSummary || null,
    studentSubmissions: (params.studentSubmissions || []).slice(0, 80),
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
        notices: snapshot.notices.slice(0, 25),
      };
      storage.setItem(key, JSON.stringify(compact));
      return compact;
    } catch {
      return null;
    }
  }
}

/**
 * Atomically wipes all instant-hydration session & portal snapshots plus legacy active session key.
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
        if (k && k.startsWith(INSTANT_PORTAL_STORAGE_PREFIX)) {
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
