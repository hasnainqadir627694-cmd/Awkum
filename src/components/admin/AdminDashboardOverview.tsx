import { AdminTableScroll } from './AdminTableScroll';
import React, { useState, useEffect } from 'react';
import {
  Users,
  GraduationCap,
  Briefcase,
  UserCheck,
  Clock,
  BookOpen,
  Image as ImageIcon,
  Shield,
  CheckCircle2,
  AlertCircle,
  Layers,
  Search,
  LogIn,
  Eye,
  Mail,
  Phone,
  Calendar,
  Activity,
} from 'lucide-react';
import {
  AdminUser,
  AuditLogItem,
  SubjectConfig,
  ClassSection,
  StudentEnrollment,
  UserAggregateStats,
  isUserCR,
  isUserGR,
} from '../../data/adminData';
import { subscribeToCurriculumSubjects } from '../../lib/subjectService';
import { subscribeToClasses } from '../../lib/classService';
import { subscribeToStudentEnrollments } from '../../lib/academicStructureService';
import { filterStudentsStrictlyForSection } from '../../lib/academicStructurePolicy';
import { subscribeToUserAggregateStats, reconcileAllAccountsWithAuth, MASTER_ADMIN_EMAIL } from '../../lib/authService';
import { executeUserMigration, MigrationAuditResult } from '../../lib/userMigrationService';
import { UserAvatar } from '../common/UserAvatar';
import { formatTeacherClassSectionBadge } from '../../lib/multiSubjectTeachingPolicy';
import { ShieldCheck, RefreshCw, Archive, Check, X } from 'lucide-react';

interface AdminDashboardOverviewProps {
  users: AdminUser[];
  auditLogs: AuditLogItem[];
  isLoadingAuditLogs?: boolean;
  auditLogsUpdatedAt?: number | null;
  onRefreshAuditLogs?: () => void;
  viewer?: AdminUser;
  onNavigate: (viewId: string) => void;
}

