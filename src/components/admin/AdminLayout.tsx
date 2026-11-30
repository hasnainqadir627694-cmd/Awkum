import React, { useState, useEffect } from 'react';
import {
  LayoutDashboard,
  Users,
  Shield,
  Layers,
  BookOpen,
  Briefcase,
  UserCheck,
  CalendarCheck,
  CalendarDays,
  CheckSquare,
  Megaphone,
  Palette,
  FileText,
  Settings,
  LogOut,
  Menu,
  X,
  Search,
  ChevronDown,
  Database,
  RefreshCw,
  ShieldAlert,
} from 'lucide-react';
import { AwkumEmblem } from '../common/AwkumLogo';
import { UserAvatar } from '../common/UserAvatar';
import { AdminUser, AuditLogItem, INITIAL_AUDIT_LOGS, INITIAL_USERS, UserRole } from '../../data/adminData';
import { AdminDashboardOverview } from './AdminDashboardOverview';
import { UserManagementView } from './UserManagementView';
import { AcademicStructureView } from './AcademicStructureView';
import { SubjectsManagementView } from './SubjectsManagementView';
import { TeacherAssignmentsView } from './TeacherAssignmentsView';
import { CRAssignmentsView } from './CRAssignmentsView';
import { AttendanceOverviewView } from './AttendanceOverviewView';
import { AssignmentsOverviewView } from './AssignmentsOverviewView';
import { AnnouncementsView } from './AnnouncementsView';
import { BrandingAppearanceView } from './BrandingAppearanceView';
import { SystemActivityLogsView } from './SystemActivityLogsView';
import { SettingsSecurityView } from './SettingsSecurityView';
import { PanelAccessManagementView } from './PanelAccessManagementView';
import { DangerZoneResetView } from './DangerZoneResetView';
import { AcademicCalendarView } from './AcademicCalendarView';
import {
  recordAuditLog,
  subscribeToAuditLogs,
  grantCRAccess,
  grantTeacherAccess,
  revokeCRAccess,
  revokeTeacherAccess,
  deleteUserAccountCompletely,
  reconcileAllAccountsWithAuth,
  subscribeToAllUsers,
  getAllRegisteredUsersFromFirestore,
  getRegisteredUsers,
  updateUserAccountStatus,
  syncAggregateStatsFromUsers,
  isAuthorizedMasterAdminActor,
} from '../../lib/authService';
import { revokeSubjectTeacher } from '../../lib/subjectService';
import { revokeSectionGR } from '../../lib/academicStructureService';

interface AdminLayoutProps {
  currentUser: AdminUser;
  onLogout: () => void;
}

export type AdminViewType =
  | 'dashboard'
  | 'users'
  | 'panel-access'
  | 'classes'
  | 'calendar'
  | 'subjects'
  | 'teachers'
  | 'crs'
  | 'grs'
  | 'attendance'
  | 'assignments'
  | 'announcements'
  | 'branding'
  | 'logs'
  | 'settings'
  | 'danger-zone';

