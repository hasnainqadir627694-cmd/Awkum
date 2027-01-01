/**
 * Precomputed Daily Notification Plan & Authorized Section Recipient Index Engine
 *
 * Replaces repeated per-minute full-collection timetable/recipient discovery with:
 * 1. `notificationDailyPlans` — bounded future horizon (default 10 days) of precomputed
 *    section & teacher daily plans with an indexed `nextActionAt` Firestore Timestamp.
 *    Idle 1-minute cron ticks execute ONE indexed query:
 *      WHERE dateString == todayPKT AND status == 'pending' AND nextActionAt <= now ORDER BY nextActionAt ASC LIMIT batchSize
 * 2. `sectionNotificationIndexes` — server-authoritative denormalized recipient index per
 *    section storing ONLY non-sensitive Firebase UIDs, role tags, and push subscription flags.
 *    NEVER stores push endpoints, `p256dh`, `auth` secrets, or raw credentials.
 *
 * Preserves exact Asia/Karachi morning (07:00 AM), T-30 first-valid-class, combined missed-window
 * catch-up, same-day CR timetable edits, Admin calendar holiday suppression, and idempotency.
 */

import crypto from 'node:crypto';
import type { PushDbAdapter } from './pushNotificationHandler';
import {
  FIRESTORE_IN_QUERY_CHUNK_SIZE,
  isAccountEligible,
  isCategoryEnabledInPrefs,
  listAllDocsPaginated,
} from './recipientResolver';
import {
  cleanScheduleClassKey,
  doClassSectionLabelsMatch,
  resolveActiveSectionRecipients,
} from '../lib/classCancellationPolicy';
import {
  PRE_CLASS_REMINDER_LEAD_MINUTES,
  SCHEDULE_MORNING_CUTOFF_MINUTES_PKT,
  SCHEDULE_MORNING_SUMMARY_MINUTES_PKT,
  TEACHER_MORNING_SUMMARY_MINUTES_PKT,
  TeacherAssignmentMatchCandidate,
  evaluateSectionScheduleAlertWindows,
  evaluateTeacherScheduleAlertWindows,
} from '../lib/notificationPolicy';
import {
  RecurringSchedule,
  ScheduleOverrideItem,
  getKarachiDateTime,
  timeStringToMinutes,
} from '../lib/scheduleEngine';
import type { AcademicCalendarEntry, AcademicCalendarSettings } from '../lib/academicCalendarPolicy';

export const DEFAULT_PLAN_HORIZON_DAYS = 10;
export const MAX_PLAN_HORIZON_DAYS = 14;
export const MIN_PLAN_HORIZON_DAYS = 7;

export type DailyPlanStatus = 'pending' | 'completed' | 'suppressed' | 'no_classes' | 'expired';

export type PlanSubAlertStatus =
  | 'pending'
  | 'accepted_by_push_service'
  | 'covered_by_combined'
  | 'expired'
  | 'not_applicable';

export interface NotificationPlanPayload {
  title: string;
  body: string;
  url: string;
}

export interface NotificationPlanFirstClass {
  entryId: string;
  subjectId: string | null;
  subjectName: string;
  subjectCode: string | null;
  startTime: string;
  endTime: string;
  room: string | null;
  teacherName: string | null;
  sectionLabel: string;
  classKey: string;
}

export interface NotificationDailyPlan {
  id: string;
  planType: 'section' | 'teacher';
  dateString: string;
  classKey: string;
  classId: string; // display section label (e.g. "BSCS-A")
  academicClassId: string | null;
  sectionId: string | null;
  className: string | null;
  sectionName: string | null;
  teacherUid: string | null;
  status: DailyPlanStatus;
  nextActionAt: Date | null;
  nextActionAtMs: number | null;
  hasClasses: boolean;
  activeCount: number;
  suppressedByCalendar: boolean;
  calendarReason: string | null;
  morningDueAtMs: number | null;
  morningCutoffAtMs: number | null;
  morningStatus: PlanSubAlertStatus;
  morningJobKey: string | null;
  morningPayload: NotificationPlanPayload | null;
  pre30DueAtMs: number | null;
  pre30ClassStartAtMs: number | null;
  pre30Status: PlanSubAlertStatus;
  pre30JobKey: string | null;
  pre30Payload: NotificationPlanPayload | null;
  combinedJobKey: string | null;
  combinedPayload: NotificationPlanPayload | null;
  combinedStatus: 'pending' | 'accepted_by_push_service' | 'not_applicable';
  firstClass: NotificationPlanFirstClass | null;
  laterClasses?: Array<Pick<NotificationDailyPlan, 'firstClass' | 'classKey' | 'classId' | 'pre30JobKey' | 'pre30Payload' | 'pre30DueAtMs' | 'pre30ClassStartAtMs'>>;
  timetableVersion: string;
  calendarVersion: string;
  retryCount: number;
  nextRetryAtMs: number | null;
  generatedAt: string;
  updatedAt: string;
}

/**
 * Authorized section recipient index document (`sectionNotificationIndexes/{classKey}`).
 * SECURITY INVARIANT: Stores ONLY non-sensitive UIDs, role tags, and boolean push presence.
 * NEVER stores push endpoints, `p256dh`, `auth`, or sensitive user credentials.
 */
export interface SectionNotificationIndexMember {
  uid: string;
  role: 'student' | 'cr' | 'gr';
  hasPushSubscription: boolean;
}

export interface SectionNotificationIndexDoc {
  id: string;
  classKey: string;
  sectionLabel: string;
  academicClassId: string | null;
  sectionId: string | null;
  className: string | null;
  sectionName: string | null;
  members: SectionNotificationIndexMember[];
  eligibleUids: string[];
  subscribedUids: string[];
  eligibleCount: number;
  subscribedCount: number;
  version: string;
  updatedAt: string;
}

export interface NotificationPlanMetaDoc {
  id: 'planMeta';
  studentMorningMinutes?: number;
  builtForDate: string;
  complete?: boolean;
  horizonDays: number;
  horizonEndDate: string;
  sectionPlanCount: number;
  teacherPlanCount: number;
  sectionIndexCount: number;
  calendarVersion: string;
  updatedAt: string;
}

export interface SectionScopeInfo {
  classId?: string | null;
  className?: string | null;
  sectionId?: string | null;
  sectionName?: string | null;
  assignedClass?: string | null;
}

export interface AcademicCalendarBundleLike {
  settings?: AcademicCalendarSettings | null;
  entries: AcademicCalendarEntry[];
}

export type DuePlanAction =
  | { kind: 'combined' }
  | { kind: 'morning' }
  | { kind: 'pre30' }
  | { kind: 'expired' }
  | { kind: 'not_due'; nextActionAtMs: number | null };

function cleanStr(val: unknown): string {
  return String(val ?? '').trim();
}

function safeIdSegment(val: string): string {
  return cleanStr(val).replace(/[^a-zA-Z0-9_-]/g, '_');
}

function shortHash(value: unknown): string {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(value))
    .digest('hex')
    .slice(0, 16);
}

/**
 * Converts a YYYY-MM-DD + HH:MM time in Asia/Karachi (fixed UTC+05:00, no DST)
 * into an exact UTC epoch millisecond instant.
 */
export function karachiDateTimeToEpochMs(dateString: string, timeHHMM: string): number {
  const cleanDate = cleanStr(dateString);
  const cleanTime = cleanStr(timeHHMM);
  const [hhRaw, mmRaw] = cleanTime.split(':');
  const hh = String(Math.max(0, Math.min(23, Number(hhRaw) || 0))).padStart(2, '0');
  const mm = String(Math.max(0, Math.min(59, Number(mmRaw) || 0))).padStart(2, '0');
  return Date.parse(`${cleanDate}T${hh}:${mm}:00+05:00`);
}

export function karachiMinutesToEpochMs(dateString: string, totalMinutes: number): number {
  const clamped = Math.max(0, Math.min(23 * 60 + 59, Math.floor(totalMinutes)));
  const hh = String(Math.floor(clamped / 60)).padStart(2, '0');
  const mm = String(clamped % 60).padStart(2, '0');
  return karachiDateTimeToEpochMs(dateString, `${hh}:${mm}`);
}

