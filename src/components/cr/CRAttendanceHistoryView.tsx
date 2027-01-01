import React, { useMemo, useState } from 'react';
import {
  History,
  FileDown,
  ArrowLeft,
  Calendar,
  CheckCircle2,
  FileSpreadsheet,
  AlertTriangle,
  Search,
  ChevronRight,
  Filter,
  RefreshCw,
} from 'lucide-react';
import { AttendanceSession } from '../../lib/attendanceService';
import { AdminUser, RepresentativeRoleType, StudentGender, normalizeStudentGender } from '../../data/adminData';
import { ClassStudentItem } from '../../data/classRosterData';
import { UserAvatar } from '../common/UserAvatar';
import { downloadAttendancePDF } from '../../lib/pdfReportService';
import { CRPdfModal } from './CRPdfModal';

interface CRAttendanceHistoryViewProps {
  assignedClass: string;
  sessions: AttendanceSession[];
  roster?: ClassStudentItem[];
  viewer?: AdminUser;
  representativeMode?: RepresentativeRoleType;
  genderScope?: StudentGender;
  onBackToDashboard: () => void;
  onOpenSessionCorrection: (session: AttendanceSession) => void;
  onRefresh?: () => void;
  isRefreshing?: boolean;
}

export const CRAttendanceHistoryView: React.FC<CRAttendanceHistoryViewProps> = ({
  assignedClass,
  sessions,
  roster = [],
  viewer,
  representativeMode = 'cr',
  genderScope,
  onBackToDashboard,
  onOpenSessionCorrection,
  onRefresh,
  isRefreshing = false,
}) => {
  const isGR = representativeMode === 'gr';
  const resolvedGenderScope: StudentGender = genderScope || (isGR ? 'female' : 'male');
  const groupLabel = isGR ? 'Girls' : 'Boys';
  const [searchTerm, setSearchTerm] = useState('');
  const [selectedSubjectFilter, setSelectedSubjectFilter] = useState<string>('all');
  const [selectedSessionDetail, setSelectedSessionDetail] = useState<AttendanceSession | null>(null);
  const [previewSession, setPreviewSession] = useState<AttendanceSession | null>(null);

  const isTrackFinalized = (s: AttendanceSession): boolean => {
    const track = resolvedGenderScope === 'female' ? s.femaleTrack : s.maleTrack;
    if (track) return Boolean(track.finalized);
    return !isGR && Boolean(s.finalized && !s.femaleTrack);
  };

  const trackSessions = useMemo(
    () => sessions.filter((s) => isTrackFinalized(s)),
    [sessions, resolvedGenderScope, isGR]
  );

  const uniqueSubjects = Array.from(
    new Set(trackSessions.map((s) => s.subjectName).filter(Boolean) as string[])
  );

  const rosterLookup = useMemo(() => {
    const map = new Map<string, ClassStudentItem>();
    roster.forEach((st) => {
      if (st.uid) map.set(`uid:${st.uid.trim()}`, st);
      if (st.id) map.set(`id:${st.id.trim()}`, st);
      if (st.rollNumber) map.set(`roll:${st.rollNumber.trim().toLowerCase()}`, st);
      if (st.email) map.set(`email:${st.email.trim().toLowerCase()}`, st);
    });
    return map;
  }, [roster]);

  const filteredSessions = trackSessions.filter((s) => {
    if (selectedSubjectFilter !== 'all' && s.subjectName !== selectedSubjectFilter) {
      return false;
    }
    if (searchTerm.trim()) {
      const q = searchTerm.toLowerCase();
      return (
        s.displayDate.toLowerCase().includes(q) ||
        s.date.includes(q) ||
        s.dayOfWeek.toLowerCase().includes(q) ||
        (s.subjectName && s.subjectName.toLowerCase().includes(q)) ||
        (s.subjectCode && s.subjectCode.toLowerCase().includes(q))
      );
    }
    return true;
  });

  return (
    <div className="space-y-4 md:pb-4">
      {/* 1. Header with back button */}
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

      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
        <div>
          <h1 className="text-xl font-bold text-[#38271C] tracking-tight">
            {groupLabel} Attendance History &amp; PDF Archive
          </h1>
          <p className="text-xs text-[#806A56] mt-0.5">
            Archived {groupLabel.toLowerCase()} attendance tracks and official university PDF reports
          </p>
        </div>

        {onRefresh && (
          <button
            type="button"
            disabled={isRefreshing}
            onClick={onRefresh}
            className="self-start sm:self-auto px-3 py-2 bg-[#FFF9F1] hover:bg-[#EFE3D3] border border-[#E6D8C7] text-[#493222] text-xs font-bold rounded-xl transition-colors flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
            title="Refresh attendance archive"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isRefreshing ? 'animate-spin' : ''}`} />
            <span>{isRefreshing ? 'Refreshing...' : 'Refresh'}</span>
          </button>
        )}
      </div>

      {/* 2. Search & Filter Bar */}
      <div className="student-card bg-white p-3 rounded-2xl border border-[#E9E2D9] flex flex-col sm:flex-row items-center gap-2.5">
        <div className="relative flex-1 w-full">
          <Search className="w-4 h-4 text-[#806A56] absolute left-3.5 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            placeholder="Filter by subject, date, or day (e.g. 'Oct 19', 'CS101')..."
            className="w-full pl-9 pr-3.5 py-2 bg-white border border-[#D8C7B4] rounded-xl text-xs text-[#38271C] placeholder-[#806A56]/60 focus:outline-none focus:ring-2 focus:ring-[#493222]"
          />
        </div>

        {uniqueSubjects.length > 0 && (
          <div className="flex items-center gap-1.5 w-full sm:w-auto">
            <Filter className="w-3.5 h-3.5 text-[#806A56] shrink-0" />
            <select
              value={selectedSubjectFilter}
              onChange={(e) => setSelectedSubjectFilter(e.target.value)}
              className="px-3 py-2 bg-white border border-[#D8C7B4] rounded-xl text-xs font-semibold text-[#38271C] focus:outline-none focus:ring-2 focus:ring-[#493222] w-full sm:w-auto"
            >
              <option value="all">All Subjects ({trackSessions.length})</option>
              {uniqueSubjects.map((subj) => (
                <option key={subj} value={subj}>
                  {subj}
                </option>
              ))}
            </select>
          </div>
        )}
      </div>

      {/* 3. History List */}
      <div className="space-y-3">
        {trackSessions.length === 0 ? (
          <div className="p-8 text-center bg-white rounded-3xl border border-[#E6D8C7] space-y-2">
            <FileSpreadsheet className="w-8 h-8 mx-auto text-[#806A56]/60" />
            <h3 className="font-bold text-xs text-[#38271C]">No attendance reports available.</h3>
            <p className="text-[11px] text-[#806A56]">
              Finalized subject sessions and generated reports will appear here automatically.
            </p>
          </div>
        ) : filteredSessions.length === 0 ? (
          <div className="p-8 text-center bg-white rounded-3xl border border-[#E6D8C7] space-y-2">
            <FileSpreadsheet className="w-8 h-8 mx-auto text-[#806A56]/60" />
            <h3 className="font-bold text-xs text-[#38271C]">No attendance history found</h3>
            <p className="text-[11px] text-[#806A56]">
              No archived sessions match your subject or date filter.
            </p>
          </div>
        ) : (
          filteredSessions.map((sess) => {
            const hasRevisions = sess.revisions && sess.revisions.length > 0;
            const scopedRecords = Object.values(sess.records || {}).filter(
              (r) => normalizeStudentGender(r.gender, 'male') === resolvedGenderScope
            );
            const track = resolvedGenderScope === 'female' ? sess.femaleTrack : sess.maleTrack;
            const scopedPresent = track?.presentCount ?? scopedRecords.filter((r) => r.status === 'present').length;
            const scopedAbsent = track?.absentCount ?? scopedRecords.filter((r) => r.status === 'absent').length;
            const scopedMarked = scopedPresent + scopedAbsent;
            const scopedTotal = track?.totalEnrolled ?? scopedRecords.length;
            const scopedRate =
              track?.attendancePercentage ??
              (scopedMarked > 0 ? Math.round((scopedPresent / scopedMarked) * 100) : 0);
            const finalizedForDownload = isTrackFinalized(sess);

            return (
              <div
                key={sess.id}
                className="bg-white border border-[#E6D8C7] rounded-3xl p-4 sm:p-5 shadow-2xs hover:shadow-xs transition-shadow space-y-3"
              >
                <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
                  <div className="flex items-start gap-3">
                    <div className="w-11 h-11 rounded-2xl bg-[#EFE3D3] text-[#493222] font-bold text-xs flex flex-col items-center justify-center shrink-0">
                      <span title={sess.dayOfWeek} className="uppercase text-[9px] tracking-wider text-[#806A56]">{sess.dayOfWeek.slice(0, 3)}</span>
                      <span className="text-sm font-bold leading-tight">{sess.date.split('-')[2]}</span>
                    </div>

                    <div>
                      <div className="flex items-center gap-2 flex-wrap">
                        {sess.subjectCode && (
                          <span className="px-1.5 py-0.5 bg-[#493222] text-[#FFF9F1] text-[9px] font-bold rounded uppercase tracking-wider">
                            {sess.subjectCode}
                          </span>
                        )}
                        <h3 className="font-bold text-sm text-[#38271C]">
                          {sess.subjectName || 'Whole-Class Session'}
                        </h3>
                        <span className="px-2 py-0.5 bg-[#EAF2E9] text-[#668064] text-[10px] font-bold rounded-full tabular-nums">
                          {scopedTotal > 0 ? `${scopedRate}% ${groupLabel}` : `${groupLabel} Pending`}
                        </span>
                        {hasRevisions && (
                          <span className="px-2 py-0.5 bg-[#FFF3CD] text-[#856404] text-[9px] font-bold rounded-full flex items-center gap-1">
                            <AlertTriangle className="w-3 h-3" /> Rev #{sess.revisions!.length}
                          </span>
                        )}
                      </div>
                      <p className="text-xs text-[#806A56] mt-1">
                        <span>{sess.displayDate}</span>
                        {sess.displayTime && <span> · {sess.displayTime}</span>}
                        {sess.room && <span> · {sess.room}</span>}
                        <span>
                          {' '}· {scopedPresent} Present, {scopedAbsent} Absent ({groupLabel})
                        </span>
                      </p>
                    </div>
                  </div>

                  {/* PDF Actions */}
                  <div className="flex items-center gap-2 self-end sm:self-auto shrink-0">
                    <button
                      type="button"
                      onClick={() => setPreviewSession(sess)}
                      className="px-3 py-2 bg-[#F8F0E5] hover:bg-[#EFE3D3] text-[#493222] border border-[#E6D8C7] rounded-xl text-xs font-bold transition-all shadow-2xs cursor-pointer active:scale-95"
                    >
                      <span>View Report</span>
                    </button>
                    <button
                      type="button"
                      disabled={!finalizedForDownload}
                      onClick={() => downloadAttendancePDF(sess, { representativeMode, genderScope: resolvedGenderScope })}
                      className="px-3 py-2 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] rounded-xl text-xs font-bold transition-all shadow-2xs flex items-center gap-1.5 cursor-pointer active:scale-95 disabled:opacity-45 disabled:cursor-not-allowed"
                      title={finalizedForDownload ? 'Download Official PDF Report' : 'Available once finalized'}
                    >
                      <FileDown className="w-3.5 h-3.5" />
                      <span className="hidden sm:inline">Download PDF</span>
                    </button>
                  </div>
                </div>

                {/* Revision Note Banner if present */}
                {hasRevisions && (
                  <div className="p-2.5 bg-[#FFF3CD]/50 border border-[#F0D597] rounded-xl text-[11px] text-[#856404] flex items-center justify-between">
                    <span>
                      Latest Revision: <strong>{sess.revisions![sess.revisions!.length - 1].reason}</strong> (by{' '}
                      {sess.revisions![sess.revisions!.length - 1].revisedBy})
                    </span>
                  </div>
                )}

                {/* Footer Controls: Drill-down & Amend option */}
                <div className="flex items-center justify-between pt-2 border-t border-[#E6D8C7]/60 text-xs">
                  <button
                    type="button"
                    onClick={() => onOpenSessionCorrection(sess)}
                    className="font-bold text-[#806A56] hover:text-[#38271C] text-xs transition-colors cursor-pointer"
                  >
                    Request Amendment / Correction
                  </button>

                  <button
                    type="button"
                    onClick={() => setSelectedSessionDetail(selectedSessionDetail?.id === sess.id ? null : sess)}
                    className="font-bold text-[#493222] hover:underline flex items-center gap-1 cursor-pointer"
                  >
                    <span>{selectedSessionDetail?.id === sess.id ? 'Hide Roster' : 'View Roster'}</span>
                    <ChevronRight
                      className={`w-3.5 h-3.5 transition-transform ${
                        selectedSessionDetail?.id === sess.id ? 'rotate-90' : ''
                      }`}
                    />
                  </button>
                </div>

                {/* Expanded Roster Breakdown */}
                {selectedSessionDetail?.id === sess.id && (
                  <div className="mt-3 pt-3 border-t border-[#E6D8C7] animate-in fade-in">
                    <span className="text-[10px] font-bold text-[#806A56] uppercase tracking-wider block mb-2">
                      {groupLabel} Roster Details ({scopedRecords.length} {groupLabel.toLowerCase()} recorded)
                    </span>
                    <div className="bg-[#F8F0E5]/60 border border-[#E6D8C7] rounded-2xl p-2 max-h-48 overflow-y-auto divide-y divide-[#E6D8C7]">
                      {scopedRecords.length === 0 ? (
                        <p className="py-4 text-center text-xs text-[#806A56]">
                          No {groupLabel.toLowerCase()} records were saved for this session yet.
                        </p>
                      ) : scopedRecords.map((r) => {
                        const matched =
                          (r.studentUid && rosterLookup.get(`uid:${r.studentUid.trim()}`)) ||
                          (r.studentEmail && rosterLookup.get(`email:${r.studentEmail.trim().toLowerCase()}`)) ||
                          (r.rollNumber && rosterLookup.get(`roll:${r.rollNumber.trim().toLowerCase()}`)) ||
                          (r.studentId && rosterLookup.get(`id:${r.studentId.trim()}`)) ||
                          undefined;

                        return (
                          <div key={r.rollNumber} className="py-1.5 px-2 flex items-center justify-between text-xs gap-2">
                            <div className="flex items-center gap-2 min-w-0">
                              <UserAvatar
                                name={r.studentName}
                                target={{
                                  uid: r.studentUid || matched?.uid,
                                  id: matched?.id || r.studentId,
                                  email: r.studentEmail || matched?.email,
                                  assignedClass: matched?.class || sess.classId || assignedClass,
                                  profileImage: matched?.profileImage ?? null,
                                }}
                                viewer={viewer}
                                portalContext="cr_portal"
                                fallbackAvatarUrl={matched?.avatarUrl}
                                size="xs"
                                shape="circle"
                                tone="warm"
                              />
                              <span className="font-mono text-[10px] font-bold text-[#806A56] shrink-0">{r.rollNumber}</span>
                              <span className="font-semibold text-[#38271C] truncate">{r.studentName}</span>
                            </div>
                            <span
                              className={`px-2 py-0.5 rounded text-[10px] font-bold shrink-0 ${
                                r.status === 'present'
                                  ? 'bg-[#EAF2E9] text-[#668064]'
                                  : r.status === 'unmarked'
                                  ? 'bg-[#FFF3CD] text-[#856404]'
                                  : 'bg-[#FDE8E4] text-[#C84B31]'
                              }`}
                            >
                              {r.status.toUpperCase()}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>

      {/* Full A4 PDF Preview Modal */}
      <CRPdfModal
        isOpen={!!previewSession}
        session={previewSession}
        representativeMode={representativeMode}
        genderScope={resolvedGenderScope}
        onClose={() => setPreviewSession(null)}
      />
    </div>
  );
};
