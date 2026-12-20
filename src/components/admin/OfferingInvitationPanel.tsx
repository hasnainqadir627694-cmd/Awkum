import React, { useState } from 'react';
import {
  KeyRound,
  Copy,
  Check,
  Share2,
  RefreshCw,
  ShieldAlert,
  Clock,
  CheckCircle2,
  XCircle,
  ChevronDown,
  ChevronUp,
  MessageSquareShare,
  Lock,
} from 'lucide-react';
import { SubjectConfig, SubjectInvitation } from '../../data/adminData';
import {
  generateTeacherInvitation,
  revokeTeacherInvitation,
} from '../../lib/teacherInvitationService';
import {
  computeEffectiveInvitationStatus,
  isStandardInvitationCode,
  OfferingAssignmentLifecycleResult,
} from '../../lib/multiSubjectTeachingPolicy';

export interface NewlyGeneratedCredentials {
  invitationId: string;
  offeringId: string;
  code: string;
  password: string;
  expiresAt: string | null;
  maxUses: number;
}

interface OfferingInvitationPanelProps {
  offering: SubjectConfig;
  classId: string;
  classNameLabel: string;
  sectionId: string;
  sectionNameLabel: string;
  adminEmail: string;
  lifecycle: OfferingAssignmentLifecycleResult;
  offeringInvitations: SubjectInvitation[];
  hasActiveTeacher: boolean;
  newlyGenerated: NewlyGeneratedCredentials | null;
  onCredentialsGenerated: (creds: NewlyGeneratedCredentials) => void;
  onClearCredentials: () => void;
  onNotify: (type: 'success' | 'error', text: string) => void;
}

