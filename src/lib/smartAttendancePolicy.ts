/**
 * Pure domain types, timezone-safe Asia/Karachi timetable evaluation,
 * attendance lifecycle validation, Pakistani WhatsApp phone normalization,
 * and message formatting for the AWKUM ClassHub Smart Live Attendance &
 * Temporary Assistant Delegation System.
 *
 * Shared by Express backend handlers, Firestore client services, React views,
 * PNG image report generators, and automated tests.
 */

import {
  ScheduledClassOccurrence as DailyScheduleOccurrence,
  RecurringSchedule,
  ScheduleOverrideItem,
  WEEKDAY_FULL_NAMES,
  getKarachiDateTime,
  getOccurrencesForDate,
  timeStringToMinutes,
} from './scheduleEngine';

export const ATTENDANCE_INSTITUTION_ID = 'awkum_mardan';
export const ATTENDANCE_INSTITUTION_NAME = 'Abdul Wali Khan University Mardan';
export const ATTENDANCE_TIMEZONE = 'Asia/Karachi';
export const DEFAULT_ATTENDANCE_CUTOFF_HHMM = '23:59';

export type AttendanceWorkflowStatus =
  | 'draft'
  | 'in_progress'
  | 'awaiting_cr_review'
  | 'confirmed'
  | 'expired_incomplete';

export type AttendanceEntryStatus = 'present' | 'absent' | 'late' | 'unmarked';

export type AttendanceGenderScope = 'male' | 'female' | 'all';

export type AttendanceActorRole = 'cr' | 'gr' | 'assistant' | 'teacher' | 'master_admin' | 'system';

export interface AttendanceGenderTrackState {
  gender?: 'male' | 'female';
  genderScope?: 'male' | 'female';
  representativeRole?: 'cr' | 'gr';
  workflowStatus?: AttendanceWorkflowStatus;
  finalized: boolean;
  finalizedAt: string | null;
  finalizedByUid?: string | null;
  finalizedByName?: string | null;
  finalizedByEmail?: string | null;
  submittedByUid?: string | null;
  submittedByName?: string | null;
  submittedAt?: string | null;
  confirmedByUid?: string | null;
  confirmedByName?: string | null;
  confirmedByEmail?: string | null;
  confirmedAt?: string | null;
  totalEnrolled: number;
  presentCount: number;
  absentCount: number;
  lateCount?: number;
  unmarkedCount?: number;
  total?: number;
  present?: number;
  absent?: number;
  late?: number;
  unmarked?: number;
  marked?: number;
  attendancePercentage: number;
  currentAssistantTaskId?: string | null;
  currentAssistantUid?: string | null;
  currentAssistantName?: string | null;
  currentAssistantRollNumber?: string | null;
  currentAssistantStatus?: AttendanceAssistantTaskStatus | null;
  currentAssistantExpiresAt?: string | null;
  currentAssistantExpiresAtMs?: number | null;
}

export type AttendanceAssistantTaskStatus =
  | 'active'
  | 'in_progress'
  | 'submitted'
  | 'revoked'
  | 'expired'
  | 'completed';

export type PhysicalPresenceConfirmationMethod =
  | 'in_person'
  | 'phone_call'
  | 'whatsapp'
  | 'other';

export type AttendanceShareStatus =
  | 'not_shared'
  | 'share_prepared'
  | 'whatsapp_opened'
  | 'user_confirmed_sent'
  | 'share_failed';

export type AttendanceShareMethod = 'web_share' | 'wa_link' | 'download_only';

export interface DailyAttendanceRosterMember {
  studentUid: string;
  enrollmentId: string;
  studentName: string;
  rollNumber: string;
  studentEmail?: string;
  gender?: 'male' | 'female';
}

export interface DailyAttendanceEntry {
  studentUid: string;
  enrollmentId: string;
  studentName: string;
  rollNumber: string;
  studentEmail?: string;
  gender?: 'male' | 'female';
  status: AttendanceEntryStatus;
  markedByUid: string | null;
  markedByName: string | null;
  markedByRole: AttendanceActorRole | null;
  markedAt: string | null;
  updatedByUid: string | null;
  updatedByName: string | null;
  updatedAt: string | null;
  revision: number;
  notes?: string;
}

export interface DailyAttendanceRecordDoc {
  id: string; // Deterministic whole-section daily key: "{cleanClass}_{YYYY-MM-DD}"
  institutionId: string;
  classId: string; // Canonical display label e.g. "BSCS 3A" (kept compatible with AttendanceSession.classId)
  academicClassId?: string; // Firestore academicClasses doc id
  className: string;
  sectionId: string;
  sectionName: string;
  assignedClass: string;
  academicSession?: string | null;
  date: string; // YYYY-MM-DD (compatible with AttendanceSession.date)
  attendanceDate: string; // YYYY-MM-DD
  displayDate: string;
  dayOfWeek: string;
  // Originating scheduled session linkage
  sourceScheduledSessionId: string | null;
  sourceSubjectId: string | null;
  sourceSubjectName: string | null;
  sourceSubjectCode: string | null;
  sourceTeacherUid: string | null;
  sourceTeacherAssignmentId: string | null;
  sourceTeacherName: string | null;
  sourceRoom: string | null;
  sourceStartTime: string | null;
  sourceEndTime: string | null;
  sourceDisplayTime: string | null;
  // Compatibility aliases for existing AttendanceSession consumers
  subjectId?: string;
  subjectName?: string;
  subjectCode?: string;
  teacherName?: string;
  room?: string;
  startTime?: string;
  endTime?: string;
  displayTime?: string;
  occurrenceId?: string;
  status: 'upcoming' | 'pending' | 'done';
  workflowStatus: AttendanceWorkflowStatus;
  finalized: boolean;
  finalizedAt: string;
  // Roster & Entries
  rosterSnapshot: DailyAttendanceRosterMember[];
  entries: Record<string, DailyAttendanceEntry>; // Keyed by canonical studentUid
  records: Record<
    string,
    {
      studentId: string;
      studentUid?: string;
      studentName: string;
      studentEmail?: string;
      rollNumber: string;
      gender?: 'male' | 'female';
      status: 'present' | 'absent';
      notes?: string;
    }
  >; // Backward-compatible map keyed by rollNumber for legacy reports/progress views
  totalEnrolled: number;
  presentCount: number;
  absentCount: number;
  lateCount: number;
  unmarkedCount: number;
  attendancePercentage: number;
  // Independent Boys (CR) and Girls (GR) track states within the single daily section record
  maleTrack?: AttendanceGenderTrackState;
  femaleTrack?: AttendanceGenderTrackState;
  // Active/last assistant delegation pointer
  currentAssistantTaskId: string | null;
  currentAssistantUid: string | null;
  currentAssistantName: string | null;
  currentAssistantRollNumber: string | null;
  currentAssistantStatus: AttendanceAssistantTaskStatus | null;
  currentAssistantExpiresAt: string | null;
  currentAssistantExpiresAtMs: number | null;
  // Submission & Official CR Confirmation
  recordedByUid: string;
  recordedByName: string;
  recordedByEmail: string;
  submittedByUid: string | null;
  submittedByName: string | null;
  submittedAt: string | null;
  confirmedByUid: string | null;
  confirmedByName: string | null;
  confirmedByEmail: string | null;
  confirmedAt: string | null;
  // Share state
  shareStatus: AttendanceShareStatus;
  lastSharedAt: string | null;
  lastSharedByUid: string | null;
  lastSharedByName: string | null;
  lastSharedByRole: AttendanceActorRole | null;
  lastSharedTeacherUid: string | null;
  lastSharedTeacherName: string | null;
  // Cutoff & audit metadata
  cutoffTimeKarachi: string; // HH:mm
  cutoffAtMs: number;
  revision: number;
  pdfReportStatus: 'pending' | 'generated' | 'failed';
  createdAt: string;
  updatedAt: string;
}

