import React from 'react';
import {
  Home,
  Calendar,
  BookOpen,
  ClipboardCheck,
  BarChart2,
  User,
  LogOut,
  Shield,
  ShieldCheck,
  ChevronRight,
  Activity,
  Code2,
} from 'lucide-react';
import { AwkumEmblem } from './AwkumLogo';
import { StudentProfile } from '../../data/portalData';
import { AdminUser } from '../../data/adminData';
import { TabType } from './BottomNav';
import { UserAvatar } from './UserAvatar';
import {
  AttendanceAssistantTaskDoc,
  isAttendanceAssistantTaskEffectivelyActive,
} from '../../lib/smartAttendancePolicy';

interface StudentDesktopSidebarProps {
  activeTab: TabType;
  onChangeTab: (tab: TabType) => void;
  student: StudentProfile;
  viewer?: AdminUser | null;
  pendingAssignmentsCount: number;
  showProfile: boolean;
  onOpenProfile: () => void;
  isCR?: boolean;
  isGR?: boolean;
  assignedClass?: string;
  onOpenCRPanel?: () => void;
  activeAssistantTask?: AttendanceAssistantTaskDoc | null;
  showAttendanceAssistant?: boolean;
  onOpenAttendanceAssistant?: () => void;
  showAboutDeveloper?: boolean;
  onOpenAboutDeveloper?: () => void;
  onOpenFirestoreDiagnostics?: () => void;
  onLogout: () => void;
}

