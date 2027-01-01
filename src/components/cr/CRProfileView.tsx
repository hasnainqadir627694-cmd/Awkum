import React, { useEffect, useState } from 'react';
import {
  ArrowLeft,
  ShieldCheck,
  GraduationCap,
  Building2,
  LogOut,
  Info,
  CheckCircle2,
  Camera,
  Trash2,
} from 'lucide-react';
import {
  AdminUser,
  ProfileImageMetadata,
  isUserCR,
  isUserGR,
  normalizeStudentGender,
  RepresentativeRoleType,
} from '../../data/adminData';
import { UserAvatar } from '../common/UserAvatar';
import { PwaNotificationSetupCard } from '../common/PwaNotificationSetupCard';
import { ProfileImageModal } from '../screens/ProfileImageModal';
import { subscribeToProfileImageSync } from '../../lib/profileImageService';

interface CRProfileViewProps {
  currentUser: AdminUser;
  representativeMode?: RepresentativeRoleType;
  onBackToDashboard: () => void;
  onReturnToStudentPortal: () => void;
  onLogout: () => void;
}

export const CRProfileView: React.FC<CRProfileViewProps> = ({
  currentUser,
  representativeMode,
  onBackToDashboard,
  onReturnToStudentPortal,
  onLogout,
}) => {
  const isGR =
    representativeMode === 'gr' ||
    (!representativeMode && isUserGR(currentUser) && !isUserCR(currentUser));
  const repShort = isGR ? 'GR' : 'CR';
  const repFull = isGR ? 'Girl Representative' : 'Class Representative';
  const resolvedGender = normalizeStudentGender(currentUser.gender, isGR ? 'female' : 'male');
  const assignedClass = currentUser.assignedClass || '';
  const studentId = currentUser.studentId || currentUser.id;
  const department = currentUser.department || 'Computer Science & Software Engineering';

  const [profileImageOverride, setProfileImageOverride] = useState<
    ProfileImageMetadata | null | undefined
  >(undefined);
  const [isPhotoModalOpen, setIsPhotoModalOpen] = useState(false);
  const [initialRemoveConfirm, setInitialRemoveConfirm] = useState(false);

  useEffect(() => {
    setProfileImageOverride(undefined);
  }, [currentUser.uid, currentUser.profileImage?.publicId, currentUser.profileImage?.version]);

  useEffect(() => {
    const uid = currentUser.uid || currentUser.id;
    if (!uid) return;
    return subscribeToProfileImageSync((event) => {
      if (event.uid !== uid) return;
      setProfileImageOverride(event.profileImage);
    });
  }, [currentUser.uid, currentUser.id]);

  const activeProfileImage =
    profileImageOverride !== undefined ? profileImageOverride : currentUser.profileImage ?? null;
  const hasPhoto = Boolean(activeProfileImage?.publicId);

  const openPhotoModal = (confirmRemove = false) => {
    setInitialRemoveConfirm(confirmRemove);
    setIsPhotoModalOpen(true);
  };

  return (
    <div className="space-y-4 md:pb-4">
      {/* 1. Top Header with Back to Dashboard */}
      <div className="flex items-center justify-between pt-1">
        <button
          onClick={onBackToDashboard}
          className="flex items-center gap-1.5 text-xs font-semibold text-[#806A56] hover:text-[#38271C] p-1.5 -ml-1 rounded-lg hover:bg-[#F3E9DD] transition-colors cursor-pointer"
        >
          <ArrowLeft className="w-4 h-4" />
          <span>Dashboard</span>
        </button>

        <span className="px-2.5 py-0.5 bg-[#493222] text-[#FFF9F1] text-[10px] font-bold rounded-md">
          {assignedClass || 'Unassigned'}
        </span>
      </div>

      <div>
        <h1 className="text-xl font-bold text-[#38271C] tracking-tight">
          {repShort} Profile &amp; Appointment
        </h1>
        <p className="text-xs text-[#806A56] mt-0.5">
          Verified academic profile and {repFull} authorization details
        </p>
      </div>

      {/* 2 & 3. Two-column desktop layout for Identity + Governance/PWA */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
      {/* 2. Primary Identity Card */}
      <div className="lg:col-span-6 bg-white border border-[#E6D8C7] rounded-3xl p-5 shadow-2xs space-y-4">
        <div className="flex items-center gap-4">
          <button
            type="button"
            onClick={() => openPhotoModal(false)}
            aria-label={hasPhoto ? 'Change profile photo' : 'Add profile photo'}
            className="relative group shrink-0 rounded-2xl focus:outline-none focus:ring-2 focus:ring-[#493222] cursor-pointer"
          >
            <UserAvatar
              name={currentUser.name}
              target={{
                uid: currentUser.uid,
                id: currentUser.id,
                email: currentUser.email,
                assignedClass,
                profileImage: activeProfileImage,
              }}
              viewer={{ ...currentUser, profileImage: activeProfileImage }}
              portalContext="cr_portal"
              fallbackAvatarUrl={currentUser.avatarUrl}
              size="lg"
              shape="rounded"
              tone="dark"
              className="w-16 h-16 sm:w-16 sm:h-16 rounded-2xl shadow-sm border-2 border-[#E6D8C7]"
            />
            <span className="absolute -bottom-1 -right-1 w-6 h-6 rounded-full bg-[#493222] text-[#FFF9F1] border-2 border-white shadow-sm flex items-center justify-center group-hover:bg-[#38271C] transition-colors">
              <Camera className="w-3 h-3" />
            </span>
          </button>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <h2 className="text-base sm:text-lg font-bold text-[#38271C] truncate">
                {currentUser.name}
              </h2>
              <span className="px-2 py-0.5 bg-[#EAF2E9] text-[#668064] text-[10px] font-bold rounded-full shrink-0 flex items-center gap-1">
                <CheckCircle2 className="w-3 h-3" /> Active {repShort}
              </span>
            </div>
            <p className="text-xs text-[#806A56] font-mono mt-0.5 truncate">
              {currentUser.email}
            </p>
            <div className="flex items-center gap-2 mt-1 flex-wrap">
              <span className="font-mono text-[11px] font-bold px-2 py-0.5 bg-[#EFE3D3] text-[#493222] rounded-md">
                ID: {studentId}
              </span>
              <span className="text-[11px] text-[#806A56]">
                Section {assignedClass || 'Unassigned'}
              </span>
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => openPhotoModal(false)}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-[#F8F0E5] hover:bg-[#EFE3D3] border border-[#E6D8C7] text-[11px] font-semibold text-[#493222] transition-colors cursor-pointer"
          >
            <Camera className="w-3.5 h-3.5" />
            <span>{hasPhoto ? 'Change Photo' : 'Add Photo'}</span>
          </button>

          {hasPhoto && (
            <button
              type="button"
              onClick={() => openPhotoModal(true)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-[#FDE8E4]/70 hover:bg-[#FDE8E4] border border-[#C84B31]/25 text-[11px] font-semibold text-[#C84B31] transition-colors cursor-pointer"
            >
              <Trash2 className="w-3.5 h-3.5" />
              <span>Remove Photo</span>
            </button>
          )}
        </div>

        {/* Detailed Information Grid */}
        <div className="pt-3 border-t border-[#E6D8C7] grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
          <div className="flex items-start gap-2.5 p-3 bg-[#F8F0E5]/70 rounded-xl">
            <Building2 className="w-4 h-4 text-[#493222] shrink-0 mt-0.5" />
            <div>
              <span className="text-[10px] font-bold text-[#806A56] uppercase block">Department</span>
              <span className="font-medium text-[#38271C]">{department}</span>
            </div>
          </div>

          <div className="flex items-start gap-2.5 p-3 bg-[#F8F0E5]/70 rounded-xl">
            <GraduationCap className="w-4 h-4 text-[#493222] shrink-0 mt-0.5" />
            <div>
              <span className="text-[10px] font-bold text-[#806A56] uppercase block">Institution</span>
              <span className="font-medium text-[#38271C]">Abdul Wali Khan University Mardan</span>
            </div>
          </div>
        </div>
      </div>

      {/* Right Column: Official Role & PWA Settings */}
      <div className="lg:col-span-6 space-y-4">
      {/* 3. Official Role & Authorization Card (Matching Screen 13) */}
      <div className="student-card bg-white border border-[#E9E2D9] rounded-3xl p-5 shadow-xs space-y-3">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <div className="w-8 h-8 rounded-xl bg-[#493222] text-[#FFF9F1] flex items-center justify-center">
              <ShieldCheck className="w-4 h-4 text-[#E6D8C7]" />
            </div>
            <div>
              <span className="font-bold text-xs text-[#38271C] block">
                {repFull} Authorization
              </span>
              <span className="text-[10px] text-[#806A56]">
                Assigned Section: <strong>{assignedClass || 'Unassigned'}</strong> · Scope: <strong>{isGR ? 'Girls Track' : 'Boys Track'}</strong>
              </span>
            </div>
          </div>

          <span className="px-2.5 py-1 bg-[#668064] text-white text-[10px] font-bold rounded-full shadow-2xs">
            Active Status
          </span>
        </div>

        <div className="p-3 bg-white border border-[#E6D8C7] rounded-xl flex items-start gap-2.5 text-xs text-[#806A56]">
          <Info className="w-4 h-4 text-[#493222] shrink-0 mt-0.5" />
          <p className="leading-relaxed">
            <strong className="text-[#38271C]">Assigned by Master Admin:</strong> Only the Master Administrator can appoint, reassign, or revoke your {repFull} status. Your normal Student Portal features remain completely available to you at all times.
          </p>
        </div>

        {/* Action Buttons */}
        <div className="pt-2 space-y-2">
          <button
            type="button"
            onClick={onReturnToStudentPortal}
            className="w-full py-2.5 px-4 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] rounded-xl text-xs font-bold transition-all shadow-xs flex items-center justify-center gap-2 cursor-pointer active:scale-98"
          >
            <ArrowLeft className="w-4 h-4" />
            <span>Switch to Student Portal</span>
          </button>

          <button
            type="button"
            onClick={onLogout}
            className="w-full py-2.5 px-4 bg-white hover:bg-[#FDE8E4] border border-[#E6D8C7] hover:border-[#F5C2B8] text-[#C84B31] rounded-xl text-xs font-bold transition-colors flex items-center justify-center gap-2 cursor-pointer"
          >
            <LogOut className="w-4 h-4" />
            <span>Sign Out of Account</span>
          </button>
        </div>
      </div>

      {/* 4. PWA App Installation & Device Notifications */}
      <PwaNotificationSetupCard
        uid={currentUser.uid || currentUser.id}
        email={currentUser.email}
        role={isGR ? 'gr' : 'cr'}
        roles={currentUser.roles || (isGR ? ['student', 'gr'] : ['student', 'cr'])}
        gender={resolvedGender}
        isCR={isUserCR(currentUser)}
        isGR={isUserGR(currentUser)}
        classId={currentUser.classId || null}
        sectionId={currentUser.sectionId || null}
        assignedClass={assignedClass || null}
        compact
      />
      </div>
      </div>

      <ProfileImageModal
        isOpen={isPhotoModalOpen}
        onClose={() => {
          setIsPhotoModalOpen(false);
          setInitialRemoveConfirm(false);
        }}
        displayName={currentUser.name}
        department={department}
        portalContext="cr_portal"
        initialConfirmRemove={initialRemoveConfirm}
        currentProfileImage={activeProfileImage}
        viewer={{ ...currentUser, profileImage: activeProfileImage }}
        onSaved={(meta) => {
          setProfileImageOverride(meta);
        }}
        onRemoved={() => {
          setProfileImageOverride(null);
        }}
      />
    </div>
  );
};
