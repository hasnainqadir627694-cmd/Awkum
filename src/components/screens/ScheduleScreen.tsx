import React, { useState } from 'react';
import {
  Clock,
  MapPin,
  Bell,
  BellRing,
  Calendar,
  AlertCircle,
  Radio,
  CalendarRange,
  RefreshCw,
  CheckCircle2,
  WifiOff,
  Coffee,
  Sun,
} from 'lucide-react';
import { ScheduleItem } from '../../data/portalData';
import {
  RecurringSchedule,
  ScheduleOverrideItem,
  LiveScheduleState,
  WeekdayCode,
  WEEKDAY_FULL_NAMES,
  getKarachiDateTime,
  normalizeWeekday,
} from '../../lib/scheduleEngine';
import {
  buildWeeklyTimetableData,
  formatDurationLabel,
} from '../../lib/weeklyTimetableUtils';
import { UserAvatar } from '../common/UserAvatar';
import { useOptionalTeacherIdentity } from '../../contexts/TeacherIdentityContext';
import { formatCachedTimestamp } from '../../lib/offlineCacheService';
import type { StudentSyncStatus } from '../common/StudentManualSyncBar';
import { WeeklyTimetableView } from './WeeklyTimetableView';

interface ScheduleScreenProps {
  scheduleItems: ScheduleItem[];
  reminders: Record<string, { enabled: boolean; minutes: number }>;
  onToggleReminder: (classId: string, minutes: number) => void;
  publishedSchedule?: RecurringSchedule | null;
  scheduleOverrides?: ScheduleOverrideItem[];
  liveScheduleState?: LiveScheduleState | null;
  isOffline?: boolean;
  scheduleCachedAt?: number | null;
  onCheckLatestSchedule?: () => void;
  isCheckingSchedule?: boolean;
  scheduleSyncStatus?: StudentSyncStatus;
  scheduleSyncMessage?: string | null;
  scheduleSyncError?: string | null;
  scheduleLastCheckedAt?: number | null;
}

