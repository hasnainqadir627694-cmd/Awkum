/**
 * Minimal, Information-First Notification Templates & Asia/Karachi (PKT) Schedule Alert Policy
 *
 * Shared across Express backend handlers, the 60s PKT scheduler, Firestore notification fan-out,
 * PWA Web Push payloads, client services, and automated tests.
 */

import {
  RecurringSchedule,
  ScheduleOverrideItem,
  ScheduledClassOccurrence,
  formatMinutesTo12Hour,
  getKarachiDateTime,
  getOccurrencesForDate,
  timeStringToMinutes,
} from './scheduleEngine';
import {
  cleanScheduleClassKey,
  doesScheduleEntryBelongToTeacherAssignment,
} from './classCancellationPolicy';
import {
  type AcademicCalendarContext,
  type AcademicCalendarTargetScope,
  type AcademicDateDecision,
  evaluateAcademicCalendarDate,
} from './academicCalendarPolicy';

export const SCHEDULE_MORNING_SUMMARY_MINUTES_PKT = 7 * 60 + 30; // 07:30 AM PKT (450 mins)
export const TEACHER_MORNING_SUMMARY_MINUTES_PKT = 7 * 60 + 30; // 07:30 AM PKT (450 mins — unified with students)
export const PRE_CLASS_REMINDER_LEAD_MINUTES = 30;
export const SCHEDULE_MORNING_CUTOFF_MINUTES_PKT = 21 * 60; // 09:00 PM PKT (do not fire morning summary late at night)
export const CR_GR_NOTIFY_TEACHER_COOLDOWN_SECONDS = 5 * 60; // 5-minute server & UI cooldown per class/section/date

export interface MinimalNotificationPayload {
  title: string;
  body: string;
  url: string;
}

export function formatTime12hSafe(hhmm?: string | null): string {
  const raw = String(hhmm || '').trim();
  if (!raw) return 'TBA';
  if (/(am|pm)/i.test(raw)) return raw;
  return formatMinutesTo12Hour(timeStringToMinutes(raw));
}

export function formatSubjectLabel(subjectName?: string | null, subjectCode?: string | null): string {
  const name = String(subjectName || 'Subject').trim() || 'Subject';
  const code = String(subjectCode || '').trim();
  return code ? `${code} ${name}` : name;
}

export function formatScheduleMorningNotification(params: {
  sectionLabel: string;
  activeCount: number;
  firstSubjectName: string;
  firstSubjectCode?: string | null;
  firstStartTime: string;
  firstRoom?: string | null;
}): MinimalNotificationPayload {
  const countWord = params.activeCount === 1 ? 'class' : 'classes';
  const subjectLabel = formatSubjectLabel(params.firstSubjectName, params.firstSubjectCode);
  const firstTime12h = formatTime12hSafe(params.firstStartTime);
  const room = String(params.firstRoom || 'TBA').trim() || 'TBA';
  return {
    title: `${params.sectionLabel} · ${params.activeCount} ${countWord} today`,
    body: `First: ${subjectLabel} at ${firstTime12h} (${room}) · Attend today's classes`,
    url: '/schedule',
  };
}

export function formatPreClass30MinNotification(params: {
  subjectName: string;
  subjectCode?: string | null;
  startTime: string;
  room?: string | null;
  teacherName?: string | null;
}): MinimalNotificationPayload {
  const subjectLabel = formatSubjectLabel(params.subjectName, params.subjectCode);
  const startTime12h = formatTime12hSafe(params.startTime);
  const room = String(params.room || 'TBA').trim() || 'TBA';
  const teacher = String(params.teacherName || 'Faculty Instructor').trim() || 'Faculty Instructor';
  return {
    title: `Starts in 30m · ${subjectLabel}`,
    body: `${startTime12h} · ${room} · ${teacher}`,
    url: '/schedule',
  };
}

