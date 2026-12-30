import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  Clock,
  RefreshCw,
  Search,
  Shield,
  ShieldCheck,
  UserCheck,
  UserMinus,
  Users,
  X,
} from 'lucide-react';
import { AdminUser, RepresentativeRoleType, StudentGender } from '../../data/adminData';
import {
  AttendanceAssistantTaskDoc,
  EligibleAttendanceAssistantCandidate,
  PhysicalPresenceConfirmationMethod,
  formatDisplayDateFromIso,
  isAttendanceAssistantTaskEffectivelyActive,
} from '../../lib/smartAttendancePolicy';
import {
  assignAttendanceAssistant,
  fetchCRAttendanceReview,
  fetchEligibleAttendanceAssistants,
  replaceAttendanceAssistant,
  revokeAttendanceAssistant,
} from '../../lib/attendanceAssistantService';

interface CRAssignAssistantModalProps {
  isOpen: boolean;
  onClose: () => void;
  currentUser: AdminUser;
  assignedClass: string;
  sectionId?: string;
  attendanceDate: string;
  representativeMode?: RepresentativeRoleType;
  genderScope?: StudentGender;
  onTaskAssigned?: (task: AttendanceAssistantTaskDoc) => void;
  onTaskRevoked?: () => void;
}

const CONFIRMATION_METHODS: Array<{
  value: PhysicalPresenceConfirmationMethod;
  label: string;
}> = [
  { value: 'in_person', label: 'Confirmed In-Person at Campus' },
  { value: 'phone_call', label: 'Confirmed via Phone Call' },
  { value: 'whatsapp', label: 'Confirmed via WhatsApp' },
  { value: 'other', label: 'Other Direct Verification' },
];

function formatKarachiTimestamp(iso?: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'Asia/Karachi',
  });
}

