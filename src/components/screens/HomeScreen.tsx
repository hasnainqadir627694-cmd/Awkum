import React from 'react';
import {
  Clock,
  MapPin,
  TrendingUp,
  FileText,
  CheckSquare,
  BookOpen,
  ChevronRight,
  Calendar,
  AlertCircle,
  Download,
  ShieldCheck,
  Radio,
  AlertTriangle,
  CheckCircle2,
  GraduationCap,
  DoorOpen,
} from 'lucide-react';
import {
  StudentProfile,
  ScheduleItem,
  DocumentItem,
  AssignmentItem,
} from '../../data/portalData';
import { TabType } from '../common/BottomNav';
import {
  LiveScheduleState,
  ScheduledClassOccurrence,
  formatMinutesTo12Hour,
  timeStringToMinutes,
} from '../../lib/scheduleEngine';
import { UserAvatar } from '../common/UserAvatar';
import { useOptionalTeacherIdentity } from '../../contexts/TeacherIdentityContext';
import {
  LiveClassCountdownBadge,
  LiveClassProgressBar,
} from '../common/LiveClassCountdown';
import { classifyDocumentFormat } from '../../lib/documentFiles';
import { downloadDocumentFile } from '../../lib/documentParsers';

interface HomeScreenProps {
  student: StudentProfile;
  nextClass: ScheduleItem | undefined;
  todaySchedule: ScheduleItem[];
  recentDocuments: DocumentItem[];
  dueSoonAssignments: AssignmentItem[];
  onChangeTab: (tab: TabType) => void;
  onOpenDocument: (doc: DocumentItem) => void;
  onOpenAssignment: (asg: AssignmentItem) => void;
  overallAttendancePercentage: number;
  presentDaysCount: number;
  totalDaysCount: number;
  isCR?: boolean;
  isGR?: boolean;
  assignedClass?: string;
  enrolledClassName?: string;
  enrolledSectionName?: string;
  academicSession?: string;
  enrollmentStatus?: string;
  onOpenCRPanel?: () => void;
  totalSubjectsCount?: number;
  liveScheduleState?: LiveScheduleState | null;
  onLiveBoundaryCrossed?: () => void;
  isOffline?: boolean;
}