export interface AttendanceAssistantTaskDoc {
  id: string;
  institutionId: string;
  classId: string; // Display class label e.g. "BSCS 3A"
  academicClassId?: string;
  className: string;
  sectionId: string;
  sectionName: string;
  assignedClass: string;
  attendanceRecordId: string;
  attendanceDate: string; // YYYY-MM-DD
  scheduledSessionId: string | null;
  teacherUid: string | null;
  assistantUid: string;
  assistantName: string;
  assistantRollNumber: string;
  assistantEmail: string;
  assistantIsCR: boolean;
  assistantIsGR?: boolean;
  genderScope?: 'male' | 'female';
  representativeRole?: 'cr' | 'gr';
  crUid: string;
  crName: string;
  crEmail: string;
  assignedByUid: string;
  assignedByName: string;
  assignedByRole: 'cr' | 'gr' | 'teacher' | 'master_admin';
  isEmergencyDelegation: boolean;
  emergencyReason?: string | null;
  physicalPresenceConfirmed: boolean;
  presenceConfirmedByUid: string;
  presenceConfirmedAt: string;
  presenceConfirmationMethod: PhysicalPresenceConfirmationMethod;
  status: AttendanceAssistantTaskStatus;
  assignedAt: string;
  startedAt: string | null;
  expiresAt: string;
  expiresAtMs: number;
  submittedAt: string | null;
  completedAt: string | null;
  revokedAt: string | null;
  revokedByUid: string | null;
  revocationReason: string | null;
  replacedByTaskId: string | null;
  updatedAt: string;
}

export interface AttendanceShareHistoryDoc {
  id: string;
  attendanceRecordId: string;
  attendanceDate: string;
  classId: string;
  sectionId: string;
  scheduledSessionId: string | null;
  subjectName: string | null;
  teacherUid: string;
  teacherName: string;
  sharingActorUid: string;
  sharingActorName: string;
  sharingActorRole: AttendanceActorRole;
  shareStatus: AttendanceShareStatus;
  method: AttendanceShareMethod;
  reportConfirmationState: 'confirmed_by_cr' | 'awaiting_cr_confirmation';
  messagePreview: string;
  initiatedAt: string;
  whatsappOpenedAt: string | null;
  confirmedSentAt: string | null;
  failureReason: string | null;
  updatedAt: string;
}

export interface AttendanceAuditEventDoc {
  id: string;
  attendanceRecordId: string;
  attendanceDate: string;
  classId: string;
  sectionId: string;
  actorUid: string;
  actorName: string;
  actorRole: AttendanceActorRole;
  operation:
    | 'record_initialized'
    | 'assistant_assigned'
    | 'assistant_revoked'
    | 'assistant_replaced'
    | 'assistant_task_expired'
    | 'draft_saved'
    | 'submitted_to_cr'
    | 'direct_teacher_share_initiated'
    | 'share_status_updated'
    | 'cr_entry_edited'
    | 'cr_confirmed'
    | 'daily_cutoff_expired';
  taskId?: string | null;
  affectedStudentUid?: string | null;
  previousValue?: unknown;
  newValue?: unknown;
  details: string;
  createdAt: string;
}

export interface EligibleAttendanceAssistantCandidate {
  studentUid: string;
  enrollmentId: string;
  studentName: string;
  rollNumber: string;
  studentEmail: string;
  classId: string;
  className: string;
  sectionId: string;
  sectionName: string;
  assignedClass: string;
  gender?: 'male' | 'female';
  isCR: boolean;
  isGR?: boolean;
  isCurrentAssistant: boolean;
}

export interface ResolvedScheduledSessionInfo {
  scheduledSessionId: string;
  entryId: string;
  subjectId: string;
  subjectName: string;
  subjectCode: string;
  teacherName: string;
  teacherEmail?: string;
  teacherUid?: string;
  teacherAssignmentId?: string;
  room: string;
  startTime: string;
  endTime: string;
  displayTime: string;
  day: string;
  date: string;
  status: 'upcoming' | 'live' | 'completed' | 'rescheduled' | 'cancelled';
}

export type LiveTimetableAttendanceMode =
  | 'before_class'
  | 'live_class'
  | 'previous_class_pending'
  | 'free_period'
  | 'schedule_conflict'
  | 'completed'
  | 'expired'
  | 'no_classes';

