import React from 'react';
import { Menu, Smartphone, Monitor, Shield } from 'lucide-react';
import { AwkumEmblem } from './AwkumLogo';
import { StudentProfile } from '../../data/portalData';
import { AdminUser } from '../../data/adminData';
import { UserAvatar } from './UserAvatar';

interface HeaderProps {
  student: StudentProfile;
  viewer?: AdminUser | null;
  onOpenProfile: () => void;
  onOpenDrawer: () => void;
  isDeviceFrame: boolean;
  onToggleDeviceFrame: () => void;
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
  isDeviceFrame,
  onToggleDeviceFrame,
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
    <header className="sticky top-0 z-30 bg-[#FFFDF9]/95 backdrop-blur-md border-b border-[#E6D8C7] px-4 py-2.5 transition-all">
      {/* 1. Mobile Header (or Phone Emulation Mode): EXACT PRESERVED MOBILE UI */}
      <div className={`flex items-center justify-between max-w-5xl mx-auto gap-2 ${!isDeviceFrame ? 'lg:hidden' : ''}`}>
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
            <div className="flex flex-col leading-tight">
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

        {/* Right: Viewport toggle + Profile Avatar */}
        <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
          {/* Viewport Frame Mode Toggle (Hidden on actual tiny mobile screens) */}
          <button
            onClick={onToggleDeviceFrame}
            className="hidden sm:flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium text-[#806A56] hover:text-[#38271C] bg-[#F8F0E5] hover:bg-[#EFE3D3] border border-[#E6D8C7] rounded-full transition-colors"
            title={isDeviceFrame ? 'Switch to Full Browser View' : 'Switch to Mobile Phone View'}
          >
            {isDeviceFrame ? (
              <>
                <Monitor className="w-3.5 h-3.5 text-[#493222]" />
                <span>Full View</span>
              </>
            ) : (
              <>
                <Smartphone className="w-3.5 h-3.5 text-[#493222]" />
                <span>Phone View</span>
              </>
            )}
          </button>

          {/* Student Avatar */}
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
            <span className="hidden md:inline-block text-xs font-semibold text-[#38271C]">
              {(student.name && !student.name.includes('@') ? student.name : student.email ? student.email.split('@')[0] : 'Student').split(' ')[0]}
            </span>
          </button>
        </div>
      </div>

      {/* 2. Desktop Header Bar (Displayed on lg: and wider when not in device frame emulation mode) */}
      {!isDeviceFrame && (
        <div className="hidden lg:flex items-center justify-between w-full mx-auto px-2">
          {/* Left: Dynamic Breadcrumb / Page Title */}
          <div className="flex items-center gap-3 min-w-0">
            <div className="flex items-center gap-2 text-xs text-[#806A56]">
              <span className="font-semibold text-[#806A56]">Student Portal</span>
              <span>/</span>
              <span className="font-bold text-[#38271C] text-sm tracking-tight">
                {activeSectionTitle || 'Dashboard'}
              </span>
            </div>
          </div>

          {/* Center: Department & Semester Institutional Badge */}
          <div className="flex items-center gap-2">
            <span className="px-3 py-1 bg-[#F8F0E5] border border-[#E6D8C7] rounded-full text-xs font-semibold text-[#493222] flex items-center gap-2">
              <span className="w-2 h-2 rounded-full bg-[#668064]" />
              <span>Fall 2026</span>
              <span className="text-[#806A56]">·</span>
              <span className="text-[#806A56]">Dept. of CS &amp; SE</span>
            </span>
          </div>

          {/* Right: Viewport Toggle and Student Profile Avatar */}
          <div className="flex items-center gap-3 shrink-0">
            {/* Viewport Frame Mode Toggle */}
            <button
              onClick={onToggleDeviceFrame}
              className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-[#493222] hover:bg-[#F3E9DD] bg-[#F8F0E5] border border-[#E6D8C7] rounded-xl transition-all cursor-pointer"
              title="Emulate Mobile Phone View"
            >
              <Smartphone className="w-3.5 h-3.5 text-[#493222]" />
              <span>Phone View</span>
            </button>

            {/* Student Profile Quick Button */}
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
      )}
    </header>
  );
};