export function formatScheduleMorningAndPre30CombinedNotification(params: {
  sectionLabel: string;
  activeCount: number;
  firstSubjectName: string;
  firstSubjectCode?: string | null;
  firstStartTime: string;
  firstRoom?: string | null;
  firstTeacherName?: string | null;
}): MinimalNotificationPayload {
  const countWord = params.activeCount === 1 ? 'class' : 'classes';
  const subjectLabel = formatSubjectLabel(params.firstSubjectName, params.firstSubjectCode);
  const firstTime12h = formatTime12hSafe(params.firstStartTime);
  const room = String(params.firstRoom || 'TBA').trim() || 'TBA';
  const teacher = String(params.firstTeacherName || '').trim();
  const teacherPart = teacher ? ` · ${teacher}` : '';
  return {
    title: `${params.sectionLabel} · ${params.activeCount} ${countWord} today · Starts in 30m`,
    body: `First class starts in 30m: ${subjectLabel} at ${firstTime12h} (${room}${teacherPart})`,
    url: '/schedule',
  };
}

export function formatManualCancellationAlertPayload(params: {
  subjectName: string;
  subjectCode?: string | null;
  assignedClass: string;
  displayTime: string;
  teacherName: string;
  reason?: string | null;
  customNote?: string | null;
}): MinimalNotificationPayload {
  const subjectLabel = formatSubjectLabel(params.subjectName, params.subjectCode);
  const parts = [
    `${subjectLabel} · ${params.displayTime} (${params.assignedClass}) cancelled by ${params.teacherName}`,
  ];
  if (params.reason) parts.push(params.reason);
  if (params.customNote) parts.push(params.customNote);
  return {
    title: `Class Cancelled · ${params.subjectName}`,
    body: parts.join(' · '),
    url: '/schedule',
  };
}

export function formatAssignmentMinimalPayload(params: {
  title: string;
  subjectName: string;
  subjectCode?: string | null;
  dueDate: string;
  allowOnlineSubmission?: boolean;
}): MinimalNotificationPayload {
  const subjectLabel = formatSubjectLabel(params.subjectName, params.subjectCode);
  const modeTag = params.allowOnlineSubmission === false ? ' · Hardcopy' : '';
  return {
    title: `Assignment · ${params.title}`,
    body: `${subjectLabel} · Due ${params.dueDate}${modeTag}`,
    url: '/assignments',
  };
}

export function formatMarksMinimalPayload(params: {
  title: string;
  subjectName: string;
  subjectCode?: string | null;
  scoreText: string;
}): MinimalNotificationPayload {
  const subjectLabel = formatSubjectLabel(params.subjectName, params.subjectCode);
  return {
    title: `Marks · ${params.title}`,
    body: `${subjectLabel} · ${params.scoreText}`,
    url: '/assignments',
  };
}

export function formatQuizAssistantMinimalPayload(params: {
  quizName: string;
  subjectName: string;
  subjectCode?: string | null;
  assignedClass: string;
  expiryHours: number;
}): MinimalNotificationPayload {
  const subjectLabel = formatSubjectLabel(params.subjectName, params.subjectCode);
  return {
    title: `Quiz Task · ${params.quizName}`,
    body: `${subjectLabel} · Enter marks for ${params.assignedClass} (${params.expiryHours}h access)`,
    url: '/progress',
  };
}

export function formatQuizMarksMinimalPayload(params: {
  quizName: string;
  subjectName: string;
  subjectCode?: string | null;
  assignedClass: string;
}): MinimalNotificationPayload {
  const subjectLabel = formatSubjectLabel(params.subjectName, params.subjectCode);
  return {
    title: `Quiz Marks · ${params.quizName}`,
    body: `${subjectLabel} · ${params.assignedClass} results published`,
    url: '/progress',
  };
}

export function formatTimetableMinimalPayload(params: {
  assignedClass: string;
  classCount: number;
  dayCount: number;
  startDate?: string | null;
  endDate?: string | null;
}): MinimalNotificationPayload {
  const validity =
    params.startDate && params.endDate ? ` · ${params.startDate} – ${params.endDate}` : '';
  return {
    title: `Timetable Updated · ${params.assignedClass}`,
    body: `${params.classCount} classes across ${params.dayCount} days${validity}`,
    url: '/schedule',
  };
}

export function formatAttendanceAssistantMinimalPayload(params: {
  assignedClass: string;
  actorName: string;
  genderScope: 'male' | 'female';
  attendanceDate: string;
}): MinimalNotificationPayload {
  const trackLabel = params.genderScope === 'female' ? 'Female track' : 'Male track';
  return {
    title: `Attendance Task · ${params.assignedClass}`,
    body: `${params.actorName} assigned you (${trackLabel}) · ${params.attendanceDate}`,
    url: '/home',
  };
}

