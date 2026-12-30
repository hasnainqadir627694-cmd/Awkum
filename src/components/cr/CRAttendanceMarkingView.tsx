import React, { useState, useEffect } from 'react';
import {
  CalendarCheck,
  Search,
  Check,
  X,
  AlertCircle,
  FileDown,
  ArrowLeft,
  CheckCircle2,
  Calendar,
  HelpCircle,
  RotateCcw,
  FileSpreadsheet,
  MessageCircle,
} from 'lucide-react';
import { ClassStudentItem } from '../../data/classRosterData';
import { AdminUser, RepresentativeRoleType, StudentGender, normalizeStudentGender } from '../../data/adminData';
import { UserAvatar } from '../common/UserAvatar';
import {
  AttendanceSession,
  getDailyAttendanceSession,
  saveDailyAttendanceSession,
  formatDateKey,
  StudentAttendanceRecord,
  getSubjectSessionKey,
} from '../../lib/attendanceService';
import { formatDisplayDateFromIso } from '../../lib/smartAttendancePolicy';
import { getWeekdayForDateString, WEEKDAY_FULL_NAMES } from '../../lib/scheduleEngine';
import { downloadAttendancePDF, markReportGenerated } from '../../lib/pdfReportService';
import { shareAttendanceOnWhatsApp } from '../../lib/attendanceImageService';
import { CRAttendanceCorrectionModal } from './CRAttendanceCorrectionModal';
import { CRPdfModal } from './CRPdfModal';

interface CRAttendanceMarkingViewProps {
  assignedClass: string;
  crUser: {
    id: string;
    uid?: string;
    name: string;
    email: string;
    classId?: string;
    className?: string;
    sectionId?: string;
    sectionName?: string;
  };
  viewer?: AdminUser;
  roster: ClassStudentItem[];
  todaySubjectSessions?: AttendanceSession[];
  preselectedSession?: AttendanceSession | null;
  representativeMode?: RepresentativeRoleType;
  genderScope?: StudentGender;
  onSelectSubjectSession?: (session: AttendanceSession) => void;
  onBackToDashboard: () => void;
  onGoToHistory?: () => void;
  onAttendanceFinalized: (session: AttendanceSession) => void;
}