export const ScheduleScreen: React.FC<ScheduleScreenProps> = ({
  scheduleItems,
  reminders,
  onToggleReminder,
  publishedSchedule,
  scheduleOverrides = [],
  liveScheduleState,
  isOffline = false,
  scheduleCachedAt = null,
  onCheckLatestSchedule,
  isCheckingSchedule = false,
  scheduleSyncStatus = 'idle',
  scheduleSyncMessage = null,
  scheduleSyncError = null,
  scheduleLastCheckedAt = null,
}) => {
  const teacherIdentity = useOptionalTeacherIdentity();
  // Determine current date & weekday in Asia/Karachi
  const karachiNow = getKarachiDateTime();
  const currentWeekday: WeekdayCode = normalizeWeekday(karachiNow.weekday);

  const [viewMode, setViewMode] = useState<'today' | 'weekly'>('today');
  const [selectedDay, setSelectedDay] = useState<WeekdayCode>(currentWeekday);
  const [reminderModalClass, setReminderModalClass] = useState<{
    id: string;
    subjectName: string;
    startTime: string;
  } | null>(null);
  const [selectedMinutes, setSelectedMinutes] = useState<number>(15);
  const [toastMessage, setToastMessage] = useState<string | null>(null);

  // Single authoritative Monday–Sunday dataset shared by both Daily & Weekly views
  const weekData = React.useMemo(
    () =>
      buildWeeklyTimetableData({
        publishedSchedule,
        scheduleItems,
        scheduleOverrides,
      }),
    [publishedSchedule, scheduleItems, scheduleOverrides]
  );

  const canonicalSelectedDay = normalizeWeekday(selectedDay);
  const activeDayBucket =
    weekData.days.find((d) => normalizeWeekday(d.day) === canonicalSelectedDay) || weekData.days[0];
  const displayedEntries = activeDayBucket?.entries || [];

  const handleSaveReminder = () => {
    if (!reminderModalClass) return;
    onToggleReminder(reminderModalClass.id, selectedMinutes);
    const isNowEnabled = !reminders[reminderModalClass.id]?.enabled;
    setToastMessage(
      isNowEnabled
        ? `Reminder set for ${reminderModalClass.subjectName} (${selectedMinutes}m prior).`
        : `Reminder removed for ${reminderModalClass.subjectName}.`
    );
    setReminderModalClass(null);
    setTimeout(() => setToastMessage(null), 3000);
  };

  const handleJumpToDayInDailyView = (day: WeekdayCode) => {
    setSelectedDay(normalizeWeekday(day));
    setViewMode('today');
  };

  return (
    <div className="space-y-4 pb-20 lg:pb-8">
      {/* Toast Alert */}
      {toastMessage && (
        <div className="fixed top-16 left-1/2 -translate-x-1/2 z-50 bg-[#493222] text-[#FFF9F1] px-4 py-2 rounded-full text-xs font-semibold shadow-lg flex items-center gap-2 animate-in fade-in slide-in-from-top-2">
          <BellRing className="w-3.5 h-3.5 text-[#668064]" />
          <span>{toastMessage}</span>
        </div>
      )}

      {/* Screen Title & Manual Check Action */}
      <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
        <div>
          <h2 className="text-xl sm:text-2xl font-bold tracking-tight text-[#38271C]">
            Weekly Timetable
          </h2>
          <p className="text-xs font-medium text-[#806A56] mt-0.5">
            Recurring academic schedule · Manual sync for updates, live alerts for cancellations
          </p>
        </div>

        {onCheckLatestSchedule && (
          <button
            type="button"
            onClick={onCheckLatestSchedule}
            disabled={isCheckingSchedule}
            className="min-h-[44px] px-3.5 py-2 rounded-xl bg-[#493222] hover:bg-[#38271C] disabled:opacity-60 text-[#FFF9F1] text-xs font-bold inline-flex items-center justify-center gap-2 transition-colors shadow-2xs cursor-pointer touch-manipulation shrink-0"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isCheckingSchedule ? 'animate-spin' : ''}`} />
            <span>{isCheckingSchedule ? 'Checking...' : 'Check Latest Schedule'}</span>
          </button>
        )}
      </div>

      {/* Validity, Version & Sync Status Banner */}
      {(publishedSchedule || onCheckLatestSchedule || scheduleSyncStatus !== 'idle' || isOffline) && (
        <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl p-3 sm:p-3.5 shadow-xs space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2.5">
            <div className="flex items-center gap-2.5 min-w-0">
              <div className="w-8 h-8 rounded-xl bg-[#F8F0E5] text-[#493222] flex items-center justify-center shrink-0">
                <CalendarRange className="w-4 h-4 text-[#493222]" />
              </div>
              <div className="min-w-0">
                {publishedSchedule ? (
                  <>
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-xs font-bold text-[#38271C] truncate">
                        {publishedSchedule.semester || 'Semester Timetable'}
                      </span>
                      <span className="text-[10px] font-bold bg-[#EAF2E9] text-[#668064] px-2 py-0.5 rounded-full">
                        v{publishedSchedule.publishedVersion}
                      </span>
                      {publishedSchedule.publishedAt && (
                        <span className="text-[10px] font-semibold text-[#806A56]">
                          Published {(() => {
                            const d = new Date(publishedSchedule.publishedAt);
                            return isNaN(d.getTime())
                              ? publishedSchedule.publishedAt
                              : d.toLocaleDateString([], { month: 'short', day: 'numeric' });
                          })()}
                        </span>
                      )}
                    </div>
                    <p className="text-[11px] text-[#806A56] truncate">
                      Valid: {publishedSchedule.startDate} to {publishedSchedule.endDate}
                      {formatCachedTimestamp(scheduleLastCheckedAt || scheduleCachedAt)
                        ? ` · Checked ${formatCachedTimestamp(scheduleLastCheckedAt || scheduleCachedAt)}`
                        : ''}
                    </p>
                  </>
                ) : (
                  <>
                    <span className="text-xs font-bold text-[#38271C] block">
                      No published timetable cached yet
                    </span>
                    <p className="text-[11px] text-[#806A56]">
                      {formatCachedTimestamp(scheduleLastCheckedAt || scheduleCachedAt)
                        ? `Last checked ${formatCachedTimestamp(scheduleLastCheckedAt || scheduleCachedAt)}`
                        : 'Tap Check Latest Schedule to check for a published timetable'}
                    </p>
                  </>
                )}
              </div>
            </div>

            <span
              className={`text-[10px] font-bold px-2.5 py-1 rounded-full shrink-0 inline-flex items-center gap-1 ${
                isOffline || scheduleSyncStatus === 'offline'
                  ? 'text-[#806A56] bg-[#EFE3D3]'
                  : scheduleSyncStatus === 'updated'
                    ? 'text-[#446342] bg-[#EAF2E9]'
                    : 'text-[#668064] bg-[#EAF2E9]'
              }`}
            >
              {isOffline || scheduleSyncStatus === 'offline' ? (
                <>
                  <WifiOff className="w-3 h-3" />
                  <span>
                    Offline Copy
                    {formatCachedTimestamp(scheduleCachedAt) ? ` · ${formatCachedTimestamp(scheduleCachedAt)}` : ''}
                  </span>
                </>
              ) : isCheckingSchedule ? (
                <span>Checking Server...</span>
              ) : scheduleSyncStatus === 'updated' ? (
                <>
                  <CheckCircle2 className="w-3 h-3" />
                  <span>{scheduleSyncMessage || 'New schedule published and applied'}</span>
                </>
              ) : scheduleSyncStatus === 'up_to_date' ? (
                <>
                  <CheckCircle2 className="w-3 h-3" />
                  <span>{scheduleSyncMessage || 'Already up to date'}</span>
                </>
              ) : (
                <span>Recurring Weekly</span>
              )}
            </span>
          </div>

          {scheduleSyncStatus === 'error' && scheduleSyncError && (
            <div
              role="alert"
              className="px-3 py-2 rounded-xl bg-[#FDE8E4] border border-[#F5C2B8] text-[#A73B24] text-[11px] font-semibold flex items-start gap-2"
            >
              <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
              <span>{scheduleSyncError}</span>
            </div>
          )}
        </div>
      )}

      {/* View Mode Toggle: Daily vs Weekly */}
      <div
        className="flex items-center p-1 bg-[#EFE3D3] rounded-xl border border-[#E6D8C7]"
        role="tablist"
        aria-label="Timetable view mode"
      >
        <button
          type="button"
          role="tab"
          aria-selected={viewMode === 'today'}
          onClick={() => setViewMode('today')}
          className={`flex-1 min-h-[40px] py-2 px-3 text-xs font-bold rounded-lg transition-colors cursor-pointer touch-manipulation ${
            viewMode === 'today'
              ? 'bg-[#493222] text-[#FFF9F1] shadow-xs'
              : 'text-[#806A56] hover:text-[#38271C]'
          }`}
        >
          Daily View
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={viewMode === 'weekly'}
          onClick={() => setViewMode('weekly')}
          className={`flex-1 min-h-[40px] py-2 px-3 text-xs font-bold rounded-lg transition-colors cursor-pointer touch-manipulation ${
            viewMode === 'weekly'
              ? 'bg-[#493222] text-[#FFF9F1] shadow-xs'
              : 'text-[#806A56] hover:text-[#38271C]'
          }`}
        >
          Weekly Timetable
        </button>
      </div>

      {viewMode === 'weekly' ? (
        <WeeklyTimetableView
          weekData={weekData}
          reminders={reminders}
          liveScheduleState={liveScheduleState}
          onOpenReminderModal={(entry) => {
            setReminderModalClass(entry);
            setSelectedMinutes(reminders[entry.id]?.minutes || 15);
          }}
          onJumpToDayInDailyView={handleJumpToDayInDailyView}
        />
      ) : (
        <div className="space-y-4">
          {/* Weekday Selector Strip (Mon - Sun) */}
          <div className="grid grid-cols-7 gap-1 sm:gap-1.5">
            {weekData.days.map((item) => {
              const isSelected = canonicalSelectedDay === item.day;

              return (
                <button
                  key={item.day}
                  type="button"
                  onClick={() => setSelectedDay(item.day)}
                  aria-current={item.isToday ? 'date' : undefined}
                  aria-pressed={isSelected}
                  className={`min-h-[60px] flex flex-col items-center justify-center py-1.5 px-0.5 rounded-xl border transition-colors cursor-pointer touch-manipulation ${
                    isSelected
                      ? 'bg-[#493222] border-[#493222] text-[#FFF9F1] shadow-xs'
                      : item.isFreeDay
                      ? 'bg-[#F4ECE1]/70 border-dashed border-[#D6C4AE] text-[#806A56] hover:border-[#806A56]'
                      : 'bg-[#FFF9F1] border-[#E6D8C7] text-[#38271C] hover:border-[#806A56]'
                  }`}
                >
                  <span
                    className={`text-[10px] font-semibold tracking-wide ${
                      isSelected ? 'text-[#E6D8C7]' : 'text-[#806A56]'
                    }`}
                  >
                    {item.shortLabel}
                  </span>
                  <span
                    className={`text-sm font-extrabold tabular-nums leading-tight mt-0.5 ${
                      isSelected
                        ? 'text-[#FFF9F1]'
                        : item.isFreeDay
                        ? 'text-[#806A56]'
                        : 'text-[#38271C]'
                    }`}
                  >
                    {item.dateNum}
                  </span>
                  <span
                    className={`text-[10px] font-semibold tabular-nums leading-none mt-1 ${
                      isSelected
                        ? 'text-[#C8DFC5]'
                        : item.isFreeDay
                        ? 'text-[#668064]'
                        : 'text-[#806A56]'
                    }`}
                  >
                    {item.isFreeDay
                      ? 'Free'
                      : item.activeClassCount === 0 && item.cancelledClassCount > 0
                      ? 'Off'
                      : item.activeClassCount}
                  </span>
                </button>
              );
            })}
          </div>

          {/* Selected Day Header */}
          <div className="flex flex-wrap items-center justify-between gap-2 px-1">
            <div className="flex items-baseline gap-2 min-w-0">
              <span className="text-sm font-bold text-[#38271C]">
                {activeDayBucket.fullName}
              </span>
              <span className="text-xs text-[#806A56] tabular-nums">
                {activeDayBucket.monthShort} {activeDayBucket.dateNum}
                {activeDayBucket.isToday ? ' · Today' : ''}
              </span>
            </div>

            <div className="flex items-center gap-3 text-xs font-medium text-[#806A56] tabular-nums">
              {!activeDayBucket.isToday && (
                <button
                  type="button"
                  onClick={() => setSelectedDay(currentWeekday)}
                  className="text-[#493222] font-bold hover:underline cursor-pointer"
                >
                  Back to Today
                </button>
              )}
              <span>
                {activeDayBucket.isFreeDay
                  ? 'Free day'
                  : [
                      `${activeDayBucket.activeClassCount} ${
                        activeDayBucket.activeClassCount === 1 ? 'class' : 'classes'
                      }`,
                      activeDayBucket.totalMinutes > 0
                        ? formatDurationLabel(activeDayBucket.totalMinutes)
                        : null,
                    ]
                      .filter(Boolean)
                      .join(' · ')}
              </span>
            </div>
          </div>

          {/* Schedule Items List */}
          <div className="space-y-3 md:space-y-0 md:grid md:grid-cols-2 md:gap-4">
            {displayedEntries.length === 0 ? (
              <div className="md:col-span-2 bg-[#F4ECE1]/70 border border-dashed border-[#D6C4AE] rounded-2xl p-8 text-center">
                <Sun className="w-7 h-7 text-[#4E684C] mx-auto mb-2" />
                <h4 className="text-sm font-bold text-[#38271C]">
                  Free Day — No Classes on {WEEKDAY_FULL_NAMES[canonicalSelectedDay]}
                </h4>
                <p className="text-xs text-[#806A56] mt-1">
                  No lecture or lab sessions are scheduled for this day.
                </p>
                <button
                  type="button"
                  onClick={() => setViewMode('weekly')}
                  className="mt-3 min-h-[40px] px-4 rounded-xl border border-[#E6D8C7] bg-[#FFF9F1] hover:bg-[#F8F0E5] text-xs font-bold text-[#493222] inline-flex items-center gap-1.5 cursor-pointer"
                >
                  <Calendar className="w-3.5 h-3.5" />
                  <span>See Full Week</span>
                </button>
              </div>
            ) : (
              displayedEntries.map((item) => {
                const isReminderActive = reminders[item.id]?.enabled;
                const isCurrentClass =
                  liveScheduleState?.currentClass?.entryId === item.id &&
                  canonicalSelectedDay === currentWeekday;
                const isNextClass =
                  liveScheduleState?.nextClass?.entryId === item.id &&
                  canonicalSelectedDay === currentWeekday;

                const effectiveCurrent = !item.isCancelled && isCurrentClass;
                const effectiveNext = !item.isCancelled && isNextClass;

                return (
                  <React.Fragment key={item.id}>
                    {item.gapBeforeMinutes >= 30 && (
                      <div className="md:col-span-2 flex items-center gap-2 px-3 py-1.5 rounded-xl bg-[#F4ECE1]/70 text-[11px] font-medium text-[#806A56]">
                        <Coffee className="w-3.5 h-3.5 shrink-0" />
                        <span className="tabular-nums">
                          {formatDurationLabel(item.gapBeforeMinutes)} free break before next class
                        </span>
                      </div>
                    )}

                    <div
                      className={`p-3.5 rounded-2xl border transition-colors shadow-xs ${
                        item.isCancelled
                          ? 'bg-[#FFF5F3] border-[#C84B31]/35'
                          : effectiveCurrent
                          ? 'bg-[#EAF2E9]/50 border-[#668064]'
                          : effectiveNext
                          ? 'bg-[#FFFDF9] border-[#493222]/55'
                          : 'bg-[#FFF9F1] border-[#E6D8C7]'
                      }`}
                    >
                      <div className="flex items-start justify-between gap-2">
                        {/* Left / Main Details */}
                        <div className="min-w-0 flex-1 space-y-1">
                          {/* Top Row: Time & Unboxed Status */}
                          <div className="flex items-center gap-2 flex-wrap text-[11px] tabular-nums">
                            <span
                              className={`inline-flex items-center gap-1 font-bold ${
                                item.isCancelled ? 'text-[#A73B24] line-through' : 'text-[#493222]'
                              }`}
                            >
                              <Clock className="w-3.5 h-3.5 opacity-80 shrink-0" />
                              {item.displayTimeRange}
                            </span>
                            {effectiveCurrent && (
                              <span className="inline-flex items-center gap-1 font-bold text-[#4E684C]">
                                <span aria-hidden="true">·</span>
                                <Radio className="w-3 h-3" />
                                Live Now
                              </span>
                            )}
                            {effectiveNext && (
                              <span className="font-bold text-[#493222]">
                                <span aria-hidden="true" className="mr-1.5 text-[#C9B7A2]">·</span>
                                Next Class
                              </span>
                            )}
                            {item.isCancelled && (
                              <span className="font-bold text-[#A73B24]">
                                <span aria-hidden="true" className="mr-1.5">·</span>
                                Cancelled
                              </span>
                            )}
                            {item.isRescheduled && (
                              <span className="font-bold text-[#856404]">
                                <span aria-hidden="true" className="mr-1.5">·</span>
                                Rescheduled
                              </span>
                            )}
                          </div>

                          {/* Subject Name & Code */}
                          <h3
                            className={`text-sm font-extrabold tracking-tight pt-0.5 ${
                              item.isCancelled ? 'line-through text-[#8F2F1B]' : 'text-[#38271C]'
                            }`}
                          >
                            {item.subjectName}
                            {item.subjectCode && (
                              <span className="ml-1.5 text-xs font-medium text-[#806A56]">
                                {item.subjectCode}
                              </span>
                            )}
                          </h3>

                          {/* Teacher & Room Details */}
                          <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 pt-1 text-xs text-[#806A56]">
                            {(() => {
                              const teacherInput = {
                                teacherUid: item.teacherUid,
                                subjectId: item.subjectId,
                                teacherEmail: item.teacherEmail,
                                teacherName: item.teacher,
                              };
                              const resolvedTeacherName = teacherIdentity
                                ? teacherIdentity.resolveTeacherName(teacherInput)
                                : item.teacher;
                              const resolvedTarget = teacherIdentity
                                ? teacherIdentity.resolveTeacherTarget(teacherInput)
                                : null;
                              return (
                                <div className="flex items-center gap-1.5 min-w-0">
                                  <UserAvatar
                                    name={resolvedTeacherName}
                                    target={resolvedTarget}
                                    viewer={teacherIdentity?.viewer}
                                    portalContext="student_portal"
                                    studentScopedSubjects={teacherIdentity?.studentScopedSubjects}
                                    size="xs"
                                    tone="warm"
                                    className="w-6 h-6 text-[10px]"
                                  />
                                  <span className="truncate font-medium text-[#38271C]">
                                    {resolvedTeacherName}
                                  </span>
                                </div>
                              );
                            })()}
                            <div className="flex items-center gap-1 min-w-0">
                              <MapPin className="w-3.5 h-3.5 text-[#493222] shrink-0" />
                              <span className="truncate font-medium text-[#38271C]">{item.room}</span>
                            </div>
                          </div>

                          {item.isCancelled && (item.cancelReason || item.cancelNote) && (
                            <p className="text-[11px] font-semibold text-[#A73B24] mt-1">
                              Reason: {item.cancelReason}
                              {item.cancelReason && item.cancelNote ? ' — ' : ''}
                              {item.cancelNote}
                            </p>
                          )}
                          {item.rescheduleReason && (
                            <p className="text-[11px] font-medium text-[#856404] mt-0.5">
                              Note: {item.rescheduleReason}
                            </p>
                          )}
                        </div>

                        {/* Right: Reminder Action Button (hidden on cancelled classes) */}
                        {!item.isCancelled && (
                          <div className="shrink-0">
                            <button
                              type="button"
                              onClick={() => {
                                setReminderModalClass({
                                  id: item.id,
                                  subjectName: item.subjectName,
                                  startTime: item.displayStartTime,
                                });
                                setSelectedMinutes(reminders[item.id]?.minutes || 15);
                              }}
                              className={`min-w-[44px] min-h-[44px] flex items-center justify-center rounded-xl transition-colors cursor-pointer touch-manipulation ${
                                isReminderActive
                                  ? 'bg-[#EAF2E9] text-[#4E684C] hover:bg-[#D5E5D4]'
                                  : 'text-[#806A56] hover:bg-[#F3E9DD] hover:text-[#38271C]'
                              }`}
                              title={
                                isReminderActive
                                  ? `Reminder active (${reminders[item.id]?.minutes}m before)`
                                  : 'Set Class Reminder'
                              }
                              aria-label="Set reminder"
                            >
                              {isReminderActive ? (
                                <BellRing className="w-4 h-4 text-[#4E684C]" />
                              ) : (
                                <Bell className="w-4 h-4" />
                              )}
                            </button>
                          </div>
                        )}
                      </div>
                    </div>
                  </React.Fragment>
                );
              })
            )}
          </div>
        </div>
      )}

      {/* Reminder Configuration Modal */}
      {reminderModalClass && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/40 backdrop-blur-xs">
          <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl p-5 max-w-sm w-full shadow-2xl animate-in zoom-in-95">
            <div className="flex items-center gap-2.5 mb-3">
              <div className="p-2 rounded-xl bg-[#F8F0E5] text-[#493222]">
                <Bell className="w-5 h-5" />
              </div>
              <div>
                <h3 className="font-bold text-sm text-[#38271C]">
                  Class Notification Alert
                </h3>
                <p className="text-xs text-[#806A56]">
                  {reminderModalClass.subjectName} · {reminderModalClass.startTime}
                </p>
              </div>
            </div>

            <p className="text-xs text-[#806A56] mb-4">
              Select how many minutes before class you want to be notified:
            </p>

            <div className="grid grid-cols-3 gap-2 mb-4">
              {[10, 15, 30].map((mins) => (
                <button
                  key={mins}
                  type="button"
                  onClick={() => setSelectedMinutes(mins)}
                  className={`py-2 px-3 rounded-xl border text-xs font-bold transition-all cursor-pointer ${
                    selectedMinutes === mins
                      ? 'bg-[#493222] border-[#493222] text-[#FFF9F1]'
                      : 'bg-white border-[#E6D8C7] text-[#38271C] hover:border-[#806A56]'
                  }`}
                >
                  {mins} mins
                </button>
              ))}
            </div>

            <div className="flex items-center justify-between pt-2 border-t border-[#E6D8C7]">
              <button
                type="button"
                onClick={() => setReminderModalClass(null)}
                className="px-3 py-1.5 text-xs font-semibold text-[#806A56] hover:bg-[#F3E9DD] rounded-lg transition-colors cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleSaveReminder}
                className="px-4 py-2 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] text-xs font-bold rounded-xl transition-colors shadow-xs cursor-pointer"
              >
                {reminders[reminderModalClass.id]?.enabled
                  ? 'Turn Off'
                  : 'Save Reminder'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
