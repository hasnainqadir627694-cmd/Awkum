import React from 'react';
import {
  LayoutDashboard,
  CalendarCheck,
  Calendar,
  Users,
  History,
  BarChart3,
  FileSpreadsheet,
  BellRing,
  User,
  UserCheck,
  GraduationCap,
  ShieldCheck,
  ChevronRight,
  Activity,
  Code2,
  LogOut,
} from 'lucide-react';
import { AdminUser, isUserCR, isUserGR, RepresentativeRoleType } from '../../data/adminData';
import { AwkumEmblem } from '../common/AwkumLogo';
import { UserAvatar } from '../common/UserAvatar';
import type { CRTabType } from './CRLayout';

export interface CRDesktopSidebarProps {
  activeTab: CRTabType;
  onSelectTab: (tab: CRTabType) => void;
  currentUser: AdminUser;
  assignedClass: string;
  rosterCount: number;
  sessionsCount: number;
  isTodayAttendanceFinalized: boolean;
  representativeMode?: RepresentativeRoleType;
  onReturnToStudentPortal: () => void;
  onOpenAssignAssistant?: () => void;
  onOpenFirestoreDiagnostics?: () => void;
  onLogout: () => void;
}

interface SidebarNavItem {
  id: CRTabType;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
  badge?: {
    text: string;
    tone: 'sage' | 'neutral';
  };
}

