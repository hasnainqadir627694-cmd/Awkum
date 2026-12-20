import React, { useState, useEffect } from 'react';
import {
  Shield,
  Search,
  Check,
  UserCheck,
  Briefcase,
  AlertCircle,
  RefreshCw,
  RotateCcw,
  CheckCircle2,
  XCircle,
  Clock,
  Mail,
  User,
  Sliders,
  Lock,
  FileText,
} from 'lucide-react';
import {
  AcademicSection,
  AdminUser,
  ClassSection,
  SubjectConfig,
  SubjectTeacherAssignment,
  isUserCR,
  isUserGR,
  normalizeStudentGender,
} from '../../data/adminData';
import { grantCRAccess, revokeCRAccess, grantTeacherAccess, revokeTeacherAccess } from '../../lib/authService';
import {
  appointSectionCR,
  appointSectionGR,
  resolveSectionIdForRepresentative,
  revokeSectionGR,
  subscribeToAcademicSections,
} from '../../lib/academicStructureService';
import { normalizeAcademicKey } from '../../lib/academicStructurePolicy';
import { subscribeToClasses } from '../../lib/classService';
import {
  revokeSingleSubjectAssignment,
  subscribeToAllSubjectAssignments,
  subscribeToCurriculumSubjects,
  subscribeToTeacherSubjectAssignments,
} from '../../lib/subjectService';
import {
  RevokedTeacherCandidate,
  buildRevokedAssignmentsForUser,
  evaluateSubjectActiveTeacherConflict,
  formatAssignmentSectionLabel,
} from '../../lib/multiSubjectTeachingPolicy';
import { ReactivateTeacherModal, ReactivateTeacherModalSubject } from './ReactivateTeacherModal';
import { UserAvatar } from '../common/UserAvatar';

interface PanelAccessManagementViewProps {
  users: AdminUser[];
  viewer?: AdminUser;
  adminEmail: string;
  onRefreshUsers: () => void;
}

