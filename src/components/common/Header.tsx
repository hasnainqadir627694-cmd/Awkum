import { ThemeToggle } from '../common/ThemeToggle';
import React from 'react';
import { Menu, Shield } from 'lucide-react';
import { AwkumEmblem } from './AwkumLogo';
import { StudentProfile } from '../../data/portalData';
import { AdminUser } from '../../data/adminData';
import { UserAvatar } from './UserAvatar';

interface HeaderProps {
  student: StudentProfile;
  viewer?: AdminUser | null;
  onOpenProfile: () => void;
  onOpenDrawer: () => void;
  isCR?: boolean;
  isGR?: boolean;
  onOpenCRPanel?: () => void;
  assignedClass?: string;
  activeSectionTitle?: string;
}

export const Header: React.FC<HeaderProps> = ({
  student,
  viewer,
  onOpenProfile,
  onOpenDrawer,
  isCR = false,
  isGR = false,
  onOpenCRPanel,
  assignedClass,
  activeSectionTitle,
}) => {
  const hasRepAccess = Boolean(isCR || isGR);
  const repShort = isGR && !isCR ? 'GR' : 'CR';
  const repFull = isGR && !isCR ? 'Girl Representative (GR)' : 'Class Representative (CR)';
  const ownerViewer: Partial<AdminUser> = viewer || {
    uid: student.uid,
    id: student.id,
    email: student.email,
    name: student.name,
    role: isGR && !isCR ? 'gr' : isCR ? 'cr' : 'student',
    status: 'active',
  };
  return (
    <header className="sticky top-0 z-30 bg-[#FFFDF9]/95 backdrop-blur-md border-b border-[#E6D8C7] px-4 md:px-6 py-2.5 transition-all">
      {/* 1. Mobile Header (< 768px): Preserved Mobile UI */}
      <div className="flex items-center justify-between w-full gap-2 md:hidden">
        {/* Left: Menu trigger & AWKUM Brand */}
        <div className="flex items-center gap-2.5">
          <button
            onClick={onOpenDrawer}
            className="p-1.5 -ml-1 text-[#493222] hover:bg-[#F3E9DD] rounded-lg transition-colors active:scale-95"
            aria-label="Open Navigation Menu"
            title="Menu"
          >
            <Menu className="w-5 h-5 text-[#493222]" />
          </button>

          <div
            onClick={onOpenDrawer}
            className="flex items-center gap-2 cursor-pointer group"
          >
            <AwkumEmblem size={34} className="group-hover:scale-105 transition-transform" />
            <div className={hasRepAccess ? "hidden min-[410px]:flex flex-col leading-tight" : "flex flex-col leading-tight"}>
              <span className="font-serif font-bold text-sm tracking-wide text-[#38271C]">
                AWKUM
              </span>
              <span className="text-[10px] font-medium text-[#806A56]">
                Student Portal
              </span>
            </div>
          </div>
        </div>

        {/* Center: CR / GR Panel Switcher (Visible on the top bar when CR or GR role is granted) */}
        {hasRepAccess && (
          <div className="flex-1 flex justify-center items-center px-1">
            <button
              type="button"
              onClick={onOpenCRPanel}
              className="flex items-center gap-1.5 px-3 py-1.5 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] rounded-full text-xs font-bold shadow-md hover:shadow-lg transition-all active:scale-95 border border-[#38271C] group cursor-pointer animate-fade-in"
              title={`Switch to ${isGR && !isCR ? 'GR Portal' : `${repFull} Management Panel`} (${assignedClass || `Active ${repShort}`})`}
            >
              <Shield className="w-3.5 h-3.5 text-amber-300 shrink-0 group-hover:scale-110 transition-transform" />
              <span className="tracking-wide uppercase font-extrabold text-[11px] sm:text-xs">
                {isGR && !isCR ? 'GR PORTAL' : 'CR PANEL'}
              </span>
              {assignedClass && (
                <span className="hidden xs:inline-block text-[10px] font-mono px-1.5 py-0.2 rounded-full bg-[#38271C] text-[#D8C7B4] border border-[#5A4130]">
                  {assignedClass}
                </span>
              )}
            </button>
          </div>
        )}

        {/* Right: Profile Avatar */}
        <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
          <ThemeToggle />
          <button
            onClick={onOpenProfile}
            className="relative flex items-center gap-2 pl-1 pr-1.5 py-1 rounded-full hover:bg-[#F3E9DD] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#493222]"
            aria-label="Open Student Profile"
          >
            <UserAvatar
              name={student.name && !student.name.includes('@') ? student.name : 'Student'}
              target={{
                uid: student.uid || ownerViewer.uid,
                id: student.id,
                email: student.email,
                profileImage: student.profileImage ?? null,
              }}
              viewer={ownerViewer}
              portalContext="student_portal"
              fallbackAvatarUrl={student.avatarUrl}
              size="sm"
              tone="dark"
              className="w-8 h-8 border-2 border-[#493222]"
            />
          </button>
        </div>
      </div>

      {/* 2. Desktop Header Bar (>= 768px) */}
      <div className="hidden md:flex items-center justify-between w-full gap-4">
        {/* Left: Dynamic Breadcrumb / Page Title */}
        <div className="flex items-center gap-3 min-w-0">
          <div className="flex items-center gap-2 text-xs text-[#806A56] truncate">
            <span className="font-semibold text-[#806A56] whitespace-nowrap">Student Portal</span>
            <span aria-hidden="true">/</span>
            <span className="font-bold text-[#38271C] text-sm tracking-tight truncate">
              {activeSectionTitle || 'Dashboard'}
            </span>
          </div>
        </div>

        {/* Center: Department & Semester Info */}
        <div className="hidden lg:flex items-center gap-2 text-xs font-medium text-[#806A56] whitespace-nowrap">
          <span className="font-semibold text-[#493222]">Fall 2026</span>
          <span aria-hidden="true">·</span>
          <span>Dept. of CS &amp; SE</span>
        </div>

        {/* Right: Student Profile Quick Button */}
        <div className="flex items-center gap-3 shrink-0">
          <ThemeToggle />
          <button
            onClick={onOpenProfile}
            className="flex items-center gap-2.5 p-1.5 pr-3 rounded-xl border border-[#E6D8C7] bg-[#FFFDF9] hover:bg-[#F3E9DD] transition-colors cursor-pointer"
            title="View Profile & Settings"
          >
            <UserAvatar
              name={student.name && !student.name.includes('@') ? student.name : 'Student'}
              target={{
                uid: student.uid || ownerViewer.uid,
                id: student.id,
                email: student.email,
                profileImage: student.profileImage ?? null,
              }}
              viewer={ownerViewer}
              portalContext="student_portal"
              fallbackAvatarUrl={student.avatarUrl}
              size="xs"
              shape="rounded"
              tone="dark"
              className="w-7 h-7 rounded-lg border border-[#493222]"
            />
            <div className="flex flex-col text-left leading-none">
              <span className="text-xs font-bold text-[#38271C]">
                {(student.name && !student.name.includes('@') ? student.name : student.email ? student.email.split('@')[0] : 'Student').split(' ')[0]}
              </span>
              <span className="text-[10px] font-mono text-[#806A56] mt-0.5">
                {student.id}
              </span>
            </div>
          </button>
        </div>
      </div>
    </header>
  );
};
