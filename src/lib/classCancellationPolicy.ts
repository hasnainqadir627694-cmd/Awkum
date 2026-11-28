/**
 * Pure domain types, deterministic ID builders, Asia/Karachi lifecycle evaluators,
 * strict section-subject ownership matching, recipient deduplication, and notification
 * payload builders for the AWKUM ClassHub Teacher Class Cancellation & Real-Time
 * Student Notification System.
 *
 * Shared by Express backend handlers, Firestore client services, Teacher/Student
 * React views, and automated tests.
 */

import {
  RecurringScheduleEntry,
  WEEKDAY_FULL_NAMES,
  formatMinutesTo12Hour,
  getKarachiDateTime,
  normalizeWeekday,
  timeStringToMinutes,
} from './scheduleEngine';
import {
  doesStudentBelongToSection,
  formatSectionDisplayLabel,
  normalizeAcademicKey,
} from './academicStructurePolicy';

export const CLASS_CANCELLATION_INSTITUTION_ID = 'awkum_mardan';
export const CLASS_CANCELLATION_TIMEZONE = 'Asia/Karachi';
export const DEFAULT_NOTIFICATION_CHUNK_SIZE = 50;

export const CANCELLATION_REASON_OPTIONS = [
  'Teacher Unavailable',
  'Personal Emergency',
  'Academic Activity',
  'Institutional Reason',
  'Other',
] as const;

export type CancellationReasonPreset = (typeof CANCELLATION_REASON_OPTIONS)[number];

export type ClassExceptionStatus = 'cancelled' | 'restored';

export type TeacherOccurrenceLifecycleStatus =
  | 'upcoming'
  | 'live'
  | 'completed'
  | 'cancelled'
  | 'restored';

export type AttendanceDependencyState =
  | 'none'
  | 'in_progress_this_session'
  | 'finalized_this_session'
  | 'active_other_session';

export interface ClassScheduleExceptionHistoryEntry {
  action: 'cancelled' | 'restored' | 'manual_alert_sent';
  actorUid: string;
  actorName: string;
  actorEmail: string;
  actorRole: 'teacher' | 'master_admin';
  reason: string | null;
  note: string | null;
  at: string;
  outboxEventId: string | null;
  recipientCount: number;
  attendanceActionTaken?: string | null;
}

export interface ClassScheduleExceptionDoc {
  id: string; // Deterministic: "{cleanScheduleClassId}_{YYYY-MM-DD}_{entryId}"
  institutionId: string;
  scheduledSessionId: string; // Matches Smart Live Attendance: "{entryId}_{YYYY-MM-DD}_{HHmm}"
  recurringScheduleId: string; // e.g., "schedule_bsse_section_a"
  entryId: string;
  teacherUid: string;
  teacherAssignmentId: string;
  teacherName: string;
  teacherEmail: string;
  classId: string; // Schedule classId display label (e.g., "BSSE - Section A")
  academicClassId: string; // Firestore academicClasses doc id (when available)
  className: string;
  sectionId: string;
  sectionName: string;
  assignedClass: string;
  subjectId: string; // Canonical sectionSubjectOfferingId
  sectionSubjectOfferingId: string;
  subjectName: string;
  subjectCode: string;
  occurrenceDate: string; // YYYY-MM-DD (Asia/Karachi)
  dayOfWeek: string; // Monday, Tuesday, ...
  originalStartTime: string;
  originalEndTime: string;
  displayTime: string;
  room: string;
  status: ClassExceptionStatus;
  previousStatus: 'upcoming' | 'live' | 'scheduled';
  cancellationReason: string | null;
  cancellationNote: string | null;
  cancelledBy: string;
  cancelledByName: string;
  cancelledByEmail: string;
  cancelledByRole: 'teacher' | 'master_admin';
  cancelledAt: string;
  restoredBy: string | null;
  restoredByName: string | null;
  restoredByEmail: string | null;
  restoredByRole: 'teacher' | 'master_admin' | null;
  restoredAt: string | null;
  restoreReason: string | null;
  notificationOutboxId: string | null;
  lastNotificationStatus: NotificationOutboxStatus | null;
  recipientCount: number;
  attendanceActionTaken: string | null;
  revokedAssistantTaskId: string | null;
  cycleCount: number;
  manualAlertCount?: number;
  history: ClassScheduleExceptionHistoryEntry[];
  createdAt: string;
  updatedAt: string;
}

