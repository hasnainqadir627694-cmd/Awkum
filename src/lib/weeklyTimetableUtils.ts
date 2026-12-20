import { ScheduleItem } from '../data/portalData';
import {
  RecurringSchedule,
  ScheduleOverrideItem,
  WeekdayCode,
  WEEKDAYS_ORDER,
  WEEKDAY_FULL_NAMES,
  formatMinutesTo12Hour,
  getKarachiDateTime,
  normalizeWeekday,
  timeStringToMinutes,
} from './scheduleEngine';

export interface WeeklyTimetableEntry {
  id: string;
  day: WeekdayCode;
  dateString: string;
  subjectId: string;
  subjectCode?: string;
  subjectName: string;
  startTime: string;
  endTime: string;
  startMinutes: number;
  endMinutes: number;
  durationMinutes: number;
  displayTimeRange: string;
  displayStartTime: string;
  displayEndTime: string;
  room: string;
  teacher: string;
  teacherUid?: string;
  teacherEmail?: string;
  isCancelled: boolean;
  cancelReason?: string;
  cancelNote?: string;
  isRescheduled: boolean;
  rescheduleReason?: string;
  /** Gap in minutes from the previous non-cancelled class ending before this class starts. */
  gapBeforeMinutes: number;
}

export interface WeeklyDayBucket {
  day: WeekdayCode;
  shortLabel: string;
  fullName: string;
  dateNum: number;
  monthShort: string;
  dateString: string;
  isToday: boolean;
  isWeekend: boolean;
  entries: WeeklyTimetableEntry[];
  activeClassCount: number;
  cancelledClassCount: number;
  totalMinutes: number;
  isFreeDay: boolean;
  firstStartTime?: string;
  lastEndTime?: string;
}

export interface WeeklyTimetableSummary {
  totalActiveClasses: number;
  totalCancelledClasses: number;
  totalRescheduledClasses: number;
  totalWeeklyMinutes: number;
  activeDaysCount: number;
  freeDays: WeeklyDayBucket[];
  hasAnyEntries: boolean;
  /** Distinct days carrying at least one scheduled or overridden entry. */
  busiestDay: WeeklyDayBucket | null;
}

export interface WeeklyTimetableData {
  days: WeeklyDayBucket[];
  summary: WeeklyTimetableSummary;
  todayWeekday: WeekdayCode;
}

const SHORT_DAY_LABELS: Record<string, string> = {
  mon: 'Mon',
  tue: 'Tue',
  wed: 'Wed',
  thu: 'Thu',
  fri: 'Fri',
  sat: 'Sat',
  sun: 'Sun',
};

const MONTH_SHORT_NAMES = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];

/** Formats a 24h ("09:00") or 12h ("9:00 AM") time string consistently as "9:00 AM". */
export function formatDisplayTime(timeStr?: string): string {
  const raw = String(timeStr || '').trim();
  if (!raw) return '—';
  const mins = timeStringToMinutes(raw);
  if (!Number.isFinite(mins) || mins < 0 || mins >= 24 * 60) {
    return raw;
  }
  return formatMinutesTo12Hour(mins);
}

/** Formats a duration in minutes into a concise human-readable label (e.g. "1h 30m", "45m", "2h"). */
export function formatDurationLabel(totalMinutes: number): string {
  const safe = Math.max(0, Math.round(totalMinutes));
  if (safe === 0) return '0m';
  const hours = Math.floor(safe / 60);
  const mins = safe % 60;
  if (hours === 0) return `${mins}m`;
  if (mins === 0) return `${hours}h`;
  return `${hours}h ${mins}m`;
}

/** Returns duration in minutes between two time strings (clamped to >= 0). */
export function computeDurationMinutes(startTime?: string, endTime?: string): number {
  const start = timeStringToMinutes(startTime);
  const end = timeStringToMinutes(endTime);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
    return 0;
  }
  return end - start;
}

/**
 * Builds the complete Monday–Sunday weekly timetable structure in Asia/Karachi time
 * from the already-loaded `publishedSchedule` (authoritative when non-null, even if empty)
 * and `scheduleOverrides`, falling back to legacy `scheduleItems` strictly when
 * `publishedSchedule` is null/undefined.
 */