export function formatAttendanceConfirmedMinimalPayload(params: {
  assignedClass: string;
  attendanceDate: string;
  status: 'present' | 'absent' | 'late';
}): MinimalNotificationPayload {
  const label =
    params.status === 'present' ? 'Present' : params.status === 'late' ? 'Late' : 'Absent';
  return {
    title: `Attendance · ${params.attendanceDate}`,
    body: `Marked ${label} for ${params.assignedClass}`,
    url: '/home',
  };
}

export function formatAnnouncementMinimalPayload(params: {
  authorRole?: string | null;
  authorName?: string | null;
  title: string;
  message: string;
}): MinimalNotificationPayload {
  const roleKey = String(params.authorRole || '').toLowerCase();
  const roleLabel =
    roleKey === 'gr'
      ? 'GR'
      : roleKey === 'cr'
        ? 'CR'
        : roleKey === 'teacher'
          ? 'Teacher'
          : 'Admin';
  const sender = String(params.authorName || roleLabel).trim() || roleLabel;
  const cleanSummary = String(params.message || '').trim().replace(/\s+/g, ' ').slice(0, 140);
  return {
    title: `${roleLabel}: ${params.title.trim()}`.slice(0, 110),
    body: `${sender} · ${cleanSummary}`.slice(0, 220),
    url: '/announcements',
  };
}

export interface SectionScheduleAlertEvaluation {
  dateString: string;
  karachiTime: string;
  karachiMinutes: number;
  classKey: string;
  sectionLabel: string;
  hasClassesToday: boolean;
  activeCount: number;
  cancelledCount: number;
  firstActiveClass: ScheduledClassOccurrence | null;
  morningWindowActive: boolean;
  morningEndCutoffMinutes?: number;
  morningJobKey: string | null;
  morningPayload: MinimalNotificationPayload | null;
  pre30WindowActive: boolean;
  pre30JobKey: string | null;
  pre30Payload: MinimalNotificationPayload | null;
  pre30TriggerTime12h: string | null;
  combinedWindowActive: boolean;
  combinedJobKey: string | null;
  combinedPayload: MinimalNotificationPayload | null;
  calendarDecision?: AcademicDateDecision;
  suppressedByCalendar?: boolean;
}

function isValidScheduledOccurrenceForAlerts(occ: ScheduledClassOccurrence): boolean {
  const subjectName = String(occ.subjectName || '').trim();
  const startRaw = String(occ.startTime || '').trim();
  const endRaw = String(occ.endTime || '').trim();
  if (!subjectName || !startRaw || !endRaw) return false;
  const startMin = timeStringToMinutes(startRaw);
  const endMin = timeStringToMinutes(endRaw);
  if (!Number.isFinite(startMin) || !Number.isFinite(endMin) || endMin <= startMin) return false;
  return true;
}

/**
 * Deterministically evaluates today's Asia/Karachi schedule reminders for a single section:
 * 1) 7:30 AM PKT Morning Summary (ONLY if >=1 valid non-cancelled class exists today)
 * 2) 30-Minute First-Class Reminder (ONLY for the section's first valid non-cancelled class today)
 * 3) Combined alert when both windows coincide (e.g., <= 08:00 AM first class at 07:30 AM PKT,
 *    or catch-up tick when the 07:30 AM morning alert was missed and both windows are active)
 *
 * Combines SOURCE A (CR-published schedule + date overrides) with SOURCE B (Admin Academic Calendar).
 */
