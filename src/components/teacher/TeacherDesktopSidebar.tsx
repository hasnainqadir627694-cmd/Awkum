import React from 'react';
import {
  LayoutDashboard,
  CalendarDays,
  Users,
  FileText,
  ClipboardList,
  BookPlus,
  User,
  LogOut,
  Check,
  Activity,
  Code2,
  ShieldCheck,
} from 'lucide-react';
import { AdminUser, SubjectConfig, SubjectTeacherAssignment } from '../../data/adminData';
import { AwkumEmblem } from '../common/AwkumLogo';
import { UserAvatar } from '../common/UserAvatar';
import { formatTeacherClassSectionBadge } from '../../lib/multiSubjectTeachingPolicy';
import type { TeacherTabType } from './TeacherLayout';

export interface TeacherDesktopSidebarProps {
  activeTab: TeacherTabType;
  onNavigateTab: (tab: TeacherTabType) => void;
  currentUser: AdminUser;
  effectiveTeacherUser: AdminUser;
  effectiveProfileImage: AdminUser['profileImage'];
  activeSubjects: SubjectConfig[];
  activeAssignments: SubjectTeacherAssignment[];
  selectedAssignment: SubjectTeacherAssignment;
  onSwitchSubject: (assignmentId: string) => void;
  rosterCount: number;
  documentsCount: number;
  assignmentsCount: number;
  onOpenFirestoreDiagnostics: () => void;
  onLogout: () => void;
}