export type NotificationOutboxStatus =
  | 'pending'
  | 'processing'
  | 'completed'
  | 'partial_failure'
  | 'failed';

export type NotificationOutboxEventType = 'class_cancelled' | 'class_restored';

export interface NotificationOutboxDoc {
  id: string;
  eventId: string;
  exceptionId: string;
  scheduledSessionId: string;
  eventType: NotificationOutboxEventType;
  cycleNumber: number;
  institutionId: string;
  classId: string;
  academicClassId: string;
  className: string;
  sectionId: string;
  sectionName: string;
  assignedClass: string;
  subjectId: string;
  sectionSubjectOfferingId: string;
  subjectName: string;
  subjectCode: string;
  teacherUid: string;
  teacherName: string;
  occurrenceDate: string;
  originalStartTime: string;
  originalEndTime: string;
  displayTime: string;
  room: string;
  reason: string | null;
  note: string | null;
  title: string;
  message: string;
  recipientUids: string[];
  deliveredUids: string[];
  failedUids: string[];
  totalRecipients: number;
  deliveredCount: number;
  failedCount: number;
  chunkSize: number;
  status: NotificationOutboxStatus;
  inAppStatus: NotificationOutboxStatus;
  pushStatus: 'not_configured' | 'sent' | 'no_subscribers';
  pushSentCount?: number;
  pushRemovedCount?: number;
  pushConfigured?: boolean;
  manualAlertCount?: number;
  attempts: number;
  lastError: string | null;
  createdByUid: string;
  createdAt: string;
  processedAt: string | null;
  updatedAt: string;
}

export interface NotificationRecipientCandidate {
  uid: string;
  email: string;
  name: string;
  role: 'student' | 'cr' | 'gr';
  isCR?: boolean;
  isGR?: boolean;
  rollNumber?: string;
}

export interface NotificationDeliverySummary {
  outboxId: string;
  eventType: NotificationOutboxEventType;
  status: NotificationOutboxStatus;
  totalRecipients: number;
  deliveredCount: number;
  failedCount: number;
  pushStatus: 'not_configured' | 'sent' | 'no_subscribers';
  pushSentCount?: number;
  pushRemovedCount?: number;
  pushConfigured?: boolean;
  manualAlertCount?: number;
  lastError: string | null;
  canRetry: boolean;
}

export interface TeacherScheduledClassItem {
  exceptionId: string;
  scheduledSessionId: string;
  recurringScheduleId: string;
  entryId: string;
  teacherUid: string;
  teacherAssignmentId: string;
  teacherName: string;
  teacherEmail: string;
  classId: string;
  academicClassId: string;
  className: string;
  sectionId: string;
  sectionName: string;
  assignedClass: string;
  subjectId: string;
  sectionSubjectOfferingId: string;
  subjectName: string;
  subjectCode: string;
  occurrenceDate: string;
  dayOfWeek: string;
  startTime: string;
  endTime: string;
  displayTime: string;
  room: string;
  lifecycleStatus: TeacherOccurrenceLifecycleStatus;
  wasPreviouslyCancelled: boolean;
  canCancel: boolean;
  cancelBlockedReason: string | null;
  canRestore: boolean;
  restoreBlockedReason: string | null;
  enrolledStudentCount: number;
  crIncludedInCount: boolean;
  attendanceState: AttendanceDependencyState;
  attendanceWarning: string | null;
  activeAssistantTaskId: string | null;
  exception: ClassScheduleExceptionDoc | null;
  notificationSummary: NotificationDeliverySummary | null;
}

export function cleanScheduleClassKey(classId: string): string {
  return String(classId || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '_');
}

export function buildDeterministicExceptionId(
  scheduleClassId: string,
  occurrenceDate: string,
  entryId: string
): string {
  return `${cleanScheduleClassKey(scheduleClassId)}_${String(occurrenceDate || '').trim()}_${String(entryId || '').trim()}`;
}

export function buildDeterministicScheduledSessionId(
  entryId: string,
  occurrenceDate: string,
  startTime: string
): string {
  const cleanTime = String(startTime || '').replace(/[^0-9]/g, '');
  return `${String(entryId || 'slot').trim()}_${String(occurrenceDate || '').trim()}_${cleanTime}`;
}