export function evaluateSectionScheduleAlertWindows(params: {
  schedule: RecurringSchedule | null | undefined;
  overrides?: ScheduleOverrideItem[];
  calendarContext?: AcademicCalendarContext;
  nowMs?: number;
}): SectionScheduleAlertEvaluation {
  const nowDate = new Date(params.nowMs ?? Date.now());
  const karachi = getKarachiDateTime(nowDate);
  const dateString = karachi.dateString;
  const karachiMinutes = karachi.totalMinutes;
  const schedule = params.schedule;

  if (!schedule || schedule.status === 'draft' || !Array.isArray(schedule.items) || schedule.items.length === 0) {
    return {
      dateString,
      karachiTime: karachi.time,
      karachiMinutes,
      classKey: cleanScheduleClassKey(schedule?.classId || ''),
      sectionLabel: String(schedule?.classId || '').trim(),
      hasClassesToday: false,
      activeCount: 0,
      cancelledCount: 0,
      firstActiveClass: null,
      morningWindowActive: false,
      morningJobKey: null,
      morningPayload: null,
      pre30WindowActive: false,
      pre30JobKey: null,
      pre30Payload: null,
      pre30TriggerTime12h: null,
      combinedWindowActive: false,
      combinedJobKey: null,
      combinedPayload: null,
      suppressedByCalendar: false,
    };
  }

  const classKey = cleanScheduleClassKey(schedule.classId);
  const sectionLabel = String(schedule.classId || '').trim();
  const effectiveCalendarContext: AcademicCalendarContext = {
    settings: params.calendarContext?.settings ?? null,
    entries: params.calendarContext?.entries ?? [],
    classId: params.calendarContext?.classId ?? null,
    className: params.calendarContext?.className ?? null,
    sectionId: params.calendarContext?.sectionId ?? null,
    sectionName: params.calendarContext?.sectionName ?? null,
    assignedClass: params.calendarContext?.assignedClass ?? sectionLabel,
  };

  const calendarDecision = evaluateAcademicCalendarDate({
    date: dateString,
    schedule,
    ...effectiveCalendarContext,
  });

  if (!calendarDecision.eligible) {
    return {
      dateString,
      karachiTime: karachi.time,
      karachiMinutes,
      classKey,
      sectionLabel,
      hasClassesToday: false,
      activeCount: 0,
      cancelledCount: 0,
      firstActiveClass: null,
      morningWindowActive: false,
      morningJobKey: null,
      morningPayload: null,
      pre30WindowActive: false,
      pre30JobKey: null,
      pre30Payload: null,
      pre30TriggerTime12h: null,
      combinedWindowActive: false,
      combinedJobKey: null,
      combinedPayload: null,
      calendarDecision,
      suppressedByCalendar: true,
    };
  }

  const rawOccurrences = getOccurrencesForDate(
    schedule,
    dateString,
    params.overrides || [],
    effectiveCalendarContext
  );
  const validOccurrences = rawOccurrences.filter(isValidScheduledOccurrenceForAlerts);
  const activeClasses = validOccurrences
    .filter((occ) => occ.status !== 'cancelled' && !occ.isCancelled)
    .sort((a, b) => timeStringToMinutes(a.startTime) - timeStringToMinutes(b.startTime));
  const cancelledCount = validOccurrences.length - activeClasses.length;

  if (activeClasses.length === 0) {
    return {
      dateString,
      karachiTime: karachi.time,
      karachiMinutes,
      classKey,
      sectionLabel,
      hasClassesToday: false,
      activeCount: 0,
      cancelledCount,
      firstActiveClass: null,
      morningWindowActive: false,
      morningJobKey: null,
      morningPayload: null,
      pre30WindowActive: false,
      pre30JobKey: null,
      pre30Payload: null,
      pre30TriggerTime12h: null,
      combinedWindowActive: false,
      combinedJobKey: null,
      combinedPayload: null,
      calendarDecision,
      suppressedByCalendar: false,
    };
  }

  const firstActiveClass = activeClasses[0];
  const lastClassEndMinutes = Math.max(
    ...activeClasses.map((c) => timeStringToMinutes(c.endTime)),
    SCHEDULE_MORNING_SUMMARY_MINUTES_PKT + 60
  );
  const morningEndCutoff = Math.min(SCHEDULE_MORNING_CUTOFF_MINUTES_PKT, lastClassEndMinutes);

  const morningWindowActive =
    karachiMinutes >= SCHEDULE_MORNING_SUMMARY_MINUTES_PKT && karachiMinutes <= morningEndCutoff;
  const morningJobKey = `morning_${classKey}_${dateString}`;
  const morningPayload = formatScheduleMorningNotification({
    sectionLabel,
    activeCount: activeClasses.length,
    firstSubjectName: firstActiveClass.subjectName,
    firstSubjectCode: firstActiveClass.subjectCode || firstActiveClass.code,
    firstStartTime: firstActiveClass.startTime,
    firstRoom: firstActiveClass.room,
  });

  const firstStartMin = timeStringToMinutes(firstActiveClass.startTime);
  const triggerAtMin = Math.max(0, firstStartMin - PRE_CLASS_REMINDER_LEAD_MINUTES);
  const pre30WindowActive = karachiMinutes >= triggerAtMin && karachiMinutes < firstStartMin;
  const pre30JobKey = `pre30_${classKey}_${dateString}_${firstActiveClass.entryId}`;
  const pre30Payload = formatPreClass30MinNotification({
    subjectName: firstActiveClass.subjectName,
    subjectCode: firstActiveClass.subjectCode || firstActiveClass.code,
    startTime: firstActiveClass.startTime,
    room: firstActiveClass.room,
    teacherName: firstActiveClass.teacherName,
  });

  const combinedWindowActive = morningWindowActive && pre30WindowActive;
  const combinedJobKey = `combined_${classKey}_${dateString}_${safePolicyIdSegment(firstActiveClass.entryId)}`;
  const combinedPayload = formatScheduleMorningAndPre30CombinedNotification({
    sectionLabel,
    activeCount: activeClasses.length,
    firstSubjectName: firstActiveClass.subjectName,
    firstSubjectCode: firstActiveClass.subjectCode || firstActiveClass.code,
    firstStartTime: firstActiveClass.startTime,
    firstRoom: firstActiveClass.room,
    firstTeacherName: firstActiveClass.teacherName,
  });

  return {
    dateString,
    karachiTime: karachi.time,
    karachiMinutes,
    classKey,
    sectionLabel,
    hasClassesToday: true,
    activeCount: activeClasses.length,
    cancelledCount,
    firstActiveClass,
    morningWindowActive,
    morningEndCutoffMinutes: morningEndCutoff,
    morningJobKey,
    morningPayload,
    pre30WindowActive,
    pre30JobKey,
    pre30Payload,
    pre30TriggerTime12h: formatMinutesTo12Hour(triggerAtMin),
    combinedWindowActive,
    combinedJobKey,
    combinedPayload,
    calendarDecision,
    suppressedByCalendar: false,
  };
}

