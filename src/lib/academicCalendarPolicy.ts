/**
 * Academic Calendar Policy & Class Occurrence Eligibility Engine (Phase 3)
 *
 * Pure, deterministic TypeScript module with ZERO Firebase/network imports.
 * Timezone authority: Asia/Karachi (PKT, UTC+5).
 *
 * Architectural Separation of Ownership:
 * - SOURCE A (CR-Published Class Timetable): Owned by authorized Class Representatives
 *   via the existing CR Panel (`schedules/schedule_{classKey}`). Determines which weekdays
 *   and time slots each section actually holds classes (and therefore each section's own
 *   independent free days — NO universal institution-wide weeklyOffDays override).
 * - SOURCE B (Admin Institutional Academic Calendar): Owned exclusively by Master Admin
 *   (`academicCalendarSettings/default` and `academicCalendar/{entryId}`). Determines
 *   semester boundaries, university/public holidays, semester breaks, institutional/class/
 *   section closures, and special working-day declarations.
 */

import {
  RecurringSchedule,
  ScheduleOverrideItem,
  ScheduledClassOccurrence,
  WeekdayCode,
  getKarachiDateTime,
  normalizeWeekday,
  timeStringToMinutes,
} from './scheduleEngine';
import { doClassSectionLabelsMatch } from './classCancellationPolicy';

export const ACADEMIC_CALENDAR_TIMEZONE = 'Asia/Karachi' as const;

export const ACADEMIC_CALENDAR_ENTRY_TYPES = [
  'holiday',
  'closure',
  'semester_break',
  'working_day',
] as const;

export type AcademicCalendarEntryType = (typeof ACADEMIC_CALENDAR_ENTRY_TYPES)[number];

export const ACADEMIC_CALENDAR_SCOPES = ['institution', 'class', 'section'] as const;

export type AcademicCalendarScope = (typeof ACADEMIC_CALENDAR_SCOPES)[number];

export const ACADEMIC_CALENDAR_STATUSES = ['active', 'inactive'] as const;

export type AcademicCalendarStatus = (typeof ACADEMIC_CALENDAR_STATUSES)[number];

export interface HistoricalSemesterRecord {
  session: string;
  startDate: string;
  endDate: string;
  archivedAt?: string;
  archivedBy?: string;
}

export interface AcademicCalendarSettings {
  id?: string;
  timezone: typeof ACADEMIC_CALENDAR_TIMEZONE;
  activeAcademicSession: string;
  semesterStartDate: string | null;
  semesterEndDate: string | null;
  semesterHistory?: HistoricalSemesterRecord[];
  updatedAt?: string;
  updatedBy?: string;
  updatedByEmail?: string;
}

export interface AcademicCalendarEntry {
  id: string;
  title: string;
  description?: string;
  reason?: string;
  type: AcademicCalendarEntryType;
  startDate: string; // YYYY-MM-DD (Asia/Karachi)
  endDate: string;   // YYYY-MM-DD (Asia/Karachi, inclusive)
  scope: AcademicCalendarScope;
  classId?: string | null;
  className?: string | null;
  sectionId?: string | null;
  sectionName?: string | null;
  assignedClass?: string | null;
  status: AcademicCalendarStatus;
  createdBy?: string;
  createdByEmail?: string;
  createdAt?: string;
  updatedBy?: string;
  updatedByEmail?: string;
  updatedAt?: string;
}

export interface AcademicCalendarTargetScope {
  classId?: string | null;
  className?: string | null;
  sectionId?: string | null;
  sectionName?: string | null;
  assignedClass?: string | null;
}

export interface AcademicCalendarContext extends AcademicCalendarTargetScope {
  settings?: AcademicCalendarSettings | null;
  entries?: AcademicCalendarEntry[];
}

export type AcademicDateReasonCode =
  | 'eligible'
  | 'eligible_special_working_day'
  | 'invalid_date'
  | 'outside_semester_bounds'
  | 'outside_schedule_bounds'
  | 'draft_schedule'
  | 'institution_holiday'
  | 'institution_closure'
  | 'semester_break'
  | 'class_closure'
  | 'section_closure';

export interface AcademicDateDecision {
  validDate: boolean;
  date: string;
  weekday: WeekdayCode | null;
  eligible: boolean;
  reasonCode: AcademicDateReasonCode;
  reasonMessage: string;
  blockingEntries: AcademicCalendarEntry[];
  workingDayEntries: AcademicCalendarEntry[];
  matchingEntries: AcademicCalendarEntry[];
}

