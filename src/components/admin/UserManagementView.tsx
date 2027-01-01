import { AdminTableScroll } from './AdminTableScroll';
import React, { useState, useEffect, useMemo } from 'react';
import {
  Search,
  Filter,
  Plus,
  MoreVertical,
  Shield,
  UserX,
  UserCheck,
  UserMinus,
  Briefcase,
  Edit3,
  X,
  Check,
  AlertTriangle,
  Database,
  RefreshCw,
  Trash2,
  ShieldAlert,
  ShieldCheck,
  BookOpen,
} from 'lucide-react';
import {
  AdminUser,
  isUserCR,
  isUserGR,
  normalizeStudentGender,
  StudentGender,
  SubjectConfig,
  SubjectTeacherAssignment,
  UserRole,
  UserStatus,
} from '../../data/adminData';
import { searchUsersInFirestoreOrServer, mergeUsers } from '../../lib/authService';
import { subscribeToAllActiveSubjectAssignments, subscribeToCurriculumSubjects } from '../../lib/subjectService';
import {
  backfillLegacyStudentsGender,
  updateStudentGenderByAdmin,
} from '../../lib/academicStructureService';
import {
  TeacherWorkloadSubjectItem,
  buildTeacherWorkloadSummaries,
  formatTeacherClassSectionBadge,
  normalizeEmail,
} from '../../lib/multiSubjectTeachingPolicy';
import { UserAvatar } from '../common/UserAvatar';

interface UserManagementViewProps {
  initialSearch?: string;
  users: AdminUser[];
  viewer?: AdminUser;
  onUpdateUser: (userId: string, updates: Partial<AdminUser>) => void;
  onDeleteUserCompletely?: (user: AdminUser) => Promise<void> | void;
  onRevokeRole?: (user: AdminUser, role: 'teacher' | 'cr' | 'gr', subjectId?: string) => Promise<void> | void;
  onReconcileAll?: () => Promise<void> | void;
  onNavigateToTeacherAssignments?: () => void;
  onNavigateToCRAssignments?: () => void;
  onNavigateToGRAssignments?: () => void;
  onRefreshFirebase?: () => Promise<void> | void;
  isFirebaseSyncing?: boolean;
}