export const CRAttendanceMarkingView: React.FC<CRAttendanceMarkingViewProps> = ({
  assignedClass,
  crUser,
  viewer,
  roster,
  todaySubjectSessions = [],
  preselectedSession = null,
  representativeMode = 'cr',
  genderScope,
  onSelectSubjectSession,
  onBackToDashboard,
  onGoToHistory,
  onAttendanceFinalized,
}) => {
  const isGR = representativeMode === 'gr';
  const resolvedGenderScope: StudentGender = genderScope || (isGR ? 'female' : 'male');
  const repShort = isGR ? 'GR' : 'CR';
  const groupLabel = isGR ? 'Girls' : 'Boys';
  const isTrackFinalized = (sess: AttendanceSession | null | undefined): boolean => {
    if (!sess) return false;
    const track = resolvedGenderScope === 'female' ? sess.femaleTrack : sess.maleTrack;
    if (track) return Boolean(track.finalized);
    return !isGR && Boolean(sess.finalized && !sess.femaleTrack);
  };
  const [selectedDate, setSelectedDate] = useState<string>(formatDateKey());
  const [activeSession, setActiveSession] = useState<AttendanceSession | null>(
    preselectedSession || (todaySubjectSessions.length > 0 ? todaySubjectSessions[0] : null)
  );
  const [existingSession, setExistingSession] = useState<AttendanceSession | null>(null);
  const [isLoadingSession, setIsLoadingSession] = useState(false);

  // Sync activeSession if preselectedSession changes from parent
  useEffect(() => {
    if (preselectedSession) {
      setActiveSession(preselectedSession);
      if (preselectedSession.date) {
        setSelectedDate(preselectedSession.date);
      }
    } else if (!activeSession && todaySubjectSessions.length > 0) {
      setActiveSession(todaySubjectSessions[0]);
    }
  }, [preselectedSession, todaySubjectSessions]);

  // Student status map: rollNumber -> 'present' | 'absent' (absence of key = 'unmarked')
  const [attendanceMap, setAttendanceMap] = useState<Record<string, 'present' | 'absent'>>({});
  const [searchQuery, setSearchQuery] = useState('');
  const [filterMode, setFilterMode] = useState<'all' | 'unmarked' | 'present' | 'absent'>('all');

  // Review & Confirmation Modal
  const [showReviewModal, setShowReviewModal] = useState(false);
  const [acknowledgeUnmarked, setAcknowledgeUnmarked] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [whatsappFeedback, setWhatsappFeedback] = useState<string | null>(null);

  // Success Modal & PDF Modal
  const [savedSession, setSavedSession] = useState<AttendanceSession | null>(null);
  const [showSuccessModal, setShowSuccessModal] = useState(false);
  const [previewingPdfSession, setPreviewingPdfSession] = useState<AttendanceSession | null>(null);

  // Correction Workflow Modal
  const [showCorrectionModal, setShowCorrectionModal] = useState(false);

  // Check if session exists whenever selectedDate, assignedClass, or activeSession changes
  useEffect(() => {
    let isMounted = true;
    setIsLoadingSession(true);
    setSaveError(null);

    getDailyAttendanceSession(
      assignedClass,
      selectedDate,
      activeSession?.subjectId,
      activeSession?.startTime
    ).then((sess) => {
      if (!isMounted) return;
      setIsLoadingSession(false);
      setExistingSession(sess);

      if (sess) {
        // Hydrate explicit present/absent marks for this gender track (unmarked rows remain unselected)
        const map: Record<string, 'present' | 'absent'> = {};
        Object.values(sess.records || {}).forEach((r) => {
          if (
            normalizeStudentGender(r.gender, 'male') === resolvedGenderScope &&
            (r.status === 'present' || r.status === 'absent')
          ) {
            map[r.rollNumber] = r.status;
          }
        });
        setAttendanceMap(map);
      } else {
        // Default all records to Unmarked until explicitly checked
        setAttendanceMap({});
      }
    });

    return () => {
      isMounted = false;
    };
  }, [assignedClass, selectedDate, activeSession?.subjectId, activeSession?.startTime, roster, resolvedGenderScope]);

  const currentTrackFinalized = isTrackFinalized(existingSession);

  // Derived counts — preserve 3 distinct states: Present, Absent, Unmarked
  const totalEnrolled = roster.length;
  const presentCount = roster.filter((st) => attendanceMap[st.rollNumber] === 'present').length;
  const absentCount = roster.filter((st) => attendanceMap[st.rollNumber] === 'absent').length;
  const unmarkedCount = Math.max(0, totalEnrolled - presentCount - absentCount);
  const markedCount = presentCount + absentCount;
  const attendanceRate = markedCount > 0 ? Math.round((presentCount / markedCount) * 100) : 0;

  // Filtered roster for search & status filter
  const filteredRoster = roster.filter((st) => {
    const status = attendanceMap[st.rollNumber];
    if (filterMode === 'present' && status !== 'present') return false;
    if (filterMode === 'absent' && status !== 'absent') return false;
    if (filterMode === 'unmarked' && (status === 'present' || status === 'absent')) return false;

    if (searchQuery.trim()) {
      const q = searchQuery.toLowerCase();
      return (
        st.name.toLowerCase().includes(q) ||
        st.rollNumber.toLowerCase().includes(q) ||
        (st.fatherName || '').toLowerCase().includes(q)
      );
    }
    return true;
  });

  const toggleStatus = (rollNumber: string, status: 'present' | 'absent') => {
    if (currentTrackFinalized || isSubmitting) return;
    setAttendanceMap((prev) => {
      const next = { ...prev };
      if (next[rollNumber] === status) {
        // Clicking the active state again resets this student back to Unmarked
        delete next[rollNumber];
      } else {
        next[rollNumber] = status;
      }
      return next;
    });
  };

  const handleMarkAll = (status: 'present' | 'absent' | 'unmarked') => {
    if (currentTrackFinalized || isSubmitting) return;
    if (status === 'unmarked') {
      setAttendanceMap({});
      return;
    }
    const newMap: Record<string, 'present' | 'absent'> = {};
    roster.forEach((st) => {
      newMap[st.rollNumber] = status;
    });
    setAttendanceMap(newMap);
  };

  // Finalize attendance session
  const handleFinalizeAttendance = async () => {
    if (isSubmitting || currentTrackFinalized) return;
    if (markedCount === 0) {
      setSaveError('Please mark at least one student as Present or Absent before finalizing.');
      return;
    }
    if (unmarkedCount > 0 && !acknowledgeUnmarked) {
      setSaveError(`Please confirm keeping ${unmarkedCount} student(s) as Unmarked, or go back and mark them first.`);
      return;
    }

    setIsSubmitting(true);
    setSaveError(null);

    try {
      const weekdayCode = getWeekdayForDateString(selectedDate);
      const dayOfWeek = WEEKDAY_FULL_NAMES[weekdayCode]
        ? WEEKDAY_FULL_NAMES[weekdayCode].slice(0, 3)
        : 'Day';

      const records: Record<string, StudentAttendanceRecord> = {};
      roster.forEach((st) => {
        const mark = attendanceMap[st.rollNumber];
        const status: StudentAttendanceRecord['status'] =
          mark === 'present' ? 'present' : mark === 'absent' ? 'absent' : 'unmarked';
        records[st.rollNumber] = {
          studentId: st.id,
          ...(st.uid ? { studentUid: st.uid } : {}),
          studentName: st.name,
          studentEmail: st.email,
          rollNumber: st.rollNumber,
          gender: st.gender || resolvedGenderScope,
          status,
          notes:
            status === 'present'
              ? 'Attended'
              : status === 'absent'
                ? 'Absent'
                : 'Unmarked',
        };
      });

      const sessionKey = activeSession?.subjectId && activeSession?.startTime
        ? getSubjectSessionKey(assignedClass, selectedDate, activeSession.subjectId, activeSession.startTime)
        : `${assignedClass.replace(/\s+/g, '_')}_${selectedDate}`;

      const resolvedSectionId = viewer?.sectionId || crUser.sectionId || existingSession?.sectionId;
      const resolvedClassName = viewer?.className || crUser.className || existingSession?.className;
      const resolvedSectionName = viewer?.sectionName || crUser.sectionName || existingSession?.sectionName;
      const resolvedAssignedClass = viewer?.assignedClass || assignedClass;
      const resolvedRecordedByUid = viewer?.uid || crUser.uid || crUser.id;

      const newSession: AttendanceSession = {
        id: sessionKey,
        classId: assignedClass,
        assignedClass: resolvedAssignedClass,
        ...(resolvedSectionId ? { sectionId: resolvedSectionId } : {}),
        ...(resolvedClassName ? { className: resolvedClassName } : {}),
        ...(resolvedSectionName ? { sectionName: resolvedSectionName } : {}),
        ...(activeSession?.subjectId ? { subjectId: activeSession.subjectId } : {}),
        ...(activeSession?.subjectName ? { subjectName: activeSession.subjectName } : {}),
        ...(activeSession?.subjectCode ? { subjectCode: activeSession.subjectCode } : {}),
        ...(activeSession?.startTime ? { startTime: activeSession.startTime } : {}),
        ...(activeSession?.endTime ? { endTime: activeSession.endTime } : {}),
        ...((activeSession?.displayTime || activeSession?.startTime)
          ? { displayTime: activeSession?.displayTime || `${activeSession?.startTime} - ${activeSession?.endTime}` }
          : {}),
        ...(activeSession?.teacherName ? { teacherName: activeSession.teacherName } : {}),
        ...(activeSession?.teacherEmail ? { teacherEmail: activeSession.teacherEmail } : {}),
        ...(activeSession?.room ? { room: activeSession.room } : {}),
        ...(activeSession?.occurrenceId ? { occurrenceId: activeSession.occurrenceId } : {}),
        date: selectedDate,
        displayDate: formatDisplayDateFromIso(selectedDate),
        dayOfWeek,
        recordedByUid: resolvedRecordedByUid,
        recordedByName: crUser.name,
        recordedByEmail: crUser.email,
        totalEnrolled,
        presentCount,
        absentCount,
        unmarkedCount,
        attendancePercentage: attendanceRate,
        status: 'done',
        finalized: true,
        finalizedAt: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
        records,
        pdfReportStatus: 'generated',
        pdfGeneratedAt: new Date().toISOString(),
      };

      const result = await saveDailyAttendanceSession(newSession, false, undefined, {
        genderScope: resolvedGenderScope,
        representativeRole: representativeMode,
      });

      if (!result.success) {
        setSaveError(result.error || 'Failed to save attendance record.');
        setIsSubmitting(false);
        return;
      }

      setSavedSession(result.session);
      setExistingSession(result.session);
      setShowReviewModal(false);
      setAcknowledgeUnmarked(false);
      setWhatsappFeedback(null);
      setShowSuccessModal(true);
      onAttendanceFinalized(result.session);
      markReportGenerated(result.session);
    } catch (err: any) {
      setSaveError(err?.message || 'A network error occurred while finalizing attendance.');
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className="space-y-4 md:pb-4">
      {/* 1. Header with back navigation */}
      <div className="flex items-center justify-between pt-1">
        <button
          onClick={onBackToDashboard}
          className="flex items-center gap-1.5 text-xs font-semibold text-[#806A56] hover:text-[#38271C] p-1.5 -ml-1 rounded-lg hover:bg-[#F3E9DD] transition-colors cursor-pointer"
        >
          <ArrowLeft className="w-4 h-4" />
          <span>Dashboard</span>
        </button>

        <div className="flex items-center gap-1.5">
          <span className="px-2.5 py-0.5 bg-[#EAF2E9] text-[#4E694C] border border-[#C5DEC3] text-[10px] font-bold rounded-md">
            {groupLabel} Attendance · {repShort}
          </span>
          <span className="px-2.5 py-0.5 bg-[#493222] text-[#FFF9F1] text-[10px] font-bold rounded-md">
            {assignedClass}
          </span>
        </div>
      </div>

      <div>
        <h1 className="text-xl font-bold text-[#38271C] tracking-tight">
          {activeSession?.subjectName
            ? `Mark ${groupLabel} Attendance: ${activeSession.subjectName}`
            : `Mark ${groupLabel} Attendance`}
        </h1>
        <p className="text-xs text-[#806A56] mt-0.5">
          {activeSession?.subjectName
            ? `${groupLabel}-only track for ${activeSession.subjectCode || 'Course'} · ${activeSession.displayTime || (activeSession.startTime ? `${activeSession.startTime} - ${activeSession.endTime}` : 'Scheduled Class')}`
            : `Strict ${groupLabel.toLowerCase()}-only attendance track for ${assignedClass}. ${isGR ? 'CR' : 'GR'} records merge independently into the same daily session.`}
        </p>
      </div>

      {/* 1.5 Today's Scheduled Subject Sessions Selector */}
      {todaySubjectSessions.length > 0 && (
        <div className="p-3 student-card bg-white border border-[#E9E2D9] rounded-3xl space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-bold text-[#806A56] uppercase tracking-wider">
              Today's Scheduled Classes ({assignedClass})
            </span>
            <span className="text-[10px] font-semibold text-[#806A56]">
              {todaySubjectSessions.length} Classes Today
            </span>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
            {todaySubjectSessions.map((sess) => {
              const isSelected =
                activeSession?.subjectId === sess.subjectId &&
                activeSession?.startTime === sess.startTime;
              const isDone = isTrackFinalized(sess);
              const isPending = !isDone && (sess.status === 'pending' || sess.status === 'done');

              return (
                <button
                  key={sess.id}
                  type="button"
                  onClick={() => {
                    setActiveSession(sess);
                    onSelectSubjectSession?.(sess);
                  }}
                  className={`p-3 rounded-2xl border text-left transition-all cursor-pointer ${
                    isSelected
                      ? 'bg-[#493222] text-[#FFF9F1] border-[#38271C] shadow-sm'
                      : 'bg-white hover:bg-[#F8F0E5] text-[#38271C] border-[#E6D8C7]'
                  }`}
                >
                  <div className="flex items-center justify-between gap-1.5 mb-1">
                    <span
                      className={`text-[9px] font-bold uppercase tracking-wider px-1.5 py-0.5 rounded ${
                        isSelected
                          ? 'bg-[#FFF9F1]/20 text-amber-200'
                          : 'bg-[#EFE3D3] text-[#493222]'
                      }`}
                    >
                      {sess.subjectCode || 'CLASS'}
                    </span>
                    <span
                      className={`text-[9px] font-bold px-2 py-0.5 rounded-full ${
                        isDone
                          ? isSelected
                            ? 'bg-emerald-400/30 text-emerald-200'
                            : 'bg-[#EAF2E9] text-[#668064]'
                          : isPending
                          ? isSelected
                            ? 'bg-amber-400/30 text-amber-200 animate-pulse'
                            : 'bg-amber-100 text-amber-800'
                          : isSelected
                          ? 'bg-white/20 text-[#FFF9F1]'
                          : 'bg-slate-100 text-slate-600'
                      }`}
                    >
                      {isDone ? 'Finalized' : isPending ? 'Pending' : 'Upcoming'}
                    </span>
                  </div>

                  <h4 className="font-bold text-xs truncate">
                    {sess.subjectName}
                  </h4>
                  <div
                    className={`flex items-center justify-between text-[10px] mt-1 ${
                      isSelected ? 'text-[#FFF9F1]/80' : 'text-[#806A56]'
                    }`}
                  >
                    <span>{sess.displayTime || (sess.startTime ? `${sess.startTime} - ${sess.endTime}` : 'Session')}</span>
                    <span>{sess.room || 'Room'}</span>
                  </div>
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* 2. Date Selection & Status Banner */}
      <div className="p-4 student-card bg-white border border-[#E9E2D9] rounded-3xl shadow-2xs space-y-3">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <Calendar className="w-4 h-4 text-[#493222]" />
            <span className="text-xs font-bold text-[#38271C]">Date:</span>
            <input
              type="date"
              value={selectedDate}
              onChange={(e) => setSelectedDate(e.target.value)}
              className="px-3 py-1.5 bg-white border border-[#D8C7B4] rounded-xl text-xs font-semibold text-[#38271C] focus:outline-none focus:ring-2 focus:ring-[#493222]"
            />
          </div>

          {/* Existing record status indicator */}
          {currentTrackFinalized && existingSession && (
            <div className="flex items-center gap-2 self-start sm:self-auto">
              <span className="px-2.5 py-1 bg-[#EAF2E9] text-[#668064] text-[10px] font-bold rounded-full flex items-center gap-1">
                <Check className="w-3 h-3" /> {groupLabel} Track Finalized
              </span>
              <button
                type="button"
                onClick={() => setShowCorrectionModal(true)}
                className="px-3 py-1 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] text-[11px] font-bold rounded-xl transition-colors cursor-pointer shadow-2xs"
              >
                Amend / Correct
              </button>
            </div>
          )}
        </div>

        {/* Existing Session Alert */}
        {currentTrackFinalized && existingSession && (
          <div className="p-3 bg-[#EAF2E9]/60 border border-[#C5DEC3] rounded-2xl flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs text-[#668064]">
            <div className="flex items-center gap-2">
              <CheckCircle2 className="w-4 h-4 shrink-0" />
              <span>
                {groupLabel} attendance for <strong>{existingSession.subjectName || existingSession.classId}</strong> ({existingSession.displayDate}) is locked &amp; archived.
              </span>
            </div>
            <div className="flex items-center gap-1.5 self-end sm:self-auto">
              <button
                type="button"
                onClick={() => setPreviewingPdfSession(existingSession)}
                className="px-2.5 py-1 bg-white border border-[#C5DEC3] rounded-lg font-bold text-[11px] text-[#493222] hover:bg-[#F8F0E5] flex items-center gap-1 cursor-pointer"
              >
                <span>View Report</span>
              </button>
              <button
                type="button"
                onClick={() => downloadAttendancePDF(existingSession, { representativeMode, genderScope: resolvedGenderScope })}
                className="px-2.5 py-1 bg-[#493222] text-[#FFF9F1] rounded-lg font-bold text-[11px] hover:bg-[#38271C] flex items-center gap-1 cursor-pointer"
              >
                <FileDown className="w-3.5 h-3.5" />
                <span>Download Subject PDF</span>
              </button>
            </div>
          </div>
        )}
      </div>

      {/* 3. Live Metrics Row */}
      <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
        <div className="p-3 student-card bg-white border border-[#E9E2D9] rounded-2xl text-center">
          <span className="text-[10px] font-bold text-[#806A56] uppercase block">Total</span>
          <span className="text-lg font-bold text-[#38271C]">{totalEnrolled}</span>
        </div>
        <div className="p-3 bg-[#EAF2E9] border border-[#C5DEC3] rounded-2xl text-center">
          <span className="text-[10px] font-bold text-[#668064] uppercase block">Present</span>
          <span className="text-lg font-bold text-[#668064]">{presentCount}</span>
        </div>
        <div className="p-3 bg-[#FDE8E4] border border-[#F5C2B8] rounded-2xl text-center">
          <span className="text-[10px] font-bold text-[#C84B31] uppercase block">Absent</span>
          <span className="text-lg font-bold text-[#C84B31]">{absentCount}</span>
        </div>
        <div className="p-3 bg-[#FFF3CD]/60 border border-[#F0D597] rounded-2xl text-center">
          <span className="text-[10px] font-bold text-[#856404] uppercase block">Unmarked</span>
          <span className="text-lg font-bold text-[#856404]">{unmarkedCount}</span>
        </div>
        <div className="col-span-2 sm:col-span-1 p-3 bg-[#EFE3D3] border border-[#D8C7B4] rounded-2xl text-center">
          <span className="text-[10px] font-bold text-[#493222] uppercase block">Rate (Marked)</span>
          <span className="text-lg font-bold text-[#493222]">{markedCount > 0 ? `${attendanceRate}%` : '—'}</span>
        </div>
      </div>

      {/* 4. Search, Filter & Fast Actions Bar */}
      <div className="flex flex-col gap-3 student-card bg-white p-3 rounded-2xl border border-[#E9E2D9]">
        <div className="flex flex-col sm:flex-row items-center justify-between gap-3">
          <div className="relative w-full sm:w-72">
            <Search className="w-4 h-4 text-[#806A56] absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search student or roll number..."
              className="w-full pl-9 pr-3 py-1.5 bg-white border border-[#D8C7B4] rounded-xl text-xs text-[#38271C] placeholder-[#806A56]/60 focus:outline-none focus:ring-2 focus:ring-[#493222]"
            />
          </div>

          {/* Quick Marking Buttons */}
          {!currentTrackFinalized && (
            <div className="flex flex-wrap items-center gap-2 w-full sm:w-auto justify-end">
              <button
                type="button"
                disabled={isSubmitting}
                onClick={() => handleMarkAll('present')}
                className="px-3 py-1.5 bg-[#EAF2E9] hover:bg-[#D9EADB] text-[#668064] text-xs font-bold rounded-xl transition-colors cursor-pointer disabled:opacity-50"
              >
                Mark All Present
              </button>
              <button
                type="button"
                disabled={isSubmitting}
                onClick={() => handleMarkAll('absent')}
                className="px-3 py-1.5 bg-[#FDE8E4] hover:bg-[#FCD3CB] text-[#C84B31] text-xs font-bold rounded-xl transition-colors cursor-pointer disabled:opacity-50"
              >
                Mark All Absent
              </button>
              <button
                type="button"
                disabled={isSubmitting}
                onClick={() => handleMarkAll('unmarked')}
                className="px-3 py-1.5 bg-white hover:bg-[#F3E9DD] border border-[#E6D8C7] text-[#806A56] text-xs font-bold rounded-xl transition-colors cursor-pointer flex items-center gap-1 disabled:opacity-50"
              >
                <RotateCcw className="w-3 h-3" />
                <span>Clear All</span>
              </button>
            </div>
          )}
        </div>

        {/* 3-State Filter Tabs */}
        <div className="flex flex-wrap items-center gap-1.5">
          {(
            [
              { id: 'all', label: `All (${totalEnrolled})` },
              { id: 'unmarked', label: `Unmarked (${unmarkedCount})` },
              { id: 'present', label: `Present (${presentCount})` },
              { id: 'absent', label: `Absent (${absentCount})` },
            ] as const
          ).map((f) => (
            <button
              key={f.id}
              type="button"
              onClick={() => setFilterMode(f.id)}
              className={`px-2.5 py-1 rounded-lg text-[11px] font-bold transition-colors cursor-pointer ${
                filterMode === f.id
                  ? 'bg-[#493222] text-[#FFF9F1]'
                  : 'bg-white border border-[#E6D8C7] text-[#806A56] hover:bg-[#F8F0E5]'
              }`}
            >
              {f.label}
            </button>
          ))}
        </div>
      </div>

      {/* 5. Student Roster Table */}
      <div className="bg-white border border-[#E6D8C7] rounded-3xl overflow-hidden shadow-2xs">
        {roster.length === 0 ? (
          <div className="p-8 text-center text-xs text-[#806A56] space-y-1.5">
            <p className="font-bold text-sm text-[#38271C]">
              No {resolvedGenderScope === 'female' ? 'female' : 'male'} students are registered in this section yet.
            </p>
            <p className="text-[11px] text-[#806A56]">
              Once {resolvedGenderScope === 'female' ? 'female' : 'male'} students are enrolled into {assignedClass}, they will appear here automatically for {repShort} attendance marking.
            </p>
          </div>
        ) : filteredRoster.length === 0 ? (
          <div className="p-8 text-center text-xs text-[#806A56]">
            No enrolled students match your search filter.
          </div>
        ) : (
          <div className="grid grid-cols-1 xl:grid-cols-2 divide-y xl:divide-y-0 xl:gap-px xl:bg-[#E6D8C7]">
          {filteredRoster.map((st, index) => {
            const isPresent = attendanceMap[st.rollNumber] === 'present';
            const isAbsent = attendanceMap[st.rollNumber] === 'absent';
            return (
              <div
                key={st.id}
                className="p-3.5 bg-white flex items-center justify-between gap-3 hover:bg-[#F8F0E5]/50 transition-colors"
              >
                <div className="flex items-center gap-2.5 min-w-0">
                  <span className="w-5 text-[11px] font-bold text-[#806A56] text-center shrink-0">
                    {index + 1}
                  </span>
                  <UserAvatar
                    name={st.name}
                    target={{
                      uid: st.uid,
                      id: st.id,
                      email: st.email,
                      assignedClass: st.class || assignedClass,
                      profileImage: st.profileImage ?? null,
                    }}
                    viewer={viewer}
                    portalContext="cr_portal"
                    fallbackAvatarUrl={st.avatarUrl}
                    size="sm"
                    shape="circle"
                    tone="warm"
                  />
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span className="font-bold text-xs text-[#38271C] truncate">{st.name}</span>
                      <span className="font-mono text-[10px] font-bold px-1.5 py-0.2 bg-[#EFE3D3] text-[#493222] rounded shrink-0">
                        {st.rollNumber}
                      </span>
                    </div>
                    <span className="text-[11px] text-[#806A56] block truncate">
                      S/D of {st.fatherName}
                    </span>
                  </div>
                </div>

                {/* Touch-Friendly Present/Absent Toggle */}
                <div className="flex items-center gap-1.5 shrink-0">
                  {!isPresent && !isAbsent && (
                    <span className="hidden sm:inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-[#FFF3CD]/70 text-[#856404] text-[10px] font-bold">
                      <HelpCircle className="w-3 h-3" />
                      Unmarked
                    </span>
                  )}
                  <button
                    type="button"
                    disabled={currentTrackFinalized || isSubmitting}
                    onClick={() => toggleStatus(st.rollNumber, 'present')}
                    className={`px-3 py-1.5 rounded-xl text-xs font-bold transition-all flex items-center gap-1 cursor-pointer disabled:opacity-80 ${
                      isPresent
                        ? 'bg-[#668064] text-white shadow-xs'
                        : 'bg-[#F8F0E5] text-[#806A56] hover:bg-[#EFE3D3]'
                    }`}
                  >
                    <Check className="w-3.5 h-3.5" />
                    <span>Present</span>
                  </button>

                  <button
                    type="button"
                    disabled={currentTrackFinalized || isSubmitting}
                    onClick={() => toggleStatus(st.rollNumber, 'absent')}
                    className={`px-3 py-1.5 rounded-xl text-xs font-bold transition-all flex items-center gap-1 cursor-pointer disabled:opacity-80 ${
                      isAbsent
                        ? 'bg-[#C84B31] text-white shadow-xs'
                        : 'bg-[#F8F0E5] text-[#806A56] hover:bg-[#EFE3D3]'
                    }`}
                  >
                    <X className="w-3.5 h-3.5" />
                    <span>Absent</span>
                  </button>
                </div>
              </div>
            );
          })}
          </div>
        )}
      </div>

      {/* 6. Bottom Sticky Finalize Bar */}
      {!currentTrackFinalized && roster.length > 0 && (
        <div className="sticky bottom-[calc(4.75rem+env(safe-area-inset-bottom))] md:bottom-4 z-20 p-3 sm:p-4 bg-[#FFF9F1]/95 backdrop-blur-md border border-[#E6D8C7] rounded-2xl shadow-xl flex items-center justify-between gap-3">
          <div>
            <span className="text-xs font-bold text-[#38271C] block">
              {presentCount} Present · {absentCount} Absent{unmarkedCount > 0 ? ` · ${unmarkedCount} Unmarked` : ''} ({groupLabel})
            </span>
            <span className="text-[11px] text-[#806A56]">
              {markedCount > 0 ? `${attendanceRate}% ${groupLabel} Rate (${markedCount}/${totalEnrolled} marked)` : 'No students marked yet'}
            </span>
          </div>

          <button
            type="button"
            disabled={markedCount === 0 || isSubmitting}
            onClick={() => {
              setSaveError(null);
              setAcknowledgeUnmarked(false);
              setShowReviewModal(true);
            }}
            className="px-5 py-2.5 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] text-xs font-bold rounded-xl shadow-md transition-all flex items-center gap-2 cursor-pointer active:scale-95 disabled:opacity-50 disabled:cursor-not-allowed"
          >
            <CalendarCheck className="w-4 h-4" />
            <span>Review &amp; Save</span>
          </button>
        </div>
      )}

      {/* REVIEW & CONFIRMATION MODAL */}
      {showReviewModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-xs">
          <div className="student-card bg-white border border-[#E9E2D9] rounded-3xl p-6 max-w-sm w-full shadow-2xl text-[#38271C] space-y-4">
            <h3 className="font-serif text-lg font-bold text-[#38271C]">
              Review {activeSession?.subjectName ? `${activeSession.subjectName} Attendance` : 'Class Attendance'}
            </h3>
            <p className="text-xs text-[#806A56] leading-relaxed">
              You are finalizing attendance for <strong className="text-[#38271C]">{activeSession?.subjectName || assignedClass}</strong> ({activeSession?.displayTime || 'Scheduled Session'}) on{' '}
              <strong className="text-[#38271C]">{formatDisplayDateFromIso(selectedDate)}</strong>.
            </p>

            <div className="p-3.5 bg-white border border-[#E6D8C7] rounded-2xl space-y-2 text-xs">
              <div className="flex justify-between">
                <span className="text-[#806A56]">Total Students:</span>
                <span className="font-bold text-[#38271C]">{totalEnrolled}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-[#668064] font-semibold">Present:</span>
                <span className="font-bold text-[#668064]">{presentCount}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-[#C84B31] font-semibold">Absent:</span>
                <span className="font-bold text-[#C84B31]">{absentCount}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-[#856404] font-semibold">Unmarked (Pending / Excluded):</span>
                <span className="font-bold text-[#856404]">{unmarkedCount}</span>
              </div>
              <div className="flex justify-between pt-1 border-t border-[#E6D8C7]">
                <span className="font-bold text-[#493222]">Attendance Rate ({markedCount} marked):</span>
                <span className="font-bold text-[#493222]">{markedCount > 0 ? `${attendanceRate}%` : '—'}</span>
              </div>
            </div>

            {unmarkedCount > 0 && (
              <div className="p-3 bg-amber-50 border border-amber-200 text-amber-900 rounded-xl text-xs space-y-2">
                <div className="flex items-start gap-2">
                  <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-amber-700" />
                  <span>{unmarkedCount} student(s) remain Unmarked and will stay Unmarked (NOT counted as Absent).</span>
                </div>
                <label className="flex items-start gap-2 cursor-pointer select-none pt-1 border-t border-amber-200/70">
                  <input
                    type="checkbox"
                    checked={acknowledgeUnmarked}
                    onChange={(e) => setAcknowledgeUnmarked(e.target.checked)}
                    className="mt-0.5 w-3.5 h-3.5 accent-[#493222]"
                  />
                  <span className="text-[11px] font-semibold">
                    Confirm finalizing with {unmarkedCount} student(s) left Unmarked.
                  </span>
                </label>
              </div>
            )}

            {saveError && (
              <div className="p-3 bg-[#FDE8E4] border border-[#F5C2B8] text-[#C84B31] rounded-xl text-xs flex items-start gap-2">
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                <span>{saveError}</span>
              </div>
            )}

            <div className="flex items-center gap-2 pt-2">
              <button
                type="button"
                disabled={isSubmitting}
                onClick={() => setShowReviewModal(false)}
                className="flex-1 py-2.5 bg-white border border-[#E6D8C7] text-xs font-semibold text-[#806A56] rounded-xl cursor-pointer disabled:opacity-50"
              >
                Back to Edit
              </button>
              <button
                type="button"
                disabled={isSubmitting || markedCount === 0 || (unmarkedCount > 0 && !acknowledgeUnmarked)}
                onClick={handleFinalizeAttendance}
                className="flex-1 py-2.5 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] text-xs font-bold rounded-xl shadow-xs transition-colors flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {isSubmitting ? (
                  <span>Saving...</span>
                ) : (
                  <>
                    <Check className="w-4 h-4" />
                    <span>Confirm &amp; Save</span>
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* SUCCESS & PDF REPORT DIALOG (Matching Reference Screen 09) */}
      {showSuccessModal && savedSession && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-xs">
          <div className="student-card bg-white border border-[#E9E2D9] rounded-3xl p-6 sm:p-7 max-w-sm w-full shadow-2xl text-center text-[#38271C] space-y-4 animate-in fade-in zoom-in-95">
            <div className="w-16 h-16 rounded-2xl bg-[#EAF2E9] text-[#668064] flex items-center justify-center mx-auto shadow-xs border-2 border-[#C5DEC3]">
              <CheckCircle2 className="w-9 h-9" />
            </div>

            <h3 className="font-serif text-xl font-bold text-[#38271C]">
              {savedSession.subjectName ? `${savedSession.subjectName} Attendance Saved` : 'Attendance Saved Successfully'}
            </h3>

            <p className="text-xs text-[#806A56] leading-relaxed">
              Official attendance record for <strong className="text-[#38271C]">{savedSession.subjectName || savedSession.classId}</strong> ({savedSession.displayTime || savedSession.displayDate}) has been finalized and archived.
            </p>

            {/* Quick Metrics Recap */}
            <div className="p-3 bg-white border border-[#E6D8C7] rounded-2xl grid grid-cols-3 gap-2 text-center text-xs">
              <div>
                <span className="text-[10px] font-bold text-[#668064] uppercase block">Present ({groupLabel})</span>
                <span className="text-sm font-bold text-[#668064] tabular-nums">
                  {(resolvedGenderScope === 'female' ? savedSession.femaleTrack?.presentCount : savedSession.maleTrack?.presentCount) ?? presentCount}
                </span>
              </div>
              <div>
                <span className="text-[10px] font-bold text-[#C84B31] uppercase block">Absent ({groupLabel})</span>
                <span className="text-sm font-bold text-[#C84B31] tabular-nums">
                  {(resolvedGenderScope === 'female' ? savedSession.femaleTrack?.absentCount : savedSession.maleTrack?.absentCount) ?? absentCount}
                </span>
              </div>
              <div>
                <span className="text-[10px] font-bold text-[#493222] uppercase block">Rate</span>
                <span className="text-sm font-bold text-[#493222] tabular-nums">
                  {(resolvedGenderScope === 'female' ? savedSession.femaleTrack?.attendancePercentage : savedSession.maleTrack?.attendancePercentage) ?? attendanceRate}%
                </span>
              </div>
            </div>

            {whatsappFeedback && (
              <div className="p-2.5 bg-[#EAF2E9] border border-[#C5DEC3] rounded-xl text-[11px] font-medium text-[#3E5B3C]">
                {whatsappFeedback}
              </div>
            )}

            {/* Action Buttons */}
            <div className="space-y-2 pt-1">
              <button
                type="button"
                onClick={() => downloadAttendancePDF(savedSession, { representativeMode, genderScope: resolvedGenderScope })}
                className="w-full py-2.5 px-4 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] text-xs font-bold rounded-xl shadow-xs transition-all flex items-center justify-center gap-2 cursor-pointer active:scale-98"
              >
                <FileDown className="w-4 h-4" />
                <span>Download Subject PDF</span>
              </button>

              <button
                type="button"
                onClick={async () => {
                  const res = await shareAttendanceOnWhatsApp(
                    savedSession,
                    savedSession.teacherWhatsappNumber,
                    { representativeMode, genderScope: resolvedGenderScope }
                  );
                  setWhatsappFeedback(res.message);
                }}
                className="w-full py-2.5 px-4 bg-[#EAF2E9] hover:bg-[#D5E8D3] text-[#1E6F3B] border border-[#C5DEC3] text-xs font-bold rounded-xl transition-all flex items-center justify-center gap-2 cursor-pointer active:scale-98"
              >
                <MessageCircle className="w-4 h-4 fill-current" />
                <span>Share Roster Image on WhatsApp</span>
              </button>

              <button
                type="button"
                onClick={() => setPreviewingPdfSession(savedSession)}
                className="w-full py-2 px-4 bg-[#F8F0E5] hover:bg-[#EFE3D3] border border-[#E6D8C7] text-[#493222] text-xs font-bold rounded-xl transition-colors flex items-center justify-center gap-2 cursor-pointer"
              >
                <span>View PDF Report</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setShowSuccessModal(false);
                  if (onGoToHistory) {
                    onGoToHistory();
                  } else {
                    onBackToDashboard();
                  }
                }}
                className="w-full py-2.5 px-4 bg-white hover:bg-[#F8F0E5] border border-[#E6D8C7] text-[#38271C] text-xs font-bold rounded-xl transition-colors flex items-center justify-center gap-2 cursor-pointer"
              >
                <Calendar className="w-4 h-4 text-[#806A56]" />
                <span>Go to History</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setShowSuccessModal(false);
                  onBackToDashboard();
                }}
                className="w-full py-2 bg-transparent text-[#806A56] hover:text-[#38271C] text-xs font-semibold cursor-pointer"
              >
                Back to Dashboard
              </button>
            </div>
          </div>
        </div>
      )}

      {/* FULL A4 PRINTABLE PDF PREVIEW MODAL */}
      <CRPdfModal
        isOpen={!!previewingPdfSession}
        session={previewingPdfSession}
        representativeMode={representativeMode}
        genderScope={resolvedGenderScope}
        onClose={() => setPreviewingPdfSession(null)}
      />

      {/* CONTROLLED CORRECTION WORKFLOW MODAL */}
      {showCorrectionModal && existingSession && (
        <CRAttendanceCorrectionModal
          session={existingSession}
          roster={roster}
          crName={crUser.name}
          viewer={viewer}
          representativeMode={representativeMode}
          genderScope={resolvedGenderScope}
          onClose={() => setShowCorrectionModal(false)}
          onSuccess={(revised) => {
            setExistingSession(revised);
            setSavedSession(revised);
            setShowCorrectionModal(false);
            onAttendanceFinalized(revised);
          }}
        />
      )}
    </div>
  );
};