export interface CalendarScheduleOccurrenceEvaluation {
  decision: AcademicDateDecision;
  occurrences: ScheduledClassOccurrence[];
  activeOccurrences: ScheduledClassOccurrence[];
  cancelledCount: number;
  hasEligibleClasses: boolean;
  suppressedScheduledCount: number;
}

export interface CalendarScheduleConflictItem {
  entry: AcademicCalendarEntry;
  affectedWeekdays: WeekdayCode[];
  overlappingClassCount: number;
  isBlocking: boolean;
}

export interface CalendarValidationResult<T> {
  valid: boolean;
  errors: string[];
  normalized?: T;
}

const ISO_DATE_REGEX = /^(\d{4})-(\d{2})-(\d{2})$/;
const BLOCKING_ENTRY_TYPES = new Set<AcademicCalendarEntryType>([
  'holiday',
  'closure',
  'semester_break',
]);

function cleanStr(val: unknown): string {
  return String(val ?? '').trim();
}

function normalizeToken(val?: string | null): string {
  return String(val || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

function normalizeCompactToken(val?: string | null): string {
  return String(val || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

/**
 * Strictly validates a calendar date string in YYYY-MM-DD format,
 * rejecting non-existent calendar dates such as 2026-02-30 or 2026-13-01.
 */
export function isValidIsoDateString(dateStr?: string | null): boolean {
  const clean = cleanStr(dateStr);
  const match = clean.match(ISO_DATE_REGEX);
  if (!match) return false;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);

  if (!Number.isInteger(year) || year < 2000 || year > 2100) return false;
  if (!Number.isInteger(month) || month < 1 || month > 12) return false;
  if (!Number.isInteger(day) || day < 1 || day > 31) return false;

  const probe = new Date(Date.UTC(year, month - 1, day, 12, 0, 0));
  return (
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === day
  );
}

/**
 * Lexicographical comparison for validated YYYY-MM-DD dates.
 */
export function compareIsoDates(dateA: string, dateB: string): number {
  if (dateA < dateB) return -1;
  if (dateA > dateB) return 1;
  return 0;
}

/**
 * Returns true if dateStr is within [startDate, endDate] inclusive.
 */
export function isDateInRange(
  dateStr: string,
  startDate?: string | null,
  endDate?: string | null
): boolean {
  if (!isValidIsoDateString(dateStr)) return false;
  if (!isValidIsoDateString(startDate) || !isValidIsoDateString(endDate)) return false;
  const s = cleanStr(startDate);
  const e = cleanStr(endDate);
  if (compareIsoDates(s, e) > 0) return false;
  return compareIsoDates(dateStr, s) >= 0 && compareIsoDates(dateStr, e) <= 0;
}

/**
 * Resolves the canonical Asia/Karachi (UTC+5) YYYY-MM-DD date string for a Date or epoch ms.
 */
export function getKarachiDateString(refDate?: Date | number): string {
  const dateObj =
    typeof refDate === 'number'
      ? new Date(refDate)
      : refDate instanceof Date
        ? refDate
        : new Date();
  return getKarachiDateTime(dateObj).dateString;
}

/**
 * Computes the canonical weekday ('mon'..'sun') for a validated YYYY-MM-DD calendar date
 * in Asia/Karachi timezone (noon UTC+5 anchor prevents DST/midnight drift).
 */
export function getKarachiWeekdayForDate(dateStr: string): WeekdayCode | null {
  if (!isValidIsoDateString(dateStr)) return null;
  const anchored = new Date(`${cleanStr(dateStr)}T12:00:00+05:00`);
  if (Number.isNaN(anchored.getTime())) return null;
  return getKarachiDateTime(anchored).weekday;
}

/**
 * Enumerates distinct weekdays occurring inside a valid [startDate, endDate] date range (max 7).
 */
export function enumerateWeekdaysInDateRange(startDate: string, endDate: string): WeekdayCode[] {
  if (!isValidIsoDateString(startDate) || !isValidIsoDateString(endDate)) return [];
  if (compareIsoDates(startDate, endDate) > 0) return [];

  const found = new Set<WeekdayCode>();
  const [sy, sm, sd] = startDate.split('-').map(Number);
  const [ey, em, ed] = endDate.split('-').map(Number);
  const startUtc = Date.UTC(sy, sm - 1, sd, 12, 0, 0);
  const endUtc = Date.UTC(ey, em - 1, ed, 12, 0, 0);
  const dayMs = 24 * 60 * 60 * 1000;

  // At most 7 consecutive days are needed to cover every possible weekday in any range
  for (let ts = startUtc, steps = 0; ts <= endUtc && steps < 7; ts += dayMs, steps += 1) {
    const d = new Date(ts);
    const iso = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(
      d.getUTCDate()
    ).padStart(2, '0')}`;
    const wd = getKarachiWeekdayForDate(iso);
    if (wd) found.add(wd);
  }
  return Array.from(found);
}

/**
 * Validates Admin Academic Calendar settings (semester boundaries & active session).
 */
export function validateAcademicCalendarSettingsInput(input: {
  activeAcademicSession?: unknown;
  semesterStartDate?: unknown;
  semesterEndDate?: unknown;
  timezone?: unknown;
}): CalendarValidationResult<{
  timezone: typeof ACADEMIC_CALENDAR_TIMEZONE;
  activeAcademicSession: string;
  semesterStartDate: string | null;
  semesterEndDate: string | null;
}> {
  const errors: string[] = [];
  const session = cleanStr(input?.activeAcademicSession).slice(0, 80);
  const rawStart = cleanStr(input?.semesterStartDate);
  const rawEnd = cleanStr(input?.semesterEndDate);
  const rawTz = cleanStr(input?.timezone);

  if (rawTz && rawTz !== ACADEMIC_CALENDAR_TIMEZONE) {
    errors.push(`Timezone must remain ${ACADEMIC_CALENDAR_TIMEZONE}.`);
  }

  if (!session) {
    errors.push('Active academic session / semester name is required.');
  }

  const startDate = rawStart || null;
  const endDate = rawEnd || null;

  if (startDate && !isValidIsoDateString(startDate)) {
    errors.push('Semester start date must be a valid YYYY-MM-DD date.');
  }
  if (endDate && !isValidIsoDateString(endDate)) {
    errors.push('Semester end date must be a valid YYYY-MM-DD date.');
  }
  if ((startDate && !endDate) || (!startDate && endDate)) {
    errors.push('Both semester start date and end date must be set together, or both left empty.');
  }
  if (startDate && endDate && isValidIsoDateString(startDate) && isValidIsoDateString(endDate)) {
    if (compareIsoDates(startDate, endDate) > 0) {
      errors.push('Semester end date must be on or after the semester start date.');
    }
  }

  if (errors.length > 0) {
    return { valid: false, errors };
  }

  return {
    valid: true,
    errors: [],
    normalized: {
      timezone: ACADEMIC_CALENDAR_TIMEZONE,
      activeAcademicSession: session,
      semesterStartDate: startDate,
      semesterEndDate: endDate,
    },
  };
}

/**
 * Validates an Academic Calendar event payload before creation or update.
 */
export function validateAcademicCalendarEntryInput(input: {
  title?: unknown;
  description?: unknown;
  reason?: unknown;
  type?: unknown;
  startDate?: unknown;
  endDate?: unknown;
  scope?: unknown;
  classId?: unknown;
  sectionId?: unknown;
  status?: unknown;
}): CalendarValidationResult<{
  title: string;
  description: string;
  type: AcademicCalendarEntryType;
  startDate: string;
  endDate: string;
  scope: AcademicCalendarScope;
  classId: string | null;
  sectionId: string | null;
  status: AcademicCalendarStatus;
}> {
  const errors: string[] = [];

  const title = cleanStr(input?.title).slice(0, 140);
  const description = cleanStr(input?.description ?? input?.reason).slice(0, 500);
  const type = cleanStr(input?.type).toLowerCase() as AcademicCalendarEntryType;
  const startDate = cleanStr(input?.startDate);
  const endDate = cleanStr(input?.endDate || input?.startDate);
  const scope = cleanStr(input?.scope || 'institution').toLowerCase() as AcademicCalendarScope;
  const rawClassId = cleanStr(input?.classId) || null;
  const rawSectionId = cleanStr(input?.sectionId) || null;
  const status = (cleanStr(input?.status || 'active').toLowerCase() ||
    'active') as AcademicCalendarStatus;

  if (!title) {
    errors.push('Calendar event title is required.');
  }

  if (!ACADEMIC_CALENDAR_ENTRY_TYPES.includes(type)) {
    errors.push(
      `Invalid event type. Expected one of: ${ACADEMIC_CALENDAR_ENTRY_TYPES.join(', ')}.`
    );
  }

  if (!ACADEMIC_CALENDAR_SCOPES.includes(scope)) {
    errors.push(`Invalid scope. Expected one of: ${ACADEMIC_CALENDAR_SCOPES.join(', ')}.`);
  }

  if (!ACADEMIC_CALENDAR_STATUSES.includes(status)) {
    errors.push(`Invalid status. Expected one of: ${ACADEMIC_CALENDAR_STATUSES.join(', ')}.`);
  }

  if (!isValidIsoDateString(startDate)) {
    errors.push('Start date must be a valid YYYY-MM-DD calendar date.');
  }
  if (!isValidIsoDateString(endDate)) {
    errors.push('End date must be a valid YYYY-MM-DD calendar date.');
  }
  if (
    isValidIsoDateString(startDate) &&
    isValidIsoDateString(endDate) &&
    compareIsoDates(startDate, endDate) > 0
  ) {
    errors.push('End date must be on or after the start date.');
  }

  let classId: string | null = null;
  let sectionId: string | null = null;

  if (scope === 'institution') {
    if (rawClassId || rawSectionId) {
      errors.push('Institution-wide calendar events must not specify classId or sectionId.');
    }
  } else if (scope === 'class') {
    if (!rawClassId) {
      errors.push('Class-scoped calendar events require a valid classId.');
    }
    if (rawSectionId) {
      errors.push('Class-scoped calendar events must not specify a sectionId.');
    }
    classId = rawClassId;
  } else if (scope === 'section') {
    if (!rawClassId) {
      errors.push('Section-scoped calendar events require a valid classId.');
    }
    if (!rawSectionId) {
      errors.push('Section-scoped calendar events require a valid sectionId.');
    }
    classId = rawClassId;
    sectionId = rawSectionId;
  }

  if (errors.length > 0) {
    return { valid: false, errors };
  }

  return {
    valid: true,
    errors: [],
    normalized: {
      title,
      description,
      type,
      startDate,
      endDate,
      scope,
      classId,
      sectionId,
      status,
    },
  };
}

/**
 * Checks whether an active Academic Calendar entry applies to a given class/section scope.
 * Strict matching:
 * - institution -> matches all classes & sections
 * - class -> matches only when target.classId === entry.classId (or exact className fallback when IDs unavailable)
 * - section -> matches only when target.sectionId === entry.sectionId (or exact assignedClass match when IDs unavailable)
 */
export function doesCalendarEntryApplyToScope(
  entry: AcademicCalendarEntry,
  target: AcademicCalendarTargetScope
): boolean {
  if (!entry || entry.status !== 'active') return false;

  if (entry.scope === 'institution') {
    return true;
  }

  const targetClassId = cleanStr(target?.classId);
  const targetSectionId = cleanStr(target?.sectionId);
  const targetAssignedClass = cleanStr(target?.assignedClass);
  const targetClassName = cleanStr(target?.className);

  if (entry.scope === 'class') {
    const entryClassId = cleanStr(entry.classId);
    if (entryClassId && targetClassId) {
      return entryClassId === targetClassId;
    }
    // Safe label fallback only when structured classId was not supplied on the target
    if (!targetClassId && entry.className) {
      const entryClassNorm = normalizeToken(entry.className);
      if (targetClassName && normalizeToken(targetClassName) === entryClassNorm) {
        return true;
      }
      if (targetAssignedClass) {
        const assignedBase = normalizeToken(targetAssignedClass.split(/[—–-]/)[0]);
        if (assignedBase && assignedBase === entryClassNorm) {
          return true;
        }
      }
    }
    return false;
  }

  if (entry.scope === 'section') {
    const entrySectionId = cleanStr(entry.sectionId);
    const entryClassId = cleanStr(entry.classId);

    if (entrySectionId && targetSectionId) {
      if (entrySectionId !== targetSectionId) return false;
      if (entryClassId && targetClassId && entryClassId !== targetClassId) return false;
      return true;
    }

    // Safe label fallback only when structured sectionId was not supplied on target
    if (!targetSectionId && targetAssignedClass) {
      if (entry.assignedClass) {
        return doClassSectionLabelsMatch(targetAssignedClass, {
          assignedClass: entry.assignedClass,
          className: entry.className || undefined,
          sectionName: entry.sectionName || undefined,
        });
      }
      if (entry.className && entry.sectionName) {
        return doClassSectionLabelsMatch(targetAssignedClass, {
          className: entry.className,
          sectionName: entry.sectionName,
        });
      }
      if (entrySectionId && normalizeCompactToken(targetAssignedClass) === normalizeCompactToken(entrySectionId)) {
        return true;
      }
    }
    return false;
  }

  return false;
}

/**
 * Evaluates SOURCE B (Admin Institutional Academic Calendar) together with semester boundaries
 * and optional CR schedule validity bounds for a specific Asia/Karachi calendar date.
 *
 * Precedence:
 * 1. Invalid date -> ineligible
 * 2. Outside institutional semester boundaries -> ineligible
 * 3. Draft schedule or outside CR-published schedule startDate/endDate -> ineligible
 * 4. Active institution-wide holiday / semester_break / closure -> ineligible (cannot be bypassed by working_day)
 * 5. Active class-specific holiday / semester_break / closure -> ineligible for that class only
 * 6. Active section-specific holiday / semester_break / closure -> ineligible for that section only
 * 7. Active working_day declaration (with zero blocking entries) -> eligible_special_working_day
 *    (NEVER creates or invents a lecture on its own)
 * 8. Otherwise -> eligible
 */
export function evaluateAcademicCalendarDate(params: {
  date: string;
  classId?: string | null;
  className?: string | null;
  sectionId?: string | null;
  sectionName?: string | null;
  assignedClass?: string | null;
  settings?: AcademicCalendarSettings | null;
  entries?: AcademicCalendarEntry[];
  schedule?: RecurringSchedule | null;
}): AcademicDateDecision {
  const dateStr = cleanStr(params.date);
  const weekday = getKarachiWeekdayForDate(dateStr);

  if (!isValidIsoDateString(dateStr) || !weekday) {
    return {
      validDate: false,
      date: dateStr,
      weekday: null,
      eligible: false,
      reasonCode: 'invalid_date',
      reasonMessage: 'Invalid calendar date. Expected YYYY-MM-DD.',
      blockingEntries: [],
      workingDayEntries: [],
      matchingEntries: [],
    };
  }

  // 2. Enforce institutional semester boundaries when configured
  const settings = params.settings || null;
  if (settings) {
    const semStart = cleanStr(settings.semesterStartDate);
    const semEnd = cleanStr(settings.semesterEndDate);
    if (semStart && isValidIsoDateString(semStart) && compareIsoDates(dateStr, semStart) < 0) {
      return {
        validDate: true,
        date: dateStr,
        weekday,
        eligible: false,
        reasonCode: 'outside_semester_bounds',
        reasonMessage: `${dateStr} is before the active semester start date (${semStart}).`,
        blockingEntries: [],
        workingDayEntries: [],
        matchingEntries: [],
      };
    }
    if (semEnd && isValidIsoDateString(semEnd) && compareIsoDates(dateStr, semEnd) > 0) {
      return {
        validDate: true,
        date: dateStr,
        weekday,
        eligible: false,
        reasonCode: 'outside_semester_bounds',
        reasonMessage: `${dateStr} is after the active semester end date (${semEnd}).`,
        blockingEntries: [],
        workingDayEntries: [],
        matchingEntries: [],
      };
    }
  }

  // 3. Enforce CR schedule publication status & individual schedule startDate/endDate when provided
  const schedule = params.schedule || null;
  if (schedule) {
    if (schedule.status === 'draft') {
      return {
        validDate: true,
        date: dateStr,
        weekday,
        eligible: false,
        reasonCode: 'draft_schedule',
        reasonMessage: 'Draft CR schedules are not eligible for live classes or reminders.',
        blockingEntries: [],
        workingDayEntries: [],
        matchingEntries: [],
      };
    }

    const schedStart = cleanStr(schedule.startDate);
    const schedEnd = cleanStr(schedule.endDate);
    if (schedStart && isValidIsoDateString(schedStart) && compareIsoDates(dateStr, schedStart) < 0) {
      return {
        validDate: true,
        date: dateStr,
        weekday,
        eligible: false,
        reasonCode: 'outside_schedule_bounds',
        reasonMessage: `${dateStr} is before this section timetable's start date (${schedStart}).`,
        blockingEntries: [],
        workingDayEntries: [],
        matchingEntries: [],
      };
    }
    if (schedEnd && isValidIsoDateString(schedEnd) && compareIsoDates(dateStr, schedEnd) > 0) {
      return {
        validDate: true,
        date: dateStr,
        weekday,
        eligible: false,
        reasonCode: 'outside_schedule_bounds',
        reasonMessage: `${dateStr} is after this section timetable's end date (${schedEnd}).`,
        blockingEntries: [],
        workingDayEntries: [],
        matchingEntries: [],
      };
    }
  }

  // 4-6. Evaluate active institutional, class, and section calendar entries overlapping this date
  const targetScope: AcademicCalendarTargetScope = {
    classId: params.classId ?? null,
    className: params.className ?? null,
    sectionId: params.sectionId ?? null,
    sectionName: params.sectionName ?? null,
    assignedClass: params.assignedClass ?? schedule?.classId ?? null,
  };

  const matchingEntries: AcademicCalendarEntry[] = [];
  for (const entry of params.entries || []) {
    if (!entry || entry.status !== 'active') continue;
    if (!isDateInRange(dateStr, entry.startDate, entry.endDate)) continue;
    if (!doesCalendarEntryApplyToScope(entry, targetScope)) continue;
    matchingEntries.push(entry);
  }

  const blockingEntries = matchingEntries.filter((e) => BLOCKING_ENTRY_TYPES.has(e.type));
  const workingDayEntries = matchingEntries.filter((e) => e.type === 'working_day');

  // Strict Precedence: Explicit holiday / closure / semester_break ALWAYS beats working_day,
  // and multiple overlapping closures stay closed.
  const institutionBlocks = blockingEntries.filter((e) => e.scope === 'institution');
  if (institutionBlocks.length > 0) {
    const primary =
      institutionBlocks.find((e) => e.type === 'holiday') ||
      institutionBlocks.find((e) => e.type === 'semester_break') ||
      institutionBlocks[0];
    const reasonCode: AcademicDateReasonCode =
      primary.type === 'holiday'
        ? 'institution_holiday'
        : primary.type === 'semester_break'
          ? 'semester_break'
          : 'institution_closure';
    return {
      validDate: true,
      date: dateStr,
      weekday,
      eligible: false,
      reasonCode,
      reasonMessage: `${primary.title}${primary.description ? ` — ${primary.description}` : ''}`,
      blockingEntries,
      workingDayEntries,
      matchingEntries,
    };
  }

  const classBlocks = blockingEntries.filter((e) => e.scope === 'class');
  if (classBlocks.length > 0) {
    const primary = classBlocks[0];
    return {
      validDate: true,
      date: dateStr,
      weekday,
      eligible: false,
      reasonCode: 'class_closure',
      reasonMessage: `${primary.title}${primary.description ? ` — ${primary.description}` : ''}`,
      blockingEntries,
      workingDayEntries,
      matchingEntries,
    };
  }

  const sectionBlocks = blockingEntries.filter((e) => e.scope === 'section');
  if (sectionBlocks.length > 0) {
    const primary = sectionBlocks[0];
    return {
      validDate: true,
      date: dateStr,
      weekday,
      eligible: false,
      reasonCode: 'section_closure',
      reasonMessage: `${primary.title}${primary.description ? ` — ${primary.description}` : ''}`,
      blockingEntries,
      workingDayEntries,
      matchingEntries,
    };
  }

  if (workingDayEntries.length > 0) {
    const primary = workingDayEntries[0];
    return {
      validDate: true,
      date: dateStr,
      weekday,
      eligible: true,
      reasonCode: 'eligible_special_working_day',
      reasonMessage: `Special working day: ${primary.title}`,
      blockingEntries: [],
      workingDayEntries,
      matchingEntries,
    };
  }

  return {
    validDate: true,
    date: dateStr,
    weekday,
    eligible: true,
    reasonCode: 'eligible',
    reasonMessage: 'Date is eligible for published classes.',
    blockingEntries: [],
    workingDayEntries: [],
    matchingEntries,
  };
}

