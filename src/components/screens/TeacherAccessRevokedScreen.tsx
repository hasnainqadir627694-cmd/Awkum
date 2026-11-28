import React from 'react';
import {
  ShieldAlert,
  LogOut,
  Mail,
  Clock,
  BookOpen,
  CheckCircle2,
  ExternalLink,
  Building,
} from 'lucide-react';
import { AdminUser } from '../../data/adminData';
import { AwkumEmblem } from '../common/AwkumLogo';

interface TeacherAccessRevokedScreenProps {
  user: AdminUser;
  onLogout: () => void;
  revocationDetails?: {
    revokedAt?: string;
    revokedBy?: string;
    reason?: string;
    subjectName?: string;
  };
}

export const TeacherAccessRevokedScreen: React.FC<TeacherAccessRevokedScreenProps> = ({
  user,
  onLogout,
  revocationDetails,
}) => {
  const formatSafeDate = (val: any): string => {
    if (!val) return 'Recently Revoked';
    try {
      if (typeof val === 'string') {
        const d = new Date(val);
        if (!isNaN(d.getTime())) {
          return d.toLocaleDateString('en-US', {
            month: 'short',
            day: 'numeric',
            year: 'numeric',
            hour: '2-digit',
            minute: '2-digit',
          });
        }
      }
      if (typeof val?.toDate === 'function') {
        return val.toDate().toLocaleDateString('en-US', {
          month: 'short',
          day: 'numeric',
          year: 'numeric',
        });
      }
    } catch {}
    return 'Recently Revoked';
  };

  const revocationDate =
    user.teacherRevokedAt ||
    revocationDetails?.revokedAt ||
    null;

  const previousSubjects =
    user.teacherRevocationSubject ||
    (user.assignedSubjects && user.assignedSubjects.length > 0
      ? user.assignedSubjects.join(', ')
      : revocationDetails?.subjectName || 'Course Curriculum Assignment');

  const revocationReason =
    user.teacherRevocationReason ||
    revocationDetails?.reason ||
    'Revoked by Master Administrator during faculty role governance.';

  const masterAdminEmail = 'hasnainbuilds724656@gmail.com';
  const revokedByAdmin =
    user.teacherRevokedBy ||
    revocationDetails?.revokedBy ||
    masterAdminEmail;

  return (
    <div className="min-h-screen bg-[#F8F0E5] text-[#38271C] flex flex-col justify-between selection:bg-[#493222] selection:text-[#FFF9F1]">
      <div className="w-full max-w-xl mx-auto flex-1 flex flex-col justify-center p-4 sm:p-6 my-auto">
        {/* Main Card */}
        <div className="bg-[#FFFDF9] border border-[#E6D8C7] rounded-3xl p-6 sm:p-8 shadow-sm space-y-6 text-center">
          {/* Header Brand */}
          <div className="flex flex-col items-center gap-2">
            <AwkumEmblem size={52} className="shadow-xs rounded-full" />
            <span className="font-serif font-bold text-sm tracking-wide text-[#38271C]">
              Abdul Wali Khan University Mardan
            </span>
            <span className="text-[11px] text-[#806A56] uppercase tracking-wider font-semibold">
              Garden Campus · Academic Portal Governance
            </span>
          </div>

          {/* Revocation Warning Icon & Title */}
          <div className="space-y-3 pt-2">
            <div className="w-16 h-16 rounded-2xl bg-red-100 text-red-700 border border-red-200 flex items-center justify-center mx-auto shadow-xs">
              <ShieldAlert className="w-8 h-8" />
            </div>

            <div className="space-y-1">
              <div className="inline-flex items-center gap-1.5 px-3 py-1 bg-red-50 text-red-800 border border-red-200 rounded-full text-xs font-bold">
                <span className="w-2 h-2 rounded-full bg-red-600" />
                <span>Authorization Terminated</span>
              </div>
              <h1 className="text-xl sm:text-2xl font-bold text-[#38271C] pt-1">
                Teacher Access Revoked
              </h1>
            </div>

            <p className="text-xs sm:text-sm text-[#493222] max-w-md mx-auto leading-relaxed">
              Your Teacher role has been revoked by the Master Administrator. Both Teacher Portal access and Student Portal access are disabled under this revocation notice until re-authorized by administration.
            </p>
          </div>

          {/* Dynamic Confirmed Details Card */}
          <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl p-4 sm:p-5 text-left space-y-3 text-xs">
            <div className="flex items-center justify-between pb-2 border-b border-[#E6D8C7]">
              <span className="font-bold text-[#38271C] uppercase tracking-wider text-[11px]">
                Account & Governance Status
              </span>
              <span className="px-2 py-0.5 bg-red-100 text-red-800 text-[10px] font-bold rounded-md">
                Access Revoked
              </span>
            </div>

            <div className="space-y-2">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-1">
                <span className="text-[#806A56] flex items-center gap-1.5">
                  <Mail className="w-3.5 h-3.5" />
                  Account Email:
                </span>
                <span className="font-mono font-bold text-[#38271C] truncate">{user.email}</span>
              </div>

              {revocationDate && (
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-1">
                  <span className="text-[#806A56] flex items-center gap-1.5">
                    <Clock className="w-3.5 h-3.5" />
                    Revocation Date:
                  </span>
                  <span className="font-medium text-[#38271C]">{formatSafeDate(revocationDate)}</span>
                </div>
              )}

              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-1">
                <span className="text-[#806A56] flex items-center gap-1.5">
                  <BookOpen className="w-3.5 h-3.5" />
                  Course Subject:
                </span>
                <span className="font-bold text-[#38271C] truncate">{previousSubjects}</span>
              </div>

              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-1">
                <span className="text-[#806A56] flex items-center gap-1.5">
                  <Building className="w-3.5 h-3.5" />
                  Revoked By:
                </span>
                <span className="font-mono font-semibold text-[#38271C] truncate">{revokedByAdmin}</span>
              </div>

              <div className="pt-2 border-t border-[#F0E4D4] flex flex-col gap-1">
                <span className="text-[#806A56]">Administrative Reason:</span>
                <p className="text-[#38271C] font-medium leading-relaxed bg-[#F8F0E5] p-2.5 rounded-xl border border-[#E6D8C7]">
                  {revocationReason}
                </p>
              </div>
            </div>

            {/* Preserved Data Notice */}
            <div className="p-3 bg-[#EAF2E9] border border-[#C5DCC3] rounded-xl text-[11px] text-[#4A5B49] flex items-start gap-2">
              <CheckCircle2 className="w-4 h-4 text-[#668064] shrink-0 mt-0.5" />
              <p className="leading-relaxed">
                <strong>Historical Records Preserved:</strong> Your university credentials, submitted coursework, grade sheets, lecture documents, and attendance records remain permanently stored and preserved.
              </p>
            </div>
          </div>

          {/* University Support Guidance */}
          <div className="text-xs text-[#806A56] leading-relaxed max-w-md mx-auto">
            If you believe this action was taken in error or require subject reallocation, please contact the Department Chairperson or university administration.
          </div>

          {/* Action Buttons */}
          <div className="flex flex-col sm:flex-row items-center justify-center gap-3 pt-2">
            <button
              type="button"
              onClick={onLogout}
              className="w-full sm:w-auto px-6 py-2.5 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] text-xs font-bold rounded-xl shadow-xs transition-all cursor-pointer flex items-center justify-center gap-2 active:scale-95"
            >
              <LogOut className="w-4 h-4" />
              <span>Sign Out</span>
            </button>

            <a
              href={`mailto:${masterAdminEmail}?subject=AWKUM%20ClassHub%20Teacher%20Access%20Revocation%20Inquiry%20(${encodeURIComponent(user.email)})`}
              className="w-full sm:w-auto px-5 py-2.5 bg-white hover:bg-[#F3E9DD] text-[#38271C] text-xs font-bold rounded-xl border border-[#E6D8C7] transition-all flex items-center justify-center gap-2"
            >
              <Mail className="w-4 h-4 text-[#806A56]" />
              <span>Contact Administration</span>
              <ExternalLink className="w-3 h-3 text-[#806A56]" />
            </a>
          </div>
        </div>

        {/* Footer Institutional Note */}
        <p className="text-center text-[11px] text-[#806A56] mt-4">
          AWKUM ClassHub · Department of Computer Science & Software Engineering
        </p>
      </div>
    </div>
  );
};
