import express, { Request, Response } from 'express';
import { normalizeClassKey, normalizeEmailKey } from '../lib/profileImagePolicy';
import { REAUTH_MAX_AGE_SECONDS, isMasterAdminEmailPolicy } from '../lib/systemResetPolicy';
import { requireMasterAdminRequest, sendSanitizedApiError } from './masterAdminAuth';

export interface AcademicDeletionCaller {
  uid: string;
  email: string;
  emailVerified?: boolean;
  authTime?: number;
  signInProvider?: string;
  idToken: string;
}

export interface AcademicDeletionDbAdapter {
  getDoc: (collection: string, docId: string, idToken: string) => Promise<Record<string, any> | null>;
  setDoc: (collection: string, docId: string, data: Record<string, any>, idToken: string) => Promise<void>;
  listDocs: (
    collection: string,
    idToken: string,
    maxDocs?: number
  ) => Promise<Array<{ id: string; data: Record<string, any> }>>;
  deleteDoc: (collection: string, docId: string, idToken: string) => Promise<void>;
  addDoc: (collection: string, data: Record<string, any>, idToken: string) => Promise<string>;
}

export interface AcademicDeletionRouterDeps {
  authenticate: (req: Request) => Promise<AcademicDeletionCaller | null>;
  db: AcademicDeletionDbAdapter;
  deleteAuthUser?: (uid: string) => Promise<void>;
  now?: () => number;
  onAcademicStructureDeleted?: (event: {
    type: 'subject' | 'section' | 'class' | 'academic_class';
    classId?: string | null;
    sectionId?: string | null;
    assignedClass?: string | null;
    affectedTeacherUids?: string[];
    idToken: string;
  }) => Promise<void> | void;
}

export interface SubjectDeletionAuditReport {
  subjectId: string;
  subjectName: string;
  subjectCode: string;
  assignedClass: string;
  isLegacySubject: boolean;
  isAlreadyArchived: boolean;
  assignmentsCount: number;
  submissionsCount: number;
  documentsCount: number;
  noticesCount: number;
  announcementsCount: number;
  questionsCount: number;
  schedulesCount: number;
  attendanceSessionsCount: number;
  invitationsCount: number;
  unclaimedInvitationsCount: number;
  claimedOrReservedInvitationsCount: number;
  activeTeacherAssignmentsCount: number;
  historicalTeacherAssignmentsCount: number;
  revocationHistoryCount: number;
  invitationRedemptionsCount: number;
  affectedTeachersCount: number;
  affectedRegisteredStudentsCount: number;
  hasActiveTeacher: boolean;
  hasHistoricalDependencies: boolean;
  recommendedAction: 'block_active_teacher' | 'archive' | 'delete';
  totalDependencies: number;
  hasDependencies: boolean;
}