export interface LiveTimetableAttendanceEvaluation {
  mode: LiveTimetableAttendanceMode;
  attendanceDate: string;
  karachiTime: string; // HH:mm
  karachiMinutes: number;
  dayName: string;
  cutoffHHmm: string;
  cutoffAtMs: number;
  isAfterCutoff: boolean;
  isFreePeriod: boolean;
  canMarkNow: boolean;
  isPreviousRecovery: boolean;
  liveSession: ResolvedScheduledSessionInfo | null;
  previousPendingSession: ResolvedScheduledSessionInfo | null;
  nextSession: ResolvedScheduledSessionInfo | null;
  conflictSessions: ResolvedScheduledSessionInfo[];
  allDaySessions: ResolvedScheduledSessionInfo[];
  statusMessage: string;
}

export interface AttendanceEntryCounts {
  total: number;
  marked: number;
  present: number;
  absent: number;
  late: number;
  unmarked: number;
  attendancePercentage: number;
}

export interface WhatsAppPhoneNormalizationResult {
  valid: boolean;
  normalizedE164: string;
  waDigits: string;
  countryCode: string;
  error?: string;
}

/**
 * Generates the canonical deterministic whole-section daily attendance record ID.
 * Compatible with existing attendanceService.getSessionKey(classId, date).
 */
export function getDeterministicDailyAttendanceId(
  sectionOrClassKey: string,
  attendanceDate: string
): string {
  const cleanClass = String(sectionOrClassKey || '')
    .trim()
    .replace(/\s+/g, '_')
    .replace(/[^a-zA-Z0-9_-]/g, '_');
  const cleanDate = String(attendanceDate || '').trim();
  return `${cleanClass}_${cleanDate}`;
}

/**
 * Formats YYYY-MM-DD in Asia/Karachi (UTC+5, no DST).
 */
export function getKarachiDateString(nowMs = Date.now()): string {
  return getKarachiDateTime(new Date(nowMs)).dateString;
}

/**
 * Returns Asia/Karachi display date e.g. "Nov 23, 2026".
 */
export function formatDisplayDateFromIso(dateStr: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr || '').trim());
  if (!match) return dateStr;
  const dt = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 12, 0, 0));
  return dt.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

/**
 * Validates HH:mm cutoff format.
 */
export function normalizeCutoffHHmm(raw?: string | null): string {
  const trimmed = String(raw || '').trim();
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(trimmed);
  return match ? `${match[1]}:${match[2]}` : DEFAULT_ATTENDANCE_CUTOFF_HHMM;
}

/**
 * Computes the exact UTC epoch millisecond timestamp for an Asia/Karachi attendance-day cutoff.
 * Asia/Karachi is permanently UTC+05:00 with no Daylight Saving Time.
 */
export function computeKarachiDayCutoffMs(
  attendanceDate: string,
  cutoffHHmm: string = DEFAULT_ATTENDANCE_CUTOFF_HHMM
): number {
  const dateMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(attendanceDate || '').trim());
  const normalizedCutoff = normalizeCutoffHHmm(cutoffHHmm);
  const timeMatch = /^(\d{2}):(\d{2})$/.exec(normalizedCutoff);

  if (!dateMatch || !timeMatch) {
    // Fallback to end of today in Karachi
    const fallbackDate = getKarachiDateString();
    return computeKarachiDayCutoffMs(fallbackDate, DEFAULT_ATTENDANCE_CUTOFF_HHMM);
  }

  const year = Number(dateMatch[1]);
  const month = Number(dateMatch[2]);
  const day = Number(dateMatch[3]);
  const hour = Number(timeMatch[1]);
  const minute = Number(timeMatch[2]);

  // Karachi local time (UTC+5) -> UTC = local - 5 hours, at second 59.999
  return Date.UTC(year, month - 1, day, hour - 5, minute, 59, 999);
}

/**
 * Checks whether a temporary attendance assistant task is currently active and unexpired.
 */
export function isAttendanceAssistantTaskEffectivelyActive(
  task: Pick<AttendanceAssistantTaskDoc, 'status' | 'expiresAtMs'> | null | undefined,
  nowMs = Date.now()
): boolean {
  if (!task) return false;
  if (task.status !== 'active' && task.status !== 'in_progress') return false;
  return typeof task.expiresAtMs === 'number' && Number.isFinite(task.expiresAtMs) && task.expiresAtMs > nowMs;
}

/**
 * Formats 24h HH:mm into a clean 12-hour display string (e.g. "09:00 AM").
 */