export const PanelAccessManagementView: React.FC<PanelAccessManagementViewProps> = ({
  users,
  viewer,
  adminEmail,
  onRefreshUsers,
}) => {
  const effectiveViewer: Partial<AdminUser> = viewer || { role: 'master_admin', email: adminEmail };
  const safeUsers = Array.isArray(users)
    ? users.filter((u): u is AdminUser => Boolean(u && typeof u === 'object' && u.email))
    : [];

  const [classesList, setClassesList] = useState<ClassSection[]>([]);
  const [academicSections, setAcademicSections] = useState<AcademicSection[]>([]);
  const [curriculumSubjects, setCurriculumSubjects] = useState<SubjectConfig[]>([]);
  const [allSubjectAssignments, setAllSubjectAssignments] = useState<SubjectTeacherAssignment[]>([]);

  useEffect(() => {
    const unsubC = subscribeToClasses((cls) => {
      setClassesList(cls);
      if (cls.length > 0) {
        setCrClass((prev) => prev || `${cls[0].class} ${cls[0].section}`);
        setSelectedClass((prev) => prev || `${cls[0].class} ${cls[0].section}`);
      }
    });
    const unsubSec = subscribeToAcademicSections((secs) => {
      setAcademicSections(secs.filter((s) => s.status !== 'Archived'));
    });
    const unsubS = subscribeToCurriculumSubjects((subs) => {
      setCurriculumSubjects(subs);
      if (subs.length > 0) {
        setSelectedSubjects((prev) => (prev.length === 0 ? [subs[0].name] : prev));
      }
    });
    const unsubAllAssignments = subscribeToAllSubjectAssignments((asgs) => {
      setAllSubjectAssignments(asgs);
    });
    return () => {
      unsubC();
      unsubSec();
      unsubS();
      unsubAllAssignments();
    };
  }, []);

  const [searchQuery, setSearchQuery] = useState('');
  const [selectedUser, setSelectedUser] = useState<AdminUser | null>(null);
  const [panelType, setPanelType] = useState<'teacher' | 'cr'>('cr');
  
  // Teacher form state
  const [selectedSubjects, setSelectedSubjects] = useState<string[]>([]);
  const [selectedClass, setSelectedClass] = useState<string>('');

  // CR form state
  const [crClass, setCrClass] = useState<string>('');

  // Selected teacher live subject assignments
  const [selectedUserAssignments, setSelectedUserAssignments] = useState<SubjectTeacherAssignment[]>([]);
  const [isLoadingUserAssignments, setIsLoadingUserAssignments] = useState(false);

  // Revocation & Reactivation modal state
  const [revokingTarget, setRevokingTarget] = useState<{
    user: AdminUser;
    type: 'teacher' | 'cr' | 'gr' | 'subject_assignment';
    assignment?: SubjectTeacherAssignment;
  } | null>(null);
  const [revocationReason, setRevocationReason] = useState('');
  const [reactivateModalState, setReactivateModalState] = useState<{
    subject: ReactivateTeacherModalSubject;
    candidate: RevokedTeacherCandidate;
  } | null>(null);

  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const [revokeError, setRevokeError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  const selectedUserRevokedAssignments = selectedUser
    ? buildRevokedAssignmentsForUser(selectedUser, allSubjectAssignments)
    : [];

  useEffect(() => {
    if (!selectedUser) {
      setSelectedUserAssignments([]);
      return;
    }
    const synced = safeUsers.find(
      (u) =>
        (selectedUser.uid && u.uid === selectedUser.uid) ||
        u.email.toLowerCase() === selectedUser.email.toLowerCase()
    );
    if (synced && synced !== selectedUser) {
      setSelectedUser(synced);
    }
  }, [users]);

  useEffect(() => {
    if (!selectedUser) {
      setSelectedUserAssignments([]);
      setIsLoadingUserAssignments(false);
      return;
    }
    setIsLoadingUserAssignments(true);
    const unsub = subscribeToTeacherSubjectAssignments(
      { uid: selectedUser.uid, email: selectedUser.email, name: selectedUser.name },
      (assignments) => {
        setSelectedUserAssignments(assignments);
        setIsLoadingUserAssignments(false);
      },
      () => {
        setIsLoadingUserAssignments(false);
      }
    );
    return () => unsub();
  }, [selectedUser?.uid, selectedUser?.email, selectedUser?.name]);

  const showToast = (msg: string) => {
    setToastMessage(msg);
    setTimeout(() => setToastMessage(null), 3500);
  };

  const filteredUsers = safeUsers.filter((u) => {
    if (!searchQuery.trim()) return true;
    const q = searchQuery.toLowerCase();
    return (
      u.email.toLowerCase().includes(q) ||
      u.name.toLowerCase().includes(q) ||
      (u.studentId && u.studentId.toLowerCase().includes(q))
    );
  });

  const handleToggleSubject = (subject: string) => {
    setSelectedSubjects((prev) =>
      prev.includes(subject) ? prev.filter((s) => s !== subject) : [...prev, subject]
    );
  };

  const handleGrantAssignment = async () => {
    if (!selectedUser) {
      showToast('Please select a registered user account.');
      return;
    }

    setIsSubmitting(true);
    try {
      if (panelType === 'cr') {
        const targetGender = normalizeStudentGender(selectedUser.gender, 'male');
        const targetClassKey = normalizeAcademicKey(crClass).replace(/\s+/g, '');
        const matchedSection = academicSections.find(
          (s) =>
            normalizeAcademicKey(s.label).replace(/\s+/g, '') === targetClassKey ||
            normalizeAcademicKey(`${s.className} ${s.name}`).replace(/\s+/g, '') === targetClassKey
        );
        const studentUid = String(selectedUser.uid || selectedUser.id || '').trim();

        if (targetGender === 'female') {
          if (!matchedSection) {
            showToast(`Could not find an active section matching "${crClass}" to appoint GR.`);
            setIsSubmitting(false);
            return;
          }
          if (!studentUid) {
            showToast('Selected female student does not have a valid account UID.');
            setIsSubmitting(false);
            return;
          }
          const res = await appointSectionGR(matchedSection.id, studentUid);
          if (res.success) {
            showToast(`Successfully granted GR (Girls) Panel access for ${crClass} to ${selectedUser.email}`);
            onRefreshUsers();
          } else {
            showToast(res.error || 'Failed to appoint section GR.');
          }
        } else if (matchedSection && studentUid) {
          const res = await appointSectionCR(matchedSection.id, studentUid);
          if (res.success) {
            showToast(`Successfully granted CR (Boys) Panel access for ${crClass} to ${selectedUser.email}`);
            onRefreshUsers();
          } else {
            showToast(res.error || 'Failed to appoint section CR.');
          }
        } else {
          const res = await grantCRAccess(adminEmail, selectedUser.email, crClass, selectedUser.uid);
          if (res.success) {
            showToast(`Successfully granted CR Panel access for ${crClass} to ${selectedUser.email}`);
            onRefreshUsers();
          } else {
            showToast(res.error || 'Failed to grant CR access.');
          }
        }
      } else {
        if (selectedSubjects.length === 0) {
          showToast('Please select at least one subject for Teacher Panel assignment.');
          setIsSubmitting(false);
          return;
        }
        const res = await grantTeacherAccess(adminEmail, selectedUser.email, selectedSubjects, selectedClass, selectedUser.uid);
        if (res.success) {
          showToast(`Successfully granted Teacher Panel access to ${selectedUser.email}`);
          onRefreshUsers();
        } else {
          showToast(res.error || 'Failed to grant Teacher Panel access.');
        }
      }
    } catch (err: any) {
      showToast(err?.message || 'Operation failed.');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleExecuteRevoke = async () => {
    if (!revokingTarget) return;
    setIsSubmitting(true);
    setRevokeError(null);
    try {
      const { user, type, assignment } = revokingTarget;
      const reason = revocationReason.trim() || 'Master Admin revocation';

      if (type === 'subject_assignment' && assignment) {
        const res = await revokeSingleSubjectAssignment({
          assignmentId: assignment.id,
          adminEmail,
          reason,
        });
        if (!res.success) {
          const errMsg = res.error || 'Failed to revoke subject assignment.';
          setRevokeError(errMsg);
          showToast(errMsg);
          return;
        }
        showToast(
          `Revoked ${assignment.subjectName} (${formatAssignmentSectionLabel(assignment) || 'All'}) for ${user.email}. ${
            (res.remainingCount || 0) > 0
              ? `Teacher retains ${res.remainingCount} active subject(s).`
              : 'Teacher now has 0 active subject assignments.'
          }`
        );
        onRefreshUsers();
        setRevokingTarget(null);
        setRevocationReason('');
        return;
      }

      if (type === 'cr') {
        const res = await revokeCRAccess(adminEmail, user.email, reason);
        if (res.success) {
          showToast(`Successfully revoked CR Panel access from ${user.email}`);
          onRefreshUsers();
          setRevokingTarget(null);
          setRevocationReason('');
        } else {
          const errMsg = res.error || 'Failed to revoke CR access.';
          setRevokeError(errMsg);
          showToast(errMsg);
        }
      } else if (type === 'gr') {
        const userUid = String(user.uid || user.id || '').trim();
        const emailKey = normalizeAcademicKey(user.email);
        const classKey = normalizeAcademicKey(user.assignedClass).replace(/\s+/g, '');
        const matchedLocalSection = academicSections.find(
          (s) =>
            (userUid && s.assignedGRUid === userUid) ||
            (emailKey && normalizeAcademicKey(s.assignedGREmail) === emailKey) ||
            (classKey &&
              (normalizeAcademicKey(s.label).replace(/\s+/g, '') === classKey ||
                normalizeAcademicKey(`${s.className} ${s.name}`).replace(/\s+/g, '') === classKey))
        );
        const targetSectionId =
          user.sectionId ||
          matchedLocalSection?.id ||
          (await resolveSectionIdForRepresentative({
            uid: userUid,
            email: user.email,
            assignedClass: user.assignedClass,
            repRole: 'gr',
          }));
        if (!targetSectionId) {
          const errMsg = 'Section ID could not be resolved for this GR. Revoke from Admin → CR & GR Representatives.';
          setRevokeError(errMsg);
          showToast(errMsg);
          return;
        }
        const res = await revokeSectionGR(targetSectionId, reason);
        if (!res.success) {
          const errMsg = res.error || 'Failed to revoke GR Panel access.';
          setRevokeError(errMsg);
          showToast(errMsg);
          return;
        }
        showToast(`Successfully revoked GR Panel access from ${user.email}`);
        onRefreshUsers();
        setRevokingTarget(null);
        setRevocationReason('');
      } else {
        const res = await revokeTeacherAccess(adminEmail, user.email, reason);
        if (res.success) {
          showToast(`Successfully revoked entire Teacher Role from ${user.email}`);
          onRefreshUsers();
          setRevokingTarget(null);
          setRevocationReason('');
        } else {
          const errMsg = res.error || 'Failed to revoke Teacher Panel access.';
          setRevokeError(errMsg);
          showToast(errMsg);
        }
      }
    } catch (err: any) {
      const errMsg = err?.message || 'Revocation failed.';
      setRevokeError(errMsg);
      showToast(errMsg);
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className="space-y-6 pb-12">
      {/* Toast Notification */}
      {toastMessage && (
        <div className="fixed bottom-6 right-6 z-50 bg-[#24170F] text-[#FFF9F1] px-5 py-3 rounded-2xl shadow-xl flex items-center gap-3 border border-amber-400/30 animate-fade-in">
          <CheckCircle2 className="w-5 h-5 text-amber-400 shrink-0" />
          <span className="text-xs font-semibold">{toastMessage}</span>
        </div>
      )}

      {/* Header */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div>
          <h1 className="text-xl sm:text-2xl font-bold text-[#38271C]">Panel Access Management</h1>
          <p className="text-xs text-[#806A56] mt-0.5">
            Strict Gmail-bound UID authorization, subject/class mapping, and immediate revocation for Teacher & CR Panels
          </p>
        </div>
        <button
          onClick={onRefreshUsers}
          className="self-start md:self-auto px-4 py-2 bg-[#FFF9F1] hover:bg-[#EFE3D3] border border-[#E6D8C7] rounded-xl text-xs font-bold text-[#493222] transition-colors flex items-center gap-2 cursor-pointer shadow-2xs"
        >
          <RefreshCw className="w-3.5 h-3.5" />
          <span>Refresh Directory</span>
        </button>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* Left Column: Registered Users Directory Search & Selection */}
        <div className="lg:col-span-5 bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl p-5 shadow-2xs flex flex-col space-y-4">
          <div className="flex items-center justify-between">
            <h2 className="font-bold text-sm text-[#38271C] flex items-center gap-2">
              <User className="w-4 h-4 text-[#806A56]" />
              <span>Registered Accounts ({safeUsers.length})</span>
            </h2>
            <span className="text-[10px] font-mono px-2 py-0.5 bg-[#EFE3D3] text-[#493222] rounded-md">
              UID Bound
            </span>
          </div>

          {/* Search Bar */}
          <div className="relative">
            <Search className="absolute left-3.5 top-1/2 -translate-y-1/2 w-4 h-4 text-[#806A56]" />
            <input
              type="text"
              placeholder="Search and select a registered Gmail account..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="w-full bg-white border border-[#E6D8C7] rounded-xl pl-10 pr-4 py-2.5 text-xs text-[#38271C] placeholder-[#806A56]/60 focus:outline-none focus:ring-2 focus:ring-[#493222]/20"
            />
          </div>

          {/* Users List */}
          <div className="max-h-[460px] overflow-y-auto space-y-2 pr-1 scrollbar-thin scrollbar-thumb-amber-900/10">
            {filteredUsers.length === 0 ? (
              <div className="py-8 text-center text-xs text-[#806A56] italic">
                No registered accounts match your search.
              </div>
            ) : (
              filteredUsers.map((u) => {
                const isSelected = selectedUser?.email.toLowerCase() === u.email.toLowerCase();
                const isTeacher = u.role === 'teacher' || u.teacherStatus === 'active';
                const isCR = isUserCR(u);
                const isGR = isUserGR(u);

                return (
                  <div
                    key={u.id}
                    onClick={() => setSelectedUser(u)}
                    className={`p-3.5 rounded-2xl border transition-all cursor-pointer flex items-center justify-between ${
                      isSelected
                        ? 'bg-[#493222] text-[#FFF9F1] border-[#493222] shadow-md'
                        : 'bg-white hover:bg-[#F8F0E5] border-[#E6D8C7] text-[#38271C]'
                    }`}
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <UserAvatar
                        name={u.name}
                        target={{
                          uid: u.uid,
                          id: u.id,
                          email: u.email,
                          assignedClass: u.assignedClass,
                          profileImage: u.profileImage ?? null,
                        }}
                        viewer={effectiveViewer}
                        portalContext="admin_portal"
                        fallbackAvatarUrl={u.avatarUrl}
                        size="sm"
                        shape="circle"
                        tone="warm"
                        className="border-amber-400/30"
                      />
                      <div className="min-w-0">
                        <div className="font-bold text-xs truncate">{u.name}</div>
                        <div className={`text-[11px] font-mono truncate ${isSelected ? 'text-amber-200' : 'text-[#806A56]'}`}>
                          {u.email}
                        </div>
                        <div className="flex items-center gap-1.5 mt-1 flex-wrap">
                          <span className={`text-[9px] font-bold px-1.5 py-0.5 rounded ${
                            isSelected ? 'bg-white/20 text-white' : 'bg-[#EFE3D3] text-[#493222]'
                          }`}>
                            {u.role.toUpperCase()}
                          </span>
                          {u.teacherStatus === 'revoked' ? (
                            <span className="text-[9px] font-bold px-1.5 py-0.5 rounded bg-[#FDE8E4] text-[#C84B31]">
                              Teacher Revoked
                            </span>
                          ) : isTeacher ? (
                            <span className="text-[9px] font-bold px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-300">
                              Teacher Panel
                            </span>
                          ) : null}
                          {isCR && (
                            <span className="text-[9px] font-bold px-1.5 py-0.5 rounded bg-blue-500/20 text-blue-300">
                              CR ({u.assignedClass})
                            </span>
                          )}
                          {isGR && (
                            <span className="text-[9px] font-bold px-1.5 py-0.5 rounded bg-[#668064]/25 text-[#EAF2E9]">
                              GR ({u.assignedClass})
                            </span>
                          )}
                        </div>
                      </div>
                    </div>
                    {isSelected && <Check className="w-4 h-4 text-amber-400 shrink-0 ml-2" />}
                  </div>
                );
              })
            )}
          </div>
        </div>

        {/* Right Column: Panel Assignment & Management Console */}
        <div className="lg:col-span-7 bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl p-6 shadow-2xs flex flex-col justify-between space-y-6">
          {selectedUser ? (
            <div className="space-y-6">
              {/* Selected User Header Card */}
              <div className="p-4 bg-white border border-[#E6D8C7] rounded-2xl flex items-center justify-between">
                <div className="flex items-center gap-3 min-w-0">
                  <UserAvatar
                    name={selectedUser.name}
                    target={{
                      uid: selectedUser.uid,
                      id: selectedUser.id,
                      email: selectedUser.email,
                      assignedClass: selectedUser.assignedClass,
                      profileImage: selectedUser.profileImage ?? null,
                    }}
                    viewer={effectiveViewer}
                    portalContext="admin_portal"
                    fallbackAvatarUrl={selectedUser.avatarUrl}
                    size="md"
                    shape="rounded"
                    tone="dark"
                    className="w-12 h-12 rounded-2xl"
                  />
                  <div className="min-w-0">
                    <span className="text-[10px] font-bold text-[#806A56] uppercase tracking-wider block">
                      Selected Target Account
                    </span>
                    <h3 className="font-bold text-sm text-[#38271C] truncate">{selectedUser.name}</h3>
                    <div className="text-xs text-[#806A56] font-mono truncate">{selectedUser.email}</div>
                  </div>
                </div>
                <div className="text-right shrink-0">
                  <span className="text-[10px] font-mono px-2.5 py-1 bg-[#EFE3D3] text-[#493222] rounded-lg font-bold block mb-1">
                    UID: {selectedUser.uid || 'Verified'}
                  </span>
                  <span className="text-[10px] font-bold text-emerald-700 bg-emerald-50 px-2 py-0.5 rounded">
                    Status: Active
                  </span>
                </div>
              </div>

              {/* Panel Type Selector Tabs */}
              <div className="space-y-2">
                <label className="text-xs font-bold text-[#38271C] block">Select Panel Type to Assign</label>
                <div className="grid grid-cols-2 gap-3">
                  <button
                    type="button"
                    onClick={() => setPanelType('cr')}
                    className={`py-3 px-4 rounded-2xl border font-bold text-xs flex items-center justify-center gap-2 cursor-pointer transition-all ${
                      panelType === 'cr'
                        ? 'bg-[#493222] text-[#FFF9F1] border-[#493222] shadow-sm'
                        : 'bg-white hover:bg-[#F8F0E5] text-[#38271C] border-[#E6D8C7]'
                    }`}
                  >
                    <UserCheck className="w-4 h-4" />
                    <span>Section Rep (CR / GR) Panel</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setPanelType('teacher')}
                    className={`py-3 px-4 rounded-2xl border font-bold text-xs flex items-center justify-center gap-2 cursor-pointer transition-all ${
                      panelType === 'teacher'
                        ? 'bg-[#493222] text-[#FFF9F1] border-[#493222] shadow-sm'
                        : 'bg-white hover:bg-[#F8F0E5] text-[#38271C] border-[#E6D8C7]'
                    }`}
                  >
                    <Briefcase className="w-4 h-4" />
                    <span>Teacher Faculty Panel</span>
                  </button>
                </div>
              </div>

              {/* Conditional Configuration based on Panel Type */}
              {panelType === 'cr' ? (
                <div className="space-y-3 p-4 bg-white border border-[#E6D8C7] rounded-2xl">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-bold text-[#38271C]">Assign Authorized Class &amp; Section</span>
                    <span className="text-[10px] text-[#806A56]">1 CR (Boys) + 1 GR (Girls) per section</span>
                  </div>
                  <select
                    value={crClass}
                    onChange={(e) => setCrClass(e.target.value)}
                    className="w-full bg-[#FFF9F1] border border-[#E6D8C7] rounded-xl px-3.5 py-2.5 text-xs font-bold text-[#38271C] focus:outline-none"
                  >
                    {classesList.length === 0 ? (
                      <option value="">No classes configured yet</option>
                    ) : (
                      classesList.map((cls) => (
                        <option key={cls.id} value={`${cls.class} ${cls.section}`}>
                          {cls.class} Section {cls.section} ({cls.class === 'BSSE' ? 'Software Engineering' : 'Computer Science'})
                        </option>
                      ))
                    )}
                  </select>
                  <p className="text-[11px] text-[#806A56]">
                    {normalizeStudentGender(selectedUser.gender, 'male') === 'female'
                      ? 'This female student will be appointed as Section GR (Girls attendance only) while retaining Student Portal access.'
                      : 'This male student will be appointed as Section CR (Boys attendance only) while retaining Student Portal access.'}
                  </p>
                </div>
              ) : (
                <div className="space-y-4 p-4 bg-white border border-[#E6D8C7] rounded-2xl">
                  <div>
                    <span className="text-xs font-bold text-[#38271C] block mb-1">Assign Semester Subjects (Multiple Select)</span>
                    <p className="text-[11px] text-[#806A56] mb-3">
                      Select which official subjects this instructor is authorized to teach and manage.
                    </p>
                    <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                      {curriculumSubjects.length === 0 ? (
                        <p className="text-xs text-[#806A56] col-span-3 py-2 italic">No curriculum subjects created yet.</p>
                      ) : (
                        curriculumSubjects.map((subj) => {
                          const isChecked = selectedSubjects.includes(subj.name);
                          return (
                            <button
                              key={subj.id}
                              type="button"
                              onClick={() => handleToggleSubject(subj.name)}
                              className={`p-2.5 rounded-xl border text-xs font-bold flex items-center justify-between cursor-pointer transition-all ${
                                isChecked
                                  ? 'bg-[#493222] text-[#FFF9F1] border-[#493222]'
                                  : 'bg-[#FFF9F1] hover:bg-[#EFE3D3] text-[#38271C] border-[#E6D8C7]'
                              }`}
                            >
                              <span>{subj.name}</span>
                              {isChecked && <Check className="w-3.5 h-3.5 text-amber-400" />}
                            </button>
                          );
                        })
                      )}
                    </div>
                  </div>

                  <div>
                    <span className="text-xs font-bold text-[#38271C] block mb-1">Primary Department / Class</span>
                    <select
                      value={selectedClass}
                      onChange={(e) => setSelectedClass(e.target.value)}
                      className="w-full bg-[#FFF9F1] border border-[#E6D8C7] rounded-xl px-3.5 py-2.5 text-xs font-bold text-[#38271C] focus:outline-none"
                    >
                      {classesList.length === 0 ? (
                        <option value="">No classes configured yet</option>
                      ) : (
                        classesList.map((cls) => (
                          <option key={cls.id} value={`${cls.class} ${cls.section}`}>
                            {cls.class} Section {cls.section}
                          </option>
                        ))
                      )}
                    </select>
                  </div>
                </div>
              )}

              {/* Active Assignments & Revocation Actions for this User */}
              <div className="p-4 bg-white border border-[#E6D8C7] rounded-2xl space-y-3">
                <span className="text-xs font-bold text-[#38271C] block">Current Active Panel Authorizations</span>
                <div className="space-y-2">
                  {isUserCR(selectedUser) && (
                    <div className="flex items-center justify-between p-3 bg-blue-50/50 border border-blue-200 rounded-xl">
                      <div>
                        <span className="text-xs font-bold text-blue-900">CR Panel Authorization</span>
                        <div className="text-[11px] text-blue-700">Assigned Class: {selectedUser.assignedClass || 'Assigned Section'}</div>
                      </div>
                      <button
                        type="button"
                        onClick={() => setRevokingTarget({ user: selectedUser, type: 'cr' })}
                        className="px-3 py-1.5 bg-red-100 hover:bg-red-200 text-red-700 font-bold text-[11px] rounded-lg transition-colors cursor-pointer"
                      >
                        Revoke CR
                      </button>
                    </div>
                  )}

                  {isUserGR(selectedUser) && (
                    <div className="flex items-center justify-between p-3 bg-[#EAF2E9]/70 border border-[#C5DEC3] rounded-xl">
                      <div>
                        <span className="text-xs font-bold text-[#2F4F2E]">GR Panel Authorization</span>
                        <div className="text-[11px] text-[#4A6148]">Assigned Class: {selectedUser.assignedClass || 'Assigned Section'}</div>
                      </div>
                      <button
                        type="button"
                        onClick={() => setRevokingTarget({ user: selectedUser, type: 'gr' })}
                        className="px-3 py-1.5 bg-red-100 hover:bg-red-200 text-red-700 font-bold text-[11px] rounded-lg transition-colors cursor-pointer"
                      >
                        Revoke GR
                      </button>
                    </div>
                  )}

                  {(selectedUser.role === 'teacher' || selectedUser.teacherStatus === 'active') && (
                    <div className="p-3 bg-amber-50/50 border border-amber-200 rounded-xl space-y-3">
                      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                        <div>
                          <span className="text-xs font-bold text-amber-900">Teacher Panel Role</span>
                          <div className="text-[11px] text-amber-700">
                            {isLoadingUserAssignments
                              ? 'Loading live subject assignments...'
                              : `${selectedUserAssignments.length} active subject assignment(s)`}
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => {
                            setRevokeError(null);
                            setRevokingTarget({ user: selectedUser, type: 'teacher' });
                          }}
                          className="px-3 py-1.5 bg-red-100 hover:bg-red-200 text-red-700 font-bold text-[11px] rounded-lg transition-colors cursor-pointer self-start sm:self-auto"
                        >
                          Revoke Entire Teacher Role
                        </button>
                      </div>

                      {/* Independent Per-Subject Assignment Controls */}
                      {selectedUserAssignments.length > 0 ? (
                        <div className="space-y-2 pt-2 border-t border-amber-200/70">
                          <span className="text-[10px] font-bold uppercase tracking-wider text-amber-900/80 block">
                            Individual Subject Assignments
                          </span>
                          {selectedUserAssignments.map((assignment) => (
                            <div
                              key={assignment.id}
                              className="flex items-center justify-between gap-2 p-2.5 bg-white border border-amber-200/80 rounded-xl"
                            >
                              <div className="min-w-0">
                                <div className="flex items-center gap-1.5 flex-wrap">
                                  <span className="text-xs font-bold text-[#38271C] truncate">
                                    {assignment.subjectName}
                                  </span>
                                  {assignment.subjectCode && (
                                    <span className="font-mono text-[10px] text-[#806A56]">
                                      ({assignment.subjectCode})
                                    </span>
                                  )}
                                  <span className="px-2 py-0.5 bg-[#EAF2E9] text-[#668064] text-[10px] font-bold rounded-full">
                                    Active
                                  </span>
                                </div>
                                <div className="text-[10px] text-[#806A56] truncate">
                                  {formatAssignmentSectionLabel(assignment) || 'All Sections'}
                                </div>
                              </div>
                              <button
                                type="button"
                                onClick={() => {
                                  setRevokeError(null);
                                  setRevokingTarget({
                                    user: selectedUser,
                                    type: 'subject_assignment',
                                    assignment,
                                  });
                                }}
                                className="px-2.5 py-1 bg-white hover:bg-red-50 text-red-700 border border-red-200 font-bold text-[11px] rounded-lg transition-colors cursor-pointer shrink-0"
                              >
                                Revoke
                              </button>
                            </div>
                          ))}
                        </div>
                      ) : !isLoadingUserAssignments ? (
                        <div className="p-2.5 bg-white border border-amber-200/70 rounded-xl text-[11px] text-[#806A56]">
                          0 active subject assignments. {selectedUser.subjectAccessStatus === 'revoked' ? 'All subject assignments were revoked.' : 'Ready for new subject invitation.'}
                        </div>
                      ) : null}
                    </div>
                  )}

                  {selectedUser.teacherStatus === 'revoked' && (
                    <div className="p-3 bg-[#FDE8E4]/70 border border-[#F2C0B6] rounded-xl text-xs text-[#A73B24] space-y-1">
                      <span className="font-bold block">Teacher Portal Access Revoked</span>
                      <p className="text-[11px] leading-relaxed text-[#8A2F1C]">
                        Reactivating any revoked subject below restores Teacher Portal access for
                        that specific subject only while leaving other revoked subjects untouched.
                      </p>
                    </div>
                  )}

                  {selectedUserRevokedAssignments.length > 0 && (
                    <div className="p-3 bg-[#FFF9F1] border border-[#E6D8C7] rounded-xl space-y-2.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[10px] font-bold uppercase tracking-wider text-[#806A56]">
                          Revoked Subject Assignments ({selectedUserRevokedAssignments.length})
                        </span>
                        <span className="text-[11px] text-[#806A56]">
                          Restores selected subject only
                        </span>
                      </div>

                      <div className="space-y-2">
                        {selectedUserRevokedAssignments.map((assignment) => {
                          const matchedSubject = curriculumSubjects.find(
                            (s) => s.id === assignment.subjectId
                          );
                          const modalSubject: ReactivateTeacherModalSubject = {
                            id: assignment.subjectId,
                            name: matchedSubject?.name || assignment.subjectName || 'Subject',
                            code: matchedSubject?.code || assignment.subjectCode || '',
                            assignedClass:
                              matchedSubject?.assignedClass || assignment.assignedClass || '',
                            className: matchedSubject?.className || assignment.className,
                            sectionName: matchedSubject?.sectionName || assignment.sectionName,
                          };
                          const candidate: RevokedTeacherCandidate = {
                            key: `${assignment.id}`,
                            assignmentId: assignment.id,
                            subjectId: assignment.subjectId,
                            subjectName: modalSubject.name,
                            subjectCode: modalSubject.code || '',
                            assignedClass: modalSubject.assignedClass || '',
                            classId: assignment.classId || matchedSubject?.classId,
                            className: modalSubject.className || undefined,
                            sectionId: assignment.sectionId || matchedSubject?.sectionId,
                            sectionName: modalSubject.sectionName || undefined,
                            teacherUid: selectedUser.uid || assignment.teacherUid || '',
                            teacherEmail: (
                              selectedUser.email ||
                              assignment.teacherEmail ||
                              ''
                            ).toLowerCase(),
                            teacherName:
                              selectedUser.name ||
                              assignment.teacherName ||
                              selectedUser.email,
                            revokedAt: assignment.revokedAt || '',
                            revokedBy: assignment.revokedBy || undefined,
                            revocationReason: assignment.revocationReason || undefined,
                            source: 'assignment',
                          };
                          const conflictCheck = evaluateSubjectActiveTeacherConflict(
                            matchedSubject || { id: assignment.subjectId },
                            allSubjectAssignments,
                            { uid: selectedUser.uid, email: selectedUser.email }
                          );

                          return (
                            <div
                              key={assignment.id}
                              className="flex items-center justify-between gap-3 p-2.5 bg-white border border-[#E6D8C7] rounded-xl"
                            >
                              <div className="min-w-0">
                                <div className="flex items-center gap-1.5 flex-wrap">
                                  <span className="text-xs font-bold text-[#38271C] truncate">
                                    {modalSubject.name}
                                  </span>
                                  {modalSubject.code && (
                                    <span className="font-mono text-[10px] text-[#806A56]">
                                      ({modalSubject.code})
                                    </span>
                                  )}
                                </div>
                                <div className="text-[11px] text-[#806A56] truncate">
                                  {formatAssignmentSectionLabel(assignment) || 'All Sections'}
                                  {conflictCheck.hasConflict && conflictCheck.activeTeacherName
                                    ? ` · Held by ${conflictCheck.activeTeacherName}`
                                    : ' · Vacant'}
                                </div>
                              </div>
                              <button
                                type="button"
                                onClick={() =>
                                  setReactivateModalState({
                                    subject: modalSubject,
                                    candidate,
                                  })
                                }
                                className="min-h-[34px] px-2.5 py-1 bg-[#EAF2E9] hover:bg-[#dcead9] text-[#2F4F2E] border border-[#C5DEC3] font-bold text-[11px] rounded-lg transition-colors inline-flex items-center gap-1 cursor-pointer shrink-0 whitespace-nowrap"
                              >
                                <RotateCcw className="w-3 h-3" />
                                <span>Reactivate</span>
                              </button>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  {!isUserCR(selectedUser) &&
                    !isUserGR(selectedUser) &&
                    selectedUser.role !== 'teacher' &&
                    selectedUser.teacherStatus !== 'active' &&
                    selectedUser.teacherStatus !== 'revoked' &&
                    selectedUserRevokedAssignments.length === 0 && (
                      <div className="py-2 text-center text-xs text-[#806A56] italic">
                        No active panel assignments. Standard Student Portal privileges only.
                      </div>
                    )}
                </div>
              </div>

              {/* Action Button: Grant Panel */}
              <button
                type="button"
                disabled={isSubmitting}
                onClick={handleGrantAssignment}
                className="w-full py-3 bg-[#493222] hover:bg-[#342217] text-[#FFF9F1] rounded-2xl font-bold text-xs transition-colors flex items-center justify-center gap-2 cursor-pointer shadow-md disabled:opacity-50"
              >
                <Shield className="w-4 h-4 text-amber-400" />
                <span>{isSubmitting ? 'Saving Assignment...' : `Confirm & Grant ${panelType === 'cr' ? 'CR' : 'Teacher'} Panel Access`}</span>
              </button>
            </div>
          ) : (
            <div className="py-20 text-center text-xs text-[#806A56]">
              Select a registered user account from the directory to configure panel access.
            </div>
          )}
        </div>
      </div>

      {/* Revocation Confirmation Modal */}
      {revokingTarget && (
        <div className="fixed inset-0 z-50 bg-black/50 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl p-6 max-w-md w-full shadow-2xl space-y-4">
            <div className="flex items-center gap-3 text-red-700">
              <AlertCircle className="w-6 h-6 shrink-0" />
              <h3 className="font-bold text-base">
                {revokingTarget.type === 'subject_assignment'
                  ? 'Revoke Subject Assignment'
                  : revokingTarget.type === 'teacher'
                  ? 'Revoke Entire Teacher Role'
                  : revokingTarget.type === 'gr'
                  ? 'Confirm GR Panel Revocation'
                  : 'Confirm CR Panel Revocation'}
              </h3>
            </div>
            <p className="text-xs text-[#38271C] leading-relaxed">
              {revokingTarget.type === 'subject_assignment' && revokingTarget.assignment ? (
                <>
                  Revoke <span className="font-bold">{revokingTarget.assignment.subjectName}</span> (
                  {formatAssignmentSectionLabel(revokingTarget.assignment) || 'All Sections'}) from{' '}
                  <span className="font-bold">{revokingTarget.user.name}</span> ({revokingTarget.user.email})?
                  Other active teaching assignments and all historical academic records remain intact.
                </>
              ) : revokingTarget.type === 'teacher' ? (
                <>
                  You are about to revoke the entire <span className="font-bold uppercase">Teacher Role</span> from{' '}
                  <span className="font-bold">{revokingTarget.user.name}</span> ({revokingTarget.user.email}). This disables both Teacher and Student Portal access immediately.
                </>
              ) : revokingTarget.type === 'gr' ? (
                <>
                  You are about to revoke <span className="font-bold uppercase">GR Panel</span> access from{' '}
                  <span className="font-bold">{revokingTarget.user.name}</span> ({revokingTarget.user.email}). Student Portal access remains intact.
                </>
              ) : (
                <>
                  You are about to revoke <span className="font-bold uppercase">CR Panel</span> access from{' '}
                  <span className="font-bold">{revokingTarget.user.name}</span> ({revokingTarget.user.email}). This takes effect immediately across all active sessions and devices.
                </>
              )}
            </p>
            {revokeError && (
              <div className="p-2.5 bg-[#FDE8E4] border border-[#C84B31]/40 rounded-xl text-[11px] font-semibold text-[#A73B24]">
                {revokeError}
              </div>
            )}
            <div className="space-y-1.5">
              <label className="text-xs font-bold text-[#38271C]">Revocation Reason (Optional)</label>
              <input
                type="text"
                placeholder="e.g. Semester ended / Role reassigned..."
                value={revocationReason}
                onChange={(e) => setRevocationReason(e.target.value)}
                className="w-full bg-white border border-[#E6D8C7] rounded-xl px-3.5 py-2 text-xs text-[#38271C] focus:outline-none"
              />
            </div>
            <div className="flex items-center gap-3 pt-2">
              <button
                type="button"
                onClick={() => {
                  setRevokingTarget(null);
                  setRevokeError(null);
                }}
                className="flex-1 py-2.5 bg-[#F8F0E5] hover:bg-[#EFE3D3] text-[#493222] rounded-xl font-bold text-xs border border-[#E6D8C7] cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={isSubmitting}
                onClick={handleExecuteRevoke}
                className="flex-1 py-2.5 bg-red-600 hover:bg-red-700 text-white rounded-xl font-bold text-xs shadow-md cursor-pointer disabled:opacity-50"
              >
                {isSubmitting ? 'Revoking...' : 'Confirm Revocation'}
              </button>
            </div>
          </div>
        </div>
      )}
      {/* Shared Teacher Reactivation Modal */}
      <ReactivateTeacherModal
        isOpen={Boolean(reactivateModalState)}
        onClose={() => setReactivateModalState(null)}
        subject={reactivateModalState?.subject || null}
        candidates={reactivateModalState ? [reactivateModalState.candidate] : []}
        initialCandidate={reactivateModalState?.candidate || null}
        conflict={
          reactivateModalState
            ? evaluateSubjectActiveTeacherConflict(
                curriculumSubjects.find((s) => s.id === reactivateModalState.subject.id) || {
                  id: reactivateModalState.subject.id,
                },
                allSubjectAssignments,
                {
                  uid: reactivateModalState.candidate.teacherUid,
                  email: reactivateModalState.candidate.teacherEmail,
                }
              )
            : {
                hasConflict: false,
                isSameTeacherActive: false,
                activeTeacherName: '',
                activeTeacherEmail: '',
                activeTeacherUid: '',
                activeAssignmentId: null,
              }
        }
        adminEmail={adminEmail}
        onSuccess={(_res, candidate) => {
          showToast(
            `Reactivated ${candidate.teacherName} for ${candidate.subjectName}. Teacher Portal access restored for this subject.`
          );
          onRefreshUsers();
        }}
      />
    </div>
  );
};
