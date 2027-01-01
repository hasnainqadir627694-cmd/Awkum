import './admin.css';
import { ThemeToggle } from '../common/ThemeToggle';
import React, { lazy, startTransition, Suspense, useState, useEffect } from 'react';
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
  Activity,
  Code2,
} from 'lucide-react';
import { AwkumEmblem } from '../common/AwkumLogo';
import { OfflineBanner } from '../common/OfflineBanner';
import { UserAvatar } from '../common/UserAvatar';
import { AdminUser, AuditLogItem, INITIAL_AUDIT_LOGS, INITIAL_USERS, UserRole } from '../../data/adminData';
import { useOnlineStatus } from '../../hooks/useOnlineStatus';
import { AdminDashboardOverview } from './AdminDashboardOverview';

const FirestoreClientDiagnosticsModal = lazy(() =>
  import('../common/FirestoreClientDiagnosticsModal').then((m) => ({
    default: m.FirestoreClientDiagnosticsModal,
  }))
);
const loadUserManagementView = () =>
  import('./UserManagementView').then((m) => ({ default: m.UserManagementView }));
const loadAcademicStructureView = () =>
  import('./AcademicStructureView').then((m) => ({ default: m.AcademicStructureView }));
const loadSubjectsManagementView = () =>
  import('./SubjectsManagementView').then((m) => ({ default: m.SubjectsManagementView }));
const loadTeacherAssignmentsView = () =>
  import('./TeacherAssignmentsView').then((m) => ({ default: m.TeacherAssignmentsView }));
const loadCRAssignmentsView = () =>
  import('./CRAssignmentsView').then((m) => ({ default: m.CRAssignmentsView }));
const loadAttendanceOverviewView = () =>
  import('./AttendanceOverviewView').then((m) => ({ default: m.AttendanceOverviewView }));
const loadAssignmentsOverviewView = () =>
  import('./AssignmentsOverviewView').then((m) => ({ default: m.AssignmentsOverviewView }));
const loadSystemActivityLogsView = () =>
  import('./SystemActivityLogsView').then((m) => ({ default: m.SystemActivityLogsView }));
const loadSettingsSecurityView = () =>
  import('./SettingsSecurityView').then((m) => ({ default: m.SettingsSecurityView }));
const loadPanelAccessManagementView = () =>
  import('./PanelAccessManagementView').then((m) => ({ default: m.PanelAccessManagementView }));
const loadDangerZoneResetView = () =>
  import('./DangerZoneResetView').then((m) => ({ default: m.DangerZoneResetView }));
const loadAcademicCalendarView = () =>
  import('./AcademicCalendarView').then((m) => ({ default: m.AcademicCalendarView }));
const loadDeveloperProfileManager = () =>
  import('./DeveloperProfileManager').then((m) => ({
    default: m.DeveloperProfileManager,
  }));

const UserManagementView = lazy(loadUserManagementView);
const AcademicStructureView = lazy(loadAcademicStructureView);
const SubjectsManagementView = lazy(loadSubjectsManagementView);
const TeacherAssignmentsView = lazy(loadTeacherAssignmentsView);
const CRAssignmentsView = lazy(loadCRAssignmentsView);
const AttendanceOverviewView = lazy(loadAttendanceOverviewView);
const AssignmentsOverviewView = lazy(loadAssignmentsOverviewView);
const SystemActivityLogsView = lazy(loadSystemActivityLogsView);
const SettingsSecurityView = lazy(loadSettingsSecurityView);
const PanelAccessManagementView = lazy(loadPanelAccessManagementView);
const DangerZoneResetView = lazy(loadDangerZoneResetView);
const AcademicCalendarView = lazy(loadAcademicCalendarView);
const DeveloperProfileManager = lazy(loadDeveloperProfileManager);

