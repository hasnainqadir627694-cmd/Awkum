import { apiFetch as fetch } from './apiFetch';
import { auth } from './firebase';
import {
  getAdminReauthCapabilities,
  reauthenticateMasterAdminWithGoogle,
  reauthenticateMasterAdminWithPassword,
  SystemResetApiError,
} from './systemResetService';

export { getAdminReauthCapabilities };

export interface SubjectDeletionAuditResponse {
  subjectId: string;
  subjectName: string;
  subjectCode: string;
  assignedClass: string;
  isLegacySubject?: boolean;
  isAlreadyArchived?: boolean;
  assignmentsCount: number;
  submissionsCount: number;
  documentsCount: number;
  noticesCount: number;
  announcementsCount: number;
  questionsCount: number;
  schedulesCount: number;
  attendanceSessionsCount?: number;
  invitationsCount: number;
  unclaimedInvitationsCount?: number;
  claimedOrReservedInvitationsCount?: number;
  activeTeacherAssignmentsCount: number;
  historicalTeacherAssignmentsCount?: number;
  revocationHistoryCount?: number;
  invitationRedemptionsCount?: number;
  affectedTeachersCount: number;
  affectedRegisteredStudentsCount: number;
  hasActiveTeacher?: boolean;
  hasHistoricalDependencies?: boolean;
  recommendedAction?: 'block_active_teacher' | 'archive' | 'delete';
  totalDependencies: number;
  hasDependencies: boolean;
}

export interface SafeSubjectRemovalResult {
  success: boolean;
  alreadyArchived: boolean;
  actionTaken: 'archived' | 'deleted';
  isArchived: boolean;
  isPermanentlyDeleted: boolean;
  subjectId: string;
  subjectName: string;
  subjectCode: string;
  revokedInvitationIds: string[];
  audit: SubjectDeletionAuditResponse;
  error?: string;
}

export interface ClassDeletionAuditResponse {
  classId: string;
  className: string;
  section: string;
  classLabel: string;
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
  hasDependencies: boolean;
}

export interface PermanentDeletionResult {
  success: boolean;
  isArchived: false;
  isPermanentlyDeleted: boolean;
  deletedDocumentsCount: number;
  updatedDocumentsCount: number;
  removedUserIds: string[];
  preservedMultiSubjectTeacherIds: string[];
  deletedSubjectIds: string[];
  authUsersDeletedCount: number;
  authCleanupWarnings: string[];
  error?: string;
}