export const UserManagementView: React.FC<UserManagementViewProps> = ({
  users,
  initialSearch = '',
  viewer,
  onUpdateUser,
  onDeleteUserCompletely,
  onRevokeRole,
  onReconcileAll,
  onNavigateToTeacherAssignments,
  onNavigateToCRAssignments,
  onNavigateToGRAssignments,
  onRefreshFirebase,
  isFirebaseSyncing = false,
}) => {
  const [activeTab, setActiveTab] = useState<'all' | 'students' | 'teachers' | 'crs' | 'grs' | 'firebase' | 'pending'>('all');
  const [genderFilter, setGenderFilter] = useState<'all' | 'male' | 'female'>('all');
  const [searchTerm, setSearchTerm] = useState(initialSearch);
  const [selectedUser, setSelectedUser] = useState<AdminUser | null>(null);
  const [actionMenuUser, setActionMenuUser] = useState<string | null>(null);
  const [confirmSuspendUser, setConfirmSuspendUser] = useState<AdminUser | null>(null);
  const [deleteConfirmUser, setDeleteConfirmUser] = useState<AdminUser | null>(null);
  const [revokeConfirmUser, setRevokeConfirmUser] = useState<{ user: AdminUser; role: 'teacher' | 'cr' | 'gr'; subject?: string } | null>(null);
  const [revokeRoleError, setRevokeRoleError] = useState<string | null>(null);
  const [isRevokingRole, setIsRevokingRole] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);
  const [isReconciling, setIsReconciling] = useState(false);
  const [isBackfillingGender, setIsBackfillingGender] = useState(false);
  const [editingGenderUser, setEditingGenderUser] = useState<AdminUser | null>(null);
  const [pendingGenderValue, setPendingGenderValue] = useState<StudentGender>('male');
  const [genderUpdateError, setGenderUpdateError] = useState<string | null>(null);
  const [isUpdatingGender, setIsUpdatingGender] = useState(false);
  const [reconcileFeedback, setReconcileFeedback] = useState<string | null>(null);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [discoveredUsers, setDiscoveredUsers] = useState<AdminUser[]>([]);
  const [curriculumSubjects, setCurriculumSubjects] = useState<SubjectConfig[]>([]);
  const [activeTeacherAssignments, setActiveTeacherAssignments] = useState<SubjectTeacherAssignment[]>([]);

  useEffect(() => {
    const unsubSubj = subscribeToCurriculumSubjects((list) => setCurriculumSubjects(list));
    const unsubAsg = subscribeToAllActiveSubjectAssignments((list) => setActiveTeacherAssignments(list));
    return () => {
      unsubSubj();
      unsubAsg();
    };
  }, []);

  const teacherSubjectsLookup = useMemo(() => {
    const summaries = buildTeacherWorkloadSummaries(curriculumSubjects, activeTeacherAssignments);
    const byKey = new Map<string, TeacherWorkloadSubjectItem[]>();
    for (const s of summaries) {
      if (s.teacherUid) byKey.set(`uid:${s.teacherUid}`, s.subjects);
      if (s.teacherEmail) byKey.set(`email:${normalizeEmail(s.teacherEmail)}`, s.subjects);
    }
    return byKey;
  }, [curriculumSubjects, activeTeacherAssignments]);

  const getTeacherManagedSubjects = (user: AdminUser): TeacherWorkloadSubjectItem[] => {
    if (user.teacherStatus === 'revoked') return [];
    const uidKey = user.uid ? `uid:${user.uid}` : user.id ? `uid:${user.id}` : '';
    const emailKey = user.email ? `email:${normalizeEmail(user.email)}` : '';
    return (uidKey && teacherSubjectsLookup.get(uidKey)) || (emailKey && teacherSubjectsLookup.get(emailKey)) || [];
  };

  const safeUsers = Array.isArray(users)
    ? users.filter((u): u is AdminUser => Boolean(u && typeof u === 'object' && u.id && u.role && (u.status as string) !== 'deleted'))
    : [];

  // Live search querying Firestore and Firebase Auth when admin searches
  useEffect(() => {
    const q = searchTerm.trim();
    if (!q || q.length < 2) {
      return;
    }

    const timer = setTimeout(async () => {
      try {
        const found = await searchUsersInFirestoreOrServer(q);
        if (Array.isArray(found) && found.length > 0) {
          setDiscoveredUsers((prev) => mergeUsers(prev, found));
        }
      } catch (e) {}
    }, 250);

    return () => clearTimeout(timer);
  }, [searchTerm]);

  const allAvailableUsers = mergeUsers(safeUsers, discoveredUsers);

  const handleManualRefresh = async () => {
    if (onRefreshFirebase) {
      setIsRefreshing(true);
      try {
        await onRefreshFirebase();
      } finally {
        setTimeout(() => setIsRefreshing(false), 500);
      }
    }
  };

  const isStudentAccount = (u: AdminUser) =>
    u.role !== 'master_admin' &&
    u.role !== 'teacher' &&
    u.teacherStatus !== 'revoked' &&
    (u.role === 'student' || u.role === 'cr' || u.role === 'gr' || Boolean(u.roles?.includes('student')));

  const legacyStudentsMissingGenderCount = safeUsers.filter(
    (u) => isStudentAccount(u) && !u.gender
  ).length;

  const handleBackfillLegacyGender = async () => {
    setIsBackfillingGender(true);
    setReconcileFeedback(null);
    try {
      const res = await backfillLegacyStudentsGender();
      if (!res.success) {
        setReconcileFeedback(res.error || 'Failed to backfill legacy student genders.');
      } else {
        setReconcileFeedback(
          `Legacy student gender backfill complete: updated ${res.updatedUsersCount ?? 0} student profile(s) and ${res.updatedEnrollmentsCount ?? 0} enrollment record(s) to Male.`
        );
        if (onRefreshFirebase) {
          await onRefreshFirebase();
        }
      }
    } catch (err: any) {
      setReconcileFeedback(err?.message || 'Unable to backfill legacy student genders.');
    } finally {
      setIsBackfillingGender(false);
    }
  };

  const handleConfirmGenderUpdate = async () => {
    if (!editingGenderUser) return;
    const targetUid = String(editingGenderUser.uid || editingGenderUser.id || '').trim();
    if (!targetUid) {
      setGenderUpdateError('Account UID missing.');
      return;
    }
    setIsUpdatingGender(true);
    setGenderUpdateError(null);
    try {
      const res = await updateStudentGenderByAdmin(targetUid, pendingGenderValue);
      if (!res.success) {
        setGenderUpdateError(res.error || 'Unable to update gender.');
        return;
      }
      onUpdateUser(editingGenderUser.id, { gender: pendingGenderValue });
      setEditingGenderUser(null);
      setReconcileFeedback(
        `Updated ${editingGenderUser.name}'s gender to ${pendingGenderValue === 'female' ? 'Female' : 'Male'}.`
      );
      if (onRefreshFirebase) {
        await onRefreshFirebase();
      }
    } catch (err: any) {
      setGenderUpdateError(err?.message || 'Unable to update gender.');
    } finally {
      setIsUpdatingGender(false);
    }
  };

  // Filtered users
  const filteredUsers = allAvailableUsers.filter((u) => {
    if (!u || !u.role) return false;
    // Role tab filtering
    if (
      activeTab === 'students' &&
      (u.teacherStatus === 'revoked' ||
        (u.role !== 'student' && !u.roles?.includes('student') && u.role !== 'cr' && u.role !== 'gr'))
    ) {
      return false;
    }
    if (activeTab === 'teachers' && (u.teacherStatus === 'revoked' || (u.role !== 'teacher' && !u.roles?.includes('teacher')))) return false;
    if (activeTab === 'crs' && !isUserCR(u)) return false;
    if (activeTab === 'grs' && !isUserGR(u)) return false;
    if (activeTab === 'firebase' && !u.isFirebaseUser && !u.studentId?.startsWith('26SE')) return false;
    if (
      activeTab === 'pending' &&
      u.status !== 'pending' &&
      u.teacherStatus !== 'registration_pending_verification' &&
      (u.emailVerified || u.role === 'master_admin')
    ) {
      return false;
    }

    // Gender filter (applies strictly to student/CR/GR accounts)
    if (genderFilter !== 'all') {
      if (!isStudentAccount(u)) return false;
      const effectiveGender = normalizeStudentGender(u.gender, 'male');
      if (effectiveGender !== genderFilter) return false;
    }

    // Search query
    if (searchTerm.trim()) {
      const q = searchTerm.toLowerCase().trim();
      const matchName = (u.name || '').toLowerCase().includes(q);
      const matchEmail = (u.email || '').toLowerCase().includes(q);
      const matchId = u.studentId?.toLowerCase().includes(q);
      const matchFather = u.fatherName?.toLowerCase().includes(q);
      const matchDept = u.department?.toLowerCase().includes(q);
      const matchClass = u.assignedClass?.toLowerCase().includes(q);
      const matchUid = u.uid?.toLowerCase().includes(q);
      const matchPhone = u.phone?.toLowerCase().includes(q);
      return (
        matchName ||
        matchEmail ||
        Boolean(matchId) ||
        Boolean(matchFather) ||
        Boolean(matchDept) ||
        Boolean(matchClass) ||
        Boolean(matchUid) ||
        Boolean(matchPhone)
      );
    }
    return true;
  });

  const handleToggleSuspend = (user: AdminUser) => {
    const newStatus: UserStatus = user.status === 'suspended' ? 'active' : 'suspended';
    onUpdateUser(user.id, { status: newStatus });
    setConfirmSuspendUser(null);
    setActionMenuUser(null);
  };

  const getRoleBadge = (role: UserRole, user?: AdminUser) => {
    if (user?.teacherStatus === 'revoked') {
      return <span className="px-2.5 py-0.5 bg-red-100 text-red-800 text-[10px] font-bold rounded-full">Revoked Teacher</span>;
    }
    if (
      (role === 'teacher' || user?.role === 'teacher') &&
      user?.subjectAccessStatus === 'revoked' &&
      (!user?.assignedSubjects || user.assignedSubjects.length === 0)
    ) {
      return <span className="px-2.5 py-0.5 bg-amber-100 text-amber-800 text-[10px] font-bold rounded-full">Teacher · 0 Subjects</span>;
    }
    if (user && isUserGR(user)) {
      return <span className="px-2.5 py-0.5 bg-[#F4EAE3] text-[#493222] text-[10px] font-bold rounded-full">GR</span>;
    }
    if (user && isUserCR(user)) {
      return <span className="px-2.5 py-0.5 bg-[#F0F5FA] text-[#3A7BD5] text-[10px] font-bold rounded-full">CR</span>;
    }
    switch (role) {
      case 'master_admin':
        return <span className="px-2.5 py-0.5 bg-[#493222] text-[#FFF9F1] text-[10px] font-bold rounded-full">Admin</span>;
      case 'teacher':
        return <span className="px-2.5 py-0.5 bg-[#EAF2E9] text-[#668064] text-[10px] font-bold rounded-full">Teacher</span>;
      case 'cr':
        return <span className="px-2.5 py-0.5 bg-[#F0F5FA] text-[#3A7BD5] text-[10px] font-bold rounded-full">CR</span>;
      case 'gr':
        return <span className="px-2.5 py-0.5 bg-[#F4EAE3] text-[#493222] text-[10px] font-bold rounded-full">GR</span>;
      case 'student':
      default:
        return <span className="px-2.5 py-0.5 bg-[#F8F0E5] text-[#806A56] text-[10px] font-bold rounded-full">Student</span>;
    }
  };

  const getStatusBadge = (status: UserStatus) => {
    switch (status) {
      case 'active':
        return <span className="px-2.5 py-0.5 bg-[#EAF2E9] text-[#668064] text-[10px] font-bold rounded-full">Active</span>;
      case 'pending':
        return <span className="px-2.5 py-0.5 bg-[#FFF3CD] text-[#B78103] text-[10px] font-bold rounded-full">Pending</span>;
      case 'suspended':
        return <span className="px-2.5 py-0.5 bg-[#FDE8E4] text-[#C84B31] text-[10px] font-bold rounded-full">Suspended</span>;
    }
  };

  return (
    <div className="space-y-5">
      {/* 1. Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h1 className="text-xl sm:text-2xl font-bold text-[#38271C]">User Management</h1>
          <p className="text-xs text-[#806A56] mt-0.5">
            Find accounts, review verification and manage roles.
          </p>
        </div>
      </div>

      {/* 2. Search & Controls */}
      <div className="flex flex-col sm:flex-row items-center justify-between gap-3 bg-[#FFF9F1] p-3 rounded-2xl border border-[#E6D8C7]">
        <div className="relative w-full sm:min-w-52 sm:flex-1">
          <Search className="w-4 h-4 text-[#806A56] absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            aria-label="Search users" placeholder="Name, email or student ID"
            className="w-full pl-9 pr-3.5 py-2 bg-white border border-[#D8C7B4] rounded-xl text-xs text-[#38271C] placeholder-[#806A56]/60 focus:outline-none focus:ring-2 focus:ring-[#493222]"
          />
        </div>

        <div className="flex items-center gap-2 w-full sm:w-auto justify-start sm:justify-end flex-wrap">
          {legacyStudentsMissingGenderCount > 0 && (
            <button
              type="button"
              onClick={handleBackfillLegacyGender}
              disabled={isBackfillingGender}
              className="px-3.5 py-2 bg-[#EAF2E9] hover:bg-[#DCEAD9] border border-[#C5DEC3] text-[#2F4F2E] text-xs font-bold rounded-xl flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50"
            >
              <UserCheck className={`w-3.5 h-3.5 text-[#668064] ${isBackfillingGender ? 'animate-spin' : ''}`} />
              <span>
                {isBackfillingGender
                  ? 'Assigning Legacy Gender...'
                  : `Assign ${legacyStudentsMissingGenderCount} Legacy Student${legacyStudentsMissingGenderCount === 1 ? '' : 's'} as Male`}
              </span>
            </button>
          )}

          {onReconcileAll && (
            <button
              type="button"
              onClick={async () => {
                setIsReconciling(true);
                setReconcileFeedback(null);
                try {
                  await onReconcileAll();
                  setReconcileFeedback('Checked the account directory and updated registry totals.');
                } catch (e: any) {
                  setReconcileFeedback(e?.message || 'Reconciliation failed.');
                } finally {
                  setIsReconciling(false);
                  setTimeout(() => setReconcileFeedback(null), 5000);
                }
              }}
              disabled={isReconciling}
              className="px-3.5 py-2 bg-[#F8F0E5] hover:bg-[#EFE3D3] border border-[#D8C7B4] text-[#493222] text-xs font-bold rounded-xl flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50"
            >
              <ShieldCheck className={`w-3.5 h-3.5 text-[#668064] ${isReconciling ? 'animate-spin' : ''}`} />
              <span>{isReconciling ? 'Reconciling...' : 'Reconcile Auth'}</span>
            </button>
          )}

          {onRefreshFirebase && (
            <button
              type="button"
              onClick={handleManualRefresh}
              disabled={isRefreshing || isFirebaseSyncing}
              className="px-3.5 py-2 bg-white border border-[#C5DEC3] text-[#668064] hover:bg-[#EAF2E9] text-xs font-semibold rounded-xl flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isRefreshing || isFirebaseSyncing ? 'animate-spin' : ''}`} />
              <span>Sync Firebase</span>
            </button>
          )}

          {/* Segmented Gender Filter */}
          <div
            className="inline-flex items-center bg-[#F8F0E5] border border-[#E6D8C7] rounded-xl p-0.5 text-xs font-semibold"
            role="group"
            aria-label="Filter students by gender"
          >
            {(['all', 'male', 'female'] as const).map((g) => (
              <button
                key={g}
                type="button"
                onClick={() => setGenderFilter(g)}
                className={`px-3 py-1.5 rounded-lg transition-colors cursor-pointer ${
                  genderFilter === g
                    ? 'bg-[#493222] text-[#FFF9F1]'
                    : 'text-[#806A56] hover:text-[#38271C]'
                }`}
              >
                {g === 'all' ? 'All Genders' : g === 'male' ? 'Male' : 'Female'}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Reconcile feedback toast */}
      {reconcileFeedback && (
        <div className="p-3 bg-[#EAF2E9] border border-[#C5DEC3] text-[#4A5B49] rounded-2xl text-xs font-medium flex items-center justify-between">
          <div className="flex items-center gap-2">
            <ShieldCheck className="w-4 h-4 text-[#668064] shrink-0" />
            <span>{reconcileFeedback}</span>
          </div>
          <button onClick={() => setReconcileFeedback(null)} className="p-1 hover:bg-[#C5DEC3]/40 rounded-lg">
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* 3. Filter Tabs (Matching Mockup 3) */}
      <div className="flex items-center gap-2 overflow-x-auto pb-1 text-xs font-semibold scrollbar-none">
        <button
          onClick={() => setActiveTab('all')}
          className={`px-3.5 py-1.5 rounded-xl transition-colors shrink-0 cursor-pointer ${
            activeTab === 'all'
              ? 'bg-[#493222] text-[#FFF9F1]'
              : 'bg-[#FFF9F1] text-[#806A56] hover:text-[#38271C] border border-[#E6D8C7]'
          }`}
        >
          All Users ({safeUsers.length})
        </button>
        <button
          onClick={() => setActiveTab('students')}
          className={`px-3.5 py-1.5 rounded-xl transition-colors shrink-0 cursor-pointer ${
            activeTab === 'students'
              ? 'bg-[#493222] text-[#FFF9F1]'
              : 'bg-[#FFF9F1] text-[#806A56] hover:text-[#38271C] border border-[#E6D8C7]'
          }`}
        >
          Students ({safeUsers.filter((u) => isStudentAccount(u)).length})
        </button>
        <button
          onClick={() => setActiveTab('firebase')}
          className={`px-3.5 py-1.5 rounded-xl transition-colors shrink-0 cursor-pointer flex items-center gap-1.5 ${
            activeTab === 'firebase'
              ? 'bg-[#493222] text-[#FFF9F1]'
              : 'bg-[#FFF9F1] text-[#668064] hover:text-[#38271C] border border-[#C5DEC3]'
          }`}
        >
          <Database className="w-3 h-3" />
          <span>Firebase Registered ({safeUsers.filter((u) => u.isFirebaseUser || u.studentId?.startsWith('26SE')).length})</span>
        </button>
        <button
          onClick={() => setActiveTab('teachers')}
          className={`px-3.5 py-1.5 rounded-xl transition-colors shrink-0 cursor-pointer ${
            activeTab === 'teachers'
              ? 'bg-[#493222] text-[#FFF9F1]'
              : 'bg-[#FFF9F1] text-[#806A56] hover:text-[#38271C] border border-[#E6D8C7]'
          }`}
        >
          Teachers ({safeUsers.filter((u) => (u.role === 'teacher' || u.roles?.includes('teacher')) && u.teacherStatus !== 'revoked').length})
        </button>
        <button
          onClick={() => setActiveTab('crs')}
          className={`px-3.5 py-1.5 rounded-xl transition-colors shrink-0 cursor-pointer ${
            activeTab === 'crs'
              ? 'bg-[#493222] text-[#FFF9F1]'
              : 'bg-[#FFF9F1] text-[#806A56] hover:text-[#38271C] border border-[#E6D8C7]'
          }`}
        >
          Class Representatives ({safeUsers.filter((u) => isUserCR(u)).length})
        </button>
        <button
          onClick={() => setActiveTab('grs')}
          className={`px-3.5 py-1.5 rounded-xl transition-colors shrink-0 cursor-pointer ${
            activeTab === 'grs'
              ? 'bg-[#493222] text-[#FFF9F1]'
              : 'bg-[#FFF9F1] text-[#806A56] hover:text-[#38271C] border border-[#E6D8C7]'
          }`}
        >
          Girl Representatives ({safeUsers.filter((u) => isUserGR(u)).length})
        </button>
        <button
          onClick={() => setActiveTab('pending')}
          className={`px-3.5 py-1.5 rounded-xl transition-colors shrink-0 cursor-pointer ${
            activeTab === 'pending'
              ? 'bg-[#493222] text-[#FFF9F1]'
              : 'bg-[#FFF9F1] text-[#806A56] hover:text-[#38271C] border border-[#E6D8C7]'
          }`}
        >
          Pending (
          {
            safeUsers.filter(
              (u) =>
                u.role !== 'master_admin' &&
                (u.status === 'pending' ||
                  u.teacherStatus === 'registration_pending_verification' ||
                  !u.emailVerified)
            ).length
          }
          )
        </button>
      </div>

      <div className="flex items-center justify-between gap-3 text-xs text-[#806A56]">
        <span aria-live="polite"><strong className="text-[#38271C]">{filteredUsers.length} of {allAvailableUsers.length}</strong> {allAvailableUsers.length === 1 ? 'account' : 'accounts'}</span>
        {(searchTerm || genderFilter !== 'all' || activeTab !== 'all') && (
          <button className="font-bold text-[#493222] underline underline-offset-4 cursor-pointer"
            onClick={() => { setSearchTerm(''); setGenderFilter('all'); setActiveTab('all'); setActionMenuUser(null); }}>
            Clear filters
          </button>
        )}
      </div>
      <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl overflow-hidden shadow-2xs">
        <AdminTableScroll label="User accounts">
          <table className="w-full text-left text-xs">
            <thead className="bg-[#F8F0E5]/80 text-[#806A56] uppercase text-[10px] tracking-wider font-bold border-b border-[#E6D8C7]">
              <tr>
                <th className="py-3 px-4 w-12">#</th>
                <th className="py-3 px-4">Name</th>
                <th className="py-3 px-4">Email & Verification</th>
                <th className="py-3 px-4">Role & Class</th>
                <th className="py-3 px-4">Status</th>
                <th className="py-3 px-4">Registered</th>
                <th className="py-3 px-4">Last Login</th>
                <th className="py-3 px-4 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#E6D8C7]/50 text-[#38271C]">
              {filteredUsers.length === 0 ? (
                <tr>
                  <td colSpan={8} className="py-8 text-center text-xs text-[#806A56]">
                    No registered users match your search criteria.
                  </td>
                </tr>
              ) : (
                filteredUsers.map((user, idx) => (
                  <tr key={user.id} className="hover:bg-[#F3E9DD]/40 transition-colors">
                    <td className="py-3.5 px-4 font-semibold text-[#806A56]">{idx + 1}</td>
                    <td className="py-3.5 px-4 font-bold text-[#38271C]">
                      <div className="flex items-center gap-2.5">
                        <UserAvatar
                          name={user.name}
                          target={{
                            uid: user.uid,
                            id: user.id,
                            email: user.email,
                            assignedClass: user.assignedClass,
                            profileImage: user.profileImage ?? null,
                          }}
                          viewer={viewer || { role: 'master_admin', email: 'hasnainbuilds724656@gmail.com' }}
                          portalContext="admin_portal"
                          fallbackAvatarUrl={user.avatarUrl}
                          size="xs"
                          shape="circle"
                          tone="warm"
                        />
                        <div>
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <span>{user.name}</span>
                            {user.fatherName && (
                              <span className="text-[10px] text-[#806A56] font-normal">
                                (S/D of {user.fatherName})
                              </span>
                            )}
                          </div>
                          <div className="flex items-center gap-1.5 mt-0.5 flex-wrap">
                            {user.studentId && (
                              <span className="text-[10px] text-[#493222] font-mono bg-[#EFE3D3] px-1 rounded">
                                {user.studentId}
                              </span>
                            )}
                            {isStudentAccount(user) && (
                              <span className="text-[10px] text-[#806A56] font-semibold">
                                · {normalizeStudentGender(user.gender, 'male') === 'female' ? 'Female' : 'Male'}
                                {!user.gender ? ' (Legacy)' : ''}
                              </span>
                            )}
                            {user.phone && (
                              <span className="text-[10px] text-[#806A56] font-normal">
                                {user.phone}
                              </span>
                            )}
                          </div>
                        </div>
                      </div>
                    </td>
                    <td className="py-3.5 px-4">
                      <div className="text-[#493222] font-mono text-[11px]">{user.email}</div>
                      <div className="mt-1">
                        {user.emailVerified || user.role === 'master_admin' ? (
                          <span className="px-2 py-0.5 bg-[#EAF2E9] text-[#668064] text-[9px] font-bold rounded-full">
                            Verified
                          </span>
                        ) : (
                          <span className="px-2 py-0.5 bg-amber-100 text-amber-800 text-[9px] font-bold rounded-full">
                            Pending Verification
                          </span>
                        )}
                      </div>
                    </td>
                    <td className="py-3.5 px-4">
                      <div>{getRoleBadge(user.role, user)}</div>
                      {(() => {
                        const managed = getTeacherManagedSubjects(user);
                        if (managed.length > 0) {
                          return (
                            <div className="mt-1 space-y-0.5 max-w-[240px]">
                              <div className="text-[10px] font-bold text-[#2F4F2E]">
                                Manages {managed.length} {managed.length === 1 ? 'subject' : 'subjects'}
                              </div>
                              <div className="text-[10px] text-[#806A56] truncate" title={managed.map((m) => `${m.subjectName} (${formatTeacherClassSectionBadge(m)})`).join(', ')}>
                                {managed
                                  .slice(0, 2)
                                  .map((m) => `${m.subjectName} (${formatTeacherClassSectionBadge(m)})`)
                                  .join(', ')}
                                {managed.length > 2 ? ` +${managed.length - 2} more` : ''}
                              </div>
                            </div>
                          );
                        }
                        return (
                          <div className="text-[10px] text-[#806A56] mt-1">
                            {user.assignedClass || user.department || 'Unassigned'}
                          </div>
                        );
                      })()}
                    </td>
                    <td className="py-3.5 px-4">{getStatusBadge(user.status)}</td>
                    <td className="py-3.5 px-4 text-[#806A56] whitespace-nowrap">{user.registeredDate}</td>
                    <td className="py-3.5 px-4 whitespace-nowrap">
                      {user.lastLogin ? (
                        <div>
                          <div className="font-semibold text-[#38271C]">{user.lastLogin}</div>
                          <div className="text-[10px] text-[#806A56]">
                            {user.loginCount || 1} {(user.loginCount || 1) === 1 ? 'login' : 'logins'}
                          </div>
                        </div>
                      ) : (
                        <span className="text-[11px] text-[#806A56] italic">Never</span>
                      )}
                    </td>
                    <td className="py-3.5 px-4 text-right relative">
                      <button
                        onClick={() => setActionMenuUser(actionMenuUser === user.id ? null : user.id)}
                        className="p-1.5 hover:bg-[#EFE3D3] rounded-lg text-[#806A56] hover:text-[#38271C] transition-colors cursor-pointer"
                        aria-label={`Actions for ${user.name}`} aria-expanded={actionMenuUser === user.id}
                      >
                        <MoreVertical className="w-4 h-4" />
                      </button>

                      {/* Dropdown Action Menu */}
                      {actionMenuUser === user.id && (
                        <dialog
                          aria-label={`Manage ${user.name}`}
                          ref={node => { if (node && !node.open) node.showModal(); }}
                          onCancel={() => setActionMenuUser(null)}
                          onClick={event => { if (event.target === event.currentTarget) setActionMenuUser(null); }}
                          className="admin-actions m-auto w-[92vw] max-w-sm max-h-[85dvh] rounded-2xl bg-[#FFF9F1] text-[#38271C] text-left shadow-xl backdrop:bg-black/50"
                        >
                          <div className="p-3 divide-y divide-[#E6D8C7]">
                            <div className="flex items-center justify-between gap-2 pb-2 px-2">
                              <div className="min-w-0">
                                <h2 className="text-base font-bold break-words">{user.name}</h2>
                                <p className="text-xs break-all text-[#806A56]">{user.email}</p>
                              </div>
                              <button aria-label="Close account actions" onClick={() => setActionMenuUser(null)} className="p-3"><X size={18}/></button>
                            </div>
                          <div className="py-1">
                            <button
                              onClick={() => {
                                setSelectedUser(user);
                                setActionMenuUser(null);
                              }}
                              className="w-full px-3.5 py-1.5 text-xs text-[#38271C] hover:bg-[#F3E9DD] flex items-center gap-2 cursor-pointer"
                            >
                              <Edit3 className="w-3.5 h-3.5 text-[#3A7BD5]" />
                              <span>View Account Details</span>
                            </button>
                            {onNavigateToTeacherAssignments && (
                              <button
                                onClick={() => {
                                  onNavigateToTeacherAssignments();
                                  setActionMenuUser(null);
                                }}
                                className="w-full px-3.5 py-1.5 text-xs text-[#38271C] hover:bg-[#F3E9DD] flex items-center gap-2 cursor-pointer"
                              >
                                <Briefcase className="w-3.5 h-3.5 text-[#806A56]" />
                                <span>Assign Teacher Load</span>
                              </button>
                            )}
                            {onNavigateToCRAssignments && (
                              <button
                                onClick={() => {
                                  onNavigateToCRAssignments();
                                  setActionMenuUser(null);
                                }}
                                className="w-full px-3.5 py-1.5 text-xs text-[#38271C] hover:bg-[#F3E9DD] flex items-center gap-2 cursor-pointer"
                              >
                                <UserCheck className="w-3.5 h-3.5 text-[#3A7BD5]" />
                                <span>Appoint Class CR</span>
                              </button>
                            )}
                            {onNavigateToGRAssignments && (
                              <button
                                onClick={() => {
                                  onNavigateToGRAssignments();
                                  setActionMenuUser(null);
                                }}
                                className="w-full px-3.5 py-1.5 text-xs text-[#38271C] hover:bg-[#F3E9DD] flex items-center gap-2 cursor-pointer"
                              >
                                <UserCheck className="w-3.5 h-3.5 text-[#493222]" />
                                <span>Appoint Section GR</span>
                              </button>
                            )}
                            {isStudentAccount(user) && (
                              <button
                                onClick={() => {
                                  setEditingGenderUser(user);
                                  setPendingGenderValue(normalizeStudentGender(user.gender, 'male'));
                                  setGenderUpdateError(null);
                                  setActionMenuUser(null);
                                }}
                                className="w-full px-3.5 py-1.5 text-xs text-[#38271C] hover:bg-[#F3E9DD] flex items-center gap-2 cursor-pointer"
                              >
                                <Edit3 className="w-3.5 h-3.5 text-[#668064]" />
                                <span>Edit Student Gender</span>
                              </button>
                            )}
                          </div>

                          {/* Distinct Operation A: Revoke Role (Preserves Firebase Auth Account) */}
                          {user.role !== 'master_admin' &&
                            user.teacherStatus !== 'revoked' &&
                            (user.role === 'teacher' || user.roles?.includes('teacher') || isUserCR(user) || isUserGR(user)) && (
                            <div className="py-1">
                              {(user.role === 'teacher' || user.roles?.includes('teacher')) && (
                                <button
                                  onClick={() => {
                                    setRevokeConfirmUser({ user, role: 'teacher' });
                                    setActionMenuUser(null);
                                  }}
                                  className="w-full px-3.5 py-1.5 text-xs text-amber-800 hover:bg-amber-50 flex items-center gap-2 cursor-pointer font-medium"
                                >
                                  <UserMinus className="w-3.5 h-3.5 text-amber-600" />
                                  <span>Revoke Faculty Role</span>
                                </button>
                              )}
                              {isUserCR(user) && user.role !== 'teacher' && (
                                <button
                                  onClick={() => {
                                    setRevokeConfirmUser({ user, role: 'cr' });
                                    setActionMenuUser(null);
                                  }}
                                  className="w-full px-3.5 py-1.5 text-xs text-[#3A7BD5] hover:bg-[#F0F5FA] flex items-center gap-2 cursor-pointer font-medium"
                                >
                                  <UserMinus className="w-3.5 h-3.5 text-[#3A7BD5]" />
                                  <span>Revoke CR Privileges</span>
                                </button>
                              )}
                              {isUserGR(user) && user.role !== 'teacher' && (
                                <button
                                  onClick={() => {
                                    setRevokeConfirmUser({ user, role: 'gr' });
                                    setActionMenuUser(null);
                                  }}
                                  className="w-full px-3.5 py-1.5 text-xs text-[#493222] hover:bg-[#F8F0E5] flex items-center gap-2 cursor-pointer font-medium"
                                >
                                  <UserMinus className="w-3.5 h-3.5 text-[#493222]" />
                                  <span>Revoke GR Privileges</span>
                                </button>
                              )}
                            </div>
                          )}

                          {/* Suspend or Reactivate */}
                          {user.role !== 'master_admin' && (
                            <div className="py-1">
                              <button
                                onClick={() => {
                                  setConfirmSuspendUser(user);
                                  setActionMenuUser(null);
                                }}
                                className="w-full px-3.5 py-1.5 text-xs text-[#806A56] hover:bg-[#FDE8E4]/50 flex items-center gap-2 cursor-pointer"
                              >
                                {user.status === 'suspended' ? (
                                  <>
                                    <UserCheck className="w-3.5 h-3.5 text-[#668064]" />
                                    <span className="text-[#668064]">Reactivate User</span>
                                  </>
                                ) : (
                                  <>
                                    <UserX className="w-3.5 h-3.5 text-[#C84B31]" />
                                    <span>Suspend User</span>
                                  </>
                                )}
                              </button>

                              {/* Distinct Operation B: Delete Account Completely */}
                              {onDeleteUserCompletely && (
                                <button
                                  onClick={() => {
                                    setDeleteConfirmUser(user);
                                    setActionMenuUser(null);
                                  }}
                                  className="w-full px-3.5 py-1.5 text-xs text-[#C84B31] hover:bg-[#FDE8E4] flex items-center gap-2 cursor-pointer font-bold"
                                >
                                  <Trash2 className="w-3.5 h-3.5 text-[#C84B31]" />
                                  <span>Delete Account Completely</span>
                                </button>
                              )}
                            </div>
                          )}
                          </div>
                        </dialog>
                      )}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </AdminTableScroll>


      </div>

      {/* Confirmation Modal for Suspension */}
      {confirmSuspendUser && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-xs">
          <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl p-6 max-w-sm w-full shadow-2xl animate-in zoom-in-95 space-y-4">
            <div className="w-12 h-12 rounded-2xl bg-[#FDE8E4] text-[#C84B31] flex items-center justify-center mx-auto">
              <AlertTriangle className="w-6 h-6" />
            </div>

            <div className="text-center">
              <h3 className="text-base font-bold text-[#38271C]">
                {confirmSuspendUser.status === 'suspended' ? 'Reactivate Account?' : 'Suspend Account?'}
              </h3>
              <p className="text-xs text-[#806A56] mt-1.5 leading-relaxed">
                Are you sure you want to {confirmSuspendUser.status === 'suspended' ? 'reactivate' : 'suspend'}{' '}
                <strong className="text-[#38271C]">{confirmSuspendUser.name}</strong> ({confirmSuspendUser.email})?
                {confirmSuspendUser.status !== 'suspended' &&
                  ' Suspended users are immediately blocked from logging into the portal and executing API actions.'}
              </p>
            </div>

            <div className="flex items-center gap-2 pt-2">
              <button
                type="button"
                onClick={() => setConfirmSuspendUser(null)}
                className="flex-1 py-2.5 bg-white border border-[#E6D8C7] text-xs font-semibold text-[#806A56] rounded-xl hover:bg-[#F8F0E5] cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => handleToggleSuspend(confirmSuspendUser)}
                className={`flex-1 py-2.5 text-xs font-bold rounded-xl text-white shadow-xs cursor-pointer ${
                  confirmSuspendUser.status === 'suspended'
                    ? 'bg-[#668064] hover:bg-[#526850]'
                    : 'bg-[#C84B31] hover:bg-[#a63c26]'
                }`}
              >
                {confirmSuspendUser.status === 'suspended' ? 'Confirm Reactivate' : 'Confirm Suspend'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* View User Record Details Modal */}
      {selectedUser && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-xs">
          <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl p-6 max-w-md w-full shadow-2xl animate-in zoom-in-95 space-y-4">
            <div className="flex items-center justify-between pb-3 border-b border-[#E6D8C7]">
              <h3 className="text-sm font-bold text-[#38271C]">User Account Details</h3>
              <button onClick={() => setSelectedUser(null)} className="p-1 text-[#806A56] hover:text-[#38271C]">
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="flex items-center gap-3">
              <UserAvatar
                name={selectedUser.name}
                target={{
                  uid: selectedUser.uid,
                  id: selectedUser.id,
                  email: selectedUser.email,
                  assignedClass: selectedUser.assignedClass,
                  profileImage: selectedUser.profileImage ?? null,
                }}
                viewer={viewer || { role: 'master_admin', email: 'hasnainbuilds724656@gmail.com' }}
                portalContext="admin_portal"
                fallbackAvatarUrl={selectedUser.avatarUrl}
                size="md"
                shape="circle"
                tone="dark"
                className="w-12 h-12"
              />
              <div>
                <h4 className="font-bold text-sm text-[#38271C]">{selectedUser.name}</h4>
                <p className="text-xs text-[#806A56]">{selectedUser.email}</p>
                <div className="flex items-center gap-2 mt-1">
                  {getRoleBadge(selectedUser.role, selectedUser)}
                  {getStatusBadge(selectedUser.status)}
                </div>
              </div>
            </div>

            <div className="p-3 bg-white border border-[#E6D8C7] rounded-xl space-y-2 text-xs">
              <div className="flex justify-between gap-2">
                <span className="text-[#806A56]">Firebase UID:</span>
                <span className="font-mono text-[11px] text-[#38271C] break-all text-right">
                  {selectedUser.uid || selectedUser.id}
                </span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-[#806A56]">Student / Employee ID:</span>
                <span className="font-semibold text-[#38271C]">{selectedUser.studentId || 'N/A'}</span>
              </div>
              {selectedUser.fatherName && (
                <div className="flex justify-between gap-2">
                  <span className="text-[#806A56]">Father / Guardian Name:</span>
                  <span className="font-semibold text-[#38271C]">{selectedUser.fatherName}</span>
                </div>
              )}
              <div className="flex justify-between gap-2">
                <span className="text-[#806A56]">Phone / Contact:</span>
                <span className="font-semibold text-[#38271C]">{selectedUser.phone || 'Not provided'}</span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-[#806A56]">Email Verification:</span>
                <span
                  className={`font-bold ${
                    selectedUser.emailVerified || selectedUser.role === 'master_admin'
                      ? 'text-[#668064]'
                      : 'text-amber-700'
                  }`}
                >
                  {selectedUser.emailVerified || selectedUser.role === 'master_admin' ? 'Verified' : 'Pending Verification'}
                </span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-[#806A56]">Department:</span>
                <span className="font-semibold text-[#38271C]">{selectedUser.department || 'Computer Science'}</span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-[#806A56]">Assigned Section / Class:</span>
                <span className="font-semibold text-[#38271C]">{selectedUser.assignedClass || 'None'}</span>
              </div>
              {(() => {
                const managed = getTeacherManagedSubjects(selectedUser);
                if (managed.length > 0) {
                  return (
                    <div className="space-y-1.5 pt-1 border-t border-[#E6D8C7]/60">
                      <div className="flex justify-between gap-2">
                        <span className="text-[#806A56]">Managed Subjects:</span>
                        <span className="font-bold text-[#2F4F2E]">
                          {managed.length} {managed.length === 1 ? 'Subject' : 'Subjects'}
                        </span>
                      </div>
                      <div className="space-y-1">
                        {managed.map((m) => (
                          <div
                            key={m.subjectId}
                            className="px-2.5 py-1.5 rounded-lg bg-[#F8F0E5] border border-[#E6D8C7] flex items-center justify-between gap-2"
                          >
                            <span className="font-semibold text-[#38271C] truncate">
                              {m.subjectName}
                              {m.subjectCode ? (
                                <span className="font-mono text-[10px] text-[#806A56] ml-1">({m.subjectCode})</span>
                              ) : null}
                            </span>
                            <span className="text-[10px] font-bold text-[#493222] whitespace-nowrap shrink-0">
                              {formatTeacherClassSectionBadge(m)}
                            </span>
                          </div>
                        ))}
                      </div>
                    </div>
                  );
                }
                if (selectedUser.assignedSubjects && selectedUser.assignedSubjects.length > 0) {
                  return (
                    <div className="flex justify-between gap-2">
                      <span className="text-[#806A56]">Assigned Subjects:</span>
                      <span className="font-semibold text-[#38271C] text-right">
                        {selectedUser.assignedSubjects.join(', ')}
                      </span>
                    </div>
                  );
                }
                return null;
              })()}
              <div className="flex justify-between gap-2 border-t border-[#E6D8C7]/60 pt-2">
                <span className="text-[#806A56]">Registered Date:</span>
                <span className="font-semibold text-[#38271C]">{selectedUser.registeredDate}</span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-[#806A56]">Last Login:</span>
                <span className="font-semibold text-[#38271C]">
                  {selectedUser.lastLogin || 'Not logged in yet'}
                </span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-[#806A56]">Total Logins / Method:</span>
                <span className="font-semibold text-[#38271C]">
                  {selectedUser.loginCount || 0}
                  {selectedUser.lastLoginMethod ? ` (${selectedUser.lastLoginMethod})` : ''}
                </span>
              </div>
            </div>

            <button
              onClick={() => setSelectedUser(null)}
              className="w-full py-2 bg-[#493222] text-[#FFF9F1] font-bold text-xs rounded-xl"
            >
              Close
            </button>
          </div>
        </div>
      )}

      {/* Operation A Modal: Confirm Role Revocation (Preserves Firebase Auth Account) */}
      {revokeConfirmUser && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-xs">
          <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl p-6 max-w-md w-full shadow-2xl animate-in zoom-in-95 space-y-4">
            <div className="flex items-center gap-3">
              <div className="w-12 h-12 rounded-2xl bg-amber-100 text-amber-800 flex items-center justify-center shrink-0">
                <UserMinus className="w-6 h-6 text-amber-700" />
              </div>
              <div>
                <h3 className="text-base font-bold text-[#38271C]">
                  {revokeConfirmUser.role === 'teacher'
                    ? revokeConfirmUser.subject
                      ? 'Revoke Subject Assignment?'
                      : 'Revoke Entire Teacher Role?'
                    : revokeConfirmUser.role === 'gr'
                      ? 'Revoke GR Privileges?'
                      : 'Revoke CR Privileges?'}
                </h3>
                <p className="text-xs text-[#806A56]">
                  Role Revocation preserves the user's underlying account and identity.
                </p>
              </div>
            </div>

            <div className="p-3.5 bg-white border border-[#E6D8C7] rounded-2xl space-y-2 text-xs">
              <div className="flex justify-between items-center">
                <span className="text-[#806A56]">Target User:</span>
                <span className="font-bold text-[#38271C]">{revokeConfirmUser.user.name}</span>
              </div>
              <div className="flex justify-between items-center">
                <span className="text-[#806A56]">Email / Identity:</span>
                <span className="font-mono text-[11px] text-[#493222]">{revokeConfirmUser.user.email}</span>
              </div>
              {revokeConfirmUser.user.uid && (
                <div className="flex justify-between items-center">
                  <span className="text-[#806A56]">Verified UID:</span>
                  <span className="font-mono text-[10px] text-[#806A56]">{revokeConfirmUser.user.uid}</span>
                </div>
              )}
            </div>

            {revokeRoleError && (
              <div className="p-3 bg-[#FDE8E4] border border-[#C84B31]/40 rounded-xl text-xs font-semibold text-[#A73B24]">
                {revokeRoleError}
              </div>
            )}

            <div className="p-3 bg-amber-50 border border-amber-200 rounded-xl space-y-1.5 text-[11px] text-amber-900 leading-relaxed">
              <p className="font-bold flex items-center gap-1.5">
                <ShieldCheck className="w-3.5 h-3.5 text-amber-700" />
                <span>Account Preservation Guarantees:</span>
              </p>
              <ul className="list-disc pl-4 space-y-1 text-amber-800">
                <li>The user's Firebase Authentication account and historical records remain preserved.</li>
                {revokeConfirmUser.role === 'teacher' ? (
                  <>
                    <li>Both Teacher Portal and Student Portal access are disabled — on sign-in, this user will see the Teacher Access Revoked screen.</li>
                    <li>Occupied subject(s) will be vacated and marked Unassigned, while all lecture files, assignments, student submissions, and attendance history remain 100% intact.</li>
                  </>
                ) : (
                  <>
                    <li>The user retains their Student Portal access and student identity.</li>
                    <li>
                      {revokeConfirmUser.role === 'gr' ? 'GR' : 'CR'} privileges for{' '}
                      {revokeConfirmUser.user.assignedClass || 'their class'} will be revoked.
                    </li>
                  </>
                )}
              </ul>
            </div>

            <div className="flex items-center gap-2 pt-2">
              <button
                type="button"
                disabled={isRevokingRole}
                onClick={() => {
                  setRevokeConfirmUser(null);
                  setRevokeRoleError(null);
                }}
                className="flex-1 py-2.5 bg-white border border-[#E6D8C7] text-xs font-semibold text-[#806A56] rounded-xl hover:bg-[#F8F0E5] cursor-pointer disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={isRevokingRole}
                onClick={async () => {
                  setRevokeRoleError(null);
                  setIsRevokingRole(true);
                  try {
                    if (onRevokeRole) {
                      await onRevokeRole(revokeConfirmUser.user, revokeConfirmUser.role, revokeConfirmUser.subject);
                    }
                    setRevokeConfirmUser(null);
                  } catch (err: any) {
                    setRevokeRoleError(err?.message || 'Failed to execute role revocation.');
                  } finally {
                    setIsRevokingRole(false);
                  }
                }}
                className="flex-1 py-2.5 text-xs font-bold rounded-xl text-white bg-amber-700 hover:bg-amber-800 shadow-xs cursor-pointer disabled:opacity-50"
              >
                {isRevokingRole ? 'Revoking...' : 'Confirm Revoke'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Operation B Modal: Confirm Permanent Account Deletion */}
      {deleteConfirmUser && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-xs">
          <div className="bg-[#FFF9F1] border-2 border-[#C84B31]/30 rounded-3xl p-6 max-w-lg w-full shadow-2xl animate-in zoom-in-95 space-y-4">
            <div className="flex items-center gap-3">
              <div className="w-12 h-12 rounded-2xl bg-[#FDE8E4] text-[#C84B31] flex items-center justify-center shrink-0">
                <Trash2 className="w-6 h-6 text-[#C84B31]" />
              </div>
              <div>
                <h3 className="text-base font-bold text-[#C84B31]">
                  Permanently Delete User Account?
                </h3>
                <p className="text-xs text-[#806A56]">
                  Complete deletion from Firebase Authentication, database, and all role assignments.
                </p>
              </div>
            </div>

            {/* Target Account Summary Card */}
            <div className="p-3.5 bg-white border border-[#E6D8C7] rounded-2xl space-y-2 text-xs">
              <div className="flex justify-between items-center">
                <span className="text-[#806A56]">Account Name:</span>
                <span className="font-bold text-[#38271C]">{deleteConfirmUser.name}</span>
              </div>
              <div className="flex justify-between items-center">
                <span className="text-[#806A56]">Email Address:</span>
                <span className="font-mono text-[11px] text-[#493222] font-semibold">{deleteConfirmUser.email}</span>
              </div>
              <div className="flex justify-between items-center">
                <span className="text-[#806A56]">Firebase UID:</span>
                <span className="font-mono text-[10px] text-[#806A56] bg-[#F8F0E5] px-1.5 py-0.5 rounded">
                  {deleteConfirmUser.uid || 'Pending / Legacy UID'}
                </span>
              </div>
              <div className="flex justify-between items-center">
                <span className="text-[#806A56]">Current Category:</span>
                <div>{getRoleBadge(deleteConfirmUser.role)}</div>
              </div>
              {deleteConfirmUser.assignedSubjects && deleteConfirmUser.assignedSubjects.length > 0 && (
                <div className="flex justify-between items-center">
                  <span className="text-[#806A56]">Assigned Subject(s):</span>
                  <span className="font-semibold text-amber-800">{deleteConfirmUser.assignedSubjects.join(', ')}</span>
                </div>
              )}
              {deleteConfirmUser.assignedClass && (
                <div className="flex justify-between items-center">
                  <span className="text-[#806A56]">Assigned Section:</span>
                  <span className="font-semibold text-[#38271C]">{deleteConfirmUser.assignedClass}</span>
                </div>
              )}
            </div>

            {/* Invariant Warnings & Preservation Guarantee */}
            <div className="p-3.5 bg-[#FDE8E4]/60 border border-[#C84B31]/30 rounded-2xl space-y-2 text-[11px] text-[#38271C] leading-relaxed">
              <p className="font-bold text-[#C84B31] flex items-center gap-1.5">
                <AlertTriangle className="w-4 h-4 text-[#C84B31] shrink-0" />
                <span>Deletion Impact & Academic Invariants:</span>
              </p>
              <ul className="list-disc pl-4 space-y-1 text-[#806A56]">
                <li><strong className="text-[#38271C]">Authentication Purge:</strong> Account and active sessions will be deleted from Firebase Authentication.</li>
                <li><strong className="text-[#38271C]">Role Revocation:</strong> All active roles (Teacher, CR, bindings) are revoked immediately.</li>
                <li><strong className="text-[#38271C]">Subject Vacancy:</strong> Any assigned subjects become vacant for a new teacher to be invited.</li>
                <li><strong className="text-[#668064]">Academic Preservation:</strong> All lecture documents, assignments, student submissions, and attendance history remain 100% INTACT.</li>
                <li><strong className="text-[#38271C]">Dashboard Sync:</strong> Account is purged from active directories, role tallies, and charts in real time.</li>
              </ul>
            </div>

            <div className="flex items-center gap-2 pt-2">
              <button
                type="button"
                onClick={() => setDeleteConfirmUser(null)}
                disabled={isDeleting}
                className="flex-1 py-2.5 bg-white border border-[#E6D8C7] text-xs font-semibold text-[#806A56] rounded-xl hover:bg-[#F8F0E5] cursor-pointer disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={isDeleting}
                onClick={async () => {
                  if (onDeleteUserCompletely) {
                    setIsDeleting(true);
                    try {
                      await onDeleteUserCompletely(deleteConfirmUser);
                      setDeleteConfirmUser(null);
                    } catch (error: any) {
                      window.alert(error.message || 'Account deletion failed.');
                    } finally {
                      setIsDeleting(false);
                    }
                  }
                }}
                className="flex-1 py-2.5 text-xs font-bold rounded-xl text-white bg-[#C84B31] hover:bg-[#a63c26] shadow-xs cursor-pointer flex items-center justify-center gap-1.5 disabled:opacity-50"
              >
                {isDeleting ? (
                  <>
                    <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                    <span>Deleting Account...</span>
                  </>
                ) : (
                  <>
                    <Trash2 className="w-3.5 h-3.5" />
                    <span>Confirm Permanent Deletion</span>
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Guarded Edit Student Gender Modal */}
      {editingGenderUser && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-xs">
          <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl p-6 max-w-sm w-full shadow-2xl space-y-4">
            <div className="flex items-center justify-between pb-3 border-b border-[#E6D8C7]">
              <h3 className="text-sm font-bold text-[#38271C]">Edit Student Gender</h3>
              <button
                type="button"
                onClick={() => !isUpdatingGender && setEditingGenderUser(null)}
                className="p-1 text-[#806A56] hover:text-[#38271C] cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="text-xs space-y-1">
              <div className="font-bold text-[#38271C]">{editingGenderUser.name}</div>
              <div className="font-mono text-[11px] text-[#806A56]">{editingGenderUser.email}</div>
            </div>

            <div className="space-y-1.5">
              <label htmlFor="admin-edit-gender" className="text-xs font-bold text-[#38271C] block">
                Student Gender
              </label>
              <select
                id="admin-edit-gender"
                value={pendingGenderValue}
                onChange={(e) => setPendingGenderValue(e.target.value as StudentGender)}
                disabled={isUpdatingGender}
                className="w-full px-3 py-2.5 bg-white border border-[#D8C7B4] rounded-xl text-xs font-semibold text-[#38271C] focus:outline-none focus:ring-2 focus:ring-[#493222]"
              >
                <option value="male">Male</option>
                <option value="female">Female</option>
              </select>
              <p className="text-[11px] text-[#806A56]">
                If this student is currently an active CR or GR, revoke their representative role first before changing gender.
              </p>
            </div>

            {genderUpdateError && (
              <div className="p-3 bg-[#FDE8E4] border border-[#C84B31]/40 rounded-xl text-xs font-semibold text-[#A73B24]">
                {genderUpdateError}
              </div>
            )}

            <div className="flex items-center gap-2 pt-2">
              <button
                type="button"
                disabled={isUpdatingGender}
                onClick={() => setEditingGenderUser(null)}
                className="flex-1 py-2.5 bg-white border border-[#E6D8C7] text-xs font-semibold text-[#806A56] rounded-xl hover:bg-[#F8F0E5] cursor-pointer disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={isUpdatingGender}
                onClick={handleConfirmGenderUpdate}
                className="flex-1 py-2.5 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] text-xs font-bold rounded-xl cursor-pointer disabled:opacity-50"
              >
                {isUpdatingGender ? 'Saving...' : 'Save Gender'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