export function buildDeterministicNotificationId(params: {
  eventType: NotificationOutboxEventType;
  exceptionId: string;
  recipientUid: string;
  cycleNumber: number;
}): string {
  const safeUid = String(params.recipientUid || '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '_');
  const safeExc = String(params.exceptionId || '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '_');
  return `clsnotif_${params.eventType}_c${Math.max(1, params.cycleNumber)}_${safeExc}_${safeUid}`;
}

export function formatTimeRange12Hour(startTime: string, endTime: string): string {
  const startLabel = formatMinutesTo12Hour(timeStringToMinutes(startTime));
  const endLabel = formatMinutesTo12Hour(timeStringToMinutes(endTime));
  return `${startLabel} – ${endLabel}`;
}

export function formatHumanDateFromIso(dateStr: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dateStr || '').trim())) {
    return dateStr || '';
  }
  const [y, m, d] = dateStr.split('-').map((n) => parseInt(n, 10));
  const dt = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
  return new Intl.DateTimeFormat('en-US', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(dt);
}

/**
 * Evaluates an occurrence's lifecycle status and action eligibility using authoritative
 * server Asia/Karachi time.
 */
export function evaluateOccurrenceLifecycleStatus(params: {
  occurrenceDate: string;
  startTime: string;
  endTime: string;
  exceptionStatus?: ClassExceptionStatus | null;
  wasPreviouslyCancelled?: boolean;
  attendanceState?: AttendanceDependencyState;
  callerIsAdmin?: boolean;
  nowMs?: number;
}): {
  lifecycleStatus: TeacherOccurrenceLifecycleStatus;
  canCancel: boolean;
  cancelBlockedReason: string | null;
  canRestore: boolean;
  restoreBlockedReason: string | null;
  isPastEndTime: boolean;
  isLiveWindow: boolean;
  isFutureDay: boolean;
  isPastDay: boolean;
} {
  const karachi = getKarachiDateTime(new Date(params.nowMs ?? Date.now()));
  const todayStr = karachi.dateString;
  const nowMinutes = karachi.totalMinutes;
  const startMinutes = timeStringToMinutes(params.startTime);
  const endMinutes = timeStringToMinutes(params.endTime);

  const isPastDay = params.occurrenceDate < todayStr;
  const isFutureDay = params.occurrenceDate > todayStr;
  const isToday = params.occurrenceDate === todayStr;

  const isPastEndTime = isPastDay || (isToday && nowMinutes >= endMinutes);
  const isLiveWindow = isToday && nowMinutes >= startMinutes && nowMinutes < endMinutes;
  const isUpcomingWindow = isFutureDay || (isToday && nowMinutes < startMinutes);

  const attendanceState = params.attendanceState || 'none';
  const callerIsAdmin = Boolean(params.callerIsAdmin);

  if (params.exceptionStatus === 'cancelled') {
    let canRestore = !isPastEndTime || callerIsAdmin;
    let restoreBlockedReason: string | null = null;
    if (isPastEndTime && !callerIsAdmin) {
      canRestore = false;
      restoreBlockedReason =
        'Scheduled class time has already ended. Only Master Admin can override historical schedule exceptions.';
    }
    return {
      lifecycleStatus: 'cancelled',
      canCancel: false,
      cancelBlockedReason: 'This class occurrence is already cancelled.',
      canRestore,
      restoreBlockedReason,
      isPastEndTime,
      isLiveWindow,
      isFutureDay,
      isPastDay,
    };
  }

  let lifecycleStatus: TeacherOccurrenceLifecycleStatus = 'upcoming';
  if (isPastEndTime) {
    lifecycleStatus = 'completed';
  } else if (isLiveWindow) {
    lifecycleStatus = 'live';
  } else if (params.exceptionStatus === 'restored' || params.wasPreviouslyCancelled) {
    lifecycleStatus = 'restored';
  } else if (isUpcomingWindow) {
    lifecycleStatus = 'upcoming';
  }

  let canCancel = true;
  let cancelBlockedReason: string | null = null;

  if (isPastEndTime) {
    canCancel = false;
    cancelBlockedReason = 'Completed or past classes cannot be cancelled.';
  } else if (attendanceState === 'finalized_this_session' && !callerIsAdmin) {
    canCancel = false;
    cancelBlockedReason =
      'Official daily attendance has already been finalized for this class session.';
  }

  return {
    lifecycleStatus,
    canCancel,
    cancelBlockedReason,
    canRestore: false,
    restoreBlockedReason: null,
    isPastEndTime,
    isLiveWindow,
    isFutureDay,
    isPastDay,
  };
}