/**
 * Pure helper that resolves raw CR-published schedule occurrences for a single date
 * applying existing `scheduleOverrides` / `classScheduleExceptions` precedence
 * (cancelled, rescheduled, restored).
 */
export function resolveRawScheduleOccurrencesForDate(params: {
  schedule: RecurringSchedule;
  date: string;
  overrides?: ScheduleOverrideItem[];
}): ScheduledClassOccurrence[] {
  const { schedule, date, overrides } = params;
  const weekday = getKarachiWeekdayForDate(date);
  if (!weekday || !Array.isArray(schedule.items) || schedule.items.length === 0) {
    return [];
  }

  const dayEntries = schedule.items.filter((item) => normalizeWeekday(item.day) === weekday);
  const relevantOverrides = (overrides || []).filter((o) => o.date === date);
  const occurrences: ScheduledClassOccurrence[] = [];

  for (const entry of dayEntries) {
    const override = relevantOverrides.find((o) => o.entryId === entry.id);
    let status: 'scheduled' | 'cancelled' | 'rescheduled' = 'scheduled';
    let startTime = entry.startTime;
    let endTime = entry.endTime;
    let room = entry.room;
    let isCancelled = false;
    let isRescheduled = false;
    let wasRestored = false;
    let cancelReason: string | undefined;
    let cancelNote: string | undefined;
    let cancelledByName: string | undefined;
    let cancelledAt: string | undefined;
    let rescheduleReason: string | undefined;

    if (override) {
      if (override.type === 'cancel' || override.type === 'cancelled') {
        status = 'cancelled';
        isCancelled = true;
        cancelReason = override.cancellationReason || override.reason || undefined;
        cancelNote = override.cancellationNote || undefined;
        cancelledByName =
          override.cancelledByName ||
          (typeof override.createdBy === 'object' ? override.createdBy?.name : undefined);
        cancelledAt = override.cancelledAt || override.createdAt;
      } else if (override.type === 'reschedule' || override.type === 'rescheduled') {
        status = 'rescheduled';
        isRescheduled = true;
        rescheduleReason = override.reason;
        if (override.rescheduledStartTime) startTime = override.rescheduledStartTime;
        if (override.rescheduledEndTime) endTime = override.rescheduledEndTime;
        if (override.rescheduledRoom) room = override.rescheduledRoom;
      } else if (override.type === 'restored') {
        status = 'scheduled';
        wasRestored = true;
      }
    }

    const occurrenceId = `${schedule.classId}_${date}_${entry.id}`;

    occurrences.push({
      id: occurrenceId,
      occurrenceId,
      exceptionId: override?.exceptionId || override?.id,
      entryId: entry.id,
      classId: schedule.classId,
      date,
      day: weekday,
      startTime,
      endTime,
      originalStartTime: entry.startTime,
      originalEndTime: entry.endTime,
      subjectId: entry.subjectId,
      subjectName: entry.subjectName,
      subjectCode: entry.subjectCode || entry.code,
      code: entry.code || entry.subjectCode,
      room,
      teacherUid: entry.teacherUid,
      teacherName: entry.teacherName,
      teacherEmail: entry.teacherEmail,
      status,
      isCancelled,
      isRescheduled,
      wasRestored,
      cancelReason,
      cancelNote,
      cancelledByName,
      cancelledAt,
      rescheduleReason,
      override: override?.type === 'restored' ? undefined : override,
    });
  }

  occurrences.sort((a, b) => timeStringToMinutes(a.startTime) - timeStringToMinutes(b.startTime));
  return occurrences;
}

