import React, { useState } from 'react';
import {
  X,
  Mail,
  Phone,
  Copy,
  Check,
  ShieldCheck,
  BookOpen,
  Calendar,
  Building2,
  History,
  UserCheck,
  AlertCircle,
} from 'lucide-react';
import { AdminUser, SubjectTeacherAssignment } from '../../data/adminData';
import type { SubjectRevocationHistoryItem } from '../../lib/subjectService';
import { formatTeacherClassSectionBadge } from '../../lib/multiSubjectTeachingPolicy';
import { UserAvatar } from '../common/UserAvatar';

export interface TeacherProfileModalData {
  teacherUid: string;
  teacherName: string;
  teacherEmail: string;
  teacherWhatsappNumber: string | null;
  userRecord: AdminUser | null;
  activeAssignments: SubjectTeacherAssignment[];
  revokedAssignments: SubjectTeacherAssignment[];
  revocationHistory?: SubjectRevocationHistoryItem[];
  isLoadingHistory?: boolean;
}

interface TeacherProfileDrawerModalProps {
  profile: TeacherProfileModalData | null;
  adminEmail: string;
  onClose: () => void;
  onSelectOffering?: (offeringId: string) => void;
}

function formatDateReadable(iso?: string | null): string {
  if (!iso) return '—';
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) return String(iso);
  return new Date(parsed).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
}

