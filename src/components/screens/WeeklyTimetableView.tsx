import React, { useMemo, useRef, useState } from 'react';
import {
  Bell,
  BellRing,
  Calendar,
  ChevronRight,
  Clock,
  Coffee,
  Columns3,
  Eye,
  EyeOff,
  LayoutList,
  MapPin,
  Sun,
  X,
} from 'lucide-react';
import { LiveScheduleState, WeekdayCode } from '../../lib/scheduleEngine';
import {
  WeeklyDayBucket,
  WeeklyTimetableData,
  WeeklyTimetableEntry,
  formatDurationLabel,
} from '../../lib/weeklyTimetableUtils';
import { UserAvatar } from '../common/UserAvatar';
import { useOptionalTeacherIdentity } from '../../contexts/TeacherIdentityContext';

interface WeeklyTimetableViewProps {
  weekData: WeeklyTimetableData;
  reminders: Record<string, { enabled: boolean; minutes: number }>;
  liveScheduleState?: LiveScheduleState | null;
  onOpenReminderModal: (entry: {
    id: string;
    subjectName: string;
    startTime: string;
  }) => void;
  onJumpToDayInDailyView: (day: WeekdayCode) => void;
}

type WeeklyLayoutMode = 'agenda' | 'grid';

function getInitialLayoutMode(): WeeklyLayoutMode {
  if (typeof window !== 'undefined' && window.innerWidth >= 1024) {
    return 'grid';
  }
  return 'agenda';
}