export function formatTeacherMorningSummaryNotification(params: {
  activeCount: number;
  firstSubjectName: string;
  firstSubjectCode?: string | null;
  firstSectionLabel: string;
  firstStartTime: string;
  firstRoom?: string | null;
}): MinimalNotificationPayload {
  const subjectLabel = formatSubjectLabel(params.firstSubjectName, params.firstSubjectCode);
  const firstTime12h = formatTime12hSafe(params.firstStartTime);
  const room = String(params.firstRoom || 'TBA').trim() || 'TBA';
  const section = String(params.firstSectionLabel || '').trim();
  const sectionPart = section ? ` (${section})` : '';

  const body =
    params.activeCount === 1
      ? `1 class today · ${subjectLabel}${sectionPart} at ${firstTime12h}, ${room}`
      : `${params.activeCount} classes today · First: ${subjectLabel}${sectionPart} at ${firstTime12h}, ${room}`;

  return {
    title: "Today's Teaching Schedule",
    body,
    url: '/teacher/today-classes',
  };
}

export function formatTeacherPreClass30MinNotification(params: {
  subjectName: string;
  subjectCode?: string | null;
  sectionLabel: string;
  startTime: string;
  room?: string | null;
}): MinimalNotificationPayload {
  const subjectLabel = formatSubjectLabel(params.subjectName, params.subjectCode);
  const startTime12h = formatTime12hSafe(params.startTime);
  const room = String(params.room || 'TBA').trim() || 'TBA';
  const section = String(params.sectionLabel || 'Assigned Section').trim() || 'Assigned Section';
  return {
    title: `${subjectLabel} in 30 min`,
    body: `${section} · ${startTime12h} · ${room}`,
    url: '/teacher/today-classes',
  };
}

export function formatTeacherMorningAndPre30CombinedNotification(params: {
  activeCount: number;
  firstSubjectName: string;
  firstSubjectCode?: string | null;
  firstSectionLabel: string;
  firstStartTime: string;
  firstRoom?: string | null;
}): MinimalNotificationPayload {
  const countWord = params.activeCount === 1 ? 'class' : 'classes';
  const subjectLabel = formatSubjectLabel(params.firstSubjectName, params.firstSubjectCode);
  const firstTime12h = formatTime12hSafe(params.firstStartTime);
  const room = String(params.firstRoom || 'TBA').trim() || 'TBA';
  const section = String(params.firstSectionLabel || 'Assigned Section').trim() || 'Assigned Section';
  return {
    title: "Today's Teaching Schedule · Starts in 30m",
    body: `${params.activeCount} ${countWord} today · First in 30m: ${subjectLabel} (${section}) at ${firstTime12h}, ${room}`,
    url: '/teacher/today-classes',
  };
}