export const AdminDashboardOverview: React.FC<AdminDashboardOverviewProps> = ({
  users,
  auditLogs,
  isLoadingAuditLogs = false,
  auditLogsUpdatedAt = null,
  onRefreshAuditLogs,
  viewer,
  onNavigate,
}) => {
  const [subjects, setSubjects] = useState<SubjectConfig[]>([]);
  const [classes, setClasses] = useState<ClassSection[]>([]);
  const [enrollments, setEnrollments] = useState<StudentEnrollment[]>([]);
  const [aggregateStats, setAggregateStats] = useState<UserAggregateStats | null>(null);
  const [isAuditing, setIsAuditing] = useState(false);
  const [auditResult, setAuditResult] = useState<MigrationAuditResult | null>(null);
  const [showAuditModal, setShowAuditModal] = useState(false);
  const [reconcileSuccess, setReconcileSuccess] = useState<string | null>(null);

  // Live Registered Users & Login Telemetry UI State
  const [userActivityTab, setUserActivityTab] = useState<
    'all' | 'recent_logins' | 'pending_verification' | 'students' | 'teachers'
  >('all');
  const [userDirectorySearch, setUserDirectorySearch] = useState('');
  const [inspectedUser, setInspectedUser] = useState<AdminUser | null>(null);

  useEffect(() => {
    // 1. Shared real-time Firestore subscriptions (no redundant initial getDocs double-scan)
    const unsubSubj = subscribeToCurriculumSubjects((liveList) => {
      setSubjects(liveList);
    });
    const unsubCls = subscribeToClasses((liveClasses) => {
      setClasses(liveClasses);
    });
    const unsubAgg = subscribeToUserAggregateStats((stats) => {
      setAggregateStats(stats);
    });
    const unsubEnrollments = subscribeToStudentEnrollments((liveEnrollments) => {
      setEnrollments(liveEnrollments);
    });

    // 3. Intra-session custom event synchronization
    const handleSubjectsChanged = (e: any) => {
      if (Array.isArray(e.detail)) {
        setSubjects(e.detail);
      }
    };
    window.addEventListener('classhub_subjects_changed', handleSubjectsChanged);

    return () => {
      unsubSubj();
      unsubCls();
      unsubAgg();
      unsubEnrollments();
      window.removeEventListener('classhub_subjects_changed', handleSubjectsChanged);
    };
  }, []);

  // Ensure safe, validated user records excluding deleted accounts
  const safeUsers = Array.isArray(users)
    ? users.filter((u): u is AdminUser => Boolean(u && typeof u === 'object' && u.id && u.role && (u.status as string) !== 'deleted'))
    : [];

  // 100% REAL dynamic metrics - zero fake offsets
  const totalUsers = safeUsers.length;

  // Active Assigned Teachers (Strict 6-condition governance verification):
  // 1. Valid Firestore user record
  // 2. Verified email / non-pending status
  // 3. Active teacher role (role === 'teacher' || 'teacher' in roles || teacherStatus === 'active')
  // 4. Must NOT be revoked, pending verification, suspended, or unassigned
  // 5. Must have at least one valid active subject assignment in live subjects collection
  // 6. Strictly distinct count (each unique faculty member counted once)
  const activeAssignedTeachers = safeUsers.filter((u) => {
    const isTeacherRole =
      u.role === 'teacher' ||
      (Array.isArray(u.roles) && u.roles.includes('teacher')) ||
      u.teacherStatus === 'active';
    if (!isTeacherRole) return false;

    if (
      u.teacherStatus === 'revoked' ||
      u.teacherStatus === 'registration_pending_verification' ||
      u.status === 'pending' ||
      u.status === 'suspended'
    ) {
      return false;
    }

    const uEmail = (u.email || '').toLowerCase().trim();
    const uUid = (u.uid || u.id || '').trim();
    const uName = (u.name || '').toLowerCase().trim();

    // Check if faculty has at least one valid assigned subject in live subjects
    const hasAssignedSubject = subjects.some((s) => {
      if (s.status !== 'Assigned') return false;
      const sTeacherId = (s.assignedTeacherId || '').trim();
      const sTeacherEmail = (s.assignedTeacherEmail || '').toLowerCase().trim();
      const sTeacherName = (s.assignedTeacher || '').toLowerCase().trim();

      if (uUid && sTeacherId && sTeacherId === uUid) return true;
      if (uEmail && sTeacherEmail && sTeacherEmail === uEmail) return true;
      if (uName && sTeacherName && sTeacherName === uName && sTeacherName !== 'unassigned') return true;
      return false;
    });

    return hasAssignedSubject;
  });
  const activeAssignedTeacherCount = activeAssignedTeachers.length;
  const crCount = safeUsers.filter(
    (u) =>
      u.role !== 'teacher' &&
      !u.roles?.includes('teacher') &&
      u.teacherStatus !== 'active' &&
      u.teacherStatus !== 'registration_pending_verification' &&
      isUserCR(u) &&
      u.status !== 'suspended'
  ).length;
  const grCount = safeUsers.filter(
    (u) =>
      u.role !== 'teacher' &&
      !u.roles?.includes('teacher') &&
      u.teacherStatus !== 'active' &&
      u.teacherStatus !== 'registration_pending_verification' &&
      isUserGR(u) &&
      u.status !== 'suspended'
  ).length;
  const repCount = crCount + grCount;
  const studentCount = safeUsers.filter(
    (u) =>
      u.role !== 'teacher' &&
      !u.roles?.includes('teacher') &&
      u.teacherStatus !== 'active' &&
      u.teacherStatus !== 'registration_pending_verification' &&
      (u.role === 'student' ||
        u.role === 'cr' ||
        u.role === 'gr' ||
        (Array.isArray(u.roles) && u.roles.includes('student'))) &&
      u.status !== 'suspended'
  ).length;
  const pendingCount = safeUsers.filter(
    (u) =>
      u.role !== 'master_admin' &&
      u.email?.toLowerCase() !== MASTER_ADMIN_EMAIL.toLowerCase() &&
      (u.status === 'pending' ||
        u.teacherStatus === 'registration_pending_verification' ||
        !u.emailVerified)
  ).length;
  const verifiedStudentCount = safeUsers.filter(
    (u) =>
      u.role !== 'master_admin' &&
      u.role !== 'teacher' &&
      !u.roles?.includes('teacher') &&
      u.emailVerified === true &&
      u.status !== 'suspended'
  ).length;

  // Dynamic verification & aggregate counts computed directly from live Firestore registry
  const verifiedCount = safeUsers.filter(
    (u) =>
      u.emailVerified === true ||
      u.role === 'master_admin' ||
      u.email?.toLowerCase() === MASTER_ADMIN_EMAIL.toLowerCase()
  ).length;
  const unverifiedCount = Math.max(0, totalUsers - verifiedCount);

  // Live non-admin users for Registration & Login Detection panel
  const nonAdminUsers = safeUsers.filter(
    (u) => u.role !== 'master_admin' && u.email?.toLowerCase() !== MASTER_ADMIN_EMAIL.toLowerCase()
  );
  const loggedInUsersList = nonAdminUsers.filter((u) =>
    Boolean(u.lastLoginAt || u.lastLogin || (u.loginCount && u.loginCount > 0))
  );
  const totalLoginsDetected = nonAdminUsers.reduce((sum, u) => sum + (u.loginCount || 0), 0);
  const verifiedNonAdminCount = nonAdminUsers.filter((u) => u.emailVerified === true).length;
  const pendingVerificationUsersCount = nonAdminUsers.filter(
    (u) => !u.emailVerified || u.status === 'pending' || u.teacherStatus === 'registration_pending_verification'
  ).length;
  const registeredTeachersCount = nonAdminUsers.filter(
    (u) => (u.role === 'teacher' || u.roles?.includes('teacher')) && u.teacherStatus !== 'revoked'
  ).length;
  const registeredStudentsCount = nonAdminUsers.filter(
    (u) =>
      u.role !== 'teacher' &&
      !u.roles?.includes('teacher') &&
      (u.role === 'student' || u.role === 'cr' || u.role === 'gr' || u.roles?.includes('student'))
  ).length;

  const filteredDashboardUsers = nonAdminUsers
    .filter((u) => {
      if (userActivityTab === 'recent_logins') {
        if (!u.lastLoginAt && !u.lastLogin && !(u.loginCount && u.loginCount > 0)) return false;
      } else if (userActivityTab === 'pending_verification') {
        if (u.emailVerified && u.status !== 'pending' && u.teacherStatus !== 'registration_pending_verification') {
          return false;
        }
      } else if (userActivityTab === 'students') {
        if (u.role === 'teacher' || u.roles?.includes('teacher')) return false;
      } else if (userActivityTab === 'teachers') {
        if ((u.role !== 'teacher' && !u.roles?.includes('teacher')) || u.teacherStatus === 'revoked') return false;
      }

      const q = userDirectorySearch.trim().toLowerCase();
      if (q) {
        return (
          (u.name || '').toLowerCase().includes(q) ||
          (u.email || '').toLowerCase().includes(q) ||
          (u.studentId || '').toLowerCase().includes(q) ||
          (u.fatherName || '').toLowerCase().includes(q) ||
          (u.department || '').toLowerCase().includes(q) ||
          (u.assignedClass || '').toLowerCase().includes(q) ||
          (u.uid || '').toLowerCase().includes(q)
        );
      }
      return true;
    })
    .slice()
    .sort((a, b) => {
      if (userActivityTab === 'recent_logins') {
        const aTime = a.lastLoginAt ? Date.parse(a.lastLoginAt) : 0;
        const bTime = b.lastLoginAt ? Date.parse(b.lastLoginAt) : 0;
        if (bTime !== aTime) return bTime - aTime;
      }
      const aReg = a.registeredAt ? Date.parse(a.registeredAt) : 0;
      const bReg = b.registeredAt ? Date.parse(b.registeredAt) : 0;
      return bReg - aReg;
    });

  const effectiveViewer: AdminUser = viewer || {
    id: 'u-admin-master',
    uid: 'master_admin',
    name: 'Master Admin',
    email: MASTER_ADMIN_EMAIL,
    role: 'master_admin',
    roles: ['master_admin'],
    status: 'active',
    registeredDate: '',
  };

  const handleRunAudit = async (dryRun: boolean) => {
    setIsAuditing(true);
    setReconcileSuccess(null);
    try {
      const res = await executeUserMigration(dryRun);
      if (!dryRun) {
        const sync = await reconcileAllAccountsWithAuth(MASTER_ADMIN_EMAIL);
        if (!sync.success) throw new Error(sync.message);
      }
      setAuditResult(res);
      setShowAuditModal(true);
      if (!dryRun) {
        setReconcileSuccess(`Successfully reconciled user registry! Safely archived ${res.backedUpCount} orphaned documents into users_backup_archive and synchronized active assignments.`);
      }
    } catch (err: any) {
      setReconcileSuccess(err?.message || 'Registry audit failed. Please retry.');
    } finally {
      setIsAuditing(false);
    }
  };

  // Real-time percentages
  const studentPct = totalUsers > 0 ? (studentCount / totalUsers) * 100 : 0;
  const teacherPct = totalUsers > 0 ? (activeAssignedTeacherCount / totalUsers) * 100 : 0;
  const crPct = totalUsers > 0 ? (repCount / totalUsers) * 100 : 0;
  const pendingPct = totalUsers > 0 ? (pendingCount / totalUsers) * 100 : 0;

  // Subject enrollment counts dynamically based on REAL configured subjects in Firestore
  const subjectColors = ['#493222', '#668064', '#806A56', '#C84B31', '#38271C', '#4A5B49', '#3A7BD5', '#7B68EE'];
  const subjectBarData = subjects.map((subj, idx) => {
    // Count enrolled students strictly within the offering's section (never leak campus-wide counts)
    const hasSectionScope = Boolean(
      subj.sectionId ||
        (subj.className && subj.sectionName) ||
        (subj.assignedClass && subj.assignedClass.trim().toLowerCase() !== 'all')
    );
    const count = hasSectionScope
      ? filterStudentsStrictlyForSection({
          users: safeUsers,
          enrollments,
          targetSection: {
            sectionId: subj.sectionId,
            classId: subj.classId,
            className: subj.className,
            sectionName: subj.sectionName,
            sectionLabel: subj.assignedClass,
          },
          includeSuspended: false,
        }).length
      : 0;

    const sectionLabel =
      subj.className || subj.sectionName || subj.assignedClass
        ? formatTeacherClassSectionBadge(subj)
        : '';

    return {
      id: subj.id || `subj_${idx}_${subj.code || subj.name}`,
      name: subj.name,
      code: subj.code,
      sectionLabel,
      count,
      teacher: subj.assignedTeacher || 'Unassigned',
      color: subjectColors[idx % subjectColors.length],
    };
  });

  const maxSubjectCount = Math.max(...subjectBarData.map((b) => b.count), 1);

  return (
    <div className="space-y-6">
      <div>
        <p className="text-xs font-semibold text-[#806A56]">AWKUM ClassHub · {totalUsers} registered accounts</p>
        <h1 className="text-2xl font-bold text-[#38271C] mt-1">Admin dashboard</h1>
        <div className="grid grid-cols-2 xl:grid-cols-4 gap-2.5 mt-4">
          {[
            { id: 'users', label: 'Manage users', icon: Users },
            { id: 'classes', label: 'Classes & sections', icon: Layers },
            { id: 'teachers', label: 'Assign teachers', icon: Briefcase },
            { id: 'crs', label: 'Manage CR & GR', icon: UserCheck },
          ].map(({ id, label, icon: Icon }) => (
            <button key={id} onClick={() => onNavigate(id)}
              className="flex items-center gap-2.5 text-left text-[13px] font-bold rounded-2xl p-3 border border-[#E6D8C7] bg-[#FFF9F1] hover:bg-[#F3E9DD] cursor-pointer">
              <span className="p-2 rounded-xl bg-[#493222] text-white"><Icon size={17}/></span>{label}
            </button>
          ))}
        </div>
      </div>

      {/* 1b. Registry Integrity & Email Verification Health Banner */}
      <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl p-4 shadow-2xs flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div className="flex items-start sm:items-center gap-3">
          <div className="p-2.5 bg-[#EAF2E9] rounded-xl text-[#668064] shrink-0">
            <ShieldCheck className="w-5 h-5" />
          </div>
          <div>
            <div className="flex items-center gap-2 flex-wrap">
              <h2 className="text-xs sm:text-sm font-bold text-[#38271C]">
                Account verification
              </h2>
              <span className="px-2 py-0.5 bg-[#EAF2E9] text-[#668064] text-[10px] font-bold rounded-full">
                Overview
              </span>
            </div>
            <div className="flex items-center gap-3 text-xs text-[#806A56] mt-1 flex-wrap">
              <span className="flex items-center gap-1">
                <CheckCircle2 className="w-3.5 h-3.5 text-[#668064]" />
                <strong className="text-[#38271C] font-bold">{verifiedCount}</strong> Email Verified
              </span>
              <span>•</span>
              <span className="flex items-center gap-1">
                <AlertCircle className="w-3.5 h-3.5 text-amber-600" />
                <strong className="text-[#38271C] font-bold">{unverifiedCount}</strong> Pending Verification
              </span>
              <span>•</span>
              <span className="flex items-center gap-1">
                <Users className="w-3.5 h-3.5 text-[#493222]" />
                <strong className="text-[#38271C] font-bold">{totalUsers}</strong> Active in Registry
              </span>
            </div>
          </div>
        </div>

        <div className="flex items-center gap-2 self-start md:self-auto shrink-0 flex-wrap">
          <button
            type="button"
            onClick={() => handleRunAudit(true)}
            disabled={isAuditing}
            className="px-3 py-1.5 bg-[#EFE3D3] hover:bg-[#E6D8C7] text-[#493222] text-xs font-bold rounded-xl border border-[#D8C7B4] flex items-center gap-1.5 transition-all cursor-pointer disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isAuditing ? 'animate-spin' : ''}`} />
            <span>Audit Registry</span>
          </button>
          <button
            type="button"
            onClick={() => handleRunAudit(false)}
            disabled={isAuditing}
            className="px-3 py-1.5 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] text-xs font-bold rounded-xl shadow-xs flex items-center gap-1.5 transition-all cursor-pointer disabled:opacity-50"
          >
            <Archive className="w-3.5 h-3.5" />
            <span>Reconcile & Archive</span>
          </button>
        </div>
      </div>

      {reconcileSuccess && (
        <div className="p-3 bg-[#EAF2E9] border border-[#668064]/30 rounded-xl text-xs text-[#4A5B49] flex items-center justify-between">
          <span>{reconcileSuccess}</span>
          <button onClick={() => setReconcileSuccess(null)} className="text-[#668064] font-bold cursor-pointer">
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* 1c. User Distribution Graph (Placed below Registry Integrity & above KPI grid/info tabs) */}
      <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl p-5 shadow-2xs">
        <div className="flex items-center justify-between gap-2 mb-4">
          <div>
            <h2 className="text-sm font-bold text-[#38271C]">User Distribution</h2>
            <p className="text-[11px] text-[#806A56]">Live account breakdown by role</p>
          </div>
          <span className="text-[10px] font-bold text-[#668064] bg-[#EAF2E9] px-2.5 py-1 rounded-full shrink-0">
            By role
          </span>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-12 gap-5 items-center">
          {/* Donut Visualization */}
          <div className="md:col-span-4 lg:col-span-3 flex items-center justify-center">
            <div className="relative h-36 w-36 flex items-center justify-center">
              <svg className="w-36 h-36 transform -rotate-90" viewBox="0 0 36 36" aria-label="User distribution by role">
                <circle
                  cx="18"
                  cy="18"
                  r="14"
                  pathLength="100"
                  fill="none"
                  stroke="#E6D8C7"
                  strokeWidth="3.5"
                  opacity="0.3"
                />
                {totalUsers > 0 && (
                  <>
                    {studentPct > 0 && (
                      <circle
                        cx="18"
                        cy="18"
                        r="14"
                        pathLength="100"
                        fill="none"
                        stroke="#493222"
                        strokeWidth="3.5"
                        strokeDasharray={`${studentPct} 100`}
                        strokeDashoffset="0"
                        strokeLinecap="round"
                      />
                    )}
                    {teacherPct > 0 && (
                      <circle
                        cx="18"
                        cy="18"
                        r="14"
                        pathLength="100"
                        fill="none"
                        stroke="#668064"
                        strokeWidth="3.5"
                        strokeDasharray={`${teacherPct} 100`}
                        strokeDashoffset={`${-studentPct}`}
                        strokeLinecap="round"
                      />
                    )}
                    {crPct > 0 && (
                      <circle
                        cx="18"
                        cy="18"
                        r="14"
                        pathLength="100"
                        fill="none"
                        stroke="#3A7BD5"
                        strokeWidth="3.5"
                        strokeDasharray={`${crPct} 100`}
                        strokeDashoffset={`${-(studentPct + teacherPct)}`}
                        strokeLinecap="round"
                      />
                    )}
                    {pendingPct > 0 && (
                      <circle
                        cx="18"
                        cy="18"
                        r="14"
                        pathLength="100"
                        fill="none"
                        stroke="#E2A03F"
                        strokeWidth="3.5"
                        strokeDasharray={`${pendingPct} 100`}
                        strokeDashoffset={`${-(studentPct + teacherPct + crPct)}`}
                        strokeLinecap="round"
                      />
                    )}
                  </>
                )}
              </svg>
              <div className="absolute flex flex-col items-center">
                <span className="text-xl font-bold text-[#38271C] tabular-nums">{totalUsers}</span>
                <span className="text-[10px] text-[#806A56]">Total Users</span>
              </div>
            </div>
          </div>

          {/* Dynamic Role Breakdown Grid */}
          <div className="md:col-span-8 lg:col-span-9 grid grid-cols-1 sm:grid-cols-2 gap-3.5 text-xs">
            {[
              {
                label: 'Students',
                count: studentCount,
                pct: studentPct,
                color: '#493222',
              },
              {
                label: 'Faculty (Assigned)',
                count: activeAssignedTeacherCount,
                pct: teacherPct,
                color: '#668064',
              },
              {
                label: `CRs & GRs (${crCount} CR · ${grCount} GR)`,
                count: repCount,
                pct: crPct,
                color: '#3A7BD5',
              },
              {
                label: 'Pending',
                count: pendingCount,
                pct: pendingPct,
                color: '#E2A03F',
              },
            ].map((item) => (
              <div
                key={item.label}
                className="p-3 rounded-2xl bg-[#F8F0E5]/70 border border-[#E6D8C7]/80 space-y-2"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <span
                      className="w-2.5 h-2.5 rounded-full shrink-0"
                      style={{ backgroundColor: item.color }}
                    />
                    <span className="text-[#38271C] font-semibold truncate">{item.label}</span>
                  </div>
                  <span className="font-bold text-[#38271C] tabular-nums shrink-0">
                    {item.count}{' '}
                    <span className="text-[10px] font-semibold text-[#806A56]">
                      ({item.pct.toFixed(1)}%)
                    </span>
                  </span>
                </div>
                <div className="h-1.5 w-full rounded-full bg-[#EFE3D3] overflow-hidden">
                  <div
                    className="h-full rounded-full transition-all duration-300"
                    style={{
                      width: `${Math.min(100, Math.max(0, item.pct))}%`,
                      backgroundColor: item.color,
                    }}
                  />
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>

      {/* 2. Top Metric Cards (Real Database Counts) */}
      <div className="grid grid-cols-2 sm:grid-cols-3 2xl:grid-cols-6 gap-3.5">
        {/* Total Users */}
        <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl p-4 shadow-2xs hover:shadow-xs transition-shadow">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-[#806A56]">Total Users</span>
            <div className="p-2 bg-[#F8F0E5] rounded-xl text-[#493222]">
              <Users className="w-4 h-4" />
            </div>
          </div>
          <div className="mt-2 flex items-baseline justify-between">
            <span className="text-2xl font-bold text-[#38271C]">{totalUsers}</span>
            <span className="text-[10px] font-bold text-[#668064] flex items-center gap-1 bg-[#EAF2E9] px-1.5 py-0.5 rounded">
              <CheckCircle2 className="w-3 h-3" />
              Live
            </span>
          </div>
        </div>

        {/* Students */}
        <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl p-4 shadow-2xs hover:shadow-xs transition-shadow">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-[#806A56]">Students</span>
            <div className="p-2 bg-[#EAF2E9] rounded-xl text-[#668064]">
              <GraduationCap className="w-4 h-4" />
            </div>
          </div>
          <div className="mt-2 flex items-baseline justify-between">
            <span className="text-2xl font-bold text-[#38271C]">{studentCount}</span>
            <span className="text-[10px] font-semibold text-[#806A56]">
              {verifiedStudentCount} Verified
            </span>
          </div>
        </div>

        {/* Active Assigned Faculty */}
        <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl p-4 shadow-2xs hover:shadow-xs transition-shadow">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-[#806A56]">Active Faculty</span>
            <div className="p-2 bg-[#F3E9DD] rounded-xl text-[#806A56]">
              <Briefcase className="w-4 h-4" />
            </div>
          </div>
          <div className="mt-2 flex items-baseline justify-between">
            <span className="text-2xl font-bold text-[#38271C]">{activeAssignedTeacherCount}</span>
            <span className="text-[10px] font-semibold text-[#668064]">
              {activeAssignedTeacherCount > 0 ? `${activeAssignedTeacherCount} Assigned` : '0 Assigned'}
            </span>
          </div>
        </div>

        {/* Class CRs & GRs */}
        <div
          onClick={() => onNavigate('crs')}
          className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl p-4 shadow-2xs hover:shadow-xs transition-shadow cursor-pointer"
        >
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-[#806A56]">CRs &amp; GRs</span>
            <div className="p-2 bg-[#F0F5FA] rounded-xl text-[#3A7BD5]">
              <UserCheck className="w-4 h-4" />
            </div>
          </div>
          <div className="mt-2 flex items-baseline justify-between">
            <span className="text-2xl font-bold text-[#38271C] tabular-nums">{repCount}</span>
            <span className="text-[10px] font-semibold text-[#3A7BD5] tabular-nums">
              {crCount} CR · {grCount} GR
            </span>
          </div>
        </div>

        {/* Configured Subjects */}
        <div
          onClick={() => onNavigate('subjects')}
          className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl p-4 shadow-2xs hover:shadow-xs transition-shadow cursor-pointer group"
        >
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-[#806A56] group-hover:text-[#493222]">Subjects</span>
            <div className="p-2 bg-[#F8F0E5] rounded-xl text-[#493222] group-hover:scale-105 transition-transform">
              <BookOpen className="w-4 h-4" />
            </div>
          </div>
          <div className="mt-2 flex items-baseline justify-between">
            <span className="text-2xl font-bold text-[#38271C]">{subjects.length}</span>
            <span className="text-[10px] font-bold text-[#493222] underline">
              Manage
            </span>
          </div>
        </div>

        {/* Active Classes */}
        <div
          onClick={() => onNavigate('classes')}
          className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl p-4 shadow-2xs hover:shadow-xs transition-shadow cursor-pointer group"
        >
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-[#806A56] group-hover:text-[#493222]">Classes</span>
            <div className="p-2 bg-[#F8F0E5] rounded-xl text-[#493222] group-hover:scale-105 transition-transform">
              <Layers className="w-4 h-4" />
            </div>
          </div>
          <div className="mt-2 flex items-baseline justify-between">
            <span className="text-2xl font-bold text-[#38271C]">{classes.length}</span>
            <span className="text-[10px] font-bold text-[#493222] underline">
              Manage
            </span>
          </div>
        </div>
      </div>

      {/* 2b. Live User Registrations, Logins & Directory Info */}
      <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl p-5 shadow-2xs space-y-4">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-2 flex-wrap">
              <h2 className="text-sm sm:text-base font-bold text-[#38271C] flex items-center gap-2">
                <Activity className="w-4 h-4 text-[#668064]" />
                <span>Users & login activity</span>
              </h2>
              <span className="px-2.5 py-0.5 bg-[#EAF2E9] text-[#668064] text-[10px] font-bold rounded-full">
                {nonAdminUsers.length} Registered
              </span>
              <span className="px-2.5 py-0.5 bg-[#F8F0E5] text-[#493222] text-[10px] font-bold rounded-full border border-[#E6D8C7]">
                {loggedInUsersList.length} Logged In ({totalLoginsDetected} sessions)
              </span>
              {pendingVerificationUsersCount > 0 && (
                <span className="px-2.5 py-0.5 bg-amber-100 text-amber-800 text-[10px] font-bold rounded-full">
                  {pendingVerificationUsersCount} Pending Verification
                </span>
              )}
            </div>
            <p className="text-[11px] text-[#806A56] mt-0.5">
              Real-time detection of every account registration, email verification, and portal sign-in with complete user profile details
            </p>
          </div>

          <div className="flex items-center gap-2 flex-wrap">
            <div className="relative w-full sm:w-64">
              <Search className="w-3.5 h-3.5 text-[#806A56] absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={userDirectorySearch}
                onChange={(e) => setUserDirectorySearch(e.target.value)}
                placeholder="Search name, email, roll no, class..."
                className="w-full pl-8 pr-3 py-1.5 bg-white border border-[#D8C7B4] rounded-xl text-xs text-[#38271C] placeholder-[#806A56]/60 focus:outline-none focus:ring-2 focus:ring-[#493222]"
              />
            </div>
            <button
              type="button"
              onClick={() => onNavigate('users')}
              className="px-3 py-1.5 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] text-xs font-bold rounded-xl transition-colors cursor-pointer shrink-0"
            >
              Manage Directory
            </button>
          </div>
        </div>

        {/* Filter Tabs */}
        <div className="flex items-center gap-2 overflow-x-auto pb-1 text-xs font-semibold">
          {[
            { id: 'all', label: `All Users (${nonAdminUsers.length})` },
            { id: 'recent_logins', label: `Recent Logins (${loggedInUsersList.length})` },
            { id: 'pending_verification', label: `Pending Verification (${pendingVerificationUsersCount})` },
            { id: 'students', label: `Students & CRs (${registeredStudentsCount})` },
            { id: 'teachers', label: `Faculty (${registeredTeachersCount})` },
          ].map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setUserActivityTab(tab.id as typeof userActivityTab)}
              className={`px-3 py-1.5 rounded-xl transition-colors shrink-0 cursor-pointer ${
                userActivityTab === tab.id
                  ? 'bg-[#493222] text-[#FFF9F1]'
                  : 'bg-[#F8F0E5] text-[#806A56] hover:text-[#38271C] border border-[#E6D8C7]'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        {/* Users & Login Telemetry Table */}
        {nonAdminUsers.length === 0 ? (
          <div className="py-10 px-4 text-center bg-white/70 border border-dashed border-[#D8C7B4] rounded-2xl space-y-2">
            <Users className="w-8 h-8 text-[#806A56] mx-auto opacity-60" />
            <p className="text-xs font-bold text-[#38271C]">
              No student or faculty registrations detected yet (Clean 0 State)
            </p>
            <p className="text-[11px] text-[#806A56] max-w-md mx-auto">
              Every new student registration, teacher invitation claim, email verification, and user login will appear here automatically in real time.
            </p>
          </div>
        ) : filteredDashboardUsers.length === 0 ? (
          <div className="py-8 px-4 text-center bg-white/70 border border-[#E6D8C7] rounded-2xl text-xs text-[#806A56]">
            No registered users match the active filter or search query.
          </div>
        ) : (
          <AdminTableScroll label="Login activity" className="border border-[#E6D8C7] rounded-2xl bg-white">
            <table className="w-full text-left text-xs">
              <thead className="bg-[#F8F0E5]/80 text-[#806A56] uppercase text-[10px] tracking-wider font-bold border-b border-[#E6D8C7]">
                <tr>
                  <th className="py-2.5 px-3.5">User & Identity</th>
                  <th className="py-2.5 px-3.5">Email & Verification</th>
                  <th className="py-2.5 px-3.5">Role & Academic</th>
                  <th className="py-2.5 px-3.5">Registered</th>
                  <th className="py-2.5 px-3.5">Last Login & Sessions</th>
                  <th className="py-2.5 px-3.5 text-right">Info</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E6D8C7]/50 text-[#38271C]">
                {filteredDashboardUsers.map((u) => {
                  const isVerified = Boolean(u.emailVerified);
                  const roleLabel =
                    u.role === 'teacher'
                      ? 'Teacher'
                      : isUserGR(u)
                      ? 'GR'
                      : isUserCR(u)
                      ? 'CR'
                      : 'Student';

                  return (
                    <tr key={u.id} className="hover:bg-[#F8F0E5]/40 transition-colors">
                      <td className="py-3 px-3.5">
                        <div className="flex items-center gap-2.5">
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
                            size="xs"
                            shape="circle"
                            tone="warm"
                          />
                          <div className="min-w-0">
                            <div className="font-bold text-[#38271C] truncate">
                              {u.name}
                              {u.fatherName && (
                                <span className="font-normal text-[10px] text-[#806A56] ml-1">
                                  (S/D of {u.fatherName})
                                </span>
                              )}
                            </div>
                            <div className="flex items-center gap-1.5 mt-0.5 flex-wrap">
                              {u.studentId && (
                                <span className="text-[10px] font-mono bg-[#EFE3D3] text-[#493222] px-1.5 py-0.2 rounded">
                                  {u.studentId}
                                </span>
                              )}
                              {u.uid && (
                                <span className="text-[10px] font-mono text-[#806A56]">
                                  UID: {u.uid.slice(0, 8)}...
                                </span>
                              )}
                            </div>
                          </div>
                        </div>
                      </td>

                      <td className="py-3 px-3.5">
                        <div className="font-mono text-[11px] text-[#493222] truncate max-w-[210px]">
                          {u.email}
                        </div>
                        <div className="mt-1 flex items-center gap-1.5 flex-wrap">
                          {isVerified ? (
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-[#EAF2E9] text-[#668064] text-[10px] font-bold">
                              <CheckCircle2 className="w-2.5 h-2.5" />
                              Verified
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-amber-100 text-amber-800 text-[10px] font-bold">
                              <Clock className="w-2.5 h-2.5" />
                              Pending Verification
                            </span>
                          )}
                          {u.phone && (
                            <span className="text-[10px] text-[#806A56]">{u.phone}</span>
                          )}
                        </div>
                      </td>

                      <td className="py-3 px-3.5">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span
                            className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                              roleLabel === 'Teacher'
                                ? 'bg-[#EAF2E9] text-[#668064]'
                                : roleLabel === 'CR'
                                ? 'bg-[#F0F5FA] text-[#3A7BD5]'
                                : roleLabel === 'GR'
                                ? 'bg-[#EAF2E9] text-[#2F4F2E]'
                                : 'bg-[#F8F0E5] text-[#493222]'
                            }`}
                          >
                            {roleLabel}
                          </span>
                          <span
                            className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                              u.status === 'active'
                                ? 'bg-[#EAF2E9] text-[#668064]'
                                : u.status === 'suspended'
                                ? 'bg-[#FDE8E4] text-[#C84B31]'
                                : 'bg-amber-100 text-amber-800'
                            }`}
                          >
                            {u.status}
                          </span>
                        </div>
                        <div className="text-[10px] text-[#806A56] mt-1">
                          {u.assignedClass || u.department || 'Unassigned'}
                          {u.assignedSubjects && u.assignedSubjects.length > 0
                            ? ` · ${u.assignedSubjects.join(', ')}`
                            : ''}
                        </div>
                      </td>

                      <td className="py-3 px-3.5 text-[#806A56] whitespace-nowrap">
                        <div className="font-medium text-[#38271C]">{u.registeredDate || 'N/A'}</div>
                        {u.registeredAt && (
                          <div className="text-[10px] text-[#806A56]">
                            {new Date(u.registeredAt).toLocaleTimeString([], {
                              hour: '2-digit',
                              minute: '2-digit',
                            })}
                          </div>
                        )}
                      </td>

                      <td className="py-3 px-3.5 whitespace-nowrap">
                        {u.lastLogin || u.lastLoginAt ? (
                          <div>
                            <div className="font-semibold text-[#38271C] flex items-center gap-1">
                              <LogIn className="w-3 h-3 text-[#668064]" />
                              <span>{u.lastLogin || new Date(u.lastLoginAt!).toLocaleString()}</span>
                            </div>
                            <div className="text-[10px] text-[#806A56] mt-0.5">
                              {u.loginCount || 1} {(u.loginCount || 1) === 1 ? 'login' : 'logins'}
                              {u.lastLoginMethod ? ` · ${u.lastLoginMethod.replace('_', ' ')}` : ''}
                            </div>
                          </div>
                        ) : (
                          <span className="text-[11px] text-[#806A56] italic">Not logged in yet</span>
                        )}
                      </td>

                      <td className="py-3 px-3.5 text-right">
                        <button
                          type="button"
                          onClick={() => setInspectedUser(u)}
                          className="inline-flex items-center gap-1 px-2.5 py-1 bg-[#F8F0E5] hover:bg-[#EFE3D3] border border-[#E6D8C7] text-[#493222] text-[11px] font-bold rounded-lg transition-colors cursor-pointer"
                        >
                          <Eye className="w-3 h-3" />
                          <span>Details</span>
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </AdminTableScroll>
        )}
      </div>

      {/* 3. Middle Section: Charts & Operational Activity */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
        {/* Subjects Overview (Bar Chart from Real Configured Subjects) */}
        <div className="lg:col-span-7 bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl p-5 shadow-2xs flex flex-col justify-between">
          <div>
            <div className="flex items-center justify-between mb-4">
              <div>
                <h2 className="text-sm font-bold text-[#38271C]">Subjects by class</h2>
                <p className="text-[10px] text-[#806A56]">Configured Academic Courses</p>
              </div>
              <button
                onClick={() => onNavigate('subjects')}
                className="text-[11px] font-semibold text-[#493222] bg-[#F8F0E5] px-2.5 py-1 rounded-lg border border-[#E6D8C7] hover:bg-[#EFE3D3] cursor-pointer"
              >
                + Add Subject
              </button>
            </div>

            {subjects.length === 0 ? (
              <div className="py-12 text-center space-y-2">
                <BookOpen className="w-8 h-8 text-[#806A56] mx-auto opacity-60" />
                <p className="text-xs font-bold text-[#38271C]">No subjects configured yet</p>
                <p className="text-[11px] text-[#806A56] max-w-xs mx-auto">
                  Master Admin creates courses intentionally. Click "+ Add Subject" to start building your curriculum.
                </p>
              </div>
            ) : (
              <div className="pt-2 pb-1">
                <div className="h-44 flex items-end justify-between gap-2 px-2 border-b border-[#E6D8C7]/80 pb-2">
                  {subjectBarData.map((bar) => {
                    const heightPercent =
                      studentCount > 0 ? Math.max((bar.count / maxSubjectCount) * 85, 12) : 10;
                    return (
                      <div
                        key={bar.id}
                        className="flex-1 flex flex-col items-center gap-1.5 h-full justify-end group"
                        title={`${bar.name} (${bar.code})${bar.sectionLabel ? ` · ${bar.sectionLabel}` : ''} - Teacher: ${bar.teacher}`}
                      >
                        <span className="text-[10px] font-bold text-[#38271C] group-hover:scale-110 transition-transform">
                          {bar.count}
                        </span>
                        <div
                          style={{ height: `${heightPercent}%`, backgroundColor: bar.color }}
                          className="w-full max-w-[28px] rounded-t-lg transition-all duration-300 hover:brightness-110"
                        />
                      </div>
                    );
                  })}
                </div>
                {/* Axis labels */}
                <div className="flex items-start justify-between gap-1 text-[9px] sm:text-[10px] font-semibold text-[#806A56] mt-2 px-1">
                  {subjectBarData.map((b) => (
                    <div
                      key={b.id}
                      className="flex-1 min-w-0 text-center leading-tight"
                      title={b.sectionLabel ? `${b.name} (${b.sectionLabel})` : b.name}
                    >
                      <span className="block truncate">{b.code || b.name}</span>
                      {b.sectionLabel && (
                        <span className="block truncate text-[8px] font-medium text-[#806A56]/80">
                          {b.sectionLabel}
                        </span>
                      )}
                    </div>
                  ))}
                </div>

                {/* Active subjects list */}
                <div className="mt-3.5 pt-3 border-t border-[#E6D8C7] space-y-1.5 max-h-44 overflow-y-auto pr-1">
                  {subjects.slice(0, 5).map((subj) => (
                    <div
                      key={subj.id}
                      onClick={() => onNavigate('subjects')}
                      className="flex items-center justify-between p-2 rounded-xl bg-white/70 hover:bg-white border border-[#E6D8C7] text-xs transition-colors cursor-pointer group"
                    >
                      <div className="flex items-center gap-2 truncate">
                        <span className="font-mono text-[10px] font-bold text-[#493222] bg-[#F8F0E5] px-1.5 py-0.5 rounded border border-[#E6D8C7] shrink-0">
                          {subj.code}
                        </span>
                        <div className="truncate">
                          <p className="font-bold text-[#38271C] group-hover:text-[#493222] transition-colors leading-tight truncate">
                            {subj.name}
                          </p>
                          <p className="text-[10px] text-[#806A56] truncate">
                            {subj.assignedTeacher ? `Faculty: ${subj.assignedTeacher}` : 'Unassigned'}
                            {subj.assignedClass ? ` · ${subj.assignedClass}` : ''}
                          </p>
                        </div>
                      </div>
                      <span className="text-[10px] font-semibold text-[#806A56] bg-[#EFE3D3] px-2 py-0.5 rounded-full shrink-0 ml-2">
                        {subj.creditHours} CH
                      </span>
                    </div>
                  ))}
                  {subjects.length > 5 && (
                    <button
                      onClick={() => onNavigate('subjects')}
                      className="w-full text-center text-[10px] font-bold text-[#493222] hover:underline pt-1 cursor-pointer"
                    >
                      + {subjects.length - 5} more subjects in catalog
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>
        </div>

        {/* Recent Activities (Real Audit Logs) */}
        <div className="lg:col-span-5 bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl p-5 shadow-2xs flex flex-col justify-between">
          <div>
            <div className="flex items-center justify-between gap-2 mb-3">
              <div>
                <h2 className="text-sm font-bold text-[#38271C]">Recent Activities</h2>
                {auditLogsUpdatedAt && (
                  <p className="text-[10px] text-[#806A56] tabular-nums">
                    Updated {new Date(auditLogsUpdatedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                  </p>
                )}
              </div>
              <div className="flex items-center gap-2 shrink-0">
                {onRefreshAuditLogs && (
                  <button
                    type="button"
                    onClick={onRefreshAuditLogs}
                    disabled={isLoadingAuditLogs}
                    title="Refresh recent audit logs"
                    className="min-h-[32px] px-2.5 py-1 rounded-lg bg-white hover:bg-[#F8F0E5] border border-[#E6D8C7] text-[11px] font-semibold text-[#493222] inline-flex items-center gap-1 cursor-pointer disabled:opacity-50 whitespace-nowrap"
                  >
                    <RefreshCw className={`w-3 h-3 ${isLoadingAuditLogs ? 'animate-spin' : ''}`} />
                    <span>{isLoadingAuditLogs ? 'Refreshing...' : 'Refresh'}</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => onNavigate('logs')}
                  className="text-[11px] font-semibold text-[#493222] hover:underline cursor-pointer whitespace-nowrap"
                >
                  View All
                </button>
              </div>
            </div>

            <div className="space-y-2.5 max-h-64 overflow-y-auto pr-1">
              {isLoadingAuditLogs && auditLogs.length === 0 ? (
                <div className="py-8 text-center text-xs text-[#806A56]">
                  Loading recent audit logs...
                </div>
              ) : auditLogs.length === 0 ? (
                <div className="py-8 text-center text-xs text-[#806A56] italic">
                  No registrations, logins, or activity logs recorded yet.
                </div>
              ) : (
                auditLogs.slice(0, 6).map((log) => (
                  <div key={log.id} className="p-2.5 bg-white border border-[#E6D8C7] rounded-xl text-xs space-y-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-bold text-[#38271C] truncate">{log.action}</span>
                      <span className="text-[10px] text-[#806A56] shrink-0">{log.timestamp}</span>
                    </div>
                    <p className="text-[11px] text-[#806A56] line-clamp-2">{log.details}</p>
                    <div className="flex items-center justify-between text-[10px] pt-0.5">
                      <span className="font-mono text-[#493222] truncate">{log.performedBy}</span>
                      <span className="px-1.5 py-0.2 rounded bg-[#F8F0E5] text-[#806A56] font-semibold uppercase">
                        {log.category === 'user' ? 'Auth' : log.category}
                      </span>
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      </div>

      {/* Dashboard User Profile & Login Info Modal */}
      {inspectedUser && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/55 backdrop-blur-xs">
          <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl p-6 max-w-lg w-full shadow-2xl space-y-4 max-h-[90vh] overflow-y-auto">
            <div className="flex items-center justify-between pb-3 border-b border-[#E6D8C7]">
              <h3 className="text-sm font-bold text-[#38271C]">Account & login history</h3>
              <button
                type="button"
                onClick={() => setInspectedUser(null)}
                className="p-1 text-[#806A56] hover:text-[#38271C] cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="flex items-center gap-3.5">
              <UserAvatar
                name={inspectedUser.name}
                target={{
                  uid: inspectedUser.uid,
                  id: inspectedUser.id,
                  email: inspectedUser.email,
                  assignedClass: inspectedUser.assignedClass,
                  profileImage: inspectedUser.profileImage ?? null,
                }}
                viewer={effectiveViewer}
                portalContext="admin_portal"
                fallbackAvatarUrl={inspectedUser.avatarUrl}
                size="md"
                shape="circle"
                tone="dark"
                className="w-12 h-12"
              />
              <div className="min-w-0">
                <h4 className="font-bold text-sm text-[#38271C] truncate">{inspectedUser.name}</h4>
                <p className="text-xs font-mono text-[#493222] truncate">{inspectedUser.email}</p>
                <div className="flex items-center gap-1.5 mt-1 flex-wrap">
                  <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-[#F8F0E5] text-[#493222] uppercase">
                    {inspectedUser.role}
                  </span>
                  <span
                    className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                      inspectedUser.emailVerified
                        ? 'bg-[#EAF2E9] text-[#668064]'
                        : 'bg-amber-100 text-amber-800'
                    }`}
                  >
                    {inspectedUser.emailVerified ? 'Email Verified' : 'Pending Verification'}
                  </span>
                  <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-[#EFE3D3] text-[#38271C] uppercase">
                    {inspectedUser.status}
                  </span>
                </div>
              </div>
            </div>

            <div className="p-3.5 bg-white border border-[#E6D8C7] rounded-2xl space-y-2 text-xs">
              <div className="flex justify-between gap-3">
                <span className="text-[#806A56]">Firebase UID:</span>
                <span className="font-mono text-[11px] text-[#38271C] break-all text-right">
                  {inspectedUser.uid || inspectedUser.id}
                </span>
              </div>
              <div className="flex justify-between gap-3">
                <span className="text-[#806A56]">Student / Employee ID:</span>
                <span className="font-semibold text-[#38271C]">{inspectedUser.studentId || 'N/A'}</span>
              </div>
              {inspectedUser.fatherName && (
                <div className="flex justify-between gap-3">
                  <span className="text-[#806A56]">Father / Guardian Name:</span>
                  <span className="font-semibold text-[#38271C]">{inspectedUser.fatherName}</span>
                </div>
              )}
              <div className="flex justify-between gap-3">
                <span className="text-[#806A56]">Phone / Contact:</span>
                <span className="font-semibold text-[#38271C]">{inspectedUser.phone || 'Not provided'}</span>
              </div>
              <div className="flex justify-between gap-3">
                <span className="text-[#806A56]">Department:</span>
                <span className="font-semibold text-[#38271C]">{inspectedUser.department || 'N/A'}</span>
              </div>
              <div className="flex justify-between gap-3">
                <span className="text-[#806A56]">Assigned Class / Section:</span>
                <span className="font-semibold text-[#38271C]">{inspectedUser.assignedClass || 'None'}</span>
              </div>
              {inspectedUser.semester && (
                <div className="flex justify-between gap-3">
                  <span className="text-[#806A56]">Semester:</span>
                  <span className="font-semibold text-[#38271C]">{inspectedUser.semester}</span>
                </div>
              )}
              {inspectedUser.assignedSubjects && inspectedUser.assignedSubjects.length > 0 && (
                <div className="flex justify-between gap-3">
                  <span className="text-[#806A56]">Assigned Subjects:</span>
                  <span className="font-semibold text-[#38271C] text-right">
                    {inspectedUser.assignedSubjects.join(', ')}
                  </span>
                </div>
              )}
              <div className="border-t border-[#E6D8C7]/60 pt-2 mt-2 flex justify-between gap-3">
                <span className="text-[#806A56]">Registered Date:</span>
                <span className="font-semibold text-[#38271C]">{inspectedUser.registeredDate || 'N/A'}</span>
              </div>
              <div className="flex justify-between gap-3">
                <span className="text-[#806A56]">Last Login:</span>
                <span className="font-semibold text-[#38271C]">
                  {inspectedUser.lastLogin || 'Not logged in yet'}
                </span>
              </div>
              <div className="flex justify-between gap-3">
                <span className="text-[#806A56]">Login Count / Method:</span>
                <span className="font-semibold text-[#38271C]">
                  {inspectedUser.loginCount || 0} sessions
                  {inspectedUser.lastLoginMethod ? ` (${inspectedUser.lastLoginMethod})` : ''}
                </span>
              </div>
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  setInspectedUser(null);
                  onNavigate('users');
                }}
                className="flex-1 py-2 bg-[#F8F0E5] hover:bg-[#EFE3D3] border border-[#E6D8C7] text-[#493222] font-bold text-xs rounded-xl cursor-pointer"
              >
                Open in User Management
              </button>
              <button
                type="button"
                onClick={() => setInspectedUser(null)}
                className="flex-1 py-2 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] font-bold text-xs rounded-xl cursor-pointer"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 4. Migration & Registry Audit Modal */}
      {showAuditModal && auditResult && (
        <div className="fixed inset-0 z-50 bg-[#2E1F14]/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="w-full max-w-2xl bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl p-6 shadow-xl max-h-[85vh] flex flex-col">
            <div className="flex items-center justify-between pb-3 border-b border-[#E6D8C7]">
              <div className="flex items-center gap-2">
                <div className="p-2 bg-[#EAF2E9] rounded-xl text-[#668064]">
                  <ShieldCheck className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="text-base font-bold text-[#38271C]">
                    {auditResult.dryRun ? 'User Registry Inspection (Dry Run)' : 'Reconciliation & Archive Report'}
                  </h3>
                  <p className="text-xs text-[#806A56]">
                    Timestamp: {new Date(auditResult.timestamp).toLocaleTimeString()}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setShowAuditModal(false)}
                className="p-1.5 rounded-full hover:bg-[#EFE3D3] text-[#806A56] hover:text-[#38271C] transition-colors cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 my-4">
              <div className="p-3 bg-[#F8F0E5] rounded-xl border border-[#E6D8C7]">
                <span className="text-[10px] text-[#806A56] font-semibold">Total Scanned</span>
                <p className="text-lg font-bold text-[#38271C]">{auditResult.totalScanned}</p>
              </div>
              <div className="p-3 bg-[#EAF2E9] rounded-xl border border-[#C5DCC3]">
                <span className="text-[10px] text-[#668064] font-semibold">Valid Auth Users</span>
                <p className="text-lg font-bold text-[#668064]">{auditResult.validCount}</p>
              </div>
              <div className="p-3 bg-amber-50 rounded-xl border border-amber-200">
                <span className="text-[10px] text-amber-700 font-semibold">Duplicate & Orphaned</span>
                <p className="text-lg font-bold text-amber-800">{auditResult.orphanedCount}</p>
              </div>
              <div className="p-3 bg-[#EFE3D3] rounded-xl border border-[#D8C7B4]">
                <span className="text-[10px] text-[#493222] font-semibold">
                  {auditResult.dryRun ? 'Archive Ready' : 'Safely Archived'}
                </span>
                <p className="text-lg font-bold text-[#493222]">
                  {auditResult.dryRun ? auditResult.orphanedCount : auditResult.backedUpCount}
                </p>
              </div>
            </div>

            <div className="flex-1 overflow-y-auto space-y-3 pr-1 text-xs">
              <div>
                <h4 className="font-bold text-[#38271C] mb-1.5 flex items-center justify-between">
                  <span>Verified Accounts (UID Confirmed)</span>
                  <span className="text-[10px] text-[#668064]">{auditResult.validAccounts.length} Verified</span>
                </h4>
                <div className="space-y-1 max-h-36 overflow-y-auto bg-white/70 p-2 rounded-xl border border-[#E6D8C7]">
                  {auditResult.validAccounts.map((acc) => (
                    <div key={acc.id} className="flex items-center justify-between py-1 border-b border-[#E6D8C7]/50 last:border-b-0">
                      <div className="truncate mr-2">
                        <span className="font-semibold text-[#38271C]">{acc.email}</span>
                        <span className="ml-2 font-mono text-[10px] text-[#806A56]">{acc.uid ? `UID: ${acc.uid.slice(0, 10)}...` : ''}</span>
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0">
                        <span className="px-1.5 py-0.5 rounded text-[9px] font-bold bg-[#EADBCC] text-[#493222] uppercase">
                          {acc.role}
                        </span>
                        {acc.emailVerified && (
                          <span className="px-1.5 py-0.5 rounded text-[9px] font-bold bg-[#EAF2E9] text-[#668064]">
                            Verified
                          </span>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              {auditResult.orphanedAccounts.length > 0 && (
                <div>
                  <h4 className="font-bold text-amber-800 mb-1.5 flex items-center justify-between">
                    <span>Duplicate Secondary & Orphan Records ({auditResult.dryRun ? 'Ready to Archive' : 'Archived'})</span>
                    <span className="text-[10px] text-amber-700">{auditResult.orphanedAccounts.length} Flagged</span>
                  </h4>
                  <div className="space-y-1 max-h-36 overflow-y-auto bg-amber-50/50 p-2 rounded-xl border border-amber-200">
                    {auditResult.orphanedAccounts.map((acc) => (
                      <div key={acc.id} className="flex items-center justify-between py-1 border-b border-amber-200/50 last:border-b-0">
                        <div className="truncate mr-2">
                          <span className="font-semibold text-[#38271C]">{acc.email}</span>
                          <p className="text-[10px] text-amber-700 truncate">{acc.reason}</p>
                        </div>
                        <span className="text-[9px] px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 font-mono shrink-0">
                          {acc.id}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>

            <div className="pt-4 mt-3 border-t border-[#E6D8C7] flex items-center justify-between">
              <span className="text-[11px] text-[#806A56]">
                Archive collection: <code className="font-mono font-bold text-[#493222]">{auditResult.backupArchiveCollection}</code>
              </span>
              <div className="flex items-center gap-2">
                {auditResult.dryRun && auditResult.orphanedCount > 0 && (
                  <button
                    type="button"
                    onClick={() => handleRunAudit(false)}
                    disabled={isAuditing}
                    className="px-4 py-2 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] text-xs font-bold rounded-xl shadow-xs transition-all cursor-pointer"
                  >
                    Execute Reconcile & Archive
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setShowAuditModal(false)}
                  className="px-4 py-2 bg-[#EFE3D3] hover:bg-[#E6D8C7] text-[#493222] text-xs font-bold rounded-xl transition-all cursor-pointer"
                >
                  Close
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