export const AdminLayout: React.FC<AdminLayoutProps> = ({ currentUser, onLogout }) => {
  const [activeView, setActiveView] = useState<AdminViewType>('dashboard');
  const canAccessDangerZone =
    currentUser.role === 'master_admin' && isAuthorizedMasterAdminActor(currentUser.email);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [users, setUsers] = useState<AdminUser[]>(() => getRegisteredUsers());
  const [auditLogs, setAuditLogs] = useState<AuditLogItem[]>(INITIAL_AUDIT_LOGS);
  const [roleAssignmentTargetUser, setRoleAssignmentTargetUser] = useState<AdminUser | null>(null);
  const [roleAssignmentTargetClass, setRoleAssignmentTargetClass] = useState<string | undefined>(undefined);
  const [selectedSubjectForTeacher, setSelectedSubjectForTeacher] = useState<string | null>(null);
  const [selectedClassForCR, setSelectedClassForCR] = useState<string | null>(null);
  const [globalSearch, setGlobalSearch] = useState('');
  const [profileDropdownOpen, setProfileDropdownOpen] = useState(false);
  const [isFirebaseSyncing, setIsFirebaseSyncing] = useState<boolean>(false);
  const [lastSyncTime, setLastSyncTime] = useState<string>('Live');

  // Real-time synchronization of registered users from Firebase Firestore
  useEffect(() => {
    setIsFirebaseSyncing(true);
    // Initial fetch from Firestore
    getAllRegisteredUsersFromFirestore()
      .then((initialUsers) => {
        if (Array.isArray(initialUsers)) {
          setUsers(initialUsers);
          syncAggregateStatsFromUsers(initialUsers).catch(() => {});
        }
        setIsFirebaseSyncing(false);
        setLastSyncTime(new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }));
      })
      .catch((err) => {
        console.info('[AdminLayout] Initial Firestore user fetch notice:', err);
        setIsFirebaseSyncing(false);
      });

    // Real-time listener for user registrations and role updates
    const unsubscribe = subscribeToAllUsers((liveUsers) => {
      if (Array.isArray(liveUsers)) {
        setUsers(liveUsers);
        syncAggregateStatsFromUsers(liveUsers).catch(() => {});
        setLastSyncTime(new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }));
      }
    });

    const handleCustomReg = () => {
      const updated = [...getRegisteredUsers()];
      setUsers(updated);
      syncAggregateStatsFromUsers(updated).catch(() => {});
    };
    window.addEventListener('classhub_user_registered', handleCustomReg);
    window.addEventListener('classhub_user_role_changed', handleCustomReg);

    return () => {
      unsubscribe();
      window.removeEventListener('classhub_user_registered', handleCustomReg);
      window.removeEventListener('classhub_user_role_changed', handleCustomReg);
    };
  }, []);

  // Real-time synchronization of system audit logs from Firebase Firestore
  useEffect(() => {
    const unsubLogs = subscribeToAuditLogs((liveLogs) => {
      setAuditLogs(liveLogs);
    });
    return () => unsubLogs();
  }, []);

  const handleRefreshFirebaseUsers = async () => {
    setIsFirebaseSyncing(true);
    try {
      const fresh = await getAllRegisteredUsersFromFirestore();
      if (Array.isArray(fresh)) {
        setUsers(fresh);
      }
      setLastSyncTime(new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }));
    } finally {
      setIsFirebaseSyncing(false);
    }
  };

  // Update a user record (e.g. status suspension)
  const handleUpdateUser = (userId: string, updates: Partial<AdminUser>) => {
    setUsers((prev) =>
      prev
        .filter((u): u is AdminUser => Boolean(u && u.id))
        .map((u) => {
          if (u.id === userId) {
            const updated = { ...u, ...updates };

            if (updates.status) {
              updateUserAccountStatus(currentUser.email, u.email, updates.status);
              const actionText = updates.status === 'suspended' ? 'Account Suspended' : 'Account Reactivated';
              const logItem: AuditLogItem = {
                id: `log-${Date.now()}`,
                action: actionText,
                performedBy: currentUser.email,
                details: `${u.email} status -> ${updates.status}`,
                timestamp: 'Just now',
                category: 'security',
                status: updates.status === 'suspended' ? 'warning' : 'success',
              };
              setAuditLogs((prevLogs) => [logItem, ...prevLogs]);
              recordAuditLog(logItem).catch(() => {});
            }

            return updated;
          }
          return u;
        })
    );
  };

  const handleDeleteUserCompletely = async (targetUser: AdminUser) => {
    const res = await deleteUserAccountCompletely(currentUser.email, targetUser);
    if (res.success) {
      setUsers((prev) =>
        prev.filter((u) => u.email.toLowerCase() !== targetUser.email.toLowerCase() && u.id !== targetUser.id)
      );
      const logItem: AuditLogItem = {
        id: `log-${Date.now()}`,
        action: 'User Account Completely Deleted',
        performedBy: currentUser.email,
        details: `Deleted ${targetUser.name} (${targetUser.email}, UID: ${targetUser.uid || 'N/A'}) - Roles revoked & subjects vacated.`,
        timestamp: 'Just now',
        category: 'security',
        status: 'warning',
      };
      setAuditLogs((prevLogs) => [logItem, ...prevLogs]);
    }
  };

  const handleRevokeRole = async (targetUser: AdminUser, role: 'teacher' | 'cr' | 'gr', subjectId?: string) => {
    if (role === 'teacher') {
      if (subjectId) {
        const res = await revokeSubjectTeacher({ subjectId, adminEmail: currentUser.email });
        if (!res.success) {
          throw new Error(res.error || 'Failed to revoke subject assignment.');
        }
      } else {
        const res = await revokeTeacherAccess(currentUser.email, targetUser.email);
        if (!res.success) {
          throw new Error(res.error || 'Failed to revoke Teacher role.');
        }
      }
    } else if (role === 'cr') {
      const res = await revokeCRAccess(currentUser.email, targetUser.email);
      if (!res.success) {
        throw new Error(res.error || 'Failed to revoke CR role.');
      }
    } else if (role === 'gr') {
      if (!targetUser.sectionId) {
        throw new Error('Open Girl Representatives to revoke this section GR assignment.');
      }
      const res = await revokeSectionGR(targetUser.sectionId, 'Revoked by Master Administrator');
      if (!res.success) {
        throw new Error(res.error || 'Failed to revoke GR role.');
      }
    }

    setUsers((prev) =>
      prev.map((u) => {
        if (u.id === targetUser.id || u.email.toLowerCase() === targetUser.email.toLowerCase()) {
          if (role === 'teacher') {
            if (subjectId) {
              const remaining = (u.assignedSubjects || []).filter((s) => s !== subjectId);
              return {
                ...u,
                teacherStatus: 'active',
                subjectAccessStatus: remaining.length === 0 ? 'revoked' : 'active',
                role: 'teacher',
                roles: ['teacher'],
                assignedSubjects: remaining,
              };
            }
            return {
              ...u,
              teacherStatus: 'revoked',
              role: 'teacher',
              roles: ['teacher'],
              isCR: false,
              crStatus: 'none',
              assignedSubjects: [],
              assignedClasses: [],
              teacherRevocationSubject: u.teacherRevocationSubject || u.assignedSubjects?.[0],
            };
          } else if (role === 'cr') {
            return {
              ...u,
              crStatus: 'revoked',
              isCR: false,
              role: u.role === 'cr' ? 'student' : u.role,
              roles: (u.roles || []).filter((r) => r !== 'cr'),
            };
          } else if (role === 'gr') {
            return {
              ...u,
              grStatus: 'revoked',
              isGR: false,
              role: u.role === 'gr' ? 'student' : u.role,
              roles: (u.roles || []).filter((r) => r !== 'gr'),
            };
          }
        }
        return u;
      })
    );

    await handleRefreshFirebaseUsers();
  };

  const handleReconcileAll = async () => {
    await reconcileAllAccountsWithAuth(currentUser.email);
    await handleRefreshFirebaseUsers();
  };

  // Save Role Assignment
  const handleSaveRole = (
    userId: string,
    newRole: UserRole,
    assignedSubjects?: string[],
    assignedClass?: string
  ) => {
    const targetUser = users.find((u) => u && u.id === userId);
    if (!targetUser) return;

    if (newRole === 'cr') {
      grantCRAccess(currentUser.email, targetUser.email, assignedClass || 'BSCS 3A', targetUser.uid).then((res) => {
        if (res.success && res.user) {
          setUsers((prev) =>
            prev
              .filter((u): u is AdminUser => Boolean(u && u.id))
              .map((u) => (u.id === userId ? res.user! : u))
          );
        }
      });
    } else if (newRole === 'teacher') {
      grantTeacherAccess(currentUser.email, targetUser.email, assignedSubjects || [], assignedClass || '', targetUser.uid).then((res: any) => {
        if (res.success && res.user) {
          setUsers((prev) =>
            prev
              .filter((u): u is AdminUser => Boolean(u && u.id))
              .map((u) => (u.id === userId ? res.user! : u))
          );
        }
      });
    } else if (targetUser.role === 'cr' && newRole === 'student') {
      revokeCRAccess(currentUser.email, targetUser.email, 'Admin reassigned to student').then((res) => {
        if (res.success && res.user) {
          setUsers((prev) =>
            prev
              .filter((u): u is AdminUser => Boolean(u && u.id))
              .map((u) => (u.id === userId ? res.user! : u))
          );
        }
      });
    } else {
      setUsers((prev) =>
        prev
          .filter((u): u is AdminUser => Boolean(u && u.id))
          .map((u) => {
            if (u.id === userId) {
              const logDetails = `${u.name} (${u.email}) -> ${newRole.toUpperCase()}${
                assignedSubjects ? ` (${assignedSubjects.join(', ')})` : assignedClass ? ` (${assignedClass})` : ''
              }`;

              const newLog: AuditLogItem = {
                id: `log-${Date.now()}`,
                action: 'Role Assigned',
                performedBy: currentUser.email,
                details: logDetails,
                timestamp: 'Just now',
                category: 'role',
                status: 'success',
              };
              setAuditLogs((prevLogs) => [newLog, ...prevLogs]);
              recordAuditLog(newLog);

              return {
                ...u,
                role: newRole,
                assignedSubjects,
                assignedClass,
              };
            }
            return u;
          })
      );
    }
  };

  const navItems = [
    { id: 'dashboard' as AdminViewType, label: 'Dashboard', icon: LayoutDashboard },
    { id: 'users' as AdminViewType, label: 'User Management', icon: Users },
    { id: 'panel-access' as AdminViewType, label: 'Panel Access Mgmt', icon: Shield, highlight: true },
    { id: 'classes' as AdminViewType, label: 'Classes & Sections', icon: Layers },
    { id: 'calendar' as AdminViewType, label: 'Academic Calendar', icon: CalendarDays },
    { id: 'subjects' as AdminViewType, label: 'Subjects Management', icon: BookOpen },
    { id: 'teachers' as AdminViewType, label: 'Teacher Assignments', icon: Briefcase },
    { id: 'crs' as AdminViewType, label: 'Class Representatives', icon: UserCheck },
    { id: 'grs' as AdminViewType, label: 'Girl Representatives', icon: UserCheck },
    { id: 'attendance' as AdminViewType, label: 'Attendance Overview', icon: CalendarCheck },
    { id: 'assignments' as AdminViewType, label: 'Assignments Overview', icon: CheckSquare },
    { id: 'announcements' as AdminViewType, label: 'Announcements', icon: Megaphone },
    { id: 'branding' as AdminViewType, label: 'Branding & Login Appearance', icon: Palette, highlight: true },
    { id: 'logs' as AdminViewType, label: 'System Activity Logs', icon: FileText },
    { id: 'settings' as AdminViewType, label: 'Settings & Security', icon: Settings },
  ];

  return (
    <div className="min-h-screen bg-[#F8F0E5] text-[#38271C] flex selection:bg-[#493222] selection:text-[#FFF9F1]">
      {/* 1. Desktop Left Sidebar (Dark Espresso-Brown) */}
      <aside className="hidden lg:flex w-68 bg-[#24170F] text-[#FFF9F1] flex-col shrink-0 border-r border-[#38251A] shadow-2xl">
        {/* Top University Branding Badge */}
        <div className="p-5 border-b border-[#38251A] flex items-center gap-3 bg-[#1C120B]">
          <AwkumEmblem size={38} className="text-[#FFF9F1] shrink-0" />
          <div className="flex flex-col">
            <span className="font-serif text-base font-bold tracking-wider leading-tight text-[#FFF9F1]">
              AWKUM
            </span>
            <span className="text-[10px] font-bold text-[#D6A564] uppercase tracking-wider">
              Master Admin Panel
            </span>
          </div>
        </div>

        {/* 13 Navigation Menu Items */}
        <nav className="flex-1 overflow-y-auto px-3 py-4 space-y-1 scrollbar-thin scrollbar-thumb-white/10">
          {navItems.map((item) => {
            const Icon = item.icon;
            const isActive = activeView === item.id;

            return (
              <button
                key={item.id}
                onClick={() => setActiveView(item.id)}
                className={`w-full flex items-center gap-3 px-3.5 py-2.5 rounded-xl text-xs font-semibold transition-all cursor-pointer ${
                  isActive
                    ? 'bg-[#493222] text-[#FFF9F1] shadow-xs ring-1 ring-white/15'
                    : 'text-[#D5C2B4] hover:bg-[#342217] hover:text-white'
                } ${item.highlight && !isActive ? 'text-[#E2A03F]' : ''}`}
              >
                <Icon className={`w-4 h-4 shrink-0 ${isActive ? 'text-amber-400' : 'opacity-80'}`} />
                <span className="truncate">{item.label}</span>
              </button>
            );
          })}
        </nav>

        {canAccessDangerZone && (
          <div className="px-3 pt-2.5 pb-2.5 border-t border-red-900/50 bg-[#1A0E0C]">
            <button
              type="button"
              onClick={() => setActiveView('danger-zone')}
              className={`w-full flex items-center gap-2.5 px-3.5 py-2.5 rounded-xl text-xs font-bold transition-all cursor-pointer border ${
                activeView === 'danger-zone'
                  ? 'bg-[#C84B31] text-white border-[#E06D56] shadow-xs'
                  : 'bg-red-950/60 text-red-200 border-red-900/60 hover:bg-red-900/70 hover:text-white'
              }`}
            >
              <ShieldAlert className="w-4 h-4 shrink-0 text-red-300" />
              <span className="truncate">Danger Zone — Data Reset</span>
            </button>
          </div>
        )}

        {/* Bottom User Profile & Logout */}
        <div className="p-4 border-t border-[#38251A] bg-[#1C120B]/70 flex items-center justify-between">
          <div className="flex items-center gap-2.5 min-w-0">
            <UserAvatar
              name={currentUser.name}
              target={{
                uid: currentUser.uid,
                id: currentUser.id,
                email: currentUser.email,
                profileImage: currentUser.profileImage ?? null,
              }}
              viewer={currentUser}
              portalContext="admin_portal"
              fallbackAvatarUrl={currentUser.avatarUrl}
              size="xs"
              shape="circle"
              tone="dark"
              className="w-8 h-8 border-amber-400/40"
            />
            <div className="flex flex-col min-w-0">
              <span className="text-xs font-bold text-white truncate">{currentUser.name}</span>
              <span className="text-[10px] text-amber-400 font-semibold truncate">Master Admin</span>
            </div>
          </div>
          <button
            onClick={onLogout}
            title="Logout"
            className="p-1.5 hover:bg-[#493222] text-[#D5C2B4] hover:text-white rounded-lg transition-colors cursor-pointer"
          >
            <LogOut className="w-4 h-4" />
          </button>
        </div>
      </aside>

      {/* 2. Main Work Area */}
      <div className="flex-1 flex flex-col min-w-0">
        {/* Top Header Bar */}
        <header className="sticky top-0 z-20 bg-[#FFFDF9]/95 backdrop-blur-md border-b border-[#E6D8C7] px-4 sm:px-6 py-3 flex items-center justify-between gap-4">
          <div className="flex items-center gap-3 flex-1 max-w-xl">
            {/* Mobile menu trigger */}
            <button
              onClick={() => setMobileMenuOpen(true)}
              className="lg:hidden p-2 text-[#493222] hover:bg-[#F3E9DD] rounded-xl cursor-pointer"
              aria-label="Open Admin Menu"
            >
              <Menu className="w-5 h-5" />
            </button>

            {/* Top search bar matching Mockup 2 */}
            <div className="relative w-full max-w-md hidden sm:block">
              <Search className="w-4 h-4 text-[#806A56] absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={globalSearch}
                onChange={(e) => setGlobalSearch(e.target.value)}
                placeholder="Search users, classes, subjects or 'awkum'..."
                className="w-full pl-9 pr-3.5 py-1.5 bg-[#F8F0E5]/60 hover:bg-[#F8F0E5] border border-[#E6D8C7] rounded-xl text-xs text-[#38271C] placeholder-[#806A56]/60 focus:outline-none focus:ring-2 focus:ring-[#493222]"
              />

              {/* Dynamic Search Dropdown */}
              {globalSearch.trim() && (
                <div className="absolute top-11 left-0 right-0 bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl shadow-xl overflow-hidden z-40 animate-in zoom-in-95 divide-y divide-[#E6D8C7]">
                  {/* Matching 'awkum' or university query: shows the distinctive circular avatar */}
                  {globalSearch.toLowerCase().includes('awkum') && (
                    <div
                      onClick={() => {
                        setActiveView('branding');
                        setGlobalSearch('');
                      }}
                      className="p-3.5 hover:bg-[#F3E9DD] transition-colors cursor-pointer flex items-center gap-3"
                    >
                      {/* THAT CIRCLE: Circle containing the updated AWKUM logo */}
                      <div className="w-11 h-11 rounded-full bg-[#FFFDF9] border border-[#493222]/30 flex items-center justify-center shrink-0 shadow-2xs overflow-hidden">
                        <AwkumEmblem size={30} />
                      </div>
                      <div className="flex-1 min-w-0 text-left">
                        <div className="flex items-center gap-2">
                          <span className="font-bold text-xs text-[#38271C]">
                            Abdul Wali Khan University Mardan
                          </span>
                          <span className="px-2 py-0.5 bg-[#EAF2E9] text-[#668064] text-[9px] font-bold rounded-full">
                            University
                          </span>
                        </div>
                        <p className="text-[11px] text-[#806A56] truncate mt-0.5">
                          Garden Campus, Mardan · Click to manage live Branding & Appearance
                        </p>
                      </div>
                    </div>
                  )}

                  {/* Matching registered users */}
                  {users
                    .filter(
                      (u) =>
                        u.name.toLowerCase().includes(globalSearch.toLowerCase()) ||
                        u.email.toLowerCase().includes(globalSearch.toLowerCase())
                    )
                    .slice(0, 3)
                    .map((matchedUser) => (
                      <div
                        key={matchedUser.id}
                        onClick={() => {
                          setActiveView('users');
                          setGlobalSearch('');
                        }}
                        className="p-3 hover:bg-[#F3E9DD] transition-colors cursor-pointer flex items-center gap-2.5 text-left"
                      >
                        <UserAvatar
                          name={matchedUser.name}
                          target={{
                            uid: matchedUser.uid,
                            id: matchedUser.id,
                            email: matchedUser.email,
                            assignedClass: matchedUser.assignedClass,
                            profileImage: matchedUser.profileImage ?? null,
                          }}
                          viewer={currentUser}
                          portalContext="admin_portal"
                          fallbackAvatarUrl={matchedUser.avatarUrl}
                          size="xs"
                          shape="circle"
                          tone="warm"
                          className="w-8 h-8"
                        />
                        <div className="flex-1 min-w-0">
                          <span className="font-bold text-xs text-[#38271C]">{matchedUser.name}</span>
                          <span className="text-[10px] text-[#806A56] font-mono block truncate">{matchedUser.email}</span>
                        </div>
                        <span className="text-[10px] font-bold uppercase px-2 py-0.5 bg-[#F8F0E5] text-[#806A56] rounded-md">
                          {matchedUser.role}
                        </span>
                      </div>
                    ))}
                </div>
              )}
            </div>
          </div>

          {/* Right: Profile Pill */}
          <div className="flex items-center gap-3">

            {/* Profile Dropdown */}
            <div className="relative">
              <button
                onClick={() => setProfileDropdownOpen(!profileDropdownOpen)}
                className="flex items-center gap-2.5 p-1 sm:px-2.5 sm:py-1 hover:bg-[#F3E9DD] rounded-full sm:rounded-xl border border-transparent hover:border-[#E6D8C7] transition-all cursor-pointer"
              >
                <UserAvatar
                  name={currentUser.name}
                  target={{
                    uid: currentUser.uid,
                    id: currentUser.id,
                    email: currentUser.email,
                    profileImage: currentUser.profileImage ?? null,
                  }}
                  viewer={currentUser}
                  portalContext="admin_portal"
                  fallbackAvatarUrl={currentUser.avatarUrl}
                  size="xs"
                  shape="circle"
                  tone="dark"
                  className="border-[#493222]"
                />
                <div className="hidden sm:flex flex-col text-left">
                  <span className="text-xs font-bold text-[#38271C] leading-tight">
                    {currentUser.name}
                  </span>
                  <span className="text-[10px] text-amber-700 font-semibold">Master Admin</span>
                </div>
                <ChevronDown className="w-3.5 h-3.5 text-[#806A56] hidden sm:block" />
              </button>

              {profileDropdownOpen && (
                <div className="absolute right-0 top-11 w-48 bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl shadow-xl py-1 z-30 animate-in zoom-in-95">
                  <div className="px-3.5 py-2 border-b border-[#E6D8C7]/60">
                    <div className="font-bold text-xs text-[#38271C]">{currentUser.name}</div>
                    <div className="text-[10px] text-[#806A56] font-mono truncate">{currentUser.email}</div>
                  </div>
                  <button
                    onClick={() => {
                      setActiveView('settings');
                      setProfileDropdownOpen(false);
                    }}
                    className="w-full px-3.5 py-2 text-xs text-[#38271C] hover:bg-[#F3E9DD] flex items-center gap-2 cursor-pointer"
                  >
                    <Settings className="w-3.5 h-3.5" />
                    <span>Settings & Security</span>
                  </button>
                  <button
                    onClick={() => {
                      onLogout();
                      setProfileDropdownOpen(false);
                    }}
                    className="w-full px-3.5 py-2 text-xs text-[#C84B31] hover:bg-[#FDE8E4] flex items-center gap-2 cursor-pointer border-t border-[#E6D8C7]/60"
                  >
                    <LogOut className="w-3.5 h-3.5" />
                    <span>Logout</span>
                  </button>
                </div>
              )}
            </div>
          </div>
        </header>

        {/* Content Canvas */}
        <main className="flex-1 p-4 sm:p-6 lg:p-8 overflow-y-auto">
          {activeView === 'dashboard' && (
            <AdminDashboardOverview
              users={users}
              auditLogs={auditLogs}
              viewer={currentUser}
              onNavigate={(v) => setActiveView(v as AdminViewType)}
            />
          )}

          {activeView === 'users' && (
            <UserManagementView
              users={users}
              viewer={currentUser}
              onUpdateUser={handleUpdateUser}
              onDeleteUserCompletely={handleDeleteUserCompletely}
              onRevokeRole={handleRevokeRole}
              onReconcileAll={handleReconcileAll}
              onNavigateToTeacherAssignments={() => setActiveView('teachers')}
              onNavigateToCRAssignments={() => setActiveView('crs')}
              onNavigateToGRAssignments={() => setActiveView('grs')}
              onRefreshFirebase={handleRefreshFirebaseUsers}
              isFirebaseSyncing={isFirebaseSyncing}
            />
          )}

          {activeView === 'panel-access' && (
            <PanelAccessManagementView
              users={users}
              viewer={currentUser}
              adminEmail={currentUser.email}
              onRefreshUsers={handleRefreshFirebaseUsers}
            />
          )}

          {activeView === 'classes' && (
            <AcademicStructureView
              users={users}
              adminEmail={currentUser.email}
            />
          )}

          {activeView === 'calendar' && (
            <AcademicCalendarView currentUser={currentUser} />
          )}

          {activeView === 'subjects' && (
            <SubjectsManagementView
              users={users}
              adminEmail={currentUser.email}
              onNavigateToClasses={() => setActiveView('classes')}
              onNavigateToTeacherAssignments={(subjId) => {
                setSelectedSubjectForTeacher(subjId || null);
                setActiveView('teachers');
              }}
            />
          )}

          {activeView === 'teachers' && (
            <TeacherAssignmentsView
              users={users}
              adminEmail={currentUser.email}
              initialSelectedSubjectId={selectedSubjectForTeacher}
              onNavigateToSubjects={() => setActiveView('subjects')}
            />
          )}

          {activeView === 'crs' && (
            <CRAssignmentsView
              key="admin-cr-view"
              representativeMode="cr"
              users={users}
              viewer={currentUser}
              adminEmail={currentUser.email}
              initialSelectedClass={selectedClassForCR}
              onNavigateToClasses={() => setActiveView('classes')}
            />
          )}

          {activeView === 'grs' && (
            <CRAssignmentsView
              key="admin-gr-view"
              representativeMode="gr"
              users={users}
              viewer={currentUser}
              adminEmail={currentUser.email}
              initialSelectedClass={selectedClassForCR}
              onNavigateToClasses={() => setActiveView('classes')}
            />
          )}

          {activeView === 'attendance' && <AttendanceOverviewView users={users} />}

          {activeView === 'assignments' && <AssignmentsOverviewView />}

          {activeView === 'announcements' && <AnnouncementsView currentUser={currentUser} />}

          {activeView === 'branding' && (
            <BrandingAppearanceView adminEmail={currentUser.email} />
          )}

          {activeView === 'logs' && <SystemActivityLogsView logs={auditLogs} />}

          {activeView === 'settings' && <SettingsSecurityView currentUser={currentUser} />}

          {activeView === 'danger-zone' && canAccessDangerZone && (
            <DangerZoneResetView
              viewer={currentUser}
              onReturnToDashboard={() => setActiveView('dashboard')}
            />
          )}
        </main>
      </div>

      {/* 3. Mobile Navigation Drawer */}
      {mobileMenuOpen && (
        <div className="fixed inset-0 z-50 flex lg:hidden">
          <div
            className="fixed inset-0 bg-black/50 backdrop-blur-xs"
            onClick={() => setMobileMenuOpen(false)}
          />
          <aside className="relative w-72 max-w-[80vw] bg-[#24170F] text-[#FFF9F1] flex flex-col h-full z-10 shadow-2xl">
            <div className="p-4 border-b border-[#38251A] flex items-center justify-between bg-[#1C120B]">
              <div className="flex items-center gap-2">
                <AwkumEmblem size={32} className="text-[#FFF9F1]" />
                <span className="font-serif font-bold text-sm text-[#FFF9F1]">AWKUM Admin</span>
              </div>
              <button
                onClick={() => setMobileMenuOpen(false)}
                className="p-1.5 text-white/70 hover:text-white"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <nav className="flex-1 overflow-y-auto px-3 py-3 space-y-1">
              {navItems.map((item) => {
                const Icon = item.icon;
                const isActive = activeView === item.id;
                return (
                  <button
                    key={item.id}
                    onClick={() => {
                      setActiveView(item.id);
                      setMobileMenuOpen(false);
                    }}
                    className={`w-full flex items-center gap-3 px-3 py-2 rounded-xl text-xs font-semibold cursor-pointer ${
                      isActive ? 'bg-[#493222] text-white' : 'text-[#D5C2B4] hover:bg-[#342217]'
                    }`}
                  >
                    <Icon className="w-4 h-4" />
                    <span>{item.label}</span>
                  </button>
                );
              })}
            </nav>

            {canAccessDangerZone && (
              <div className="px-3 pt-2.5 pb-2.5 border-t border-red-900/50 bg-[#1A0E0C]">
                <button
                  type="button"
                  onClick={() => {
                    setActiveView('danger-zone');
                    setMobileMenuOpen(false);
                  }}
                  className={`w-full flex items-center gap-2.5 px-3 py-2.5 rounded-xl text-xs font-bold transition-all cursor-pointer border ${
                    activeView === 'danger-zone'
                      ? 'bg-[#C84B31] text-white border-[#E06D56]'
                      : 'bg-red-950/60 text-red-200 border-red-900/60 hover:bg-red-900/70 hover:text-white'
                  }`}
                >
                  <ShieldAlert className="w-4 h-4 shrink-0 text-red-300" />
                  <span className="truncate">Danger Zone — Data Reset</span>
                </button>
              </div>
            )}

            <div className="p-3 border-t border-[#38251A] bg-[#1C120B]">
              <button
                onClick={() => {
                  onLogout();
                  setMobileMenuOpen(false);
                }}
                className="w-full flex items-center gap-2.5 px-3 py-2 text-xs font-bold text-[#E26D5C] hover:bg-white/5 rounded-xl cursor-pointer"
              >
                <LogOut className="w-4 h-4" />
                <span>Logout</span>
              </button>
            </div>
          </aside>
        </div>
      )}
    </div>
  );
};