/**
 * Checks whether two class/section strings refer to the exact same academic section.
 * Prevents cross-section leakage when two sections share the same subject name/code.
 */
export function doClassSectionLabelsMatch(
  scheduleClassId: string,
  assignment: {
    assignedClass?: string;
    className?: string;
    sectionName?: string;
    classId?: string;
    sectionId?: string;
  },
  scheduleMeta?: {
    academicClassId?: string;
    sectionId?: string;
  }
): boolean {
  if (scheduleMeta?.sectionId && assignment.sectionId) {
    return String(scheduleMeta.sectionId).trim() === String(assignment.sectionId).trim();
  }

  const normalizedSchedule = normalizeAcademicKey(scheduleClassId);
  if (!normalizedSchedule) return false;

  const candidates = new Set<string>();
  if (assignment.assignedClass) {
    candidates.add(normalizeAcademicKey(assignment.assignedClass));
  }
  if (assignment.className && assignment.sectionName) {
    candidates.add(
      normalizeAcademicKey(formatSectionDisplayLabel(assignment.className, assignment.sectionName))
    );
    candidates.add(normalizeAcademicKey(`${assignment.className} ${assignment.sectionName}`));
    candidates.add(
      normalizeAcademicKey(`${assignment.className} Section ${assignment.sectionName}`)
    );
    candidates.add(
      normalizeAcademicKey(`${assignment.className} - Section ${assignment.sectionName}`)
    );
    candidates.add(
      normalizeAcademicKey(`${assignment.className} - ${assignment.sectionName}`)
    );
    candidates.add(
      normalizeAcademicKey(`${assignment.className}${assignment.sectionName}`)
    );
  }

  return candidates.has(normalizedSchedule);
}

/**
 * Strictly validates that a recurring timetable entry belongs to a teacher's specific
 * active section-subject assignment. Never matches by subject name alone across sections.
 */
export function doesScheduleEntryBelongToTeacherAssignment(params: {
  entry: RecurringScheduleEntry;
  scheduleClassId: string;
  scheduleMeta?: { academicClassId?: string; sectionId?: string };
  assignment: {
    id: string;
    teacherUid: string;
    teacherEmail?: string;
    subjectId: string;
    subjectCode?: string;
    subjectName?: string;
    assignedClass?: string;
    className?: string;
    sectionName?: string;
    classId?: string;
    sectionId?: string;
  };
}): boolean {
  const { entry, scheduleClassId, scheduleMeta, assignment } = params;

  // 1. Exact section/class isolation is ALWAYS mandatory first
  if (!doClassSectionLabelsMatch(scheduleClassId, assignment, scheduleMeta)) {
    return false;
  }

  // 2. If entry specifies another teacherUid explicitly, reject unless it matches
  if (
    entry.teacherUid &&
    String(entry.teacherUid).trim() &&
    String(entry.teacherUid).trim() !== String(assignment.teacherUid).trim()
  ) {
    return false;
  }

  // 3. Canonical sectionSubjectOfferingId match (preferred, exact)
  const entrySubjectId = String(entry.subjectId || '').trim();
  const assignmentSubjectId = String(assignment.subjectId || '').trim();
  if (entrySubjectId && assignmentSubjectId && entrySubjectId === assignmentSubjectId) {
    return true;
  }

  // 4. Fallback ONLY within the already-verified exact section: exact subject code match
  // when legacy timetable entries stored subjectCode as subjectId or omitted canonical offering ID
  const entryCode = String(entry.subjectCode || entry.code || '').trim().toUpperCase();
  const assignmentCode = String(assignment.subjectCode || '').trim().toUpperCase();
  if (entryCode && assignmentCode && entryCode === assignmentCode) {
    // Reject if entry points to a different canonical offering doc ID
    if (
      entrySubjectId &&
      assignmentSubjectId &&
      entrySubjectId.toUpperCase() !== entryCode &&
      entrySubjectId !== assignmentSubjectId
    ) {
      return false;
    }
    return true;
  }

  return false;
}