export function formatTime24To12(time24: string): string {
  const [hStr, mStr] = String(time24 || '00:00').split(':');
  const h = Number(hStr);
  const m = Number(mStr);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return time24;
  const suffix = h >= 12 ? 'PM' : 'AM';
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${String(h12).padStart(2, '0')}:${String(m).padStart(2, '0')} ${suffix}`;
}

function toResolvedSessionInfo(
  occ: DailyScheduleOccurrence,
  dateStr: string,
  currentMin: number
): ResolvedScheduledSessionInfo {
  const anyOcc = occ as any;
  const startTime = String(anyOcc.effectiveStartTime || occ.startTime || '00:00');
  const endTime = String(anyOcc.effectiveEndTime || occ.endTime || '00:00');
  const isCancelled = Boolean(occ.isCancelled || occ.status === 'cancelled');
  const isRescheduled = Boolean(occ.isRescheduled || occ.status === 'rescheduled');

  const startMin = timeStringToMinutes(startTime);
  const endMin = timeStringToMinutes(endTime);
  let status: ResolvedScheduledSessionInfo['status'] = 'upcoming';
  if (isCancelled) {
    status = 'cancelled';
  } else if (currentMin >= startMin && currentMin < endMin) {
    status = 'live';
  } else if (currentMin >= endMin) {
    status = 'completed';
  } else if (isRescheduled) {
    status = 'rescheduled';
  }

  const cleanTime = startTime.replace(/[^0-9]/g, '');
  const entryId = String(occ.entryId || occ.id || 'slot');
  const scheduledSessionId = `${entryId}_${dateStr}_${cleanTime}`;

  return {
    scheduledSessionId,
    entryId,
    subjectId: occ.subjectId || occ.subjectCode || occ.code || entryId,
    subjectName: occ.subjectName || 'Scheduled Class',
    subjectCode: occ.subjectCode || occ.code || '',
    teacherName: String(anyOcc.effectiveTeacher || occ.teacherName || 'Assigned Instructor'),
    teacherEmail: anyOcc.teacherEmail,
    teacherUid: anyOcc.teacherUid,
    teacherAssignmentId: anyOcc.teacherAssignmentId,
    room: String(anyOcc.effectiveRoom || occ.room || ''),
    startTime,
    endTime,
    displayTime: `${formatTime24To12(startTime)} – ${formatTime24To12(endTime)}`,
    day: occ.day,
    date: dateStr,
    status,
  };
}

/**
 * Authoritative live timetable evaluator for Smart Live Attendance.
 * Strictly enforces:
 * - Asia/Karachi time
 * - Before class start -> no live attendance action
 * - Overlapping active classes -> schedule_conflict (never picks arbitrary teacher)
 * - Cancelled classes -> excluded from live availability
 * - Confirmed daily record -> completed (never duplicates daily record on later classes)
 * - Ended class with incomplete daily attendance -> previous_class_pending ("Fill Previous Class Attendance")
 * - Free period between classes -> does NOT open a new session; only exposes previous_class_pending if earlier class was missed
 * - Past daily cutoff -> expired
 */
export function evaluateLiveTimetableAttendanceState(params: {
  schedule: RecurringSchedule | null;
  overrides?: ScheduleOverrideItem[];
  existingDailyRecord?: Pick<
    DailyAttendanceRecordDoc,
    | 'workflowStatus'
    | 'finalized'
    | 'sourceScheduledSessionId'
    | 'attendanceDate'
    | 'cutoffTimeKarachi'
    | 'cutoffAtMs'
  > | null;
  nowMs?: number;
  targetDate?: string;
  cutoffHHmm?: string;
}): LiveTimetableAttendanceEvaluation {
  const nowMs = params.nowMs ?? Date.now();
  const karachi = getKarachiDateTime(new Date(nowMs));
  const karachiTime = karachi.time;
  const karachiMinutes = karachi.totalMinutes;
  const dayName = WEEKDAY_FULL_NAMES[karachi.weekday] || karachi.weekday;
  const attendanceDate = params.targetDate || karachi.dateString;
  const cutoffHHmm = normalizeCutoffHHmm(
    params.cutoffHHmm || params.existingDailyRecord?.cutoffTimeKarachi || DEFAULT_ATTENDANCE_CUTOFF_HHMM
  );
  const cutoffAtMs =
    params.existingDailyRecord?.cutoffAtMs && Number.isFinite(params.existingDailyRecord.cutoffAtMs)
      ? params.existingDailyRecord.cutoffAtMs
      : computeKarachiDayCutoffMs(attendanceDate, cutoffHHmm);
  const isAfterCutoff = nowMs > cutoffAtMs;

  const isTargetToday = attendanceDate === karachi.dateString;
  const isTargetPast = attendanceDate < karachi.dateString;
  const effectiveMinutes = isTargetToday ? karachiMinutes : isTargetPast ? 24 * 60 + 1 : -1;

  const rawOccurrences = params.schedule
    ? getOccurrencesForDate(params.schedule, attendanceDate, params.overrides || [])
    : [];

  const allDaySessions = rawOccurrences.map((occ) =>
    toResolvedSessionInfo(occ, attendanceDate, effectiveMinutes)
  );
  const activeDaySessions = allDaySessions.filter((s) => s.status !== 'cancelled');

  const isConfirmed =
    params.existingDailyRecord?.workflowStatus === 'confirmed' ||
    params.existingDailyRecord?.finalized === true;

  if (isConfirmed) {
    return {
      mode: 'completed',
      attendanceDate,
      karachiTime,
      karachiMinutes,
      dayName,
      cutoffHHmm,
      cutoffAtMs,
      isAfterCutoff,
      isFreePeriod: false,
      canMarkNow: false,
      isPreviousRecovery: false,
      liveSession: null,
      previousPendingSession: null,
      nextSession: activeDaySessions.find((s) => timeStringToMinutes(s.startTime) > effectiveMinutes) || null,
      conflictSessions: [],
      allDaySessions,
      statusMessage: 'Official daily attendance for this section is already confirmed for this date.',
    };
  }

  if (isAfterCutoff || params.existingDailyRecord?.workflowStatus === 'expired_incomplete') {
    return {
      mode: 'expired',
      attendanceDate,
      karachiTime,
      karachiMinutes,
      dayName,
      cutoffHHmm,
      cutoffAtMs,
      isAfterCutoff: true,
      isFreePeriod: false,
      canMarkNow: false,
      isPreviousRecovery: false,
      liveSession: null,
      previousPendingSession: null,
      nextSession: null,
      conflictSessions: [],
      allDaySessions,
      statusMessage: `Attendance cutoff (${formatTime24To12(cutoffHHmm)} PKT) has passed for ${formatDisplayDateFromIso(attendanceDate)}. Incomplete temporary access has expired.`,
    };
  }

  if (activeDaySessions.length === 0) {
    return {
      mode: 'no_classes',
      attendanceDate,
      karachiTime,
      karachiMinutes,
      dayName,
      cutoffHHmm,
      cutoffAtMs,
      isAfterCutoff: false,
      isFreePeriod: true,
      canMarkNow: false,
      isPreviousRecovery: false,
      liveSession: null,
      previousPendingSession: null,
      nextSession: null,
      conflictSessions: [],
      allDaySessions,
      statusMessage:
        allDaySessions.length > 0
          ? 'All scheduled classes for this date have been cancelled.'
          : 'No published classes are scheduled for this section today.',
    };
  }

  const liveMatches = activeDaySessions.filter((s) => {
    const startMin = timeStringToMinutes(s.startTime);
    const endMin = timeStringToMinutes(s.endTime);
    return effectiveMinutes >= startMin && effectiveMinutes < endMin;
  });

  const endedSessions = activeDaySessions.filter(
    (s) => effectiveMinutes >= timeStringToMinutes(s.endTime)
  );
  const upcomingSessions = activeDaySessions.filter(
    (s) => effectiveMinutes < timeStringToMinutes(s.startTime)
  );
  const nextSession = upcomingSessions[0] || null;

  // Detect overlapping live timetable entries -> refuse ambiguous teacher/session selection
  if (liveMatches.length > 1) {
    return {
      mode: 'schedule_conflict',
      attendanceDate,
      karachiTime,
      karachiMinutes,
      dayName,
      cutoffHHmm,
      cutoffAtMs,
      isAfterCutoff: false,
      isFreePeriod: false,
      canMarkNow: false,
      isPreviousRecovery: false,
      liveSession: null,
      previousPendingSession: null,
      nextSession,
      conflictSessions: liveMatches,
      allDaySessions,
      statusMessage:
        'Schedule conflict detected: multiple overlapping classes are scheduled at this time. Please resolve the timetable conflict before marking or sharing attendance.',
    };
  }

  // Exact single live scheduled class
  if (liveMatches.length === 1) {
    const live = liveMatches[0];
    return {
      mode: 'live_class',
      attendanceDate,
      karachiTime,
      karachiMinutes,
      dayName,
      cutoffHHmm,
      cutoffAtMs,
      isAfterCutoff: false,
      isFreePeriod: false,
      canMarkNow: true,
      isPreviousRecovery: false,
      liveSession: live,
      previousPendingSession: null,
      nextSession,
      conflictSessions: [],
      allDaySessions,
      statusMessage: `Live class in progress: ${live.subjectName} (${live.displayTime}).`,
    };
  }

  // Not currently in a live class -> check if earlier scheduled class(es) ended without confirmed attendance
  if (endedSessions.length > 0) {
    // Prefer the originating session linked to the existing daily record if still present, otherwise the most recently ended session
    const linked = params.existingDailyRecord?.sourceScheduledSessionId
      ? endedSessions.find(
          (s) => s.scheduledSessionId === params.existingDailyRecord?.sourceScheduledSessionId
        )
      : null;
    const recoverySession = linked || endedSessions[endedSessions.length - 1];

    return {
      mode: 'previous_class_pending',
      attendanceDate,
      karachiTime,
      karachiMinutes,
      dayName,
      cutoffHHmm,
      cutoffAtMs,
      isAfterCutoff: false,
      isFreePeriod: upcomingSessions.length > 0,
      canMarkNow: true,
      isPreviousRecovery: true,
      liveSession: null,
      previousPendingSession: recoverySession,
      nextSession,
      conflictSessions: [],
      allDaySessions,
      statusMessage: upcomingSessions.length > 0
        ? `Free period — Previous class attendance (${recoverySession.subjectName}) is still pending and can be completed before cutoff.`
        : `Previous class attendance (${recoverySession.subjectName}) is still pending and can be completed before ${formatTime24To12(cutoffHHmm)} PKT.`,
    };
  }

  // Before the first class of the day starts
  return {
    mode: 'before_class',
    attendanceDate,
    karachiTime,
    karachiMinutes,
    dayName,
    cutoffHHmm,
    cutoffAtMs,
    isAfterCutoff: false,
    isFreePeriod: false,
    canMarkNow: false,
    isPreviousRecovery: false,
    liveSession: null,
    previousPendingSession: null,
    nextSession,
    conflictSessions: [],
    allDaySessions,
    statusMessage: nextSession
      ? `Attendance will unlock when ${nextSession.subjectName} starts at ${formatTime24To12(nextSession.startTime)} PKT.`
      : 'No live class is currently in session.',
  };
}

/**
 * Computes exact attendance counts without ever silently converting unmarked rows to absent.
 */
export function computeAttendanceEntryCounts(
  entries: Record<string, Pick<DailyAttendanceEntry, 'status'>> | ReadonlyArray<Pick<DailyAttendanceEntry, 'status'>>
): AttendanceEntryCounts {
  const list = Array.isArray(entries) ? entries : Object.values(entries || {});
  const total = list.length;
  let present = 0;
  let absent = 0;
  let late = 0;
  let unmarked = 0;

  for (const row of list) {
    if (row.status === 'present') present += 1;
    else if (row.status === 'absent') absent += 1;
    else if (row.status === 'late') late += 1;
    else unmarked += 1;
  }

  const marked = present + absent + late;
  // Attendance percentage counts present + late against total enrolled (when enrolled > 0)
  const effectivePresent = present + late;
  const attendancePercentage =
    total > 0 ? Math.round((effectivePresent / total) * 100) : 0;

  return {
    total,
    marked,
    present,
    absent,
    late,
    unmarked,
    attendancePercentage,
  };
}

/**
 * Normalizes Pakistani (and standard E.164 international) WhatsApp phone numbers cleanly.
 * Supports:
 * - 03001234567 -> +923001234567
 * - 0300-1234567 -> +923001234567
 * - +92 300 1234567 -> +923001234567
 * - 00923001234567 -> +923001234567
 * - 923001234567 -> +923001234567
 * - 3001234567 -> +923001234567
 */
export function normalizePakistaniWhatsAppNumber(
  raw: string | null | undefined
): WhatsAppPhoneNormalizationResult {
  const input = String(raw || '').trim();
  if (!input) {
    return {
      valid: false,
      normalizedE164: '',
      waDigits: '',
      countryCode: '',
      error: 'Teacher WhatsApp number is not registered.',
    };
  }

  // Reject alphabetic junk
  if (/[a-zA-Z]/.test(input)) {
    return {
      valid: false,
      normalizedE164: '',
      waDigits: '',
      countryCode: '',
      error: 'WhatsApp number contains invalid characters.',
    };
  }

  const stripped = input.replace(/[\s\-().]/g, '');
  let digits = '';

  if (stripped.startsWith('+')) {
    digits = stripped.slice(1);
  } else if (stripped.startsWith('00')) {
    digits = stripped.slice(2);
  } else if (/^03\d{9}$/.test(stripped)) {
    digits = `92${stripped.slice(1)}`;
  } else if (/^3\d{9}$/.test(stripped)) {
    digits = `92${stripped}`;
  } else if (/^923\d{9}$/.test(stripped)) {
    digits = stripped;
  } else if (/^0\d{9,10}$/.test(stripped)) {
    digits = `92${stripped.slice(1)}`;
  } else {
    digits = stripped;
  }

  if (!/^\d+$/.test(digits)) {
    return {
      valid: false,
      normalizedE164: '',
      waDigits: '',
      countryCode: '',
      error: 'WhatsApp number must contain valid digits only.',
    };
  }

  // Pakistani mobile validation when country code is 92
  if (digits.startsWith('92')) {
    if (!/^923\d{9}$/.test(digits)) {
      return {
        valid: false,
        normalizedE164: '',
        waDigits: '',
        countryCode: '92',
        error: 'Pakistani WhatsApp mobile number must be in 03XX-XXXXXXX or +92 3XX XXXXXXX format.',
      };
    }
    return {
      valid: true,
      normalizedE164: `+${digits}`,
      waDigits: digits,
      countryCode: '92',
    };
  }

  // International E.164 fallback (10-15 digits)
  if (digits.length < 10 || digits.length > 15) {
    return {
      valid: false,
      normalizedE164: '',
      waDigits: '',
      countryCode: '',
      error: 'WhatsApp number length is invalid (expected 10–15 digits in E.164 format).',
    };
  }

  return {
    valid: true,
    normalizedE164: `+${digits}`,
    waDigits: digits,
    countryCode: digits.slice(0, 2),
  };
}

/**
 * Builds the dynamic, authoritative WhatsApp message sent to the scheduled teacher.
 */
export function buildTeacherWhatsAppMessage(params: {
  teacherName: string;
  subjectName: string;
  subjectCode?: string | null;
  className: string;
  sectionName?: string | null;
  attendanceDate: string;
  displayDate?: string;
  scheduledTime?: string | null;
  presentCount: number;
  absentCount: number;
  lateCount?: number;
  unmarkedCount?: number;
  totalEnrolled: number;
  markedByName: string;
  markedByRoleLabel: string;
  isConfirmedByCR: boolean;
}): string {
  const cleanTeacher = params.teacherName?.trim() || 'Sir/Madam';
  const subjectLabel = params.subjectCode
    ? `${params.subjectName} (${params.subjectCode})`
    : params.subjectName || 'Scheduled Class';
  const sectionLabel = params.sectionName
    ? `${params.className} — ${params.sectionName}`
    : params.className;
  const dateLabel = params.displayDate || formatDisplayDateFromIso(params.attendanceDate);
  const statusLine = params.isConfirmedByCR
    ? 'Status: Official Attendance Confirmed by CR'
    : 'Status: Submitted by Attendance Assistant (Awaiting CR Confirmation)';

  const extraLines: string[] = [];
  if (params.lateCount && params.lateCount > 0) {
    extraLines.push(`Late: ${params.lateCount}`);
  }
  if (params.unmarkedCount && params.unmarkedCount > 0) {
    extraLines.push(`Unmarked (Pending CR Review): ${params.unmarkedCount}`);
  }

  return [
    `Assalam-o-Alaikum ${cleanTeacher},`,
    '',
    'Please find attached the class attendance report:',
    `Class / Section: ${sectionLabel}`,
    `Subject: ${subjectLabel}`,
    `Date: ${dateLabel}`,
    ...(params.scheduledTime ? [`Scheduled Time: ${params.scheduledTime}`] : []),
    `Total Students: ${params.totalEnrolled}`,
    `Present: ${params.presentCount}`,
    `Absent: ${params.absentCount}`,
    ...extraLines,
    `Marked By: ${params.markedByName} (${params.markedByRoleLabel})`,
    statusLine,
    '',
    '— AWKUM ClassHub',
  ].join('\n');
}

/**
 * Sorts attendance roster rows deterministically by roll number, then name, then UID.
 */
export function sortAttendanceEntries<
  T extends Pick<DailyAttendanceEntry, 'rollNumber' | 'studentName' | 'studentUid'>
>(rows: ReadonlyArray<T>): T[] {
  return [...rows].sort((a, b) => {
    const rollCmp = (a.rollNumber || '').localeCompare(b.rollNumber || '', undefined, {
      numeric: true,
      sensitivity: 'base',
    });
    if (rollCmp !== 0) return rollCmp;
    const nameCmp = (a.studentName || '').localeCompare(b.studentName || '', undefined, {
      sensitivity: 'base',
    });
    if (nameCmp !== 0) return nameCmp;
    return (a.studentUid || '').localeCompare(b.studentUid || '');
  });
}

export function normalizeAttendanceEntryGender(
  gender?: unknown
): 'male' | 'female' {
  return String(gender || '').trim().toLowerCase() === 'female' ? 'female' : 'male';
}

export function computeGenderTrackSummary(
  entries: Record<string, DailyAttendanceEntry>,
  gender: AttendanceGenderScope,
  existingTrack?: Partial<AttendanceGenderTrackState> | null
): AttendanceGenderTrackState {
  const scopedEntries: Record<string, DailyAttendanceEntry> = {};
  for (const [uid, entry] of Object.entries(entries || {})) {
    if (gender === 'all' || normalizeAttendanceEntryGender(entry?.gender) === gender) {
      scopedEntries[uid] = entry;
    }
  }
  const counts = computeAttendanceEntryCounts(scopedEntries);
  const resolvedGender: 'male' | 'female' = gender === 'female' ? 'female' : 'male';
  const finalized = Boolean(existingTrack?.finalized);
  const workflowStatus: AttendanceWorkflowStatus =
    existingTrack?.workflowStatus ||
    (finalized ? 'confirmed' : counts.marked > 0 ? 'in_progress' : 'draft');
  return {
    gender: resolvedGender,
    genderScope: resolvedGender,
    representativeRole: resolvedGender === 'female' ? 'gr' : 'cr',
    workflowStatus,
    finalized,
    finalizedAt: existingTrack?.finalizedAt || null,
    finalizedByUid: existingTrack?.finalizedByUid || existingTrack?.confirmedByUid || null,
    finalizedByName: existingTrack?.finalizedByName || existingTrack?.confirmedByName || null,
    finalizedByEmail: existingTrack?.finalizedByEmail || existingTrack?.confirmedByEmail || null,
    submittedByUid: existingTrack?.submittedByUid ?? null,
    submittedByName: existingTrack?.submittedByName ?? null,
    submittedAt: existingTrack?.submittedAt ?? null,
    confirmedByUid: existingTrack?.confirmedByUid ?? existingTrack?.finalizedByUid ?? null,
    confirmedByName: existingTrack?.confirmedByName ?? existingTrack?.finalizedByName ?? null,
    confirmedByEmail: existingTrack?.confirmedByEmail ?? existingTrack?.finalizedByEmail ?? null,
    confirmedAt: existingTrack?.confirmedAt ?? existingTrack?.finalizedAt ?? null,
    totalEnrolled: counts.total,
    presentCount: counts.present,
    absentCount: counts.absent,
    lateCount: counts.late,
    unmarkedCount: counts.unmarked,
    total: counts.total,
    present: counts.present,
    absent: counts.absent,
    late: counts.late,
    unmarked: counts.unmarked,
    marked: counts.marked,
    attendancePercentage: counts.attendancePercentage,
    currentAssistantTaskId: existingTrack?.currentAssistantTaskId ?? null,
    currentAssistantUid: existingTrack?.currentAssistantUid ?? null,
    currentAssistantName: existingTrack?.currentAssistantName ?? null,
    currentAssistantRollNumber: existingTrack?.currentAssistantRollNumber ?? null,
    currentAssistantStatus: existingTrack?.currentAssistantStatus ?? null,
    currentAssistantExpiresAt: existingTrack?.currentAssistantExpiresAt ?? null,
    currentAssistantExpiresAtMs: existingTrack?.currentAssistantExpiresAtMs ?? null,
  };
}

export type CombinedSectionTrackStatus =
  | 'completed'
  | 'boys_only'
  | 'girls_only'
  | 'pending'
  | 'empty';

export interface CombinedGenderTrackSummary {
  enrolled: number;
  present: number;
  absent: number;
  percentage: number;
  finalized: boolean;
  repName: string | null;
  repEmail: string | null;
  finalizedAt: string | null;
}

export interface CombinedSectionAttendanceSummary {
  status: CombinedSectionTrackStatus;
  statusLabel: string;
  allTracksFinalized: boolean;
  hasAnyTrackFinalized: boolean;
  combinedEnrolled: number;
  combinedMarkedEnrolled: number;
  combinedPresent: number;
  combinedAbsent: number;
  combinedPercentage: number;
  boys: CombinedGenderTrackSummary;
  girls: CombinedGenderTrackSummary;
  authorityLabel: string;
}

export interface SectionRepresentativeCoverage {
  hasCR: boolean;
  hasGR: boolean;
  missingCR: boolean;
  missingGR: boolean;
  hasFullCoverage: boolean;
  missingBoth: boolean;
}

export function computeSectionRepresentativeCoverage(params: {
  hasCR: boolean;
  hasGR: boolean;
}): SectionRepresentativeCoverage {
  const hasCR = Boolean(params.hasCR);
  const hasGR = Boolean(params.hasGR);
  return {
    hasCR,
    hasGR,
    missingCR: !hasCR,
    missingGR: !hasGR,
    hasFullCoverage: hasCR && hasGR,
    missingBoth: !hasCR && !hasGR,
  };
}

export interface CombinedAttendanceSessionLike {
  finalized?: boolean;
  finalizedAt?: string | null;
  recordedByName?: string | null;
  recordedByEmail?: string | null;
  totalEnrolled?: number;
  presentCount?: number;
  absentCount?: number;
  attendancePercentage?: number;
  maleTrack?: Partial<AttendanceGenderTrackState> | null;
  femaleTrack?: Partial<AttendanceGenderTrackState> | null;
  records?: Record<
    string,
    {
      gender?: string;
      status?: string;
    }
  > | null;
}

export function computeCombinedSectionAttendanceSummary(params: {
  session?: CombinedAttendanceSessionLike | null;
  enrolledMaleCount?: number;
  enrolledFemaleCount?: number;
  assignedCRName?: string | null;
  assignedGRName?: string | null;
}): CombinedSectionAttendanceSummary {
  const {
    session,
    enrolledMaleCount,
    enrolledFemaleCount,
    assignedCRName,
    assignedGRName,
  } = params;

  const records = Object.values(session?.records || {});
  const maleRecords = records.filter(
    (r) => normalizeAttendanceEntryGender(r?.gender) === 'male'
  );
  const femaleRecords = records.filter(
    (r) => normalizeAttendanceEntryGender(r?.gender) === 'female'
  );

  const legacyOnlyFlag = Boolean(
    session?.finalized && !session?.maleTrack && !session?.femaleTrack
  );

  const maleTrack = session?.maleTrack;
  const femaleTrack = session?.femaleTrack;

  const boysFinalized = Boolean(
    maleTrack?.finalized || (legacyOnlyFlag && (maleRecords.length > 0 || femaleRecords.length === 0))
  );
  const girlsFinalized = Boolean(
    femaleTrack?.finalized || (legacyOnlyFlag && femaleRecords.length > 0)
  );

  const boysRecordTotal = maleRecords.length;
  const boysRecordPresent = maleRecords.filter(
    (r) => r?.status === 'present' || r?.status === 'late'
  ).length;
  const boysRecordAbsent = maleRecords.filter((r) => r?.status === 'absent').length;

  const girlsRecordTotal = femaleRecords.length;
  const girlsRecordPresent = femaleRecords.filter(
    (r) => r?.status === 'present' || r?.status === 'late'
  ).length;
  const girlsRecordAbsent = femaleRecords.filter((r) => r?.status === 'absent').length;

  const boysEnrolledFromTrack = maleTrack?.totalEnrolled ?? maleTrack?.total;
  const girlsEnrolledFromTrack = femaleTrack?.totalEnrolled ?? femaleTrack?.total;

  const boysEnrolled = Math.max(
    0,
    boysFinalized
      ? (boysEnrolledFromTrack ?? (boysRecordTotal || (enrolledMaleCount ?? 0)))
      : (enrolledMaleCount ?? boysEnrolledFromTrack ?? boysRecordTotal)
  );
  const girlsEnrolled = Math.max(
    0,
    girlsFinalized
      ? (girlsEnrolledFromTrack ?? (girlsRecordTotal || (enrolledFemaleCount ?? 0)))
      : (enrolledFemaleCount ?? girlsEnrolledFromTrack ?? girlsRecordTotal)
  );

  const boysPresent = boysFinalized
    ? (maleTrack?.presentCount ?? maleTrack?.present ?? boysRecordPresent)
    : 0;
  const boysAbsent = boysFinalized
    ? (maleTrack?.absentCount ?? maleTrack?.absent ?? Math.max(0, boysEnrolled - boysPresent))
    : 0;
  const boysPercentage =
    boysFinalized && boysEnrolled > 0
      ? (maleTrack?.attendancePercentage ?? Math.round((boysPresent / boysEnrolled) * 100))
      : 0;

  const girlsPresent = girlsFinalized
    ? (femaleTrack?.presentCount ?? femaleTrack?.present ?? girlsRecordPresent)
    : 0;
  const girlsAbsent = girlsFinalized
    ? (femaleTrack?.absentCount ?? femaleTrack?.absent ?? Math.max(0, girlsEnrolled - girlsPresent))
    : 0;
  const girlsPercentage =
    girlsFinalized && girlsEnrolled > 0
      ? (femaleTrack?.attendancePercentage ?? Math.round((girlsPresent / girlsEnrolled) * 100))
      : 0;

  const boysRepName =
    maleTrack?.finalizedByName ||
    maleTrack?.confirmedByName ||
    maleTrack?.submittedByName ||
    (boysFinalized && !femaleTrack ? session?.recordedByName || null : null) ||
    assignedCRName ||
    null;

  const girlsRepName =
    femaleTrack?.finalizedByName ||
    femaleTrack?.confirmedByName ||
    femaleTrack?.submittedByName ||
    (girlsFinalized && !maleTrack ? session?.recordedByName || null : null) ||
    assignedGRName ||
    null;

  const boys: CombinedGenderTrackSummary = {
    enrolled: boysEnrolled,
    present: boysPresent,
    absent: boysAbsent,
    percentage: boysPercentage,
    finalized: boysFinalized,
    repName: boysRepName,
    repEmail:
      maleTrack?.finalizedByEmail ||
      maleTrack?.confirmedByEmail ||
      (boysFinalized && !femaleTrack ? session?.recordedByEmail || null : null),
    finalizedAt: maleTrack?.finalizedAt || (boysFinalized ? session?.finalizedAt || null : null),
  };

  const girls: CombinedGenderTrackSummary = {
    enrolled: girlsEnrolled,
    present: girlsPresent,
    absent: girlsAbsent,
    percentage: girlsPercentage,
    finalized: girlsFinalized,
    repName: girlsRepName,
    repEmail:
      femaleTrack?.finalizedByEmail ||
      femaleTrack?.confirmedByEmail ||
      (girlsFinalized && !maleTrack ? session?.recordedByEmail || null : null),
    finalizedAt: femaleTrack?.finalizedAt || (girlsFinalized ? session?.finalizedAt || null : null),
  };

  const hasAnyTrackFinalized = boysFinalized || girlsFinalized || Boolean(session?.finalized);
  const totalSectionEnrolled = boysEnrolled + girlsEnrolled;

  // Combined totals count finalized track enrollments + unmarked enrolled counts when provided
  const combinedEnrolled =
    totalSectionEnrolled > 0 ? totalSectionEnrolled : (session?.totalEnrolled ?? 0);

  const combinedPresent = boysPresent + girlsPresent;
  const combinedAbsent = boysAbsent + girlsAbsent;
  const combinedMarkedPool =
    (boysFinalized ? boysEnrolled : 0) + (girlsFinalized ? girlsEnrolled : 0);

  const boysNeeded = boysEnrolled > 0;
  const girlsNeeded = girlsEnrolled > 0;

  let allTracksFinalized = false;
  if (boysNeeded && girlsNeeded) {
    allTracksFinalized = boysFinalized && girlsFinalized;
  } else if (boysNeeded) {
    allTracksFinalized = boysFinalized;
  } else if (girlsNeeded) {
    allTracksFinalized = girlsFinalized;
  } else {
    allTracksFinalized = Boolean(session?.finalized && hasAnyTrackFinalized);
  }

  // Only count finalized/marked tracks in the denominator while opposite track is pending,
  // preventing unsubmitted students from being counted as absent in the combined percentage.
  const percentageDenominator = allTracksFinalized
    ? combinedEnrolled > 0
      ? combinedEnrolled
      : combinedMarkedPool
    : combinedMarkedPool > 0
      ? combinedMarkedPool
      : combinedEnrolled;
  const combinedPercentage =
    hasAnyTrackFinalized && percentageDenominator > 0
      ? Math.round((combinedPresent / percentageDenominator) * 100)
      : 0;

  let status: CombinedSectionTrackStatus = 'pending';
  let statusLabel = 'Not Marked Yet';

  if (combinedEnrolled === 0 && !hasAnyTrackFinalized) {
    status = 'empty';
    statusLabel = 'No Students Enrolled';
  } else if (allTracksFinalized && hasAnyTrackFinalized) {
    status = 'completed';
    statusLabel =
      boysNeeded && girlsNeeded
        ? 'Completed (CR & GR)'
        : boysFinalized
          ? 'Completed (CR)'
          : 'Completed (GR)';
  } else if (boysFinalized && !girlsFinalized) {
    status = 'boys_only';
    statusLabel = 'Boys Marked · Awaiting GR';
  } else if (girlsFinalized && !boysFinalized) {
    status = 'girls_only';
    statusLabel = 'Girls Marked · Awaiting CR';
  } else {
    status = 'pending';
    statusLabel = 'Not Marked Yet';
  }

  const authorityParts: string[] = [];
  if (boysRepName) authorityParts.push(`CR: ${boysRepName}`);
  if (girlsRepName) authorityParts.push(`GR: ${girlsRepName}`);
  const authorityLabel =
    authorityParts.length > 0
      ? authorityParts.join(' · ')
      : session?.recordedByName || 'Unassigned';

  return {
    status,
    statusLabel,
    allTracksFinalized,
    hasAnyTrackFinalized,
    combinedEnrolled,
    combinedMarkedEnrolled: combinedMarkedPool,
    combinedPresent,
    combinedAbsent,
    combinedPercentage,
    boys,
    girls,
    authorityLabel,
  };
}