export const WeeklyTimetableView: React.FC<WeeklyTimetableViewProps> = ({
  weekData,
  reminders,
  liveScheduleState,
  onOpenReminderModal,
  onJumpToDayInDailyView,
}) => {
  const teacherIdentity = useOptionalTeacherIdentity();
  const [layoutMode, setLayoutMode] = useState<WeeklyLayoutMode>(getInitialLayoutMode);
  const [showFreeDays, setShowFreeDays] = useState(true);
  const [focusedDay, setFocusedDay] = useState<WeekdayCode>(weekData.todayWeekday);
  const [selectedEntry, setSelectedEntry] = useState<{
    entry: WeeklyTimetableEntry;
    day: WeeklyDayBucket;
  } | null>(null);

  const daySectionRefs = useRef<Partial<Record<string, HTMLElement | null>>>({});

  const visibleDays = useMemo(() => {
    if (showFreeDays) return weekData.days;
    return weekData.days.filter((d) => !d.isFreeDay);
  }, [weekData.days, showFreeDays]);

  const { summary } = weekData;

  const freeDaysLabel = useMemo(() => {
    if (summary.freeDays.length === 0) return 'None';
    if (summary.freeDays.length === 7) return 'All week';
    return summary.freeDays.map((d) => d.shortLabel).join(', ');
  }, [summary.freeDays]);

  const getEntryLiveStatus = (entry: WeeklyTimetableEntry, day: WeeklyDayBucket) => {
    if (entry.isCancelled || !day.isToday) {
      return { isLive: false, isNext: false };
    }
    return {
      isLive: liveScheduleState?.currentClass?.entryId === entry.id,
      isNext: liveScheduleState?.nextClass?.entryId === entry.id,
    };
  };

  const resolveTeacher = (entry: WeeklyTimetableEntry) => {
    const teacherInput = {
      teacherUid: entry.teacherUid,
      subjectId: entry.subjectId,
      teacherEmail: entry.teacherEmail,
      teacherName: entry.teacher,
    };
    return {
      name: teacherIdentity ? teacherIdentity.resolveTeacherName(teacherInput) : entry.teacher,
      target: teacherIdentity ? teacherIdentity.resolveTeacherTarget(teacherInput) : null,
    };
  };

  const handleJumpChipClick = (day: WeeklyDayBucket) => {
    setFocusedDay(day.day);
    if (day.isFreeDay && !showFreeDays) {
      setShowFreeDays(true);
      window.setTimeout(() => {
        daySectionRefs.current[day.day]?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }, 60);
      return;
    }
    const target = daySectionRefs.current[day.day];
    if (target) {
      target.scrollIntoView({
        behavior: 'smooth',
        block: layoutMode === 'agenda' ? 'start' : 'nearest',
        inline: layoutMode === 'grid' ? 'center' : 'nearest',
      });
    }
  };

  if (!summary.hasAnyEntries) {
    return (
      <div className="student-card bg-white border border-[#E9E2D9] rounded-2xl p-8 text-center">
        <Calendar className="w-8 h-8 text-[#806A56] mx-auto mb-2.5" />
        <h4 className="text-sm font-bold text-[#38271C]">No Weekly Timetable Published Yet</h4>
        <p className="text-xs text-[#806A56] mt-1 max-w-sm mx-auto leading-relaxed">
          Once your Class Representative publishes the recurring schedule, your full Monday–Sunday timetable and free days will appear here.
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {/* Week-at-a-Glance Summary Strip (Hairline-divided, zero nested cards) */}
      <div className="student-card bg-white border border-[#E9E2D9] rounded-2xl overflow-hidden shadow-xs">
        <div className="grid grid-cols-2 sm:grid-cols-4 divide-y sm:divide-y-0 sm:divide-x divide-[#E6D8C7]">
          <div className="px-3.5 py-3 border-r sm:border-r-0 border-[#E6D8C7]">
            <p className="text-[11px] font-medium text-[#806A56]">Weekly Classes</p>
            <p className="text-lg font-extrabold text-[#38271C] tabular-nums leading-tight mt-0.5">
              {summary.totalActiveClasses}
              {summary.totalCancelledClasses > 0 && (
                <span className="ml-1.5 text-[11px] font-semibold text-[#A73B24]">
                  {summary.totalCancelledClasses} cancelled
                </span>
              )}
            </p>
          </div>

          <div className="px-3.5 py-3">
            <p className="text-[11px] font-medium text-[#806A56]">Teaching Time</p>
            <p className="text-lg font-extrabold text-[#38271C] tabular-nums leading-tight mt-0.5">
              {formatDurationLabel(summary.totalWeeklyMinutes)}
            </p>
          </div>

          <div className="px-3.5 py-3 border-r sm:border-r-0 border-[#E6D8C7]">
            <p className="text-[11px] font-medium text-[#806A56]">Active Days</p>
            <p className="text-lg font-extrabold text-[#38271C] tabular-nums leading-tight mt-0.5">
              {summary.activeDaysCount}
              <span className="text-xs font-medium text-[#806A56] ml-1">of 7</span>
            </p>
          </div>

          <div className="px-3.5 py-3">
            <p className="text-[11px] font-medium text-[#806A56]">Free Days</p>
            <p
              className={`text-sm sm:text-[15px] font-bold leading-snug mt-0.5 truncate ${
                summary.freeDays.length > 0 ? 'text-[#4E684C]' : 'text-[#38271C]'
              }`}
              title={summary.freeDays.map((d) => d.fullName).join(', ') || 'No free days'}
            >
              {freeDaysLabel}
            </p>
          </div>
        </div>
      </div>

      {/* Mon–Sun Quick Overview Jump Strip */}
      <div
        className="grid grid-cols-7 gap-1 sm:gap-1.5"
        role="navigation"
        aria-label="Jump to day in weekly timetable"
      >
        {weekData.days.map((day) => {
          const isFocused = focusedDay === day.day;
          return (
            <button
              key={day.day}
              type="button"
              onClick={() => handleJumpChipClick(day)}
              aria-current={day.isToday ? 'date' : undefined}
              className={`min-h-[60px] flex flex-col items-center justify-center rounded-xl border px-0.5 py-1.5 transition-colors cursor-pointer touch-manipulation focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#493222] ${
                day.isToday
                  ? 'bg-[#493222] border-[#493222] text-[#FFF9F1] shadow-xs'
                  : isFocused
                  ? 'bg-[#EFE3D3] border-[#806A56] text-[#38271C]'
                  : day.isFreeDay
                  ? 'bg-[#F4ECE1]/70 border-dashed border-[#D6C4AE] text-[#806A56] hover:border-[#806A56]'
                  : 'bg-[#FFF9F1] border-[#E6D8C7] text-[#38271C] hover:border-[#806A56]'
              }`}
            >
              <span
                className={`text-[10px] font-semibold tracking-wide ${
                  day.isToday ? 'text-[#E6D8C7]' : 'text-[#806A56]'
                }`}
              >
                {day.shortLabel}
              </span>
              <span
                className={`text-sm font-extrabold tabular-nums leading-tight mt-0.5 ${
                  day.isToday
                    ? 'text-[#FFF9F1]'
                    : day.isFreeDay
                    ? 'text-[#806A56]'
                    : 'text-[#38271C]'
                }`}
              >
                {day.dateNum}
              </span>
              <span
                className={`text-[10px] font-semibold tabular-nums leading-none mt-1 ${
                  day.isToday
                    ? day.isFreeDay
                      ? 'text-[#E6D8C7]'
                      : 'text-[#C8DFC5]'
                    : day.isFreeDay
                    ? 'text-[#668064]'
                    : 'text-[#806A56]'
                }`}
              >
                {day.isFreeDay
                  ? 'Free'
                  : day.activeClassCount === 0 && day.cancelledClassCount > 0
                  ? 'Off'
                  : day.activeClassCount === 1
                  ? '1 cls'
                  : `${day.activeClassCount} cls`}
              </span>
            </button>
          );
        })}
      </div>

      {/* Weekly Controls Bar: Free-Days Toggle & List/Grid Switch */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <button
          type="button"
          onClick={() => setShowFreeDays((prev) => !prev)}
          disabled={summary.freeDays.length === 0}
          className="min-h-[40px] px-3 rounded-xl border border-[#E6D8C7] bg-[#FFF9F1] hover:bg-[#F8F0E5] disabled:opacity-50 text-xs font-semibold text-[#38271C] inline-flex items-center gap-1.5 transition-colors cursor-pointer touch-manipulation focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#493222]"
        >
          {showFreeDays ? (
            <EyeOff className="w-3.5 h-3.5 text-[#806A56]" />
          ) : (
            <Eye className="w-3.5 h-3.5 text-[#493222]" />
          )}
          <span className="whitespace-nowrap">
            {summary.freeDays.length === 0
              ? 'No free days'
              : showFreeDays
              ? `Hide free days (${summary.freeDays.length})`
              : `Show free days (${summary.freeDays.length})`}
          </span>
        </button>

        <div
          className="inline-flex items-center p-1 bg-[#EFE3D3] rounded-xl border border-[#E6D8C7]"
          role="group"
          aria-label="Weekly timetable layout"
        >
          <button
            type="button"
            onClick={() => setLayoutMode('agenda')}
            aria-pressed={layoutMode === 'agenda'}
            className={`min-h-[36px] px-3 rounded-lg text-xs font-bold inline-flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap touch-manipulation ${
              layoutMode === 'agenda'
                ? 'bg-[#493222] text-[#FFF9F1] shadow-2xs'
                : 'text-[#806A56] hover:text-[#38271C]'
            }`}
          >
            <LayoutList className="w-3.5 h-3.5" />
            <span>List</span>
          </button>
          <button
            type="button"
            onClick={() => setLayoutMode('grid')}
            aria-pressed={layoutMode === 'grid'}
            className={`min-h-[36px] px-3 rounded-lg text-xs font-bold inline-flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap touch-manipulation ${
              layoutMode === 'grid'
                ? 'bg-[#493222] text-[#FFF9F1] shadow-2xs'
                : 'text-[#806A56] hover:text-[#38271C]'
            }`}
          >
            <Columns3 className="w-3.5 h-3.5" />
            <span>Grid</span>
          </button>
        </div>
      </div>

      {/* Mode 1: Vertical Full-Week Agenda (Mobile-First, Ultra Scannable) */}
      {layoutMode === 'agenda' ? (
        <div className="space-y-3">
          {visibleDays.map((day) => {
            if (day.isFreeDay) {
              return (
                <section
                  key={day.day}
                  ref={(el) => {
                    daySectionRefs.current[day.day] = el;
                  }}
                  aria-label={`${day.fullName}, Free day`}
                  className={`flex items-center justify-between gap-3 px-4 py-3 rounded-2xl border border-dashed scroll-mt-20 ${
                    day.isToday
                      ? 'bg-[#EAF2E9]/70 border-[#668064]/60'
                      : 'bg-[#F4ECE1]/65 border-[#D6C4AE]'
                  }`}
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="text-sm font-bold text-[#38271C] truncate">
                      {day.fullName}
                    </span>
                    <span className="text-xs text-[#806A56] tabular-nums whitespace-nowrap">
                      {day.monthShort} {day.dateNum}
                    </span>
                    {day.isToday && (
                      <span className="text-[11px] font-bold text-[#4E684C] whitespace-nowrap">
                        · Today
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-[#4E684C] shrink-0 whitespace-nowrap">
                    <Sun className="w-3.5 h-3.5" />
                    <span>Free day</span>
                  </div>
                </section>
              );
            }

            return (
              <section
                key={day.day}
                ref={(el) => {
                  daySectionRefs.current[day.day] = el;
                }}
                className={`rounded-2xl border overflow-hidden scroll-mt-20 shadow-xs ${
                  day.isToday
                    ? 'bg-[#FFFDF9] border-[#493222]/55'
                    : 'bg-[#FFF9F1] border-[#E6D8C7]'
                }`}
              >
                {/* Day Header */}
                <div
                  className={`flex items-center justify-between gap-2 px-4 py-2.5 border-b ${
                    day.isToday
                      ? 'bg-[#493222] border-[#493222] text-[#FFF9F1]'
                      : 'bg-[#F8F0E5]/70 border-[#E6D8C7] text-[#38271C]'
                  }`}
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <h3 className="text-sm font-extrabold tracking-tight">{day.fullName}</h3>
                      <span
                        className={`text-xs font-medium tabular-nums ${
                          day.isToday ? 'text-[#E6D8C7]' : 'text-[#806A56]'
                        }`}
                      >
                        {day.monthShort} {day.dateNum}
                      </span>
                      {day.isToday && (
                        <span className="text-[11px] font-bold text-[#C8DFC5]">· Today</span>
                      )}
                    </div>
                    <p
                      className={`text-[11px] tabular-nums mt-0.5 ${
                        day.isToday ? 'text-[#E6D8C7]' : 'text-[#806A56]'
                      }`}
                    >
                      {day.activeClassCount === 0 && day.cancelledClassCount > 0
                        ? `All ${day.cancelledClassCount} cancelled`
                        : [
                            `${day.activeClassCount} ${
                              day.activeClassCount === 1 ? 'class' : 'classes'
                            }`,
                            day.firstStartTime && day.lastEndTime
                              ? `${day.firstStartTime} – ${day.lastEndTime}`
                              : null,
                            day.totalMinutes > 0 ? formatDurationLabel(day.totalMinutes) : null,
                          ]
                            .filter(Boolean)
                            .join(' · ')}
                    </p>
                  </div>

                  <button
                    type="button"
                    onClick={() => onJumpToDayInDailyView(day.day)}
                    aria-label={`Open ${day.fullName} in daily view`}
                    className={`min-h-[38px] px-2.5 rounded-lg text-[11px] font-bold inline-flex items-center gap-1 shrink-0 transition-colors cursor-pointer touch-manipulation ${
                      day.isToday
                        ? 'text-[#FFF9F1] hover:bg-white/10'
                        : 'text-[#493222] hover:bg-[#EFE3D3]'
                    }`}
                  >
                    <span>Day view</span>
                    <ChevronRight className="w-3.5 h-3.5" />
                  </button>
                </div>

                {/* Hairline-Separated Class Rows */}
                <div className="divide-y divide-[#E6D8C7]/75">
                  {day.entries.map((entry) => {
                    const { isLive, isNext } = getEntryLiveStatus(entry, day);
                    const isReminderActive = reminders[entry.id]?.enabled;
                    const teacher = resolveTeacher(entry);

                    return (
                      <React.Fragment key={entry.id}>
                        {entry.gapBeforeMinutes >= 30 && (
                          <div className="flex items-center gap-2 px-4 py-1.5 bg-[#F8F0E5]/55 text-[11px] font-medium text-[#806A56]">
                            <Coffee className="w-3 h-3 shrink-0" />
                            <span className="tabular-nums">
                              {formatDurationLabel(entry.gapBeforeMinutes)} free break
                            </span>
                          </div>
                        )}

                        <div
                          className={`flex items-start gap-3 px-4 py-3 ${
                            entry.isCancelled
                              ? 'bg-[#FFF5F3]'
                              : isLive
                              ? 'bg-[#EAF2E9]/45'
                              : ''
                          }`}
                        >
                          {/* Aligned Time Column */}
                          <div className="w-[74px] sm:w-[82px] shrink-0 pt-0.5 tabular-nums">
                            <div
                              className={`text-xs font-extrabold leading-tight ${
                                entry.isCancelled ? 'text-[#A73B24] line-through' : 'text-[#38271C]'
                              }`}
                            >
                              {entry.displayStartTime}
                            </div>
                            <div className="text-[11px] font-medium text-[#806A56] leading-tight mt-0.5">
                              {entry.displayEndTime}
                            </div>
                          </div>

                          {/* Subject & Unboxed Metadata */}
                          <div className="min-w-0 flex-1">
                            <div className="flex items-baseline gap-1.5 flex-wrap">
                              <h4
                                className={`text-[13px] sm:text-sm font-extrabold leading-snug ${
                                  entry.isCancelled
                                    ? 'line-through text-[#8F2F1B]'
                                    : 'text-[#38271C]'
                                }`}
                              >
                                {entry.subjectName}
                              </h4>
                              {entry.subjectCode && (
                                <span className="text-[11px] font-medium text-[#806A56]">
                                  {entry.subjectCode}
                                </span>
                              )}
                            </div>

                            {/* Unboxed Status Line (text always present, never color alone) */}
                            {(isLive || isNext || entry.isCancelled || entry.isRescheduled) && (
                              <p
                                className={`text-[11px] font-bold mt-0.5 ${
                                  entry.isCancelled
                                    ? 'text-[#A73B24]'
                                    : isLive
                                    ? 'text-[#4E684C]'
                                    : isNext
                                    ? 'text-[#493222]'
                                    : 'text-[#856404]'
                                }`}
                              >
                                {entry.isCancelled
                                  ? 'Cancelled'
                                  : isLive
                                  ? 'Live Now'
                                  : isNext
                                  ? 'Next Class'
                                  : 'Rescheduled'}
                                {entry.isCancelled && entry.cancelReason
                                  ? ` · ${entry.cancelReason}`
                                  : ''}
                                {entry.isRescheduled && entry.rescheduleReason
                                  ? ` · ${entry.rescheduleReason}`
                                  : ''}
                              </p>
                            )}

                            {/* Teacher & Room */}
                            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 mt-1.5 text-[11px] text-[#806A56]">
                              <div className="inline-flex items-center gap-1.5 min-w-0">
                                <UserAvatar
                                  name={teacher.name}
                                  target={teacher.target}
                                  viewer={teacherIdentity?.viewer}
                                  portalContext="student_portal"
                                  studentScopedSubjects={teacherIdentity?.studentScopedSubjects}
                                  size="xs"
                                  tone="warm"
                                  className="w-5 h-5 text-[9px] shrink-0"
                                />
                                <span className="truncate font-medium text-[#543E2E]">
                                  {teacher.name}
                                </span>
                              </div>
                              <span aria-hidden="true" className="hidden sm:inline text-[#C9B7A2]">
                                ·
                              </span>
                              <span className="inline-flex items-center gap-1 min-w-0 font-medium text-[#543E2E]">
                                <MapPin className="w-3 h-3 text-[#806A56] shrink-0" />
                                <span className="truncate">{entry.room}</span>
                              </span>
                            </div>
                          </div>

                          {/* Reminder Toggle */}
                          {!entry.isCancelled && (
                            <button
                              type="button"
                              onClick={() =>
                                onOpenReminderModal({
                                  id: entry.id,
                                  subjectName: entry.subjectName,
                                  startTime: entry.displayStartTime,
                                })
                              }
                              aria-label={
                                isReminderActive
                                  ? `Manage reminder for ${entry.subjectName}`
                                  : `Set reminder for ${entry.subjectName}`
                              }
                              title={
                                isReminderActive
                                  ? `Reminder active (${reminders[entry.id]?.minutes}m before)`
                                  : 'Set Class Reminder'
                              }
                              className={`min-w-[44px] min-h-[44px] -mr-1.5 -my-1 flex items-center justify-center rounded-xl transition-colors cursor-pointer shrink-0 touch-manipulation ${
                                isReminderActive
                                  ? 'bg-[#EAF2E9] text-[#4E684C] hover:bg-[#D5E5D4]'
                                  : 'text-[#806A56] hover:bg-[#EFE3D3] hover:text-[#38271C]'
                              }`}
                            >
                              {isReminderActive ? (
                                <BellRing className="w-4 h-4" />
                              ) : (
                                <Bell className="w-4 h-4" />
                              )}
                            </button>
                          )}
                        </div>
                      </React.Fragment>
                    );
                  })}
                </div>
              </section>
            );
          })}
        </div>
      ) : (
        /* Mode 2: Horizontal Weekly Timetable Matrix (Classic University Grid) */
        <div className="space-y-2">
          <p className="text-[11px] text-[#806A56] px-1 lg:hidden">
            Swipe sideways to browse all days · Tap any class for details and reminders.
          </p>
          <div className="overflow-x-auto pb-2 -mx-1 px-1 snap-x snap-mandatory">
            <div className="flex items-stretch gap-2.5 min-w-max lg:min-w-0">
              {visibleDays.map((day) => {
                if (day.isFreeDay) {
                  return (
                    <section
                      key={day.day}
                      ref={(el) => {
                        daySectionRefs.current[day.day] = el;
                      }}
                      aria-label={`${day.fullName}, Free day`}
                      className={`snap-start w-[88px] lg:w-[84px] xl:w-[96px] shrink-0 rounded-2xl border border-dashed flex flex-col overflow-hidden ${
                        day.isToday
                          ? 'bg-[#EAF2E9]/65 border-[#668064]/60'
                          : 'bg-[#F4ECE1]/70 border-[#D6C4AE]'
                      }`}
                    >
                      <div className="px-2 py-2.5 text-center border-b border-dashed border-[#D6C4AE]">
                        <div className="text-xs font-extrabold text-[#38271C]">{day.shortLabel}</div>
                        <div className="text-[11px] text-[#806A56] tabular-nums">
                          {day.monthShort} {day.dateNum}
                        </div>
                      </div>
                      <div className="flex-1 flex flex-col items-center justify-center gap-1.5 py-8 px-2 text-[#4E684C]">
                        <Sun className="w-4 h-4 opacity-80" />
                        <span className="text-[11px] font-bold text-center leading-tight">
                          Free Day
                        </span>
                      </div>
                    </section>
                  );
                }

                return (
                  <section
                    key={day.day}
                    ref={(el) => {
                      daySectionRefs.current[day.day] = el;
                    }}
                    className={`snap-start w-[212px] sm:w-[224px] lg:w-auto lg:min-w-[152px] lg:flex-1 shrink-0 rounded-2xl border flex flex-col overflow-hidden shadow-xs ${
                      day.isToday
                        ? 'bg-[#FFFDF9] border-[#493222]/60'
                        : 'bg-[#FFF9F1] border-[#E6D8C7]'
                    }`}
                  >
                    {/* Column Header */}
                    <button
                      type="button"
                      onClick={() => onJumpToDayInDailyView(day.day)}
                      className={`w-full px-3 py-2.5 text-left border-b transition-colors cursor-pointer ${
                        day.isToday
                          ? 'bg-[#493222] border-[#493222] text-[#FFF9F1] hover:bg-[#38271C]'
                          : 'bg-[#F8F0E5]/80 border-[#E6D8C7] text-[#38271C] hover:bg-[#EFE3D3]'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-1">
                        <span className="text-xs font-extrabold truncate">{day.fullName}</span>
                        {day.isToday && (
                          <span className="text-[10px] font-bold text-[#C8DFC5] shrink-0">
                            Today
                          </span>
                        )}
                      </div>
                      <div
                        className={`text-[11px] tabular-nums mt-0.5 ${
                          day.isToday ? 'text-[#E6D8C7]' : 'text-[#806A56]'
                        }`}
                      >
                        {day.monthShort} {day.dateNum} · {day.activeClassCount}{' '}
                        {day.activeClassCount === 1 ? 'class' : 'classes'}
                        {day.totalMinutes > 0 ? ` · ${formatDurationLabel(day.totalMinutes)}` : ''}
                      </div>
                    </button>

                    {/* Column Class Blocks */}
                    <div className="p-2 space-y-2 flex-1 flex flex-col">
                      {day.entries.map((entry) => {
                        const { isLive, isNext } = getEntryLiveStatus(entry, day);
                        const isReminderActive = reminders[entry.id]?.enabled;

                        return (
                          <React.Fragment key={entry.id}>
                            {entry.gapBeforeMinutes >= 30 && (
                              <div className="flex items-center justify-center gap-1 py-1 text-[10px] font-semibold text-[#806A56] tabular-nums">
                                <Coffee className="w-2.5 h-2.5" />
                                <span>{formatDurationLabel(entry.gapBeforeMinutes)} break</span>
                              </div>
                            )}

                            <button
                              type="button"
                              onClick={() => setSelectedEntry({ entry, day })}
                              className={`w-full text-left p-2.5 rounded-xl border transition-colors cursor-pointer touch-manipulation focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#493222] ${
                                entry.isCancelled
                                  ? 'bg-[#FFF5F3] border-[#C84B31]/35 hover:bg-[#FDE8E4]'
                                  : isLive
                                  ? 'bg-[#EAF2E9] border-[#668064] hover:bg-[#DCEAD9]'
                                  : isNext
                                  ? 'bg-[#F8F0E5] border-[#493222]/55 hover:bg-[#EFE3D3]'
                                  : 'bg-[#FFFDF9] border-[#E6D8C7] hover:border-[#806A56] hover:bg-[#F8F0E5]/70'
                              }`}
                            >
                              <div className="flex items-center justify-between gap-1 text-[10px] font-bold tabular-nums">
                                <span
                                  className={
                                    entry.isCancelled
                                      ? 'text-[#A73B24] line-through'
                                      : isLive
                                      ? 'text-[#4E684C]'
                                      : 'text-[#493222]'
                                  }
                                >
                                  {entry.displayStartTime}
                                </span>
                                <span className="inline-flex items-center gap-1 text-[#806A56] font-medium">
                                  {isReminderActive && !entry.isCancelled && (
                                    <BellRing
                                      className="w-3 h-3 text-[#4E684C]"
                                      aria-label="Reminder active"
                                    />
                                  )}
                                  {entry.displayEndTime}
                                </span>
                              </div>

                              <h4
                                className={`text-xs font-extrabold leading-snug mt-1 line-clamp-2 ${
                                  entry.isCancelled
                                    ? 'line-through text-[#8F2F1B]'
                                    : 'text-[#38271C]'
                                }`}
                              >
                                {entry.subjectName}
                              </h4>

                              {(entry.isCancelled || isLive || isNext || entry.isRescheduled) && (
                                <p
                                  className={`text-[10px] font-bold mt-1 ${
                                    entry.isCancelled
                                      ? 'text-[#A73B24]'
                                      : isLive
                                      ? 'text-[#4E684C]'
                                      : isNext
                                      ? 'text-[#493222]'
                                      : 'text-[#856404]'
                                  }`}
                                >
                                  {entry.isCancelled
                                    ? 'Cancelled'
                                    : isLive
                                    ? 'Live Now'
                                    : isNext
                                    ? 'Next Class'
                                    : 'Rescheduled'}
                                </p>
                              )}

                              <p className="text-[10px] text-[#806A56] mt-1.5 truncate">
                                {entry.room}
                              </p>
                            </button>
                          </React.Fragment>
                        );
                      })}
                    </div>
                  </section>
                );
              })}
            </div>
          </div>
        </div>
      )}

      {/* Class Detail Sheet / Modal (triggered by tapping any block in Grid view) */}
      {selectedEntry && (
        <div
          className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-0 sm:p-4 bg-black/45 backdrop-blur-xs"
          onClick={() => setSelectedEntry(null)}
          role="dialog"
          aria-modal="true"
          aria-label={`${selectedEntry.entry.subjectName} class details`}
        >
          <div
            className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-t-3xl sm:rounded-2xl p-5 max-w-sm w-full shadow-2xl space-y-4"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="w-10 h-1 rounded-full bg-[#D6C4AE] mx-auto -mt-1 sm:hidden" />

            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <p className="text-xs font-semibold text-[#806A56]">
                  {selectedEntry.day.fullName} · {selectedEntry.day.monthShort}{' '}
                  {selectedEntry.day.dateNum}
                  {selectedEntry.entry.subjectCode ? ` · ${selectedEntry.entry.subjectCode}` : ''}
                </p>
                <h3
                  className={`text-base font-extrabold mt-0.5 leading-snug ${
                    selectedEntry.entry.isCancelled
                      ? 'line-through text-[#8F2F1B]'
                      : 'text-[#38271C]'
                  }`}
                >
                  {selectedEntry.entry.subjectName}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setSelectedEntry(null)}
                aria-label="Close class details"
                className="min-w-[40px] min-h-[40px] -mt-1 -mr-1 rounded-xl flex items-center justify-center text-[#806A56] hover:bg-[#EFE3D3] hover:text-[#38271C] cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="divide-y divide-[#E6D8C7]/80 border-y border-[#E6D8C7]/80 text-xs">
              <div className="flex items-center gap-2.5 py-2.5">
                <Clock className="w-4 h-4 text-[#493222] shrink-0" />
                <span className="font-bold text-[#38271C] tabular-nums">
                  {selectedEntry.entry.displayTimeRange}
                </span>
                {selectedEntry.entry.durationMinutes > 0 && (
                  <span className="text-[#806A56] tabular-nums">
                    ({formatDurationLabel(selectedEntry.entry.durationMinutes)})
                  </span>
                )}
              </div>

              <div className="flex items-center gap-2.5 py-2.5">
                <MapPin className="w-4 h-4 text-[#493222] shrink-0" />
                <span className="font-medium text-[#38271C]">{selectedEntry.entry.room}</span>
              </div>

              <div className="flex items-center gap-2.5 py-2.5">
                {(() => {
                  const teacher = resolveTeacher(selectedEntry.entry);
                  return (
                    <>
                      <UserAvatar
                        name={teacher.name}
                        target={teacher.target}
                        viewer={teacherIdentity?.viewer}
                        portalContext="student_portal"
                        studentScopedSubjects={teacherIdentity?.studentScopedSubjects}
                        size="xs"
                        tone="warm"
                        className="w-6 h-6 text-[10px]"
                      />
                      <span className="font-medium text-[#38271C] truncate">{teacher.name}</span>
                    </>
                  );
                })()}
              </div>
            </div>

            {selectedEntry.entry.isCancelled &&
              (selectedEntry.entry.cancelReason || selectedEntry.entry.cancelNote) && (
                <p className="text-xs font-semibold text-[#A73B24] bg-[#FDE8E4] px-3 py-2 rounded-xl">
                  Cancelled: {selectedEntry.entry.cancelReason}
                  {selectedEntry.entry.cancelReason && selectedEntry.entry.cancelNote ? ' — ' : ''}
                  {selectedEntry.entry.cancelNote}
                </p>
              )}

            {selectedEntry.entry.isRescheduled && selectedEntry.entry.rescheduleReason && (
              <p className="text-xs font-medium text-[#856404] bg-[#FFF3CD] px-3 py-2 rounded-xl">
                Rescheduled: {selectedEntry.entry.rescheduleReason}
              </p>
            )}

            <div className="flex items-center gap-2 pt-1">
              <button
                type="button"
                onClick={() => {
                  const targetDay = selectedEntry.day.day;
                  setSelectedEntry(null);
                  onJumpToDayInDailyView(targetDay);
                }}
                className="flex-1 min-h-[44px] px-3 rounded-xl border border-[#E6D8C7] bg-white hover:bg-[#F8F0E5] text-xs font-bold text-[#38271C] cursor-pointer"
              >
                Open {selectedEntry.day.shortLabel} View
              </button>

              {!selectedEntry.entry.isCancelled && (
                <button
                  type="button"
                  onClick={() => {
                    const targetEntry = selectedEntry.entry;
                    setSelectedEntry(null);
                    onOpenReminderModal({
                      id: targetEntry.id,
                      subjectName: targetEntry.subjectName,
                      startTime: targetEntry.displayStartTime,
                    });
                  }}
                  className="flex-1 min-h-[44px] px-3 rounded-xl bg-[#493222] hover:bg-[#38271C] text-xs font-bold text-[#FFF9F1] inline-flex items-center justify-center gap-1.5 cursor-pointer"
                >
                  {reminders[selectedEntry.entry.id]?.enabled ? (
                    <>
                      <BellRing className="w-3.5 h-3.5" />
                      <span>Manage Alert</span>
                    </>
                  ) : (
                    <>
                      <Bell className="w-3.5 h-3.5" />
                      <span>Set Alert</span>
                    </>
                  )}
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