/**
 * Deduplicates notification recipients strictly by canonical Firebase UID.
 * Merges active enrolled students + active section CR so dual-role CR/students receive
 * exactly one notification per event.
 */
export function deduplicateNotificationRecipients(params: {
  students: NotificationRecipientCandidate[];
  sectionCRs?: NotificationRecipientCandidate[];
}): {
  recipients: NotificationRecipientCandidate[];
  crIncluded: boolean;
} {
  const byUid = new Map<string, NotificationRecipientCandidate>();
  let crIncluded = false;

  for (const s of params.students) {
    const uid = String(s.uid || '').trim();
    if (!uid) continue;
    const role: 'student' | 'cr' | 'gr' = s.isGR ? 'gr' : s.isCR ? 'cr' : 'student';
    byUid.set(uid, {
      ...s,
      uid,
      email: String(s.email || '').trim().toLowerCase(),
      name: String(s.name || 'Student').trim() || 'Student',
      role,
    });
    if (s.isCR || s.isGR) crIncluded = true;
  }

  for (const cr of params.sectionCRs || []) {
    const uid = String(cr.uid || '').trim();
    if (!uid) continue;
    crIncluded = true;
    const existing = byUid.get(uid);
    const repRole: 'cr' | 'gr' = cr.isGR || cr.role === 'gr' ? 'gr' : 'cr';
    if (existing) {
      byUid.set(uid, {
        ...existing,
        role: repRole,
        isCR: existing.isCR || repRole === 'cr',
        isGR: existing.isGR || repRole === 'gr',
      });
    } else {
      byUid.set(uid, {
        ...cr,
        uid,
        email: String(cr.email || '').trim().toLowerCase(),
        name:
          String(cr.name || (repRole === 'gr' ? 'Girl Representative' : 'Class Representative')).trim() ||
          (repRole === 'gr' ? 'Girl Representative' : 'Class Representative'),
        role: repRole,
        isCR: repRole === 'cr',
        isGR: repRole === 'gr',
      });
    }
  }

  return {
    recipients: Array.from(byUid.values()),
    crIncluded,
  };
}

/**
 * Resolves exact active students belonging to a specific class/section from
 * `studentEnrollments` and `users` records without leaking students from other sections.
 */
