import React from 'react';
import {
  Plus,
  Upload,
  ChevronRight,
  FileText,
  Clock,
  BellRing,
  BookOpen,
  CalendarDays,
  CalendarCheck,
} from 'lucide-react';
import {
  AdminUser,
  normalizeStudentGender,
  SubjectConfig,
  SubjectTeacherAssignment,
} from '../../data/adminData';
import { ClassStudentItem } from '../../data/classRosterData';
import { AssignmentItem, DocumentItem } from '../../data/portalData';
import { AttendanceSession } from '../../lib/attendanceService';
import { getKarachiDateTime } from '../../lib/scheduleEngine';
import { computeCombinedSectionAttendanceSummary } from '../../lib/smartAttendancePolicy';
import { TeacherAlertRecord } from '../../lib/teacherAlertService';
import {
  formatAssignmentSectionLabel,
  formatTeacherClassSectionBadge,
} from '../../lib/multiSubjectTeachingPolicy';

interface TeacherDashboardViewProps {
  teacher: AdminUser;
  assignedSubjectsList: SubjectConfig[];
  activeAssignments?: SubjectTeacherAssignment[];
  selectedAssignment?: SubjectTeacherAssignment | null;
  selectedSubject: SubjectConfig;
  onSelectAssignment?: (assignmentId: string) => void;
  onSelectSubject: (subj: SubjectConfig) => void;
  assignments: AssignmentItem[];
  documents: DocumentItem[];
  roster?: ClassStudentItem[];
  sectionAttendanceSessions?: AttendanceSession[];
  totalEnrolledStudents: number;
  incomingAlerts?: TeacherAlertRecord[];
  onNavigateTab: (
    tab:
      | 'dashboard'
      | 'today-classes'
      | 'students'
      | 'documents'
      | 'assignments'
      | 'profile'
  ) => void;
  onOpenCreateAssignment: () => void;
  onOpenUploadDocument: () => void;
  onSelectAssignmentForSubmissions: (asg: AssignmentItem) => void;
}