export const TeacherDesktopSidebar: React.FC<TeacherDesktopSidebarProps> = ({
  activeTab,
  onNavigateTab,
  currentUser,
  effectiveTeacherUser,
  effectiveProfileImage,
  activeSubjects,
  activeAssignments,
  selectedAssignment,
  onSwitchSubject,
  rosterCount,
  documentsCount,
  assignmentsCount,
  onOpenFirestoreDiagnostics,
  onLogout,
}) => {
  const cleanName =
    currentUser.name && !currentUser.name.includes('@')
      ? currentUser.name
      : currentUser.email
        ? currentUser.email
            .split('@')[0]
            .replace(/[._-]/g, ' ')
            .replace(/\d+/g, '')
            .trim()
            .replace(/\b\w/g, (c) => c.toUpperCase())
        : 'Faculty Member';

  const navItems: Array<{
    id: TeacherTabType;
    label: string;
    icon: React.ComponentType<{ className?: string }>;
    badge?: number;
  }> = [
    { id: 'dashboard', label: 'Dashboard', icon: LayoutDashboard },
    { id: 'today-classes', label: "Today's Classes", icon: CalendarDays },
    { id: 'students', label: 'Students Roster', icon: Users, badge: rosterCount },
    { id: 'documents', label: 'Documents Library', icon: FileText, badge: documentsCount },
    { id: 'assignments', label: 'Tasks & Grading', icon: ClipboardList, badge: assignmentsCount },
  ];

  const accountItems: Array<{
    id: TeacherTabType;
    label: string;
    icon: React.ComponentType<{ className?: string }>;
  }> = [
    { id: 'profile', label: 'Faculty Profile', icon: User },
    { id: 'about-developer', label: 'About Developer', icon: Code2 },
  ];

  return (
    <aside
      aria-label="Teacher Portal Desktop Navigation"
      className="w-60 lg:w-68 xl:w-72 shrink-0 bg-[#FFFDF9] border-r border-[#E6D8C7] flex flex-col h-screen sticky top-0 select-none z-30 shadow-2xs"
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
              <span>Teacher Portal</span>
              <span className="w-1.5 h-1.5 rounded-full bg-[#668064]" />
              <span className="text-[10px] text-[#668064] font-bold">Faculty</span>
            </span>
          </div>
        </div>
      </div>

      {/* Faculty Quick Profile Tile */}
      <div className="p-3.5 mx-3 my-3 bg-[#F8F0E5] border border-[#E6D8C7] rounded-2xl">
        <button
          type="button"
          onClick={() => onNavigateTab('profile')}
          className="w-full flex items-center gap-3 text-left cursor-pointer group"
          title="View Teacher Profile"
        >
          <div className="relative shrink-0">
            <UserAvatar
              name={currentUser.name || 'Teacher'}
              target={{
                uid: currentUser.uid,
                id: currentUser.id,
                email: currentUser.email,
                role: 'teacher',
                roles: currentUser.roles,
                teacherStatus: currentUser.teacherStatus,
                assignedClass: currentUser.assignedClass,
                profileImage: effectiveProfileImage,
              }}
              viewer={effectiveTeacherUser}
              portalContext="teacher_portal"
              teacherSubjects={activeSubjects}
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
              {cleanName}
            </span>
            <span className="text-[10px] font-mono text-[#806A56] truncate mt-0.5">
              {currentUser.email}
            </span>
            <div className="flex items-center gap-1.5 mt-1">
              <span className="text-[9px] font-extrabold px-1.5 py-0.5 rounded-md bg-[#FFFDF9] border border-[#E6D8C7] text-[#493222]">
                {activeAssignments.length} {activeAssignments.length === 1 ? 'Subject' : 'Subjects'}
              </span>
            </div>
          </div>
        </button>
      </div>

      {/* Scrollable Navigation + Teaching Assignments */}
      <nav
        aria-label="Teacher Workspace Sections"
        className="px-3 flex-1 overflow-y-auto space-y-4 py-1"
      >
        <div>
          <span className="px-3 text-[10px] font-extrabold uppercase tracking-wider text-[#806A56] block mb-1">
            Subject Workspace
          </span>
          <div className="space-y-0.5">
            {navItems.map((item) => {
              const Icon = item.icon;
              const isActive =
                activeTab === item.id ||
                (item.id === 'assignments' && activeTab === 'submissions');
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => onNavigateTab(item.id)}
                  aria-current={isActive ? 'page' : undefined}
                  className={`w-full flex items-center justify-between px-3 py-2.5 rounded-xl text-left transition-all cursor-pointer group ${
                    isActive
                      ? 'bg-[#493222] text-[#FFF9F1] font-bold shadow-xs'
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
                  {typeof item.badge === 'number' && item.badge > 0 && (
                    <span
                      className={`px-2 py-0.5 text-[10px] font-bold rounded-full tabular-nums shrink-0 ml-2 ${
                        isActive
                          ? 'bg-[#FFF9F1]/20 text-[#FFF9F1]'
                          : 'bg-[#EFE3D3] text-[#7B6756]'
                      }`}
                    >
                      {item.badge}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </div>

        {/* Teaching Assignments Switcher */}
        <div className="pt-2 border-t border-[#E6D8C7]">
          <span className="px-3 text-[10px] font-extrabold uppercase tracking-wider text-[#806A56] block mb-1.5">
            Teaching Assignments ({activeAssignments.length})
          </span>
          <div className="space-y-1.5 max-h-48 overflow-y-auto pr-0.5">
            {activeAssignments.map((assignment) => {
              const isSelected = assignment.id === selectedAssignment.id;
              const badge = formatTeacherClassSectionBadge(assignment);
              return (
                <button
                  key={assignment.id}
                  type="button"
                  onClick={() => onSwitchSubject(assignment.id)}
                  className={`w-full px-3 py-2 rounded-xl text-left border transition-colors cursor-pointer flex items-center justify-between gap-2 ${
                    isSelected
                      ? 'bg-[#EFE3D3] border-[#493222]/40 text-[#38271C]'
                      : 'bg-white border-[#E6D8C7] hover:bg-[#F8F0E5] text-[#38271C]'
                  }`}
                >
                  <div className="min-w-0">
                    <div className="text-[11px] font-bold truncate">
                      {assignment.subjectCode ? `${assignment.subjectCode} — ` : ''}
                      {assignment.subjectName}
                    </div>
                    <div className="text-[10px] font-semibold text-[#493222] truncate mt-0.5">
                      {badge}
                      {assignment.academicSession ? ` · ${assignment.academicSession}` : ''}
                    </div>
                  </div>
                  {isSelected && <Check className="w-3.5 h-3.5 text-[#668064] shrink-0" />}
                </button>
              );
            })}
          </div>

          <button
            type="button"
            onClick={() => onNavigateTab('join-subject')}
            className={`w-full mt-2 px-3 py-2 rounded-xl text-xs font-bold flex items-center gap-2.5 border transition-colors cursor-pointer ${
              activeTab === 'join-subject'
                ? 'bg-[#493222] text-[#FFF9F1] border-[#493222]'
                : 'bg-[#FFF9F1] border-[#D8C7B4] text-[#493222] hover:bg-[#EFE3D3]'
            }`}
          >
            <BookPlus className="w-4 h-4 shrink-0 text-amber-600" />
            <span className="truncate">Add Another Subject</span>
          </button>
        </div>

        {/* Account & Tools */}
        <div className="pt-2 border-t border-[#E6D8C7]">
          <span className="px-3 text-[10px] font-extrabold uppercase tracking-wider text-[#806A56] block mb-1">
            Account &amp; System
          </span>
          <div className="space-y-0.5">
            {accountItems.map((item) => {
              const Icon = item.icon;
              const isActive = activeTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => onNavigateTab(item.id)}
                  aria-current={isActive ? 'page' : undefined}
                  className={`w-full flex items-center gap-3 px-3 py-2.5 rounded-xl text-left transition-all cursor-pointer ${
                    isActive
                      ? 'bg-[#493222] text-[#FFF9F1] font-bold shadow-xs'
                      : 'text-[#493222] hover:bg-[#F8F0E5] font-medium'
                  }`}
                >
                  <Icon className="w-4 h-4 shrink-0" />
                  <span className="text-xs leading-tight truncate">{item.label}</span>
                </button>
              );
            })}
            <button
              type="button"
              onClick={onOpenFirestoreDiagnostics}
              aria-label="Open Firestore Client Diagnostics"
              className="w-full flex items-center gap-3 px-3 py-2.5 rounded-xl text-left text-[#493222] hover:bg-[#F8F0E5] font-medium transition-all cursor-pointer"
            >
              <Activity className="w-4 h-4 shrink-0 text-[#806A56]" />
              <span className="text-xs leading-tight truncate">Firestore Diagnostics</span>
            </button>
          </div>
        </div>
      </nav>

      {/* Bottom Sign Out & Footer */}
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
            AWKUM Garden Campus · Faculty
          </span>
        </div>
      </div>
    </aside>
  );
};