export function buildWeeklyTimetableData(params: {
  publishedSchedule?: RecurringSchedule | null;
  scheduleItems?: ScheduleItem[];
  scheduleOverrides?: ScheduleOverrideItem[];
  referenceDate?: Date;
}): WeeklyTimetableData {
  const {
    publishedSchedule,
    scheduleItems = [],
    scheduleOverrides = [],
    referenceDate,
  } = params;

  const karachiToday = getKarachiDateTime(referenceDate);
  const todayWeekday = normalizeWeekday(karachiToday.weekday);
  const [kYear, kMonth, kDay] = karachiToday.dateString.split('-').map((n) => parseInt(n, 10));
  const anchorUtcNoon = new Date(Date.UTC(kYear, (kMonth || 1) - 1, kDay || 1, 12, 0, 0));
  const currentDayOfWeek = anchorUtcNoon.getUTCDay(); // 0 = Sun, 1 = Mon
  const distanceToMonday = (currentDayOfWeek + 6) % 7;

  const usePublished = publishedSchedule !== null && publishedSchedule !== undefined;

  const days: WeeklyDayBucket[] = WEEKDAYS_ORDER.map((dayCode, index) => {
    const canonicalDay = normalizeWeekday(dayCode);
    const d = new Date(anchorUtcNoon.getTime() + (index - distanceToMonday) * 24 * 60 * 60 * 1000);
    const karachiD = getKarachiDateTime(d);
    const [, mPart] = karachiD.dateString.split('-').map((n) => parseInt(n, 10));
    const monthShort = MONTH_SHORT_NAMES[Math.max(0, Math.min(11, (mPart || 1) - 1))];

    const rawEntries: WeeklyTimetableEntry[] = usePublished
      ? (publishedSchedule.items || [])
          .filter((entry) => normalizeWeekday(entry.day) === canonicalDay)
          .map((entry) => {
            const override = scheduleOverrides.find(
              (o) => o.date === karachiD.dateString && o.entryId === entry.id
            );
            const ovType = String(override?.type || '').toLowerCase();
            const isCancelled = ovType === 'cancelled' || ovType === 'cancel';
            const isRescheduled = ovType === 'rescheduled' || ovType === 'reschedule';

            const hasDifferentOverrideTeacher = Boolean(
              isRescheduled &&
                override?.rescheduledTeacher &&
                entry.teacherName &&
                override.rescheduledTeacher.trim().toLowerCase() !==
                  entry.teacherName.trim().toLowerCase()
            );

            const startTime =
              isRescheduled && override?.rescheduledStartTime
                ? override.rescheduledStartTime
                : entry.startTime;
            const endTime =
              isRescheduled && override?.rescheduledEndTime
                ? override.rescheduledEndTime
                : entry.endTime;
            const startMinutes = timeStringToMinutes(startTime);
            const endMinutes = timeStringToMinutes(endTime);
            const durationMinutes = endMinutes > startMinutes ? endMinutes - startMinutes : 0;

            return {
              id: entry.id,
              day: canonicalDay,
              dateString: karachiD.dateString,
              subjectId: entry.subjectId,
              subjectCode: entry.subjectCode || entry.code,
              subjectName: entry.subjectName,
              startTime,
              endTime,
              startMinutes,
              endMinutes,
              durationMinutes,
              displayStartTime: formatDisplayTime(startTime),
              displayEndTime: formatDisplayTime(endTime),
              displayTimeRange: `${formatDisplayTime(startTime)} – ${formatDisplayTime(endTime)}`,
              room:
                isRescheduled && override?.rescheduledRoom
                  ? override.rescheduledRoom
                  : entry.room || 'Department Lecture Hall',
              teacher:
                isRescheduled && override?.rescheduledTeacher
                  ? override.rescheduledTeacher
                  : entry.teacherName || 'Faculty Instructor',
              teacherUid: hasDifferentOverrideTeacher ? undefined : entry.teacherUid,
              teacherEmail: hasDifferentOverrideTeacher ? undefined : entry.teacherEmail,
              isCancelled,
              cancelReason: isCancelled
                ? override?.cancellationReason || override?.reason || undefined
                : undefined,
              cancelNote: isCancelled ? override?.cancellationNote || undefined : undefined,
              isRescheduled,
              rescheduleReason: isRescheduled ? override?.reason : undefined,
              gapBeforeMinutes: 0,
            };
          })
      : scheduleItems
          .filter((it) => normalizeWeekday(it.day) === canonicalDay)
          .map((it) => {
            const startMinutes = timeStringToMinutes(it.startTime);
            const endMinutes = timeStringToMinutes(it.endTime);
            const durationMinutes = endMinutes > startMinutes ? endMinutes - startMinutes : 0;
            return {
              id: it.id,
              day: canonicalDay,
              dateString: karachiD.dateString,
              subjectId: it.subjectId,
              subjectCode: it.subjectId ? it.subjectId.toUpperCase() : undefined,
              subjectName: it.subjectName,
              startTime: it.startTime,
              endTime: it.endTime,
              startMinutes,
              endMinutes,
              durationMinutes,
              displayStartTime: formatDisplayTime(it.startTime),
              displayEndTime: formatDisplayTime(it.endTime),
              displayTimeRange: `${formatDisplayTime(it.startTime)} – ${formatDisplayTime(it.endTime)}`,
              room: it.room || 'Department Lecture Hall',
              teacher: it.teacher || 'Faculty Instructor',
              teacherUid: it.teacherUid,
              teacherEmail: it.teacherEmail,
              isCancelled: false,
              cancelReason: undefined,
              cancelNote: undefined,
              isRescheduled: false,
              rescheduleReason: undefined,
              gapBeforeMinutes: 0,
            };
          });

    rawEntries.sort((a, b) => a.startMinutes - b.startMinutes || a.endMinutes - b.endMinutes);

    // Annotate free breaks between consecutive active (non-cancelled) sessions
    let lastActiveEnd: number | null = null;
    for (const entry of rawEntries) {
      if (entry.isCancelled) {
        entry.gapBeforeMinutes = 0;
        continue;
      }
      if (lastActiveEnd !== null && entry.startMinutes > lastActiveEnd) {
        entry.gapBeforeMinutes = entry.startMinutes - lastActiveEnd;
      } else {
        entry.gapBeforeMinutes = 0;
      }
      if (entry.endMinutes > (lastActiveEnd ?? -1)) {
        lastActiveEnd = entry.endMinutes;
      }
    }

    const activeEntries = rawEntries.filter((e) => !e.isCancelled);
    const cancelledEntries = rawEntries.filter((e) => e.isCancelled);
    const totalMinutes = activeEntries.reduce((sum, e) => sum + e.durationMinutes, 0);

    return {
      day: canonicalDay,
      shortLabel: SHORT_DAY_LABELS[canonicalDay] || canonicalDay,
      fullName: WEEKDAY_FULL_NAMES[canonicalDay] || canonicalDay,
      dateNum: karachiD.day,
      monthShort,
      dateString: karachiD.dateString,
      isToday: canonicalDay === todayWeekday,
      isWeekend: canonicalDay === 'sat' || canonicalDay === 'sun',
      entries: rawEntries,
      activeClassCount: activeEntries.length,
      cancelledClassCount: cancelledEntries.length,
      totalMinutes,
      isFreeDay: rawEntries.length === 0,
      firstStartTime: activeEntries[0]?.displayStartTime,
      lastEndTime:
        activeEntries.length > 0
          ? activeEntries.reduce((latest, cur) =>
              cur.endMinutes > latest.endMinutes ? cur : latest
            ).displayEndTime
          : undefined,
    };
  });

  const totalActiveClasses = days.reduce((sum, d) => sum + d.activeClassCount, 0);
  const totalCancelledClasses = days.reduce((sum, d) => sum + d.cancelledClassCount, 0);
  const totalRescheduledClasses = days.reduce(
    (sum, d) => sum + d.entries.filter((e) => e.isRescheduled).length,
    0
  );
  const totalWeeklyMinutes = days.reduce((sum, d) => sum + d.totalMinutes, 0);
  const activeDays = days.filter((d) => d.entries.length > 0);
  const freeDays = days.filter((d) => d.isFreeDay);
  const busiestDay =
    activeDays.length > 0
      ? activeDays.reduce((best, cur) =>
          cur.activeClassCount > best.activeClassCount ||
          (cur.activeClassCount === best.activeClassCount && cur.totalMinutes > best.totalMinutes)
            ? cur
            : best
        )
      : null;

  return {
    days,
    todayWeekday,
    summary: {
      totalActiveClasses,
      totalCancelledClasses,
      totalRescheduledClasses,
      totalWeeklyMinutes,
      activeDaysCount: activeDays.length,
      freeDays,
      hasAnyEntries: totalActiveClasses + totalCancelledClasses > 0,
      busiestDay,
    },
  };
}