export function formatRepresentativeNotifyTeacherPayload(params: {
  senderRole: 'cr' | 'gr';
  senderName: string;
  subjectName: string;
  subjectCode?: string | null;
  sectionLabel: string;
  displayTime: string;
  room?: string | null;
}): MinimalNotificationPayload {
  const roleLabel = params.senderRole === 'gr' ? 'GR' : 'CR';
  const sender = String(params.senderName || roleLabel).trim() || roleLabel;
  const subject = String(params.subjectName || 'Class').trim() || 'Class';
  const section = String(params.sectionLabel || 'Assigned Section').trim() || 'Assigned Section';
  const timeText = formatTime12hSafe(params.displayTime);
  const room = String(params.room || 'TBA').trim() || 'TBA';
  return {
    title: `${roleLabel} Class Reminder · ${subject}`.slice(0, 110),
    body: `${roleLabel} ${sender} reminded you · ${section} · ${timeText} · ${room}`.slice(0, 240),
    url: '/teacher/today-classes',
  };
}

export interface TeacherAssignmentMatchCandidate {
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
}

export interface TeacherScheduledAlertOccurrence {
  occurrence: ScheduledClassOccurrence;
  classKey: string;
  sectionLabel: string;
  startMinutes: number;
  pre30TriggerMinutes: number;
  pre30TriggerTime12h: string;
  pre30WindowActive: boolean;
  pre30JobKey: string;
  pre30Payload: MinimalNotificationPayload;
}

export interface TeacherScheduleAlertEvaluation {
  teacherUid: string;
  teacherEmail: string;
  dateString: string;
  karachiTime: string;
  karachiMinutes: number;
  hasClassesToday: boolean;
  activeCount: number;
  cancelledCount: number;
  classes: TeacherScheduledAlertOccurrence[];
  firstActiveClass: TeacherScheduledAlertOccurrence | null;
  morningWindowActive: boolean;
  morningEndCutoffMinutes?: number;
  morningJobKey: string | null;
  morningPayload: MinimalNotificationPayload | null;
  pre30WindowActive: boolean;
  duePre30Classes: TeacherScheduledAlertOccurrence[];
  combinedWindowActive: boolean;
  combinedJobKey: string | null;
  combinedPayload: MinimalNotificationPayload | null;
}