export const StudentDesktopSidebar: React.FC<StudentDesktopSidebarProps> = ({
  activeTab,
  onChangeTab,
  student,
  viewer,
  pendingAssignmentsCount,
  showProfile,
  onOpenProfile,
  isCR = false,
  isGR = false,
  assignedClass,
  onOpenCRPanel,
  activeAssistantTask = null,
  showAttendanceAssistant = false,
  onOpenAttendanceAssistant,
  showAboutDeveloper = false,
  onOpenAboutDeveloper,
  onOpenFirestoreDiagnostics,
  onLogout,
}) => {
  const hasRepAccess = Boolean(isCR || isGR);
  const repShort = isGR && !isCR ? 'GR' : 'CR';
  const repFull = isGR && !isCR ? 'Girl Representative' : 'Class Representative';
  const ownerViewer: Partial<AdminUser> = viewer || {
    uid: student.uid,
    id: student.id,
    email: student.email,
    name: student.name,
    role: isGR && !isCR ? 'gr' : isCR ? 'cr' : 'student',
    status: 'active',
  };
  const navItems = [
    {
      id: 'home' as TabType,
      label: 'Dashboard',
      description: 'Overview & Today',
      icon: Home,
    },
    {
      id: 'schedule' as TabType,
      label: 'Weekly Timetable',
      description: 'Classes & Reminders',
      icon: Calendar,
    },
    {
      id: 'classes' as TabType,
      label: 'My Classes',
      description: 'Subjects & Materials',
      icon: BookOpen,
    },
    {
      id: 'assignments' as TabType,
      label: 'Assignments & Tasks',
      description: 'Submissions & Grades',
      icon: ClipboardCheck,
      badge: pendingAssignmentsCount,
      badgeColor: 'bg-[#C84B31] text-white',
    },
    {
      id: 'progress' as TabType,
      label: 'Attendance & Progress',
      description: 'Daily Presence & Trends',
      icon: BarChart2,
    },
  ];

  const cleanFullName =
    student.name && !student.name.includes('@')
      ? student.name
      : student.email
      ? student.email.split('@')[0].replace(/[._-]/g, ' ').replace(/\d+/g, '').trim().replace(/\b\w/g, (c) => c.toUpperCase())
      : 'Student';

  return (
    <aside className="w-60 lg:w-68 xl:w-72 shrink-0 bg-[#FFFDF9] border-r border-[#E6D8C7] flex flex-col h-dvh sticky top-0 select-none z-30 shadow-2xs">
      {/* Brand Header */}
      <div className="p-5 border-b border-[#E6D8C7] bg-[#F8F0E5]/70">
        <div className="flex items-center gap-3">
          <AwkumEmblem size={40} className="shrink-0 drop-shadow-xs" />
          <div className="flex flex-col min-w-0">
            <span className="font-serif font-bold text-base tracking-wide text-[#38271C] leading-snug">
              AWKUM ClassHub
            </span>
            <span className="text-[11px] font-semibold text-[#806A56] tracking-wide flex items-center gap-1.5">
              <span>Student Portal</span>
              <span className="w-1.5 h-1.5 rounded-full bg-[#668064]" />
              <span className="text-[10px] text-[#668064] font-bold">Fall 2026</span>
            </span>
          </div>
        </div>
      </div>

      {/* Student Profile Quick Tile */}
      <div className="p-4 mx-3 my-3 bg-[#F8F0E5] border border-[#E6D8C7] rounded-2xl">
        <div className="flex items-center gap-3">
          <div className="relative shrink-0">
            <UserAvatar
              name={cleanFullName}
              target={{
                uid: student.uid || ownerViewer.uid,
                id: student.id,
                email: student.email,
                profileImage: student.profileImage ?? null,
              }}
              viewer={ownerViewer}
              portalContext="student_portal"
              fallbackAvatarUrl={student.avatarUrl}
              size="md"
              tone="dark"
              className="w-11 h-11 border-2 border-[#493222] shadow-xs"
            />
            <span className="absolute -bottom-0.5 -right-0.5 p-0.5 bg-[#668064] text-white rounded-full ring-2 ring-[#FFFDF9]">
              <ShieldCheck className="w-2.5 h-2.5" />
            </span>
          </div>

          <div className="flex flex-col min-w-0 pr-1">
            <span className="font-bold text-xs text-[#38271C] truncate leading-tight">
              {cleanFullName}
            </span>
            <span className="text-[10px] font-mono text-[#806A56] truncate mt-0.5">
              {student.id}
            </span>
            <div className="flex items-center gap-1.5 mt-1">
              <span className="text-[9px] font-extrabold px-1.5 py-0.5 rounded-md bg-[#FFFDF9] border border-[#E6D8C7] text-[#493222]">
                {[student.program, student.section].filter(Boolean).join(' · ')}
              </span>
              {hasRepAccess && (
                <span className="text-[9px] font-extrabold px-1.5 py-0.5 rounded-md bg-[#493222] text-[#FFF9F1]">
                  {repShort}
                </span>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* Representative Workspace Switch Button (When CR or GR access is active) */}
      {hasRepAccess && onOpenCRPanel && (
        <div className="px-3 pb-2">
          <button
            type="button"
            onClick={onOpenCRPanel}
            className="w-full flex items-center justify-between p-2.5 bg-gradient-to-r from-[#493222] to-[#38271C] text-[#FFF9F1] rounded-xl hover:shadow-md transition-all group cursor-pointer border border-[#38271C] active:scale-[0.98]"
            title={isGR && !isCR ? 'Switch to GR Portal' : `Switch to ${repFull} Workspace`}
          >
            <div className="flex items-center gap-2.5 min-w-0">
              <div className="w-7 h-7 rounded-lg bg-white/10 flex items-center justify-center shrink-0">
                <Shield className="w-4 h-4 text-amber-300" />
              </div>
              <div className="text-left leading-tight min-w-0">
                <span className="text-[11px] font-extrabold uppercase tracking-wide block text-amber-200">
                  {isGR && !isCR ? 'GR Portal' : `${repShort} Workspace`}
                </span>
                <span className="text-[9px] text-[#E6D8C7] truncate block">
                  {isGR && !isCR ? 'Girls Attendance & Timetable' : 'Attendance & Timetable'}
                </span>
              </div>
            </div>
            <ChevronRight className="w-4 h-4 text-[#E6D8C7] group-hover:translate-x-0.5 transition-transform shrink-0" />
          </button>
        </div>
      )}

      {/* Navigation Links */}
      <div className="px-3 flex-1 overflow-y-auto space-y-1 py-1">
        <span className="px-3 text-[10px] font-extrabold uppercase tracking-wider text-[#806A56] block mb-1">
          Academic Navigation
        </span>

        {navItems.map((item) => {
          const Icon = item.icon;
          const isActive =
            !showProfile &&
            !showAboutDeveloper &&
            !showAttendanceAssistant &&
            activeTab === item.id;

          return (
            <button
              key={item.id}
              aria-current={isActive ? 'page' : undefined}
              type="button"
              onClick={() => onChangeTab(item.id)}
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
                <div className="flex flex-col min-w-0 leading-tight">
                  <span className={`text-xs truncate ${isActive ? 'text-[#FFF9F1]' : 'text-[#38271C]'}`}>
                    {item.label}
                  </span>
                  <span
                    className={`text-[10px] truncate ${
                      isActive ? 'text-[#E6D8C7]' : 'text-[#806A56]'
                    }`}
                  >
                    {item.description}
                  </span>
                </div>
              </div>

              {item.badge !== undefined && item.badge > 0 && (
                <span
                  className={`text-[10px] font-mono font-bold px-2 py-0.5 rounded-full shrink-0 shadow-2xs ${
                    isActive ? 'bg-white text-[#C84B31]' : item.badgeColor
                  }`}
                >
                  {item.badge}
                </span>
              )}
            </button>
          );
        })}

        {activeAssistantTask &&
          isAttendanceAssistantTaskEffectivelyActive(activeAssistantTask) &&
          onOpenAttendanceAssistant && (
            <button
              type="button"
              onClick={onOpenAttendanceAssistant}
              className={`w-full min-h-[44px] flex items-center justify-between px-3 py-2.5 rounded-xl text-left transition-all cursor-pointer border ${
                showAttendanceAssistant
                  ? 'bg-[#668064] text-[#FFF9F1] border-[#668064] font-bold shadow-xs'
                  : 'bg-[#EAF2E9] hover:bg-[#DCE9DA] text-[#38271C] border-[#668064]/40 font-bold'
              }`}
              aria-label="Attendance Assistant"
            >
              <div className="flex items-center gap-3 min-w-0">
                <ClipboardCheck
                  className={`w-4 h-4 shrink-0 ${
                    showAttendanceAssistant ? 'text-[#FFF9F1]' : 'text-[#668064]'
                  }`}
                />
                <div className="flex flex-col min-w-0 leading-tight">
                  <span
                    className={`text-xs truncate ${
                      showAttendanceAssistant ? 'text-[#FFF9F1]' : 'text-[#38271C]'
                    }`}
                  >
                    Attendance Assistant
                  </span>
                  <span
                    className={`text-[10px] truncate ${
                      showAttendanceAssistant ? 'text-[#EAF2E9]' : 'text-[#4A6148]'
                    }`}
                  >
                    {activeAssistantTask.assignedClass || activeAssistantTask.classId} · Temporary
                  </span>
                </div>
              </div>
              <span
                className={`text-[10px] font-bold px-2 py-0.5 rounded-full shrink-0 ${
                  showAttendanceAssistant
                    ? 'bg-[#FFF9F1] text-[#38271C]'
                    : 'bg-[#668064] text-[#FFF9F1]'
                }`}
              >
                Active
              </span>
            </button>
          )}

        <div className="pt-2 space-y-1">
          <span className="px-3 text-[10px] font-extrabold uppercase tracking-wider text-[#806A56] block mb-1">
            Account &amp; Profile
          </span>

          {/* Student Profile / Settings */}
          <button
            type="button"
            onClick={onOpenProfile}
            className={`w-full flex items-center justify-between px-3 py-2.5 rounded-xl text-left transition-all cursor-pointer group ${
              showProfile
                ? 'bg-linear-to-r from-[#38271C] to-[#684533] text-[#FFF9F1] font-bold shadow-md shadow-[#493222]/15'
                : 'text-[#493222] hover:bg-[#F8F0E5] font-medium'
            }`}
          >
            <div className="flex items-center gap-3 min-w-0">
              <User
                className={`w-4 h-4 shrink-0 transition-transform ${
                  showProfile
                    ? 'text-[#FFF9F1] stroke-[2.2]'
                    : 'text-[#806A56] group-hover:text-[#493222] stroke-[1.8]'
                }`}
              />
              <div className="flex flex-col min-w-0 leading-tight">
                <span className={`text-xs truncate ${showProfile ? 'text-[#FFF9F1]' : 'text-[#38271C]'}`}>
                  My Profile & Settings
                </span>
                <span
                  className={`text-[10px] truncate ${
                    showProfile ? 'text-[#E6D8C7]' : 'text-[#806A56]'
                  }`}
                >
                  Records & Preferences
                </span>
              </div>
            </div>
          </button>

          {/* About Developer */}
          {onOpenAboutDeveloper && (
            <button
              type="button"
              onClick={onOpenAboutDeveloper}
              className={`w-full min-h-[44px] flex items-center justify-between px-3 py-2.5 rounded-xl text-left transition-all cursor-pointer group ${
                showAboutDeveloper
                  ? 'bg-linear-to-r from-[#38271C] to-[#684533] text-[#FFF9F1] font-bold shadow-md shadow-[#493222]/15'
                  : 'text-[#493222] hover:bg-[#F8F0E5] font-medium'
              }`}
            >
              <div className="flex items-center gap-3 min-w-0">
                <Code2
                  className={`w-4 h-4 shrink-0 transition-transform ${
                    showAboutDeveloper
                      ? 'text-[#FFF9F1] stroke-[2.2]'
                      : 'text-[#806A56] group-hover:text-[#493222] stroke-[1.8]'
                  }`}
                />
                <div className="flex flex-col min-w-0 leading-tight">
                  <span
                    className={`text-xs truncate ${showAboutDeveloper ? 'text-[#FFF9F1]' : 'text-[#38271C]'}`}
                  >
                    About Developer
                  </span>
                  <span
                    className={`text-[10px] truncate ${
                      showAboutDeveloper ? 'text-[#E6D8C7]' : 'text-[#806A56]'
                    }`}
                  >
                    Creator &amp; Portfolio
                  </span>
                </div>
              </div>
            </button>
          )}
        </div>
      </div>

      {/* Footer / University Info & Sign Out */}
      <div className="p-3 border-t border-[#E6D8C7] bg-[#F8F0E5]/50 space-y-2">
        <div className="px-2 text-[10px] text-[#806A56] leading-relaxed">
          <span className="font-semibold text-[#38271C] block">Abdul Wali Khan University</span>
          <span>Garden Campus, Mardan · KP</span>
        </div>

        {onOpenFirestoreDiagnostics && (
          <button
            type="button"
            onClick={onOpenFirestoreDiagnostics}
            className="w-full flex items-center justify-center gap-2 px-3 py-2 text-xs font-semibold text-[#38271C] bg-[#FFF9F1] hover:bg-[#EFE3D3] rounded-xl border border-[#E6D8C7] transition-colors cursor-pointer"
          >
            <Activity className="w-3.5 h-3.5 text-[#493222]" />
            <span>Firestore Diagnostics</span>
          </button>
        )}

        <button
          type="button"
          onClick={onLogout}
          className="w-full flex items-center justify-center gap-2 px-3 py-2 text-xs font-bold text-[#C84B31] hover:bg-[#FDE8E4] rounded-xl border border-[#E6D8C7] hover:border-[#C84B31]/30 transition-colors cursor-pointer"
        >
          <LogOut className="w-3.5 h-3.5" />
          <span>Sign Out</span>
        </button>
      </div>
    </aside>
  );
};