export const CRAssignAssistantModal: React.FC<CRAssignAssistantModalProps> = ({
  isOpen,
  onClose,
  assignedClass,
  sectionId,
  attendanceDate,
  representativeMode = 'cr',
  genderScope,
  onTaskAssigned,
  onTaskRevoked,
}) => {
  const isGR = representativeMode === 'gr';
  const resolvedGenderScope: StudentGender = genderScope || (isGR ? 'female' : 'male');
  const groupLabel = isGR ? 'Girls' : 'Boys';
  const genderWord = resolvedGenderScope === 'female' ? 'female' : 'male';
  const repTitle = isGR ? 'Girl Representative' : 'Class Representative';

  const [candidates, setCandidates] = useState<EligibleAttendanceAssistantCandidate[]>([]);
  const [activeTask, setActiveTask] = useState<AttendanceAssistantTaskDoc | null>(null);
  const [recentTasks, setRecentTasks] = useState<AttendanceAssistantTaskDoc[]>([]);
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedStudent, setSelectedStudent] =
    useState<EligibleAttendanceAssistantCandidate | null>(null);
  const [presenceConfirmed, setPresenceConfirmed] = useState(false);
  const [confirmationMethod, setConfirmationMethod] =
    useState<PhysicalPresenceConfirmationMethod>('in_person');
  const [isReplaceMode, setIsReplaceMode] = useState(false);
  const [showRevokeConfirm, setShowRevokeConfirm] = useState(false);
  const [revokeReason, setRevokeReason] = useState(`Revoked by ${repTitle}.`);
  const [assignedReceipt, setAssignedReceipt] = useState<AttendanceAssistantTaskDoc | null>(null);

  const [isLoading, setIsLoading] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isRevoking, setIsRevoking] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [statusBanner, setStatusBanner] = useState<string | null>(null);

  const loadData = useCallback(async () => {
    if (!isOpen || !assignedClass) return;
    setIsLoading(true);
    setErrorMsg(null);
    try {
      const [eligRes, reviewRes] = await Promise.all([
        fetchEligibleAttendanceAssistants({
          date: attendanceDate,
          classId: assignedClass,
          sectionId,
        }),
        fetchCRAttendanceReview({
          projection: 'tasks',
          date: attendanceDate,
          classId: assignedClass,
        }),
      ]);
      setCandidates(eligRes.candidates);
      setActiveTask(
        reviewRes.activeTodayTask &&
          isAttendanceAssistantTaskEffectivelyActive(reviewRes.activeTodayTask)
          ? reviewRes.activeTodayTask
          : null
      );
      setRecentTasks(reviewRes.recentTasks.slice(0, 6));
    } catch (err: any) {
      setErrorMsg(err?.message || 'Unable to load eligible students for this section.');
    } finally {
      setIsLoading(false);
    }
  }, [isOpen, assignedClass, sectionId, attendanceDate]);

  useEffect(() => {
    if (!isOpen) return;
    setSelectedStudent(null);
    setPresenceConfirmed(false);
    setConfirmationMethod('in_person');
    setIsReplaceMode(false);
    setShowRevokeConfirm(false);
    setAssignedReceipt(null);
    setStatusBanner(null);
    setErrorMsg(null);
    void loadData();
  }, [isOpen, loadData]);

  const filteredCandidates = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return candidates;
    return candidates.filter(
      (s) =>
        s.studentName.toLowerCase().includes(q) ||
        s.rollNumber.toLowerCase().includes(q) ||
        s.studentEmail.toLowerCase().includes(q)
    );
  }, [candidates, searchQuery]);

  if (!isOpen) return null;

  const handleAssignOrReplace = async () => {
    if (!selectedStudent) {
      setErrorMsg('Please select an enrolled student from your section.');
      return;
    }
    if (!presenceConfirmed) {
      setErrorMsg('You must confirm physical presence at the university before assigning.');
      return;
    }

    setIsSubmitting(true);
    setErrorMsg(null);
    setStatusBanner(null);

    try {
      const payload = {
        assistantUid: selectedStudent.studentUid,
        physicalPresenceConfirmed: true,
        presenceConfirmationMethod: confirmationMethod,
        attendanceDate,
        classId: assignedClass,
        sectionId,
      };

      const res = activeTask
        ? await replaceAttendanceAssistant(payload)
        : await assignAttendanceAssistant(payload);

      setActiveTask(res.task);
      setAssignedReceipt(res.task);
      setSelectedStudent(null);
      setPresenceConfirmed(false);
      setIsReplaceMode(false);
      setStatusBanner(
        res.replacedTaskId
          ? `Replaced assistant with ${res.task.assistantName}. All previously saved attendance entries were preserved.`
          : `${res.task.assistantName} now has temporary Attendance Assistant access in their Student Portal.`
      );
      if (onTaskAssigned) onTaskAssigned(res.task);
      await loadData();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to assign attendance assistant.');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleConfirmRevoke = async () => {
    if (!activeTask) return;
    setIsRevoking(true);
    setErrorMsg(null);
    try {
      await revokeAttendanceAssistant(activeTask.id, revokeReason);
      setActiveTask(null);
      setShowRevokeConfirm(false);
      setIsReplaceMode(false);
      setStatusBanner(
        'Attendance assistant access has been revoked immediately. Previously saved attendance entries remain intact.'
      );
      if (onTaskRevoked) onTaskRevoked();
      await loadData();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to revoke assistant access.');
    } finally {
      setIsRevoking(false);
    }
  };

  const showSelectionFlow = !activeTask || isReplaceMode;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-[#2A1B12]/60 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-labelledby="assign-assistant-title"
    >
      <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl w-full max-w-xl shadow-2xl overflow-hidden flex flex-col max-h-[90vh]">
        {/* Header */}
        <div className="px-5 py-4 bg-[#493222] text-[#FFF9F1] flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-10 h-10 rounded-xl bg-[#FFF9F1]/15 flex items-center justify-center shrink-0">
              <UserCheck className="w-5 h-5 text-[#F8F0E5]" />
            </div>
            <div className="min-w-0">
              <h3 id="assign-assistant-title" className="text-sm sm:text-base font-bold truncate">
                Assign {groupLabel} Attendance Assistant
              </h3>
              <p className="text-[11px] text-[#E6D8C7] truncate">
                {assignedClass} · {groupLabel} Track · {formatDisplayDateFromIso(attendanceDate)}
              </p>
            </div>
          </div>
          <button
            type="button"
            disabled={isSubmitting || isRevoking}
            onClick={onClose}
            className="min-w-[44px] min-h-[44px] flex items-center justify-center rounded-xl hover:bg-white/10 text-[#E6D8C7] hover:text-white transition-colors cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
            aria-label="Close modal"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Scrollable Content */}
        <div className="p-5 overflow-y-auto space-y-4">
          {errorMsg && (
            <div className="p-3 bg-[#FDE8E4] border border-[#C84B31]/40 rounded-xl flex items-start gap-2.5 text-xs text-[#A9321D]">
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{errorMsg}</span>
            </div>
          )}

          {statusBanner && (
            <div className="p-3 bg-[#EAF2E9] border border-[#668064]/40 rounded-xl flex items-start gap-2.5 text-xs text-[#3E5B3C]">
              <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{statusBanner}</span>
            </div>
          )}

          {/* Assignment Confirmation Receipt */}
          {assignedReceipt && (
            <div className="p-4 bg-[#F8F0E5] border border-[#668064]/50 rounded-xl space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-bold text-[#3E5B3C] flex items-center gap-1.5">
                  <ShieldCheck className="w-4 h-4" />
                  Temporary Access Confirmed
                </span>
                <span className="text-[10px] font-mono px-2 py-0.5 rounded-full bg-[#EAF2E9] text-[#3E5B3C] font-bold">
                  ACTIVE
                </span>
              </div>
              <div className="grid grid-cols-2 gap-x-4 gap-y-1 text-[11px] text-[#38271C]">
                <div>
                  <span className="text-[#806A56]">Student:</span>{' '}
                  <strong>{assignedReceipt.assistantName}</strong>
                </div>
                <div>
                  <span className="text-[#806A56]">Roll #:</span>{' '}
                  <strong className="font-mono">{assignedReceipt.assistantRollNumber}</strong>
                </div>
                <div>
                  <span className="text-[#806A56]">Section:</span>{' '}
                  <strong>{assignedReceipt.assignedClass}</strong>
                </div>
                <div>
                  <span className="text-[#806A56]">Date:</span>{' '}
                  <strong>{formatDisplayDateFromIso(assignedReceipt.attendanceDate)}</strong>
                </div>
                <div>
                  <span className="text-[#806A56]">Assigned by:</span>{' '}
                  <strong>{assignedReceipt.assignedByName}</strong>
                </div>
                <div>
                  <span className="text-[#806A56]">Expires:</span>{' '}
                  <strong>{formatKarachiTimestamp(assignedReceipt.expiresAt)} PKT</strong>
                </div>
              </div>
              <p className="text-[11px] text-[#806A56]">
                Note: Physical presence confirmation does not automatically mark the assistant Present in the roster.
              </p>
            </div>
          )}

          {/* Current Active Assistant Card */}
          {activeTask && (
            <div className="p-4 bg-[#EAF2E9]/70 border border-[#668064]/40 rounded-xl space-y-3">
              <div className="flex items-start justify-between gap-3">
                <div className="space-y-0.5 min-w-0">
                  <span className="inline-flex items-center gap-1 text-[10px] font-bold uppercase tracking-wider text-[#3E5B3C]">
                    <ShieldCheck className="w-3.5 h-3.5" />
                    Active Attendance Assistant Today
                  </span>
                  <p className="text-sm font-bold text-[#38271C] truncate">
                    {activeTask.assistantName}
                    {activeTask.assistantIsCR && (
                      <span className="ml-1.5 text-[10px] px-1.5 py-0.5 rounded bg-[#493222] text-[#FFF9F1] align-middle">
                        {isGR ? 'GR' : 'CR'}
                      </span>
                    )}
                  </p>
                  <p className="text-xs font-mono text-[#806A56]">
                    {activeTask.assistantRollNumber} · Expires{' '}
                    {formatKarachiTimestamp(activeTask.expiresAt)} PKT
                  </p>
                  <p className="text-[11px] text-[#5C4B3B]">
                    Presence confirmed ({activeTask.presenceConfirmationMethod.replace('_', ' ')}) at{' '}
                    {formatKarachiTimestamp(activeTask.presenceConfirmedAt)} PKT
                  </p>
                </div>

                <span className="px-2.5 py-1 rounded-full bg-[#668064] text-[#FFF9F1] text-[10px] font-bold uppercase shrink-0">
                  {activeTask.status.replace('_', ' ')}
                </span>
              </div>

              {!showRevokeConfirm ? (
                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => {
                      setIsReplaceMode((prev) => !prev);
                      setSelectedStudent(null);
                      setPresenceConfirmed(false);
                    }}
                    className="min-h-[44px] flex-1 px-3 py-2 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] rounded-xl text-xs font-bold flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
                  >
                    <RefreshCw className="w-3.5 h-3.5" />
                    {isReplaceMode ? 'Cancel Replacement' : 'Replace Assistant'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setShowRevokeConfirm(true)}
                    className="min-h-[44px] flex-1 px-3 py-2 bg-[#FDE8E4] hover:bg-[#FAD6CE] text-[#C84B31] border border-[#C84B31]/30 rounded-xl text-xs font-bold flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
                  >
                    <UserMinus className="w-3.5 h-3.5" />
                    Revoke Assistant
                  </button>
                </div>
              ) : (
                <div className="p-3 bg-[#FFF9F1] border border-[#C84B31]/40 rounded-xl space-y-2.5">
                  <p className="text-xs font-bold text-[#A9321D]">
                    Confirm revoking {activeTask.assistantName}&apos;s temporary access?
                  </p>
                  <p className="text-[11px] text-[#5C4B3B]">
                    Their Attendance Assistant menu will be removed immediately and further edits will be blocked. All previously saved attendance entries will be preserved.
                  </p>
                  <input
                    type="text"
                    value={revokeReason}
                    onChange={(e) => setRevokeReason(e.target.value)}
                    placeholder="Reason for revocation (optional)"
                    className="w-full px-3 py-2 bg-[#F8F0E5] border border-[#E6D8C7] rounded-lg text-xs text-[#38271C] focus:outline-none focus:border-[#493222]"
                  />
                  <div className="flex items-center justify-end gap-2">
                    <button
                      type="button"
                      onClick={() => setShowRevokeConfirm(false)}
                      disabled={isRevoking}
                      className="min-h-[40px] px-3 py-1.5 rounded-lg text-xs font-semibold text-[#5C4B3B] hover:bg-[#EFE3D3] cursor-pointer"
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      onClick={handleConfirmRevoke}
                      disabled={isRevoking}
                      className="min-h-[40px] px-4 py-1.5 rounded-lg text-xs font-bold bg-[#C84B31] hover:bg-[#A9321D] text-white cursor-pointer disabled:opacity-50"
                    >
                      {isRevoking ? 'Revoking...' : 'Confirm Revoke'}
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Student Selection & Physical Presence Confirmation */}
          {showSelectionFlow && (
            <div className="space-y-3">
              <div className="p-3 bg-[#F8F0E5] border border-[#E6D8C7] rounded-xl text-xs text-[#5C4B3B] leading-relaxed">
                {isReplaceMode ? (
                  <>
                    <strong>Replacing Active {groupLabel} Assistant:</strong> Select another physically present {genderWord} student from <strong>{assignedClass}</strong>. Previously marked attendance entries will remain preserved.
                  </>
                ) : (
                  <>
                    Select an enrolled {genderWord} student of <strong>{assignedClass}</strong> to grant temporary {groupLabel} Attendance Assistant access for today. Only {genderWord} students are eligible for your {isGR ? 'GR' : 'CR'} track.
                  </>
                )}
              </div>

              {/* Search Input */}
              <div className="relative">
                <Search className="w-4 h-4 text-[#806A56] absolute left-3.5 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder={`Search enrolled ${genderWord} students by name or roll number...`}
                  className="w-full min-h-[44px] pl-10 pr-4 py-2.5 bg-white border border-[#E6D8C7] rounded-xl text-xs text-[#38271C] placeholder:text-[#806A56] focus:outline-none focus:border-[#493222]"
                />
              </div>

              {/* Roster List */}
              {isLoading ? (
                <div className="py-8 text-center text-xs text-[#806A56]">
                  Loading enrolled {genderWord} students for {assignedClass}...
                </div>
              ) : filteredCandidates.length === 0 ? (
                <div className="py-8 px-4 text-center bg-[#F8F0E5]/60 border border-[#E6D8C7] rounded-xl space-y-1">
                  <Users className="w-6 h-6 text-[#806A56] mx-auto opacity-60" />
                  <p className="text-xs font-semibold text-[#38271C]">
                    No eligible {genderWord} students found
                  </p>
                  <p className="text-[11px] text-[#806A56]">
                    {candidates.length === 0
                      ? `No other active ${genderWord} students are enrolled in this section yet.`
                      : 'Try a different student name or roll number.'}
                  </p>
                </div>
              ) : (
                <div className="max-h-52 overflow-y-auto border border-[#E6D8C7] rounded-xl divide-y divide-[#EFE3D3] bg-white">
                  {filteredCandidates.map((student) => {
                    const isSelected = selectedStudent?.studentUid === student.studentUid;
                    return (
                      <button
                        key={student.studentUid}
                        type="button"
                        onClick={() => {
                          setSelectedStudent(student);
                          setPresenceConfirmed(false);
                          setErrorMsg(null);
                        }}
                        className={`w-full min-h-[48px] px-3.5 py-2.5 flex items-center justify-between text-left transition-colors cursor-pointer ${
                          isSelected ? 'bg-[#EFE3D3]/80' : 'hover:bg-[#FAF6F0]'
                        }`}
                      >
                        <div className="min-w-0 pr-3">
                          <div className="flex items-center gap-1.5">
                            <span className="text-xs font-bold text-[#38271C] truncate">
                              {student.studentName}
                            </span>
                            {student.isCR && (
                              <span className="text-[9px] font-extrabold px-1.5 py-0.5 rounded bg-[#493222] text-[#FFF9F1] shrink-0">
                                {isGR ? 'GR' : 'CR'}
                              </span>
                            )}
                            {student.isCurrentAssistant && (
                              <span className="text-[9px] font-bold px-1.5 py-0.5 rounded bg-[#EAF2E9] text-[#3E5B3C] shrink-0">
                                Current
                              </span>
                            )}
                          </div>
                          <span className="text-[11px] font-mono text-[#806A56] block truncate">
                            {student.rollNumber}
                          </span>
                        </div>
                        <div
                          className={`w-5 h-5 rounded-full border-2 flex items-center justify-center shrink-0 ${
                            isSelected
                              ? 'border-[#493222] bg-[#493222] text-[#FFF9F1]'
                              : 'border-[#C8B9A6]'
                          }`}
                        >
                          {isSelected && <CheckCircle2 className="w-3.5 h-3.5" />}
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}

              {/* Mandatory Physical Presence Confirmation Panel */}
              {selectedStudent && (
                <div className="p-4 bg-[#FFF3CD]/60 border border-[#856404]/35 rounded-xl space-y-3">
                  <div className="flex items-start gap-2.5">
                    <AlertTriangle className="w-4 h-4 text-[#856404] shrink-0 mt-0.5" />
                    <div className="space-y-1">
                      <p className="text-xs font-bold text-[#38271C]">
                        Mandatory Physical Presence Confirmation
                      </p>
                      <p className="text-xs text-[#5C4B3B] leading-relaxed">
                        Have you personally confirmed that this student (
                        <strong>{selectedStudent.studentName}</strong>,{' '}
                        <span className="font-mono">{selectedStudent.rollNumber}</span>) is present at the university today?
                      </p>
                    </div>
                  </div>

                  <div>
                    <label className="block text-[11px] font-bold text-[#5C4B3B] mb-1">
                      Confirmation Method
                    </label>
                    <select
                      value={confirmationMethod}
                      onChange={(e) =>
                        setConfirmationMethod(e.target.value as PhysicalPresenceConfirmationMethod)
                      }
                      className="w-full min-h-[42px] px-3 py-2 bg-[#FFF9F1] border border-[#E6D8C7] rounded-lg text-xs font-medium text-[#38271C] focus:outline-none focus:border-[#493222]"
                    >
                      {CONFIRMATION_METHODS.map((m) => (
                        <option key={m.value} value={m.value}>
                          {m.label}
                        </option>
                      ))}
                    </select>
                  </div>

                  <label className="flex items-start gap-2.5 p-2.5 bg-[#FFF9F1] border border-[#E6D8C7] rounded-lg cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={presenceConfirmed}
                      onChange={(e) => setPresenceConfirmed(e.target.checked)}
                      className="mt-0.5 w-4 h-4 accent-[#493222] rounded cursor-pointer shrink-0"
                    />
                    <span className="text-xs font-semibold text-[#38271C] leading-snug">
                      Yes, I personally confirmed {selectedStudent.studentName} is physically present at the university today.
                    </span>
                  </label>
                </div>
              )}
            </div>
          )}

          {/* Recent Assistant Assignment History */}
          {recentTasks.length > 0 && (
            <div className="pt-2 border-t border-[#E6D8C7]">
              <h4 className="text-[11px] font-bold uppercase tracking-wider text-[#806A56] mb-2 flex items-center gap-1.5">
                <Clock className="w-3.5 h-3.5" />
                Recent Assistant Assignments
              </h4>
              <div className="space-y-1.5">
                {recentTasks.map((t) => (
                  <div
                    key={t.id}
                    className="px-3 py-2 bg-[#F8F0E5]/70 border border-[#E6D8C7] rounded-lg flex items-center justify-between gap-2 text-[11px]"
                  >
                    <div className="min-w-0">
                      <span className="font-bold text-[#38271C] truncate block">
                        {t.assistantName} ({t.assistantRollNumber})
                      </span>
                      <span className="text-[#806A56]">
                        {formatDisplayDateFromIso(t.attendanceDate)} · Assigned{' '}
                        {formatKarachiTimestamp(t.assignedAt)}
                      </span>
                    </div>
                    <span
                      className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase shrink-0 ${
                        t.status === 'active' || t.status === 'in_progress'
                          ? 'bg-[#EAF2E9] text-[#3E5B3C]'
                          : t.status === 'submitted' || t.status === 'completed'
                          ? 'bg-[#EFE3D3] text-[#493222]'
                          : 'bg-[#FDE8E4] text-[#A9321D]'
                      }`}
                    >
                      {t.status.replace('_', ' ')}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>

        {/* Footer Actions */}
        <div className="px-5 py-3.5 bg-[#F8F0E5] border-t border-[#E6D8C7] flex items-center justify-between gap-2 shrink-0">
          <div className="text-[10px] text-[#806A56] flex items-center gap-1">
            <Shield className="w-3.5 h-3.5 shrink-0" />
            <span>Single active {groupLabel.toLowerCase()} assistant per day · Auto-expires at cutoff</span>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={isSubmitting || isRevoking}
              onClick={onClose}
              className="min-h-[44px] px-4 py-2 rounded-xl text-xs font-bold text-[#5C4B3B] hover:bg-[#EFE3D3] transition-colors cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
            >
              Cancel
            </button>
            {showSelectionFlow && (
              <button
                type="button"
                disabled={!selectedStudent || !presenceConfirmed || isSubmitting}
                onClick={handleAssignOrReplace}
                className="min-h-[44px] px-4 py-2 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] rounded-xl text-xs font-bold flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
              >
                <UserCheck className="w-4 h-4" />
                {isSubmitting
                  ? 'Assigning...'
                  : activeTask
                  ? 'Confirm Present & Replace'
                  : 'Confirm Present & Assign'}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
