import React, { useState } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  BookPlus,
  Building2,
  CheckCircle2,
  Eye,
  EyeOff,
  KeyRound,
  Layers,
  Loader2,
  ShieldCheck,
  UserCheck,
} from 'lucide-react';
import type { AdminUser, SubjectTeacherAssignment } from '../../data/adminData';
import {
  formatTeacherClassSectionBadge,
  type InvitationMetadataPreview,
} from '../../lib/multiSubjectTeachingPolicy';
import {
  redeemSubjectInvitation,
  verifySubjectInvitationRemote,
} from '../../lib/teacherInvitationService';

interface JoinAnotherSubjectViewProps {
  currentUser: AdminUser;
  onSuccessGoToDashboard: (newAssignment?: SubjectTeacherAssignment) => void;
  onCancel: () => void;
  refreshAssignments: () => Promise<void>;
}

type FlowStep = 'enter' | 'confirm' | 'success';

export const JoinAnotherSubjectView: React.FC<JoinAnotherSubjectViewProps> = ({
  currentUser,
  onSuccessGoToDashboard,
  onCancel,
  refreshAssignments,
}) => {
  const [step, setStep] = useState<FlowStep>('enter');
  const [invitationCode, setInvitationCode] = useState('');
  const [invitationPassword, setInvitationPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);

  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState('');
  const [verifiedPreview, setVerifiedPreview] = useState<InvitationMetadataPreview | null>(null);
  const [joinedAssignment, setJoinedAssignment] = useState<SubjectTeacherAssignment | null>(null);

  const handleVerifySubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSubmitting) return;

    const cleanCode = invitationCode.trim();
    if (!cleanCode) {
      setErrorMessage('Please enter your subject invitation code.');
      return;
    }
    if (!invitationPassword) {
      setErrorMessage('Please enter the invitation password.');
      return;
    }

    setErrorMessage('');
    setIsSubmitting(true);

    try {
      const result = await verifySubjectInvitationRemote({
        invitationCode: cleanCode,
        invitationPassword, // Never mutate password characters
      });

      if (!result.success || !result.preview) {
        setErrorMessage(result.error || 'Invalid invitation code or password.');
        return;
      }

      setVerifiedPreview(result.preview);
      setStep('confirm');
    } catch (err: any) {
      setErrorMessage(err?.message || 'Unable to verify invitation credentials.');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleConfirmJoin = async () => {
    if (isSubmitting || !verifiedPreview) return;

    setErrorMessage('');
    setIsSubmitting(true);

    try {
      const res = await redeemSubjectInvitation({
        invitationId: verifiedPreview.invitationId,
        invitationCode: invitationCode.trim(),
        invitationPassword, // Never mutate password characters
      });

      if (!res.success || !res.assignment) {
        setErrorMessage(res.error || 'Could not complete subject invitation redemption.');
        return;
      }

      const newAssignment = res.assignment as SubjectTeacherAssignment;
      setJoinedAssignment(newAssignment);
      await refreshAssignments();
      setStep('success');
      // Clear credential fields from component state after successful redemption
      setInvitationCode('');
      setInvitationPassword('');
      setShowPassword(false);
    } catch (err: any) {
      setErrorMessage(err?.message || 'Failed to add subject assignment.');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleResetToEnter = () => {
    setVerifiedPreview(null);
    setErrorMessage('');
    setStep('enter');
  };

  return (
    <div className="space-y-4 max-w-2xl mx-auto">
      {/* Header Navigation Back */}
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          onClick={onCancel}
          className="inline-flex items-center gap-2 min-h-[44px] px-3.5 py-2 bg-[#FFF9F1] border border-[#E6D8C7] hover:bg-[#EFE3D3] text-[#38271C] text-xs font-bold rounded-xl transition-colors cursor-pointer"
        >
          <ArrowLeft className="w-4 h-4" />
          <span>Back to Dashboard</span>
        </button>

        <span className="text-[11px] font-bold text-[#806A56] uppercase tracking-wider">
          Multi-Subject Faculty Workspace
        </span>
      </div>

      {/* Main Card */}
      <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl p-5 sm:p-6 shadow-2xs space-y-5">
        <div className="flex items-start gap-3.5">
          <div className="w-12 h-12 rounded-2xl bg-[#493222] text-amber-300 flex items-center justify-center shrink-0 shadow-xs">
            <BookPlus className="w-6 h-6" />
          </div>
          <div className="space-y-1">
            <h1 className="text-xl font-bold text-[#38271C]">Join Another Subject</h1>
            <p className="text-xs text-[#806A56] leading-relaxed">
              Use the invitation credentials provided by your institution to add another teaching
              assignment to your existing account.
            </p>
          </div>
        </div>

        {/* Inline Accessible Error Banner */}
        {errorMessage && (
          <div
            role="alert"
            aria-live="polite"
            className="p-3.5 bg-[#FDE8E4] border border-[#C84B31]/40 rounded-2xl flex items-start gap-2.5 text-xs text-[#A73B24]"
          >
            <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-[#C84B31]" />
            <span className="font-semibold leading-relaxed">{errorMessage}</span>
          </div>
        )}

        {/* Step 1: Enter Invitation Credentials */}
        {step === 'enter' && (
          <form onSubmit={handleVerifySubmit} className="space-y-4" noValidate>
            <div className="space-y-1.5">
              <label
                htmlFor="join-invitation-code"
                className="block text-xs font-bold text-[#38271C]"
              >
                Invitation Code
              </label>
              <div className="relative">
                <KeyRound className="w-4 h-4 text-[#806A56] absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  id="join-invitation-code"
                  type="text"
                  value={invitationCode}
                  onChange={(e) => {
                    setInvitationCode(e.target.value);
                    if (errorMessage) setErrorMessage('');
                  }}
                  placeholder="e.g. K7M4-P9Q2"
                  autoComplete="off"
                  spellCheck={false}
                  disabled={isSubmitting}
                  className="w-full min-h-[44px] pl-10 pr-4 py-2.5 bg-white border border-[#D8C7B4] rounded-xl text-sm font-mono text-[#38271C] placeholder-[#806A56]/60 focus:outline-none focus:ring-2 focus:ring-[#493222] disabled:opacity-60"
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <label
                htmlFor="join-invitation-password"
                className="block text-xs font-bold text-[#38271C]"
              >
                Invitation Password
              </label>
              <div className="relative flex items-center">
                <input
                  id="join-invitation-password"
                  type={showPassword ? 'text' : 'password'}
                  value={invitationPassword}
                  onChange={(e) => {
                    setInvitationPassword(e.target.value);
                    if (errorMessage) setErrorMessage('');
                  }}
                  placeholder="e.g. k9P-4mQ-7xR (case-sensitive)"
                  autoComplete="new-password"
                  spellCheck={false}
                  disabled={isSubmitting}
                  className="w-full min-h-[44px] pl-4 pr-12 py-2.5 bg-white border border-[#D8C7B4] rounded-xl text-sm font-mono text-[#38271C] placeholder-[#806A56]/60 focus:outline-none focus:ring-2 focus:ring-[#493222] disabled:opacity-60"
                />
                <button
                  type="button"
                  onClick={() => setShowPassword((prev) => !prev)}
                  aria-label={showPassword ? 'Hide invitation password' : 'Show invitation password'}
                  className="absolute right-1.5 min-w-[40px] min-h-[40px] flex items-center justify-center rounded-lg text-[#806A56] hover:text-[#38271C] hover:bg-[#F3E9DD] transition-colors cursor-pointer"
                >
                  {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                </button>
              </div>
            </div>

            <div className="p-3.5 bg-[#EFE3D3]/60 border border-[#E6D8C7] rounded-2xl text-[11px] text-[#493222] flex items-center gap-2.5">
              <UserCheck className="w-4 h-4 text-[#668064] shrink-0" />
              <span>
                Joining as <strong className="text-[#38271C]">{currentUser.name}</strong> (
                <span className="font-mono">{currentUser.email}</span>)
              </span>
            </div>

            <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2.5 pt-1">
              <button
                type="submit"
                disabled={isSubmitting}
                className="flex-1 min-h-[44px] px-5 py-2.5 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] text-xs font-bold rounded-xl transition-all shadow-xs flex items-center justify-center gap-2 cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed"
              >
                {isSubmitting ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    <span>Verifying Invitation...</span>
                  </>
                ) : (
                  <>
                    <ShieldCheck className="w-4 h-4 text-amber-300" />
                    <span>Verify Invitation</span>
                  </>
                )}
              </button>

              <button
                type="button"
                onClick={onCancel}
                disabled={isSubmitting}
                className="min-h-[44px] px-5 py-2.5 bg-white border border-[#D8C7B4] hover:bg-[#F3E9DD] text-[#38271C] text-xs font-bold rounded-xl transition-colors cursor-pointer disabled:opacity-60"
              >
                Cancel
              </button>
            </div>
          </form>
        )}

        {/* Step 2: Explicit Verification Preview & Confirmation */}
        {step === 'confirm' && verifiedPreview && (
          <div className="space-y-4">
            {/* Class > Section > Subject Breadcrumb Banner */}
            <div className="p-4 bg-[#F8F0E5] border border-[#D8C7B4] rounded-2xl flex items-center gap-3 shadow-2xs">
              <div className="w-10 h-10 rounded-xl bg-[#493222] text-amber-300 flex items-center justify-center shrink-0">
                <Layers className="w-5 h-5" />
              </div>
              <div className="text-xs text-[#38271C] min-w-0">
                <span className="text-[10px] font-bold uppercase tracking-wider text-[#806A56] block">
                  Target Class &amp; Section Assignment
                </span>
                <span className="font-serif font-bold text-sm sm:text-base text-[#493222] truncate block mt-0.5">
                  {verifiedPreview.className || 'Class'} &gt; {verifiedPreview.sectionName || verifiedPreview.assignedClass || 'Section'} &gt; {verifiedPreview.subjectName}
                </span>
              </div>
            </div>

            <div className="p-4 bg-[#EAF2E9] border border-[#C5DEC3] rounded-2xl flex items-center gap-3">
              <CheckCircle2 className="w-5 h-5 text-[#668064] shrink-0" />
              <div className="text-xs text-[#38271C]">
                <span className="font-bold block">Invitation Verified — Review Details Before Joining</span>
                <span className="text-[#493222]">
                  Confirm that this subject and section belong to your teaching schedule.
                </span>
              </div>
            </div>

            <div className="bg-white border border-[#E6D8C7] rounded-2xl p-4 space-y-2.5 text-xs">
              <div className="flex items-center justify-between gap-2 pb-2 border-b border-[#E6D8C7]/70">
                <span className="text-[#806A56]">Subject Name</span>
                <span className="font-bold text-[#38271C] text-right">
                  {verifiedPreview.subjectName}{' '}
                  {verifiedPreview.subjectCode ? `(${verifiedPreview.subjectCode})` : ''}
                </span>
              </div>

              <div className="flex items-center justify-between gap-2">
                <span className="text-[#806A56] flex items-center gap-1.5">
                  <Layers className="w-3.5 h-3.5" />
                  <span>Class &amp; Section</span>
                </span>
                <span className="px-2 py-0.5 bg-[#EFE3D3] text-[#493222] font-extrabold rounded-md border border-[#D8C7B4] text-right">
                  {formatTeacherClassSectionBadge(verifiedPreview)}
                </span>
              </div>

              {verifiedPreview.academicSession && (
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[#806A56]">Academic Session</span>
                  <span className="font-semibold text-[#38271C] text-right">
                    {verifiedPreview.academicSession}
                  </span>
                </div>
              )}

              <div className="flex items-center justify-between gap-2">
                <span className="text-[#806A56] flex items-center gap-1.5">
                  <Building2 className="w-3.5 h-3.5" />
                  <span>Institution</span>
                </span>
                <span className="font-semibold text-[#38271C] text-right">
                  {verifiedPreview.institutionName}
                </span>
              </div>

              <div className="flex items-center justify-between gap-2">
                <span className="text-[#806A56]">Teacher Identity</span>
                <span className="font-mono font-semibold text-[#38271C] text-right">
                  {verifiedPreview.teacherIdentity?.name || currentUser.name} ·{' '}
                  {verifiedPreview.teacherIdentity?.email || currentUser.email}
                </span>
              </div>

              <div className="flex items-center justify-between gap-2 pt-1 border-t border-[#E6D8C7]/70">
                <span className="text-[#806A56]">Validity / Status</span>
                <span className="px-2.5 py-0.5 bg-[#EAF2E9] text-[#668064] font-bold rounded-md text-[11px] uppercase">
                  {verifiedPreview.status} · {verifiedPreview.remainingUses} of {verifiedPreview.maxUses}{' '}
                  slot(s) left
                </span>
              </div>
            </div>

            <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2.5">
              <button
                type="button"
                onClick={handleConfirmJoin}
                disabled={isSubmitting}
                className="flex-1 min-h-[44px] px-5 py-2.5 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] text-xs font-bold rounded-xl transition-all shadow-xs flex items-center justify-center gap-2 cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed"
              >
                {isSubmitting ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    <span>Adding Teaching Subject...</span>
                  </>
                ) : (
                  <>
                    <CheckCircle2 className="w-4 h-4 text-amber-300" />
                    <span>Confirm & Join Subject</span>
                  </>
                )}
              </button>

              <button
                type="button"
                onClick={handleResetToEnter}
                disabled={isSubmitting}
                className="min-h-[44px] px-5 py-2.5 bg-white border border-[#D8C7B4] hover:bg-[#F3E9DD] text-[#38271C] text-xs font-bold rounded-xl transition-colors cursor-pointer disabled:opacity-60"
              >
                Cancel
              </button>
            </div>
          </div>
        )}

        {/* Step 3: Redemption Success State */}
        {step === 'success' && (
          <div className="space-y-4 text-center py-2">
            <div className="w-14 h-14 rounded-2xl bg-[#EAF2E9] border border-[#C5DEC3] text-[#668064] flex items-center justify-center mx-auto">
              <CheckCircle2 className="w-7 h-7" />
            </div>

            <div className="space-y-1.5">
              <h2 className="text-lg font-bold text-[#38271C]">
                {joinedAssignment?.subjectName || 'Teaching Subject'} Added
              </h2>
              <p className="text-xs text-[#493222] font-medium max-w-md mx-auto leading-relaxed">
                Subject added successfully. You can now switch to this subject from your dashboard.
              </p>
              {joinedAssignment && (
                <div className="flex items-center justify-center gap-2 flex-wrap pt-1">
                  {joinedAssignment.subjectCode && (
                    <span className="px-2 py-0.5 bg-[#493222] text-[#FFF9F1] text-[10px] font-mono font-bold rounded-md">
                      {joinedAssignment.subjectCode}
                    </span>
                  )}
                  <span className="px-2.5 py-0.5 bg-[#EFE3D3] text-[#493222] text-[11px] font-extrabold rounded-md border border-[#D8C7B4]">
                    {formatTeacherClassSectionBadge(joinedAssignment)}
                  </span>
                </div>
              )}
            </div>

            <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-center gap-2.5 pt-2">
              <button
                type="button"
                onClick={() => onSuccessGoToDashboard(joinedAssignment || undefined)}
                className="min-h-[44px] px-6 py-2.5 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] text-xs font-bold rounded-xl transition-all shadow-xs cursor-pointer"
              >
                Go to Subject Dashboard
              </button>

              <button
                type="button"
                onClick={() => {
                  setJoinedAssignment(null);
                  setVerifiedPreview(null);
                  setStep('enter');
                }}
                className="min-h-[44px] px-5 py-2.5 bg-white border border-[#D8C7B4] hover:bg-[#F3E9DD] text-[#38271C] text-xs font-bold rounded-xl transition-colors cursor-pointer"
              >
                Join Another Subject
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
