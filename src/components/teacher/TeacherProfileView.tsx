import React, { useEffect, useState } from 'react';
import {
  LogOut,
  ShieldCheck,
  BookOpen,
  BookPlus,
  Building,
  Camera,
  Trash2,
  CheckCircle2,
  AlertCircle,
} from 'lucide-react';
import {
  AdminUser,
  ProfileImageMetadata,
  SubjectConfig,
  SubjectTeacherAssignment,
} from '../../data/adminData';
import { AwkumEmblem } from '../common/AwkumLogo';
import { UserAvatar } from '../common/UserAvatar';
import { ProfileImageModal } from '../screens/ProfileImageModal';
import { PwaNotificationSetupCard } from '../common/PwaNotificationSetupCard';
import { formatAssignmentSectionLabel } from '../../lib/multiSubjectTeachingPolicy';
import { subscribeToProfileImageSync } from '../../lib/profileImageService';

interface TeacherProfileViewProps {
  teacher: AdminUser;
  assignedSubjectsList: SubjectConfig[];
  activeAssignments?: SubjectTeacherAssignment[];
  onJoinAnotherSubject?: () => void;
  onProfileImageUpdated?: (metadata: ProfileImageMetadata | null) => void;
  onLogout: () => void;
}

export const TeacherProfileView: React.FC<TeacherProfileViewProps> = ({
  teacher,
  assignedSubjectsList,
  activeAssignments = [],
  onJoinAnotherSubject,
  onProfileImageUpdated,
  onLogout,
}) => {
  const [profileImageOverride, setProfileImageOverride] = useState<
    ProfileImageMetadata | null | undefined
  >(undefined);
  const [isPhotoModalOpen, setIsPhotoModalOpen] = useState(false);
  const [initialRemoveConfirm, setInitialRemoveConfirm] = useState(false);
  const [photoNotice, setPhotoNotice] = useState<{
    type: 'success' | 'warning';
    text: string;
  } | null>(null);

  useEffect(() => {
    setProfileImageOverride(undefined);
  }, [teacher.uid, teacher.profileImage?.publicId, teacher.profileImage?.version]);

  useEffect(() => {
    const targetUid = teacher.uid || teacher.id;
    if (!targetUid) return;
    return subscribeToProfileImageSync((event) => {
      if (event.uid !== targetUid) return;
      setProfileImageOverride(event.profileImage);
      onProfileImageUpdated?.(event.profileImage);
    });
  }, [teacher.uid, teacher.id, onProfileImageUpdated]);

  const activeProfileImage =
    profileImageOverride !== undefined ? profileImageOverride : teacher.profileImage ?? null;
  const hasPhoto = Boolean(activeProfileImage?.publicId);

  const effectiveTeacherViewer: AdminUser = {
    ...teacher,
    role: 'teacher',
    roles:
      Array.isArray(teacher.roles) && teacher.roles.includes('teacher')
        ? teacher.roles
        : [...(teacher.roles || []), 'teacher'],
    profileImage: activeProfileImage,
  };

  const broadcastTeacherProfileImage = (nextMeta: ProfileImageMetadata | null) => {
    setProfileImageOverride(nextMeta);
    onProfileImageUpdated?.(nextMeta);
    if (typeof window !== 'undefined') {
      window.dispatchEvent(
        new CustomEvent('classhub_user_role_changed', {
          detail: {
            ...teacher,
            profileImage: nextMeta,
            avatarUrl: '',
          },
        })
      );
    }
  };

  const openPhotoModal = (confirmRemove = false) => {
    setInitialRemoveConfirm(confirmRemove);
    setIsPhotoModalOpen(true);
  };

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
      {/* 1. Profile Header Card */}
      <div className="lg:col-span-5 bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl p-6 shadow-2xs space-y-4 text-center">
        <div className="relative inline-block mx-auto">
          <button
            type="button"
            onClick={() => openPhotoModal(false)}
            aria-label={hasPhoto ? 'Change profile photo' : 'Add profile photo'}
            className="group relative rounded-full focus:outline-none focus:ring-2 focus:ring-[#493222] focus:ring-offset-2 focus:ring-offset-[#FFF9F1] cursor-pointer"
          >
            <UserAvatar
              name={teacher.name || 'Teacher'}
              target={{
                uid: teacher.uid,
                id: teacher.id,
                email: teacher.email,
                role: 'teacher',
                roles: effectiveTeacherViewer.roles,
                teacherStatus: teacher.teacherStatus,
                assignedClass: teacher.assignedClass,
                profileImage: activeProfileImage,
              }}
              viewer={effectiveTeacherViewer}
              portalContext="teacher_portal"
              teacherSubjects={assignedSubjectsList}
              fallbackAvatarUrl={teacher.avatarUrl}
              size="lg"
              shape="circle"
              tone="dark"
              className="mx-auto shadow-md border-2 border-[#D8C7B4]"
            />
            <span className="absolute -bottom-0.5 -right-0.5 w-7 h-7 rounded-full bg-[#493222] text-[#FFF9F1] border-2 border-[#FFF9F1] shadow-sm flex items-center justify-center group-hover:bg-[#38271C] transition-colors">
              <Camera className="w-3.5 h-3.5" />
            </span>
          </button>
        </div>

        <div>
          <h1 className="text-xl font-bold text-[#38271C]">
            {teacher.name || 'Subject Instructor'}
          </h1>
          <p className="text-xs font-semibold text-[#806A56] mt-0.5 font-mono">
            {teacher.email}
          </p>
          <div className="mt-2 inline-flex items-center gap-1.5 px-3 py-1 bg-[#EAF2E9] text-[#668064] text-xs font-bold rounded-full border border-[#C5DEC3]">
            <ShieldCheck className="w-3.5 h-3.5" />
            <span>Authorized Subject Faculty</span>
          </div>
        </div>

        {/* Profile Photo Controls */}
        <div className="pt-2 border-t border-[#E6D8C7]/80 flex flex-col items-center gap-2">
          <div className="flex flex-wrap items-center justify-center gap-2">
            <button
              type="button"
              onClick={() => openPhotoModal(false)}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] text-xs font-semibold shadow-2xs transition-colors cursor-pointer"
            >
              <Camera className="w-3.5 h-3.5" />
              <span>{hasPhoto ? 'Change Photo' : 'Add Photo'}</span>
            </button>

            {hasPhoto && (
              <button
                type="button"
                onClick={() => openPhotoModal(true)}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-[#FDE8E4]/70 hover:bg-[#FDE8E4] text-[#C84B31] border border-[#C84B31]/25 text-xs font-semibold transition-colors cursor-pointer"
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>Remove Photo</span>
              </button>
            )}
          </div>
          <p className="text-[11px] text-[#806A56]">
            {hasPhoto
              ? 'Shown beside your name in scheduled classes for enrolled students.'
              : 'Upload a profile photo so students recognize you in their timetable.'}
          </p>
        </div>

        {photoNotice && (
          <div
            role="status"
            className={`p-3 rounded-2xl border text-xs font-medium flex items-start justify-center gap-2 text-left ${
              photoNotice.type === 'warning'
                ? 'bg-amber-50 border-amber-200 text-amber-900'
                : 'bg-[#EAF2E9] border-[#C5DEC3] text-[#446342]'
            }`}
          >
            {photoNotice.type === 'warning' ? (
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-amber-700" />
            ) : (
              <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5 text-[#668064]" />
            )}
            <span>{photoNotice.text}</span>
          </div>
        )}
      </div>

      {/* Right Column: Subjects, Department, PWA & Logout */}
      <div className="lg:col-span-7 space-y-4">
      {/* 2. Assigned Subjects Card */}
      <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl p-5 shadow-2xs space-y-3">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-sm font-bold text-[#38271C] flex items-center gap-2">
            <BookOpen className="w-4 h-4 text-[#493222]" />
            <span>
              Assigned University Subjects (
              {activeAssignments.length > 0 ? activeAssignments.length : assignedSubjectsList.length})
            </span>
          </h2>

          {onJoinAnotherSubject && (
            <button
              type="button"
              onClick={onJoinAnotherSubject}
              className="text-xs font-bold text-[#493222] hover:underline flex items-center gap-1 cursor-pointer"
            >
              <BookPlus className="w-3.5 h-3.5 text-amber-700" />
              <span>Add Another</span>
            </button>
          )}
        </div>

        {activeAssignments.length === 0 && assignedSubjectsList.length === 0 ? (
          <p className="text-xs text-[#806A56]">
            No active subject mapping. Redeem an institutional subject invitation or contact the Master Admin.
          </p>
        ) : (
          <div className="space-y-2">
            {(activeAssignments.length > 0 ? activeAssignments : assignedSubjectsList).map((item) => {
              const isAssignment = 'subjectId' in item;
              const title = isAssignment ? item.subjectName : item.name;
              const code = isAssignment ? item.subjectCode : item.code;
              const scopeLabel = formatAssignmentSectionLabel(item);
              const credits = item.creditHours || 3;
              return (
                <div
                  key={isAssignment ? item.id : (item.assignmentId || item.id)}
                  className="p-3 bg-white border border-[#E6D8C7] rounded-2xl flex items-center justify-between gap-2 text-xs"
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="font-bold text-[#38271C]">{title}</span>
                      <span className="px-2 py-0.5 bg-[#EFE3D3] text-[#493222] text-[10px] font-extrabold rounded-md border border-[#D8C7B4]">
                        {scopeLabel}
                      </span>
                    </div>
                    <span className="text-[11px] text-[#806A56] font-mono block mt-0.5">
                      {code ? `${code} · ` : ''}
                      {credits} Credit Hours
                    </span>
                  </div>
                  <span className="px-2.5 py-0.5 bg-[#EAF2E9] text-[#668064] border border-[#C5DEC3] text-[10px] font-bold rounded-md font-mono shrink-0">
                    ACTIVE
                  </span>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* 3. Account & Department Info */}
      <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl p-5 shadow-2xs space-y-3">
        <h2 className="text-sm font-bold text-[#38271C] flex items-center gap-2">
          <Building className="w-4 h-4 text-[#493222]" />
          <span>Department & Identity</span>
        </h2>

        <div className="space-y-2 text-xs">
          <div className="p-3 bg-white border border-[#E6D8C7] rounded-xl flex items-center justify-between">
            <span className="text-[#806A56]">Department:</span>
            <span className="font-bold text-[#38271C]">
              {teacher.department || 'Computer Science / SE'}
            </span>
          </div>

          <div className="p-3 bg-white border border-[#E6D8C7] rounded-xl flex items-center justify-between">
            <span className="text-[#806A56]">Institution:</span>
            <span className="font-bold text-[#38271C]">
              Abdul Wali Khan University Mardan
            </span>
          </div>

          <div className="p-3 bg-white border border-[#E6D8C7] rounded-xl flex items-center justify-between">
            <span className="text-[#806A56]">Campus:</span>
            <span className="font-bold text-[#38271C]">Garden Campus</span>
          </div>
        </div>
      </div>

      {/* 3.5 PWA App & Notification Controls (Profile Settings) */}
      <PwaNotificationSetupCard
        uid={teacher.uid || teacher.id}
        email={teacher.email}
        role="teacher"
        roles={teacher.roles || ['teacher']}
        compact
      />

      {/* 4. Actions & Logout */}
      <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl p-5 shadow-2xs space-y-2">
        <button
          onClick={onLogout}
          className="w-full p-3 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] text-xs font-bold rounded-2xl shadow-xs transition-colors flex items-center justify-center gap-2 cursor-pointer"
        >
          <LogOut className="w-4 h-4 text-amber-300" />
          <span>Sign Out of AWKUM ClassHub</span>
        </button>
      </div>
      </div>
      </div>

      {/* Emblem Footer */}
      <div className="text-center pt-2 pb-4">
        <AwkumEmblem size={24} className="mx-auto mb-1 text-[#493222]" />
        <span className="text-[10px] text-[#806A56]">
          AWKUM ClassHub · Faculty Management Network
        </span>
      </div>

      <ProfileImageModal
        isOpen={isPhotoModalOpen}
        onClose={() => {
          setIsPhotoModalOpen(false);
          setInitialRemoveConfirm(false);
        }}
        displayName={teacher.name || 'Faculty Instructor'}
        department={teacher.department}
        portalContext="teacher_portal"
        initialConfirmRemove={initialRemoveConfirm}
        currentProfileImage={activeProfileImage}
        viewer={effectiveTeacherViewer}
        onSaved={(meta) => {
          broadcastTeacherProfileImage(meta);
          setPhotoNotice(null);
        }}
        onRemoved={(cleanupWarning) => {
          broadcastTeacherProfileImage(null);
          setPhotoNotice(
            cleanupWarning
              ? { type: 'warning', text: cleanupWarning }
              : {
                  type: 'success',
                  text: 'Profile photo removed. Default initials avatar restored.',
                }
          );
        }}
      />
    </div>
  );
};
