import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Clock,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  UserCheck,
  X,
} from 'lucide-react';
import {
  ActiveTeacherConflictInfo,
  RevokedTeacherCandidate,
  formatTeacherClassSectionBadge,
} from '../../lib/multiSubjectTeachingPolicy';
import {
  ReactivateSubjectAssignmentResult,
  reactivateSubjectAssignment,
} from '../../lib/subjectService';

export interface ReactivateTeacherModalSubject {
  id: string;
  name: string;
  code?: string;
  assignedClass?: string | null;
  className?: string | null;
  sectionName?: string | null;
}

interface ReactivateTeacherModalProps {
  isOpen: boolean;
  onClose: () => void;
  subject: ReactivateTeacherModalSubject | null;
  candidates: RevokedTeacherCandidate[];
  initialCandidate?: RevokedTeacherCandidate | null;
  conflict: ActiveTeacherConflictInfo;
  adminEmail: string;
  onSuccess: (
    result: ReactivateSubjectAssignmentResult,
    candidate: RevokedTeacherCandidate
  ) => void;
}

function formatRevokedDate(val?: string | null): string {
  if (!val) return 'Recorded';
  const parsed = new Date(val);
  if (Number.isNaN(parsed.getTime())) return val;
  return parsed.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
}

export const ReactivateTeacherModal: React.FC<ReactivateTeacherModalProps> = ({
  isOpen,
  onClose,
  subject,
  candidates,
  initialCandidate = null,
  conflict,
  adminEmail,
  onSuccess,
}) => {
  const effectiveCandidates = useMemo(() => {
    if (initialCandidate) {
      const exists = candidates.some((c) => c.key === initialCandidate.key);
      return exists ? candidates : [initialCandidate, ...candidates];
    }
    return candidates;
  }, [candidates, initialCandidate]);

  const [selectedKey, setSelectedKey] = useState<string>('');
  const [reason, setReason] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [serverConflict, setServerConflict] = useState<{
    name: string;
    email: string;
  } | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    setErrorMessage(null);
    setServerConflict(null);
    setReason('');
    if (initialCandidate) {
      setSelectedKey(initialCandidate.key);
    } else if (effectiveCandidates.length > 0) {
      setSelectedKey(effectiveCandidates[0].key);
    } else {
      setSelectedKey('');
    }
  }, [isOpen, initialCandidate?.key, subject?.id]);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isSubmitting) {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, isSubmitting, onClose]);

  if (!isOpen || !subject) return null;

  const selectedCandidate =
    effectiveCandidates.find((c) => c.key === selectedKey) ||
    initialCandidate ||
    effectiveCandidates[0] ||
    null;

  const sectionLabel = formatTeacherClassSectionBadge({
    assignedClass: subject.assignedClass,
    className: subject.className,
    sectionName: subject.sectionName,
  });

  const activeConflictName = serverConflict?.name || conflict.activeTeacherName;
  const activeConflictEmail = serverConflict?.email || conflict.activeTeacherEmail;
  const isBlockedByActiveTeacher = Boolean(conflict.hasConflict || serverConflict);
  const isLockedToSingleCandidate = Boolean(initialCandidate);

  const handleConfirmReactivate = async () => {
    if (isSubmitting || isBlockedByActiveTeacher || !selectedCandidate) return;

    setIsSubmitting(true);
    setErrorMessage(null);
    setServerConflict(null);

    try {
      const res = await reactivateSubjectAssignment({
        assignmentId: selectedCandidate.assignmentId || undefined,
        subjectId: subject.id,
        teacherUid: selectedCandidate.teacherUid || undefined,
        teacherEmail: selectedCandidate.teacherEmail || undefined,
        teacherName: selectedCandidate.teacherName || undefined,
        adminEmail,
        reason: reason.trim() || 'Subject assignment reactivated by Master Admin',
      });

      if (!res.success) {
        if (res.code === 'ACTIVE_TEACHER_EXISTS') {
          setServerConflict({
            name: res.activeTeacher?.name || 'Active Instructor',
            email: res.activeTeacher?.email || '',
          });
        } else {
          setErrorMessage(res.error || 'Failed to reactivate teacher assignment.');
        }
        return;
      }

      onSuccess(res, selectedCandidate);
      onClose();
    } catch (err: any) {
      setErrorMessage(err?.message || 'Unexpected error while reactivating teacher.');
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-[#38271C]/55 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-labelledby="reactivate-teacher-modal-title"
      onClick={(e) => {
        if (e.target === e.currentTarget && !isSubmitting) {
          onClose();
        }
      }}
    >
      <div className="w-full max-w-lg bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl shadow-2xl overflow-hidden">
        {/* Header */}
        <div
          className={`px-6 py-4 border-b flex items-start justify-between gap-3 ${
            isBlockedByActiveTeacher
              ? 'bg-[#FDE8E4] border-[#F2C0B6]'
              : 'bg-[#FFF9F1] border-[#E6D8C7]'
          }`}
        >
          <div className="flex items-start gap-3 min-w-0">
            <div
              className={`w-9 h-9 rounded-xl flex items-center justify-center shrink-0 mt-0.5 ${
                isBlockedByActiveTeacher
                  ? 'bg-[#C84B31] text-[#FFF9F1]'
                  : 'bg-[#493222] text-[#FFF9F1]'
              }`}
            >
              {isBlockedByActiveTeacher ? (
                <ShieldAlert className="w-4 h-4" />
              ) : (
                <RotateCcw className="w-4 h-4" />
              )}
            </div>
            <div className="min-w-0">
              <h2
                id="reactivate-teacher-modal-title"
                className={`text-base font-bold leading-snug ${
                  isBlockedByActiveTeacher ? 'text-[#A73B24]' : 'text-[#38271C]'
                }`}
              >
                {isBlockedByActiveTeacher
                  ? 'Active Teacher Already Assigned'
                  : 'Reactivate Revoked Teacher'}
              </h2>
              <p className="text-xs text-[#806A56] mt-0.5 truncate">
                {subject.code ? (
                  <>
                    <span className="font-mono font-bold text-[#493222]">{subject.code}</span>
                    <span className="mx-1.5" aria-hidden="true">·</span>
                  </>
                ) : null}
                <span className="font-semibold text-[#38271C]">{subject.name}</span>
                {sectionLabel && sectionLabel !== 'Unassigned Class' ? (
                  <>
                    <span className="mx-1.5" aria-hidden="true">·</span>
                    <span>{sectionLabel}</span>
                  </>
                ) : null}
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            disabled={isSubmitting}
            aria-label="Close reactivation dialog"
            className="p-1.5 rounded-lg text-[#806A56] hover:text-[#38271C] hover:bg-black/5 transition-colors cursor-pointer shrink-0 disabled:opacity-40"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <div className="p-6 space-y-4">
          {isBlockedByActiveTeacher ? (
            <>
              {/* Strict Warning-Only Conflict Guard */}
              <div className="p-4 rounded-2xl bg-[#FDE8E4] border border-[#F2C0B6] space-y-2.5">
                <div className="flex items-start gap-2.5">
                  <AlertTriangle className="w-4 h-4 text-[#C84B31] shrink-0 mt-0.5" />
                  <div className="space-y-1 text-xs text-[#8A2F1C] leading-relaxed">
                    <p className="font-bold text-[#A73B24]">
                      Reactivation Blocked — Subject Currently Occupied
                    </p>
                    <p>
                      <strong className="text-[#38271C]">{subject.name}</strong> is already managed
                      by an active instructor:
                    </p>
                  </div>
                </div>

                <div className="px-3.5 py-2.5 rounded-xl bg-white border border-[#F2C0B6] flex flex-col gap-0.5">
                  <span className="text-xs font-bold text-[#38271C]">
                    {activeConflictName || 'Active Instructor'}
                  </span>
                  {activeConflictEmail && (
                    <span className="text-[11px] font-mono text-[#806A56]">
                      {activeConflictEmail}
                    </span>
                  )}
                </div>

                <p className="text-xs text-[#8A2F1C] leading-relaxed">
                  To reactivate{' '}
                  <strong className="text-[#38271C]">
                    {selectedCandidate?.teacherName || 'a previously revoked teacher'}
                  </strong>
                  , please <strong>manually revoke the active teacher first</strong> from this
                  subject or Panel Access Management, then return here to reactivate.
                </p>
              </div>

              <div className="flex items-center justify-end pt-1">
                <button
                  type="button"
                  onClick={onClose}
                  className="min-h-[42px] px-5 py-2 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] text-xs font-bold rounded-xl transition-colors cursor-pointer whitespace-nowrap shrink-0"
                >
                  Close
                </button>
              </div>
            </>
          ) : effectiveCandidates.length === 0 || !selectedCandidate ? (
            <>
              <div className="p-4 rounded-2xl bg-white border border-[#E6D8C7] text-xs text-[#806A56] text-center space-y-1">
                <p className="font-bold text-[#38271C]">No Revoked Teachers Found</p>
                <p>There are no previously revoked instructors recorded for this subject.</p>
              </div>
              <div className="flex items-center justify-end">
                <button
                  type="button"
                  onClick={onClose}
                  className="min-h-[42px] px-5 py-2 bg-white border border-[#E6D8C7] hover:bg-[#F8F0E5] text-[#38271C] text-xs font-bold rounded-xl cursor-pointer whitespace-nowrap"
                >
                  Close
                </button>
              </div>
            </>
          ) : (
            <>
              {/* Candidate Selector or Targeted Teacher Summary */}
              {isLockedToSingleCandidate || effectiveCandidates.length === 1 ? (
                <div className="p-4 rounded-2xl bg-white border border-[#E6D8C7] space-y-1.5">
                  <span className="text-[10px] font-bold uppercase tracking-wider text-[#806A56] block">
                    Instructor to Reactivate
                  </span>
                  <div className="flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <p className="text-sm font-bold text-[#38271C] truncate">
                        {selectedCandidate.teacherName}
                      </p>
                      {selectedCandidate.teacherEmail && (
                        <p className="text-xs font-mono text-[#806A56] truncate">
                          {selectedCandidate.teacherEmail}
                        </p>
                      )}
                    </div>
                    <UserCheck className="w-5 h-5 text-[#668064] shrink-0" />
                  </div>
                  <div className="pt-1.5 border-t border-[#E6D8C7]/70 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-[#806A56]">
                    <span className="inline-flex items-center gap-1 font-mono tabular-nums">
                      <Clock className="w-3 h-3" />
                      Revoked {formatRevokedDate(selectedCandidate.revokedAt)}
                    </span>
                    {selectedCandidate.revocationReason && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="truncate">{selectedCandidate.revocationReason}</span>
                      </>
                    )}
                  </div>
                </div>
              ) : (
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <label className="text-xs font-bold text-[#38271C]">
                      Select Revoked Instructor ({effectiveCandidates.length})
                    </label>
                    <span className="text-[11px] text-[#806A56]">Subject is currently vacant</span>
                  </div>
                  <div className="max-h-56 overflow-y-auto space-y-2 pr-0.5">
                    {effectiveCandidates.map((cand) => {
                      const isSelected = cand.key === selectedCandidate.key;
                      return (
                        <button
                          key={cand.key}
                          type="button"
                          onClick={() => setSelectedKey(cand.key)}
                          className={`w-full text-left p-3.5 rounded-2xl border transition-colors cursor-pointer flex items-start justify-between gap-3 ${
                            isSelected
                              ? 'bg-[#F6EDE4] border-[#493222] ring-1 ring-[#493222]/20'
                              : 'bg-white border-[#E6D8C7] hover:bg-[#F8F0E5]/70'
                          }`}
                        >
                          <div className="min-w-0 space-y-0.5">
                            <p className="text-xs font-bold text-[#38271C] truncate">
                              {cand.teacherName}
                            </p>
                            {cand.teacherEmail && (
                              <p className="text-[11px] font-mono text-[#806A56] truncate">
                                {cand.teacherEmail}
                              </p>
                            )}
                            <p className="text-[11px] text-[#806A56] pt-0.5">
                              <span className="font-mono tabular-nums">
                                Revoked {formatRevokedDate(cand.revokedAt)}
                              </span>
                              {cand.revocationReason ? ` · ${cand.revocationReason}` : ''}
                            </p>
                          </div>
                          <span
                            className={`w-5 h-5 rounded-full border flex items-center justify-center shrink-0 mt-0.5 ${
                              isSelected
                                ? 'bg-[#493222] border-[#493222] text-[#FFF9F1]'
                                : 'border-[#D4C3B0] bg-white'
                            }`}
                          >
                            {isSelected && <Check className="w-3 h-3" />}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Restoration Scope Guarantee */}
              <div className="px-3.5 py-3 rounded-xl bg-[#EAF2E9] border border-[#C5DEC3] flex items-start gap-2.5 text-xs text-[#2F4F2E]">
                <CheckCircle2 className="w-4 h-4 text-[#668064] shrink-0 mt-0.5" />
                <p className="leading-relaxed">
                  Restores management access for <strong>{subject.name}</strong> only and unlocks
                  the Teacher Portal. Any other revoked subjects remain revoked, and all prior
                  revocation history stays intact.
                </p>
              </div>

              {/* Optional Reactivation Reason */}
              <div className="space-y-1.5">
                <label
                  htmlFor="reactivation-reason-input"
                  className="text-xs font-bold text-[#38271C] block"
                >
                  Reactivation Note (Optional)
                </label>
                <input
                  id="reactivation-reason-input"
                  type="text"
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  disabled={isSubmitting}
                  placeholder="e.g. Returning from leave, reinstated for current semester..."
                  className="w-full min-h-[42px] px-3.5 py-2 bg-white border border-[#E6D8C7] rounded-xl text-xs text-[#38271C] placeholder:text-[#806A56]/65 focus:outline-none focus:ring-2 focus:ring-[#493222]/25 focus:border-[#493222]"
                />
              </div>

              {errorMessage && (
                <div className="p-3 rounded-xl bg-[#FDE8E4] border border-[#F2C0B6] text-xs font-semibold text-[#A73B24]">
                  {errorMessage}
                </div>
              )}

              {/* Footer Actions */}
              <div className="pt-2 border-t border-[#E6D8C7] flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={onClose}
                  disabled={isSubmitting}
                  className="min-h-[42px] px-4 py-2 bg-white border border-[#E6D8C7] hover:bg-[#F8F0E5] text-[#38271C] text-xs font-bold rounded-xl transition-colors cursor-pointer whitespace-nowrap shrink-0 disabled:opacity-50"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={handleConfirmReactivate}
                  disabled={isSubmitting || isBlockedByActiveTeacher || !selectedCandidate}
                  className="min-h-[42px] px-5 py-2 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] text-xs font-bold rounded-xl inline-flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap shrink-0 disabled:opacity-50"
                >
                  {isSubmitting ? (
                    <>
                      <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                      <span>Reactivating...</span>
                    </>
                  ) : (
                    <>
                      <RotateCcw className="w-3.5 h-3.5" />
                      <span>Confirm Reactivation</span>
                    </>
                  )}
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
};
