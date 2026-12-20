import React, { useState } from 'react';
import { X, AlertTriangle, Check, RotateCcw, AlertCircle, FileDown } from 'lucide-react';
import { ClassStudentItem } from '../../data/classRosterData';
import { AdminUser, RepresentativeRoleType, StudentGender, normalizeStudentGender } from '../../data/adminData';
import { AttendanceSession, saveDailyAttendanceSession, StudentAttendanceRecord } from '../../lib/attendanceService';
import { downloadAttendancePDF } from '../../lib/pdfReportService';

interface CRAttendanceCorrectionModalProps {
  session: AttendanceSession;
  roster: ClassStudentItem[];
  crName: string;
  viewer?: AdminUser;
  representativeMode?: RepresentativeRoleType;
  genderScope?: StudentGender;
  onClose: () => void;
  onSuccess: (revisedSession: AttendanceSession) => void;
}

export const CRAttendanceCorrectionModal: React.FC<CRAttendanceCorrectionModalProps> = ({
  session,
  roster,
  crName,
  viewer,
  representativeMode = 'cr',
  genderScope,
  onClose,
  onSuccess,
}) => {
  const isGR = representativeMode === 'gr';
  const resolvedGenderScope: StudentGender = genderScope || (isGR ? 'female' : 'male');
  const groupLabel = isGR ? 'Girls' : 'Boys';

  // Local status map initialized strictly for this representative's gender-scoped roster
  const [correctedMap, setCorrectedMap] = useState<Record<string, 'present' | 'absent' | 'unmarked'>>(() => {
    const map: Record<string, 'present' | 'absent' | 'unmarked'> = {};
    roster.forEach((st) => {
      const existingRec = session.records?.[st.rollNumber];
      map[st.rollNumber] =
        existingRec?.status === 'present'
          ? 'present'
          : existingRec?.status === 'absent'
            ? 'absent'
            : 'unmarked';
    });
    return map;
  });

  const [correctionReason, setCorrectionReason] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  const presentCount = roster.filter((st) => correctedMap[st.rollNumber] === 'present').length;
  const absentCount = roster.filter((st) => correctedMap[st.rollNumber] === 'absent').length;
  const unmarkedCount = Math.max(0, roster.length - presentCount - absentCount);
  const markedCount = presentCount + absentCount;
  const attendanceRate = markedCount > 0 ? Math.round((presentCount / markedCount) * 100) : 0;

  const prevScopedRecords = Object.values(session.records || {}).filter(
    (r) => normalizeStudentGender(r.gender, 'male') === resolvedGenderScope
  );
  const prevTrack = resolvedGenderScope === 'female' ? session.femaleTrack : session.maleTrack;
  const prevPresent = prevTrack?.presentCount ?? prevScopedRecords.filter((r) => r.status === 'present').length;
  const prevAbsent = prevTrack?.absentCount ?? prevScopedRecords.filter((r) => r.status === 'absent').length;
  const prevMarked = prevPresent + prevAbsent;
  const prevRate =
    prevTrack?.attendancePercentage ??
    (prevMarked > 0 ? Math.round((prevPresent / prevMarked) * 100) : 0);

  const toggleStudent = (rollNumber: string, status: 'present' | 'absent') => {
    if (isSubmitting) return;
    setCorrectedMap((prev) => ({
      ...prev,
      [rollNumber]: prev[rollNumber] === status ? 'unmarked' : status,
    }));
  };

  const handleApplyCorrection = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSubmitting) return;
    if (!correctionReason.trim()) {
      setErrorText('Please provide a mandatory reason for amending the finalized attendance record.');
      return;
    }
    if (markedCount === 0) {
      setErrorText('Please mark at least one student as Present or Absent before saving a revision.');
      return;
    }

    setIsSubmitting(true);
    setErrorText(null);

    try {
      const records: Record<string, StudentAttendanceRecord> = {};
      roster.forEach((st) => {
        const status = correctedMap[st.rollNumber] || 'unmarked';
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
              ? 'Attended (Amended)'
              : status === 'absent'
                ? 'Unexcused (Amended)'
                : 'Unmarked (Amended)',
        };
      });

      const resolvedSectionId = viewer?.sectionId || session.sectionId;
      const resolvedClassName = viewer?.className || session.className;
      const resolvedSectionName = viewer?.sectionName || session.sectionName;
      const resolvedAssignedClass = viewer?.assignedClass || session.assignedClass || session.classId;

      const updatedSession: AttendanceSession = {
        ...session,
        assignedClass: resolvedAssignedClass,
        ...(resolvedSectionId ? { sectionId: resolvedSectionId } : {}),
        ...(resolvedClassName ? { className: resolvedClassName } : {}),
        ...(resolvedSectionName ? { sectionName: resolvedSectionName } : {}),
        recordedByUid: viewer?.uid || session.recordedByUid,
        recordedByName: viewer?.name || crName || session.recordedByName,
        recordedByEmail: viewer?.email || session.recordedByEmail,
        presentCount,
        absentCount,
        unmarkedCount,
        attendancePercentage: attendanceRate,
        records,
        pdfReportStatus: 'generated',
        pdfGeneratedAt: new Date().toISOString(),
      };

      const result = await saveDailyAttendanceSession(
        updatedSession,
        true,
        correctionReason.trim(),
        {
          genderScope: resolvedGenderScope,
          representativeRole: representativeMode,
        }
      );

      if (!result.success) {
        setErrorText(result.error || 'Failed to apply attendance correction.');
        setIsSubmitting(false);
        return;
      }

      onSuccess(result.session);
    } catch (err: any) {
      setErrorText(err?.message || 'A network error occurred while amending the record.');
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-xs">
      <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl p-6 max-w-lg w-full shadow-2xl text-[#38271C] max-h-[90vh] flex flex-col relative overflow-hidden">
        {/* Header */}
        <div className="flex items-center justify-between pb-3 border-b border-[#E6D8C7]">
          <div>
            <div className="flex items-center gap-1.5 text-amber-700 font-bold text-xs">
              <AlertTriangle className="w-4 h-4" />
              <span>Controlled Correction Workflow</span>
            </div>
            <h3 className="font-serif text-base sm:text-lg font-bold text-[#38271C] mt-0.5">
              Amend Attendance for {session.displayDate}
            </h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 text-[#806A56] hover:text-[#38271C] hover:bg-[#F3E9DD] rounded-full transition-colors cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Content body with roster edits */}
        <form onSubmit={handleApplyCorrection} className="flex-1 overflow-y-auto py-3 space-y-4">
          <div className="p-3 bg-[#FFF3CD]/60 border border-[#F0D597] rounded-2xl text-xs text-[#856404] leading-relaxed">
            Every amendment creates an immutable audit trail entry and generates a revised PDF revision tagged with your identity ({crName}). Silent changes are forbidden.
          </div>

          <div>
            <label className="text-xs font-bold text-[#38271C] block mb-1">
              Mandatory Reason for Correction:
            </label>
            <textarea
              required
              rows={2}
              value={correctionReason}
              onChange={(e) => setCorrectionReason(e.target.value)}
              placeholder="e.g. Student 23CS1005 was marked absent by mistake due to late arrival with instructor permission."
              className="w-full px-3 py-2 bg-white border border-[#D8C7B4] rounded-xl text-xs text-[#38271C] placeholder-[#806A56]/60 focus:outline-none focus:ring-2 focus:ring-[#493222]"
            />
          </div>

          {/* Quick Stats Comparison */}
          <div className="grid grid-cols-2 gap-2 text-xs">
            <div className="p-2.5 bg-white border border-[#E6D8C7] rounded-xl">
              <span className="text-[10px] text-[#806A56] block">Previous Finalized ({groupLabel}):</span>
              <span className="font-bold text-[#38271C] tabular-nums">
                {prevPresent} Present · {prevAbsent} Absent ({prevRate}%)
              </span>
            </div>
            <div className="p-2.5 bg-[#EAF2E9] border border-[#C5DEC3] rounded-xl">
              <span className="text-[10px] text-[#668064] block">Revised State ({groupLabel}):</span>
              <span className="font-bold text-[#668064] tabular-nums">
                {presentCount} Present · {absentCount} Absent{unmarkedCount > 0 ? ` · ${unmarkedCount} Unmarked` : ''} ({attendanceRate}%)
              </span>
            </div>
          </div>

          {/* Student Status Toggles */}
          <div>
            <span className="text-xs font-bold text-[#38271C] block mb-1.5">
              Amend Student Attendance Status:
            </span>
            <div className="bg-white border border-[#E6D8C7] rounded-2xl divide-y divide-[#E6D8C7] max-h-56 overflow-y-auto">
              {roster.map((st) => {
                const status = correctedMap[st.rollNumber] || 'unmarked';
                const isPresent = status === 'present';
                const isAbsent = status === 'absent';
                return (
                  <div key={st.id} className="p-2.5 flex items-center justify-between text-xs hover:bg-[#F8F0E5]/50">
                    <div className="min-w-0 pr-2">
                      <div className="flex items-center gap-1.5">
                        <span className="font-bold text-[#38271C] truncate">{st.name}</span>
                        <span className="font-mono text-[10px] text-[#806A56]">{st.rollNumber}</span>
                        {status === 'unmarked' && (
                          <span className="text-[9px] font-bold px-1.5 py-0.5 rounded bg-[#FFF3CD] text-[#856404]">
                            Unmarked
                          </span>
                        )}
                      </div>
                    </div>

                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        disabled={isSubmitting}
                        onClick={() => toggleStudent(st.rollNumber, 'present')}
                        className={`px-2.5 py-1 rounded-lg text-[11px] font-bold transition-all cursor-pointer ${
                          isPresent ? 'bg-[#668064] text-white' : 'bg-[#F8F0E5] text-[#806A56]'
                        }`}
                      >
                        Present
                      </button>
                      <button
                        type="button"
                        disabled={isSubmitting}
                        onClick={() => toggleStudent(st.rollNumber, 'absent')}
                        className={`px-2.5 py-1 rounded-lg text-[11px] font-bold transition-all cursor-pointer ${
                          isAbsent ? 'bg-[#C84B31] text-white' : 'bg-[#F8F0E5] text-[#806A56]'
                        }`}
                      >
                        Absent
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          {errorText && (
            <div className="p-3 bg-[#FDE8E4] border border-[#F5C2B8] text-[#C84B31] rounded-xl text-xs flex items-center gap-2">
              <AlertCircle className="w-4 h-4 shrink-0" />
              <span>{errorText}</span>
            </div>
          )}

          {/* Action buttons */}
          <div className="flex items-center gap-2 pt-2 border-t border-[#E6D8C7]">
            <button
              type="button"
              onClick={onClose}
              className="flex-1 py-2 bg-white border border-[#E6D8C7] text-xs font-semibold text-[#806A56] rounded-xl cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={isSubmitting}
              className="flex-1 py-2 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] text-xs font-bold rounded-xl shadow-xs transition-colors cursor-pointer disabled:opacity-60"
            >
              {isSubmitting ? 'Recording Correction...' : 'Save & Publish Revision'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