function formatDateTime(iso?: string | null): string {
  if (!iso) return '—';
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return String(iso);
  return new Date(ms).toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

function toLocalDateTimeInput(offsetHours: number): string {
  const target = new Date(Date.now() + offsetHours * 60 * 60 * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${target.getFullYear()}-${pad(target.getMonth() + 1)}-${pad(target.getDate())}T${pad(
    target.getHours()
  )}:${pad(target.getMinutes())}`;
}

export const OfferingInvitationPanel: React.FC<OfferingInvitationPanelProps> = ({
  offering,
  classId,
  classNameLabel,
  sectionId,
  sectionNameLabel,
  adminEmail,
  lifecycle,
  offeringInvitations,
  hasActiveTeacher,
  newlyGenerated,
  onCredentialsGenerated,
  onClearCredentials,
  onNotify,
}) => {
  const [expiresAtInput, setExpiresAtInput] = useState<string>('');
  const [maxUsesInput, setMaxUsesInput] = useState<number>(1);
  const [boundEmailInput, setBoundEmailInput] = useState<string>('');
  const [isGenerating, setIsGenerating] = useState(false);
  const [isRevokingInv, setIsRevokingInv] = useState(false);
  const [confirmRegenerate, setConfirmRegenerate] = useState(false);
  const [confirmRevokeInv, setConfirmRevokeInv] = useState(false);
  const [showHistory, setShowHistory] = useState(false);

  const [copiedCode, setCopiedCode] = useState(false);
  const [copiedPassword, setCopiedPassword] = useState(false);
  const [copiedBundle, setCopiedBundle] = useState(false);
  const [sharedFeedback, setSharedFeedback] = useState(false);

  const latestInv = lifecycle.latestInvitation;
  const effectiveInvStatus = lifecycle.effectiveInvitationStatus;
  const hasUnusedLiveInvitation =
    Boolean(latestInv) &&
    (effectiveInvStatus === 'active' ||
      effectiveInvStatus === 'available' ||
      effectiveInvStatus === 'reserved' ||
      effectiveInvStatus === 'registration_pending_verification');
  const isLegacyUnusedInvitation =
    hasUnusedLiveInvitation &&
    Boolean(latestInv?.invitationCode) &&
    !isStandardInvitationCode(latestInv?.invitationCode);

  const activeNewCreds =
    newlyGenerated && newlyGenerated.offeringId === offering.id ? newlyGenerated : null;

  const formattedSection = sectionNameLabel.replace(/^section\s+/i, '').trim();
  const displayScope = `${classNameLabel} · Section ${formattedSection}`;

  const buildShareMessage = (code: string, password: string, expIso?: string | null, uses?: number) => {
    const lines = [
      'AWKUM ClassHub — Teacher Assignment Invitation',
      '',
      `Class: ${classNameLabel}`,
      `Section: Section ${formattedSection}`,
      `Subject: ${offering.name}`,
      `Subject Code: ${offering.code}`,
      '',
      `Invitation Code: ${code}`,
      `Invitation Password: ${password}`,
    ];
    if (expIso) lines.push(`Valid Until: ${formatDateTime(expIso)}`);
    if (uses && uses > 1) lines.push(`Usage Limit: ${uses} redemptions`);
    lines.push(
      '',
      'Open AWKUM ClassHub -> Teacher Registration and enter these credentials to verify your assignment and activate your Teacher Portal.'
    );
    return lines.join('\n');
  };

  const executeGenerate = async (revokePreviousUnused: boolean) => {
    setIsGenerating(true);
    setConfirmRegenerate(false);

    let isoExpiry: string | null = null;
    if (expiresAtInput.trim()) {
      const parsedMs = Date.parse(expiresAtInput);
      if (Number.isNaN(parsedMs) || parsedMs <= Date.now()) {
        setIsGenerating(false);
        onNotify('error', 'Expiry date and time must be in the future.');
        return;
      }
      isoExpiry = new Date(parsedMs).toISOString();
    }

    const parsedMaxUses = Math.max(1, Math.min(50, Math.floor(Number(maxUsesInput) || 1)));

    try {
      const res = await generateTeacherInvitation({
        subjectId: offering.id,
        sectionSubjectOfferingId: offering.id,
        adminEmail,
        subjectName: offering.name,
        subjectCode: offering.code,
        creditHours: offering.creditHours,
        classId,
        className: classNameLabel,
        sectionId,
        sectionName: formattedSection,
        assignedClass: displayScope,
        institutionId: offering.institutionId || 'awkum',
        institutionName: offering.institutionName,
        expiresAt: isoExpiry,
        maxUses: parsedMaxUses,
        boundTeacherEmail: boundEmailInput.trim() || null,
        revokePreviousUnused,
      });

      if (!res.success || !res.invitationCode || !res.invitationPassword) {
        onNotify('error', res.error || 'Failed to generate teacher invitation credentials.');
        return;
      }

      onCredentialsGenerated({
        invitationId: res.invitationId || res.invitation?.id || '',
        offeringId: offering.id,
        code: res.invitationCode,
        password: res.invitationPassword,
        expiresAt: isoExpiry,
        maxUses: parsedMaxUses,
      });
      onNotify(
        'success',
        revokePreviousUnused
          ? `New credentials generated for ${offering.name} (${displayScope}). Previous unused invitation was revoked.`
          : `Teacher invitation credentials generated for ${offering.name} (${displayScope}). Copy or share the one-time password now.`
      );
    } catch (err: any) {
      onNotify('error', err?.message || 'Unexpected error generating teacher credentials.');
    } finally {
      setIsGenerating(false);
    }
  };

  const handleRevokeUnusedInvitation = async () => {
    if (!latestInv) return;
    setIsRevokingInv(true);
    setConfirmRevokeInv(false);
    try {
      const res = await revokeTeacherInvitation({
        invitationId: latestInv.id,
        subjectId: offering.id,
        adminEmail,
        reason: 'Unused invitation revoked by Master Admin',
      });
      if (!res.success) {
        onNotify('error', res.error || 'Failed to revoke unused invitation.');
        return;
      }
      onClearCredentials();
      onNotify(
        'success',
        `Unused invitation ${latestInv.invitationCode} revoked. Existing teacher assignments (if any) remain untouched.`
      );
    } catch (err: any) {
      onNotify('error', err?.message || 'Unexpected error revoking invitation.');
    } finally {
      setIsRevokingInv(false);
    }
  };

  const handleCopyText = async (
    value: string,
    setter: React.Dispatch<React.SetStateAction<boolean>>
  ) => {
    try {
      await navigator.clipboard.writeText(value);
      setter(true);
      setTimeout(() => setter(false), 2200);
    } catch {
      onNotify('error', 'Clipboard access was blocked by the browser.');
    }
  };

  const handleShareCredentials = async () => {
    if (!activeNewCreds) return;
    const text = buildShareMessage(
      activeNewCreds.code,
      activeNewCreds.password,
      activeNewCreds.expiresAt,
      activeNewCreds.maxUses
    );

    if (typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
      try {
        await navigator.share({
          title: `AWKUM ClassHub — ${offering.code} Teacher Invitation`,
          text,
        });
        setSharedFeedback(true);
        setTimeout(() => setSharedFeedback(false), 2500);
        return;
      } catch (err: any) {
        if (err?.name === 'AbortError') return;
      }
    }

    await handleCopyText(text, setSharedFeedback);
  };

  const whatsappShareHref = activeNewCreds
    ? `https://wa.me/?text=${encodeURIComponent(
        buildShareMessage(
          activeNewCreds.code,
          activeNewCreds.password,
          activeNewCreds.expiresAt,
          activeNewCreds.maxUses
        )
      )}`
    : '';

  return (
    <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl p-5 sm:p-6 shadow-2xs space-y-5">
      {/* Section Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-3 border-b border-[#E6D8C7]">
        <div className="flex items-center gap-2.5">
          <div className="p-2 bg-[#EFE3D3] rounded-xl text-[#493222]">
            <KeyRound className="w-4 h-4" />
          </div>
          <div>
            <h3 className="text-sm font-bold text-[#38271C]">
              Teacher Invitation Credentials
            </h3>
            <p className="text-[11px] text-[#806A56]">
              Scoped exclusively to <span className="font-semibold text-[#493222]">{displayScope}</span> ·{' '}
              <span className="font-mono">{offering.code}</span>
            </p>
          </div>
        </div>

        <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-[#668064] bg-[#EAF2E9] border border-[#C5DEC3] px-2.5 py-1 rounded-lg self-start sm:self-auto">
          <Lock className="w-3 h-3" />
          <span>Salted Hash Storage Only</span>
        </span>
      </div>

      {/* Newly Generated One-Time Credentials Display */}
      {activeNewCreds && (
        <div className="p-4 sm:p-5 bg-[#EAF2E9]/70 border border-[#B5D3B3] rounded-2xl space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <CheckCircle2 className="w-4 h-4 text-[#2F4F2E] shrink-0" />
              <span className="text-xs font-bold text-[#2F4F2E]">
                One-Time Credentials Generated — Copy or Share Now
              </span>
            </div>
            <span className="text-[11px] font-semibold text-[#3D5C3B]">
              Plaintext password is shown once and never stored in Firestore
            </span>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <div className="p-3.5 bg-white border border-[#C5DEC3] rounded-xl space-y-1.5">
              <span className="text-[10px] font-bold uppercase tracking-wider text-[#806A56] block">
                Invitation Code
              </span>
              <div className="flex items-center justify-between gap-2">
                <code className="font-mono text-base sm:text-lg font-extrabold text-[#38271C] tracking-wider select-all">
                  {activeNewCreds.code}
                </code>
                <button
                  type="button"
                  onClick={() => handleCopyText(activeNewCreds.code, setCopiedCode)}
                  className="px-3 py-1.5 rounded-lg bg-[#493222] hover:bg-[#38271C] text-white text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer shrink-0"
                >
                  {copiedCode ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                  <span>{copiedCode ? 'Copied' : 'Copy'}</span>
                </button>
              </div>
            </div>

            <div className="p-3.5 bg-white border border-[#C5DEC3] rounded-xl space-y-1.5">
              <span className="text-[10px] font-bold uppercase tracking-wider text-[#806A56] block">
                One-Time Password
              </span>
              <div className="flex items-center justify-between gap-2">
                <code className="font-mono text-base sm:text-lg font-extrabold text-[#C84B31] select-all break-all">
                  {activeNewCreds.password}
                </code>
                <button
                  type="button"
                  onClick={() => handleCopyText(activeNewCreds.password, setCopiedPassword)}
                  className="px-3 py-1.5 rounded-lg bg-[#493222] hover:bg-[#38271C] text-white text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer shrink-0"
                >
                  {copiedPassword ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                  <span>{copiedPassword ? 'Copied' : 'Copy'}</span>
                </button>
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 pt-1">
            <button
              type="button"
              onClick={() =>
                handleCopyText(
                  buildShareMessage(
                    activeNewCreds.code,
                    activeNewCreds.password,
                    activeNewCreds.expiresAt,
                    activeNewCreds.maxUses
                  ),
                  setCopiedBundle
                )
              }
              className="px-3.5 py-2 rounded-xl bg-[#493222] hover:bg-[#38271C] text-white text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer"
            >
              {copiedBundle ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
              <span>{copiedBundle ? 'Full Message Copied' : 'Copy Invitation Bundle'}</span>
            </button>

            <button
              type="button"
              onClick={handleShareCredentials}
              className="px-3.5 py-2 rounded-xl bg-white hover:bg-[#F8F0E5] border border-[#C5DEC3] text-[#2F4F2E] text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer"
            >
              {sharedFeedback ? <Check className="w-3.5 h-3.5" /> : <Share2 className="w-3.5 h-3.5" />}
              <span>{sharedFeedback ? 'Shared / Copied' : 'Share Credentials'}</span>
            </button>

            <a
              href={whatsappShareHref}
              target="_blank"
              rel="noopener noreferrer"
              className="px-3.5 py-2 rounded-xl bg-white hover:bg-[#F8F0E5] border border-[#C5DEC3] text-[#2F4F2E] text-xs font-bold inline-flex items-center gap-1.5"
            >
              <MessageSquareShare className="w-3.5 h-3.5" />
              <span>Send via WhatsApp</span>
            </a>
          </div>
        </div>
      )}

      {/* Latest Existing Invitation Status Card */}
      {latestInv && (
        <div className="p-4 bg-white border border-[#E6D8C7] rounded-2xl space-y-3">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-xs font-bold text-[#38271C]">Latest Invitation:</span>
              <code className="font-mono text-xs font-bold text-[#493222] bg-[#F8F0E5] px-2 py-0.5 rounded border border-[#E6D8C7]">
                {latestInv.invitationCode || '—'}
              </code>
              <span
                className={`px-2 py-0.5 rounded text-[11px] font-bold border ${
                  effectiveInvStatus === 'claimed'
                    ? 'bg-[#EAF2E9] text-[#2F4F2E] border-[#C5DEC3]'
                    : effectiveInvStatus === 'reserved' ||
                      effectiveInvStatus === 'registration_pending_verification'
                    ? 'bg-amber-50 text-amber-900 border-amber-200'
                    : effectiveInvStatus === 'active' || effectiveInvStatus === 'available'
                    ? 'bg-[#F6EDE4] text-[#493222] border-[#DFC9B1]'
                    : 'bg-[#FDF0ED] text-[#B42318] border-[#F5C2C1]'
                }`}
              >
                {effectiveInvStatus === 'claimed'
                  ? 'Redeemed'
                  : effectiveInvStatus === 'reserved' ||
                    effectiveInvStatus === 'registration_pending_verification'
                  ? 'Awaiting Email Verification'
                  : effectiveInvStatus === 'active' || effectiveInvStatus === 'available'
                  ? 'Invitation Generated'
                  : effectiveInvStatus === 'expired'
                  ? 'Invitation Expired'
                  : 'Invitation Revoked'}
              </span>
            </div>

            <span className="text-[11px] font-mono text-[#806A56]">
              Uses: {latestInv.usedCount ?? (effectiveInvStatus === 'claimed' ? 1 : 0)} /{' '}
              {latestInv.maxUses ?? 1}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-[#806A56]">
            <span>Created: {formatDateTime(latestInv.createdAt)}</span>
            {latestInv.expiresAt && <span>Expires: {formatDateTime(latestInv.expiresAt)}</span>}
            {latestInv.boundTeacherEmail && (
              <span className="font-mono text-[#493222]">Bound Gmail: {latestInv.boundTeacherEmail}</span>
            )}
          </div>

          {/* Pending Email Verification Callout */}
          {(effectiveInvStatus === 'reserved' ||
            effectiveInvStatus === 'registration_pending_verification') && (
            <div className="p-3 bg-amber-50 border border-amber-200 rounded-xl text-xs text-amber-900 flex items-start gap-2">
              <Clock className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
              <div className="space-y-0.5">
                <p className="font-bold">Awaiting Registration Completion</p>
                <p className="text-[11px] text-amber-800">
                  Reserved by <span className="font-mono font-semibold">{latestInv.reservedForEmail || latestInv.teacherEmail}</span>
                  {latestInv.teacherName ? ` (${latestInv.teacherName})` : ''}. Assignment activates automatically only after email verification and server redemption.
                </p>
              </div>
            </div>
          )}

          {/* Legacy Format Unused Invitation Warning */}
          {isLegacyUnusedInvitation && (
            <div className="p-3 bg-amber-50 border border-amber-300 rounded-xl text-xs text-amber-950 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
              <div className="flex items-start gap-2">
                <ShieldAlert className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
                <div className="space-y-0.5">
                  <p className="font-bold">Legacy Format — Regeneration Required</p>
                  <p className="text-[11px] text-amber-900">
                    This unused invitation uses the older format ({latestInv?.invitationCode}). Regenerate it now to issue standardized <code className="font-mono font-bold">XXXX-XXXX</code> and <code className="font-mono font-bold">xxx-xxx-xxx</code> credentials.
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => executeGenerate(true)}
                disabled={isGenerating}
                className="px-3 py-1.5 rounded-xl bg-[#493222] hover:bg-[#38271C] text-white text-xs font-bold inline-flex items-center gap-1.5 shrink-0 cursor-pointer disabled:opacity-50"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${isGenerating ? 'animate-spin' : ''}`} />
                <span>{isGenerating ? 'Regenerating...' : 'Regenerate Now'}</span>
              </button>
            </div>
          )}

          {/* Revoke Unused Invitation Action */}
          {hasUnusedLiveInvitation && (
            <div className="pt-2 border-t border-[#F1E6D8] flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <span className="text-[11px] text-[#806A56]">
                Revoking an unused invitation blocks future claims without affecting any already-assigned teacher.
              </span>
              {!confirmRevokeInv ? (
                <button
                  type="button"
                  onClick={() => setConfirmRevokeInv(true)}
                  disabled={isRevokingInv}
                  className="px-3 py-1.5 rounded-xl bg-white hover:bg-[#FDF0ED] border border-[#F5C2C1] text-[#C84B31] text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer shrink-0 self-start sm:self-auto"
                >
                  <XCircle className="w-3.5 h-3.5" />
                  <span>Revoke Unused Invitation</span>
                </button>
              ) : (
                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={handleRevokeUnusedInvitation}
                    disabled={isRevokingInv}
                    className="px-3 py-1.5 rounded-xl bg-[#C84B31] hover:bg-[#A63A23] text-white text-xs font-bold cursor-pointer disabled:opacity-50"
                  >
                    {isRevokingInv ? 'Revoking...' : 'Confirm Revoke'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmRevokeInv(false)}
                    className="px-3 py-1.5 rounded-xl bg-[#F8F0E5] border border-[#E6D8C7] text-xs font-bold text-[#493222] cursor-pointer"
                  >
                    Cancel
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* Credential Generation Configuration Form */}
      <div className="p-4 bg-[#F8F0E5] border border-[#E6D8C7] rounded-2xl space-y-3.5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-1">
          <h4 className="text-xs font-bold text-[#38271C]">
            {hasUnusedLiveInvitation
              ? 'Regenerate Invitation Credentials'
              : hasActiveTeacher
              ? 'Issue Additional / Replacement Invitation'
              : 'Generate Teacher Credentials'}
          </h4>
          <span className="text-[11px] text-[#806A56]">
            Bound strictly to offering <code className="font-mono text-[#493222]">{offering.id}</code>
          </span>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          {/* Expiry */}
          <div className="space-y-1">
            <div className="flex items-center justify-between">
              <label
                htmlFor="invite-expires-at"
                className="text-[10px] font-bold uppercase tracking-wider text-[#806A56]"
              >
                Expiry (Optional)
              </label>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => setExpiresAtInput(toLocalDateTimeInput(24))}
                  className="text-[10px] font-bold text-[#493222] hover:underline cursor-pointer"
                >
                  24h
                </button>
                <span className="text-[#D4C3B0]">·</span>
                <button
                  type="button"
                  onClick={() => setExpiresAtInput(toLocalDateTimeInput(24 * 7))}
                  className="text-[10px] font-bold text-[#493222] hover:underline cursor-pointer"
                >
                  7d
                </button>
                {expiresAtInput && (
                  <>
                    <span className="text-[#D4C3B0]">·</span>
                    <button
                      type="button"
                      onClick={() => setExpiresAtInput('')}
                      className="text-[10px] font-bold text-[#C84B31] hover:underline cursor-pointer"
                    >
                      Clear
                    </button>
                  </>
                )}
              </div>
            </div>
            <input
              id="invite-expires-at"
              type="datetime-local"
              value={expiresAtInput}
              onChange={(e) => setExpiresAtInput(e.target.value)}
              className="w-full px-3 py-2 bg-white border border-[#E6D8C7] focus:border-[#493222] rounded-xl text-xs text-[#38271C] outline-none"
            />
          </div>

          {/* Usage Limit */}
          <div className="space-y-1">
            <label
              htmlFor="invite-max-uses"
              className="text-[10px] font-bold uppercase tracking-wider text-[#806A56] block"
            >
              Usage Limit (Max Claims)
            </label>
            <input
              id="invite-max-uses"
              type="number"
              min={1}
              max={50}
              value={maxUsesInput}
              onChange={(e) => setMaxUsesInput(Math.max(1, Math.min(50, Number(e.target.value) || 1)))}
              className="w-full px-3 py-2 bg-white border border-[#E6D8C7] focus:border-[#493222] rounded-xl text-xs font-mono font-bold text-[#38271C] outline-none"
            />
          </div>

          {/* Optional Bound Faculty Email */}
          <div className="space-y-1">
            <label
              htmlFor="invite-bound-email"
              className="text-[10px] font-bold uppercase tracking-wider text-[#806A56] block"
            >
              Bind to Faculty Gmail (Optional)
            </label>
            <input
              id="invite-bound-email"
              type="email"
              value={boundEmailInput}
              onChange={(e) => setBoundEmailInput(e.target.value)}
              placeholder="teacher@gmail.com"
              className="w-full px-3 py-2 bg-white border border-[#E6D8C7] focus:border-[#493222] rounded-xl text-xs text-[#38271C] outline-none"
            />
          </div>
        </div>

        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-1">
          <p className="text-[11px] text-[#806A56]">
            Each section-subject offering maintains independent credentials even when {offering.code} exists in other sections.
          </p>

          {hasUnusedLiveInvitation && confirmRegenerate ? (
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => executeGenerate(true)}
                disabled={isGenerating}
                className="px-4 py-2.5 rounded-xl bg-[#493222] hover:bg-[#38271C] text-white text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${isGenerating ? 'animate-spin' : ''}`} />
                <span>{isGenerating ? 'Regenerating...' : 'Confirm & Supersede Unused'}</span>
              </button>
              <button
                type="button"
                onClick={() => setConfirmRegenerate(false)}
                className="px-3 py-2.5 rounded-xl bg-white border border-[#E6D8C7] text-xs font-bold text-[#493222] cursor-pointer"
              >
                Cancel
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => {
                if (hasUnusedLiveInvitation) {
                  setConfirmRegenerate(true);
                } else {
                  executeGenerate(false);
                }
              }}
              disabled={isGenerating}
              className="px-4 py-2.5 rounded-xl bg-[#493222] hover:bg-[#38271C] text-white text-xs font-bold inline-flex items-center justify-center gap-2 transition-colors cursor-pointer disabled:opacity-50 shrink-0"
            >
              {isGenerating ? (
                <RefreshCw className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <KeyRound className="w-3.5 h-3.5" />
              )}
              <span>
                {isGenerating
                  ? 'Generating Credentials...'
                  : hasUnusedLiveInvitation
                  ? 'Regenerate Teacher Credentials'
                  : 'Generate Teacher Credentials'}
              </span>
            </button>
          )}
        </div>

        {confirmRegenerate && (
          <div className="p-3 bg-amber-50 border border-amber-200 rounded-xl text-[11px] text-amber-900 flex items-start gap-2">
            <ShieldAlert className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
            <span>
              Regenerating will immediately revoke the previous unused invitation ({latestInv?.invitationCode}) and issue fresh credentials for{' '}
              <strong>{displayScope}</strong>. Any already-redeemed teacher assignment will remain active.
            </span>
          </div>
        )}
      </div>

      {/* Collapsible Invitation History for this Offering */}
      {offeringInvitations.length > 1 && (
        <div className="border-t border-[#E6D8C7] pt-3">
          <button
            type="button"
            onClick={() => setShowHistory((v) => !v)}
            className="text-xs font-bold text-[#493222] inline-flex items-center gap-1.5 cursor-pointer"
          >
            {showHistory ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
            <span>Invitation History ({offeringInvitations.length})</span>
          </button>

          {showHistory && (
            <div className="mt-2.5 space-y-1.5">
              {offeringInvitations.map((inv) => {
                const eff = computeEffectiveInvitationStatus(inv);
                return (
                  <div
                    key={inv.id}
                    className="px-3 py-2 bg-white border border-[#E6D8C7] rounded-xl flex flex-wrap items-center justify-between gap-2 text-[11px]"
                  >
                    <div className="flex items-center gap-2">
                      <code className="font-mono font-bold text-[#38271C]">{inv.invitationCode}</code>
                      <span className="text-[#806A56] capitalize">{eff.replace(/_/g, ' ')}</span>
                    </div>
                    <div className="flex items-center gap-3 text-[#806A56]">
                      <span>
                        {inv.usedCount ?? 0}/{inv.maxUses ?? 1} uses
                      </span>
                      <span>{formatDateTime(inv.createdAt)}</span>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