export const HomeScreen: React.FC<HomeScreenProps> = ({
  student,
  nextClass,
  todaySchedule,
  recentDocuments,
  dueSoonAssignments,
  onChangeTab,
  onOpenDocument,
  onOpenAssignment,
  overallAttendancePercentage,
  presentDaysCount,
  totalDaysCount,
  isCR,
  isGR,
  assignedClass,
  enrolledClassName,
  enrolledSectionName,
  academicSession,
  enrollmentStatus,
  onOpenCRPanel,
  totalSubjectsCount = 0,
  liveScheduleState,
  onLiveBoundaryCrossed,
  isOffline = false,
}) => {
  const resolvedClassName = enrolledClassName || student.program || '';
  const resolvedSectionName = enrolledSectionName || student.section || '';
  const resolvedAssignedLabel =
    assignedClass ||
    (resolvedClassName && resolvedSectionName
      ? `${resolvedClassName} · Section ${resolvedSectionName}`
      : resolvedClassName || '');
  const resolvedSession = academicSession || '';
  const resolvedEnrollmentStatus = enrollmentStatus || (resolvedClassName ? 'Active' : 'Pending');
  const cleanFullName = student.name && !student.name.includes('@')
    ? student.name
    : (student.email ? student.email.split('@')[0].replace(/[._-]/g, ' ').replace(/\d+/g, '').trim() : 'Student');
  const firstName = (cleanFullName.split(' ')[0] || 'Student').replace(/\b\w/g, (c) => c.toUpperCase());

  const teacherIdentity = useOptionalTeacherIdentity();
  const currentClass = liveScheduleState?.currentClass;
  const activeNextClass = liveScheduleState?.nextClass;
  const countdown = liveScheduleState?.countdown;
  const todayOccurrences = liveScheduleState?.todayClasses || [];

  const renderTeacherBadge = (
    opts: {
      teacherUid?: string;
      subjectId?: string;
      teacherEmail?: string;
      teacherName?: string;
    },
    textClass: string,
    compact = false
  ) => {
    const resolvedName = teacherIdentity
      ? teacherIdentity.resolveTeacherName(opts)
      : opts.teacherName || 'Faculty Instructor';
    const target = teacherIdentity ? teacherIdentity.resolveTeacherTarget(opts) : null;
    return (
      <div className="flex items-center gap-1.5 min-w-0">
        <UserAvatar
          name={resolvedName}
          target={target}
          viewer={teacherIdentity?.viewer}
          portalContext="student_portal"
          studentScopedSubjects={teacherIdentity?.studentScopedSubjects}
          size="xs"
          tone="cream"
          className={compact ? 'w-5 h-5 text-[9px] border-white/25' : 'w-6 h-6 text-[10px] border-white/25'}
        />
        <span className={textClass}>{resolvedName}</span>
      </div>
    );
  };

  const formatDisplayClassTime = (rawTime?: string): string => {
    if (!rawTime || !rawTime.trim()) return '--:--';
    const trimmed = rawTime.trim();
    if (/^\d{1,2}:\d{2}(?::\d{2})?\s*[APap][Mm]$/.test(trimmed) || /^\d{1,2}:\d{2}$/.test(trimmed)) {
      return formatMinutesTo12Hour(timeStringToMinutes(trimmed));
    }
    return trimmed;
  };

  const formatDisplayRoom = (rawRoom?: string): string => {
    const trimmed = (rawRoom || '').trim();
    if (!trimmed) return 'Department Hall';
    if (/^(room|lab|hall|auditorium|theatre|theater|block|floor|building)\b/i.test(trimmed)) {
      return trimmed;
    }
    if (/^[a-z0-9-]+$/i.test(trimmed) && trimmed.length <= 8) {
      return `Room ${trimmed}`;
    }
    return trimmed;
  };

  // Reusable sub-component renderers ensuring zero regression on mobile while powering desktop grid
  const renderHeroClass = () => {
    const featuredClass = currentClass || activeNextClass;
    const isLiveClass = Boolean(currentClass);

    if (featuredClass) {
      const teacherLookup = {
        teacherUid: featuredClass.teacherUid,
        subjectId: featuredClass.subjectId,
        teacherEmail: featuredClass.teacherEmail,
        teacherName: featuredClass.teacherName,
      };
      const resolvedTeacherName = teacherIdentity
        ? teacherIdentity.resolveTeacherName(teacherLookup)
        : featuredClass.teacherName || 'Faculty Instructor';
      const resolvedTeacherTarget = teacherIdentity
        ? teacherIdentity.resolveTeacherTarget(teacherLookup)
        : null;

      const statusLabel = isLiveClass
        ? 'Class in Progress'
        : liveScheduleState?.state === 'break'
        ? 'Break · Next Class'
        : 'Next Class Today';

      const roomLabel = formatDisplayRoom(featuredClass.room);
      const formattedStart = formatDisplayClassTime(featuredClass.startTime);
      const formattedEnd = formatDisplayClassTime(featuredClass.endTime);

      return (
        <section
          aria-label={isLiveClass ? 'Current Class in Progress' : 'Next Class Today'}
          className="relative overflow-hidden rounded-[22px] sm:rounded-3xl bg-gradient-to-br from-[#3D2514] via-[#493222] to-[#2B190D] text-[#FFF9F1] p-4 sm:p-5 lg:p-6 border border-[#6E5038]/40 shadow-md shadow-[#38271C]/15"
        >
          {/* Subtle warm espresso tonal depth layer strictly within existing brown palette */}
          <svg
            aria-hidden="true"
            viewBox="0 0 800 320"
            preserveAspectRatio="none"
            className="pointer-events-none select-none absolute inset-0 w-full h-full opacity-55"
          >
            <path
              d="M -40 270 C 170 210, 320 290, 520 110 C 610 30, 710 0, 840 -20 L 840 340 L -40 340 Z"
              fill="#311D10"
              fillOpacity="0.48"
            />
            <path
              d="M 280 340 C 440 230, 560 150, 840 90 L 840 340 Z"
              fill="#5B3D28"
              fillOpacity="0.22"
            />
          </svg>

          <div className="relative z-10 space-y-4">
            {/* Row 1: Class Status & Live Countdown */}
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <span
                className={`inline-flex items-center gap-2 px-3 py-1.5 rounded-full text-[11px] sm:text-xs font-semibold tracking-[0.07em] uppercase border ${
                  isLiveClass
                    ? 'bg-[#668064]/85 border-[#8CA889]/45 text-[#FFF9F1]'
                    : 'bg-[#FFF9F1]/[0.09] border-[#E6D8C7]/20 text-[#FFF9F1]'
                }`}
              >
                {isLiveClass ? (
                  <Radio className="w-3.5 h-3.5 text-[#FFF9F1] shrink-0 animate-pulse" />
                ) : (
                  <Clock className="w-3.5 h-3.5 text-[#E6D8C7] shrink-0" />
                )}
                <span>{statusLabel}</span>
              </span>

              {countdown && (
                <LiveClassCountdownBadge
                  startTime={featuredClass.startTime}
                  endTime={featuredClass.endTime}
                  mode={isLiveClass ? 'active' : 'starts_in'}
                  fallbackFormatted={countdown.formatted}
                  onBoundaryCrossed={onLiveBoundaryCrossed}
                />
              )}
            </div>

            {/* Row 2: Prominent Subject / Class Title */}
            <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-1">
              <h3 className="text-[24px] sm:text-[28px] lg:text-[30px] font-bold tracking-tight text-[#FFF9F1] leading-[1.16]">
                {featuredClass.subjectName}
              </h3>
              {featuredClass.subjectCode && (
                <span className="text-[11px] sm:text-xs font-semibold tracking-[0.12em] uppercase text-[#E6D8C7]/70">
                  {featuredClass.subjectCode}
                </span>
              )}
            </div>

            {/* Row 3: Teacher Portrait + Name/Role + Room Highlight + Start/End Timing */}
            <div className="flex flex-col sm:flex-row sm:flex-wrap sm:items-center gap-3.5 sm:gap-x-4 sm:gap-y-3">
              {/* Teacher Avatar (Larger Rounded-Square) & Name */}
              <div className="flex items-center gap-3.5 min-w-0">
                <UserAvatar
                  name={resolvedTeacherName}
                  target={resolvedTeacherTarget}
                  viewer={teacherIdentity?.viewer}
                  portalContext="student_portal"
                  studentScopedSubjects={teacherIdentity?.studentScopedSubjects}
                  size="md"
                  shape="rounded"
                  tone="cream"
                  className="w-14! h-14! sm:w-16! sm:h-16! rounded-2xl! border-2! border-[#FFF9F1]/90! text-base! sm:text-lg! shadow-sm"
                />

                <div
                  aria-hidden="true"
                  className="w-px h-9 bg-[#E6D8C7]/25 shrink-0"
                />

                <div className="min-w-0">
                  <p className="text-[15px] sm:text-base font-semibold text-[#FFF9F1] leading-snug truncate">
                    {resolvedTeacherName}
                  </p>
                  <p className="text-xs font-medium text-[#E6D8C7]/75 leading-tight mt-0.5">
                    Lecturer
                  </p>
                </div>
              </div>

              <div
                aria-hidden="true"
                className="hidden sm:block w-px h-9 bg-[#E6D8C7]/25 shrink-0"
              />

              {/* Room Number & Class Timing Elements */}
              <div className="flex flex-wrap items-center gap-2.5 sm:gap-3.5">
                <div className="inline-flex items-center gap-2 px-3.5 py-2 rounded-xl bg-[#FFF9F1]/[0.07] border border-[#E6D8C7]/30 text-[13px] sm:text-sm font-semibold text-[#FFF9F1]">
                  <DoorOpen className="w-4 h-4 text-[#E6D8C7] shrink-0" strokeWidth={1.9} />
                  <span>{roomLabel}</span>
                </div>

                <div
                  aria-hidden="true"
                  className="hidden md:block w-px h-8 bg-[#E6D8C7]/25 shrink-0"
                />

                <div className="inline-flex items-center gap-2 px-3.5 py-2 rounded-xl bg-[#FFF9F1]/[0.07] border border-[#E6D8C7]/30 text-[13px] sm:text-sm font-semibold text-[#FFF9F1] tabular-nums tracking-tight">
                  <Clock className="w-4 h-4 text-[#E6D8C7] shrink-0" strokeWidth={1.9} />
                  <span>
                    {formattedStart} – {formattedEnd}
                  </span>
                </div>
              </div>
            </div>

            {/* Slim Live Session Progress Indicator (Only while class is currently in progress) */}
            {isLiveClass && countdown && (
              <LiveClassProgressBar
                startTime={featuredClass.startTime}
                endTime={featuredClass.endTime}
                fallbackProgress={countdown.progressPercentage}
              />
            )}

            {/* Row 4: Full Weekly Timetable Action */}
            <button
              type="button"
              onClick={() => onChangeTab('schedule')}
              className="group relative w-full min-h-[44px] flex items-center justify-center px-5 py-2.5 rounded-full bg-[#FFF9F1]/[0.07] hover:bg-[#FFF9F1]/[0.13] active:scale-[0.995] border border-[#E6D8C7]/35 text-[13px] sm:text-sm font-semibold text-[#FFF9F1] transition-all cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#E6D8C7]/70"
            >
              <span>View Full Weekly Timetable</span>
              <ChevronRight
                className="w-4 h-4 text-[#FFF9F1]/85 absolute right-4 transition-transform group-hover:translate-x-0.5"
                strokeWidth={2}
              />
            </button>
          </div>
        </section>
      );
    }

    const hasCancelledToday =
      Boolean(liveScheduleState?.hasCancelledToday) ||
      todayOccurrences.some((occ) => occ.isCancelled || occ.status === 'cancelled');
    const allCancelledToday =
      Boolean(liveScheduleState?.allCancelledToday) ||
      (todayOccurrences.length > 0 &&
        todayOccurrences.every((occ) => occ.isCancelled || occ.status === 'cancelled'));

    return (
      <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl p-4 text-center">
        <Calendar className="w-6 h-6 text-[#806A56] mx-auto mb-1.5" />
        <h4 className="text-xs font-bold text-[#38271C]">
          {allCancelledToday
            ? 'No Upcoming Classes'
            : liveScheduleState?.state === 'completed_today'
              ? hasCancelledToday
                ? 'No Upcoming Classes'
                : "All today's classes completed!"
              : liveScheduleState?.state === 'no_classes_today'
                ? 'No classes scheduled for today'
                : 'Class Timetable'}
        </h4>
        <p className="text-[11px] text-[#806A56] mt-0.5">
          {allCancelledToday
            ? "All scheduled classes for today have been cancelled. See Today's Schedule below for details."
            : liveScheduleState?.state === 'completed_today'
              ? hasCancelledToday
                ? "Remaining classes for today are cancelled or completed. Check Today's Schedule below."
                : 'Great job today. You can catch up on course notes or pending assignments.'
              : liveScheduleState?.state === 'no_classes_today'
                ? 'Enjoy your free day or prepare for upcoming lectures.'
                : 'Check the weekly schedule tab for published lecture timings.'}
        </p>
      </div>
    );
  };

  const renderAcademicIdentityCard = () => {
    const cleanSec = resolvedSectionName.replace(/^section\s+/i, '').trim();
    return (
      <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl p-4 shadow-xs space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <div className="w-7 h-7 rounded-lg bg-[#EFE3D3] text-[#493222] flex items-center justify-center shrink-0">
              <GraduationCap className="w-4 h-4" />
            </div>
            <h3 className="text-xs font-bold text-[#38271C] uppercase tracking-wider">
              My Academic Information
            </h3>
          </div>
          <span
            className={`px-2 py-0.5 text-[10px] font-bold rounded-full border ${
              resolvedEnrollmentStatus === 'Active'
                ? 'bg-[#EAF2E9] text-[#4E694C] border-[#C5DEC3]'
                : 'bg-[#F8F0E5] text-[#806A56] border-[#E6D8C7]'
            }`}
          >
            {resolvedEnrollmentStatus}
          </span>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5 pt-0.5">
          <div className="bg-white border border-[#E6D8C7] rounded-xl px-3 py-2 min-w-0">
            <span className="text-[10px] font-semibold text-[#806A56] uppercase tracking-wide block">
              Class / Program
            </span>
            <span className="text-xs font-bold text-[#38271C] truncate block mt-0.5">
              {resolvedClassName || assignedClass || 'Not Assigned'}
            </span>
          </div>

          <div className="bg-white border border-[#E6D8C7] rounded-xl px-3 py-2 min-w-0">
            <span className="text-[10px] font-semibold text-[#806A56] uppercase tracking-wide block">
              Section
            </span>
            <span className="text-xs font-bold text-[#38271C] truncate block mt-0.5">
              {cleanSec ? `Section ${cleanSec}` : 'Not Assigned'}
            </span>
          </div>

          {resolvedSession && (
            <div className="bg-white border border-[#E6D8C7] rounded-xl px-3 py-2 col-span-2 sm:col-span-1 min-w-0">
              <span className="text-[10px] font-semibold text-[#806A56] uppercase tracking-wide block">
                Academic Session
              </span>
              <span className="text-xs font-bold text-[#38271C] truncate block mt-0.5">
                {resolvedSession}
              </span>
            </div>
          )}
        </div>
      </div>
    );
  };

  const renderCRCard = () => {
    const hasRepAccess = Boolean(isCR || isGR);
    if (!hasRepAccess || !onOpenCRPanel) return null;
    const repShort = isGR && !isCR ? 'GR' : 'CR';
    const repFull = isGR && !isCR ? 'Girl Representative' : 'Class Representative';
    const cleanSec = resolvedSectionName.replace(/^section\s+/i, '').trim();
    const crBadge =
      resolvedClassName && cleanSec
        ? `${resolvedClassName} · Section ${cleanSec}`
        : resolvedAssignedLabel || 'Assigned Section';
    return (
      <div
        onClick={onOpenCRPanel}
        className="p-4 bg-[#FFF9F1] hover:bg-[#FFFDF9] border border-[#493222]/30 hover:border-[#493222] rounded-2xl shadow-xs flex items-center justify-between gap-3 cursor-pointer transition-all active:scale-[0.99] group animate-in fade-in"
        role="button"
        tabIndex={0}
        aria-label={isGR && !isCR ? 'Open GR Portal' : `Open ${repFull} Panel`}
      >
        <div className="flex items-center gap-3 min-w-0">
          <div className="w-11 h-11 rounded-2xl bg-[#493222] text-[#FFF9F1] flex items-center justify-center shrink-0 shadow-xs group-hover:scale-105 transition-transform">
            <ShieldCheck className="w-6 h-6 text-amber-300" />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <h3 className="font-bold text-sm text-[#38271C] tracking-tight">
                {isGR && !isCR ? 'GR Portal' : `${repShort} Panel`}
              </h3>
              <span className="px-2 py-0.5 bg-[#EAF2E9] text-[#4E694C] text-[10px] font-bold rounded-full shrink-0">
                {crBadge}
              </span>
            </div>
            <p className="text-xs text-[#806A56] truncate mt-0.5">
              {isGR && !isCR
                ? 'Manage Girls Attendance & Weekly Timetable'
                : 'Manage Boys Attendance & Weekly Timetable'}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-1 shrink-0 text-[#493222]">
          <ChevronRight className="w-5 h-5 text-[#806A56] group-hover:text-[#493222] group-hover:translate-x-0.5 transition-all" />
        </div>
      </div>
    );
  };

  const renderMetricsGrid = (gridColsClass: string) => {
    return (
      <div className={`grid ${gridColsClass}`}>
        {/* Card 1: Attendance */}
        <div
          onClick={() => onChangeTab('progress')}
          className="bg-[#FFF9F1] hover:bg-[#FFFDF9] border border-[#E6D8C7] rounded-2xl p-3.5 transition-all shadow-xs cursor-pointer group active:scale-[0.99]"
        >
          <div className="flex items-center justify-between mb-2">
            <span className="text-xs font-semibold text-[#806A56]">
              Attendance
            </span>
            <div className="w-6 h-6 rounded-lg bg-[#EAF2E9] text-[#668064] flex items-center justify-center">
              <TrendingUp className="w-3.5 h-3.5" />
            </div>
          </div>
          <div className="flex items-baseline gap-1.5">
            <span className="text-2xl font-extrabold text-[#38271C] tracking-tight">
              {totalDaysCount > 0 ? `${overallAttendancePercentage}%` : '0%'}
            </span>
          </div>
          <p className="text-[11px] font-medium text-[#806A56] mt-1">
            {totalDaysCount > 0 ? `${presentDaysCount} of ${totalDaysCount} classes` : '0 sessions logged'}
          </p>
        </div>

        {/* Card 2: New Uploads */}
        <div
          onClick={() => onChangeTab('classes')}
          className="bg-[#FFF9F1] hover:bg-[#FFFDF9] border border-[#E6D8C7] rounded-2xl p-3.5 transition-all shadow-xs cursor-pointer group active:scale-[0.99]"
        >
          <div className="flex items-center justify-between mb-2">
            <span className="text-xs font-semibold text-[#806A56]">
              Study Materials
            </span>
            <div className="w-6 h-6 rounded-lg bg-[#F8F0E5] text-[#493222] flex items-center justify-center">
              <FileText className="w-3.5 h-3.5" />
            </div>
          </div>
          <div className="flex items-baseline gap-1.5">
            <span className="text-2xl font-extrabold text-[#38271C] tracking-tight">
              {recentDocuments.length}
            </span>
          </div>
          <p className="text-[11px] font-medium text-[#806A56] mt-1">
            {recentDocuments.length === 1 ? '1 file available' : `${recentDocuments.length} files available`}
          </p>
        </div>

        {/* Card 3: Pending Assignments */}
        <div
          onClick={() => onChangeTab('assignments')}
          className="bg-[#FFF9F1] hover:bg-[#FFFDF9] border border-[#E6D8C7] rounded-2xl p-3.5 transition-all shadow-xs cursor-pointer group active:scale-[0.99]"
        >
          <div className="flex items-center justify-between mb-2">
            <span className="text-xs font-semibold text-[#806A56]">
              Pending Assignments
            </span>
            <div className="w-6 h-6 rounded-lg bg-[#FDE8E4] text-[#C84B31] flex items-center justify-center">
              <CheckSquare className="w-3.5 h-3.5" />
            </div>
          </div>
          <div className="flex items-baseline gap-1.5">
            <span className="text-2xl font-extrabold text-[#38271C] tracking-tight">
              {dueSoonAssignments.length}
            </span>
          </div>
          <p className="text-[11px] font-medium text-[#806A56] mt-1">
            {dueSoonAssignments.length === 0 ? 'All caught up' : 'Due this week'}
          </p>
        </div>

        {/* Card 4: Total Classes / Configured Subjects */}
        <div
          onClick={() => onChangeTab('classes')}
          className="bg-[#FFF9F1] hover:bg-[#FFFDF9] border border-[#E6D8C7] rounded-2xl p-3.5 transition-all shadow-xs cursor-pointer group active:scale-[0.99]"
        >
          <div className="flex items-center justify-between mb-2">
            <span className="text-xs font-semibold text-[#806A56]">
              Curriculum Courses
            </span>
            <div className="w-6 h-6 rounded-lg bg-[#F8F0E5] text-[#493222] flex items-center justify-center">
              <BookOpen className="w-3.5 h-3.5" />
            </div>
          </div>
          <div className="flex items-baseline gap-1.5">
            <span className="text-2xl font-extrabold text-[#38271C] tracking-tight">
              {totalSubjectsCount}
            </span>
          </div>
          <p className="text-[11px] font-medium text-[#806A56] mt-1">
            {totalSubjectsCount === 1 ? '1 Subject Configured' : `${totalSubjectsCount} Subjects Configured`}
          </p>
        </div>
      </div>
    );
  };

  const renderTodaysSchedule = () => {
    return (
      <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl p-4 shadow-xs">
        <div className="flex items-center justify-between mb-3">
          <div className="flex items-center gap-1.5">
            <Calendar className="w-4 h-4 text-[#493222]" />
            <h3 className="text-xs font-bold text-[#38271C] uppercase tracking-wider">
              Today's Schedule
            </h3>
          </div>
          <button
            onClick={() => onChangeTab('schedule')}
            className="text-xs font-semibold text-[#806A56] hover:text-[#493222] flex items-center gap-1 cursor-pointer"
          >
            <span>Weekly view</span>
            <ChevronRight className="w-3.5 h-3.5" />
          </button>
        </div>

        {todayOccurrences.length > 0 ? (
          <div className="space-y-2">
            {todayOccurrences.map((occ) => {
              const isCurrent = !occ.isCancelled && currentClass?.occurrenceId === occ.occurrenceId;
              const isNext = !occ.isCancelled && activeNextClass?.occurrenceId === occ.occurrenceId;

              return (
                <div
                  key={occ.occurrenceId}
                  onClick={() => onChangeTab('schedule')}
                  className={`flex items-center justify-between p-2.5 rounded-xl border transition-all cursor-pointer ${
                    occ.isCancelled
                      ? 'bg-[#FFF5F3] border-[#C84B31]/35'
                      : isCurrent
                      ? 'bg-[#493222] text-[#FFF9F1] border-[#493222] shadow-xs'
                      : isNext
                      ? 'bg-white border-[#668064] ring-1 ring-[#668064]/30'
                      : 'bg-white border-[#E6D8C7] hover:border-[#493222]'
                  }`}
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <span
                      className={`text-xs font-bold px-2 py-1 rounded-lg shrink-0 tabular-nums ${
                        occ.isCancelled
                          ? 'bg-[#FDE8E4] text-[#A73B24]'
                          : isCurrent
                          ? 'bg-white/20 text-[#FFF9F1]'
                          : 'bg-[#F8F0E5] text-[#493222]'
                      }`}
                    >
                      {occ.startTime}
                      {occ.endTime ? ` – ${occ.endTime}` : ''}
                    </span>
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <h4
                          className={`text-xs font-bold truncate ${
                            occ.isCancelled
                              ? 'line-through text-[#8F2F1B]'
                              : isCurrent
                              ? 'text-[#FFF9F1]'
                              : 'text-[#38271C]'
                          }`}
                        >
                          {occ.subjectName}
                        </h4>
                        {occ.subjectCode && (
                          <span
                            className={`text-[10px] font-mono font-bold px-1.5 py-0.5 rounded ${
                              isCurrent
                                ? 'bg-white/15 text-[#FFF9F1]'
                                : 'bg-[#F8F0E5] text-[#6E5B49]'
                            }`}
                          >
                            {occ.subjectCode}
                          </span>
                        )}
                        {occ.isCancelled && (
                          <span className="text-[10px] font-bold text-[#A73B24] bg-[#FDE8E4] border border-[#C84B31]/30 px-1.5 py-0.5 rounded">
                            Cancelled
                          </span>
                        )}
                        {occ.isRescheduled && (
                          <span className="text-[10px] font-bold text-amber-700 bg-amber-100 px-1.5 py-0.5 rounded">
                            Rescheduled
                          </span>
                        )}
                        {isCurrent && (
                          <span className="text-[10px] font-bold bg-[#668064] text-white px-1.5 py-0.5 rounded">
                            Active
                          </span>
                        )}
                        {isNext && (
                          <span className="text-[10px] font-bold bg-[#EAF2E9] text-[#668064] px-1.5 py-0.5 rounded">
                            Next
                          </span>
                        )}
                      </div>
                      <div
                        className={`flex items-center gap-1.5 flex-wrap text-[11px] mt-0.5 ${
                          isCurrent ? 'text-[#E6D8C7]' : 'text-[#806A56]'
                        }`}
                      >
                        {renderTeacherBadge(
                          {
                            teacherUid: occ.teacherUid,
                            subjectId: occ.subjectId,
                            teacherEmail: occ.teacherEmail,
                            teacherName: occ.teacherName,
                          },
                          `text-[11px] font-medium truncate ${
                            isCurrent ? 'text-[#FFF9F1]' : 'text-[#38271C]'
                          }`,
                          true
                        )}
                        <span className="opacity-60">·</span>
                        <span className="truncate">{occ.room || 'Main Hall'}</span>
                      </div>
                      {occ.isCancelled && (occ.cancelReason || occ.cancelNote) && (
                        <p className="text-[10px] font-semibold text-[#A73B24] mt-1 leading-snug">
                          Reason: {occ.cancelReason}
                          {occ.cancelReason && occ.cancelNote ? ' — ' : ''}
                          {occ.cancelNote}
                        </p>
                      )}
                    </div>
                  </div>
                  <ChevronRight
                    className={`w-4 h-4 shrink-0 ${
                      isCurrent ? 'text-[#E6D8C7]' : 'text-[#806A56]'
                    }`}
                  />
                </div>
              );
            })}
          </div>
        ) : todaySchedule.length > 0 ? (
          <div className="space-y-2">
            {todaySchedule.slice(0, 3).map((item) => (
              <div
                key={item.id}
                onClick={() => onChangeTab('schedule')}
                className="flex items-center justify-between p-2.5 rounded-xl bg-white border border-[#E6D8C7] hover:border-[#493222] transition-colors cursor-pointer"
              >
                <div className="flex items-center gap-2.5 min-w-0">
                  <span className="text-xs font-bold text-[#493222] bg-[#F8F0E5] px-2 py-1 rounded-lg shrink-0">
                    {item.startTime}
                  </span>
                  <div className="min-w-0">
                    <h4 className="text-xs font-bold text-[#38271C] truncate">
                      {item.subjectName}
                    </h4>
                    <div className="flex items-center gap-1.5 text-[11px] text-[#806A56] mt-0.5">
                      {renderTeacherBadge(
                        {
                          teacherUid: item.teacherUid,
                          subjectId: item.subjectId,
                          teacherEmail: item.teacherEmail,
                          teacherName: item.teacher,
                        },
                        'text-[11px] font-medium text-[#38271C] truncate',
                        true
                      )}
                      <span className="opacity-60">·</span>
                      <span className="truncate">{item.room}</span>
                    </div>
                  </div>
                </div>
                <ChevronRight className="w-4 h-4 text-[#806A56] shrink-0" />
              </div>
            ))}
          </div>
        ) : (
          <div className="py-6 text-center text-xs text-[#806A56] bg-white/50 rounded-xl border border-dashed border-[#E6D8C7]">
            No class occurrences scheduled for today.
          </div>
        )}
      </div>
    );
  };

  const renderDueSoonAssignments = () => {
    if (dueSoonAssignments.length === 0) return null;
    return (
      <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl p-4 shadow-xs">
        <div className="flex items-center justify-between mb-3">
          <div className="flex items-center gap-1.5">
            <CheckSquare className="w-4 h-4 text-[#C84B31]" />
            <h3 className="text-xs font-bold text-[#38271C] uppercase tracking-wider">
              Assignments Due Soon
            </h3>
          </div>
          <button
            onClick={() => onChangeTab('assignments')}
            className="text-xs font-semibold text-[#806A56] hover:text-[#493222] flex items-center gap-1 cursor-pointer"
          >
            <span>View all</span>
            <ChevronRight className="w-3.5 h-3.5" />
          </button>
        </div>

        <div className="space-y-2">
          {dueSoonAssignments.map((asg) => (
            <div
              key={asg.id}
              onClick={() => onOpenAssignment(asg)}
              className="p-3 bg-white border border-[#E6D8C7] rounded-xl hover:border-[#493222] transition-colors cursor-pointer"
            >
              <div className="flex items-start justify-between gap-2">
                <div>
                  <span className="text-[10px] font-semibold text-[#806A56] uppercase tracking-wide">
                    {asg.subjectName}
                  </span>
                  <h4 className="text-xs font-bold text-[#38271C] line-clamp-1">
                    {asg.title}
                  </h4>
                </div>
                <span className="text-[10px] font-bold text-[#C84B31] bg-[#FDE8E4] px-2 py-0.5 rounded-full shrink-0">
                  Due {asg.dueDate.split(',')[0]}
                </span>
              </div>
              <p className="text-[11px] text-[#806A56] line-clamp-1 mt-1">
                {asg.questionPreview}
              </p>
            </div>
          ))}
        </div>
      </div>
    );
  };

  const renderRecentMaterials = () => {
    return (
      <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl p-4 shadow-xs">
        <div className="flex items-center justify-between mb-3">
          <div className="flex items-center gap-1.5">
            <FileText className="w-4 h-4 text-[#493222]" />
            <h3 className="text-xs font-bold text-[#38271C] uppercase tracking-wider">
              Recent Class Materials
            </h3>
          </div>
          <button
            onClick={() => onChangeTab('classes')}
            className="text-xs font-semibold text-[#806A56] hover:text-[#493222] flex items-center gap-1 cursor-pointer"
          >
            <span>Browse Classes</span>
            <ChevronRight className="w-3.5 h-3.5" />
          </button>
        </div>

        <div className="space-y-2">
          {recentDocuments.length === 0 ? (
            <div className="py-6 text-center text-xs text-[#806A56] italic bg-white/50 rounded-xl border border-dashed border-[#E6D8C7]">
              No study materials uploaded yet for this semester. Files uploaded by your teachers will appear here.
            </div>
          ) : (
            recentDocuments.slice(0, 4).map((doc) => {
              const formatInfo = classifyDocumentFormat(doc);
              return (
              <div
                key={doc.id}
                onClick={() => onOpenDocument(doc)}
                className="flex items-center justify-between gap-2 p-2.5 bg-white border border-[#E6D8C7] rounded-xl hover:border-[#493222] transition-colors cursor-pointer group"
              >
                <div className="flex items-center gap-3 min-w-0">
                  <div
                    className={`w-9 h-9 rounded-lg flex items-center justify-center font-extrabold text-[10px] tracking-tight uppercase shrink-0 border px-1 ${formatInfo.badgeClasses}`}
                  >
                    {formatInfo.badgeLabel}
                  </div>
                  <div className="min-w-0">
                    <h4 className="text-xs font-semibold text-[#38271C] line-clamp-1 group-hover:text-[#493222]">
                      {doc.title}
                    </h4>
                    <div className="flex items-center gap-1.5 text-[10px] text-[#806A56] mt-0.5 flex-wrap">
                      <span>{doc.subjectName}</span>
                      <span>·</span>
                      <span>{doc.fileSize || formatInfo.categoryLabel}</span>
                      <span>·</span>
                      <span>{doc.uploadDate}</span>
                    </div>
                  </div>
                </div>
                {doc.fileUrl ? (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      void downloadDocumentFile({
                        fileUrl: doc.fileUrl,
                        fileName: doc.fileName,
                        fileType: doc.fileExtension || doc.fileType,
                        title: doc.title,
                        docId: doc.id,
                        subjectId: doc.subjectId,
                        subjectName: doc.subjectName,
                      });
                    }}
                    className="p-1.5 text-[#806A56] hover:text-[#493222] hover:bg-[#F3E9DD] rounded-lg transition-colors shrink-0 cursor-pointer"
                    title="Download Document"
                    aria-label="Download Document"
                  >
                    <Download className="w-4 h-4" />
                  </button>
                ) : (
                  <div className="p-1.5 text-[#806A56] group-hover:text-[#493222] shrink-0">
                    <Download className="w-4 h-4" />
                  </div>
                )}
              </div>
              );
            })
          )}
        </div>
      </div>
    );
  };

  return (
    <>
      {/* =========================================================================
          VIEW A: MOBILE VIEW (Screens < 768px)
          Strictly preserves the exact existing mobile layout, order, spacing & padding
         ========================================================================= */}
      <div className="space-y-4 pb-20 md:hidden">
        {/* Friendly Greeting Header */}
        <div className="flex items-center justify-between gap-2 pt-1">
          <div className="min-w-0">
            <h2 className="text-xl font-bold tracking-tight text-[#38271C] truncate">
              Good Morning, {firstName}
            </h2>
            <p className="text-xs font-medium text-[#806A56] mt-0.5 truncate">
              {resolvedAssignedLabel || 'Department of Computer Science & Software Engineering'}
            </p>
          </div>
          {resolvedSession && (
            <div className="flex items-center gap-1.5 px-2.5 py-1 bg-[#FFF9F1] border border-[#E6D8C7] rounded-full text-[11px] font-semibold text-[#668064] shrink-0">
              <span className="w-1.5 h-1.5 rounded-full bg-[#668064]" />
              <span>{resolvedSession}</span>
            </div>
          )}
        </div>

        {/* Authoritative Class & Section Identity Card */}
        {renderAcademicIdentityCard()}

        {/* 1. Hero Class Card */}
        {renderHeroClass()}

        {/* 2. CR Panel Access Card */}
        {renderCRCard()}

        {/* 3. Metrics Grid (2 columns on mobile) */}
        {renderMetricsGrid('grid-cols-2 gap-3')}

        {/* 4. Today's Schedule Overview */}
        {renderTodaysSchedule()}

        {/* 5. Due Soon Assignments */}
        {renderDueSoonAssignments()}

        {/* 6. Recent Class Materials */}
        {renderRecentMaterials()}
      </div>

      {/* =========================================================================
          VIEW B: DESKTOP VIEW (Screens >= 768px)
          Balanced 2-column university management dashboard with 4-column metric cards
         ========================================================================= */}
      <div className="hidden md:block space-y-5 pb-8">
        {/* Desktop Greeting Header */}
        <div className="flex items-center justify-between pb-1">
          <div>
            <h2 className="text-2xl font-bold tracking-tight text-[#38271C]">
              Good Morning, {firstName}
            </h2>
            <p className="text-xs font-medium text-[#806A56] mt-0.5">
              Department of Computer Science &amp; Software Engineering
              {resolvedAssignedLabel ? ` · ${resolvedAssignedLabel}` : ''}
            </p>
          </div>
          {resolvedSession && (
            <div className="flex items-center gap-2">
              <div className="flex items-center gap-2 px-3 py-1.5 bg-[#FFF9F1] border border-[#E6D8C7] rounded-full text-xs font-semibold text-[#668064] shadow-2xs">
                <span className="w-2 h-2 rounded-full bg-[#668064] animate-ping" />
                <span>{resolvedSession}</span>
              </div>
            </div>
          )}
        </div>

        {/* Hero Class in Progress / Next Class banner */}
        {renderHeroClass()}

        {/* Metrics Grid: 2 cols on compact desktop (md), 4 cols on standard/wide desktop (lg+) */}
        {renderMetricsGrid('grid-cols-2 lg:grid-cols-4 gap-4')}

        {/* 2-Column Responsive Dashboard Split */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
          {/* Left / Primary Column (7 cols): Today's Schedule & Recent Study Materials */}
          <div className="lg:col-span-7 space-y-5">
            {renderTodaysSchedule()}
            {renderRecentMaterials()}
          </div>

          {/* Right / Secondary Column (5 cols): Academic Identity + CR Panel Tile + Due Soon Assignments */}
          <div className="lg:col-span-5 space-y-5">
            {renderAcademicIdentityCard()}
            {renderCRCard()}
            {renderDueSoonAssignments()}
          </div>
        </div>
      </div>
    </>
  );
};