function safePolicyIdSegment(val: string): string {
  return String(val || '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '_');
}

/**
 * Deterministically evaluates today's Asia/Karachi (PKT) teaching alerts for a single teacher
 * across ALL assigned classes/sections:
 * 1) 7:30 AM PKT Morning Summary (ONLY on days with >= 1 valid non-cancelled class)
 * 2) 30-Minute Pre-Class Reminder ONLY before the teacher's FIRST valid non-cancelled class that day
 *    (recalculates dynamically if the earliest class is cancelled)
 * 3) Combined alert when both 7:30 AM summary and first-class T-30m coincide (e.g., <= 08:00 AM class
 *    or catch-up tick after a missed 07:30 AM window)
 */
export function evaluateTeacherScheduleAlertWindows(params: {
  teacherUid: string;
  teacherEmail?: string | null;
  teacherAssignments?: TeacherAssignmentMatchCandidate[];
  schedules: RecurringSchedule[];
  overridesByClassKey?: Map<string, ScheduleOverrideItem[]> | Record<string, ScheduleOverrideItem[]>;
  calendarContext?: Pick<AcademicCalendarContext, 'settings' | 'entries'>;
  sectionScopeByClassKey?:
    | Map<string, AcademicCalendarTargetScope>
    | Record<string, AcademicCalendarTargetScope>;
  nowMs?: number;
}): TeacherScheduleAlertEvaluation {
  const nowDate = new Date(params.nowMs ?? Date.now());
  const karachi = getKarachiDateTime(nowDate);
  const dateString = karachi.dateString;
  const karachiMinutes = karachi.totalMinutes;
  const teacherUid = String(params.teacherUid || '').trim();
  const teacherEmail = String(params.teacherEmail || '').trim().toLowerCase();
  const assignments = (params.teacherAssignments || []).filter(
    (a) => !teacherUid || String(a.teacherUid || '').trim() === teacherUid
  );

  const getOverrides = (classKey: string): ScheduleOverrideItem[] => {
    if (!params.overridesByClassKey) return [];
    if (params.overridesByClassKey instanceof Map) {
      return params.overridesByClassKey.get(classKey) || [];
    }
    return params.overridesByClassKey[classKey] || [];
  };

  const getSectionScope = (classKey: string, sectionLabel: string): AcademicCalendarTargetScope => {
    let fromMap: AcademicCalendarTargetScope | undefined;
    if (params.sectionScopeByClassKey instanceof Map) {
      fromMap = params.sectionScopeByClassKey.get(classKey);
    } else if (params.sectionScopeByClassKey) {
      fromMap = params.sectionScopeByClassKey[classKey];
    }
    if (fromMap) {
      return {
        ...fromMap,
        assignedClass: fromMap.assignedClass || sectionLabel,
      };
    }
    // Derive classId/sectionId from matching teacherAssignment when available
    const matchedAssignment = assignments.find(
      (a) => a.assignedClass && cleanScheduleClassKey(a.assignedClass) === classKey
    );
    return {
      classId: matchedAssignment?.classId || null,
      className: matchedAssignment?.className || null,
      sectionId: matchedAssignment?.sectionId || null,
      sectionName: matchedAssignment?.sectionName || null,
      assignedClass: sectionLabel,
    };
  };

  const matchedActive: Array<{
    occ: ScheduledClassOccurrence;
    classKey: string;
    sectionLabel: string;
  }> = [];
  let cancelledCount = 0;
  const seenOccurrenceKeys = new Set<string>();

  for (const sched of params.schedules || []) {
    if (!sched || sched.status === 'draft' || !Array.isArray(sched.items) || sched.items.length === 0) {
      continue;
    }
    const classKey = cleanScheduleClassKey(sched.classId);
    const sectionLabel = String(sched.classId || '').trim();
    const overrides = getOverrides(classKey);
    const sectionScope = getSectionScope(classKey, sectionLabel);
    const occurrences = getOccurrencesForDate(sched, dateString, overrides, {
      settings: params.calendarContext?.settings ?? null,
      entries: params.calendarContext?.entries ?? [],
      ...sectionScope,
    });

    for (const occ of occurrences) {
      if (!isValidScheduledOccurrenceForAlerts(occ)) {
        continue;
      }

      const occTeacherUid = String(occ.teacherUid || '').trim();
      const occTeacherEmail = String(occ.teacherEmail || '').trim().toLowerCase();

      // If the schedule explicitly assigns another teacher UID, never match this teacher
      if (occTeacherUid && teacherUid && occTeacherUid !== teacherUid) {
        continue;
      }

      const matchedByUid = Boolean(teacherUid && occTeacherUid && occTeacherUid === teacherUid);
      const matchedByEmail = Boolean(
        !occTeacherUid && teacherEmail && occTeacherEmail && occTeacherEmail === teacherEmail
      );
      const matchedByAssignment =
        !matchedByUid &&
        !matchedByEmail &&
        assignments.some((assignment) =>
          doesScheduleEntryBelongToTeacherAssignment({
            entry: {
              id: occ.entryId,
              day: occ.day,
              startTime: occ.startTime,
              endTime: occ.endTime,
              subjectId: occ.subjectId,
              subjectName: occ.subjectName,
              subjectCode: occ.subjectCode || occ.code,
              code: occ.code || occ.subjectCode,
              room: occ.room,
              teacherUid: occ.teacherUid,
              teacherName: occ.teacherName,
              teacherEmail: occ.teacherEmail,
            },
            scheduleClassId: sched.classId,
            assignment,
          })
        );

      if (!matchedByUid && !matchedByEmail && !matchedByAssignment) {
        continue;
      }

      const dedupeKey = `${classKey}_${occ.entryId}_${occ.startTime}`;
      if (seenOccurrenceKeys.has(dedupeKey)) continue;
      seenOccurrenceKeys.add(dedupeKey);

      if (occ.status === 'cancelled' || occ.isCancelled) {
        cancelledCount += 1;
        continue;
      }

      matchedActive.push({ occ, classKey, sectionLabel });
    }
  }

  matchedActive.sort(
    (a, b) => timeStringToMinutes(a.occ.startTime) - timeStringToMinutes(b.occ.startTime)
  );

  if (matchedActive.length === 0) {
    return {
      teacherUid,
      teacherEmail,
      dateString,
      karachiTime: karachi.time,
      karachiMinutes,
      hasClassesToday: false,
      activeCount: 0,
      cancelledCount,
      classes: [],
      firstActiveClass: null,
      morningWindowActive: false,
      morningJobKey: null,
      morningPayload: null,
      pre30WindowActive: false,
      duePre30Classes: [],
      combinedWindowActive: false,
      combinedJobKey: null,
      combinedPayload: null,
    };
  }

  const safeUid = safePolicyIdSegment(teacherUid || teacherEmail || 'teacher');
  const classes: TeacherScheduledAlertOccurrence[] = matchedActive.map(
    ({ occ, classKey, sectionLabel }, idx) => {
      const startMinutes = timeStringToMinutes(occ.startTime);
      const pre30TriggerMinutes = Math.max(0, startMinutes - PRE_CLASS_REMINDER_LEAD_MINUTES);
      const isFirstValidClass = idx === 0;
      const pre30WindowActive =
        isFirstValidClass && karachiMinutes >= pre30TriggerMinutes && karachiMinutes < startMinutes;
      const pre30JobKey = `teacher_pre30_${safeUid}_${classKey}_${dateString}_${safePolicyIdSegment(occ.entryId)}`;
      const pre30Payload = formatTeacherPreClass30MinNotification({
        subjectName: occ.subjectName,
        subjectCode: occ.subjectCode || occ.code,
        sectionLabel,
        startTime: occ.startTime,
        room: occ.room,
      });

      return {
        occurrence: occ,
        classKey,
        sectionLabel,
        startMinutes,
        pre30TriggerMinutes,
        pre30TriggerTime12h: formatMinutesTo12Hour(pre30TriggerMinutes),
        pre30WindowActive,
        pre30JobKey,
        pre30Payload,
      };
    }
  );

  const firstActiveClass = classes[0];
  const lastClassEndMinutes = Math.max(
    ...classes.map((c) => timeStringToMinutes(c.occurrence.endTime)),
    TEACHER_MORNING_SUMMARY_MINUTES_PKT + 60
  );
  const morningEndCutoff = Math.min(SCHEDULE_MORNING_CUTOFF_MINUTES_PKT, lastClassEndMinutes);
  const morningWindowActive =
    karachiMinutes >= TEACHER_MORNING_SUMMARY_MINUTES_PKT && karachiMinutes <= morningEndCutoff;
  const morningJobKey = `teacher_morning_${safeUid}_${dateString}`;
  const morningPayload = formatTeacherMorningSummaryNotification({
    activeCount: classes.length,
    firstSubjectName: firstActiveClass.occurrence.subjectName,
    firstSubjectCode: firstActiveClass.occurrence.subjectCode || firstActiveClass.occurrence.code,
    firstSectionLabel: firstActiveClass.sectionLabel,
    firstStartTime: firstActiveClass.occurrence.startTime,
    firstRoom: firstActiveClass.occurrence.room,
  });

  const pre30WindowActive = firstActiveClass.pre30WindowActive;
  const duePre30Classes = pre30WindowActive ? [firstActiveClass] : [];
  const combinedWindowActive = morningWindowActive && pre30WindowActive;
  const combinedJobKey = `teacher_combined_${safeUid}_${dateString}_${safePolicyIdSegment(firstActiveClass.occurrence.entryId)}`;
  const combinedPayload = formatTeacherMorningAndPre30CombinedNotification({
    activeCount: classes.length,
    firstSubjectName: firstActiveClass.occurrence.subjectName,
    firstSubjectCode: firstActiveClass.occurrence.subjectCode || firstActiveClass.occurrence.code,
    firstSectionLabel: firstActiveClass.sectionLabel,
    firstStartTime: firstActiveClass.occurrence.startTime,
    firstRoom: firstActiveClass.occurrence.room,
  });

  return {
    teacherUid,
    teacherEmail,
    dateString,
    karachiTime: karachi.time,
    karachiMinutes,
    hasClassesToday: true,
    activeCount: classes.length,
    cancelledCount,
    classes,
    firstActiveClass,
    morningWindowActive,
    morningEndCutoffMinutes: morningEndCutoff,
    morningJobKey,
    morningPayload,
    pre30WindowActive,
    duePre30Classes,
    combinedWindowActive,
    combinedJobKey,
    combinedPayload,
  };
}