export function resolveActiveSectionRecipients(params: {
  sectionContext: {
    sectionId: string;
    className: string;
    sectionName: string;
    assignedClass: string;
  };
  enrollments: Array<{ id: string; data: Record<string, any> }>;
  usersByUid: Map<string, Record<string, any>>;
  activeCrAssignments: Array<{ id: string; data: Record<string, any> }>;
  activeGrAssignments?: Array<{ id: string; data: Record<string, any> }>;
}): {
  recipients: NotificationRecipientCandidate[];
  crIncluded: boolean;
} {
  const students: NotificationRecipientCandidate[] = [];
  const seenEnrollmentUids = new Set<string>();

  for (const enr of params.enrollments) {
    const data = enr.data || {};
    if (String(data.status || 'active').toLowerCase() !== 'active') continue;
    const studentUid = String(data.studentUid || data.uid || '').trim();
    if (!studentUid || seenEnrollmentUids.has(studentUid)) continue;

    const userDoc = params.usersByUid.get(studentUid);
    if (userDoc) {
      const userStatus = String(userDoc.status || 'active').toLowerCase();
      if (userStatus === 'suspended' || userStatus === 'deleted' || userStatus === 'inactive') {
        continue;
      }
    }

    const belongs =
      (Boolean(params.sectionContext.sectionId) &&
        String(data.sectionId || '').trim() === params.sectionContext.sectionId) ||
      doesStudentBelongToSection({
        user: (userDoc || {
          uid: studentUid,
          role: 'student',
          roles: ['student'],
          status: 'active',
          sectionId: String(data.sectionId || ''),
          className: String(data.className || ''),
          sectionName: String(data.sectionName || ''),
          assignedClass: String(data.assignedClass || ''),
        }) as any,
        activeEnrollment: {
          id: enr.id,
          studentUid,
          sectionId: String(data.sectionId || ''),
          classId: String(data.classId || ''),
          className: String(data.className || ''),
          sectionName: String(data.sectionName || ''),
          assignedClass: String(data.assignedClass || ''),
          status: 'active',
        } as any,
        targetSection: {
          sectionId: params.sectionContext.sectionId,
          className: params.sectionContext.className,
          sectionName: params.sectionContext.sectionName,
          sectionLabel: params.sectionContext.assignedClass,
        },
      });
    if (!belongs) continue;

    seenEnrollmentUids.add(studentUid);
    const isCR = Boolean(userDoc?.isCR) && String(userDoc?.crStatus || 'active').toLowerCase() !== 'revoked';
    const isGR = Boolean(userDoc?.isGR) && String(userDoc?.grStatus || 'active').toLowerCase() !== 'revoked';
    students.push({
      uid: studentUid,
      email: String(data.studentEmail || userDoc?.email || '').trim().toLowerCase(),
      name: String(data.studentName || userDoc?.name || 'Student').trim(),
      role: isGR ? 'gr' : isCR ? 'cr' : 'student',
      isCR,
      isGR,
      rollNumber: String(data.rollNumber || userDoc?.rollNumber || '').trim(),
    });
  }

  // Also include active user accounts strictly scoped to this exact section (backward compatibility
  // with students registered directly on `users` without a separate `studentEnrollments` doc)
  for (const [uid, userDoc] of params.usersByUid.entries()) {
    if (seenEnrollmentUids.has(uid)) continue;
    const status = String(userDoc.status || 'active').toLowerCase();
    if (status === 'suspended' || status === 'deleted' || status === 'inactive') continue;

    const roles: string[] = Array.isArray(userDoc.roles)
      ? userDoc.roles.map((r: any) => String(r).toLowerCase())
      : [String(userDoc.role || '').toLowerCase()];
    const isStudentOrRep = roles.includes('student') || roles.includes('cr') || roles.includes('gr');
    if (!isStudentOrRep) continue;

    // Exclude users whose enrollment in this section was explicitly revoked/ended
    const hasInactiveEnrollmentHere = params.enrollments.some((enr) => {
      const d = enr.data || {};
      const enrUid = String(d.studentUid || d.uid || '').trim();
      if (enrUid !== uid) return false;
      const st = String(d.status || '').toLowerCase();
      return st !== 'active';
    });
    if (hasInactiveEnrollmentHere) continue;

    const belongs = doesStudentBelongToSection({
      user: userDoc as any,
      targetSection: {
        sectionId: params.sectionContext.sectionId,
        className: params.sectionContext.className,
        sectionName: params.sectionContext.sectionName,
        sectionLabel: params.sectionContext.assignedClass,
      },
    });
    if (!belongs) continue;

    const isGR = (roles.includes('gr') || userDoc.isGR === true) && String(userDoc.grStatus || 'active').toLowerCase() !== 'revoked';
    const isCR = (roles.includes('cr') || userDoc.isCR === true) && String(userDoc.crStatus || 'active').toLowerCase() !== 'revoked';

    students.push({
      uid,
      email: String(userDoc.email || '').trim().toLowerCase(),
      name: String(userDoc.name || 'Student').trim(),
      role: isGR ? 'gr' : isCR ? 'cr' : 'student',
      isCR,
      isGR,
      rollNumber: String(userDoc.rollNumber || '').trim(),
    });
  }

  const sectionCRs: NotificationRecipientCandidate[] = [];
  for (const cr of params.activeCrAssignments) {
    const data = cr.data || {};
    if (String(data.status || '').toLowerCase() !== 'active') continue;
    const crUid = String(data.userUid || data.uid || data.studentUid || '').trim();
    if (!crUid) continue;
    const belongs =
      (params.sectionContext.sectionId &&
        String(data.sectionId || '').trim() === params.sectionContext.sectionId) ||
      doClassSectionLabelsMatch(String(data.assignedClass || ''), {
        assignedClass: params.sectionContext.assignedClass,
        className: params.sectionContext.className,
        sectionName: params.sectionContext.sectionName,
        sectionId: params.sectionContext.sectionId,
      });
    if (!belongs) continue;

    const userDoc = params.usersByUid.get(crUid);
    if (userDoc) {
      const status = String(userDoc.status || 'active').toLowerCase();
      if (status === 'suspended' || status === 'deleted' || status === 'inactive') continue;
    }

    sectionCRs.push({
      uid: crUid,
      email: String(data.email || userDoc?.email || '').trim().toLowerCase(),
      name: String(data.name || userDoc?.name || 'Class Representative').trim(),
      role: 'cr',
      isCR: true,
    });
  }

  for (const gr of params.activeGrAssignments || []) {
    const data = gr.data || {};
    if (String(data.status || '').toLowerCase() !== 'active') continue;
    const grUid = String(data.userUid || data.uid || data.studentUid || '').trim();
    if (!grUid) continue;
    const belongs =
      (params.sectionContext.sectionId &&
        String(data.sectionId || '').trim() === params.sectionContext.sectionId) ||
      doClassSectionLabelsMatch(String(data.assignedClass || ''), {
        assignedClass: params.sectionContext.assignedClass,
        className: params.sectionContext.className,
        sectionName: params.sectionContext.sectionName,
        sectionId: params.sectionContext.sectionId,
      });
    if (!belongs) continue;

    const userDoc = params.usersByUid.get(grUid);
    if (userDoc) {
      const status = String(userDoc.status || 'active').toLowerCase();
      if (status === 'suspended' || status === 'deleted' || status === 'inactive') continue;
    }

    sectionCRs.push({
      uid: grUid,
      email: String(data.email || userDoc?.email || '').trim().toLowerCase(),
      name: String(data.name || userDoc?.name || 'Girl Representative').trim(),
      role: 'gr',
      isGR: true,
    });
  }

  return deduplicateNotificationRecipients({ students, sectionCRs });
}