/**
 * Combines SOURCE A (CR-published weekly timetable + date-specific overrides/exceptions)
 * and SOURCE B (Admin institutional academic calendar + semester boundaries) into a single
 * authoritative class occurrence eligibility evaluation for a class/section on a given date.
 */
export function evaluateClassOccurrencesWithCalendar(params: {
  date: string;
  schedule?: RecurringSchedule | null;
  overrides?: ScheduleOverrideItem[];
  classId?: string | null;
  className?: string | null;
  sectionId?: string | null;
  sectionName?: string | null;
  assignedClass?: string | null;
  settings?: AcademicCalendarSettings | null;
  entries?: AcademicCalendarEntry[];
}): CalendarScheduleOccurrenceEvaluation {
  const decision = evaluateAcademicCalendarDate({
    date: params.date,
    classId: params.classId,
    className: params.className,
    sectionId: params.sectionId,
    sectionName: params.sectionName,
    assignedClass: params.assignedClass ?? params.schedule?.classId ?? null,
    settings: params.settings,
    entries: params.entries,
    schedule: params.schedule,
  });

  if (!params.schedule || !Array.isArray(params.schedule.items) || params.schedule.items.length === 0) {
    return {
      decision,
      occurrences: [],
      activeOccurrences: [],
      cancelledCount: 0,
      hasEligibleClasses: false,
      suppressedScheduledCount: 0,
    };
  }

  const rawOccurrences = decision.validDate
    ? resolveRawScheduleOccurrencesForDate({
        schedule: params.schedule,
        date: decision.date,
        overrides: params.overrides,
      })
    : [];

  if (!decision.eligible) {
    const nonCancelledCount = rawOccurrences.filter(
      (occ) => occ.status !== 'cancelled' && !occ.isCancelled
    ).length;
    return {
      decision,
      occurrences: [],
      activeOccurrences: [],
      cancelledCount: 0,
      hasEligibleClasses: false,
      suppressedScheduledCount: nonCancelledCount,
    };
  }

  const activeOccurrences = rawOccurrences.filter(
    (occ) => occ.status !== 'cancelled' && !occ.isCancelled
  );
  const cancelledCount = rawOccurrences.length - activeOccurrences.length;

  return {
    decision,
    occurrences: rawOccurrences,
    activeOccurrences,
    cancelledCount,
    hasEligibleClasses: activeOccurrences.length > 0,
    suppressedScheduledCount: 0,
  };
}

