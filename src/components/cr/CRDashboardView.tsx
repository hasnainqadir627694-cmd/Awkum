import React, { useState } from 'react';
import {
  CalendarCheck,
  History,
  BellRing,
  Users,
  Clock,
  ArrowRight,
  FileDown,
  CheckCircle2,
  AlertCircle,
  FileSpreadsheet,
  ChevronRight,
  Calendar,
  MessageCircle,
} from 'lucide-react';
import { AttendanceSession } from '../../lib/attendanceService';
import { ScheduleItem } from '../../data/portalData';
import { RepresentativeRoleType, StudentGender, normalizeStudentGender } from '../../data/adminData';
import { downloadAttendancePDF } from '../../lib/pdfReportService';
import { LiveClassStartsInTag } from '../common/LiveClassCountdown';
import { shareAttendanceOnWhatsApp } from '../../lib/attendanceImageService';

interface CRDashboardViewProps {
  assignedClass: string;
  classNameLabel?: string;
  sectionNameLabel?: string;
  todaySession: AttendanceSession | null;
  todaySubjectSessions?: AttendanceSession[];
  totalEnrolled: number;
  recentSessions: AttendanceSession[];
  nextClass: ScheduleItem | undefined;
  representativeMode?: RepresentativeRoleType;
  genderScope?: StudentGender;
  onNavigateTab: (tab: 'dashboard' | 'attendance' | 'schedule' | 'students' | 'history' | 'weekly' | 'monthly' | 'notify') => void;
  onSelectSessionToMark?: (session: AttendanceSession) => void;
  onNotifyTeacherClick: (classItem: ScheduleItem) => void;
  onOpenAssignAssistant?: () => void;
}

