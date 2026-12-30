import React, { useState, useMemo } from 'react';
import { Calendar, FileDown, ArrowLeft, Check, X, ShieldCheck, RefreshCw } from 'lucide-react';
import { ClassStudentItem } from '../../data/classRosterData';
import { RepresentativeRoleType, StudentGender } from '../../data/adminData';
import { AttendanceSession } from '../../lib/attendanceService';
import { generateWeeklyAttendancePDF } from '../../lib/pdfReportService';
import { getKarachiDateTime } from '../../lib/scheduleEngine';

interface CRWeeklyReportViewProps {
  assignedClass: string;
  roster: ClassStudentItem[];
  sessions: AttendanceSession[];
  representativeMode?: RepresentativeRoleType;
  genderScope?: StudentGender;
  onBackToDashboard: () => void;
  onRefresh?: () => void;
  isRefreshing?: boolean;
}

export const CRWeeklyReportView: React.FC<CRWeeklyReportViewProps> = ({
  assignedClass,
  roster,
  sessions,
  representativeMode = 'cr',
  genderScope,
  onBackToDashboard,
  onRefresh,
  isRefreshing = false,
}) => {
  const isGR = representativeMode === 'gr';
  const resolvedGenderScope: StudentGender = genderScope || (isGR ? 'female' : 'male');
  const groupLabel = isGR ? 'Girls' : 'Boys';
  const isTrackFinalized = (s: AttendanceSession) =>
    resolvedGenderScope === 'female'
      ? Boolean(s.femaleTrack?.finalized)
      : Boolean(s.maleTrack?.finalized || (!s.femaleTrack && s.finalized));
  // Helper to get Monday of current week anchored at noon UTC for Asia/Karachi date
  const getMondayOfCurrentWeek = () => {
    const k = getKarachiDateTime();
    const [y, m, dayNum] = k.dateString.split('-').map((n) => parseInt(n, 10));
    const anchor = new Date(Date.UTC(y, (m || 1) - 1, dayNum || 1, 12, 0, 0));
    const dow = anchor.getUTCDay();
    const distanceToMonday = (dow + 6) % 7;
    return new Date(anchor.getTime() - distanceToMonday * 24 * 60 * 60 * 1000);
  };

  const [currentWeekStart, setCurrentWeekStart] = useState<Date>(() => getMondayOfCurrentWeek());

  // Compute 7 days of the week starting from currentWeekStart in Asia/Karachi
  const weekDays = useMemo(() => {
    const days: { dateStr: string; display: string; dayName: string; dateObj: Date }[] = [];
    for (let i = 0; i < 7; i++) {
      const d = new Date(currentWeekStart.getTime() + i * 24 * 60 * 60 * 1000);
      const karachiD = getKarachiDateTime(d);
      const dateStr = karachiD.dateString;
      const display = d.toLocaleDateString('en-US', {
        month: 'short',
        day: 'numeric',
        timeZone: 'Asia/Karachi',
      });
      const dayName = d.toLocaleDateString('en-US', {
        weekday: 'short',
        timeZone: 'Asia/Karachi',
      });
      days.push({ dateStr, display, dayName, dateObj: d });
    }
    return days;
  }, [currentWeekStart]);

  const weekStartDateStr = weekDays[0].display;
  const weekEndDateStr = weekDays[6].display;
  const yearStr = weekDays[0].dateStr.slice(0, 4);

  // Filter sessions occurring within this week for the active gender track
  const weekSessions = useMemo(() => {
    const dateSet = new Set(weekDays.map((d) => d.dateStr));
    return sessions.filter((s) => dateSet.has(s.date) && isTrackFinalized(s));
  }, [sessions, weekDays, resolvedGenderScope]);

  const handlePrevWeek = () => {
    setCurrentWeekStart((prev) => new Date(prev.getTime() - 7 * 24 * 60 * 60 * 1000));
  };

  const handleNextWeek = () => {
    setCurrentWeekStart((prev) => new Date(prev.getTime() + 7 * 24 * 60 * 60 * 1000));
  };

  const handleExportPDF = () => {
    if (weekSessions.length === 0) return;
    generateWeeklyAttendancePDF(
      assignedClass,
      weekStartDateStr,
      weekEndDateStr,
      String(yearStr),
      roster,
      weekSessions,
      { representativeMode, genderScope: resolvedGenderScope }
    );
  };

  return (
    <div className="space-y-4 md:pb-4">
      {/* Top Header */}
      <div className="flex items-center justify-between pt-1">
        <button
          onClick={onBackToDashboard}
          className="flex items-center gap-1.5 text-xs font-semibold text-[#806A56] hover:text-[#38271C] p-1.5 -ml-1 rounded-lg hover:bg-[#F3E9DD] transition-colors cursor-pointer"
        >
          <ArrowLeft className="w-4 h-4" />
          <span>Dashboard</span>
        </button>

        <span className="px-2.5 py-0.5 bg-[#493222] text-[#FFF9F1] text-[10px] font-bold rounded-md">
          {assignedClass}
        </span>
      </div>

      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-[#38271C] tracking-tight">
            Weekly {groupLabel} Attendance Report
          </h1>
          <p className="text-xs text-[#806A56] mt-0.5">
            Automatically aggregated from finalized daily {groupLabel.toLowerCase()} attendance tracks
          </p>
        </div>

        <div className="flex items-center gap-2 self-start sm:self-auto">
          {onRefresh && (
            <button
              type="button"
              disabled={isRefreshing}
              onClick={onRefresh}
              className="px-3 py-2 bg-[#FFF9F1] hover:bg-[#EFE3D3] border border-[#E6D8C7] text-[#493222] text-xs font-bold rounded-xl transition-colors flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
              title="Refresh weekly attendance data"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isRefreshing ? 'animate-spin' : ''}`} />
              <span>{isRefreshing ? 'Refreshing...' : 'Refresh'}</span>
            </button>
          )}
          <button
            type="button"
            disabled={weekSessions.length === 0}
            onClick={handleExportPDF}
            title={
              weekSessions.length === 0
                ? 'No finalized sessions available to export for this week'
                : 'Export Weekly PDF'
            }
            className="px-4 py-2 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] text-xs font-bold rounded-xl shadow-md transition-all flex items-center gap-2 cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
          >
            <FileDown className="w-4 h-4" />
            <span>Export Weekly PDF</span>
          </button>
        </div>
      </div>

      {/* Week Navigation Bar */}
      <div className="p-3 student-card bg-white border border-[#E9E2D9] rounded-2xl flex items-center justify-between">
        <button
          type="button"
          onClick={handlePrevWeek}
          className="px-3 py-1.5 bg-white border border-[#E6D8C7] rounded-xl text-xs font-semibold text-[#38271C] hover:bg-[#F8F0E5] cursor-pointer"
        >
          ← Previous Week
        </button>

        <div className="flex items-center gap-2 text-xs font-bold text-[#38271C]">
          <Calendar className="w-4 h-4 text-[#493222]" />
          <span>{weekStartDateStr} – {weekEndDateStr}, {yearStr}</span>
        </div>

        <button
          type="button"
          onClick={handleNextWeek}
          className="px-3 py-1.5 bg-white border border-[#E6D8C7] rounded-xl text-xs font-semibold text-[#38271C] hover:bg-[#F8F0E5] cursor-pointer"
        >
          Next Week →
        </button>
      </div>

      {/* Weekly Matrix Table */}
      <div className="bg-white border border-[#E6D8C7] rounded-3xl overflow-hidden shadow-2xs">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="bg-[#493222] text-[#FFF9F1]">
                <th className="p-3 font-bold sticky left-0 bg-[#493222] z-10">Student Name</th>
                <th className="p-3 font-bold">Roll No</th>
                {weekDays.map((d) => (
                  <th key={d.dateStr} className="p-3 font-bold text-center whitespace-nowrap">
                    <div>{d.dayName}</div>
                    <div className="text-[10px] font-normal text-[#E6D8C7]">{d.display}</div>
                  </th>
                ))}
                <th className="p-3 font-bold text-center">Present</th>
                <th className="p-3 font-bold text-center">Absent</th>
                <th className="p-3 font-bold text-center">Rate</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#E6D8C7] text-[#38271C]">
              {roster.map((st) => {
                let studentPresent = 0;
                let studentAbsent = 0;

                const dayStatuses = weekDays.map((d) => {
                  const sess = weekSessions.find((s) => s.date === d.dateStr);
                  if (!sess || !isTrackFinalized(sess)) {
                    return { type: 'not_recorded', label: '—' };
                  }
                  const rec =
                    sess.records?.[st.rollNumber] ||
                    Object.values(sess.records || {}).find(
                      (r) =>
                        (st.uid && r.studentUid === st.uid) ||
                        (st.id && r.studentId === st.id) ||
                        r.rollNumber === st.rollNumber
                    );
                  if (!rec || rec.status === 'unmarked') {
                    return { type: 'unmarked', label: '•' };
                  }
                  if (rec.status === 'present') {
                    studentPresent++;
                    return { type: 'present', label: '✓' };
                  }
                  studentAbsent++;
                  return { type: 'absent', label: '✕' };
                });

                const markedTotal = studentPresent + studentAbsent;
                const rate = markedTotal > 0 ? Math.round((studentPresent / markedTotal) * 100) : null;

                return (
                  <tr key={st.id} className="hover:bg-[#F8F0E5]/50 transition-colors">
                    <td className="p-3 font-bold sticky left-0 bg-white z-10 whitespace-nowrap shadow-xs">
                      {st.name}
                    </td>
                    <td className="p-3 font-mono text-[11px] text-[#806A56] whitespace-nowrap">
                      {st.rollNumber}
                    </td>
                    {dayStatuses.map((ds, idx) => (
                      <td key={idx} className="p-3 text-center whitespace-nowrap font-bold">
                        {ds.type === 'present' && (
                          <span className="inline-flex items-center justify-center w-6 h-6 rounded-lg bg-[#EAF2E9] text-[#668064]">
                            ✓
                          </span>
                        )}
                        {ds.type === 'absent' && (
                          <span className="inline-flex items-center justify-center w-6 h-6 rounded-lg bg-[#FDE8E4] text-[#C84B31]">
                            ✕
                          </span>
                        )}
                        {ds.type === 'unmarked' && (
                          <span
                            className="inline-flex items-center justify-center w-6 h-6 rounded-lg bg-[#FFF3CD]/80 text-[#856404] text-[10px]"
                            title="Unmarked"
                          >
                            •
                          </span>
                        )}
                        {ds.type === 'not_recorded' && (
                          <span className="text-[#806A56]/50 font-normal">—</span>
                        )}
                      </td>
                    ))}
                    <td className="p-3 text-center font-bold text-[#668064]">{studentPresent}</td>
                    <td className="p-3 text-center font-bold text-[#C84B31]">{studentAbsent}</td>
                    <td className="p-3 text-center font-extrabold text-[#493222]">
                      {rate === null ? '—' : `${rate}%`}
                    </td>
                  </tr>
                );
              })}
              {roster.length === 0 && (
                <tr>
                  <td colSpan={12} className="p-8 text-center text-xs text-[#806A56]">
                    No {isGR ? 'female' : 'male'} students enrolled in {assignedClass}.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};