/**
 * Pure read-only helper for the CR Schedule Planner UI:
 * Identifies upcoming or overlapping institutional holidays, closures, semester breaks,
 * and special working days that affect the CR's assigned class/section timetable.
 */
export function findCalendarConflictsForScheduleWindow(params: {
  schedule?: RecurringSchedule | null;
  classId?: string | null;
  className?: string | null;
  sectionId?: string | null;
  sectionName?: string | null;
  assignedClass?: string | null;
  entries?: AcademicCalendarEntry[];
  fromDate?: string;
  limit?: number;
}): CalendarScheduleConflictItem[] {
  const fromDate =
    params.fromDate && isValidIsoDateString(params.fromDate)
      ? params.fromDate
      : getKarachiDateString();
  const limit = Math.max(1, Math.min(50, params.limit ?? 15));

  const items = Array.isArray(params.schedule?.items) ? params.schedule!.items : [];
  const schedStart = cleanStr(params.schedule?.startDate);
  const schedEnd = cleanStr(params.schedule?.endDate);
  const hasSchedBounds = isValidIsoDateString(schedStart) && isValidIsoDateString(schedEnd);

  const countByWeekday = new Map<WeekdayCode, number>();
  for (const item of items) {
    const wd = normalizeWeekday(item.day);
    countByWeekday.set(wd, (countByWeekday.get(wd) || 0) + 1);
  }

  const target: AcademicCalendarTargetScope = {
    classId: params.classId ?? null,
    className: params.className ?? null,
    sectionId: params.sectionId ?? null,
    sectionName: params.sectionName ?? null,
    assignedClass: params.assignedClass ?? params.schedule?.classId ?? null,
  };

  const results: CalendarScheduleConflictItem[] = [];

  for (const entry of params.entries || []) {
    if (!entry || entry.status !== 'active') continue;
    if (!isValidIsoDateString(entry.startDate) || !isValidIsoDateString(entry.endDate)) continue;
    if (compareIsoDates(entry.endDate, fromDate) < 0) continue;
    if (!doesCalendarEntryApplyToScope(entry, target)) continue;

    // If schedule has valid bounds, only check entries that overlap the schedule window
    if (hasSchedBounds) {
      if (compareIsoDates(entry.endDate, schedStart) < 0 || compareIsoDates(entry.startDate, schedEnd) > 0) {
        continue;
      }
    }

    const weekdaysInRange = enumerateWeekdaysInDateRange(entry.startDate, entry.endDate);
    const affectedWeekdays = weekdaysInRange.filter((wd) => (countByWeekday.get(wd) || 0) > 0);
    const overlappingClassCount = affectedWeekdays.reduce(
      (sum, wd) => sum + (countByWeekday.get(wd) || 0),
      0
    );

    results.push({
      entry,
      affectedWeekdays,
      overlappingClassCount,
      isBlocking: BLOCKING_ENTRY_TYPES.has(entry.type),
    });
  }

  results.sort((a, b) => compareIsoDates(a.entry.startDate, b.entry.startDate));
  return results.slice(0, limit);
}