export const CRDesktopSidebar: React.FC<CRDesktopSidebarProps> = ({
  activeTab,
  onSelectTab,
  currentUser,
  assignedClass,
  rosterCount,
  sessionsCount,
  isTodayAttendanceFinalized,
  representativeMode,
  onReturnToStudentPortal,
  onOpenAssignAssistant,
  onOpenFirestoreDiagnostics,
  onLogout,
}) => {
  const isGR =
    representativeMode === 'gr' ||
    (!representativeMode && isUserGR(currentUser) && !isUserCR(currentUser));
  const repShort = isGR ? 'GR' : 'CR';
  const groupLabel = isGR ? 'Girls' : 'Boys';
  const identitySubtitle = currentUser.studentId || currentUser.email || currentUser.id;

  const operationsItems: SidebarNavItem[] = [
    {
      id: 'dashboard',
      label: 'Dashboard Overview',
      icon: LayoutDashboard,
    },
    {
      id: 'attendance',
      label: 'Mark Attendance',
      icon: CalendarCheck,
      badge: assignedClass
        ? isTodayAttendanceFinalized
          ? { text: 'Done', tone: 'sage' }
          : { text: 'Pending', tone: 'neutral' }
        : undefined,
    },
    {
      id: 'schedule',
      label: 'Weekly Schedule',
      icon: Calendar,
    },
    {
      id: 'students',
      label: `${groupLabel} Roster`,
      icon: Users,
      badge: rosterCount > 0 ? { text: String(rosterCount), tone: 'neutral' } : undefined,
    },
    {
      id: 'history',
      label: 'Attendance History',
      icon: History,
      badge: sessionsCount > 0 ? { text: String(sessionsCount), tone: 'neutral' } : undefined,
    },
  ];

  const reportsAndCommsItems: SidebarNavItem[] = [
    {
      id: 'weekly',
      label: 'Weekly Report',
      icon: BarChart3,
    },
    {
      id: 'monthly',
      label: 'Monthly Report',
      icon: FileSpreadsheet,
    },
    {
      id: 'notify',
      label: 'Notify Teacher',
      icon: BellRing,
    },
  ];

  const accountItems: SidebarNavItem[] = [
    {
      id: 'profile',
      label: `${repShort} Profile & Governance`,
      icon: User,
    },
    {
      id: 'about-developer',
      label: 'About Developer',
      icon: Code2,
    },
  ];

  const renderNavItem = (item: SidebarNavItem) => {
    const Icon = item.icon;
    const isActive = activeTab === item.id;

    return (
      <button
        key={item.id}
        type="button"
        onClick={() => onSelectTab(item.id)}
        aria-current={isActive ? 'page' : undefined}
        className={`w-full flex items-center justify-between px-3 py-2.5 rounded-xl text-left transition-all cursor-pointer group ${
          isActive
            ? 'bg-linear-to-r from-[#38271C] to-[#684533] text-[#FFF9F1] font-bold shadow-md shadow-[#493222]/15'
            : 'text-[#493222] hover:bg-[#F8F0E5] font-medium'
        }`}
      >
        <div className="flex items-center gap-3 min-w-0">
          <Icon
            className={`w-4 h-4 shrink-0 transition-transform ${
              isActive
                ? 'text-[#FFF9F1] stroke-[2.2]'
                : 'text-[#806A56] group-hover:text-[#493222] stroke-[1.8]'
            }`}
          />
          <span className="text-xs leading-tight truncate">{item.label}</span>
        </div>

        {item.badge && (
          <span
            className={`px-2 py-0.5 text-[10px] font-bold rounded-full tabular-nums shrink-0 ml-2 ${
              isActive
                ? 'bg-[#FFF9F1]/20 text-[#FFF9F1]'
                : item.badge.tone === 'sage'
                  ? 'bg-[#EAF2E9] text-[#668064]'
                  : 'bg-[#EFE3D3] text-[#7B6756]'
            }`}
          >
            {item.badge.text}
          </span>
        )}
      </button>
    );
  };

  return (
    <aside
      aria-label={isGR ? 'GR Portal Desktop Navigation' : 'CR Desktop Navigation'}
      className="w-60 lg:w-68 xl:w-72 shrink-0 bg-[#FFFDF9] border-r border-[#E6D8C7] flex flex-col h-dvh sticky top-0 select-none z-30 shadow-2xs"
    >
      {/* Brand Header */}
      <div className="p-5 border-b border-[#E6D8C7] bg-[#F8F0E5]/70">
        <div className="flex items-center gap-3">
          <AwkumEmblem size={40} className="shrink-0 drop-shadow-xs" />
          <div className="flex flex-col min-w-0">
            <span className="font-serif font-bold text-base tracking-wide text-[#38271C] leading-snug">
              AWKUM ClassHub
            </span>
            <span className="text-[11px] font-semibold text-[#806A56] tracking-wide flex items-center gap-1.5">
              <span>{isGR ? 'GR Portal' : 'CR Panel'}</span>
              <span className="w-1.5 h-1.5 rounded-full bg-[#668064]" />
              <span className="text-[10px] text-[#668064] font-bold truncate">
                {groupLabel} Track
              </span>
            </span>
          </div>
        </div>
      </div>

      {/* Representative Quick Profile Tile */}
      <div className="p-3.5 mx-3 my-3 bg-[#F8F0E5] border border-[#E6D8C7] rounded-2xl">
        <button
          type="button"
          onClick={() => onSelectTab('profile')}
          className="w-full flex items-center gap-3 text-left cursor-pointer group"
          title={`View ${repShort} Profile`}
        >
          <div className="relative shrink-0">
            <UserAvatar
              name={currentUser.name}
              target={{
                uid: currentUser.uid,
                id: currentUser.id,
                email: currentUser.email,
                assignedClass: currentUser.assignedClass || assignedClass,
                profileImage: currentUser.profileImage ?? null,
              }}
              viewer={currentUser}
              portalContext="cr_portal"
              fallbackAvatarUrl={currentUser.avatarUrl}
              size="md"
              tone="dark"
              className="w-11 h-11 border-2 border-[#493222] shadow-xs"
            />
            <span
              className="absolute -bottom-0.5 -right-0.5 p-0.5 bg-[#668064] text-white rounded-full ring-2 ring-[#FFFDF9]"
              aria-hidden="true"
            >
              <ShieldCheck className="w-2.5 h-2.5" />
            </span>
          </div>

          <div className="flex flex-col min-w-0 pr-1">
            <span className="font-bold text-xs text-[#38271C] truncate leading-tight group-hover:underline">
              {currentUser.name}
            </span>
            <span className="text-[10px] font-mono text-[#806A56] truncate mt-0.5">
              {identitySubtitle}
            </span>
            <div className="flex items-center gap-1.5 mt-1 min-w-0">
              <span className="text-[9px] font-extrabold px-1.5 py-0.5 rounded-md bg-[#FFFDF9] border border-[#E6D8C7] text-[#493222] truncate">
                {assignedClass || 'Assigned Section'}
              </span>
              <span className="text-[9px] font-extrabold px-1.5 py-0.5 rounded-md bg-[#493222] text-[#FFF9F1] shrink-0">
                Active {repShort}
              </span>
            </div>
          </div>
        </button>
      </div>

      {/* Dual-Experience Workspace Switch Button */}
      <div className="px-3 pb-2">
        <button
          type="button"
          onClick={onReturnToStudentPortal}
          className="w-full flex items-center justify-between p-2.5 bg-gradient-to-r from-[#493222] to-[#38271C] text-[#FFF9F1] rounded-xl hover:shadow-md transition-all group cursor-pointer border border-[#38271C] active:scale-[0.98]"
          title="Switch to Student Portal"
        >
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-7 h-7 rounded-lg bg-white/10 flex items-center justify-center shrink-0">
              <GraduationCap className="w-4 h-4 text-amber-300" />
            </div>
            <div className="text-left leading-tight min-w-0">
              <span className="text-[11px] font-extrabold uppercase tracking-wide block text-amber-200">
                Student Portal
              </span>
              <span className="text-[9px] text-[#E6D8C7] truncate block">
                Subjects, tasks &amp; grades
              </span>
            </div>
          </div>
          <ChevronRight className="w-4 h-4 text-[#E6D8C7] group-hover:translate-x-0.5 transition-transform shrink-0" />
        </button>
      </div>

      {/* Scrollable Navigation Sections */}
      <nav
        aria-label={`${repShort} Workspace Sections`}
        className="px-3 flex-1 overflow-y-auto space-y-4 py-1"
      >
        <div>
          <span className="px-3 text-[10px] font-extrabold uppercase tracking-wider text-[#806A56] block mb-1">
            {repShort} Operations
          </span>
          <div className="space-y-0.5">
            {operationsItems.map(renderNavItem)}
            {onOpenAssignAssistant && (
              <button
                type="button"
                onClick={onOpenAssignAssistant}
                className="w-full flex items-center justify-between px-3 py-2.5 rounded-xl text-left text-[#38271C] hover:bg-[#EAF2E9]/70 font-medium transition-all cursor-pointer group"
              >
                <div className="flex items-center gap-3 min-w-0">
                  <UserCheck className="w-4 h-4 shrink-0 text-[#668064]" />
                  <span className="text-xs leading-tight truncate">Assign Assistant</span>
                </div>
                <ChevronRight className="w-3.5 h-3.5 text-[#806A56] shrink-0" />
              </button>
            )}
          </div>
        </div>

        <div>
          <span className="px-3 text-[10px] font-extrabold uppercase tracking-wider text-[#806A56] block mb-1">
            Reports &amp; Alerts
          </span>
          <div className="space-y-0.5">{reportsAndCommsItems.map(renderNavItem)}</div>
        </div>

        <div>
          <span className="px-3 text-[10px] font-extrabold uppercase tracking-wider text-[#806A56] block mb-1">
            Account &amp; Governance
          </span>
          <div className="space-y-0.5">
            {accountItems.map(renderNavItem)}
            {onOpenFirestoreDiagnostics && (
              <button
                type="button"
                onClick={onOpenFirestoreDiagnostics}
                aria-label="Open Firestore Client Diagnostics"
                className="w-full flex items-center justify-between px-3 py-2.5 rounded-xl text-left text-[#493222] hover:bg-[#F8F0E5] font-medium transition-all cursor-pointer"
              >
                <div className="flex items-center gap-3 min-w-0">
                  <Activity className="w-4 h-4 shrink-0 text-[#806A56]" />
                  <span className="text-xs leading-tight truncate">Firestore Diagnostics</span>
                </div>
              </button>
            )}
          </div>
        </div>
      </nav>

      {/* Bottom Sign Out & Institutional Footer */}
      <div className="p-3 border-t border-[#E6D8C7] space-y-2 bg-[#F8F0E5]/40">
        <button
          type="button"
          onClick={onLogout}
          className="w-full flex items-center gap-3 px-3 py-2.5 rounded-xl text-xs font-bold text-[#C84B31] hover:bg-[#FDE8E4] transition-colors cursor-pointer"
        >
          <LogOut className="w-4 h-4 shrink-0" />
          <span>Sign Out</span>
        </button>
        <div className="pt-1 border-t border-[#E6D8C7]/70 text-center">
          <span className="text-[10px] text-[#806A56] block truncate">
            AWKUM Garden Campus · {repShort} Portal
          </span>
        </div>
      </div>
    </aside>
  );
};