function preloadAdminPortalModules(canAccessDangerZone: boolean): void {
  void loadUserManagementView().catch(() => {});
  void loadPanelAccessManagementView().catch(() => {});
  void loadAcademicStructureView().catch(() => {});
  void loadAcademicCalendarView().catch(() => {});
  void loadSubjectsManagementView().catch(() => {});
  void loadTeacherAssignmentsView().catch(() => {});
  void loadCRAssignmentsView().catch(() => {});
  void loadAttendanceOverviewView().catch(() => {});
  void loadAssignmentsOverviewView().catch(() => {});
  void loadDeveloperProfileManager().catch(() => {});
  void loadSystemActivityLogsView().catch(() => {});
  void loadSettingsSecurityView().catch(() => {});
  if (canAccessDangerZone) {
    void loadDangerZoneResetView().catch(() => {});
  }
}

const AdminTabLoadingFallback: React.FC = () => (
  <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl p-8 text-center shadow-xs">
    <p className="text-xs font-semibold text-[#806A56]">Loading admin module...</p>
  </div>
);
import {
  recordAuditLog,
  fetchAuditLogs,
  fetchRoleAuditLogs,
  type RoleAuditLogItem,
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
import {
  resolveSectionIdForRepresentative,
  revokeSectionGR,
} from '../../lib/academicStructureService';
import {
  readInstantAdminPortalSnapshot,
  saveInstantAdminPortalSnapshot,
  readPortalNavState,
  savePortalNavState,
} from '../../lib/instantHydrationCache';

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
  | 'developer-team'
  | 'logs'
  | 'settings'
  | 'danger-zone';

export const AdminLayout: React.FC<AdminLayoutProps> = ({ currentUser, onLogout }) => {
  const adminActorUid = currentUser.uid || currentUser.id;
  const canAccessDangerZone =
    currentUser.role === 'master_admin' && isAuthorizedMasterAdminActor(currentUser.email);
  const VALID_ADMIN_VIEWS = new Set<AdminViewType>([
    'dashboard',
    'users',
    'panel-access',
    'classes',
    'calendar',
    'subjects',
    'teachers',
    'crs',
    'grs',
    'attendance',
    'assignments',
    'developer-team',
    'logs',
    'settings',
    'danger-zone',
  ]);
  const isOnline = useOnlineStatus();
  const initialAdminNav = readPortalNavState(adminActorUid);
  const initialAdminSnapshot = readInstantAdminPortalSnapshot(adminActorUid);

  const [activeView, setActiveView] = useState<AdminViewType>(() => {
    const cachedView = initialAdminNav?.adminView as AdminViewType | undefined;
    if (cachedView && VALID_ADMIN_VIEWS.has(cachedView)) {
      if (cachedView === 'danger-zone') {
        return 'dashboard';
      }
      return cachedView;
    }
    return 'dashboard';
  });
  const [developerTeamTab, setDeveloperTeamTab] = useState<'lead_developer' | 'my_team'>(
    () => initialAdminNav?.developerTeamTab || 'lead_developer'
  );
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [isFirestoreDiagnosticsOpen, setIsFirestoreDiagnosticsOpen] = useState(false);
  const [users, setUsers] = useState<AdminUser[]>(() => {
    const live = getRegisteredUsers();
    if (live.length > INITIAL_USERS.length) return live;
    if (initialAdminSnapshot?.users?.length) return initialAdminSnapshot.users;
    return live;
  });
  const [auditLogs, setAuditLogs] = useState<AuditLogItem[]>(() =>
    initialAdminSnapshot?.auditLogs?.length ? initialAdminSnapshot.auditLogs : INITIAL_AUDIT_LOGS
  );
  const [isLoadingAuditLogs, setIsLoadingAuditLogs] = useState<boolean>(false);
  const [auditLogsError, setAuditLogsError] = useState<string | null>(null);
  const [auditLogsUpdatedAt, setAuditLogsUpdatedAt] = useState<number | null>(null);
  const [roleAuditLogs, setRoleAuditLogs] = useState<RoleAuditLogItem[]>([]);
  const [isLoadingRoleAuditLogs, setIsLoadingRoleAuditLogs] = useState<boolean>(false);
  const [roleAuditLogsError, setRoleAuditLogsError] = useState<string | null>(null);
  const [roleAuditLogsUpdatedAt, setRoleAuditLogsUpdatedAt] = useState<number | null>(null);
  const [roleAssignmentTargetUser, setRoleAssignmentTargetUser] = useState<AdminUser | null>(null);
  const [roleAssignmentTargetClass, setRoleAssignmentTargetClass] = useState<string | undefined>(undefined);
  const [selectedSubjectForTeacher, setSelectedSubjectForTeacher] = useState<string | null>(null);
  const [selectedClassForCR, setSelectedClassForCR] = useState<string | null>(null);
  const [globalSearch, setGlobalSearch] = useState('');
  const [profileDropdownOpen, setProfileDropdownOpen] = useState(false);
  const [isFirebaseSyncing, setIsFirebaseSyncing] = useState<boolean>(false);
  const [lastSyncTime, setLastSyncTime] = useState<string>('Live');
  const [settingsFocusSection, setSettingsFocusSection] = useState<'developer-profile' | 'team-members' | null>(null);
  const [settingsFocusTick, setSettingsFocusTick] = useState(0);

  const finder = React.useRef<HTMLDialogElement>(null);
  const searchInput = React.useRef<HTMLInputElement>(null);
  const main = React.useRef<HTMLElement>(null);
  const [userQuery, setUserQuery] = useState('');
  const openFinder = () => {
    setProfileDropdownOpen(false);
    setGlobalSearch('');
    finder.current?.showModal();
    searchInput.current?.focus();
  };
  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        openFinder();
      }
      if (event.key === 'Escape') {
        setMobileMenuOpen(false);
        setProfileDropdownOpen(false);
      }
    };
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  }, []);
  useEffect(() => { main.current?.scrollTo(0, 0); }, [activeView, userQuery]);

  const navigateToView = (view: AdminViewType, query = '') => {
    finder.current?.close();
    setGlobalSearch('');
    setMobileMenuOpen(false);
    setProfileDropdownOpen(false);
    startTransition(() => {
      setUserQuery(query);
      setActiveView(view);
    });
  };

  // Pre-warm all Admin sub-views immediately after mount so tab switching never shows a spinner
  useEffect(() => {
    if (activeView !== 'dashboard') {
      preloadAdminPortalModules(canAccessDangerZone);
      return;
    }
    const timer = window.setTimeout(() => {
      preloadAdminPortalModules(canAccessDangerZone);
    }, 120);
    return () => window.clearTimeout(timer);
  }, [activeView, canAccessDangerZone]);

  // Persist Master Admin navigation tab state in UID-scoped localStorage (danger-zone is never persisted)
  useEffect(() => {
    if (!adminActorUid) return;
    savePortalNavState(adminActorUid, {
      adminView: activeView === 'danger-zone' ? 'dashboard' : activeView,
      developerTeamTab,
    });
  }, [adminActorUid, activeView, developerTeamTab]);

  // Debounce-save Admin directory & audit snapshot per UID for faster tab transitions and repeat launches
  useEffect(() => {
    if (!adminActorUid) return;
    const timer = window.setTimeout(() => {
      saveInstantAdminPortalSnapshot({
        uid: adminActorUid,
        users,
        auditLogs,
      });
    }, 350);
    return () => window.clearTimeout(timer);
  }, [adminActorUid, users, auditLogs]);

  // Real-time synchronization of registered users from Firebase Firestore
  // Single live shared listener (avoids redundant initial getDocs full-collection double-scan)
  useEffect(() => {
    setIsFirebaseSyncing(true);

    const unsubscribe = subscribeToAllUsers((liveUsers) => {
      if (Array.isArray(liveUsers)) {
        setUsers(liveUsers);
        if (liveUsers.length > INITIAL_USERS.length) {
          syncAggregateStatsFromUsers(liveUsers).catch(() => {});
        }
        setLastSyncTime(new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }));
      }
      setIsFirebaseSyncing(false);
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

  const loadAuditLogs = async (maxLogs = 100, forceRefresh = false) => {
    setIsLoadingAuditLogs(true);
    setAuditLogsError(null);
    try {
      const logs = await fetchAuditLogs(maxLogs, { forceRefresh });
      setAuditLogs(logs);
      setAuditLogsUpdatedAt(Date.now());
    } catch (err: any) {
      setAuditLogsError(err?.message || 'Unable to load system audit logs.');
    } finally {
      setIsLoadingAuditLogs(false);
    }
  };

  const loadRoleAuditLogs = async (forceRefresh = false) => {
    setIsLoadingRoleAuditLogs(true);
    setRoleAuditLogsError(null);
    try {
      const logs = await fetchRoleAuditLogs(100, { forceRefresh });
      setRoleAuditLogs(logs);
      setRoleAuditLogsUpdatedAt(Date.now());
    } catch (err: any) {
      setRoleAuditLogsError(err?.message || 'Unable to load role history logs.');
    } finally {
      setIsLoadingRoleAuditLogs(false);
    }
  };

  // Keep Admin sync badge aligned with connectivity changes
  useEffect(() => {
    if (!isOnline) {
      setIsFirebaseSyncing(false);
      setLastSyncTime('Offline (Cached)');
    } else if (lastSyncTime === 'Offline (Cached)') {
      setLastSyncTime('Live');
    }
  }, [isOnline, lastSyncTime]);

  // On-demand bounded audit log fetch when Master Admin opens Dashboard or Audit Logs tab (zero live listeners)
  useEffect(() => {
    if (activeView !== 'dashboard' && activeView !== 'logs') return;
    if (!isOnline) {
      setIsLoadingAuditLogs(false);
      setAuditLogsError(null);
      return;
    }
    let cancelled = false;
    const maxLogs = activeView === 'dashboard' ? 6 : 100;
    setIsLoadingAuditLogs(true);
    setAuditLogsError(null);
    fetchAuditLogs(maxLogs)
      .then((logs) => {
        if (cancelled) return;
        setAuditLogs(logs);
        setAuditLogsUpdatedAt(Date.now());
      })
      .catch((err: any) => {
        if (!cancelled) {
          setAuditLogsError(err?.message || 'Unable to load system audit logs.');
        }
      })
      .finally(() => {
        if (!cancelled) {
          setIsLoadingAuditLogs(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [activeView, isOnline]);

  const handleRefreshFirebaseUsers = async () => {
    if (!isOnline) {
      setLastSyncTime('Offline (Cached)');
      return;
    }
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
    if (!res.success) throw new Error(res.error || 'Account deletion failed');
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
      const targetSectionId =
        targetUser.sectionId ||
        (await resolveSectionIdForRepresentative({
          uid: targetUser.uid || targetUser.id,
          email: targetUser.email,
          assignedClass: targetUser.assignedClass,
          repRole: 'gr',
        }));
      if (!targetSectionId) {
        throw new Error('Open CR & GR Representatives to revoke this section GR assignment.');
      }
      const res = await revokeSectionGR(targetSectionId, 'Revoked by Master Administrator');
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
    const result = await reconcileAllAccountsWithAuth(currentUser.email);
    if (!result.success) throw new Error(result.message);
    setUsers(getRegisteredUsers());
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
      grantCRAccess(currentUser.email, targetUser.email, assignedClass || '', targetUser.uid).then((res) => {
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

  const groups = [
    { title: 'Overview', items: [
      { id: 'dashboard', label: 'Dashboard', icon: LayoutDashboard, terms: 'home' },
      { id: 'attendance', label: 'Attendance', icon: CalendarCheck, terms: 'reports' },
      { id: 'assignments', label: 'Assignments', icon: CheckSquare, terms: 'tasks' },
    ] },
    { title: 'People & access', items: [
      { id: 'users', label: 'User Management', icon: Users, terms: 'students accounts verification' },
      { id: 'teachers', label: 'Teacher Assignments', icon: Briefcase, terms: 'faculty invitation' },
      { id: 'crs', label: 'CR & GR Representatives', icon: UserCheck, terms: 'class roles' },
      { id: 'panel-access', label: 'Panel Access', icon: Shield, terms: 'permissions' },
    ] },
    { title: 'Academics', items: [
      { id: 'classes', label: 'Classes & Sections', icon: Layers, terms: 'semester' },
      { id: 'subjects', label: 'Subjects', icon: BookOpen, terms: 'courses curriculum' },
      { id: 'calendar', label: 'Academic Calendar', icon: CalendarDays, terms: 'holidays dates' },
    ] },
    { title: 'System', items: [
      { id: 'developer-team', label: 'Developer & Team', icon: Code2, terms: 'members' },
      { id: 'logs', label: 'Activity Logs', icon: FileText, terms: 'audit history' },
      { id: 'settings', label: 'Settings & Security', icon: Settings, terms: 'password' },
    ] },
  ] as const;
  const current = activeView === 'grs' ? 'crs' : activeView;
  const pages = groups.flatMap(group => [...group.items]);
  const query = globalSearch.trim().toLowerCase();
  const results = pages.filter(page => (page.label + ' ' + page.terms).toLowerCase().includes(query));
  const accounts = query ? users.filter(u => String(u.status) !== 'deleted' &&
    [u.name, u.email, u.studentId].some(field => field?.toLowerCase().includes(query))).slice(0, 5) : [];
  const navigation = (
    <nav aria-label="Admin sections" className="flex-1 px-3 py-3 space-y-4">
      {groups.map(group => (
        <div key={group.title}>
          <h2 className="px-3 mb-1 text-[10px] uppercase tracking-widest font-bold text-[#D6A564]">{group.title}</h2>
          {group.items.map(({ id, label, icon: Icon }) => (
            <button key={id} aria-current={current === id ? 'page' : undefined}
              onClick={() => navigateToView(id)}
              className={`flex items-center gap-3 w-full rounded-xl px-3 min-h-11 lg:min-h-10 text-left text-[13px] font-semibold cursor-pointer ${current === id ? 'bg-[#493222] text-white ring-1 ring-white/15' : 'text-[#D5C2B4] hover:bg-[#342217] hover:text-white'}`}>
              <Icon className="w-4 h-4 shrink-0" />{label}
            </button>
          ))}
        </div>
      ))}
    </nav>
  );

  return (
    <div className="h-dvh overflow-hidden bg-[#F8F0E5] text-[#38271C] flex selection:bg-[#493222] selection:text-[#FFF9F1]">
      {/* 1. Desktop Left Sidebar (Dark Espresso-Brown) */}
      <aside className="hidden lg:flex overflow-y-auto w-68 bg-[#24170F] text-[#FFF9F1] flex-col shrink-0 border-r border-[#38251A] shadow-2xl">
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

        {navigation}

        <div className="px-3 pt-2 pb-2 border-t border-[#38251A] space-y-1">
          <button
            type="button"
            onClick={() => {
              setSettingsFocusSection('team-members');
              setSettingsFocusTick((t) => t + 1);
              setDeveloperTeamTab('my_team');
              navigateToView('developer-team');
            }}
            aria-label="Open Add Team Member Settings"
            className="w-full min-h-[40px] flex items-center gap-2.5 px-3.5 py-2 rounded-xl text-xs font-semibold text-[#E6D8C7] hover:bg-[#342217] hover:text-white transition-colors cursor-pointer"
          >
            <Users className="w-4 h-4 shrink-0 text-[#9CC399]" />
            <span className="truncate">My Team &amp; Add Members</span>
          </button>
          <button
            type="button"
            onClick={() => setIsFirestoreDiagnosticsOpen(true)}
            aria-label="Open Firestore Client Diagnostics"
            className="w-full min-h-[40px] flex items-center gap-2.5 px-3.5 py-2 rounded-xl text-xs font-semibold text-[#E6D8C7] hover:bg-[#342217] hover:text-white transition-colors cursor-pointer"
          >
            <Activity className="w-4 h-4 shrink-0 text-amber-300" />
            <span className="truncate">Firestore Diagnostics</span>
          </button>
        </div>

        {canAccessDangerZone && (
          <div className="px-3 pt-2.5 pb-2.5 border-t border-red-900/50 bg-[#1A0E0C]">
            <button
              type="button"
              onClick={() => navigateToView('danger-zone')}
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

            <button onClick={openFinder} aria-label="Search admin pages and users"
              className="flex items-center gap-2 min-h-10 px-3 rounded-xl border border-[#E6D8C7] bg-[#F8F0E5] text-xs text-[#493222] font-semibold cursor-pointer sm:w-full">
              <Search size={16} /><span className="sm:hidden">Search</span>
              <span className="hidden sm:inline">Find a page or user</span>
              <kbd className="ml-auto hidden lg:block text-[11px]">Ctrl K</kbd>
            </button>
            <dialog ref={finder} aria-label="Search admin pages and users"
              onClick={e => { if (e.target === e.currentTarget) finder.current?.close(); }}
              className="fixed m-auto w-[94vw] max-w-lg rounded-2xl shadow-2xl bg-[#FFFDF9] text-[#38271C] backdrop:bg-black/50">
              <div className="p-3">
                <div className="flex items-center gap-2 border-b border-[#E6D8C7] pb-2">
                  <Search size={18} />
                  <input ref={searchInput} type="search" aria-label="Find a page or user"
                    placeholder="Page, name, email or student ID" value={globalSearch}
                    onChange={e => setGlobalSearch(e.target.value)}
                    onKeyDown={e => {
                      if (e.key !== 'Enter' || !query) return;
                      if (results.length) navigateToView(results[0].id);
                      else navigateToView('users', accounts[0]?.email || query);
                    }}
                    className="flex-1 min-w-0 px-2 py-2 text-sm rounded-lg bg-transparent" />
                  <button className="p-2" aria-label="Close search" onClick={() => finder.current?.close()}><X size={18}/></button>
                </div>
                <div className="max-h-[54dvh] overflow-y-auto pt-1" key={query}>
                  {results.map(({id, icon: Icon, label}) => (
                    <button key={id} onClick={() => navigateToView(id)}
                      className="flex gap-3 items-center w-full p-3 hover:bg-[#F3E9DD] rounded-xl text-sm font-semibold">
                      <Icon size={16}/>{label}
                    </button>
                  ))}
                  {accounts.map(u => (
                    <button key={u.id} onClick={() => navigateToView('users', u.email || u.name)}
                      className="block text-left w-full p-3 hover:bg-[#F3E9DD] rounded-xl text-sm font-semibold">
                      {u.name} · {u.role}<span className="block text-xs truncate font-normal">{u.email}</span>
                    </button>
                  ))}
                  {query && <button onClick={() => navigateToView('users', query)}
                    className="w-full p-3 text-left text-sm font-bold hover:bg-[#F3E9DD] rounded-xl truncate">Search all users for “{query}”</button>}
                </div>
              </div>
            </dialog>
          </div>

          {/* Right: Profile Pill */}
          <div className="flex items-center gap-3">

            <ThemeToggle />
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
                      setSettingsFocusSection(null);
                      navigateToView('settings');
                    }}
                    className="w-full px-3.5 py-2 text-xs text-[#38271C] hover:bg-[#F3E9DD] flex items-center gap-2 cursor-pointer"
                  >
                    <Settings className="w-3.5 h-3.5" />
                    <span>Settings & Security</span>
                  </button>
                  <button
                    onClick={() => {
                      setSettingsFocusSection('developer-profile');
                      setSettingsFocusTick((t) => t + 1);
                      setDeveloperTeamTab('lead_developer');
                      navigateToView('developer-team');
                    }}
                    className="w-full px-3.5 py-2 text-xs text-[#38271C] hover:bg-[#F3E9DD] flex items-center gap-2 cursor-pointer"
                  >
                    <Code2 className="w-3.5 h-3.5" />
                    <span>Developer Profile</span>
                  </button>
                  <button
                    onClick={() => {
                      setSettingsFocusSection('team-members');
                      setSettingsFocusTick((t) => t + 1);
                      setDeveloperTeamTab('my_team');
                      navigateToView('developer-team');
                    }}
                    className="w-full px-3.5 py-2 text-xs text-[#38271C] hover:bg-[#F3E9DD] flex items-center gap-2 cursor-pointer"
                  >
                    <Users className="w-3.5 h-3.5" />
                    <span>Add Team Member</span>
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

        <OfflineBanner
          isOnline={isOnline}
          lastSyncedAt={initialAdminSnapshot?.savedAt ?? null}
          message="Showing cached user directory, audit logs & campus configuration."
        />

        {/* Content Canvas */}
        <main ref={main} data-section={current} className="admin-workspace flex-1 p-4 sm:p-6 lg:p-8 overflow-y-auto">
          {current !== 'dashboard' && (
            <div className="mb-3 flex items-center gap-2 text-xs text-[#806A56]">
              <button className="font-semibold hover:underline py-2 cursor-pointer" onClick={() => navigateToView('dashboard')}>Dashboard</button>
              <span aria-hidden="true">/</span>
              <strong>{groups.find(group => group.items.some(item => item.id === current))?.title ?? 'Danger Zone'}</strong>
              <button onClick={() => main.current?.scrollTo(0, 0)} className="sr-only focus:not-sr-only">Top of section</button>
            </div>
          )}
          {activeView === 'dashboard' && (
            <AdminDashboardOverview
              users={users}
              auditLogs={auditLogs}
              isLoadingAuditLogs={isLoadingAuditLogs}
              auditLogsUpdatedAt={auditLogsUpdatedAt}
              onRefreshAuditLogs={() => void loadAuditLogs(6, true)}
              viewer={currentUser}
              onNavigate={(v) => navigateToView(v as AdminViewType)}
            />
          )}

          {activeView !== 'dashboard' && (
            <Suspense fallback={<AdminTabLoadingFallback />}>
              {activeView === 'users' && (
                <UserManagementView
                  key={userQuery}
                  initialSearch={userQuery}
                  users={users}
                  viewer={currentUser}
                  onUpdateUser={handleUpdateUser}
                  onDeleteUserCompletely={handleDeleteUserCompletely}
                  onRevokeRole={handleRevokeRole}
                  onReconcileAll={handleReconcileAll}
                  onNavigateToTeacherAssignments={() => navigateToView('teachers')}
                  onNavigateToCRAssignments={() => navigateToView('crs')}
                  onNavigateToGRAssignments={() => navigateToView('grs')}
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
                  onNavigateToClasses={() => navigateToView('classes')}
                  onNavigateToTeacherAssignments={(subjId) => {
                    setSelectedSubjectForTeacher(subjId || null);
                    navigateToView('teachers');
                  }}
                />
              )}

              {activeView === 'teachers' && (
                <TeacherAssignmentsView
                  users={users}
                  adminEmail={currentUser.email}
                  initialSelectedSubjectId={selectedSubjectForTeacher}
                  onNavigateToSubjects={() => navigateToView('subjects')}
                />
              )}

              {(activeView === 'crs' || activeView === 'grs') && (
                <CRAssignmentsView
                  key={activeView === 'grs' ? 'admin-rep-view-gr' : 'admin-rep-view'}
                  representativeMode="unified"
                  initialRepresentativeTab={activeView === 'grs' ? 'gr' : 'cr'}
                  users={users}
                  viewer={currentUser}
                  adminEmail={currentUser.email}
                  initialSelectedClass={selectedClassForCR}
                  onNavigateToClasses={() => navigateToView('classes')}
                />
              )}

              {activeView === 'attendance' && <AttendanceOverviewView users={users} />}

              {activeView === 'assignments' && <AssignmentsOverviewView />}

              {activeView === 'developer-team' && (
                <div className="space-y-4 max-w-4xl">
                  <div>
                    <h1 className="text-xl sm:text-2xl font-bold text-[#38271C]">
                      Developer &amp; team
                    </h1>
                    <p className="text-xs text-[#806A56] mt-0.5">
                      Edit the developer profile and team shown across portals.
                    </p>
                  </div>
                  <DeveloperProfileManager
                    currentUser={currentUser}
                    initialTab={developerTeamTab}
                  />
                </div>
              )}

              {activeView === 'logs' && (
                <SystemActivityLogsView
                  logs={auditLogs}
                  isLoadingLogs={isLoadingAuditLogs}
                  logsError={auditLogsError}
                  logsUpdatedAt={auditLogsUpdatedAt}
                  onRefreshLogs={() => void loadAuditLogs(100, true)}
                  roleLogs={roleAuditLogs}
                  isLoadingRoleLogs={isLoadingRoleAuditLogs}
                  roleLogsError={roleAuditLogsError}
                  roleLogsUpdatedAt={roleAuditLogsUpdatedAt}
                  onLoadRoleLogs={(force) => void loadRoleAuditLogs(Boolean(force))}
                />
              )}

              {activeView === 'settings' && (
                <SettingsSecurityView
                  currentUser={currentUser}
                  focusSection={settingsFocusSection}
                  focusTick={settingsFocusTick}
                />
              )}

              {activeView === 'danger-zone' && canAccessDangerZone && (
                <DangerZoneResetView
                  viewer={currentUser}
                  onReturnToDashboard={() => navigateToView('dashboard')}
                />
              )}
            </Suspense>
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
          <aside className="relative overflow-y-auto w-80 max-w-[90vw] bg-[#24170F] text-[#FFF9F1] flex flex-col h-full z-10 shadow-2xl">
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

            {navigation}

            <div className="px-3 pt-2 pb-2 border-t border-[#38251A] space-y-1">
              <button
                type="button"
                onClick={() => {
                  setSettingsFocusSection('team-members');
                  setSettingsFocusTick((t) => t + 1);
                  setDeveloperTeamTab('my_team');
                  navigateToView('developer-team');
                }}
                aria-label="Open Add Team Member Settings"
                className="w-full min-h-[44px] flex items-center gap-2.5 px-3 py-2 rounded-xl text-xs font-semibold text-[#E6D8C7] hover:bg-[#342217] hover:text-white transition-colors cursor-pointer touch-manipulation"
              >
                <Users className="w-4 h-4 shrink-0 text-[#9CC399]" />
                <span className="truncate">My Team &amp; Add Members</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setMobileMenuOpen(false);
                  setIsFirestoreDiagnosticsOpen(true);
                }}
                aria-label="Open Firestore Client Diagnostics"
                className="w-full min-h-[44px] flex items-center gap-2.5 px-3 py-2 rounded-xl text-xs font-semibold text-[#E6D8C7] hover:bg-[#342217] hover:text-white transition-colors cursor-pointer touch-manipulation"
              >
                <Activity className="w-4 h-4 shrink-0 text-amber-300" />
                <span className="truncate">Firestore Diagnostics</span>
              </button>
            </div>

            {canAccessDangerZone && (
              <div className="px-3 pt-2.5 pb-2.5 border-t border-red-900/50 bg-[#1A0E0C]">
                <button
                  type="button"
                  onClick={() => {
                    navigateToView('danger-zone');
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

      {/* Read-only Current Session Firestore Client Diagnostics Panel */}
      {isFirestoreDiagnosticsOpen && (
        <Suspense fallback={null}>
          <FirestoreClientDiagnosticsModal
            isOpen={isFirestoreDiagnosticsOpen}
            onClose={() => setIsFirestoreDiagnosticsOpen(false)}
            portalLabel="Master Admin Portal"
          />
        </Suspense>
      )}
    </div>
  );
};