export function addDaysToIsoDate(dateString: string, deltaDays: number): string {
  const [y, m, d] = cleanStr(dateString).split('-').map(Number);
  const utc = new Date(Date.UTC(y, (m || 1) - 1, (d || 1) + deltaDays));
  const yy = utc.getUTCFullYear();
  const mm = String(utc.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(utc.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

export function enumerateHorizonDates(startDate: string, horizonDays: number): string[] {
  const clamped = Math.max(1, Math.min(MAX_PLAN_HORIZON_DAYS, Math.floor(horizonDays)));
  const out: string[] = [];
  for (let i = 0; i < clamped; i += 1) {
    out.push(addDaysToIsoDate(startDate, i));
  }
  return out;
}

export function buildSectionPlanDocId(classKey: string, dateString: string): string {
  return `section_${safeIdSegment(classKey)}_${safeIdSegment(dateString)}`;
}

export function buildTeacherPlanDocId(teacherUid: string, dateString: string): string {
  return `teacher_${safeIdSegment(teacherUid)}_${safeIdSegment(dateString)}`;
}

export function computeCalendarVersion(bundle: AcademicCalendarBundleLike): string {
  return shortHash({
    s: bundle.settings?.semesterStartDate || null,
    e: bundle.settings?.semesterEndDate || null,
    entries: (bundle.entries || []).map((ent) => ({
      id: ent.id,
      t: ent.type,
      s: ent.status,
      sc: ent.scope,
      sd: ent.startDate,
      ed: ent.endDate,
      c: ent.classId || null,
      sec: ent.sectionId || null,
    })),
  });
}

function isTerminalPlanSubStatus(status: unknown): boolean {
  const s = cleanStr(status).toLowerCase();
  return s === 'accepted_by_push_service' || s === 'covered_by_combined' || s === 'sent';
}

function normalizeTimestampToMs(val: unknown): number | null {
  if (val === null || val === undefined) return null;
  if (val instanceof Date) return Number.isFinite(val.getTime()) ? val.getTime() : null;
  if (typeof val === 'number') return Number.isFinite(val) ? val : null;
  if (typeof val === 'string') {
    const parsed = Date.parse(val);
    return Number.isFinite(parsed) ? parsed : null;
  }
  if (typeof val === 'object') {
    const anyVal = val as any;
    if (typeof anyVal.toMillis === 'function') {
      const ms = anyVal.toMillis();
      return Number.isFinite(ms) ? ms : null;
    }
    if (typeof anyVal.seconds === 'number') {
      return anyVal.seconds * 1000 + Math.floor(Number(anyVal.nanoseconds || 0) / 1e6);
    }
    if (typeof anyVal._seconds === 'number') {
      return anyVal._seconds * 1000 + Math.floor(Number(anyVal._nanoseconds || 0) / 1e6);
    }
  }
  return null;
}

export function normalizePlanFromFirestore(
  id: string,
  raw: Record<string, any> | null | undefined
): NotificationDailyPlan | null {
  if (!raw || typeof raw !== 'object') return null;
  const planType = raw.planType === 'teacher' ? 'teacher' : 'section';
  const nextActionAtMs =
    typeof raw.nextActionAtMs === 'number' && Number.isFinite(raw.nextActionAtMs)
      ? raw.nextActionAtMs
      : normalizeTimestampToMs(raw.nextActionAt);

  return {
    id: cleanStr(raw.id) || id,
    planType,
    dateString: cleanStr(raw.dateString),
    classKey: cleanStr(raw.classKey),
    classId: cleanStr(raw.classId),
    academicClassId: cleanStr(raw.academicClassId) || null,
    sectionId: cleanStr(raw.sectionId) || null,
    className: cleanStr(raw.className) || null,
    sectionName: cleanStr(raw.sectionName) || null,
    teacherUid: cleanStr(raw.teacherUid) || null,
    status: (cleanStr(raw.status) as DailyPlanStatus) || 'pending',
    nextActionAt: nextActionAtMs !== null ? new Date(nextActionAtMs) : null,
    nextActionAtMs,
    hasClasses: Boolean(raw.hasClasses),
    activeCount: Number(raw.activeCount || 0),
    suppressedByCalendar: Boolean(raw.suppressedByCalendar),
    calendarReason: cleanStr(raw.calendarReason) || null,
    morningDueAtMs: typeof raw.morningDueAtMs === 'number' ? raw.morningDueAtMs : null,
    morningCutoffAtMs: typeof raw.morningCutoffAtMs === 'number' ? raw.morningCutoffAtMs : null,
    morningStatus: (cleanStr(raw.morningStatus) as PlanSubAlertStatus) || 'not_applicable',
    morningJobKey: cleanStr(raw.morningJobKey) || null,
    morningPayload: raw.morningPayload || null,
    pre30DueAtMs: typeof raw.pre30DueAtMs === 'number' ? raw.pre30DueAtMs : null,
    pre30ClassStartAtMs: typeof raw.pre30ClassStartAtMs === 'number' ? raw.pre30ClassStartAtMs : null,
    pre30Status: (cleanStr(raw.pre30Status) as PlanSubAlertStatus) || 'not_applicable',
    pre30JobKey: cleanStr(raw.pre30JobKey) || null,
    pre30Payload: raw.pre30Payload || null,
    combinedJobKey: cleanStr(raw.combinedJobKey) || null,
    combinedPayload: raw.combinedPayload || null,
    combinedStatus: (cleanStr(raw.combinedStatus) as any) || 'not_applicable',
    laterClasses: Array.isArray(raw.laterClasses) ? raw.laterClasses : [],
    firstClass: raw.firstClass || null,
    timetableVersion: cleanStr(raw.timetableVersion),
    calendarVersion: cleanStr(raw.calendarVersion),
    retryCount: Number(raw.retryCount || 0),
    nextRetryAtMs: typeof raw.nextRetryAtMs === 'number' ? raw.nextRetryAtMs : null,
    generatedAt: cleanStr(raw.generatedAt),
    updatedAt: cleanStr(raw.updatedAt),
  };
}

/**
 * Recomputes `status`, `morningStatus`/`pre30Status` expiration, and `nextActionAt`
 * on a daily plan deterministically for a given `nowMs`.
 */
export function computePlanNextActionState(
  plan: NotificationDailyPlan,
  nowMs: number
): NotificationDailyPlan {
  if (!plan.hasClasses) {
    return {
      ...plan,
      status: plan.suppressedByCalendar ? 'suppressed' : 'no_classes',
      nextActionAt: null,
      nextActionAtMs: null,
    };
  }

  let morningStatus = plan.morningStatus;
  let pre30Status = plan.pre30Status;
  const hasRetryScheduled =
    plan.retryCount > 0 && typeof plan.nextRetryAtMs === 'number' && plan.nextRetryAtMs > 0;

  // A delayed student retry must never announce a class that has already started.
  const allowLateRetry = plan.planType === 'teacher' && hasRetryScheduled;
  if (
    morningStatus === 'pending' &&
    plan.morningCutoffAtMs !== null &&
    nowMs > plan.morningCutoffAtMs &&
    !allowLateRetry
  ) {
    morningStatus = 'expired';
  }

  // Preserve the separate teacher retry policy.
  if (
    pre30Status === 'pending' &&
    plan.pre30ClassStartAtMs !== null &&
    nowMs >= plan.pre30ClassStartAtMs &&
    !allowLateRetry
  ) {
    pre30Status = 'expired';
  }

  if (plan.planType === 'teacher' && pre30Status !== 'pending' && plan.laterClasses?.length) {
    const [next, ...laterClasses] = plan.laterClasses;
    return computePlanNextActionState({
      ...plan, ...next, laterClasses, morningStatus, pre30Status: 'pending',
      combinedStatus: 'not_applicable', combinedJobKey: null, combinedPayload: null,
      retryCount: 0, nextRetryAtMs: null,
    }, nowMs);
  }

  const candidateInstants: number[] = [];
  if (morningStatus === 'pending' && plan.morningDueAtMs !== null) {
    candidateInstants.push(plan.morningDueAtMs);
  }
  if (pre30Status === 'pending' && plan.pre30DueAtMs !== null) {
    candidateInstants.push(plan.pre30DueAtMs);
  }

  if (candidateInstants.length === 0) {
    const anyCompleted =
      isTerminalPlanSubStatus(morningStatus) ||
      isTerminalPlanSubStatus(pre30Status) ||
      plan.combinedStatus === 'accepted_by_push_service';
    return {
      ...plan,
      morningStatus,
      pre30Status,
      status: anyCompleted ? 'completed' : 'expired',
      nextActionAt: null,
      nextActionAtMs: null,
      nextRetryAtMs: null,
    };
  }

  let nextActionAtMs = Math.min(...candidateInstants);
  if (hasRetryScheduled && plan.nextRetryAtMs! > nextActionAtMs) {
    nextActionAtMs = plan.nextRetryAtMs!;
  }

  return {
    ...plan,
    morningStatus,
    pre30Status,
    status: 'pending',
    nextActionAt: new Date(nextActionAtMs),
    nextActionAtMs,
  };
}

/**
 * Evaluates what exact notification action (if any) a pending daily plan must take at `nowMs`.
 * Preserves exact combined missed-window behavior:
 * - If BOTH morning and pre30 are pending and currently inside their respective windows -> `combined` (1 alert).
 * - If morning is already sent/covered and pre30 is pending & inside its window -> standalone `pre30`.
 * - If morning is pending & inside its window while pre30 is still in the future -> `morning` (and `nextActionAt` advances to `pre30DueAtMs`).
 */
export function evaluateDuePlanAction(
  plan: NotificationDailyPlan,
  nowMs: number,
  todayDateString: string
): DuePlanAction {
  if (!plan.hasClasses) return { kind: 'expired' };
  if (plan.dateString && plan.dateString < todayDateString) {
    return { kind: 'expired' };
  }

  // Respect explicit transient-failure backoff instant
  if (plan.retryCount > 0 && typeof plan.nextRetryAtMs === 'number' && plan.nextRetryAtMs > nowMs) {
    return { kind: 'not_due', nextActionAtMs: plan.nextRetryAtMs };
  }

  const hasResumableRetry = plan.planType === 'teacher' && plan.retryCount > 0;
  const morningPending =
    plan.morningStatus === 'pending' &&
    plan.morningDueAtMs !== null &&
    plan.morningCutoffAtMs !== null &&
    Boolean(plan.morningJobKey && plan.morningPayload);
  const pre30Pending =
    plan.pre30Status === 'pending' &&
    plan.pre30DueAtMs !== null &&
    plan.pre30ClassStartAtMs !== null &&
    Boolean(plan.pre30JobKey && plan.pre30Payload);

  const morningDueNow =
    morningPending &&
    nowMs >= plan.morningDueAtMs! &&
    (nowMs <= plan.morningCutoffAtMs! || hasResumableRetry);

  const pre30DueNow =
    pre30Pending &&
    nowMs >= plan.pre30DueAtMs! &&
    (nowMs < plan.pre30ClassStartAtMs! || hasResumableRetry);

  if (morningDueNow && pre30DueNow && plan.combinedJobKey && plan.combinedPayload) {
    return { kind: 'combined' };
  }
  if (morningDueNow) {
    return { kind: 'morning' };
  }
  if (pre30DueNow) {
    return { kind: 'pre30' };
  }

  const recomputed = computePlanNextActionState(plan, nowMs);
  if (recomputed.status !== 'pending') {
    return { kind: 'expired' };
  }
  return { kind: 'not_due', nextActionAtMs: recomputed.nextActionAtMs };
}

/**
 * Computes a single section's daily plan for `dateString`, preserving completed
 * idempotency statuses from `existingPlan` or `existingLogsByKey`.
 */
export function computeSectionDailyPlan(params: {
  schedule: RecurringSchedule;
  dateString: string;
  overrides: ScheduleOverrideItem[];
  sectionScope?: SectionScopeInfo | null;
  calendarBundle: AcademicCalendarBundleLike;
  calendarVersion: string;
  nowMs: number;
  existingPlan?: NotificationDailyPlan | null;
  existingLogsByKey?: Map<string, Record<string, any>>;
}): NotificationDailyPlan {
  const { schedule, dateString, overrides, sectionScope, calendarBundle, calendarVersion, nowMs } =
    params;
  const classKey = cleanScheduleClassKey(schedule.classId);
  const planId = buildSectionPlanDocId(classKey, dateString);
  const nowIso = new Date(nowMs).toISOString();

  // Evaluate at 07:00 AM PKT on `dateString` to derive exact payloads, job keys, and first valid class
  const evalAnchorMs = karachiMinutesToEpochMs(dateString, SCHEDULE_MORNING_SUMMARY_MINUTES_PKT);
  const evalRes = evaluateSectionScheduleAlertWindows({
    schedule,
    overrides,
    calendarContext: {
      settings: calendarBundle.settings,
      entries: calendarBundle.entries,
      classId: sectionScope?.classId || null,
      className: sectionScope?.className || null,
      sectionId: sectionScope?.sectionId || null,
      sectionName: sectionScope?.sectionName || null,
      assignedClass: sectionScope?.assignedClass || schedule.classId,
    },
    nowMs: evalAnchorMs,
  });

  const timetableVersion = shortHash({
    classId: schedule.classId,
    status: schedule.status,
    startDate: schedule.startDate || null,
    endDate: schedule.endDate || null,
    items: schedule.items,
    overrides,
  });

  const existing = params.existingPlan || null;
  const logs = params.existingLogsByKey;

  if (!evalRes.hasClassesToday || !evalRes.firstActiveClass) {
    return {
      id: planId,
      planType: 'section',
      dateString,
      classKey,
      classId: schedule.classId,
      academicClassId: sectionScope?.classId || null,
      sectionId: sectionScope?.sectionId || null,
      className: sectionScope?.className || null,
      sectionName: sectionScope?.sectionName || null,
      teacherUid: null,
      status: evalRes.suppressedByCalendar ? 'suppressed' : 'no_classes',
      nextActionAt: null,
      nextActionAtMs: null,
      hasClasses: false,
      activeCount: 0,
      suppressedByCalendar: Boolean(evalRes.suppressedByCalendar),
      calendarReason: evalRes.calendarDecision?.reasonCode || null,
      morningDueAtMs: null,
      morningCutoffAtMs: null,
      morningStatus: 'not_applicable',
      morningJobKey: null,
      morningPayload: null,
      pre30DueAtMs: null,
      pre30ClassStartAtMs: null,
      pre30Status: 'not_applicable',
      pre30JobKey: null,
      pre30Payload: null,
      combinedJobKey: null,
      combinedPayload: null,
      combinedStatus: 'not_applicable',
      firstClass: null,
      timetableVersion,
      calendarVersion,
      retryCount: 0,
      nextRetryAtMs: null,
      generatedAt: existing?.generatedAt || nowIso,
      updatedAt: nowIso,
    };
  }

  const firstClass = evalRes.firstActiveClass;
  const firstStartMinutes = timeStringToMinutes(firstClass.startTime);
  const pre30TriggerMinutes = Math.max(0, firstStartMinutes - PRE_CLASS_REMINDER_LEAD_MINUTES);
  const morningDueAtMs = karachiMinutesToEpochMs(dateString, SCHEDULE_MORNING_SUMMARY_MINUTES_PKT);
  const morningCutoffAtMs = karachiMinutesToEpochMs(
    dateString,
    evalRes.morningEndCutoffMinutes ?? SCHEDULE_MORNING_CUTOFF_MINUTES_PKT
  );
  const pre30DueAtMs = karachiMinutesToEpochMs(dateString, pre30TriggerMinutes);
  const pre30ClassStartAtMs = karachiMinutesToEpochMs(dateString, firstStartMinutes);

  // Preserve completed notification states across CR edits & calendar refreshes!
  let morningStatus: PlanSubAlertStatus = 'pending';
  let pre30Status: PlanSubAlertStatus = 'pending';
  let combinedStatus: NotificationDailyPlan['combinedStatus'] = 'pending';

  if (existing) {
    if (isTerminalPlanSubStatus(existing.morningStatus)) {
      morningStatus = existing.morningStatus;
    }
    const sameFirstClass =
      existing.firstClass &&
      existing.firstClass.entryId === firstClass.entryId &&
      existing.firstClass.startTime === firstClass.startTime &&
      existing.pre30JobKey === evalRes.pre30JobKey;
    if (sameFirstClass && isTerminalPlanSubStatus(existing.pre30Status)) {
      pre30Status = existing.pre30Status;
    }
    if (
      sameFirstClass &&
      existing.combinedStatus === 'accepted_by_push_service' &&
      existing.combinedJobKey === evalRes.combinedJobKey
    ) {
      combinedStatus = 'accepted_by_push_service';
    }
  }

  // Also respect authoritative `notificationSchedulerLog` terminal entries if provided
  if (logs) {
    const mLog = evalRes.morningJobKey ? logs.get(evalRes.morningJobKey) : null;
    if (mLog && isTerminalPlanSubStatus(mLog.status)) {
      morningStatus = cleanStr(mLog.coveredByCombinedKey)
        ? 'covered_by_combined'
        : 'accepted_by_push_service';
    }
    const pLog = evalRes.pre30JobKey ? logs.get(evalRes.pre30JobKey) : null;
    if (pLog && isTerminalPlanSubStatus(pLog.status)) {
      pre30Status = cleanStr(pLog.coveredByCombinedKey)
        ? 'covered_by_combined'
        : 'accepted_by_push_service';
    }
    const cLog = evalRes.combinedJobKey ? logs.get(evalRes.combinedJobKey) : null;
    if (cLog && isTerminalPlanSubStatus(cLog.status)) {
      combinedStatus = 'accepted_by_push_service';
      morningStatus = 'covered_by_combined';
      pre30Status = 'covered_by_combined';
    }
  }

  const basePlan: NotificationDailyPlan = {
    id: planId,
    planType: 'section',
    dateString,
    classKey,
    classId: schedule.classId,
    academicClassId: sectionScope?.classId || null,
    sectionId: sectionScope?.sectionId || null,
    className: sectionScope?.className || null,
    sectionName: sectionScope?.sectionName || null,
    teacherUid: null,
    status: 'pending',
    nextActionAt: null,
    nextActionAtMs: null,
    hasClasses: true,
    activeCount: evalRes.activeCount,
    suppressedByCalendar: false,
    calendarReason: null,
    morningDueAtMs,
    morningCutoffAtMs,
    morningStatus,
    morningJobKey: evalRes.morningJobKey,
    morningPayload: evalRes.morningPayload
      ? {
          title: evalRes.morningPayload.title,
          body: evalRes.morningPayload.body,
          url: evalRes.morningPayload.url,
        }
      : null,
    pre30DueAtMs,
    pre30ClassStartAtMs,
    pre30Status,
    pre30JobKey: evalRes.pre30JobKey,
    pre30Payload: evalRes.pre30Payload
      ? {
          title: evalRes.pre30Payload.title,
          body: evalRes.pre30Payload.body,
          url: evalRes.pre30Payload.url,
        }
      : null,
    combinedJobKey: evalRes.combinedJobKey,
    combinedPayload: evalRes.combinedPayload
      ? {
          title: evalRes.combinedPayload.title,
          body: evalRes.combinedPayload.body,
          url: evalRes.combinedPayload.url,
        }
      : null,
    combinedStatus,
    firstClass: {
      entryId: firstClass.entryId,
      subjectId: firstClass.subjectId || null,
      subjectName: firstClass.subjectName,
      subjectCode: firstClass.subjectCode || firstClass.code || null,
      startTime: firstClass.startTime,
      endTime: firstClass.endTime,
      room: firstClass.room || null,
      teacherName: firstClass.teacherName || null,
      sectionLabel: schedule.classId,
      classKey,
    },
    timetableVersion,
    calendarVersion,
    retryCount:
      existing && existing.timetableVersion === timetableVersion ? Number(existing.retryCount || 0) : 0,
    nextRetryAtMs:
      existing && existing.timetableVersion === timetableVersion ? existing.nextRetryAtMs : null,
    generatedAt: existing?.generatedAt || nowIso,
    updatedAt: nowIso,
  };

  return computePlanNextActionState(basePlan, nowMs);
}

/**
 * Computes a single teacher's daily plan for `dateString`, preserving completed states.
 */
export function computeTeacherDailyPlan(params: {
  teacherUid: string;
  teacherEmail?: string;
  teacherAssignments: TeacherAssignmentMatchCandidate[];
  schedules: RecurringSchedule[];
  overridesByClassKey: Map<string, ScheduleOverrideItem[]>;
  sectionScopeByClassKey: Map<string, SectionScopeInfo>;
  calendarBundle: AcademicCalendarBundleLike;
  calendarVersion: string;
  dateString: string;
  nowMs: number;
  existingPlan?: NotificationDailyPlan | null;
  existingLogsByKey?: Map<string, Record<string, any>>;
}): NotificationDailyPlan {
  const {
    teacherUid,
    teacherEmail,
    teacherAssignments,
    schedules,
    overridesByClassKey,
    sectionScopeByClassKey,
    calendarBundle,
    calendarVersion,
    dateString,
    nowMs,
  } = params;
  const planId = buildTeacherPlanDocId(teacherUid, dateString);
  const nowIso = new Date(nowMs).toISOString();

  const evalAnchorMs = karachiMinutesToEpochMs(dateString, TEACHER_MORNING_SUMMARY_MINUTES_PKT);
  const teacherEval = evaluateTeacherScheduleAlertWindows({
    teacherUid,
    teacherEmail,
    teacherAssignments,
    schedules,
    overridesByClassKey,
    calendarContext: {
      settings: calendarBundle.settings,
      entries: calendarBundle.entries,
    },
    sectionScopeByClassKey,
    nowMs: evalAnchorMs,
  });

  const existing = params.existingPlan || null;
  const logs = params.existingLogsByKey;
  const timetableVersion = shortHash({
    teacherUid,
    dateString,
    slots: teacherEval.classes.map(c => [c.pre30JobKey, c.pre30Payload, c.occurrence.endTime]),
    activeCount: teacherEval.activeCount,
    firstEntry: teacherEval.firstActiveClass?.occurrence.entryId || null,
    firstStart: teacherEval.firstActiveClass?.occurrence.startTime || null,
    firstClassKey: teacherEval.firstActiveClass?.classKey || null,
    firstRoom: teacherEval.firstActiveClass?.occurrence.room || null,
    firstSubject: teacherEval.firstActiveClass?.occurrence.subjectName || null,
  });

  if (!teacherEval.hasClassesToday || !teacherEval.firstActiveClass) {
    return {
      id: planId,
      planType: 'teacher',
      dateString,
      classKey: '',
      classId: '',
      academicClassId: null,
      sectionId: null,
      className: null,
      sectionName: null,
      teacherUid,
      status: 'no_classes',
      nextActionAt: null,
      nextActionAtMs: null,
      hasClasses: false,
      activeCount: 0,
      suppressedByCalendar: false,
      calendarReason: null,
      morningDueAtMs: null,
      morningCutoffAtMs: null,
      morningStatus: 'not_applicable',
      morningJobKey: null,
      morningPayload: null,
      pre30DueAtMs: null,
      pre30ClassStartAtMs: null,
      pre30Status: 'not_applicable',
      pre30JobKey: null,
      pre30Payload: null,
      combinedJobKey: null,
      combinedPayload: null,
      combinedStatus: 'not_applicable',
      firstClass: null,
      timetableVersion,
      calendarVersion,
      retryCount: 0,
      nextRetryAtMs: null,
      generatedAt: existing?.generatedAt || nowIso,
      updatedAt: nowIso,
    };
  }

  const first = teacherEval.firstActiveClass;
  const firstStartMinutes = timeStringToMinutes(first.occurrence.startTime);
  const pre30TriggerMinutes = Math.max(0, firstStartMinutes - PRE_CLASS_REMINDER_LEAD_MINUTES);
  const morningDueAtMs = karachiMinutesToEpochMs(dateString, TEACHER_MORNING_SUMMARY_MINUTES_PKT);
  const morningCutoffAtMs = karachiMinutesToEpochMs(
    dateString,
    teacherEval.morningEndCutoffMinutes ?? SCHEDULE_MORNING_CUTOFF_MINUTES_PKT
  );
  const pre30DueAtMs = karachiMinutesToEpochMs(dateString, pre30TriggerMinutes);
  const pre30ClassStartAtMs = karachiMinutesToEpochMs(dateString, firstStartMinutes);

  let morningStatus: PlanSubAlertStatus = 'pending';
  let pre30Status: PlanSubAlertStatus = 'pending';
  let combinedStatus: NotificationDailyPlan['combinedStatus'] = 'pending';

  if (existing) {
    if (isTerminalPlanSubStatus(existing.morningStatus)) {
      morningStatus = existing.morningStatus;
    }
    const sameFirst =
      existing.firstClass &&
      existing.firstClass.entryId === first.occurrence.entryId &&
      existing.firstClass.startTime === first.occurrence.startTime &&
      existing.pre30JobKey === first.pre30JobKey;
    if (sameFirst && isTerminalPlanSubStatus(existing.pre30Status)) {
      pre30Status = existing.pre30Status;
    }
    if (
      sameFirst &&
      existing.combinedStatus === 'accepted_by_push_service' &&
      existing.combinedJobKey === teacherEval.combinedJobKey
    ) {
      combinedStatus = 'accepted_by_push_service';
    }
  }

  if (logs) {
    const mLog = teacherEval.morningJobKey ? logs.get(teacherEval.morningJobKey) : null;
    if (mLog && isTerminalPlanSubStatus(mLog.status)) {
      morningStatus = cleanStr(mLog.coveredByCombinedKey)
        ? 'covered_by_combined'
        : 'accepted_by_push_service';
    }
    const pLog = first.pre30JobKey ? logs.get(first.pre30JobKey) : null;
    if (pLog && isTerminalPlanSubStatus(pLog.status)) {
      pre30Status = cleanStr(pLog.coveredByCombinedKey)
        ? 'covered_by_combined'
        : 'accepted_by_push_service';
    }
    const cLog = teacherEval.combinedJobKey ? logs.get(teacherEval.combinedJobKey) : null;
    if (cLog && isTerminalPlanSubStatus(cLog.status)) {
      combinedStatus = 'accepted_by_push_service';
      morningStatus = 'covered_by_combined';
      pre30Status = 'covered_by_combined';
    }
  }

  const basePlan: NotificationDailyPlan = {
    id: planId,
    planType: 'teacher',
    dateString,
    classKey: first.classKey,
    classId: first.sectionLabel,
    academicClassId: null,
    sectionId: null,
    className: null,
    sectionName: null,
    teacherUid,
    status: 'pending',
    nextActionAt: null,
    nextActionAtMs: null,
    hasClasses: true,
    activeCount: teacherEval.activeCount,
    suppressedByCalendar: false,
    calendarReason: null,
    morningDueAtMs,
    morningCutoffAtMs,
    morningStatus,
    morningJobKey: teacherEval.morningJobKey,
    morningPayload: teacherEval.morningPayload
      ? {
          title: teacherEval.morningPayload.title,
          body: teacherEval.morningPayload.body,
          url: teacherEval.morningPayload.url,
        }
      : null,
    pre30DueAtMs,
    pre30ClassStartAtMs,
    pre30Status,
    laterClasses: teacherEval.classes.slice(1).filter(c =>
      !isTerminalPlanSubStatus(logs?.get(c.pre30JobKey)?.status)
    ).map(({ occurrence: o, classKey, sectionLabel, pre30JobKey, pre30Payload, pre30TriggerMinutes, startMinutes }) => ({
      classKey, classId: sectionLabel, pre30JobKey, pre30Payload,
      pre30DueAtMs: karachiMinutesToEpochMs(dateString, pre30TriggerMinutes),
      pre30ClassStartAtMs: karachiMinutesToEpochMs(dateString, startMinutes),
      firstClass: { entryId: o.entryId, subjectId: o.subjectId || null,
        subjectName: o.subjectName, subjectCode: o.subjectCode || o.code || null,
        startTime: o.startTime, endTime: o.endTime, room: o.room || null,
        teacherName: o.teacherName || null, sectionLabel, classKey },
    })),
    pre30JobKey: first.pre30JobKey,
    pre30Payload: {
      title: first.pre30Payload.title,
      body: first.pre30Payload.body,
      url: first.pre30Payload.url,
    },
    combinedJobKey: teacherEval.combinedJobKey,
    combinedPayload: teacherEval.combinedPayload
      ? {
          title: teacherEval.combinedPayload.title,
          body: teacherEval.combinedPayload.body,
          url: teacherEval.combinedPayload.url,
        }
      : null,
    combinedStatus,
    firstClass: {
      entryId: first.occurrence.entryId,
      subjectId: first.occurrence.subjectId || null,
      subjectName: first.occurrence.subjectName,
      subjectCode: first.occurrence.subjectCode || first.occurrence.code || null,
      startTime: first.occurrence.startTime,
      endTime: first.occurrence.endTime,
      room: first.occurrence.room || null,
      teacherName: first.occurrence.teacherName || null,
      sectionLabel: first.sectionLabel,
      classKey: first.classKey,
    },
    timetableVersion,
    calendarVersion,
    retryCount:
      existing && existing.timetableVersion === timetableVersion ? Number(existing.retryCount || 0) : 0,
    nextRetryAtMs:
      existing && existing.timetableVersion === timetableVersion ? existing.nextRetryAtMs : null,
    generatedAt: existing?.generatedAt || nowIso,
    updatedAt: nowIso,
  };

  return computePlanNextActionState(basePlan, nowMs);
}

/**
 * Executes the SINGLE indexed due-work query on `notificationDailyPlans`:
 *   WHERE dateString == todayPKT AND status == 'pending' AND nextActionAt <= now ORDER BY nextActionAt ASC LIMIT batchSize
 */
export async function queryDueDailyPlans(params: {
  db: PushDbAdapter;
  nowMs: number;
  limit: number;
  idToken: string;
}): Promise<NotificationDailyPlan[]> {
  const { db, nowMs, limit, idToken } = params;
  const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
  const nowDate = new Date(nowMs);

  if (!db.queryDocs) {
    throw new Error('The notification queue requires indexed Firestore queries.');
  }
  const rawDocs = await db.queryDocs(
    'notificationDailyPlans',
    [
      { field: 'dateString', op: 'EQUAL', value: getKarachiTodayDateString(nowMs) },
      { field: 'status', op: 'EQUAL', value: 'pending' },
      { field: 'nextActionAt', op: 'LESS_THAN_OR_EQUAL', value: nowDate },
    ],
    idToken,
    safeLimit,
    { orderBy: { field: 'nextActionAt', direction: 'asc' } }
  );

  return rawDocs
    .map((d) => normalizePlanFromFirestore(d.id, d.data))
    .filter((p): p is NotificationDailyPlan => Boolean(p));
}

/**
 * Checks whether a user has at least one active, non-expired `pushSubscriptions` document
 * with `scheduleReminders` enabled. Never returns endpoints or crypto keys.
 */
function hasValidSchedulePushSubscription(
  subDocs: Array<{ id: string; data: Record<string, any> }>,
  userDoc?: Record<string, any> | null
): boolean {
  const userPrefs = userDoc?.notificationPreferences;
  for (const sub of subDocs) {
    const d = sub.data || {};
    if (d.disabled === true || d.isActive === false) continue;
    if (d.expiredAt || d.unsubscribedAt) continue;
    const endpoint = cleanStr(d.subscription?.endpoint || d.endpoint);
    const p256dh = cleanStr(d.subscription?.keys?.p256dh);
    const auth = cleanStr(d.subscription?.keys?.auth);
    if (!endpoint.startsWith('https://') || !p256dh || !auth) continue;
    const rawPrefs = d.preferences || userPrefs || {};
    const normalized = {
      enabled: rawPrefs.enabled !== undefined ? Boolean(rawPrefs.enabled) : true,
      cancellations: rawPrefs.cancellations !== undefined ? Boolean(rawPrefs.cancellations) : true,
      assignments: rawPrefs.assignments !== undefined ? Boolean(rawPrefs.assignments) : true,
      marks: rawPrefs.marks !== undefined ? Boolean(rawPrefs.marks) : true,
      scheduleReminders:
        rawPrefs.scheduleReminders !== undefined ? Boolean(rawPrefs.scheduleReminders) : true,
      attendance: rawPrefs.attendance !== undefined ? Boolean(rawPrefs.attendance) : true,
    };
    if (isCategoryEnabledInPrefs(normalized, 'scheduleReminders')) {
      return true;
    }
  }
  return false;
}

/**
 * Builds and persists `sectionNotificationIndexes/{classKey}` for ONE section using
 * scoped Firestore queries (when `sectionId` is known) without scanning unrelated sections.
 *
 * SECURITY INVARIANT: Stores ONLY UIDs, role tags, and `hasPushSubscription`.
 * NEVER duplicates push endpoints, `p256dh`, or `auth` secrets.
 */
export async function syncSectionNotificationIndex(params: {
  db: PushDbAdapter;
  idToken: string;
  sectionLabel: string;
  sectionScope?: SectionScopeInfo | null;
  nowMs: number;
  existingIndex?: SectionNotificationIndexDoc | null;
  skipWrite?: boolean;
  preloaded?: {
    usersByUid?: Map<string, Record<string, any>>;
    enrollments?: Array<{ id: string; data: Record<string, any> }>;
    crAssignments?: Array<{ id: string; data: Record<string, any> }>;
    grAssignments?: Array<{ id: string; data: Record<string, any> }>;
  };
}): Promise<SectionNotificationIndexDoc> {
  const { db, idToken, sectionLabel, sectionScope, nowMs, preloaded } = params;
  const classKey = cleanScheduleClassKey(sectionLabel);
  const sectionId = cleanStr(sectionScope?.sectionId);
  const nowIso = new Date(nowMs).toISOString();

  let enrollments = preloaded?.enrollments;
  let crAssignments = preloaded?.crAssignments;
  let grAssignments = preloaded?.grAssignments;
  const usersByUid = new Map<string, Record<string, any>>(preloaded?.usersByUid || []);

  if (!enrollments || !crAssignments || !grAssignments) {
    if (sectionId && typeof db.queryDocs === 'function') {
      const [eDocs, crDocs, grDocs, scopedUserDocs] = await Promise.all([
        db
          .queryDocs('studentEnrollments', [{ field: 'sectionId', op: 'EQUAL', value: sectionId }], idToken, 1000)
          .catch(() => []),
        db
          .queryDocs('crAssignments', [{ field: 'sectionId', op: 'EQUAL', value: sectionId }], idToken, 100)
          .catch(() => []),
        db
          .queryDocs('grAssignments', [{ field: 'sectionId', op: 'EQUAL', value: sectionId }], idToken, 100)
          .catch(() => []),
        db
          .queryDocs('users', [{ field: 'sectionId', op: 'EQUAL', value: sectionId }], idToken, 1000)
          .catch(() => []),
      ]);
      enrollments = eDocs;
      crAssignments = crDocs;
      grAssignments = grDocs;
      for (const u of scopedUserDocs) {
        const uid = cleanStr(u.data?.uid || u.id);
        if (uid) usersByUid.set(uid, { ...u.data, uid });
      }
      // Also load any enrolled/CR/GR user docs whose user record lacked `sectionId`
      const missingUids = new Set<string>();
      for (const rec of [...eDocs, ...crDocs, ...grDocs]) {
        const uid = cleanStr(rec.data?.studentUid || rec.data?.uid);
        if (uid && !usersByUid.has(uid)) missingUids.add(uid);
      }
      const missingUidList = Array.from(missingUids);
      for (let i = 0; i < missingUidList.length; i += 15) {
        const batch = missingUidList.slice(i, i + 15);
        const fetched = await Promise.all(
          batch.map(async (uid) => ({
            uid,
            uDoc: await db.getDoc('users', uid, idToken).catch(() => null),
          }))
        );
        for (const item of fetched) {
          if (item.uDoc) usersByUid.set(item.uid, { ...item.uDoc, uid: item.uid });
        }
      }
    } else {
      const [uDocs, eDocs, crDocs, grDocs] = await Promise.all([
        usersByUid.size > 0 ? Promise.resolve([]) : listAllDocsPaginated(db, 'users', idToken),
        listAllDocsPaginated(db, 'studentEnrollments', idToken),
        listAllDocsPaginated(db, 'crAssignments', idToken),
        listAllDocsPaginated(db, 'grAssignments', idToken),
      ]);
      for (const u of uDocs) {
        const uid = cleanStr(u.data?.uid || u.id);
        if (uid) usersByUid.set(uid, { ...u.data, uid });
      }
      enrollments = eDocs;
      crAssignments = crDocs;
      grAssignments = grDocs;
    }
  }

  const resolved = resolveActiveSectionRecipients({
    sectionContext: {
      sectionId,
      className: cleanStr(sectionScope?.className),
      sectionName: cleanStr(sectionScope?.sectionName),
      assignedClass: sectionLabel,
    },
    enrollments: enrollments || [],
    usersByUid,
    activeCrAssignments: crAssignments || [],
    activeGrAssignments: grAssignments || [],
  });

  const eligibleMembers: Array<{ uid: string; role: 'student' | 'cr' | 'gr' }> = [];
  const seenUids = new Set<string>();

  for (const r of resolved.recipients) {
    const uid = cleanStr(r.uid);
    if (!uid || seenUids.has(uid)) continue;
    const userDoc = usersByUid.get(uid);
    if (userDoc && !isAccountEligible(userDoc)) continue;
    const currentSectionId = cleanStr(userDoc?.sectionId);
    if (sectionId && currentSectionId && currentSectionId.toLowerCase() !== sectionId.toLowerCase()) {
      continue;
    }
    const currentAssignedClass = cleanStr(userDoc?.assignedClass);
    if (
      sectionLabel &&
      currentAssignedClass &&
      !doClassSectionLabelsMatch(sectionLabel, { assignedClass: currentAssignedClass })
    ) {
      continue;
    }
    seenUids.add(uid);
    const normalizedRole: 'student' | 'cr' | 'gr' =
      r.role === 'cr' ? 'cr' : r.role === 'gr' ? 'gr' : 'student';
    eligibleMembers.push({ uid, role: normalizedRole });
  }

  // Check push subscription presence via chunked `uid IN [...]` queries (never storing secrets!)
  const subsByUid = new Map<string, Array<{ id: string; data: Record<string, any> }>>();
  const eligibleUids = eligibleMembers.map((m) => m.uid);
  if (eligibleUids.length > 0) {
    if (typeof db.queryDocs === 'function') {
      for (let i = 0; i < eligibleUids.length; i += FIRESTORE_IN_QUERY_CHUNK_SIZE) {
        const chunk = eligibleUids.slice(i, i + FIRESTORE_IN_QUERY_CHUNK_SIZE);
        const docs = await db
          .queryDocs('pushSubscriptions', [{ field: 'uid', op: 'IN', value: chunk }], idToken, 500)
          .catch(() => []);
        for (const d of docs) {
          const u = cleanStr(d.data?.uid);
          if (!u) continue;
          const list = subsByUid.get(u) || [];
          list.push(d);
          subsByUid.set(u, list);
        }
      }
    } else {
      const allSubs = await listAllDocsPaginated(db, 'pushSubscriptions', idToken);
      const eligSet = new Set(eligibleUids);
      for (const d of allSubs) {
        const u = cleanStr(d.data?.uid);
        if (!u || !eligSet.has(u)) continue;
        const list = subsByUid.get(u) || [];
        list.push(d);
        subsByUid.set(u, list);
      }
    }
  }

  const members: SectionNotificationIndexMember[] = eligibleMembers.map((m) => ({
    uid: m.uid,
    role: m.role,
    hasPushSubscription: hasValidSchedulePushSubscription(
      subsByUid.get(m.uid) || [],
      usersByUid.get(m.uid) || null
    ),
  }));
  const subscribedUids = members.filter((m) => m.hasPushSubscription).map((m) => m.uid);

  const version = shortHash({ eligibleUids, subscribedUids });
  const existing = params.existingIndex;
  const unchanged = Boolean(
    existing &&
      existing.version === version &&
      existing.sectionLabel === sectionLabel &&
      (existing.sectionId || null) === (sectionId || null) &&
      (existing.academicClassId || null) === (sectionScope?.classId || null)
  );

  const indexDoc: SectionNotificationIndexDoc = {
    id: classKey,
    classKey,
    sectionLabel,
    academicClassId: sectionScope?.classId || null,
    sectionId: sectionId || null,
    className: sectionScope?.className || null,
    sectionName: sectionScope?.sectionName || null,
    members,
    eligibleUids,
    subscribedUids,
    eligibleCount: eligibleUids.length,
    subscribedCount: subscribedUids.length,
    version,
    updatedAt: unchanged && existing?.updatedAt ? existing.updatedAt : nowIso,
  };

  if (!params.skipWrite && !unchanged) {
    await db.setDoc('sectionNotificationIndexes', classKey, indexDoc, idToken);
  }
  return indexDoc;
}

/**
 * Updates a single user's `hasPushSubscription` / `subscribedUids` flag inside their
 * `sectionNotificationIndexes/{classKey}` document when they subscribe, unsubscribe, or
 * update notification preferences. Executes 2–3 targeted reads and 0 collection scans.
 */
export async function syncUserPushSubscriptionInSectionIndex(params: {
  db: PushDbAdapter;
  uid: string;
  idToken: string;
  nowMs: number;
}): Promise<boolean> {
  const { db, uid, idToken, nowMs } = params;
  const cleanUid = cleanStr(uid);
  if (!cleanUid) return false;

  const userDoc = await db.getDoc('users', cleanUid, idToken);
  const assignedClass = cleanStr(userDoc?.assignedClass);
  const sectionName = cleanStr(userDoc?.sectionName);
  const className = cleanStr(userDoc?.className);
  const userSectionId = cleanStr(userDoc?.sectionId);
  const candidateLabel =
    assignedClass || (className && sectionName ? `${className} - ${sectionName}` : '');
  let classKey = candidateLabel ? cleanScheduleClassKey(candidateLabel) : '';

  let existingIndex: SectionNotificationIndexDoc | null = null;
  if (classKey) {
    existingIndex = (await db.getDoc(
      'sectionNotificationIndexes',
      classKey,
      idToken
    )) as SectionNotificationIndexDoc | null;
  }
  if ((!existingIndex || !Array.isArray(existingIndex.members)) && userSectionId && typeof db.queryDocs === 'function') {
    const matched = await db.queryDocs(
      'sectionNotificationIndexes',
      [{ field: 'sectionId', op: 'EQUAL', value: userSectionId }],
      idToken,
      5
    );
    if (matched.length > 0 && matched[0]?.data) {
      existingIndex = { ...(matched[0].data as SectionNotificationIndexDoc), id: matched[0].id };
      classKey = cleanStr(existingIndex.classKey || matched[0].id);
    }
  }
  if (!classKey || !existingIndex || !Array.isArray(existingIndex.members)) return false;

  const memberIdx = existingIndex.members.findIndex((m) => cleanStr(m.uid) === cleanUid);
  if (memberIdx < 0) return false;

  const subDocs =
    typeof db.queryDocs === 'function'
      ? await db.queryDocs('pushSubscriptions', [{ field: 'uid', op: 'EQUAL', value: cleanUid }], idToken, 100)
      : (await listAllDocsPaginated(db, 'pushSubscriptions', idToken)).filter(
          (d) => cleanStr(d.data?.uid) === cleanUid
        );

  const accountActive = userDoc ? isAccountEligible(userDoc) : true;
  const hasPush = accountActive && hasValidSchedulePushSubscription(subDocs, userDoc);

  const nextMembers = existingIndex.members
    .filter((m) => (cleanStr(m.uid) === cleanUid ? accountActive : true))
    .map((m) =>
      cleanStr(m.uid) === cleanUid ? { ...m, hasPushSubscription: hasPush } : m
    );
  const nextEligibleUids = nextMembers.map((m) => m.uid);
  const nextSubscribedUids = nextMembers.filter((m) => m.hasPushSubscription).map((m) => m.uid);
  const nextVersion = shortHash({ eligibleUids: nextEligibleUids, subscribedUids: nextSubscribedUids });

  if (
    existingIndex.version === nextVersion &&
    existingIndex.eligibleCount === nextEligibleUids.length &&
    existingIndex.subscribedCount === nextSubscribedUids.length
  ) {
    return true;
  }

  await db.setDoc(
    'sectionNotificationIndexes',
    classKey,
    {
      ...existingIndex,
      members: nextMembers,
      eligibleUids: nextEligibleUids,
      subscribedUids: nextSubscribedUids,
      eligibleCount: nextEligibleUids.length,
      subscribedCount: nextSubscribedUids.length,
      version: nextVersion,
      updatedAt: new Date(nowMs).toISOString(),
    },
    idToken
  );
  return true;
}

export const PENDING_PUSH_INDEX_SYNC_STATE_DOC = 'pendingPushIndexSyncs';

export interface PushSectionIndexMaintainerOptions {
  db: PushDbAdapter;
  hasAdminDb: () => boolean;
  now?: () => number;
  maxAttempts?: number;
  retryBaseDelayMs?: number;
  syncFn?: (params: { db: PushDbAdapter; uid: string; idToken: string; nowMs: number }) => Promise<boolean>;
  onLog?: (entry: Record<string, any>) => void;
}

export interface PushSectionIndexMaintainer {
  enqueue: (uid: string, idToken?: string) => void;
  flush: (timeoutMs?: number) => Promise<{ processed: number; remaining: number; checkpointed: number }>;
  drainDurablePending: (idToken?: string, maxBatch?: number) => Promise<{ processed: number; remaining: number }>;
  getPendingCount: () => number;
  getStats: () => {
    enqueuedCount: number;
    coalescedCount: number;
    completedCount: number;
    failedCount: number;
    checkpointedCount: number;
    pendingCount: number;
    inFlightCount: number;
  };
}

/**
 * Non-blocking, deduplicated, resumable section-index maintainer for push subscription updates.
 * - `enqueue()` coalesces per-UID requests and returns immediately so POST /api/push/subscribe
 *   responds as soon as `pushSubscriptions` persistence completes.
 * - Retries transient failures with bounded exponential backoff.
 * - Checkpoints unresolved UIDs (strictly opaque UIDs + timestamps, zero endpoints/keys/PII)
 *   to `notificationSchedulerState/pendingPushIndexSyncs` on failure or graceful shutdown (`flush`)
 *   so subsequent instances or scheduler ticks resume and converge cleanly.
 */
export function createPushSectionIndexMaintainer(
  options: PushSectionIndexMaintainerOptions
): PushSectionIndexMaintainer {
  const getNow = options.now || (() => Date.now());
  const maxAttempts = Math.max(1, Math.min(5, options.maxAttempts ?? 3));
  const retryBaseDelayMs = Math.max(20, Math.min(10_000, options.retryBaseDelayMs ?? 500));
  const syncImpl = options.syncFn || syncUserPushSubscriptionInSectionIndex;

  interface QueueEntry {
    uid: string;
    idToken: string;
    attempts: number;
    nextRunAtMs: number;
    rerunRequested: boolean;
  }

  const pendingQueue = new Map<string, QueueEntry>();
  const inFlightUids = new Set<string>();
  const retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const durableCheckpointedUids = new Set<string>();
  let scheduledImmediate = false;
  let flushWaiters: Array<() => void> = [];
  let durableWriteChain: Promise<void> = Promise.resolve();

  let enqueuedCount = 0;
  let coalescedCount = 0;
  let completedCount = 0;
  let failedCount = 0;
  let checkpointedCount = 0;

  const emitLog = (event: string, fields: Record<string, any>, level: 'info' | 'warn' = 'info') => {
    const entry = {
      component: 'push_index_maintainer',
      event,
      ...fields,
      timestamp: new Date(getNow()).toISOString(),
    };
    options.onLog?.(entry);
    if (process.env.NODE_ENV !== 'test') {
      if (level === 'warn') console.warn(JSON.stringify(entry));
      else console.info(JSON.stringify(entry));
    }
  };

  const notifyIdleIfDone = () => {
    if (pendingQueue.size === 0 && inFlightUids.size === 0 && retryTimers.size === 0) {
      const waiters = flushWaiters;
      flushWaiters = [];
      for (const resolve of waiters) resolve();
    }
  };

  const persistDurableCheckpoints = (
    addUids: string[],
    removeUids: string[],
    idToken = ''
  ): Promise<void> => {
    if (!options.hasAdminDb()) return Promise.resolve();
    const cleanAdds = addUids.map((u) => cleanStr(u)).filter(Boolean);
    const cleanRemoves = removeUids.map((u) => cleanStr(u)).filter(Boolean);
    if (cleanAdds.length === 0 && cleanRemoves.length === 0) return Promise.resolve();

    const op = durableWriteChain.then(async () => {
      try {
        const existingDoc = await options.db
          .getDoc('notificationSchedulerState', PENDING_PUSH_INDEX_SYNC_STATE_DOC, idToken)
          .catch(() => null);
        const existingSet = new Set<string>(
          Array.isArray(existingDoc?.pendingUids)
            ? existingDoc.pendingUids.map((u: unknown) => cleanStr(u)).filter(Boolean)
            : []
        );
        let changed = false;
        for (const u of cleanAdds) {
          if (!existingSet.has(u)) {
            existingSet.add(u);
            changed = true;
          }
          durableCheckpointedUids.add(u);
        }
        for (const u of cleanRemoves) {
          if (existingSet.delete(u)) {
            changed = true;
          }
          durableCheckpointedUids.delete(u);
        }
        if (!changed) return;
        const nextList = Array.from(existingSet).slice(0, 500);
        await options.db.setDoc(
          'notificationSchedulerState',
          PENDING_PUSH_INDEX_SYNC_STATE_DOC,
          {
            id: PENDING_PUSH_INDEX_SYNC_STATE_DOC,
            pendingUids: nextList,
            pendingCount: nextList.length,
            updatedAt: new Date(getNow()).toISOString(),
          },
          idToken
        );
        if (cleanAdds.length > 0) checkpointedCount += cleanAdds.length;
      } catch {
        // Non-fatal: durable checkpointing best-effort during outage
      }
    });
    durableWriteChain = op.catch(() => {});
    return op;
  };

  const scheduleDrain = () => {
    if (scheduledImmediate) return;
    scheduledImmediate = true;
    const trigger = typeof setImmediate === 'function' ? setImmediate : (fn: () => void) => setTimeout(fn, 0);
    trigger(() => {
      scheduledImmediate = false;
      void processReadyEntries();
    });
  };

  const processEntry = async (entry: QueueEntry) => {
    const uid = entry.uid;
    inFlightUids.add(uid);
    const startedMs = Date.now();
    try {
      await syncImpl({
        db: options.db,
        uid,
        idToken: options.hasAdminDb() ? '' : entry.idToken,
        nowMs: getNow(),
      });
      completedCount += 1;
      if (durableCheckpointedUids.has(uid)) {
        await persistDurableCheckpoints([], [uid], options.hasAdminDb() ? '' : entry.idToken);
      }
      if (entry.rerunRequested) {
        pendingQueue.set(uid, {
          uid,
          idToken: entry.idToken,
          attempts: 0,
          nextRunAtMs: getNow(),
          rerunRequested: false,
        });
        scheduleDrain();
      }
    } catch (err: any) {
      const nextAttempt = entry.attempts + 1;
      if (nextAttempt < maxAttempts) {
        const delayMs = retryBaseDelayMs * Math.pow(2, nextAttempt - 1);
        const retryEntry: QueueEntry = {
          uid,
          idToken: entry.idToken,
          attempts: nextAttempt,
          nextRunAtMs: getNow() + delayMs,
          rerunRequested: entry.rerunRequested,
        };
        pendingQueue.set(uid, retryEntry);
        const timer = setTimeout(() => {
          retryTimers.delete(uid);
          scheduleDrain();
        }, delayMs);
        if (typeof (timer as any).unref === 'function') (timer as any).unref();
        retryTimers.set(uid, timer);
      } else {
        failedCount += 1;
        await persistDurableCheckpoints([uid], [], options.hasAdminDb() ? '' : entry.idToken);
        emitLog(
          'push_index_sync_checkpointed',
          {
            attempts: nextAttempt,
            durationMs: Math.max(0, Date.now() - startedMs),
            reason: cleanStr(err?.code || err?.name || 'SYNC_FAILED').slice(0, 48),
          },
          'warn'
        );
      }
    } finally {
      inFlightUids.delete(uid);
      if (pendingQueue.has(uid) && !retryTimers.has(uid)) {
        scheduleDrain();
      }
      notifyIdleIfDone();
    }
  };

  const processReadyEntries = async () => {
    const nowMs = getNow();
    const ready: QueueEntry[] = [];
    for (const [uid, entry] of pendingQueue.entries()) {
      if (inFlightUids.has(uid)) continue;
      if (entry.nextRunAtMs <= nowMs) {
        pendingQueue.delete(uid);
        ready.push(entry);
      }
    }
    if (ready.length === 0) {
      notifyIdleIfDone();
      return;
    }
    await Promise.all(ready.map((entry) => processEntry(entry)));
  };

  function enqueue(uid: string, idToken = ''): void {
    const cleanUid = cleanStr(uid);
    if (!cleanUid) return;

    if (inFlightUids.has(cleanUid)) {
      coalescedCount += 1;
      const existing = pendingQueue.get(cleanUid);
      if (existing) {
        existing.rerunRequested = true;
        if (idToken) existing.idToken = idToken;
      } else {
        pendingQueue.set(cleanUid, {
          uid: cleanUid,
          idToken,
          attempts: 0,
          nextRunAtMs: getNow(),
          rerunRequested: true,
        });
      }
      return;
    }

    const existingPending = pendingQueue.get(cleanUid);
    if (existingPending) {
      coalescedCount += 1;
      if (idToken) existingPending.idToken = idToken;
      existingPending.nextRunAtMs = getNow();
      const t = retryTimers.get(cleanUid);
      if (t) {
        clearTimeout(t);
        retryTimers.delete(cleanUid);
      }
      scheduleDrain();
      return;
    }

    enqueuedCount += 1;
    pendingQueue.set(cleanUid, {
      uid: cleanUid,
      idToken,
      attempts: 0,
      nextRunAtMs: getNow(),
      rerunRequested: false,
    });
    scheduleDrain();
  }

  async function flush(
    timeoutMs = 1500
  ): Promise<{ processed: number; remaining: number; checkpointed: number }> {
    const beforeCompleted = completedCount;
    for (const [uid, timer] of retryTimers.entries()) {
      clearTimeout(timer);
      retryTimers.delete(uid);
      const entry = pendingQueue.get(uid);
      if (entry) entry.nextRunAtMs = getNow();
    }
    void processReadyEntries();

    if (pendingQueue.size > 0 || inFlightUids.size > 0) {
      await Promise.race([
        new Promise<void>((resolve) => {
          flushWaiters.push(resolve);
          notifyIdleIfDone();
        }),
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, Math.max(50, timeoutMs));
          if (typeof (timer as any).unref === 'function') (timer as any).unref();
        }),
      ]);
    }

    const unresolvedUids = Array.from(new Set([...pendingQueue.keys(), ...inFlightUids]));
    if (unresolvedUids.length > 0 && options.hasAdminDb()) {
      await persistDurableCheckpoints(unresolvedUids, []);
    }
    await durableWriteChain.catch(() => {});

    return {
      processed: Math.max(0, completedCount - beforeCompleted),
      remaining: pendingQueue.size + inFlightUids.size,
      checkpointed: unresolvedUids.length,
    };
  }

  async function drainDurablePending(
    idToken = '',
    maxBatch = 10
  ): Promise<{ processed: number; remaining: number }> {
    if (!options.hasAdminDb()) return { processed: 0, remaining: 0 };
    try {
      const doc = await options.db
        .getDoc('notificationSchedulerState', PENDING_PUSH_INDEX_SYNC_STATE_DOC, idToken)
        .catch(() => null);
      const list: string[] = Array.isArray(doc?.pendingUids)
        ? Array.from(new Set(doc.pendingUids.map((u: unknown) => cleanStr(u)).filter(Boolean)))
        : [];
      if (list.length === 0) return { processed: 0, remaining: 0 };

      const batch = list.slice(0, Math.max(1, maxBatch));
      const completed: string[] = [];
      for (const uid of batch) {
        try {
          await syncImpl({
            db: options.db,
            uid,
            idToken: options.hasAdminDb() ? '' : idToken,
            nowMs: getNow(),
          });
          completed.push(uid);
        } catch {
          // Leave failed UID in durable list for next retry/tick
        }
      }
      if (completed.length > 0) {
        await persistDurableCheckpoints([], completed, idToken);
      }
      const remainingList = list.filter((u) => !completed.includes(u));
      return { processed: completed.length, remaining: remainingList.length };
    } catch {
      return { processed: 0, remaining: 0 };
    }
  }

  return {
    enqueue,
    flush,
    drainDurablePending,
    getPendingCount: () => pendingQueue.size + inFlightUids.size,
    getStats: () => ({
      enqueuedCount,
      coalescedCount,
      completedCount,
      failedCount,
      checkpointedCount,
      pendingCount: pendingQueue.size,
      inFlightCount: inFlightUids.size,
    }),
  };
}

/**
 * Filters a list of dates in the planning horizon to those affected by a calendar mutation.
 */
export function filterHorizonDatesAffectedByCalendarChange(params: {
  todayDateString: string;
  horizonDays: number;
  startDate?: string | null;
  endDate?: string | null;
}): string[] {
  const allDates = enumerateHorizonDates(params.todayDateString, params.horizonDays);
  const start = cleanStr(params.startDate);
  const end = cleanStr(params.endDate) || start;
  if (!start) return allDates;
  return allDates.filter((d) => d >= start && d <= end);
}

/**
 * Resolves the active `Asia/Karachi` date string for `nowMs`.
 */
export function getKarachiTodayDateString(nowMs: number): string {
  return getKarachiDateTime(new Date(nowMs)).dateString;
}