export const TeacherDashboardView: React.FC<TeacherDashboardViewProps> = ({
  teacher,
  assignedSubjectsList,
  activeAssignments: activeTeachingAssignments,
  selectedAssignment,
  selectedSubject,
  onSelectAssignment,
  onSelectSubject,
  assignments,
  documents,
  roster = [],
  sectionAttendanceSessions = [],
  totalEnrolledStudents,
  incomingAlerts = [],
  onNavigateTab,
  onOpenCreateAssignment,
  onOpenUploadDocument,
  onSelectAssignmentForSubmissions,
}) => {
  const [attendanceDate, setAttendanceDate] = React.useState<string>(
    () => getKarachiDateTime().date
  );
  const enrolledMaleCount = roster.filter(
    (st) => normalizeStudentGender(st.gender, 'male') === 'male'
  ).length;
  const enrolledFemaleCount = roster.filter(
    (st) => normalizeStudentGender(st.gender, 'male') === 'female'
  ).length;
  const matchedDailySession = React.useMemo(() => {
    const forDate = sectionAttendanceSessions.filter((s) => s.date === attendanceDate);
    if (forDate.length === 0) return null;
    const isFinalizedAny = (s: (typeof forDate)[number]) =>
      Boolean(s.finalized || s.maleTrack?.finalized || s.femaleTrack?.finalized);
    const exactSubjFinalized = forDate.find(
      (s) =>
        isFinalizedAny(s) &&
        ((selectedSubject.id && s.subjectId === selectedSubject.id) ||
          (selectedSubject.name &&
            s.subjectName &&
            s.subjectName.toLowerCase() === selectedSubject.name.toLowerCase()))
    );
    if (exactSubjFinalized) return exactSubjFinalized;
    const anyFinalized = forDate.find(isFinalizedAny);
    if (anyFinalized) return anyFinalized;
    const exactSubj = forDate.find(
      (s) =>
        (selectedSubject.id && s.subjectId === selectedSubject.id) ||
        (selectedSubject.name &&
          s.subjectName &&
          s.subjectName.toLowerCase() === selectedSubject.name.toLowerCase())
    );
    return exactSubj || forDate[0];
  }, [sectionAttendanceSessions, attendanceDate, selectedSubject.id, selectedSubject.name]);

  const combinedAttendance = React.useMemo(
    () =>
      computeCombinedSectionAttendanceSummary({
        session: matchedDailySession,
        enrolledMaleCount,
        enrolledFemaleCount,
      }),
    [matchedDailySession, enrolledMaleCount, enrolledFemaleCount]
  );

  const activeAssignments = assignments.filter(
    (a) => a.status === 'active' || a.status === 'todo'
  );
  const subjectDocsCount = documents.length;
  const teachingList = activeTeachingAssignments || [];
  const totalSubjectsCount =
    teachingList.length > 0 ? teachingList.length : assignedSubjectsList.length;
  const hasMultipleSubjects = totalSubjectsCount > 1;

  return (
    <div className="space-y-5">
      {/* 1. Header Greeting & Selected Subject Workspace Banner */}
      <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl p-5 shadow-2xs space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <span className="text-xs font-semibold text-[#806A56]">Welcome Back</span>
            <h1 className="text-xl sm:text-2xl font-bold text-[#38271C]">
              {teacher.name || 'Subject Teacher'}
            </h1>
            <p className="text-xs text-[#806A56] mt-0.5">
              {teacher.department || 'Department of Computer Science'} · AWKUM Mardan
            </p>
          </div>
          <button
            type="button"
            onClick={() => onNavigateTab('today-classes')}
            className="min-h-[42px] px-4 py-2 bg-[#FFFDF9] border border-[#D8C7B4] hover:border-[#493222] hover:bg-[#EFE3D3] text-[#38271C] text-xs font-bold rounded-xl transition-colors cursor-pointer inline-flex items-center justify-center gap-2 shrink-0 self-start sm:self-center shadow-2xs"
          >
            <CalendarDays className="w-4 h-4 text-[#493222]" />
            <span>Today&apos;s Classes</span>
          </button>
        </div>

        {/* Selected Subject Banner Card */}
        <div className="p-4.5 bg-[#493222] text-[#FFF9F1] rounded-2xl flex flex-col sm:flex-row sm:items-center justify-between gap-3 shadow-md border border-[#38271C]">
          <div className="flex items-center gap-3.5 min-w-0">
            <div className="w-12 h-12 rounded-xl bg-amber-400/20 text-amber-300 flex items-center justify-center font-mono font-bold text-lg shrink-0 border border-amber-400/30">
              {selectedSubject.code ? selectedSubject.code.slice(0, 3) : 'SUB'}
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="text-[10px] uppercase font-bold tracking-wider text-amber-300">
                  Assigned Subject Workspace
                </span>
                <span className="px-2 py-0.5 bg-[#FFF9F1] text-[#38271C] text-[10px] font-extrabold rounded-md tracking-tight">
                  {formatTeacherClassSectionBadge(selectedAssignment || selectedSubject)}
                </span>
              </div>
              <h2 className="text-lg sm:text-xl font-extrabold text-[#FFF9F1] tracking-tight drop-shadow-xs truncate mt-0.5">
                {selectedSubject.code ? `${selectedSubject.code} — ` : ''}
                {selectedSubject.name}
              </h2>
              <span className="text-xs text-[#E6D8C7] font-medium block mt-0.5">
                {formatTeacherClassSectionBadge(selectedAssignment || selectedSubject)}
                {selectedAssignment?.academicSession || selectedSubject?.academicSession
                  ? ` · ${selectedAssignment?.academicSession || selectedSubject?.academicSession}`
                  : ''}
                {' · AWKUM Department of Computer Science / SE'}
              </span>
            </div>
          </div>

          <div className="text-left sm:text-right shrink-0">
            <span className="inline-block px-3 py-1.5 bg-amber-400/20 text-amber-300 text-xs font-extrabold rounded-xl border border-amber-400/30">
              {selectedSubject.creditHours || 3} Credit Hours
            </span>
          </div>
        </div>

        {/* Real-time CR Incoming Arrival Reminder */}
        {incomingAlerts.length > 0 && (
          <div className="p-4 bg-[#FFF3CD] border border-[#F7E19C] rounded-2xl flex items-start gap-3 text-xs text-[#856404]">
            <BellRing className="w-5 h-5 text-[#B78103] shrink-0 mt-0.5 animate-bounce" />
            <div className="flex-1 min-w-0">
              <div className="flex items-center justify-between gap-2">
                <span className="font-bold text-[#38271C]">
                  Class Arrival Reminder from CR ({incomingAlerts[0].sentByCRName})
                </span>
                <span className="text-[10px] text-[#806A56] font-mono">
                  {incomingAlerts[0].sentAt}
                </span>
              </div>
              <p className="mt-1 text-xs text-[#38271C] font-medium leading-relaxed">
                {incomingAlerts[0].message}
              </p>
              <div className="flex items-center gap-3 mt-2 text-[11px] font-semibold text-[#806A56]">
                <span>Class: {incomingAlerts[0].classId}</span>
                <span>· Room: {incomingAlerts[0].room}</span>
                <span>· Scheduled: {incomingAlerts[0].scheduledTime}</span>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* 2. Key Metrics Grid */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        <div
          onClick={() => onNavigateTab('students')}
          className="p-4 bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl shadow-2xs hover:border-[#493222] transition-colors cursor-pointer"
        >
          <span className="text-[11px] font-bold text-[#806A56] uppercase tracking-wider block">
            Total Students
          </span>
          <div className="text-2xl font-bold text-[#38271C] mt-1">
            {totalEnrolledStudents}
          </div>
          <span className="text-[10px] text-[#668064] font-medium block mt-1">
            Enrolled Roster
          </span>
        </div>

        <div
          onClick={() => onNavigateTab('assignments')}
          className="p-4 bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl shadow-2xs hover:border-[#493222] transition-colors cursor-pointer"
        >
          <span className="text-[11px] font-bold text-[#806A56] uppercase tracking-wider block">
            Assignments
          </span>
          <div className="text-2xl font-bold text-[#38271C] mt-1">
            {assignments.length}
          </div>
          <span className="text-[10px] text-[#668064] font-medium block mt-1">
            {activeAssignments.length} Active Work
          </span>
        </div>

        <div
          onClick={() => onNavigateTab('documents')}
          className="p-4 bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl shadow-2xs hover:border-[#493222] transition-colors cursor-pointer"
        >
          <span className="text-[11px] font-bold text-[#806A56] uppercase tracking-wider block">
            Documents
          </span>
          <div className="text-2xl font-bold text-[#38271C] mt-1">
            {subjectDocsCount}
          </div>
          <span className="text-[10px] text-[#806A56] font-medium block mt-1">
            Uploaded Files
          </span>
        </div>
      </div>

      {/* 3. Quick Action Buttons Bar */}
      <div className="grid grid-cols-2 gap-2.5">
        <button
          type="button"
          onClick={onOpenCreateAssignment}
          className="p-3 min-h-[46px] bg-[#493222] hover:bg-[#38271C] active:scale-[0.97] text-[#FFF9F1] rounded-2xl text-xs font-bold transition-transform transition-colors duration-100 shadow-xs flex items-center justify-center gap-1.5 cursor-pointer select-none touch-manipulation focus:outline-none focus:ring-2 focus:ring-[#493222] focus:ring-offset-1"
        >
          <Plus className="w-4 h-4 text-amber-300 shrink-0" />
          <span>New Task</span>
        </button>

        <button
          type="button"
          onClick={onOpenUploadDocument}
          className="p-3 min-h-[46px] bg-[#FFF9F1] hover:bg-[#EFE3D3] active:scale-[0.97] border border-[#E6D8C7] hover:border-[#493222]/40 text-[#38271C] rounded-2xl text-xs font-bold transition-transform transition-colors duration-100 shadow-2xs flex items-center justify-center gap-1.5 cursor-pointer select-none touch-manipulation focus:outline-none focus:ring-2 focus:ring-[#493222] focus:ring-offset-1"
        >
          <Upload className="w-4 h-4 text-[#493222] shrink-0" />
          <span>Upload File</span>
        </button>
      </div>

      {/* 3.5 Section Daily Attendance Summary (Combined CR + GR Breakdown) */}
      <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl p-5 shadow-2xs space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <div className="w-9 h-9 rounded-xl bg-[#EFE3D3] text-[#493222] flex items-center justify-center shrink-0">
              <CalendarCheck className="w-4 h-4" />
            </div>
            <div>
              <h2 className="text-sm font-bold text-[#38271C]">
                Section Attendance Summary — {formatTeacherClassSectionBadge(selectedAssignment || selectedSubject)}
              </h2>
              <p className="text-[11px] text-[#806A56]">
                Combined Boys (CR) &amp; Girls (GR) daily section attendance record
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 flex-wrap">
            <input
              type="date"
              value={attendanceDate}
              onChange={(e) => setAttendanceDate(e.target.value)}
              aria-label="Attendance summary date"
              className="px-2.5 py-1.5 bg-white border border-[#E6D8C7] rounded-xl text-xs font-bold text-[#38271C]"
            />
            <span
              className={`px-2.5 py-1 rounded-full text-[10px] font-bold ${
                combinedAttendance.status === 'completed'
                  ? 'bg-[#EAF2E9] text-[#4E694C]'
                  : combinedAttendance.status === 'boys_only' ||
                    combinedAttendance.status === 'girls_only'
                  ? 'bg-[#F0F5FA] text-[#3A7BD5]'
                  : combinedAttendance.status === 'pending'
                  ? 'bg-[#FFF3CD] text-[#856404]'
                  : 'bg-[#F8F0E5] text-[#806A56]'
              }`}
            >
              {combinedAttendance.statusLabel}
            </span>
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <div className="p-3.5 bg-white border border-[#E6D8C7] rounded-2xl">
            <span className="text-[10px] font-bold text-[#806A56] uppercase tracking-wider block">
              Combined Section
            </span>
            <div className="flex items-baseline justify-between mt-1">
              <span className="text-xl font-bold text-[#38271C] tabular-nums">
                {combinedAttendance.hasAnyTrackFinalized
                  ? `${combinedAttendance.combinedPresent} / ${
                      combinedAttendance.allTracksFinalized
                        ? combinedAttendance.combinedEnrolled
                        : combinedAttendance.combinedMarkedEnrolled || combinedAttendance.combinedEnrolled
                    }`
                  : `0 / ${combinedAttendance.combinedEnrolled}`}
              </span>
              <span className="text-xs font-bold text-[#668064] tabular-nums">
                {combinedAttendance.combinedPercentage}%
              </span>
            </div>
            <span className="text-[11px] text-[#806A56] block mt-0.5">
              {combinedAttendance.hasAnyTrackFinalized
                ? combinedAttendance.allTracksFinalized
                  ? `${combinedAttendance.combinedAbsent} absent recorded`
                  : `${combinedAttendance.combinedAbsent} absent · of ${combinedAttendance.combinedEnrolled} enrolled (track pending)`
                : 'Awaiting CR & GR roll call'}
            </span>
          </div>

          <div className="p-3.5 bg-white border border-[#E6D8C7] rounded-2xl">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[10px] font-bold text-[#493222] uppercase tracking-wider">
                Boys Track (CR)
              </span>
              <span
                className={`text-[10px] font-bold ${
                  combinedAttendance.boys.finalized ? 'text-[#668064]' : 'text-[#856404]'
                }`}
              >
                {combinedAttendance.boys.finalized
                  ? 'Finalized'
                  : combinedAttendance.boys.enrolled > 0
                  ? 'Pending'
                  : 'None'}
              </span>
            </div>
            <div className="flex items-baseline justify-between mt-1">
              <span className="text-xl font-bold text-[#38271C] tabular-nums">
                {combinedAttendance.boys.finalized
                  ? `${combinedAttendance.boys.present} / ${combinedAttendance.boys.enrolled}`
                  : `0 / ${combinedAttendance.boys.enrolled}`}
              </span>
              <span className="text-xs font-bold text-[#493222] tabular-nums">
                {combinedAttendance.boys.percentage}%
              </span>
            </div>
            <span className="text-[11px] text-[#806A56] block mt-0.5 truncate">
              {combinedAttendance.boys.finalized
                ? `${combinedAttendance.boys.absent} absent${
                    combinedAttendance.boys.repName ? ` · ${combinedAttendance.boys.repName}` : ''
                  }`
                : combinedAttendance.boys.enrolled > 0
                ? 'Awaiting Boys CR submission'
                : 'No boys enrolled'}
            </span>
          </div>

          <div className="p-3.5 bg-white border border-[#E6D8C7] rounded-2xl">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[10px] font-bold text-[#4E694C] uppercase tracking-wider">
                Girls Track (GR)
              </span>
              <span
                className={`text-[10px] font-bold ${
                  combinedAttendance.girls.finalized ? 'text-[#668064]' : 'text-[#856404]'
                }`}
              >
                {combinedAttendance.girls.finalized
                  ? 'Finalized'
                  : combinedAttendance.girls.enrolled > 0
                  ? 'Pending'
                  : 'None'}
              </span>
            </div>
            <div className="flex items-baseline justify-between mt-1">
              <span className="text-xl font-bold text-[#38271C] tabular-nums">
                {combinedAttendance.girls.finalized
                  ? `${combinedAttendance.girls.present} / ${combinedAttendance.girls.enrolled}`
                  : `0 / ${combinedAttendance.girls.enrolled}`}
              </span>
              <span className="text-xs font-bold text-[#4E694C] tabular-nums">
                {combinedAttendance.girls.percentage}%
              </span>
            </div>
            <span className="text-[11px] text-[#806A56] block mt-0.5 truncate">
              {combinedAttendance.girls.finalized
                ? `${combinedAttendance.girls.absent} absent${
                    combinedAttendance.girls.repName ? ` · ${combinedAttendance.girls.repName}` : ''
                  }`
                : combinedAttendance.girls.enrolled > 0
                ? 'Awaiting Girls GR submission'
                : 'No girls enrolled'}
            </span>
          </div>
        </div>
      </div>

      {/* 4 & 5. Teaching Subjects + Active Assignments Queue */}
      <div className={`grid grid-cols-1 ${hasMultipleSubjects ? 'lg:grid-cols-12' : ''} gap-5 items-start`}>
      {/* 4. Compact "My Teaching Subjects" Section (only visible when managing 2+ subjects) */}
      {hasMultipleSubjects && (
        <div className="lg:col-span-6 bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl p-5 shadow-2xs space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <BookOpen className="w-4 h-4 text-[#493222]" />
              <h2 className="text-sm font-bold text-[#38271C]">
                My Teaching Subjects ({totalSubjectsCount})
              </h2>
            </div>
          </div>

          <div className="space-y-2">
            {teachingList.length > 0
              ? teachingList.map((asgItem) => {
                  const isCurrent = selectedAssignment?.id === asgItem.id;
                  return (
                    <div
                      key={asgItem.id}
                      className={`p-3.5 rounded-2xl border flex items-center justify-between gap-3 transition-colors ${
                        isCurrent
                          ? 'bg-[#EFE3D3]/70 border-[#493222]/40'
                          : 'bg-white border-[#E6D8C7]'
                      }`}
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="font-bold text-xs sm:text-sm text-[#38271C] truncate">
                            {asgItem.subjectCode ? `${asgItem.subjectCode} — ` : ''}
                            {asgItem.subjectName}
                          </span>
                          <span className="px-2 py-0.5 bg-[#EFE3D3] text-[#493222] text-[10px] font-bold rounded-md border border-[#D8C7B4]">
                            {formatAssignmentSectionLabel(asgItem)}
                          </span>
                          <span className="px-2 py-0.5 bg-[#EAF2E9] text-[#668064] text-[10px] font-bold rounded-md border border-[#C5DEC3]">
                            Active
                          </span>
                        </div>
                        <span className="text-[11px] text-[#806A56] block mt-0.5">
                          {formatAssignmentSectionLabel(asgItem)}
                          {asgItem.academicSession ? ` · ${asgItem.academicSession}` : ''}
                        </span>
                      </div>

                      <button
                        type="button"
                        onClick={() => onSelectAssignment?.(asgItem.id)}
                        className={`min-h-[38px] px-3.5 py-1.5 rounded-xl text-xs font-bold transition-all shrink-0 cursor-pointer ${
                          isCurrent
                            ? 'bg-[#668064] text-white'
                            : 'bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1]'
                        }`}
                      >
                        {isCurrent ? 'Managing' : 'Open Subject'}
                      </button>
                    </div>
                  );
                })
              : assignedSubjectsList.map((subj) => {
                  const isCurrent = selectedSubject.id === subj.id;
                  const badge = formatTeacherClassSectionBadge(subj);
                  return (
                    <div
                      key={subj.assignmentId || subj.id}
                      className={`p-3.5 rounded-2xl border flex items-center justify-between gap-3 transition-colors ${
                        isCurrent
                          ? 'bg-[#EFE3D3]/70 border-[#493222]/40'
                          : 'bg-white border-[#E6D8C7]'
                      }`}
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="font-bold text-xs sm:text-sm text-[#38271C] truncate">
                            {subj.name}
                          </span>
                          <span className="px-2 py-0.5 bg-[#EFE3D3] text-[#493222] text-[10px] font-bold rounded-md border border-[#D8C7B4]">
                            {badge}
                          </span>
                          <span className="px-2 py-0.5 bg-[#EAF2E9] text-[#668064] text-[10px] font-bold rounded-md border border-[#C5DEC3]">
                            Active
                          </span>
                        </div>
                        <span className="text-[11px] text-[#806A56] block mt-0.5">
                          {subj.code ? `${subj.code} · ` : ''}
                          {badge}
                        </span>
                      </div>
                      <button
                        type="button"
                        onClick={() => onSelectSubject(subj)}
                        className="min-h-[38px] px-3.5 py-1.5 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] text-xs font-bold rounded-xl shrink-0 cursor-pointer"
                      >
                        {isCurrent ? 'Managing' : 'Open Subject'}
                      </button>
                    </div>
                  );
                })}
          </div>
        </div>
      )}

      {/* 5. Upcoming / Active Assignments Queue */}
      <div className={`${hasMultipleSubjects ? 'lg:col-span-6' : ''} bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl p-5 shadow-2xs space-y-3`}>
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <FileText className="w-4 h-4 text-[#493222]" />
            <h2 className="text-sm font-bold text-[#38271C]">Active Subject Assignments</h2>
          </div>
          <button
            type="button"
            onClick={() => onNavigateTab('assignments')}
            className="text-xs font-bold text-[#493222] hover:underline flex items-center gap-1 cursor-pointer"
          >
            <span>View All ({assignments.length})</span>
            <ChevronRight className="w-3.5 h-3.5" />
          </button>
        </div>

        {assignments.length === 0 ? (
          <div className="p-6 bg-white border border-[#E6D8C7] rounded-2xl text-center space-y-2">
            <Clock className="w-8 h-8 text-[#806A56] mx-auto opacity-50" />
            <span className="font-bold text-xs text-[#38271C] block">
              No Assignments Published Yet
            </span>
            <p className="text-[11px] text-[#806A56]">
              Click &quot;+ New Task&quot; above to publish a course assignment for your students.
            </p>
          </div>
        ) : (
          <div className="space-y-2.5">
            {assignments.slice(0, 3).map((asg) => (
              <div
                key={asg.id}
                className="p-3.5 bg-white border border-[#E6D8C7] hover:border-[#D8C7B4] rounded-2xl flex items-center justify-between gap-3 transition-colors"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2 mb-1">
                    <span className="px-2 py-0.5 bg-[#EAF2E9] text-[#668064] text-[10px] font-bold rounded-full">
                      {asg.status.toUpperCase()}
                    </span>
                    <span className="text-[11px] font-medium text-[#806A56]">
                      Due: {asg.dueDate}
                    </span>
                  </div>
                  <h3 className="font-bold text-xs sm:text-sm text-[#38271C] truncate">
                    {asg.title}
                  </h3>
                  <p className="text-[11px] text-[#806A56] line-clamp-1 mt-0.5">
                    {asg.description || 'Subject assignment for enrolled students.'}
                  </p>
                </div>

                <button
                  type="button"
                  onClick={() => onSelectAssignmentForSubmissions(asg)}
                  className="px-3.5 py-1.5 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] text-xs font-bold rounded-xl transition-all shrink-0 cursor-pointer"
                >
                  Submissions
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
      </div>
    </div>
  );
};