export interface ClassDeletionAuditReport {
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

export interface AcademicDeletionSummary {
  deletedDocumentsCount: number;
  updatedDocumentsCount: number;
  removedUserIds: string[];
  preservedMultiSubjectTeacherIds: string[];
  deletedSubjectIds: string[];
  authUsersDeletedCount: number;
  authCleanupWarnings: string[];
}

function normalizeWhitespaceLower(val?: string | null): string {
  return String(val || '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

export function normalizeTargetClassKey(val?: string | null): string {
  const cleaned = String(val || '')
    .trim()
    .replace(/^(cls|schedule|draft)_+/i, '');
  return normalizeClassKey(cleaned);
}

function isMasterAdminUserRecord(docData?: Record<string, any> | null, docId?: string): boolean {
  if (!docData) return false;
  const email = normalizeEmailKey(docData.email);
  const uid = String(docData.uid || docId || '').trim().toLowerCase();
  const role = String(docData.role || '').trim().toLowerCase();
  const roles = Array.isArray(docData.roles)
    ? docData.roles.map((r: unknown) => String(r).trim().toLowerCase())
    : [];
  return (
    isMasterAdminEmailPolicy(email) ||
    uid === 'master_admin' ||
    role === 'master_admin' ||
    roles.includes('master_admin')
  );
}

function isArchivedSubjectDoc(doc?: Record<string, any> | null): boolean {
  if (!doc) return false;
  return (
    doc.isArchived === true ||
    doc.deactivated === true ||
    String(doc.status || '').trim().toLowerCase() === 'archived' ||
    String(doc.offeringStatus || '').trim().toLowerCase() === 'archived'
  );
}

function matchesSubjectRecord(
  data: Record<string, any> | null | undefined,
  subjectId: string,
  subjectNameLower: string,
  subjectClassKey: string
): boolean {
  if (!data) return false;
  const explicitId = String(data.subjectId || data.targetSubjectId || data.sectionSubjectId || '').trim();
  if (explicitId) {
    return explicitId === subjectId;
  }

  const candidateName = normalizeWhitespaceLower(
    data.subjectName || data.targetSubjectName || data.subject || ''
  );
  if (!candidateName || candidateName !== subjectNameLower) {
    return false;
  }

  const candidateClass = normalizeTargetClassKey(
    data.assignedClass || data.targetClass || data.classId || ''
  );

  // Legacy subjects without an assigned class must NEVER match records scoped to a specific class/section
  if (!subjectClassKey) {
    return !candidateClass || candidateClass === 'all';
  }

  if (!candidateClass || candidateClass === 'all') {
    return true;
  }
  return candidateClass === subjectClassKey;
}

function matchesClassRecord(
  candidateValue: string | null | undefined,
  classId: string,
  targetClassKey: string
): boolean {
  if (!candidateValue) return false;
  const rawLower = String(candidateValue).trim().toLowerCase();
  if (!rawLower) return false;
  if (rawLower === classId.trim().toLowerCase()) return true;
  const candidateKey = normalizeTargetClassKey(candidateValue);
  return Boolean(targetClassKey && candidateKey && candidateKey === targetClassKey);
}

function matchesSubjectScheduleItem(
  item: Record<string, any> | null | undefined,
  subjectId: string,
  subjectNameLower: string,
  scheduleClassKey: string,
  subjectClassKey: string
): boolean {
  if (!item || typeof item !== 'object') return false;
  const itemSubjId = String(item.subjectId || '').trim();
  if (itemSubjId) {
    return itemSubjId === subjectId;
  }
  const itemSubjName = normalizeWhitespaceLower(item.subjectName || item.subject || '');
  if (!itemSubjName || itemSubjName !== subjectNameLower) {
    return false;
  }
  if (!subjectClassKey || !scheduleClassKey) return true;
  return scheduleClassKey === subjectClassKey;
}

function extractActiveDaysFromItems(items: Array<Record<string, any>>): string[] {
  const order = ['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN'];
  const present = new Set<string>();
  for (const item of items) {
    if (item && typeof item.day === 'string') {
      present.add(item.day.trim().toUpperCase());
    }
  }
  return order.filter((d) => present.has(d));
}

async function rebuildUserStatsAggregate(
  db: AcademicDeletionDbAdapter,
  idToken: string,
  nowMs: number
): Promise<void> {
  try {
    const remainingUsers = await db.listDocs('users', idToken, 5000);
    const activeUsers = remainingUsers.filter((u) => !u.data?.deleted && u.data?.status !== 'deleted');
    const verifiedAccounts = activeUsers.filter((u) => Boolean(u.data?.emailVerified)).length;
    const studentCount = activeUsers.filter(
      (u) => u.data?.role === 'student' || (Array.isArray(u.data?.roles) && u.data.roles.includes('student'))
    ).length;
    const crCount = activeUsers.filter(
      (u) => u.data?.crStatus === 'active' && u.data?.role !== 'teacher' && u.data?.teacherStatus !== 'revoked'
    ).length;
    const teacherCount = activeUsers.filter(
      (u) => u.data?.role === 'teacher' && u.data?.teacherStatus === 'active'
    ).length;
    const adminCount = activeUsers.filter((u) => u.data?.role === 'master_admin').length;

    await db.setDoc(
      'aggregates',
      'userStats',
      {
        totalAccounts: activeUsers.length,
        verifiedAccounts,
        unverifiedAccounts: Math.max(0, activeUsers.length - verifiedAccounts),
        studentCount,
        crCount,
        teacherCount,
        adminCount,
        lastReconciledAt: new Date(nowMs).toISOString(),
      },
      idToken
    );
  } catch {
    // Non-fatal if aggregates collection cannot be updated
  }
}

export function createAcademicDeletionRouter(deps: AcademicDeletionRouterDeps) {
  const router = express.Router();
  const getNowMs = deps.now || (() => Date.now());

  async function requireMasterAdmin(req: Request, res: Response): Promise<AcademicDeletionCaller | null> {
    return requireMasterAdminRequest({
      req,
      res,
      authenticate: deps.authenticate,
      getDoc: deps.db.getDoc,
      options: {
        emailVerificationMode: 'strict',
        forbiddenMessage:
          'Forbidden: Only the authorized Master Administrator can permanently delete academic units.',
      },
    });
  }

  function requireRecentReauth(caller: AcademicDeletionCaller, res: Response): boolean {
    if (typeof caller.authTime !== 'number' || !Number.isFinite(caller.authTime) || caller.authTime <= 0) {
      res.status(401).json({
        error: 'Master Admin password re-authentication is required before executing permanent deletion.',
        code: 'REAUTH_REQUIRED',
      });
      return false;
    }

    const nowSec = Math.floor(getNowMs() / 1000);
    const ageSec = nowSec - caller.authTime;
    if (ageSec < -30 || ageSec > REAUTH_MAX_AGE_SECONDS) {
      res.status(401).json({
        error: 'Your re-authentication session has expired. Please enter your Master Admin password again.',
        code: 'REAUTH_EXPIRED',
        maxAgeSeconds: REAUTH_MAX_AGE_SECONDS,
      });
      return false;
    }

    return true;
  }

  async function tryDeleteAuthUsers(
    uids: Set<string>,
    summary: AcademicDeletionSummary
  ): Promise<void> {
    if (!deps.deleteAuthUser || uids.size === 0) return;
    for (const uid of uids) {
      const cleanUid = uid.trim();
      if (!cleanUid || cleanUid.startsWith('uid_') || cleanUid.includes('@')) continue;
      try {
        await deps.deleteAuthUser(cleanUid);
        summary.authUsersDeletedCount += 1;
      } catch (err: any) {
        const msg = String(err?.message || 'Auth user cleanup skipped');
        if (!msg.toLowerCase().includes('no user record')) {
          summary.authCleanupWarnings.push(`${cleanUid}: ${msg}`);
        }
      }
    }
  }

  async function auditSubjectDependencies(
    subjectId: string,
    subjectDoc: Record<string, any>,
    idToken: string
  ): Promise<SubjectDeletionAuditReport> {
    const subjectName = String(subjectDoc.name || '').trim();
    const subjectCode = String(subjectDoc.code || '').trim();
    const assignedClass = String(subjectDoc.assignedClass || '').trim();
    const subjectNameLower = normalizeWhitespaceLower(subjectName);
    const subjectClassKey = normalizeTargetClassKey(assignedClass);
    const isLegacySubject = !String(subjectDoc.classId || '').trim() && !String(subjectDoc.sectionId || '').trim();
    const isAlreadyArchived = isArchivedSubjectDoc(subjectDoc);

    const [
      assignments,
      submissions,
      documents,
      notices,
      announcements,
      questions,
      invitations,
      subjectTeacherAssignments,
      revocationHistory,
      invitationRedemptions,
      attendanceSessions,
      schedules,
      scheduleDrafts,
      scheduleOverrides,
      users,
    ] = await Promise.all([
      deps.db.listDocs('assignments', idToken, 2500).catch(() => []),
      deps.db.listDocs('submissions', idToken, 2500).catch(() => []),
      deps.db.listDocs('documents', idToken, 2500).catch(() => []),
      deps.db.listDocs('notices', idToken, 2500).catch(() => []),
      deps.db.listDocs('announcements', idToken, 2500).catch(() => []),
      deps.db.listDocs('subjectQuestions', idToken, 2500).catch(() => []),
      deps.db.listDocs('subjectInvitations', idToken, 2500).catch(() => []),
      deps.db.listDocs('subjectTeacherAssignments', idToken, 2500).catch(() => []),
      deps.db.listDocs('subjectRevocationHistory', idToken, 2500).catch(() => []),
      deps.db.listDocs('invitationRedemptions', idToken, 2500).catch(() => []),
      deps.db.listDocs('attendanceSessions', idToken, 2500).catch(() => []),
      deps.db.listDocs('schedules', idToken, 1000).catch(() => []),
      deps.db.listDocs('scheduleDrafts', idToken, 1000).catch(() => []),
      deps.db.listDocs('scheduleOverrides', idToken, 2500).catch(() => []),
      deps.db.listDocs('users', idToken, 2500).catch(() => []),
    ]);

    const matchedAssignments = assignments.filter((a) =>
      matchesSubjectRecord(a.data, subjectId, subjectNameLower, subjectClassKey)
    );
    const matchedAssignmentIds = new Set(matchedAssignments.map((a) => a.id));

    const matchedSubmissions = submissions.filter(
      (s) =>
        matchedAssignmentIds.has(String(s.data.assignmentId || '')) ||
        matchesSubjectRecord(s.data, subjectId, subjectNameLower, subjectClassKey)
    );
    const matchedDocuments = documents.filter((d) =>
      matchesSubjectRecord(d.data, subjectId, subjectNameLower, subjectClassKey)
    );
    const matchedNotices = notices.filter((n) =>
      matchesSubjectRecord(n.data, subjectId, subjectNameLower, subjectClassKey)
    );
    const matchedAnnouncements = announcements.filter((a) =>
      matchesSubjectRecord(a.data, subjectId, subjectNameLower, subjectClassKey)
    );
    const matchedQuestions = questions.filter((q) =>
      matchesSubjectRecord(q.data, subjectId, subjectNameLower, subjectClassKey)
    );
    const matchedAttendanceSessions = attendanceSessions.filter(
      (a) =>
        String(a.data?.sourceSubjectId || '').trim() === subjectId ||
        String(a.data?.subjectId || '').trim() === subjectId
    );
    const matchedInvitations = invitations.filter((inv) => inv.data?.subjectId === subjectId);
    const claimedOrReservedInvitations = matchedInvitations.filter((inv) => {
      const invStatus = String(inv.data?.status || '').trim().toLowerCase();
      const usedCount = Number(inv.data?.usedCount || 0);
      const redemptionsLen = Array.isArray(inv.data?.redemptions) ? inv.data.redemptions.length : 0;
      return (
        invStatus === 'claimed' ||
        invStatus === 'reserved' ||
        invStatus === 'registration_pending_verification' ||
        usedCount > 0 ||
        redemptionsLen > 0
      );
    });
    const claimedOrReservedIds = new Set(claimedOrReservedInvitations.map((inv) => inv.id));
    const unclaimedInvitations = matchedInvitations.filter((inv) => {
      const invStatus = String(inv.data?.status || '').trim().toLowerCase();
      return !claimedOrReservedIds.has(inv.id) && invStatus !== 'revoked';
    });

    const matchedSta = subjectTeacherAssignments.filter((sta) => sta.data?.subjectId === subjectId);
    const activeSta = matchedSta.filter((sta) => sta.data?.status === 'active');
    const historicalSta = matchedSta.filter((sta) => sta.data?.status !== 'active');
    const matchedRevocationHistory = revocationHistory.filter((r) => r.data?.subjectId === subjectId);
    const matchedRedemptions = invitationRedemptions.filter((r) => r.data?.subjectId === subjectId);

    let scheduleMatches = 0;
    for (const sch of [...schedules, ...scheduleDrafts]) {
      const schClassKey = normalizeTargetClassKey(sch.data?.classId || sch.id);
      const items = Array.isArray(sch.data?.items) ? sch.data.items : [];
      for (const item of items) {
        if (matchesSubjectScheduleItem(item, subjectId, subjectNameLower, schClassKey, subjectClassKey)) {
          scheduleMatches += 1;
        }
      }
    }
    for (const ov of scheduleOverrides) {
      if (
        ov.data?.subjectId === subjectId ||
        ov.data?.originalSubjectId === subjectId ||
        ov.data?.newSubjectId === subjectId
      ) {
        scheduleMatches += 1;
      }
    }

    const teacherKeys = new Set<string>();
    const addTeacherKey = (uid?: string | null, email?: string | null) => {
      const cleanUid = String(uid || '').trim();
      const cleanEmail = normalizeEmailKey(email);
      if (cleanEmail && isMasterAdminEmailPolicy(cleanEmail)) return;
      if (cleanUid) teacherKeys.add(`uid:${cleanUid}`);
      else if (cleanEmail) teacherKeys.add(`email:${cleanEmail}`);
    };
    if (subjectDoc.teacherUid || subjectDoc.teacherEmail) {
      addTeacherKey(subjectDoc.teacherUid, subjectDoc.teacherEmail);
    }
    for (const sta of matchedSta) {
      addTeacherKey(sta.data?.teacherUid, sta.data?.teacherEmail);
    }

    let affectedRegisteredStudentsCount = 0;
    for (const u of users) {
      if (isMasterAdminUserRecord(u.data, u.id)) continue;
      const role = String(u.data?.role || '').toLowerCase();
      const isStudent = role === 'student' || (Array.isArray(u.data?.roles) && u.data.roles.includes('student'));
      if (!isStudent) continue;

      const boundSubjId = String(u.data?.subjectId || '').trim();
      const enrolledSubjs = Array.isArray(u.data?.enrolledSubjects) ? u.data.enrolledSubjects : [];
      const uClassKey = normalizeTargetClassKey(u.data?.assignedClass || u.data?.classId);
      if (
        boundSubjId === subjectId ||
        enrolledSubjs.includes(subjectId) ||
        (subjectClassKey && uClassKey && uClassKey === subjectClassKey)
      ) {
        affectedRegisteredStudentsCount += 1;
      }
    }

    const hasActiveTeacher =
      activeSta.length > 0 ||
      (String(subjectDoc.status || '').trim() === 'Assigned' &&
        Boolean(
          String(subjectDoc.teacherUid || '').trim() ||
            String(subjectDoc.assignedTeacher || '').trim()
        ));

    const hasHistoricalDependencies =
      matchedAssignments.length +
        matchedSubmissions.length +
        matchedDocuments.length +
        matchedNotices.length +
        matchedAnnouncements.length +
        matchedQuestions.length +
        scheduleMatches +
        matchedAttendanceSessions.length +
        historicalSta.length +
        matchedRevocationHistory.length +
        matchedRedemptions.length +
        claimedOrReservedInvitations.length >
      0;

    const totalDependencies =
      matchedAssignments.length +
      matchedSubmissions.length +
      matchedDocuments.length +
      matchedNotices.length +
      matchedAnnouncements.length +
      matchedQuestions.length +
      scheduleMatches +
      matchedAttendanceSessions.length +
      activeSta.length +
      historicalSta.length +
      matchedRevocationHistory.length +
      matchedRedemptions.length +
      matchedInvitations.length;

    const recommendedAction: 'block_active_teacher' | 'archive' | 'delete' = hasActiveTeacher
      ? 'block_active_teacher'
      : hasHistoricalDependencies || matchedInvitations.length > 0
      ? 'archive'
      : 'delete';

    return {
      subjectId,
      subjectName,
      subjectCode,
      assignedClass,
      isLegacySubject,
      isAlreadyArchived,
      assignmentsCount: matchedAssignments.length,
      submissionsCount: matchedSubmissions.length,
      documentsCount: matchedDocuments.length,
      noticesCount: matchedNotices.length,
      announcementsCount: matchedAnnouncements.length,
      questionsCount: matchedQuestions.length,
      schedulesCount: scheduleMatches,
      attendanceSessionsCount: matchedAttendanceSessions.length,
      invitationsCount: matchedInvitations.length,
      unclaimedInvitationsCount: unclaimedInvitations.length,
      claimedOrReservedInvitationsCount: claimedOrReservedInvitations.length,
      activeTeacherAssignmentsCount: activeSta.length,
      historicalTeacherAssignmentsCount: historicalSta.length,
      revocationHistoryCount: matchedRevocationHistory.length,
      invitationRedemptionsCount: matchedRedemptions.length,
      affectedTeachersCount: teacherKeys.size,
      affectedRegisteredStudentsCount,
      hasActiveTeacher,
      hasHistoricalDependencies,
      recommendedAction,
      totalDependencies,
      hasDependencies: totalDependencies > 0,
    };
  }

  async function executeSubjectCascadePurge(
    subjectId: string,
    subjectDoc: Record<string, any>,
    idToken: string,
    summary: AcademicDeletionSummary,
    authUidsToDelete: Set<string>
  ): Promise<void> {
    const subjectName = String(subjectDoc.name || '').trim();
    const subjectNameLower = normalizeWhitespaceLower(subjectName);
    const subjectClassKey = normalizeTargetClassKey(subjectDoc.assignedClass || subjectDoc.classId);

    const [
      allSubjects,
      invitations,
      subjectTeacherAssignments,
      redemptions,
      revocations,
      assignments,
      submissions,
      documents,
      notices,
      announcements,
      questions,
      notifications,
      schedules,
      scheduleDrafts,
      scheduleOverrides,
      teacherAssignments,
      teacherProfiles,
      users,
    ] = await Promise.all([
      deps.db.listDocs('subjects', idToken, 2500).catch(() => []),
      deps.db.listDocs('subjectInvitations', idToken, 2500).catch(() => []),
      deps.db.listDocs('subjectTeacherAssignments', idToken, 2500).catch(() => []),
      deps.db.listDocs('invitationRedemptions', idToken, 2500).catch(() => []),
      deps.db.listDocs('subjectRevocationHistory', idToken, 2500).catch(() => []),
      deps.db.listDocs('assignments', idToken, 2500).catch(() => []),
      deps.db.listDocs('submissions', idToken, 2500).catch(() => []),
      deps.db.listDocs('documents', idToken, 2500).catch(() => []),
      deps.db.listDocs('notices', idToken, 2500).catch(() => []),
      deps.db.listDocs('announcements', idToken, 2500).catch(() => []),
      deps.db.listDocs('subjectQuestions', idToken, 2500).catch(() => []),
      deps.db.listDocs('notifications', idToken, 2500).catch(() => []),
      deps.db.listDocs('schedules', idToken, 1000).catch(() => []),
      deps.db.listDocs('scheduleDrafts', idToken, 1000).catch(() => []),
      deps.db.listDocs('scheduleOverrides', idToken, 2500).catch(() => []),
      deps.db.listDocs('teacherAssignments', idToken, 2500).catch(() => []),
      deps.db.listDocs('teacherProfiles', idToken, 2500).catch(() => []),
      deps.db.listDocs('users', idToken, 2500).catch(() => []),
    ]);

    const deleteDocSafe = async (col: string, docId: string) => {
      await deps.db.deleteDoc(col, docId, idToken);
      summary.deletedDocumentsCount += 1;
    };

    // Track teachers associated with this subject before deleting bindings
    const affectedTeacherUids = new Set<string>();
    const affectedTeacherEmails = new Set<string>();
    const recordTeacherIdentity = (uid?: unknown, email?: unknown) => {
      const cleanUid = String(uid || '').trim();
      const cleanEmail = normalizeEmailKey(typeof email === 'string' ? email : '');
      if (cleanEmail && isMasterAdminEmailPolicy(cleanEmail)) return;
      if (cleanUid) affectedTeacherUids.add(cleanUid);
      if (cleanEmail) affectedTeacherEmails.add(cleanEmail);
    };

    recordTeacherIdentity(
      subjectDoc.teacherUid || subjectDoc.assignedTeacherUid || subjectDoc.assignedTeacherId,
      subjectDoc.teacherEmail || subjectDoc.assignedTeacherEmail
    );

    // 1. Subject invitations, redemptions, teacher-subject links, revocation history
    for (const inv of invitations) {
      if (inv.data?.subjectId === subjectId) {
        recordTeacherIdentity(inv.data?.teacherUid, inv.data?.teacherEmail);
        recordTeacherIdentity(inv.data?.claimedByUid, inv.data?.claimedByEmail);
        recordTeacherIdentity(inv.data?.reservedForUid, inv.data?.reservedForEmail);
        await deleteDocSafe('subjectInvitations', inv.id);
      }
    }

    const remainingSta: Array<{ id: string; data: Record<string, any> }> = [];
    for (const sta of subjectTeacherAssignments) {
      if (sta.data?.subjectId === subjectId) {
        recordTeacherIdentity(sta.data?.teacherUid, sta.data?.teacherEmail);
        await deleteDocSafe('subjectTeacherAssignments', sta.id);
      } else {
        remainingSta.push(sta);
      }
    }

    for (const red of redemptions) {
      if (red.data?.subjectId === subjectId) {
        recordTeacherIdentity(red.data?.teacherUid, red.data?.teacherEmail);
        await deleteDocSafe('invitationRedemptions', red.id);
      }
    }

    for (const rev of revocations) {
      if (rev.data?.subjectId === subjectId) {
        await deleteDocSafe('subjectRevocationHistory', rev.id);
      }
    }

    // 2. Assignments & their student submissions
    const deletedAssignmentIds = new Set<string>();
    for (const asg of assignments) {
      if (matchesSubjectRecord(asg.data, subjectId, subjectNameLower, subjectClassKey)) {
        deletedAssignmentIds.add(asg.id);
        await deleteDocSafe('assignments', asg.id);
      }
    }

    for (const sub of submissions) {
      if (
        deletedAssignmentIds.has(String(sub.data?.assignmentId || '')) ||
        matchesSubjectRecord(sub.data, subjectId, subjectNameLower, subjectClassKey)
      ) {
        await deleteDocSafe('submissions', sub.id);
      }
    }

    // 3. Course documents, notices, announcements
    for (const docItem of documents) {
      if (matchesSubjectRecord(docItem.data, subjectId, subjectNameLower, subjectClassKey)) {
        await deleteDocSafe('documents', docItem.id);
      }
    }

    for (const notice of notices) {
      if (matchesSubjectRecord(notice.data, subjectId, subjectNameLower, subjectClassKey)) {
        await deleteDocSafe('notices', notice.id);
      }
    }

    for (const ann of announcements) {
      if (matchesSubjectRecord(ann.data, subjectId, subjectNameLower, subjectClassKey)) {
        await deleteDocSafe('announcements', ann.id);
      }
    }

    // 4. Q&A threads + nested replies
    const deletedQuestionIds = new Set<string>();
    for (const q of questions) {
      if (matchesSubjectRecord(q.data, subjectId, subjectNameLower, subjectClassKey)) {
        deletedQuestionIds.add(q.id);
        const repliesPath = `subjectQuestions/${q.id}/replies`;
        const replies = await deps.db.listDocs(repliesPath, idToken, 1000).catch(() => []);
        for (const rep of replies) {
          await deleteDocSafe(repliesPath, rep.id);
        }
        await deleteDocSafe('subjectQuestions', q.id);
      }
    }

    // 5. Notifications pointing to this subject / deleted items
    for (const notif of notifications) {
      const targetSubjId = String(
        notif.data?.subjectId || notif.data?.actionTarget?.subjectId || ''
      ).trim();
      const sourceId = String(notif.data?.sourceId || '').trim();
      if (
        targetSubjId === subjectId ||
        (sourceId && (deletedAssignmentIds.has(sourceId) || deletedQuestionIds.has(sourceId) || sourceId === subjectId))
      ) {
        await deleteDocSafe('notifications', notif.id);
      }
    }

    // 6. Timetable slots inside schedules, scheduleDrafts, scheduleOverrides
    for (const colName of ['schedules', 'scheduleDrafts'] as const) {
      const list = colName === 'schedules' ? schedules : scheduleDrafts;
      for (const sch of list) {
        const items = Array.isArray(sch.data?.items) ? sch.data.items : [];
        if (items.length === 0) continue;
        const schClassKey = normalizeTargetClassKey(sch.data?.classId || sch.id);
        const keptItems = items.filter(
          (item: any) =>
            !matchesSubjectScheduleItem(item, subjectId, subjectNameLower, schClassKey, subjectClassKey)
        );
        if (keptItems.length !== items.length) {
          const updatedPayload = {
            ...sch.data,
            items: keptItems,
            activeDays: extractActiveDaysFromItems(keptItems),
            totalClasses: keptItems.length,
            updatedAt: new Date(getNowMs()).toISOString(),
          };
          await deps.db.setDoc(colName, sch.id, updatedPayload, idToken);
          summary.updatedDocumentsCount += 1;
        }
      }
    }

    for (const ov of scheduleOverrides) {
      if (
        ov.data?.subjectId === subjectId ||
        ov.data?.originalSubjectId === subjectId ||
        ov.data?.newSubjectId === subjectId
      ) {
        await deleteDocSafe('scheduleOverrides', ov.id);
      }
    }

    // 7. Determine remaining active subjects across remaining subjectTeacherAssignments and remaining subjects
    const remainingSubjects = allSubjects.filter(
      (s) => s.id !== subjectId && s.data?.isArchived !== true && s.data?.status !== 'Archived'
    );
    const remainingSubjectsById = new Map(remainingSubjects.map((s) => [s.id, s.data]));

    const buildRemainingForTeacher = (uid: string, email: string) => {
      const subjIds = new Set<string>();
      const classLabels = new Set<string>();

      for (const sta of remainingSta) {
        if (sta.data?.status !== 'active') continue;
        const staUid = String(sta.data?.teacherUid || '').trim();
        const staEmail = normalizeEmailKey(sta.data?.teacherEmail);
        if ((uid && staUid === uid) || (email && staEmail === email)) {
          const sId = String(sta.data?.subjectId || '').trim();
          if (sId && remainingSubjectsById.has(sId)) {
            subjIds.add(sId);
            const clsLabel = String(
              sta.data?.assignedClass || remainingSubjectsById.get(sId)?.assignedClass || ''
            ).trim();
            if (clsLabel) classLabels.add(clsLabel);
          }
        }
      }

      for (const s of remainingSubjects) {
        if (s.data?.status !== 'Assigned') continue;
        const sUid = String(s.data?.teacherUid || '').trim();
        const sEmail = normalizeEmailKey(s.data?.teacherEmail);
        if ((uid && sUid === uid) || (email && sEmail === email)) {
          subjIds.add(s.id);
          const clsLabel = String(s.data?.assignedClass || '').trim();
          if (clsLabel) classLabels.add(clsLabel);
        }
      }

      return {
        remainingSubjectIds: Array.from(subjIds),
        remainingClassLabels: Array.from(classLabels),
      };
    };

    // 8. Clean teacherAssignments docs
    for (const ta of teacherAssignments) {
      const taUid = String(ta.data?.uid || '').trim();
      const taEmail = normalizeEmailKey(ta.data?.email);
      const list = Array.isArray(ta.data?.assignedSubjects) ? ta.data.assignedSubjects : [];
      const hasThisSubject =
        list.includes(subjectId) ||
        (subjectName && list.some((s: unknown) => normalizeWhitespaceLower(String(s)) === subjectNameLower)) ||
        (taUid && affectedTeacherUids.has(taUid)) ||
        (taEmail && affectedTeacherEmails.has(taEmail));

      if (!hasThisSubject) continue;
      recordTeacherIdentity(taUid, taEmail);

      const { remainingSubjectIds, remainingClassLabels } = buildRemainingForTeacher(taUid, taEmail);
      const filteredExplicit = list.filter(
        (entry: unknown) =>
          String(entry) !== subjectId &&
          normalizeWhitespaceLower(String(entry)) !== subjectNameLower
      );
      const finalSubjects = remainingSubjectIds.length > 0 ? remainingSubjectIds : filteredExplicit;

      if (finalSubjects.length === 0) {
        await deleteDocSafe('teacherAssignments', ta.id);
      } else {
        await deps.db.setDoc(
          'teacherAssignments',
          ta.id,
          {
            ...ta.data,
            assignedSubjects: finalSubjects,
            assignedClasses: remainingClassLabels.length > 0 ? remainingClassLabels : (ta.data?.assignedClasses || []),
            assignedClass: remainingClassLabels[0] || ta.data?.assignedClass || '',
            updatedAt: new Date(getNowMs()).toISOString(),
          },
          idToken
        );
        summary.updatedDocumentsCount += 1;
      }
    }

    // 9. Clean or delete affected users (teachers & subject-registered users), unconditionally protecting Master Admin
    const removedTeacherUids = new Set<string>();
    for (const u of users) {
      if (isMasterAdminUserRecord(u.data, u.id)) {
        // Never delete Master Admin; only prune deleted subjectId from assignedSubjects if present
        const assigned = Array.isArray(u.data?.assignedSubjects) ? u.data.assignedSubjects : [];
        if (assigned.includes(subjectId)) {
          await deps.db.setDoc(
            'users',
            u.id,
            {
              ...u.data,
              assignedSubjects: assigned.filter((id: unknown) => id !== subjectId),
            },
            idToken
          );
          summary.updatedDocumentsCount += 1;
        }
        continue;
      }

      const uUid = String(u.data?.uid || u.id || '').trim();
      const uEmail = normalizeEmailKey(u.data?.email);
      const uAssignedSubjects = Array.isArray(u.data?.assignedSubjects) ? u.data.assignedSubjects : [];
      const uEnrolledSubjects = Array.isArray(u.data?.enrolledSubjects) ? u.data.enrolledSubjects : [];
      const uSubjectIds = Array.isArray(u.data?.subjectIds) ? u.data.subjectIds : [];
      const boundSubjectId = String(u.data?.subjectId || '').trim();

      const matchesTeacher =
        (uUid && affectedTeacherUids.has(uUid)) ||
        (uEmail && affectedTeacherEmails.has(uEmail)) ||
        uAssignedSubjects.includes(subjectId) ||
        (subjectName && uAssignedSubjects.some((x: unknown) => normalizeWhitespaceLower(String(x)) === subjectNameLower));

      const matchesDirectSubjectStudent =
        boundSubjectId === subjectId ||
        uEnrolledSubjects.includes(subjectId) ||
        uSubjectIds.includes(subjectId);

      if (!matchesTeacher && !matchesDirectSubjectStudent) continue;

      const role = String(u.data?.role || '').toLowerCase();
      const roles = Array.isArray(u.data?.roles)
        ? u.data.roles.map((r: unknown) => String(r).toLowerCase())
        : [];
      const isStudentOrCrAccount =
        role === 'student' ||
        role === 'cr' ||
        roles.includes('student') ||
        roles.includes('cr') ||
        u.data?.isCR === true;

      if (matchesTeacher) {
        const { remainingSubjectIds, remainingClassLabels } = buildRemainingForTeacher(uUid, uEmail);
        const filteredAssigned = uAssignedSubjects.filter(
          (entry: unknown) =>
            String(entry) !== subjectId &&
            normalizeWhitespaceLower(String(entry)) !== subjectNameLower
        );
        const finalAssigned = remainingSubjectIds.length > 0 ? remainingSubjectIds : filteredAssigned;

        if (finalAssigned.length > 0) {
          summary.preservedMultiSubjectTeacherIds.push(uUid || u.id);
          await deps.db.setDoc(
            'users',
            u.id,
            {
              ...u.data,
              assignedSubjects: finalAssigned,
              assignedClasses: remainingClassLabels.length > 0 ? remainingClassLabels : (u.data?.assignedClasses || []),
              updatedAt: new Date(getNowMs()).toISOString(),
            },
            idToken
          );
          summary.updatedDocumentsCount += 1;
          continue;
        }

        // Teacher has 0 remaining subjects
        if (!isStudentOrCrAccount) {
          await deleteDocSafe('users', u.id);
          summary.removedUserIds.push(uUid || u.id);
          if (uUid) {
            removedTeacherUids.add(uUid);
            authUidsToDelete.add(uUid);
          }
          continue;
        }
      }

      if (matchesDirectSubjectStudent) {
        const nextEnrolled = uEnrolledSubjects.filter((x: unknown) => String(x) !== subjectId);
        const nextSubjectIds = uSubjectIds.filter((x: unknown) => String(x) !== subjectId);
        const hasClassEnrollment = Boolean(String(u.data?.assignedClass || '').trim());

        if (!hasClassEnrollment && nextEnrolled.length === 0 && nextSubjectIds.length === 0) {
          await deleteDocSafe('users', u.id);
          summary.removedUserIds.push(uUid || u.id);
          if (uUid) authUidsToDelete.add(uUid);
        } else {
          await deps.db.setDoc(
            'users',
            u.id,
            {
              ...u.data,
              subjectId: boundSubjectId === subjectId ? null : u.data?.subjectId,
              enrolledSubjects: nextEnrolled,
              subjectIds: nextSubjectIds,
              updatedAt: new Date(getNowMs()).toISOString(),
            },
            idToken
          );
          summary.updatedDocumentsCount += 1;
        }
      }
    }

    // Delete orphaned teacherProfiles for teachers who now have 0 subjects
    for (const tp of teacherProfiles) {
      const tpUid = String(tp.data?.uid || tp.id || '').trim();
      const { remainingSubjectIds } = buildRemainingForTeacher(tpUid, '');
      if (
        (affectedTeacherUids.has(tpUid) || removedTeacherUids.has(tpUid)) &&
        remainingSubjectIds.length === 0
      ) {
        await deleteDocSafe('teacherProfiles', tp.id);
      }
    }

    // 9.5. Clean up subjectCatalog root entry if no other active offerings reference it
    const catalogSubjectId = String(subjectDoc.catalogSubjectId || '').trim();
    const cleanCode = (s: unknown) => String(s || '').trim().toUpperCase();
    const subjectCode = cleanCode(subjectDoc.code);
    const otherOfferings = allSubjects.filter((s) => s.id !== subjectId);
    const catalogStillUsed = otherOfferings.some((s) => {
      const data = s.data || {};
      return (
        (catalogSubjectId && String(data.catalogSubjectId || '').trim() === catalogSubjectId) ||
        (subjectCode && cleanCode(data.code) === subjectCode)
      );
    });

    if (!catalogStillUsed) {
      const catalogDocs = await deps.db.listDocs('subjectCatalog', idToken, 500).catch(() => []);
      for (const cat of catalogDocs) {
        if (
          (catalogSubjectId && cat.id === catalogSubjectId) ||
          (subjectCode && cleanCode(cat.data?.code) === subjectCode)
        ) {
          await deleteDocSafe('subjectCatalog', cat.id);
        }
      }
    }

    // 10. Finally permanently delete the subject document and sanitized public projection
    await deleteDocSafe('subjects', subjectId);
    await deleteDocSafe('publicSubjectOfferings', subjectId);
    summary.deletedSubjectIds.push(subjectId);
  }

  async function auditClassDependencies(
    classId: string,
    classDoc: Record<string, any>,
    idToken: string
  ): Promise<ClassDeletionAuditReport> {
    const className = String(classDoc.class || '').trim();
    const section = String(classDoc.section || '').trim();
    const classLabel = `${className} ${section}`.trim();
    const targetClassKey = normalizeTargetClassKey(classLabel || classId);

    const [
      subjects,
      users,
      attendanceSessions,
      schedules,
      scheduleDrafts,
      crAssignments,
      assignments,
      documents,
      notices,
      announcements,
      questions,
      students,
    ] = await Promise.all([
      deps.db.listDocs('subjects', idToken, 2500).catch(() => []),
      deps.db.listDocs('users', idToken, 2500).catch(() => []),
      deps.db.listDocs('attendanceSessions', idToken, 2500).catch(() => []),
      deps.db.listDocs('schedules', idToken, 1000).catch(() => []),
      deps.db.listDocs('scheduleDrafts', idToken, 1000).catch(() => []),
      deps.db.listDocs('crAssignments', idToken, 2500).catch(() => []),
      deps.db.listDocs('assignments', idToken, 2500).catch(() => []),
      deps.db.listDocs('documents', idToken, 2500).catch(() => []),
      deps.db.listDocs('notices', idToken, 2500).catch(() => []),
      deps.db.listDocs('announcements', idToken, 2500).catch(() => []),
      deps.db.listDocs('subjectQuestions', idToken, 2500).catch(() => []),
      deps.db.listDocs('students', idToken, 2500).catch(() => []),
    ]);

    const subjectsInClass = subjects.filter((s) =>
      matchesClassRecord(
        s.data?.assignedClass || s.data?.classId || `${s.data?.className || ''} ${s.data?.sectionName || ''}`,
        classId,
        targetClassKey
      )
    );
    const subjectIdsInClass = new Set(subjectsInClass.map((s) => s.id));

    const enrolledStudentsCount = users.filter((u) => {
      if (isMasterAdminUserRecord(u.data, u.id)) return false;
      if (u.data?.status === 'deleted' || u.data?.deleted === true) return false;
      return matchesClassRecord(u.data?.assignedClass || u.data?.classId, classId, targetClassKey);
    }).length;

    const attendanceSessionsCount = attendanceSessions.filter((a) =>
      matchesClassRecord(a.data?.classId || a.data?.assignedClass, classId, targetClassKey)
    ).length;

    const schedulesCount = [...schedules, ...scheduleDrafts].filter(
      (sch) =>
        matchesClassRecord(sch.data?.classId, classId, targetClassKey) ||
        matchesClassRecord(sch.id, classId, targetClassKey)
    ).length;

    const activeCRCount = crAssignments.filter(
      (cr) =>
        cr.data?.status === 'active' &&
        matchesClassRecord(cr.data?.assignedClass || cr.data?.classId, classId, targetClassKey)
    ).length;

    const assignmentsCount = assignments.filter(
      (a) =>
        subjectIdsInClass.has(String(a.data?.subjectId || '')) ||
        matchesClassRecord(a.data?.targetClass || a.data?.assignedClass || a.data?.classId, classId, targetClassKey)
    ).length;

    const documentsCount = documents.filter(
      (d) =>
        subjectIdsInClass.has(String(d.data?.subjectId || '')) ||
        matchesClassRecord(d.data?.targetClass || d.data?.assignedClass || d.data?.classId, classId, targetClassKey)
    ).length;

    const noticesCount = notices.filter(
      (n) =>
        subjectIdsInClass.has(String(n.data?.subjectId || '')) ||
        matchesClassRecord(n.data?.targetClass || n.data?.assignedClass || n.data?.classId, classId, targetClassKey)
    ).length;

    const announcementsCount = announcements.filter(
      (a) =>
        subjectIdsInClass.has(String(a.data?.targetSubjectId || a.data?.subjectId || '')) ||
        matchesClassRecord(a.data?.targetClass || a.data?.assignedClass || a.data?.classId, classId, targetClassKey)
    ).length;

    const questionsCount = questions.filter(
      (q) =>
        subjectIdsInClass.has(String(q.data?.subjectId || '')) ||
        matchesClassRecord(q.data?.targetClass || q.data?.assignedClass || q.data?.classId, classId, targetClassKey)
    ).length;

    const legacyStudentsCount = students.filter((st) =>
      matchesClassRecord(
        st.data?.assignedClass || st.data?.classId || `${st.data?.class || ''} ${st.data?.section || ''}`,
        classId,
        targetClassKey
      )
    ).length;

    const totalDependencies =
      subjectsInClass.length +
      enrolledStudentsCount +
      attendanceSessionsCount +
      schedulesCount +
      activeCRCount +
      assignmentsCount +
      documentsCount +
      noticesCount +
      announcementsCount +
      questionsCount +
      legacyStudentsCount;

    return {
      classId,
      className,
      section,
      classLabel,
      subjectsInClassCount: subjectsInClass.length,
      enrolledStudentsCount,
      attendanceSessionsCount,
      schedulesCount,
      activeCRCount,
      assignmentsCount,
      documentsCount,
      noticesCount,
      announcementsCount,
      questionsCount,
      legacyStudentsCount,
      totalDependencies,
      hasDependencies: totalDependencies > 0,
    };
  }

  async function executeClassCascadePurge(
    classId: string,
    classDoc: Record<string, any>,
    idToken: string,
    summary: AcademicDeletionSummary,
    authUidsToDelete: Set<string>
  ): Promise<void> {
    const className = String(classDoc.class || '').trim();
    const section = String(classDoc.section || '').trim();
    const classLabel = `${className} ${section}`.trim();
    const targetClassKey = normalizeTargetClassKey(classLabel || classId);

    const deleteDocSafe = async (col: string, docId: string) => {
      await deps.db.deleteDoc(col, docId, idToken);
      summary.deletedDocumentsCount += 1;
    };

    // 1. Cascade delete EVERY subject scoped to this class first
    const allSubjects = await deps.db.listDocs('subjects', idToken, 2500).catch(() => []);
    for (const subj of allSubjects) {
      const subjClass = String(
        subj.data?.assignedClass ||
          subj.data?.classId ||
          `${subj.data?.className || ''} ${subj.data?.sectionName || ''}`
      ).trim();
      if (subjClass && matchesClassRecord(subjClass, classId, targetClassKey)) {
        await executeSubjectCascadePurge(subj.id, subj.data, idToken, summary, authUidsToDelete);
      }
    }

    // 2. Fetch all class-scoped collections in parallel
    const [
      crAssignments,
      attendanceSessions,
      schedules,
      scheduleDrafts,
      scheduleOverrides,
      scheduleHistory,
      assignments,
      submissions,
      documents,
      notices,
      announcements,
      questions,
      notifications,
      students,
      users,
    ] = await Promise.all([
      deps.db.listDocs('crAssignments', idToken, 2500).catch(() => []),
      deps.db.listDocs('attendanceSessions', idToken, 2500).catch(() => []),
      deps.db.listDocs('schedules', idToken, 1000).catch(() => []),
      deps.db.listDocs('scheduleDrafts', idToken, 1000).catch(() => []),
      deps.db.listDocs('scheduleOverrides', idToken, 2500).catch(() => []),
      deps.db.listDocs('scheduleHistory', idToken, 2500).catch(() => []),
      deps.db.listDocs('assignments', idToken, 2500).catch(() => []),
      deps.db.listDocs('submissions', idToken, 2500).catch(() => []),
      deps.db.listDocs('documents', idToken, 2500).catch(() => []),
      deps.db.listDocs('notices', idToken, 2500).catch(() => []),
      deps.db.listDocs('announcements', idToken, 2500).catch(() => []),
      deps.db.listDocs('subjectQuestions', idToken, 2500).catch(() => []),
      deps.db.listDocs('notifications', idToken, 2500).catch(() => []),
      deps.db.listDocs('students', idToken, 2500).catch(() => []),
      deps.db.listDocs('users', idToken, 2500).catch(() => []),
    ]);

    for (const cr of crAssignments) {
      if (matchesClassRecord(cr.data?.assignedClass || cr.data?.classId, classId, targetClassKey)) {
        await deleteDocSafe('crAssignments', cr.id);
      }
    }

    for (const att of attendanceSessions) {
      if (matchesClassRecord(att.data?.classId || att.data?.assignedClass, classId, targetClassKey)) {
        await deleteDocSafe('attendanceSessions', att.id);
      }
    }

    const deletedScheduleIds = new Set<string>();
    for (const sch of schedules) {
      if (
        matchesClassRecord(sch.data?.classId, classId, targetClassKey) ||
        matchesClassRecord(sch.id, classId, targetClassKey)
      ) {
        deletedScheduleIds.add(sch.id);
        await deleteDocSafe('schedules', sch.id);
      }
    }

    for (const draft of scheduleDrafts) {
      if (
        matchesClassRecord(draft.data?.classId, classId, targetClassKey) ||
        matchesClassRecord(draft.id, classId, targetClassKey)
      ) {
        await deleteDocSafe('scheduleDrafts', draft.id);
      }
    }

    for (const ov of scheduleOverrides) {
      if (
        matchesClassRecord(ov.data?.classId || ov.data?.assignedClass || ov.data?.targetClass, classId, targetClassKey) ||
        deletedScheduleIds.has(String(ov.data?.scheduleId || ''))
      ) {
        await deleteDocSafe('scheduleOverrides', ov.id);
      }
    }

    for (const hist of scheduleHistory) {
      if (
        matchesClassRecord(hist.data?.classId, classId, targetClassKey) ||
        deletedScheduleIds.has(String(hist.data?.scheduleId || ''))
      ) {
        await deleteDocSafe('scheduleHistory', hist.id);
      }
    }

    const deletedAssignmentIds = new Set<string>();
    for (const asg of assignments) {
      if (matchesClassRecord(asg.data?.targetClass || asg.data?.assignedClass || asg.data?.classId, classId, targetClassKey)) {
        deletedAssignmentIds.add(asg.id);
        await deleteDocSafe('assignments', asg.id);
      }
    }

    for (const sub of submissions) {
      if (
        deletedAssignmentIds.has(String(sub.data?.assignmentId || '')) ||
        matchesClassRecord(sub.data?.targetClass || sub.data?.assignedClass || sub.data?.classId, classId, targetClassKey)
      ) {
        await deleteDocSafe('submissions', sub.id);
      }
    }

    for (const docItem of documents) {
      if (matchesClassRecord(docItem.data?.targetClass || docItem.data?.assignedClass || docItem.data?.classId, classId, targetClassKey)) {
        await deleteDocSafe('documents', docItem.id);
      }
    }

    for (const notice of notices) {
      if (matchesClassRecord(notice.data?.targetClass || notice.data?.assignedClass || notice.data?.classId, classId, targetClassKey)) {
        await deleteDocSafe('notices', notice.id);
      }
    }

    for (const ann of announcements) {
      if (matchesClassRecord(ann.data?.targetClass || ann.data?.assignedClass || ann.data?.classId, classId, targetClassKey)) {
        await deleteDocSafe('announcements', ann.id);
      }
    }

    for (const q of questions) {
      if (matchesClassRecord(q.data?.targetClass || q.data?.assignedClass || q.data?.classId, classId, targetClassKey)) {
        const repliesPath = `subjectQuestions/${q.id}/replies`;
        const replies = await deps.db.listDocs(repliesPath, idToken, 1000).catch(() => []);
        for (const rep of replies) {
          await deleteDocSafe(repliesPath, rep.id);
        }
        await deleteDocSafe('subjectQuestions', q.id);
      }
    }

    for (const st of students) {
      const stClass = st.data?.assignedClass || st.data?.classId || `${st.data?.class || ''} ${st.data?.section || ''}`;
      if (matchesClassRecord(stClass, classId, targetClassKey)) {
        await deleteDocSafe('students', st.id);
      }
    }

    // 3. Delete enrolled student & CR user profiles in this class (protecting Master Admin & multi-class teachers)
    const removedUids = new Set<string>();
    const removedEmails = new Set<string>();
    for (const u of users) {
      if (isMasterAdminUserRecord(u.data, u.id)) {
        continue;
      }
      const userMatchesClass = matchesClassRecord(
        u.data?.assignedClass || u.data?.classId,
        classId,
        targetClassKey
      );
      if (!userMatchesClass) continue;

      const uUid = String(u.data?.uid || u.id || '').trim();
      const uEmail = normalizeEmailKey(u.data?.email);
      const role = String(u.data?.role || '').toLowerCase();
      const remainingSubjects = Array.isArray(u.data?.assignedSubjects) ? u.data.assignedSubjects : [];

      if (role === 'teacher' && remainingSubjects.length > 0) {
        const nextClasses = (Array.isArray(u.data?.assignedClasses) ? u.data.assignedClasses : []).filter(
          (c: unknown) => !matchesClassRecord(String(c || ''), classId, targetClassKey)
        );
        await deps.db.setDoc(
          'users',
          u.id,
          {
            ...u.data,
            assignedClass: nextClasses[0] || '',
            assignedClasses: nextClasses,
            updatedAt: new Date(getNowMs()).toISOString(),
          },
          idToken
        );
        summary.updatedDocumentsCount += 1;
        summary.preservedMultiSubjectTeacherIds.push(uUid || u.id);
        continue;
      }

      await deleteDocSafe('users', u.id);
      summary.removedUserIds.push(uUid || u.id);
      if (uUid) {
        removedUids.add(uUid);
        authUidsToDelete.add(uUid);
      }
      if (uEmail) {
        removedEmails.add(uEmail);
      }
    }

    for (const notif of notifications) {
      const matchesClass = matchesClassRecord(
        notif.data?.targetClass || notif.data?.assignedClass || notif.data?.classId,
        classId,
        targetClassKey
      );
      const recipientUid = String(notif.data?.recipientUid || '').trim();
      const recipientEmail = normalizeEmailKey(notif.data?.recipientEmail);
      if (
        matchesClass ||
        (recipientUid && removedUids.has(recipientUid)) ||
        (recipientEmail && removedEmails.has(recipientEmail))
      ) {
        await deleteDocSafe('notifications', notif.id);
      }
    }

    // 4. Finally delete the class document itself
    await deleteDocSafe('classes', classId);
    await deleteDocSafe('publicSections', classId);
  }

  // 1. Audit Subject Cascade Impact (Read-Only, Master Admin Only)
  router.post('/audit-subject', async (req: Request, res: Response) => {
    const caller = await requireMasterAdmin(req, res);
    if (!caller) return;

    const subjectId = String(req.body?.subjectId || '').trim();
    if (!subjectId) {
      res.status(400).json({ error: 'subjectId is required.', code: 'MISSING_SUBJECT_ID' });
      return;
    }

    const subjectDoc = await deps.db.getDoc('subjects', subjectId, caller.idToken).catch(() => null);
    if (!subjectDoc) {
      res.status(404).json({ error: 'Subject not found in database.', code: 'SUBJECT_NOT_FOUND' });
      return;
    }

    const report = await auditSubjectDependencies(subjectId, subjectDoc, caller.idToken);
    res.json(report);
  });

  // 2. Permanently Delete Subject & Full Cascade (Dual Security Gate: Typed Name + Fresh Re-Auth)
  router.post('/delete-subject', async (req: Request, res: Response) => {
    const caller = await requireMasterAdmin(req, res);
    if (!caller) return;
    if (!requireRecentReauth(caller, res)) return;

    const subjectId = String(req.body?.subjectId || '').trim();
    const confirmName = String(req.body?.confirmName || '').trim();

    if (!subjectId) {
      res.status(400).json({ error: 'subjectId is required.', code: 'MISSING_SUBJECT_ID' });
      return;
    }

    const subjectDoc = await deps.db.getDoc('subjects', subjectId, caller.idToken).catch(() => null);
    if (!subjectDoc) {
      res.status(404).json({ error: 'Subject not found in database.', code: 'SUBJECT_NOT_FOUND' });
      return;
    }

    const expectedName = String(subjectDoc.name || '').trim();
    if (!confirmName || normalizeWhitespaceLower(confirmName) !== normalizeWhitespaceLower(expectedName)) {
      res.status(400).json({
        error: `Confirmation name mismatch. Please type "${expectedName}" exactly.`,
        code: 'CONFIRMATION_MISMATCH',
      });
      return;
    }

    const summary: AcademicDeletionSummary = {
      deletedDocumentsCount: 0,
      updatedDocumentsCount: 0,
      removedUserIds: [],
      preservedMultiSubjectTeacherIds: [],
      deletedSubjectIds: [],
      authUsersDeletedCount: 0,
      authCleanupWarnings: [],
    };
    const authUidsToDelete = new Set<string>();

    try {
      await executeSubjectCascadePurge(subjectId, subjectDoc, caller.idToken, summary, authUidsToDelete);
      await tryDeleteAuthUsers(authUidsToDelete, summary);
      await rebuildUserStatsAggregate(deps.db, caller.idToken, getNowMs());

      await deps.db
        .addDoc(
          'auditLogs',
          {
            action: 'Subject Permanently Deleted',
            performedBy: caller.email,
            performedByUid: caller.uid,
            details: `Permanently deleted subject "${expectedName}" (${subjectDoc.code || subjectId}) and purged ${summary.deletedDocumentsCount} linked records (${summary.removedUserIds.length} user account(s) removed).`,
            timestamp: new Date(getNowMs()).toISOString(),
            category: 'academic',
            status: 'warning',
          },
          caller.idToken
        )
        .catch(() => {});

      if (deps.onAcademicStructureDeleted) {
        const directTeacherUid = String(subjectDoc.teacherUid || subjectDoc.assignedTeacherId || '').trim();
        await Promise.resolve(
          deps.onAcademicStructureDeleted({
            type: 'subject',
            classId: String(subjectDoc.classId || '') || null,
            sectionId: String(subjectDoc.sectionId || '') || null,
            assignedClass: String(subjectDoc.assignedClass || '') || null,
            affectedTeacherUids: Array.from(
              new Set([...summary.preservedMultiSubjectTeacherIds, ...(directTeacherUid ? [directTeacherUid] : [])])
            ),
            idToken: caller.idToken,
          })
        ).catch(() => {});
      }

      res.json({
        success: true,
        isArchived: false,
        isPermanentlyDeleted: true,
        subjectId,
        subjectName: expectedName,
        ...summary,
      });
    } catch (err: any) {
      sendSanitizedApiError({
        res,
        err,
        scope: 'academic_deletion.delete_subject',
        fallbackCode: 'SUBJECT_DELETE_FAILED',
        fallbackMessage: 'Failed to permanently delete subject cascade.',
      });
    }
  });

  // 2b. Safe Dependency-Aware Subject Removal / Archive (Master Admin Only)
  // Checks active teacher assignments, invitations, and historical academic records first:
  // - Blocks if an active teacher is currently assigned (revoke teacher first).
  // - Revokes active unclaimed invitations and archives non-destructively whenever any
  //   invitation or historical dependency exists (never deletes academic records or other subjects).
  // - Allows clean single-document deletion ONLY when zero dependencies and zero invitations exist.
  router.post('/safe-remove-subject', async (req: Request, res: Response) => {
    const caller = await requireMasterAdmin(req, res);
    if (!caller) return;

    const subjectId = String(req.body?.subjectId || '').trim();
    const rawMode = String(req.body?.mode || 'auto').trim().toLowerCase();
    const mode: 'auto' | 'archive' | 'delete' =
      rawMode === 'archive' || rawMode === 'delete' ? rawMode : 'auto';
    const cleanReason =
      String(req.body?.reason || '').trim() ||
      'Removed from active Faculty Subject Invitations by Master Administrator';

    if (!subjectId) {
      res.status(400).json({ error: 'subjectId is required.', code: 'MISSING_SUBJECT_ID' });
      return;
    }

    const subjectDoc = await deps.db.getDoc('subjects', subjectId, caller.idToken).catch(() => null);
    if (!subjectDoc) {
      res.status(404).json({ error: 'Subject not found in database.', code: 'SUBJECT_NOT_FOUND' });
      return;
    }

    const subjectName = String(subjectDoc.name || 'Subject').trim();
    const subjectCode = String(subjectDoc.code || '').trim();
    const audit = await auditSubjectDependencies(subjectId, subjectDoc, caller.idToken);

    if (audit.isAlreadyArchived) {
      res.json({
        success: true,
        alreadyArchived: true,
        actionTaken: 'archived',
        isArchived: true,
        isPermanentlyDeleted: false,
        subjectId,
        subjectName,
        subjectCode,
        revokedInvitationIds: [],
        audit,
      });
      return;
    }

    if (audit.hasActiveTeacher) {
      res.status(409).json({
        error:
          'Cannot delete or archive a subject while an active teacher is assigned. Revoke the active teacher assignment first to preserve academic integrity.',
        code: 'ACTIVE_TEACHER_ASSIGNED',
        audit,
      });
      return;
    }

    const mustArchive = audit.hasHistoricalDependencies || audit.invitationsCount > 0;
    if (mode === 'delete' && mustArchive) {
      res.status(409).json({
        error:
          'This subject has existing invitations or historical records and cannot be destructively deleted. Archive it instead to revoke active invitations while preserving historical integrity.',
        code: 'DEPENDENCIES_EXIST',
        audit,
      });
      return;
    }

    const action: 'archive' | 'delete' = mode === 'archive' || mustArchive ? 'archive' : 'delete';
    const nowIso = new Date(getNowMs()).toISOString();

    try {
      if (action === 'archive') {
        const allInvitations = await deps.db.listDocs('subjectInvitations', caller.idToken, 2500).catch(() => []);
        const revokedInvitationIds: string[] = [];

        for (const inv of allInvitations) {
          if (String(inv.data?.subjectId || '').trim() !== subjectId) continue;
          const invStatus = String(inv.data?.status || '').trim().toLowerCase();
          if (invStatus === 'revoked' || invStatus === 'claimed') continue;

          await deps.db.setDoc(
            'subjectInvitations',
            inv.id,
            {
              ...inv.data,
              status: 'revoked',
              revokedAt: nowIso,
              revokedBy: caller.email,
              revokedByUid: caller.uid,
              revocationReason: cleanReason,
              updatedAt: nowIso,
            },
            caller.idToken
          );
          revokedInvitationIds.push(inv.id);
        }

        await deps.db.setDoc(
          'subjects',
          subjectId,
          {
            ...subjectDoc,
            status: 'Archived',
            offeringStatus: 'archived',
            isArchived: true,
            isActive: false,
            archivedAt: nowIso,
            archivedBy: caller.email,
            archivedByUid: caller.uid,
            archiveReason: cleanReason,
            invitationStatus:
              revokedInvitationIds.length > 0 ? 'revoked' : (subjectDoc.invitationStatus ?? null),
            updatedAt: nowIso,
          },
          caller.idToken
        );
        await deps.db.setDoc(
          'publicSubjectOfferings',
          subjectId,
          {
            id: subjectId,
            name: subjectName,
            code: subjectCode || '',
            assignedTeacher: subjectDoc.assignedTeacher || null,
            teacherUid: subjectDoc.teacherUid || null,
            status: 'Archived',
            offeringStatus: 'archived',
            isArchived: true,
            isActive: false,
            updatedAt: nowIso,
          },
          caller.idToken
        );

        await deps.db
          .addDoc(
            'auditLogs',
            {
              action: 'Subject Safely Archived',
              performedBy: caller.email,
              performedByUid: caller.uid,
              details: `Archived subject "${subjectName}" (${subjectCode || subjectId})${
                audit.isLegacySubject ? ' [Legacy Unassigned Subject]' : ''
              }. Revoked ${revokedInvitationIds.length} active invitation(s). Reason: ${cleanReason}`,
              timestamp: nowIso,
              category: 'academic',
              status: 'info',
            },
            caller.idToken
          )
          .catch(() => {});

        res.json({
          success: true,
          alreadyArchived: false,
          actionTaken: 'archived',
          isArchived: true,
          isPermanentlyDeleted: false,
          subjectId,
          subjectName,
          subjectCode,
          revokedInvitationIds,
          audit,
        });
        return;
      }

      // Clean single-document delete: strictly zero dependencies and zero invitations
      await deps.db.deleteDoc('subjects', subjectId, caller.idToken);
      await deps.db
        .deleteDoc('publicSubjectOfferings', subjectId, caller.idToken)
        .catch((err: any) => {
          const msg = String(err?.message || '').toLowerCase();
          if (err?.status !== 404 && !msg.includes('not found') && !msg.includes('not_found')) {
            throw err;
          }
        });

      await deps.db
        .addDoc(
          'auditLogs',
          {
            action: 'Subject Safely Deleted',
            performedBy: caller.email,
            performedByUid: caller.uid,
            details: `Deleted unused subject "${subjectName}" (${subjectCode || subjectId}) with zero invitations or academic dependencies. Reason: ${cleanReason}`,
            timestamp: nowIso,
            category: 'academic',
            status: 'warning',
          },
          caller.idToken
        )
        .catch(() => {});

      res.json({
        success: true,
        alreadyArchived: false,
        actionTaken: 'deleted',
        isArchived: false,
        isPermanentlyDeleted: true,
        subjectId,
        subjectName,
        subjectCode,
        revokedInvitationIds: [],
        audit,
      });
    } catch (err: any) {
      sendSanitizedApiError({
        res,
        err,
        scope: 'academic_deletion.safe_remove_subject',
        fallbackCode: 'SUBJECT_SAFE_REMOVE_FAILED',
        fallbackMessage: 'Failed to remove or archive subject.',
      });
    }
  });

  // 3. Audit Class/Section Cascade Impact (Read-Only, Master Admin Only)
  router.post('/audit-class', async (req: Request, res: Response) => {
    const caller = await requireMasterAdmin(req, res);
    if (!caller) return;

    const classId = String(req.body?.classId || '').trim();
    if (!classId) {
      res.status(400).json({ error: 'classId is required.', code: 'MISSING_CLASS_ID' });
      return;
    }

    const classDoc = await deps.db.getDoc('classes', classId, caller.idToken).catch(() => null);
    if (!classDoc) {
      res.status(404).json({ error: 'Class/Section not found in database.', code: 'CLASS_NOT_FOUND' });
      return;
    }

    const report = await auditClassDependencies(classId, classDoc, caller.idToken);
    res.json(report);
  });

  // 4. Permanently Delete Class/Section & Full Cascade (Dual Security Gate: Typed Name + Fresh Re-Auth)
  router.post('/delete-class', async (req: Request, res: Response) => {
    const caller = await requireMasterAdmin(req, res);
    if (!caller) return;
    if (!requireRecentReauth(caller, res)) return;

    const classId = String(req.body?.classId || '').trim();
    const confirmName = String(req.body?.confirmName || '').trim();

    if (!classId) {
      res.status(400).json({ error: 'classId is required.', code: 'MISSING_CLASS_ID' });
      return;
    }

    const classDoc = await deps.db.getDoc('classes', classId, caller.idToken).catch(() => null);
    if (!classDoc) {
      res.status(404).json({ error: 'Class/Section not found in database.', code: 'CLASS_NOT_FOUND' });
      return;
    }

    const expectedLabel = `${String(classDoc.class || '').trim()} ${String(classDoc.section || '').trim()}`.trim();
    if (!confirmName || normalizeWhitespaceLower(confirmName) !== normalizeWhitespaceLower(expectedLabel)) {
      res.status(400).json({
        error: `Confirmation name mismatch. Please type "${expectedLabel}" exactly.`,
        code: 'CONFIRMATION_MISMATCH',
      });
      return;
    }

    const summary: AcademicDeletionSummary = {
      deletedDocumentsCount: 0,
      updatedDocumentsCount: 0,
      removedUserIds: [],
      preservedMultiSubjectTeacherIds: [],
      deletedSubjectIds: [],
      authUsersDeletedCount: 0,
      authCleanupWarnings: [],
    };
    const authUidsToDelete = new Set<string>();

    try {
      await executeClassCascadePurge(classId, classDoc, caller.idToken, summary, authUidsToDelete);
      await tryDeleteAuthUsers(authUidsToDelete, summary);
      await rebuildUserStatsAggregate(deps.db, caller.idToken, getNowMs());

      await deps.db
        .addDoc(
          'auditLogs',
          {
            action: 'Class Section Permanently Deleted',
            performedBy: caller.email,
            performedByUid: caller.uid,
            details: `Permanently deleted class "${expectedLabel}" (${classId}) with ${summary.deletedSubjectIds.length} class subject(s), ${summary.removedUserIds.length} user(s), and ${summary.deletedDocumentsCount} total record(s).`,
            timestamp: new Date(getNowMs()).toISOString(),
            category: 'academic',
            status: 'warning',
          },
          caller.idToken
        )
        .catch(() => {});

      if (deps.onAcademicStructureDeleted) {
        await Promise.resolve(
          deps.onAcademicStructureDeleted({
            type: 'class',
            classId,
            assignedClass: expectedLabel,
            affectedTeacherUids: summary.preservedMultiSubjectTeacherIds,
            idToken: caller.idToken,
          })
        ).catch(() => {});
      }

      res.json({
        success: true,
        isArchived: false,
        isPermanentlyDeleted: true,
        classId,
        classLabel: expectedLabel,
        ...summary,
      });
    } catch (err: any) {
      sendSanitizedApiError({
        res,
        err,
        scope: 'academic_deletion.delete_class',
        fallbackCode: 'CLASS_DELETE_FAILED',
        fallbackMessage: 'Failed to permanently delete class cascade.',
      });
    }
  });

  // Helper: Purge a single hierarchical section and all linked offerings, enrollments, CRs, and records
  async function executeHierarchicalSectionCascadePurge(
    sectionId: string,
    sectionDoc: Record<string, any>,
    idToken: string,
    summary: AcademicDeletionSummary,
    authUidsToDelete: Set<string>
  ): Promise<void> {
    const deleteDocSafe = async (collection: string, docId: string) => {
      try {
        await deps.db.deleteDoc(collection, docId, idToken);
        summary.deletedDocumentsCount += 1;
      } catch {
        // Ignore already-deleted records
      }
    };

    const className = String(sectionDoc.className || '').trim();
    const sectionName = String(sectionDoc.name || '').trim();
    const sectionLabel = String(sectionDoc.label || `${className} ${sectionName}`).trim();
    const sectionKeys = new Set(
      [
        normalizeClassKey(sectionLabel),
        normalizeClassKey(`${className} ${sectionName}`),
        normalizeClassKey(`${className} - Sec-${sectionName}`),
        normalizeClassKey(`${className} Section ${sectionName}`),
      ].filter(Boolean)
    );

    const matchesSection = (rawVal: unknown, docSectionId?: unknown): boolean => {
      if (docSectionId && String(docSectionId).trim() === sectionId) return true;
      const key = normalizeClassKey(String(rawVal || ''));
      return Boolean(key && sectionKeys.has(key));
    };

    // 1. Cascade all subject offerings belonging to this section
    const allSubjects = await deps.db.listDocs('subjects', idToken, 2000).catch(() => []);
    for (const s of allSubjects) {
      if (matchesSection(s.data?.assignedClass, s.data?.sectionId)) {
        await executeSubjectCascadePurge(s.id, s.data, idToken, summary, authUidsToDelete);
      }
    }

    // 2. Fetch linked operational collections
    const [
      enrollments,
      crAssignments,
      attendanceSessions,
      schedules,
      scheduleDrafts,
      scheduleOverrides,
      scheduleHistory,
      legacyClasses,
      users,
      notifications,
    ] = await Promise.all([
      deps.db.listDocs('studentEnrollments', idToken, 2500).catch(() => []),
      deps.db.listDocs('crAssignments', idToken, 1000).catch(() => []),
      deps.db.listDocs('attendanceSessions', idToken, 2500).catch(() => []),
      deps.db.listDocs('schedules', idToken, 1000).catch(() => []),
      deps.db.listDocs('scheduleDrafts', idToken, 1000).catch(() => []),
      deps.db.listDocs('scheduleOverrides', idToken, 1000).catch(() => []),
      deps.db.listDocs('scheduleHistory', idToken, 1000).catch(() => []),
      deps.db.listDocs('classes', idToken, 1000).catch(() => []),
      deps.db.listDocs('users', idToken, 2500).catch(() => []),
      deps.db.listDocs('notifications', idToken, 2500).catch(() => []),
    ]);

    const enrolledStudentUids = new Set<string>();
    for (const enr of enrollments) {
      if (matchesSection(enr.data?.assignedClass, enr.data?.sectionId)) {
        const stUid = String(enr.data?.studentUid || '').trim();
        if (stUid) enrolledStudentUids.add(stUid);
        await deleteDocSafe('studentEnrollments', enr.id);
      }
    }

    for (const cr of crAssignments) {
      if (matchesSection(cr.data?.assignedClass || cr.data?.classId, cr.data?.sectionId)) {
        await deleteDocSafe('crAssignments', cr.id);
      }
    }

    for (const att of attendanceSessions) {
      if (matchesSection(att.data?.classId || att.data?.assignedClass, att.data?.sectionId)) {
        await deleteDocSafe('attendanceSessions', att.id);
      }
    }

    for (const sch of schedules) {
      if (matchesSection(sch.data?.classId || sch.id, sch.data?.sectionId)) {
        await deleteDocSafe('schedules', sch.id);
      }
    }

    for (const draft of scheduleDrafts) {
      if (matchesSection(draft.data?.classId || draft.id, draft.data?.sectionId)) {
        await deleteDocSafe('scheduleDrafts', draft.id);
      }
    }

    for (const ov of scheduleOverrides) {
      if (matchesSection(ov.data?.classId || ov.data?.assignedClass, ov.data?.sectionId)) {
        await deleteDocSafe('scheduleOverrides', ov.id);
      }
    }

    for (const hist of scheduleHistory) {
      if (matchesSection(hist.data?.classId, hist.data?.sectionId)) {
        await deleteDocSafe('scheduleHistory', hist.id);
      }
    }

    for (const lc of legacyClasses) {
      const lcLabel = `${String(lc.data?.class || '').trim()} ${String(lc.data?.section || '').trim()}`.trim();
      if (matchesSection(lcLabel, lc.data?.sectionId)) {
        await deleteDocSafe('classes', lc.id);
      }
    }

    // 3. Remove enrolled students/CRs scoped to this section (protect Master Admin & multi-subject teachers)
    const removedUids = new Set<string>();
    const removedEmails = new Set<string>();
    for (const u of users) {
      if (isMasterAdminUserRecord(u.data, u.id)) continue;
      const uUid = String(u.data?.uid || u.id || '').trim();
      const matchesUser =
        enrolledStudentUids.has(uUid) ||
        matchesSection(u.data?.assignedClass, u.data?.sectionId);
      if (!matchesUser) continue;

      const role = String(u.data?.role || '').toLowerCase();
      const remainingSubjects = Array.isArray(u.data?.assignedSubjects) ? u.data?.assignedSubjects : [];
      if (role === 'teacher' && remainingSubjects.length > 0) {
        const nextClasses = (Array.isArray(u.data?.assignedClasses) ? u.data?.assignedClasses : []).filter(
          (c: unknown) => !matchesSection(c)
        );
        await deps.db.setDoc(
          'users',
          u.id,
          {
            ...u.data,
            assignedClass: nextClasses[0] || '',
            assignedClasses: nextClasses,
            updatedAt: new Date(getNowMs()).toISOString(),
          },
          idToken
        );
        summary.updatedDocumentsCount += 1;
        summary.preservedMultiSubjectTeacherIds.push(uUid || u.id);
        continue;
      }

      await deleteDocSafe('users', u.id);
      summary.removedUserIds.push(uUid || u.id);
      if (uUid) {
        removedUids.add(uUid);
        authUidsToDelete.add(uUid);
      }
      const uEmail = normalizeEmailKey(u.data?.email);
      if (uEmail) removedEmails.add(uEmail);
    }

    for (const notif of notifications) {
      const recipientUid = String(notif.data?.recipientUid || '').trim();
      const recipientEmail = normalizeEmailKey(notif.data?.recipientEmail);
      if (
        matchesSection(notif.data?.targetClass || notif.data?.assignedClass, notif.data?.sectionId) ||
        (recipientUid && removedUids.has(recipientUid)) ||
        (recipientEmail && removedEmails.has(recipientEmail))
      ) {
        await deleteDocSafe('notifications', notif.id);
      }
    }

    // 4. Delete the section document and sanitized public projection
    await deleteDocSafe('sections', sectionId);
    await deleteDocSafe('publicSections', sectionId);
  }

  // 5. Audit Hierarchical Section Cascade Impact
  router.post('/audit-section', async (req: Request, res: Response) => {
    const caller = await requireMasterAdmin(req, res);
    if (!caller) return;

    const sectionId = String(req.body?.sectionId || '').trim();
    if (!sectionId) {
      res.status(400).json({ error: 'sectionId is required.', code: 'MISSING_SECTION_ID' });
      return;
    }

    const sectionDoc = await deps.db.getDoc('sections', sectionId, caller.idToken).catch(() => null);
    if (!sectionDoc) {
      res.status(404).json({ error: 'Section not found in database.', code: 'SECTION_NOT_FOUND' });
      return;
    }

    const [subjects, enrollments, crAssignments, grAssignments] = await Promise.all([
      deps.db.listDocs('subjects', caller.idToken, 2000).catch(() => []),
      deps.db.listDocs('studentEnrollments', caller.idToken, 2500).catch(() => []),
      deps.db.listDocs('crAssignments', caller.idToken, 1000).catch(() => []),
      deps.db.listDocs('grAssignments', caller.idToken, 1000).catch(() => []),
    ]);

    const subjectsCount = subjects.filter((s) => String(s.data?.sectionId || '') === sectionId).length;
    const enrollmentsCount = enrollments.filter(
      (e) => String(e.data?.sectionId || '') === sectionId && e.data?.status === 'active'
    ).length;
    const activeCRCount = crAssignments.filter(
      (c) => String(c.data?.sectionId || '') === sectionId && c.data?.status === 'active'
    ).length;
    const activeGRCount = grAssignments.filter(
      (g) => String(g.data?.sectionId || '') === sectionId && g.data?.status === 'active'
    ).length;
    const totalDependencies = subjectsCount + enrollmentsCount + activeCRCount + activeGRCount;

    res.json({
      sectionId,
      classId: String(sectionDoc.classId || ''),
      className: String(sectionDoc.className || ''),
      sectionName: String(sectionDoc.name || ''),
      label: String(sectionDoc.label || `${sectionDoc.className || ''} ${sectionDoc.name || ''}`).trim(),
      subjectsCount,
      enrollmentsCount,
      activeCRCount,
      activeGRCount,
      totalDependencies,
      hasDependencies: totalDependencies > 0,
    });
  });

  // 6. Permanently Delete Hierarchical Section & Cascade
  router.post('/delete-section', async (req: Request, res: Response) => {
    const caller = await requireMasterAdmin(req, res);
    if (!caller) return;
    if (!requireRecentReauth(caller, res)) return;

    const sectionId = String(req.body?.sectionId || '').trim();
    const confirmName = String(req.body?.confirmName || '').trim();
    if (!sectionId) {
      res.status(400).json({ error: 'sectionId is required.', code: 'MISSING_SECTION_ID' });
      return;
    }

    const sectionDoc = await deps.db.getDoc('sections', sectionId, caller.idToken).catch(() => null);
    if (!sectionDoc) {
      res.status(404).json({ error: 'Section not found in database.', code: 'SECTION_NOT_FOUND' });
      return;
    }

    const expectedLabel = String(
      sectionDoc.label || `${sectionDoc.className || ''} ${sectionDoc.name || ''}`
    ).trim();
    const expectedShortName = String(sectionDoc.name || '').trim();
    const normalizedConfirm = normalizeWhitespaceLower(confirmName);
    if (
      !normalizedConfirm ||
      (normalizedConfirm !== normalizeWhitespaceLower(expectedLabel) &&
        normalizedConfirm !== normalizeWhitespaceLower(expectedShortName))
    ) {
      res.status(400).json({
        error: `Confirmation name mismatch. Please type "${expectedLabel}" to confirm.`,
        code: 'CONFIRMATION_MISMATCH',
      });
      return;
    }

    const summary: AcademicDeletionSummary = {
      deletedDocumentsCount: 0,
      updatedDocumentsCount: 0,
      removedUserIds: [],
      preservedMultiSubjectTeacherIds: [],
      deletedSubjectIds: [],
      authUsersDeletedCount: 0,
      authCleanupWarnings: [],
    };
    const authUidsToDelete = new Set<string>();

    try {
      await executeHierarchicalSectionCascadePurge(
        sectionId,
        sectionDoc,
        caller.idToken,
        summary,
        authUidsToDelete
      );
      await tryDeleteAuthUsers(authUidsToDelete, summary);
      await rebuildUserStatsAggregate(deps.db, caller.idToken, getNowMs());

      await deps.db
        .addDoc(
          'auditLogs',
          {
            action: 'Section Permanently Deleted',
            performedBy: caller.email,
            performedByUid: caller.uid,
            details: `Permanently deleted section "${expectedLabel}" (${sectionId}) with ${summary.deletedSubjectIds.length} subject(s) and ${summary.deletedDocumentsCount} record(s).`,
            timestamp: new Date(getNowMs()).toISOString(),
            category: 'academic',
            status: 'warning',
          },
          caller.idToken
        )
        .catch(() => {});

      if (deps.onAcademicStructureDeleted) {
        await Promise.resolve(
          deps.onAcademicStructureDeleted({
            type: 'section',
            classId: String(sectionDoc.classId || '') || null,
            sectionId,
            assignedClass: expectedLabel,
            affectedTeacherUids: summary.preservedMultiSubjectTeacherIds,
            idToken: caller.idToken,
          })
        ).catch(() => {});
      }

      res.json({
        success: true,
        isArchived: false,
        isPermanentlyDeleted: true,
        sectionId,
        label: expectedLabel,
        ...summary,
      });
    } catch (err: any) {
      sendSanitizedApiError({
        res,
        err,
        scope: 'academic_deletion.delete_section',
        fallbackCode: 'SECTION_DELETE_FAILED',
        fallbackMessage: 'Failed to permanently delete section.',
      });
    }
  });

  // 7. Audit Hierarchical Academic Class Cascade Impact
  router.post('/audit-academic-class', async (req: Request, res: Response) => {
    const caller = await requireMasterAdmin(req, res);
    if (!caller) return;

    const classId = String(req.body?.classId || '').trim();
    if (!classId) {
      res.status(400).json({ error: 'classId is required.', code: 'MISSING_CLASS_ID' });
      return;
    }

    const classDoc = await deps.db.getDoc('academicClasses', classId, caller.idToken).catch(() => null);
    if (!classDoc) {
      res.status(404).json({ error: 'Academic Class not found in database.', code: 'CLASS_NOT_FOUND' });
      return;
    }

    const [sections, subjects, enrollments, crAssignments, grAssignments] = await Promise.all([
      deps.db.listDocs('sections', caller.idToken, 1000).catch(() => []),
      deps.db.listDocs('subjects', caller.idToken, 2000).catch(() => []),
      deps.db.listDocs('studentEnrollments', caller.idToken, 2500).catch(() => []),
      deps.db.listDocs('crAssignments', caller.idToken, 1000).catch(() => []),
      deps.db.listDocs('grAssignments', caller.idToken, 1000).catch(() => []),
    ]);

    const childSections = sections.filter((s) => String(s.data?.classId || '') === classId);
    const childSectionIds = new Set(childSections.map((s) => s.id));
    const subjectsCount = subjects.filter(
      (s) => String(s.data?.classId || '') === classId || childSectionIds.has(String(s.data?.sectionId || ''))
    ).length;
    const enrollmentsCount = enrollments.filter(
      (e) =>
        (String(e.data?.classId || '') === classId || childSectionIds.has(String(e.data?.sectionId || ''))) &&
        e.data?.status === 'active'
    ).length;
    const activeCRCount = crAssignments.filter(
      (c) =>
        (String(c.data?.classId || '') === classId || childSectionIds.has(String(c.data?.sectionId || ''))) &&
        c.data?.status === 'active'
    ).length;
    const activeGRCount = grAssignments.filter(
      (g) =>
        (String(g.data?.classId || '') === classId || childSectionIds.has(String(g.data?.sectionId || ''))) &&
        g.data?.status === 'active'
    ).length;
    const totalDependencies =
      childSections.length + subjectsCount + enrollmentsCount + activeCRCount + activeGRCount;

    res.json({
      classId,
      className: String(classDoc.name || ''),
      sectionsCount: childSections.length,
      subjectsCount,
      enrollmentsCount,
      activeCRCount,
      activeGRCount,
      totalDependencies,
      hasDependencies: totalDependencies > 0,
    });
  });

  // 8. Permanently Delete Hierarchical Academic Class & All Child Sections Cascade
  router.post('/delete-academic-class', async (req: Request, res: Response) => {
    const caller = await requireMasterAdmin(req, res);
    if (!caller) return;
    if (!requireRecentReauth(caller, res)) return;

    const classId = String(req.body?.classId || '').trim();
    const confirmName = String(req.body?.confirmName || '').trim();
    if (!classId) {
      res.status(400).json({ error: 'classId is required.', code: 'MISSING_CLASS_ID' });
      return;
    }

    const classDoc = await deps.db.getDoc('academicClasses', classId, caller.idToken).catch(() => null);
    if (!classDoc) {
      res.status(404).json({ error: 'Academic Class not found in database.', code: 'CLASS_NOT_FOUND' });
      return;
    }

    const expectedName = String(classDoc.name || '').trim();
    if (!confirmName || normalizeWhitespaceLower(confirmName) !== normalizeWhitespaceLower(expectedName)) {
      res.status(400).json({
        error: `Confirmation name mismatch. Please type "${expectedName}" exactly.`,
        code: 'CONFIRMATION_MISMATCH',
      });
      return;
    }

    const summary: AcademicDeletionSummary = {
      deletedDocumentsCount: 0,
      updatedDocumentsCount: 0,
      removedUserIds: [],
      preservedMultiSubjectTeacherIds: [],
      deletedSubjectIds: [],
      authUsersDeletedCount: 0,
      authCleanupWarnings: [],
    };
    const authUidsToDelete = new Set<string>();

    try {
      // 1. Cascade delete all child sections
      const allSections = await deps.db.listDocs('sections', caller.idToken, 1000).catch(() => []);
      const childSections = allSections.filter((s) => String(s.data?.classId || '') === classId);
      for (const sec of childSections) {
        await executeHierarchicalSectionCascadePurge(
          sec.id,
          sec.data,
          caller.idToken,
          summary,
          authUidsToDelete
        );
      }

      // 2. Cascade any remaining class-level subjects or enrollments
      const allSubjects = await deps.db.listDocs('subjects', caller.idToken, 2000).catch(() => []);
      for (const subj of allSubjects) {
        if (String(subj.data?.classId || '') === classId) {
          await executeSubjectCascadePurge(subj.id, subj.data, caller.idToken, summary, authUidsToDelete);
        }
      }

      const allEnrollments = await deps.db.listDocs('studentEnrollments', caller.idToken, 2500).catch(() => []);
      for (const enr of allEnrollments) {
        if (String(enr.data?.classId || '') === classId) {
          try {
            await deps.db.deleteDoc('studentEnrollments', enr.id, caller.idToken);
            summary.deletedDocumentsCount += 1;
          } catch {}
        }
      }

      // 3. Delete the academicClass document itself
      await deps.db.deleteDoc('academicClasses', classId, caller.idToken);
      summary.deletedDocumentsCount += 1;

      await tryDeleteAuthUsers(authUidsToDelete, summary);
      await rebuildUserStatsAggregate(deps.db, caller.idToken, getNowMs());

      await deps.db
        .addDoc(
          'auditLogs',
          {
            action: 'Academic Class Permanently Deleted',
            performedBy: caller.email,
            performedByUid: caller.uid,
            details: `Permanently deleted academic class "${expectedName}" (${classId}) with ${childSections.length} section(s), ${summary.deletedSubjectIds.length} subject(s), and ${summary.deletedDocumentsCount} total record(s).`,
            timestamp: new Date(getNowMs()).toISOString(),
            category: 'academic',
            status: 'warning',
          },
          caller.idToken
        )
        .catch(() => {});

      if (deps.onAcademicStructureDeleted) {
        await Promise.resolve(
          deps.onAcademicStructureDeleted({
            type: 'academic_class',
            classId,
            affectedTeacherUids: summary.preservedMultiSubjectTeacherIds,
            idToken: caller.idToken,
          })
        ).catch(() => {});
      }

      res.json({
        success: true,
        isArchived: false,
        isPermanentlyDeleted: true,
        classId,
        className: expectedName,
        deletedSectionsCount: childSections.length,
        ...summary,
      });
    } catch (err: any) {
      sendSanitizedApiError({
        res,
        err,
        scope: 'academic_deletion.delete_academic_class',
        fallbackCode: 'ACADEMIC_CLASS_DELETE_FAILED',
        fallbackMessage: 'Failed to permanently delete academic class.',
      });
    }
  });

  return router;
}