async function postAcademicApi<T>(
  path: string,
  body: Record<string, any>,
  explicitIdToken?: string
): Promise<T> {
  let token = explicitIdToken || '';
  if (!token) {
    const currentUser = auth?.currentUser;
    if (!currentUser) {
      throw new SystemResetApiError(
        'Active Firebase Authentication session not found. Please sign in again.',
        401,
        'UNAUTHENTICATED'
      );
    }
    token = await currentUser.getIdToken(false);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 45000);
  try {
    const res = await fetch(`/api/admin/academic${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    const data: any = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new SystemResetApiError(
        data?.error || `Request failed (${res.status}).`,
        res.status,
        data?.code || 'API_ERROR',
        data
      );
    }
    return data as T;
  } catch (err: any) {
    if (err instanceof SystemResetApiError) throw err;
    if (err?.name === 'AbortError') {
      throw new SystemResetApiError(
        'Request timed out while executing cascade operation.',
        504,
        'REQUEST_TIMEOUT'
      );
    }
    throw new SystemResetApiError(
      err?.message || 'Unable to communicate with academic deletion server.',
      502,
      'NETWORK_ERROR'
    );
  } finally {
    clearTimeout(timer);
  }
}

export async function auditSubjectDeletion(subjectId: string): Promise<SubjectDeletionAuditResponse> {
  return postAcademicApi<SubjectDeletionAuditResponse>('/audit-subject', { subjectId });
}

export async function executeSafeSubjectRemoval(params: {
  subjectId: string;
  mode?: 'auto' | 'archive' | 'delete';
  reason?: string;
}): Promise<SafeSubjectRemovalResult> {
  return postAcademicApi<SafeSubjectRemovalResult>('/safe-remove-subject', {
    subjectId: params.subjectId,
    mode: params.mode || 'auto',
    reason: params.reason || '',
  });
}

export async function auditClassDeletion(classId: string): Promise<ClassDeletionAuditResponse> {
  return postAcademicApi<ClassDeletionAuditResponse>('/audit-class', { classId });
}

export async function reauthenticateAdminForDeletion(params: {
  password?: string;
  useGoogle?: boolean;
}): Promise<{ verifiedAt: string; idToken: string }> {
  if (params.useGoogle) {
    return reauthenticateMasterAdminWithGoogle();
  }
  return reauthenticateMasterAdminWithPassword(params.password || '');
}

export async function executePermanentSubjectDeletion(params: {
  subjectId: string;
  confirmName: string;
  adminPassword?: string;
  useGoogleReauth?: boolean;
}): Promise<PermanentDeletionResult> {
  const reauth = await reauthenticateAdminForDeletion({
    password: params.adminPassword,
    useGoogle: params.useGoogleReauth,
  });

  return postAcademicApi<PermanentDeletionResult>(
    '/delete-subject',
    {
      subjectId: params.subjectId,
      confirmName: params.confirmName,
    },
    reauth.idToken
  );
}

export async function executePermanentClassDeletion(params: {
  classId: string;
  confirmName: string;
  adminPassword?: string;
  useGoogleReauth?: boolean;
}): Promise<PermanentDeletionResult> {
  const reauth = await reauthenticateAdminForDeletion({
    password: params.adminPassword,
    useGoogle: params.useGoogleReauth,
  });

  return postAcademicApi<PermanentDeletionResult>(
    '/delete-class',
    {
      classId: params.classId,
      confirmName: params.confirmName,
    },
    reauth.idToken
  );
}

export interface AcademicClassDeletionAuditResponse {
  classId: string;
  className: string;
  sectionsCount: number;
  subjectsCount: number;
  enrollmentsCount: number;
  activeCRCount: number;
  activeGRCount?: number;
  totalDependencies: number;
  hasDependencies: boolean;
}

export interface SectionDeletionAuditResponse {
  sectionId: string;
  classId: string;
  className: string;
  sectionName: string;
  label: string;
  subjectsCount: number;
  enrollmentsCount: number;
  activeCRCount: number;
  activeGRCount?: number;
  totalDependencies: number;
  hasDependencies: boolean;
}

export async function auditAcademicClassDeletion(
  classId: string
): Promise<AcademicClassDeletionAuditResponse> {
  return postAcademicApi<AcademicClassDeletionAuditResponse>('/audit-academic-class', { classId });
}

export async function executePermanentAcademicClassDeletion(params: {
  classId: string;
  confirmName: string;
  adminPassword?: string;
  useGoogleReauth?: boolean;
}): Promise<PermanentDeletionResult> {
  const reauth = await reauthenticateAdminForDeletion({
    password: params.adminPassword,
    useGoogle: params.useGoogleReauth,
  });

  return postAcademicApi<PermanentDeletionResult>(
    '/delete-academic-class',
    {
      classId: params.classId,
      confirmName: params.confirmName,
    },
    reauth.idToken
  );
}

export async function auditSectionDeletion(
  sectionId: string
): Promise<SectionDeletionAuditResponse> {
  return postAcademicApi<SectionDeletionAuditResponse>('/audit-section', { sectionId });
}

export async function executePermanentSectionDeletion(params: {
  sectionId: string;
  confirmName: string;
  adminPassword?: string;
  useGoogleReauth?: boolean;
}): Promise<PermanentDeletionResult> {
  const reauth = await reauthenticateAdminForDeletion({
    password: params.adminPassword,
    useGoogle: params.useGoogleReauth,
  });

  return postAcademicApi<PermanentDeletionResult>(
    '/delete-section',
    {
      sectionId: params.sectionId,
      confirmName: params.confirmName,
    },
    reauth.idToken
  );
}