export const CRDashboardView: React.FC<CRDashboardViewProps> = ({
  assignedClass,
  classNameLabel,
  sectionNameLabel,
  todaySession,
  todaySubjectSessions = [],
  totalEnrolled,
  recentSessions,
  nextClass,
  representativeMode = 'cr',
  genderScope,
  onNavigateTab,
  onSelectSessionToMark,
  onNotifyTeacherClick,
  onOpenAssignAssistant,
}) => {
  const isGR = representativeMode === 'gr';
  const resolvedGenderScope: StudentGender = genderScope || (isGR ? 'female' : 'male');
  const repShort = isGR ? 'GR' : 'CR';
  const groupLabel = isGR ? 'Girls' : 'Boys';
  const [shareFeedback, setShareFeedback] = useState<string | null>(null);

  const getScopedTrackSummary = (sess: AttendanceSession) => {
    const track = resolvedGenderScope === 'female' ? sess.femaleTrack : sess.maleTrack;
    if (track) {
      return {
        finalized: Boolean(track.finalized),
        presentCount: track.presentCount ?? 0,
        absentCount: track.absentCount ?? 0,
        unmarkedCount:
          track.unmarkedCount ??
          Math.max(0, (track.totalEnrolled ?? 0) - (track.presentCount ?? 0) - (track.absentCount ?? 0)),
        totalEnrolled: track.totalEnrolled ?? 0,
        attendancePercentage: track.attendancePercentage ?? 0,
      };
    }
    const scopedRecords = Object.values(sess.records || {}).filter(
      (r) => normalizeStudentGender(r.gender, 'male') === resolvedGenderScope
    );
    if (scopedRecords.length > 0) {
      const present = scopedRecords.filter((r) => r.status === 'present').length;
      const absent = scopedRecords.filter((r) => r.status === 'absent').length;
      const unmarked = scopedRecords.filter((r) => r.status === 'unmarked').length;
      const markedCount = present + absent;
      const pct = markedCount > 0 ? Math.round((present / markedCount) * 100) : 0;
      const trackFinalized =
        resolvedGenderScope === 'female'
          ? Boolean(sess.femaleTrack?.finalized)
          : Boolean(sess.maleTrack?.finalized || (!sess.femaleTrack && sess.finalized));
      return {
        finalized: trackFinalized,
        presentCount: present,
        absentCount: absent,
        unmarkedCount: unmarked,
        totalEnrolled: scopedRecords.length,
        attendancePercentage: pct,
      };
    }
    return {
      finalized: !isGR && Boolean(sess.finalized && !sess.femaleTrack),
      presentCount: !isGR ? sess.presentCount : 0,
      absentCount: !isGR ? sess.absentCount : 0,
      unmarkedCount: !isGR ? (sess.unmarkedCount ?? 0) : 0,
      totalEnrolled: !isGR ? sess.totalEnrolled : 0,
      attendancePercentage: !isGR ? sess.attendancePercentage : 0,
    };
  };

  const cleanSec = (sectionNameLabel || '').replace(/^section\s+/i, '').trim();
  const crScopeBadge =
    classNameLabel && cleanSec
      ? `${classNameLabel} · Section ${cleanSec}`
      : assignedClass || 'Assigned Section';

  const handleMarkSubjectSession = (sess: AttendanceSession) => {
    if (onSelectSessionToMark) {
      onSelectSessionToMark(sess);
    }
    onNavigateTab('attendance');
  };

  return (
    <div className="space-y-5 pb-20 md:pb-4">
      {/* 1. Header Banner */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-1">
        <div>
          <div className="flex items-center gap-2 flex-wrap">
            <span className="px-2.5 py-0.5 bg-[#493222] text-[#FFF9F1] text-[10px] font-bold rounded-md uppercase tracking-wider">
              {isGR ? 'GR Portal' : 'CR Workspace'}
            </span>
            <span className="px-2.5 py-0.5 bg-[#EAF2E9] text-[#4E694C] text-[10px] font-bold rounded-md border border-[#C5DEC3]">
              {crScopeBadge}
            </span>
            <span className="px-2.5 py-0.5 bg-[#F8F0E5] text-[#493222] text-[10px] font-bold rounded-md border border-[#D8C7B4]">
              {groupLabel} Track
            </span>
          </div>
          <h1 className="text-xl font-bold text-[#38271C] mt-1 tracking-tight">
            {isGR ? 'GR Portal Dashboard' : 'Class Representative Dashboard'}
          </h1>
          <p className="text-xs text-[#806A56]">
            {classNameLabel && cleanSec
              ? `Managing ${groupLabel} attendance for ${classNameLabel}, Section ${cleanSec} · Official reports & alerts`
              : `${groupLabel}-scoped attendance marking, PDF reports & class coordination`}
          </p>
        </div>

        {/* Live sync pill */}
        <div className="flex items-center gap-1.5 px-3 py-1 bg-white border border-[#E6D8C7] rounded-full text-xs font-semibold text-[#668064] self-start sm:self-auto">
          <span className="w-2 h-2 rounded-full bg-[#668064] animate-pulse" />
          <span>Timetable Synchronized</span>
        </div>
      </div>

      {/* 2. Today's Subject Classes & Attendance Activity */}
      <div className="space-y-2.5">
        <div className="flex items-center justify-between px-1">
          <div className="flex items-center gap-2">
            <span className="text-[11px] font-bold uppercase tracking-wider text-[#806A56]">
              Today's Subject Classes & Attendance
            </span>
            <span className="px-2 py-0.5 bg-[#FFF9F1] border border-[#E6D8C7] rounded-full text-[10px] font-bold text-[#493222]">
              {todaySubjectSessions.length} {todaySubjectSessions.length === 1 ? 'Class' : 'Classes'}
            </span>
          </div>
          <span className="text-xs text-[#806A56] font-medium">
            {new Date().toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' })}
          </span>
        </div>

        {todaySubjectSessions.length === 0 ? (
          <div className="p-6 bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl text-center space-y-1.5">
            <Calendar className="w-8 h-8 mx-auto text-[#806A56]/50" />
            <h3 className="font-bold text-xs text-[#38271C]">No classes scheduled for today</h3>
            <p className="text-[11px] text-[#806A56]">
              Check the Weekly Schedule tab to inspect the full timetable or add timetable entries.
            </p>
          </div>
        ) : (
          <div className="space-y-3">
            {shareFeedback && (
              <div className="p-2.5 bg-[#EAF2E9] border border-[#C5DEC3] rounded-xl text-xs font-medium text-[#3E5B3C]">
                {shareFeedback}
              </div>
            )}
            <div className="grid grid-cols-1 xl:grid-cols-2 gap-3">
            {todaySubjectSessions.map((sess) => {
              const scopedStats = getScopedTrackSummary(sess);
              const isFinalized = scopedStats.finalized;
              const isPending = !isFinalized && (sess.status === 'pending' || sess.status === 'done');

              return (
                <div
                  key={sess.id}
                  className={`p-4 rounded-3xl border transition-all shadow-2xs ${
                    isFinalized
                      ? 'bg-white border-[#C5DEC3]'
                      : isPending
                      ? 'bg-[#FFFDF9] border-amber-300 ring-1 ring-amber-200'
                      : 'bg-white border-[#E6D8C7]'
                  }`}
                >
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                    <div className="flex items-start gap-3 min-w-0">
                      {/* Time Slot Pill */}
                      <div className="w-16 h-12 rounded-2xl bg-[#EFE3D3] text-[#493222] flex flex-col items-center justify-center shrink-0">
                        <span className="text-[10px] font-bold tracking-tight">
                          {sess.startTime || 'Slot'}
                        </span>
                        <span className="text-[9px] text-[#806A56]">
                          {sess.endTime ? `to ${sess.endTime}` : ''}
                        </span>
                      </div>

                      <div className="min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="text-[9px] font-bold px-1.5 py-0.5 bg-[#493222] text-[#FFF9F1] rounded uppercase tracking-wider">
                            {sess.subjectCode || 'COURSE'}
                          </span>
                          <h3 className="font-bold text-sm text-[#38271C] truncate">
                            {sess.subjectName}
                          </h3>

                          {/* Status Badge */}
                          <span
                            className={`text-[10px] font-bold px-2.5 py-0.5 rounded-full flex items-center gap-1 ${
                              isFinalized
                                ? 'bg-[#EAF2E9] text-[#668064]'
                                : isPending
                                ? 'bg-amber-100 text-amber-800 animate-pulse'
                                : 'bg-[#F8F0E5] text-[#806A56]'
                            }`}
                          >
                            {isFinalized ? (
                              <>
                                <CheckCircle2 className="w-3 h-3" />
                                <span>{scopedStats.presentCount}/{scopedStats.totalEnrolled} {groupLabel} Present ({scopedStats.attendancePercentage}%)</span>
                              </>
                            ) : isPending ? (
                              <>
                                <Clock className="w-3 h-3" />
                                <span>{groupLabel} Attendance Pending</span>
                              </>
                            ) : (
                              <>
                                <Clock className="w-3 h-3" />
                                <span>Starts at {sess.startTime}</span>
                              </>
                            )}
                          </span>
                        </div>

                        <p className="text-xs text-[#806A56] mt-1 flex items-center gap-3">
                          <span>Teacher: <strong className="text-[#38271C]">{sess.teacherName || 'Assigned Instructor'}</strong></span>
                          <span>·</span>
                          <span>Room: <strong className="text-[#38271C]">{sess.room || 'Classroom'}</strong></span>
                        </p>
                      </div>
                    </div>

                    {/* Action Buttons */}
                    <div className="flex items-center gap-2 self-end sm:self-auto shrink-0">
                      {isFinalized ? (
                        <>
                          <button
                            type="button"
                            onClick={() => handleMarkSubjectSession(sess)}
                            className="px-3 py-1.5 bg-[#F8F0E5] hover:bg-[#EFE3D3] text-[#493222] text-xs font-bold rounded-xl transition-colors cursor-pointer"
                          >
                            View Record
                          </button>
                          <button
                            type="button"
                            onClick={async () => {
                              const res = await shareAttendanceOnWhatsApp(sess, sess.teacherWhatsappNumber, {
                                representativeMode,
                                genderScope: resolvedGenderScope,
                              });
                              setShareFeedback(res.message);
                              setTimeout(() => setShareFeedback(null), 5000);
                            }}
                            className="px-3 py-1.5 bg-[#EAF2E9] hover:bg-[#D5E8D3] text-[#1E6F3B] border border-[#C5DEC3] text-xs font-bold rounded-xl transition-colors flex items-center gap-1.5 cursor-pointer active:scale-95"
                            title="Share Attendance Report on WhatsApp with Teacher"
                          >
                            <MessageCircle className="w-3.5 h-3.5 fill-current" />
                            <span>WhatsApp</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => downloadAttendancePDF(sess, { representativeMode, genderScope: resolvedGenderScope })}
                            className="px-3 py-1.5 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] text-xs font-bold rounded-xl shadow-2xs transition-colors flex items-center gap-1.5 cursor-pointer active:scale-95"
                            title="Download Official Subject Attendance PDF"
                          >
                            <FileDown className="w-3.5 h-3.5" />
                            <span>Subject PDF</span>
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          onClick={() => handleMarkSubjectSession(sess)}
                          className={`px-4 py-2 rounded-xl text-xs font-bold shadow-xs transition-all flex items-center gap-1.5 cursor-pointer active:scale-95 ${
                            isPending
                              ? 'bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1]'
                              : 'bg-[#FFF9F1] hover:bg-[#F3E9DD] text-[#493222] border border-[#E6D8C7]'
                          }`}
                        >
                          <CalendarCheck className="w-3.5 h-3.5" />
                          <span>{isPending ? 'Mark Attendance' : 'Open Session'}</span>
                          <ArrowRight className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
          </div>
        )}
      </div>

      {/* 3. Four Main Quick Actions Grid */}
      <div>
        <span className="text-[11px] font-bold uppercase tracking-wider text-[#806A56] block mb-2 px-1">
          Quick Actions
        </span>
        <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-4 gap-2.5 md:gap-3">
          {/* Action 1: Mark Attendance */}
          <button
            onClick={() => onNavigateTab('attendance')}
            className="p-3.5 bg-[#FFF9F1] hover:bg-white border border-[#E6D8C7] rounded-2xl shadow-2xs text-left transition-all group cursor-pointer active:scale-98"
          >
            <div className="w-9 h-9 rounded-xl bg-[#EFE3D3] text-[#493222] flex items-center justify-center mb-2.5 group-hover:scale-105 transition-transform">
              <CalendarCheck className="w-4 h-4" />
            </div>
            <span className="font-bold text-xs text-[#38271C] block truncate">Attendance</span>
            <span className="text-[10px] text-[#806A56] mt-0.5 block truncate">Daily session</span>
          </button>

          {/* Action 2: Weekly Schedule */}
          <button
            onClick={() => onNavigateTab('schedule')}
            className="p-3.5 bg-[#FFF9F1] hover:bg-white border border-[#E6D8C7] rounded-2xl shadow-2xs text-left transition-all group cursor-pointer active:scale-98"
          >
            <div className="w-9 h-9 rounded-xl bg-amber-100 text-amber-900 flex items-center justify-center mb-2.5 group-hover:scale-105 transition-transform">
              <Calendar className="w-4 h-4 text-amber-800" />
            </div>
            <span className="font-bold text-xs text-[#38271C] block truncate">Weekly Schedule</span>
            <span className="text-[10px] text-[#806A56] mt-0.5 block truncate">Manage timetable</span>
          </button>

          {/* Action 3: Class Students */}
          <button
            onClick={() => onNavigateTab('students')}
            className="p-3.5 bg-[#FFF9F1] hover:bg-white border border-[#E6D8C7] rounded-2xl shadow-2xs text-left transition-all group cursor-pointer active:scale-98"
          >
            <div className="w-9 h-9 rounded-xl bg-[#EAF2E9] text-[#668064] flex items-center justify-center mb-2.5 group-hover:scale-105 transition-transform">
              <Users className="w-4 h-4" />
            </div>
            <span className="font-bold text-xs text-[#38271C] block truncate">{groupLabel} Roster</span>
            <span className="text-[10px] text-[#806A56] mt-0.5 block truncate">{totalEnrolled} {groupLabel.toLowerCase()}</span>
          </button>

          {/* Action 4: Notify Teacher */}
          <button
            onClick={() => onNavigateTab('notify')}
            className="p-3.5 bg-[#FFF9F1] hover:bg-white border border-[#E6D8C7] rounded-2xl shadow-2xs text-left transition-all group cursor-pointer active:scale-98"
          >
            <div className="w-9 h-9 rounded-xl bg-[#F0F5FA] text-[#3A7BD5] flex items-center justify-center mb-2.5 group-hover:scale-105 transition-transform">
              <BellRing className="w-4 h-4" />
            </div>
            <span className="font-bold text-xs text-[#38271C] block truncate">Notify Teacher</span>
            <span className="text-[10px] text-[#806A56] mt-0.5 block truncate">Class alerts</span>
          </button>

          {/* Action 5: Attendance History */}
          <button
            onClick={() => onNavigateTab('history')}
            className="p-3.5 bg-[#FFF9F1] hover:bg-white border border-[#E6D8C7] rounded-2xl shadow-2xs text-left transition-all group cursor-pointer active:scale-98"
          >
            <div className="w-9 h-9 rounded-xl bg-[#F8F0E5] text-[#806A56] flex items-center justify-center mb-2.5 group-hover:scale-105 transition-transform">
              <History className="w-4 h-4" />
            </div>
            <span className="font-bold text-xs text-[#38271C] block truncate">History</span>
            <span className="text-[10px] text-[#806A56] mt-0.5 block truncate">Past dates & PDFs</span>
          </button>

          {/* Action 6: Weekly Report */}
          <button
            onClick={() => onNavigateTab('weekly')}
            className="p-3.5 bg-[#FFF9F1] hover:bg-white border border-[#E6D8C7] rounded-2xl shadow-2xs text-left transition-all group cursor-pointer active:scale-98"
          >
            <div className="w-9 h-9 rounded-xl bg-[#EAF2E9] text-[#668064] flex items-center justify-center mb-2.5 group-hover:scale-105 transition-transform">
              <Calendar className="w-4 h-4" />
            </div>
            <span className="font-bold text-xs text-[#38271C] block truncate">Weekly Report</span>
            <span className="text-[10px] text-[#806A56] mt-0.5 block truncate">Auto matrix & PDF</span>
          </button>

          {/* Action 7: Monthly Report */}
          <button
            onClick={() => onNavigateTab('monthly')}
            className="p-3.5 bg-[#FFF9F1] hover:bg-white border border-[#E6D8C7] rounded-2xl shadow-2xs text-left transition-all group cursor-pointer active:scale-98"
          >
            <div className="w-9 h-9 rounded-xl bg-[#F0F5FA] text-[#2B6CB0] flex items-center justify-center mb-2.5 group-hover:scale-105 transition-transform">
              <FileSpreadsheet className="w-4 h-4" />
            </div>
            <span className="font-bold text-xs text-[#38271C] block truncate">Monthly Report</span>
            <span className="text-[10px] text-[#806A56] mt-0.5 block truncate">Full month & PDF</span>
          </button>

          {/* Action 8: Assign Attendance Assistant */}
          {onOpenAssignAssistant && (
            <button
              onClick={onOpenAssignAssistant}
              className="p-3.5 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] border border-[#493222] rounded-2xl shadow-2xs text-left transition-all group cursor-pointer active:scale-98 col-span-2 sm:col-span-1"
            >
              <div className="w-9 h-9 rounded-xl bg-amber-400 text-amber-950 flex items-center justify-center mb-2.5 group-hover:scale-105 transition-transform">
                <CheckCircle2 className="w-4 h-4" />
              </div>
              <span className="font-bold text-xs text-[#FFF9F1] block truncate">Assign Assistant</span>
              <span className="text-[10px] text-amber-300 font-semibold mt-0.5 block truncate">Delegate attendance</span>
            </button>
          )}
        </div>
      </div>

      {/* 4 & 5. Upcoming Class + Recent Attendance Activity (side-by-side on desktop) */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
        {nextClass && (
          <div className="lg:col-span-5 p-4 sm:p-5 bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl shadow-2xs space-y-3">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[10px] font-bold text-[#806A56] uppercase tracking-wider flex items-center gap-1.5">
                <Clock className="w-3.5 h-3.5" /> Next Scheduled Class Today
              </span>
              {nextClass.startsIn && nextClass.startTime && nextClass.endTime ? (
                <LiveClassStartsInTag
                  startTime={nextClass.startTime}
                  endTime={nextClass.endTime}
                  fallbackFormatted={nextClass.startsIn}
                />
              ) : nextClass.startsIn ? (
                <span className="px-2 py-0.5 bg-[#668064] text-white text-[10px] font-bold rounded-full">
                  Starts in {nextClass.startsIn}
                </span>
              ) : null}
            </div>

            <div className="flex flex-col sm:flex-row lg:flex-col xl:flex-row xl:items-center justify-between gap-3">
              <div className="min-w-0">
                <h3 className="font-bold text-sm text-[#38271C] truncate">{nextClass.subjectName}</h3>
                <p className="text-xs text-[#806A56] mt-0.5">
                  Instructor: <strong className="text-[#38271C]">{nextClass.teacher}</strong> · {nextClass.room}
                </p>
                <p className="text-[11px] text-[#806A56] font-mono mt-0.5">{nextClass.time}</p>
              </div>

              <button
                onClick={() => onNotifyTeacherClick(nextClass)}
                className="px-3.5 py-2 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] rounded-xl text-xs font-bold transition-colors flex items-center justify-center gap-1.5 shadow-xs cursor-pointer active:scale-95 shrink-0"
              >
                <BellRing className="w-3.5 h-3.5" />
                <span>Notify Teacher</span>
              </button>
            </div>
          </div>
        )}

        {/* 5. Recent Attendance Sessions Activity */}
        <div
          className={`${
            nextClass ? 'lg:col-span-7' : 'lg:col-span-12'
          } p-4 sm:p-5 bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl shadow-2xs space-y-3`}
        >
        <div className="flex items-center justify-between">
          <span className="text-[11px] font-bold text-[#806A56] uppercase tracking-wider">
            Recent Attendance Activity
          </span>
          <button
            onClick={() => onNavigateTab('history')}
            className="text-xs font-semibold text-[#493222] hover:underline flex items-center gap-1"
          >
            <span>View All</span>
            <ChevronRight className="w-3.5 h-3.5" />
          </button>
        </div>

        {recentSessions.length === 0 ? (
          <div className="py-6 text-center text-xs text-[#806A56] bg-white rounded-xl border border-[#E6D8C7]">
            <FileSpreadsheet className="w-7 h-7 mx-auto mb-1 text-[#806A56]/60" />
            <p className="font-semibold text-[#38271C]">No attendance recorded yet</p>
            <p className="text-[11px] text-[#806A56] mt-0.5">
              Click &quot;Mark Attendance&quot; to record today&apos;s whole-class session.
            </p>
          </div>
        ) : (
          <div className="divide-y divide-[#E6D8C7] bg-white rounded-xl border border-[#E6D8C7] overflow-hidden">
            {recentSessions.slice(0, 3).map((s) => {
              const scoped = getScopedTrackSummary(s);
              return (
              <div key={s.id} className="p-3 flex items-center justify-between hover:bg-[#F8F0E5] transition-colors">
                <div className="flex items-center gap-3">
                  <div className="w-8 h-8 rounded-lg bg-[#EFE3D3] text-[#493222] flex items-center justify-center font-bold text-xs">
                    {s.dayOfWeek}
                  </div>
                  <div>
                    <div className="flex items-center gap-2">
                      <span className="font-bold text-xs text-[#38271C]">{s.displayDate}</span>
                      <span className="px-1.5 py-0.2 bg-[#EAF2E9] text-[#668064] text-[9px] font-bold rounded tabular-nums">
                        {scoped.finalized ? `${scoped.attendancePercentage}%` : 'Pending'}
                      </span>
                    </div>
                    <span className="text-[11px] text-[#806A56]">
                      {scoped.finalized
                        ? `${scoped.presentCount} Present · ${scoped.absentCount} Absent (${groupLabel})`
                        : `${groupLabel} track not finalized yet`}
                    </span>
                  </div>
                </div>

                <button
                  type="button"
                  disabled={!scoped.finalized}
                  onClick={() => {
                    if (!scoped.finalized) return;
                    downloadAttendancePDF(s, { representativeMode, genderScope: resolvedGenderScope });
                  }}
                  className={`p-1.5 rounded-lg transition-colors ${
                    scoped.finalized
                      ? 'text-[#493222] hover:bg-[#EFE3D3] cursor-pointer'
                      : 'text-[#806A56]/40 cursor-not-allowed'
                  }`}
                  title={scoped.finalized ? 'Download Attendance PDF' : 'Available once finalized'}
                >
                  <FileDown className="w-4 h-4" />
                </button>
              </div>
              );
            })}
          </div>
        )}
        </div>
      </div>
    </div>
  );
};