export function chunkArray<T>(items: T[], chunkSize = DEFAULT_NOTIFICATION_CHUNK_SIZE): T[][] {
  const safeSize = Math.max(1, Math.floor(chunkSize));
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += safeSize) {
    chunks.push(items.slice(i, i + safeSize));
  }
  return chunks;
}

export function sanitizeCancellationInput(params: {
  reason?: unknown;
  note?: unknown;
}): {
  reason: string | null;
  note: string | null;
} {
  const rawReason = typeof params.reason === 'string' ? params.reason.trim().slice(0, 120) : '';
  const rawNote = typeof params.note === 'string' ? params.note.trim().slice(0, 280) : '';
  return {
    reason: rawReason || null,
    note: rawNote || null,
  };
}

export function formatCancellationNotificationPayload(params: {
  subjectName: string;
  subjectCode?: string;
  className: string;
  sectionName: string;
  assignedClass: string;
  occurrenceDate: string;
  displayTime: string;
  room?: string;
  teacherName: string;
  reason?: string | null;
  note?: string | null;
}): { title: string; message: string } {
  const subjectLabel = params.subjectCode
    ? `${params.subjectCode} ${params.subjectName}`
    : params.subjectName;
  const sectionLabel =
    params.className && params.sectionName
      ? `${params.className} · Section ${params.sectionName}`
      : params.assignedClass;
  const title = `Class Cancelled · ${params.subjectName}`;

  const parts = [
    `${subjectLabel} · ${params.displayTime} (${sectionLabel}${params.room ? `, ${params.room}` : ''}) cancelled by ${params.teacherName}`,
  ];
  if (params.reason && params.note) {
    parts.push(`${params.reason} — ${params.note}`);
  } else if (params.reason) {
    parts.push(params.reason);
  } else if (params.note) {
    parts.push(params.note);
  }

  return {
    title,
    message: parts.join(' · '),
  };
}

export function formatRestorationNotificationPayload(params: {
  subjectName: string;
  subjectCode?: string;
  className: string;
  sectionName: string;
  assignedClass: string;
  occurrenceDate: string;
  displayTime: string;
  room?: string;
  actorName: string;
  reason?: string | null;
}): { title: string; message: string } {
  const subjectLabel = params.subjectCode
    ? `${params.subjectCode} ${params.subjectName}`
    : params.subjectName;
  const sectionLabel =
    params.className && params.sectionName
      ? `${params.className} · Section ${params.sectionName}`
      : params.assignedClass;
  const title = `Class Restored · ${params.subjectName}`;

  const parts = [
    `${subjectLabel} · ${params.displayTime} (${sectionLabel}${params.room ? `, ${params.room}` : ''}) restored by ${params.actorName}`,
  ];
  if (params.reason) {
    parts.push(params.reason);
  }

  return {
    title,
    message: parts.join(' · '),
  };
}

export function getWeekdayDisplayName(day: string): string {
  const canonical = normalizeWeekday(day);
  return WEEKDAY_FULL_NAMES[canonical] || day;
}