export const TeacherProfileDrawerModal: React.FC<TeacherProfileDrawerModalProps> = ({
  profile,
  adminEmail,
  onClose,
  onSelectOffering,
}) => {
  const [copiedPhone, setCopiedPhone] = useState(false);
  const [copiedEmail, setCopiedEmail] = useState(false);

  if (!profile) return null;

  const {
    teacherUid,
    teacherName,
    teacherEmail,
    teacherWhatsappNumber,
    userRecord,
    activeAssignments,
    revokedAssignments,
    revocationHistory = [],
    isLoadingHistory = false,
  } = profile;

  const resolvedPhone =
    teacherWhatsappNumber ||
    userRecord?.whatsappNumber ||
    userRecord?.phone ||
    activeAssignments.find((a) => a.teacherWhatsappNumber)?.teacherWhatsappNumber ||
    null;

  const accountStatus = userRecord?.status || 'active';
  const teacherStatus = userRecord?.teacherStatus || (activeAssignments.length > 0 ? 'active' : 'none');
  const emailVerified = userRecord?.emailVerified === true;
  const registeredAt =
    userRecord?.registeredAt ||
    userRecord?.registeredDate ||
    activeAssignments[0]?.assignedAt ||
    null;

  const handleCopyPhone = async () => {
    if (!resolvedPhone) return;
    try {
      await navigator.clipboard.writeText(resolvedPhone);
      setCopiedPhone(true);
      setTimeout(() => setCopiedPhone(false), 2000);
    } catch {
      // Clipboard fallback ignored safely
    }
  };

  const handleCopyEmail = async () => {
    if (!teacherEmail) return;
    try {
      await navigator.clipboard.writeText(teacherEmail);
      setCopiedEmail(true);
      setTimeout(() => setCopiedEmail(false), 2000);
    } catch {
      // Clipboard fallback ignored safely
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 backdrop-blur-xs p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="teacher-profile-modal-title"
      onClick={onClose}
    >
      <div
        className="w-full max-w-2xl max-h-[88vh] bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl shadow-2xl flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="px-6 py-5 border-b border-[#E6D8C7] bg-[#F8F0E5] flex items-start justify-between gap-4">
          <div className="flex items-center gap-4 min-w-0">
            <UserAvatar
              name={teacherName}
              size="md"
              shape="rounded"
              tone="dark"
              portalContext="admin_portal"
              viewer={{ role: 'master_admin', email: adminEmail }}
              target={
                userRecord
                  ? {
                      uid: userRecord.uid || userRecord.id,
                      role: userRecord.role,
                      profileImage: userRecord.profileImage,
                    }
                  : null
              }
            />
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <h2
                  id="teacher-profile-modal-title"
                  className="text-lg font-bold text-[#38271C] truncate"
                >
                  {teacherName}
                </h2>
                <span
                  className={`px-2 py-0.5 rounded text-[11px] font-bold border ${
                    teacherStatus === 'active'
                      ? 'bg-[#EAF2E9] text-[#2F4F2E] border-[#C5DEC3]'
                      : teacherStatus === 'revoked'
                      ? 'bg-[#FDF0ED] text-[#B42318] border-[#F5C2C1]'
                      : 'bg-[#F8F0E5] text-[#806A56] border-[#E6D8C7]'
                  }`}
                >
                  {teacherStatus === 'active'
                    ? 'Active Teacher'
                    : teacherStatus === 'revoked'
                    ? 'Teacher Revoked'
                    : 'Faculty Account'}
                </span>
              </div>
              <p className="text-xs font-mono text-[#806A56] mt-0.5 truncate">
                UID: {teacherUid || userRecord?.uid || '—'}
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Close teacher profile"
            className="p-2 rounded-xl bg-[#FFF9F1] hover:bg-[#EFE3D3] border border-[#E6D8C7] text-[#493222] transition-colors cursor-pointer shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Scrollable Content */}
        <div className="p-6 overflow-y-auto space-y-5">
          {/* Contact & Verification Details */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="p-3.5 bg-white border border-[#E6D8C7] rounded-2xl space-y-1">
              <span className="text-[10px] font-bold uppercase tracking-wider text-[#806A56] flex items-center gap-1.5">
                <Mail className="w-3.5 h-3.5 text-[#493222]" />
                Registered Gmail
              </span>
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-mono font-semibold text-[#38271C] truncate">
                  {teacherEmail || '—'}
                </span>
                {teacherEmail && (
                  <button
                    type="button"
                    onClick={handleCopyEmail}
                    className="px-2 py-1 rounded-lg bg-[#F8F0E5] hover:bg-[#EFE3D3] border border-[#E6D8C7] text-[11px] font-bold text-[#493222] inline-flex items-center gap-1 cursor-pointer shrink-0"
                  >
                    {copiedEmail ? <Check className="w-3 h-3 text-[#668064]" /> : <Copy className="w-3 h-3" />}
                    <span>{copiedEmail ? 'Copied' : 'Copy'}</span>
                  </button>
                )}
              </div>
            </div>

            <div className="p-3.5 bg-white border border-[#E6D8C7] rounded-2xl space-y-1">
              <span className="text-[10px] font-bold uppercase tracking-wider text-[#806A56] flex items-center gap-1.5">
                <Phone className="w-3.5 h-3.5 text-[#668064]" />
                WhatsApp / Contact Number
              </span>
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-mono font-semibold text-[#38271C] truncate">
                  {resolvedPhone || 'Not provided on record'}
                </span>
                {resolvedPhone && (
                  <button
                    type="button"
                    onClick={handleCopyPhone}
                    className="px-2 py-1 rounded-lg bg-[#EAF2E9] hover:bg-[#DCEAD9] border border-[#C5DEC3] text-[11px] font-bold text-[#2F4F2E] inline-flex items-center gap-1 cursor-pointer shrink-0"
                  >
                    {copiedPhone ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                    <span>{copiedPhone ? 'Copied' : 'Copy'}</span>
                  </button>
                )}
              </div>
            </div>

            <div className="p-3.5 bg-white border border-[#E6D8C7] rounded-2xl space-y-1">
              <span className="text-[10px] font-bold uppercase tracking-wider text-[#806A56] flex items-center gap-1.5">
                <ShieldCheck className="w-3.5 h-3.5 text-[#493222]" />
                Account & Verification Status
              </span>
              <div className="flex items-center gap-2 flex-wrap text-xs font-semibold text-[#38271C]">
                <span className="inline-flex items-center gap-1">
                  {emailVerified ? (
                    <>
                      <UserCheck className="w-3.5 h-3.5 text-[#668064]" />
                      <span>Email Verified</span>
                    </>
                  ) : (
                    <>
                      <AlertCircle className="w-3.5 h-3.5 text-amber-600" />
                      <span>Verification Unconfirmed</span>
                    </>
                  )}
                </span>
                <span className="text-[#D4C3B0]">·</span>
                <span className="capitalize">{accountStatus}</span>
              </div>
            </div>

            <div className="p-3.5 bg-white border border-[#E6D8C7] rounded-2xl space-y-1">
              <span className="text-[10px] font-bold uppercase tracking-wider text-[#806A56] flex items-center gap-1.5">
                <Calendar className="w-3.5 h-3.5 text-[#493222]" />
                Registered / Assigned Date
              </span>
              <p className="text-xs font-semibold text-[#38271C]">{formatDateReadable(registeredAt)}</p>
              {userRecord?.department && (
                <p className="text-[11px] text-[#806A56] flex items-center gap-1 truncate">
                  <Building2 className="w-3 h-3 shrink-0" />
                  <span className="truncate">{userRecord.department}</span>
                </p>
              )}
            </div>
          </div>

          {/* Active Section-Subject Assignments */}
          <div className="space-y-2.5">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-bold uppercase tracking-wider text-[#493222] flex items-center gap-1.5">
                <BookOpen className="w-3.5 h-3.5" />
                Active Section-Subject Assignments ({activeAssignments.length})
              </h3>
            </div>

            {activeAssignments.length === 0 ? (
              <div className="p-4 bg-[#F8F0E5] border border-[#E6D8C7] rounded-2xl text-xs text-[#806A56]">
                No active subject assignments are currently held by this faculty member.
              </div>
            ) : (
              <div className="space-y-2">
                {activeAssignments.map((asg) => {
                  const scopeLabel = formatTeacherClassSectionBadge({
                    assignedClass: asg.assignedClass,
                    className: asg.className,
                    sectionName: asg.sectionName,
                  });
                  return (
                    <div
                      key={asg.id}
                      className="p-3.5 bg-white border border-[#E6D8C7] rounded-2xl flex flex-col sm:flex-row sm:items-center justify-between gap-2.5"
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="px-2 py-0.5 bg-[#493222] text-[#FFF9F1] font-mono text-[10px] font-bold rounded">
                            {asg.subjectCode || 'SUBJ'}
                          </span>
                          <span className="text-xs font-bold text-[#38271C]">{asg.subjectName}</span>
                          <span className="px-2 py-0.5 bg-[#EAF2E9] text-[#2F4F2E] border border-[#C5DEC3] rounded text-[10px] font-bold">
                            Teacher Assigned
                          </span>
                        </div>
                        <p className="text-[11px] text-[#806A56] mt-1">
                          {scopeLabel} · Assigned {formatDateReadable(asg.assignedAt)}
                        </p>
                      </div>
                      {onSelectOffering && (asg.sectionSubjectOfferingId || asg.subjectId) && (
                        <button
                          type="button"
                          onClick={() => {
                            onSelectOffering(asg.sectionSubjectOfferingId || asg.subjectId);
                            onClose();
                          }}
                          className="px-3 py-1.5 rounded-xl bg-[#F8F0E5] hover:bg-[#EFE3D3] border border-[#E6D8C7] text-[11px] font-bold text-[#493222] cursor-pointer shrink-0 self-start sm:self-auto"
                        >
                          Open Offering
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Historical Revoked Assignments & On-Demand Revocation History */}
          {(isLoadingHistory || revokedAssignments.length > 0 || revocationHistory.length > 0) && (
            <div className="space-y-2.5">
              <h3 className="text-xs font-bold uppercase tracking-wider text-[#806A56] flex items-center gap-1.5">
                <History className="w-3.5 h-3.5" />
                Revoked Assignment History ({Math.max(revokedAssignments.length, revocationHistory.length)})
              </h3>
              {isLoadingHistory && revokedAssignments.length === 0 && revocationHistory.length === 0 ? (
                <div className="p-3 bg-[#F8F0E5] border border-[#E6D8C7] rounded-xl text-xs text-[#806A56]">
                  Loading revocation history...
                </div>
              ) : (
                <div className="space-y-2">
                  {(revocationHistory.length > 0 ? revocationHistory : revokedAssignments).slice(0, 8).map((item: any) => {
                    const scopeLabel = item.subjectName
                      ? formatTeacherClassSectionBadge({
                          assignedClass: item.assignedClass,
                          className: item.className,
                          sectionName: item.sectionName,
                        })
                      : item.assignedClass || '';
                    const reasonText = item.revocationReason || item.reason || '';
                    return (
                      <div
                        key={item.id}
                        className="p-3 bg-[#F8F0E5] border border-[#E6D8C7] rounded-xl flex flex-col sm:flex-row sm:items-center justify-between gap-2"
                      >
                        <div className="min-w-0">
                          <div className="flex items-center gap-2 flex-wrap">
                            {item.subjectCode && (
                              <span className="font-mono text-[10px] font-bold text-[#493222]">
                                {item.subjectCode}
                              </span>
                            )}
                            <span className="text-xs font-semibold text-[#38271C]">{item.subjectName}</span>
                            <span className="text-[11px] font-bold text-[#C84B31]">
                              · Assignment Revoked
                            </span>
                          </div>
                          <p className="text-[11px] text-[#806A56] mt-0.5">
                            {scopeLabel ? `${scopeLabel} · ` : ''}Revoked {formatDateReadable(item.revokedAt)}
                            {reasonText ? ` · ${reasonText}` : ''}
                          </p>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-6 py-4 border-t border-[#E6D8C7] bg-[#F8F0E5] flex items-center justify-end gap-2">
          {resolvedPhone && (
            <button
              type="button"
              onClick={handleCopyPhone}
              className="px-4 py-2 rounded-xl bg-white hover:bg-[#EFE3D3] border border-[#E6D8C7] text-xs font-bold text-[#493222] inline-flex items-center gap-1.5 cursor-pointer"
            >
              {copiedPhone ? <Check className="w-3.5 h-3.5 text-[#668064]" /> : <Copy className="w-3.5 h-3.5" />}
              <span>{copiedPhone ? 'Contact Copied' : 'Copy Contact Number'}</span>
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 rounded-xl bg-[#493222] hover:bg-[#38271C] text-white text-xs font-bold cursor-pointer"
          >
            Done
          </button>
        </div>
      </div>
    </div>
  );
};
