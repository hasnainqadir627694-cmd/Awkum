import React, { useEffect } from 'react';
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
  X,
  Activity,
  Code2,
} from 'lucide-react';
import { motion, AnimatePresence, useReducedMotion } from 'motion/react';
import { AdminUser, isUserCR, isUserGR, RepresentativeRoleType } from '../../data/adminData';
import { AwkumEmblem } from '../common/AwkumLogo';
import { UserAvatar } from '../common/UserAvatar';
import type { CRTabType } from './CRLayout';

export interface CRSideDrawerProps {
  isOpen: boolean;
  onClose: () => void;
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
}

interface DrawerNavItem {
  id: CRTabType;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
  badge?: {
    text: string;
    tone: 'sage' | 'neutral';
  };
}

export const CR_DRAWER_OPERATIONS_TABS: readonly CRTabType[] = [
  'dashboard',
  'attendance',
  'schedule',
  'students',
  'history',
];

export const CR_DRAWER_REPORTS_TABS: readonly CRTabType[] = [
  'weekly',
  'monthly',
  'notify',
];

export const CR_DRAWER_ACCOUNT_TABS: readonly CRTabType[] = ['profile', 'about-developer'];

export const CRSideDrawer: React.FC<CRSideDrawerProps> = ({
  isOpen,
  onClose,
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
}) => {
  const prefersReducedMotion = useReducedMotion();
  const isGR =
    representativeMode === 'gr' ||
    (!representativeMode && isUserGR(currentUser) && !isUserCR(currentUser));
  const repShort = isGR ? 'GR' : 'CR';
  const groupLabel = isGR ? 'Girls' : 'Boys';

  useEffect(() => {
    if (!isOpen) return;

    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onClose();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => {
      document.body.style.overflow = previousOverflow;
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [isOpen, onClose]);

  const handleNavClick = (tab: CRTabType) => {
    onSelectTab(tab);
    onClose();
  };

  const handleSwitchToStudentPortal = () => {
    onClose();
    onReturnToStudentPortal();
  };

  const operationsItems: DrawerNavItem[] = [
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

  const reportsAndCommsItems: DrawerNavItem[] = [
    {
      id: 'weekly',
      label: 'Weekly Attendance Report',
      icon: BarChart3,
    },
    {
      id: 'monthly',
      label: 'Monthly Attendance Report',
      icon: FileSpreadsheet,
    },
    {
      id: 'notify',
      label: 'Notify Subject Teacher',
      icon: BellRing,
    },
  ];

  const accountItems: DrawerNavItem[] = [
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

  const renderNavItem = (item: DrawerNavItem) => {
    const Icon = item.icon;
    const isActive = activeTab === item.id;

    return (
      <motion.button
        key={item.id}
        type="button"
        whileTap={prefersReducedMotion ? undefined : { scale: 0.98 }}
        onClick={() => handleNavClick(item.id)}
        aria-current={isActive ? 'page' : undefined}
        className={`w-full min-h-[44px] flex items-center justify-between px-3 py-2.5 rounded-xl text-xs transition-colors cursor-pointer touch-manipulation ${
          isActive
            ? 'bg-[#EFE3D3] text-[#38271C] font-bold'
            : 'text-[#38271C] font-semibold hover:bg-[#F3E9DD]'
        }`}
      >
        <div className="flex items-center gap-3 min-w-0">
          <div
            className={`p-1.5 rounded-lg shrink-0 transition-colors ${
              isActive
                ? 'bg-[#493222] text-[#FFF9F1]'
                : 'bg-[#EFE3D3] text-[#493222]'
            }`}
          >
            <Icon className="w-4 h-4" />
          </div>
          <span className="truncate">{item.label}</span>
        </div>

        <div className="flex items-center gap-2 shrink-0 ml-2">
          {item.badge && (
            <span
              className={`px-2 py-0.5 text-[10px] font-bold rounded-full tabular-nums ${
                item.badge.tone === 'sage'
                  ? 'bg-[#EAF2E9] text-[#668064]'
                  : 'bg-[#EFE3D3] text-[#7B6756]'
              }`}
            >
              {item.badge.text}
            </span>
          )}
          {isActive ? (
            <span
              className="w-1.5 h-1.5 rounded-full bg-[#493222]"
              aria-hidden="true"
            />
          ) : (
            !item.badge && <ChevronRight className="w-4 h-4 text-[#806A56]" aria-hidden="true" />
          )}
        </div>
      </motion.button>
    );
  };

  const identitySubtitle =
    currentUser.studentId || currentUser.email || currentUser.id;

  return (
    <AnimatePresence>
      {isOpen && (
        <div className="fixed inset-0 z-50 flex">
          {/* Backdrop scrim */}
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: prefersReducedMotion ? 0.01 : 0.22, ease: 'easeOut' }}
            className="fixed inset-0 bg-black/45 backdrop-blur-[2px]"
            onClick={onClose}
            aria-hidden="true"
          />

          {/* Slide-out CR Navigation Drawer */}
          <motion.aside
            id="cr-navigation-drawer"
            role="dialog"
            aria-modal="true"
            aria-label={`${repShort} Portal Navigation`}
            initial={{ x: '-100%' }}
            animate={{ x: 0 }}
            exit={{ x: '-100%' }}
            transition={
              prefersReducedMotion
                ? { duration: 0.01 }
                : {
                    type: 'spring',
                    damping: 28,
                    stiffness: 300,
                    mass: 0.8,
                  }
            }
            className="relative w-84 max-w-[85vw] bg-[#FFF9F1] border-r border-[#E6D8C7] flex flex-col h-full z-10 shadow-2xl"
          >
            {/* Close Button */}
            <motion.button
              type="button"
              whileTap={prefersReducedMotion ? undefined : { scale: 0.92 }}
              onClick={onClose}
              className="absolute top-3 right-2.5 min-w-[44px] min-h-[44px] flex items-center justify-center text-[#806A56] hover:text-[#38271C] hover:bg-[#F3E9DD] rounded-full transition-colors z-20 cursor-pointer touch-manipulation"
              aria-label={`Close ${repShort} navigation menu`}
            >
              <X className="w-5 h-5" />
            </motion.button>

            {/* Rich Representative Profile Header */}
            <div className="p-5 pr-14 border-b border-[#E6D8C7] bg-[#F8F0E5]/70">
              <button
                type="button"
                onClick={() => handleNavClick('profile')}
                className="w-full flex items-center gap-3 text-left rounded-xl -m-1.5 p-1.5 hover:bg-[#EFE3D3]/60 transition-colors cursor-pointer touch-manipulation"
                aria-label={`Open ${repShort} Profile and Governance`}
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
                    className="w-12 h-12 border-2 border-[#493222] shadow-sm"
                  />
                  <span
                    className="absolute -bottom-0.5 -right-0.5 p-0.5 bg-[#668064] text-white rounded-full ring-2 ring-[#FFF9F1]"
                    aria-hidden="true"
                  >
                    <ShieldCheck className="w-3 h-3" />
                  </span>
                </div>

                <div className="flex flex-col min-w-0">
                  <span className="font-bold text-[#38271C] text-sm leading-tight truncate">
                    {currentUser.name}
                  </span>
                  <span className="text-xs font-semibold text-[#806A56] tracking-wide mt-0.5 font-mono truncate">
                    {identitySubtitle}
                  </span>
                  <div className="flex items-center gap-1.5 mt-1 min-w-0">
                    <span className="text-[11px] text-[#668064] font-semibold truncate">
                      {assignedClass || 'No section assigned'}
                    </span>
                    <span className="px-1.5 py-0.5 bg-[#493222] text-[#FFF9F1] text-[9px] font-bold rounded-sm shrink-0">
                      Active {repShort}
                    </span>
                  </div>
                </div>
              </button>
            </div>

            {/* Scrollable Navigation Sections */}
            <nav
              aria-label={`${repShort} Workspace Sections`}
              className="flex-1 overflow-y-auto px-3.5 py-3.5 space-y-4"
            >
              {/* Section 1: Representative Operations */}
              <div>
                <span className="px-2 text-[10px] font-bold uppercase tracking-wider text-[#806A56]/80 block mb-1.5">
                  {repShort} Operations
                </span>
                <div className="space-y-1">
                  {operationsItems.map(renderNavItem)}
                  {onOpenAssignAssistant && (
                    <motion.button
                      type="button"
                      whileTap={prefersReducedMotion ? undefined : { scale: 0.98 }}
                      onClick={() => {
                        onClose();
                        onOpenAssignAssistant();
                      }}
                      className="w-full min-h-[44px] flex items-center justify-between px-3 py-2.5 rounded-xl text-xs font-semibold text-[#38271C] hover:bg-[#F3E9DD] transition-colors cursor-pointer touch-manipulation"
                    >
                      <div className="flex items-center gap-3 min-w-0">
                        <div className="p-1.5 rounded-lg shrink-0 bg-[#EAF2E9] text-[#668064]">
                          <UserCheck className="w-4 h-4" />
                        </div>
                        <span className="truncate">Assign Attendance Assistant</span>
                      </div>
                      <ChevronRight className="w-4 h-4 text-[#806A56] shrink-0" aria-hidden="true" />
                    </motion.button>
                  )}
                </div>
              </div>

              {/* Section 2: Reports & Communication */}
              <div>
                <span className="px-2 text-[10px] font-bold uppercase tracking-wider text-[#806A56]/80 block mb-1.5">
                  Reports &amp; Communication
                </span>
                <div className="space-y-1">{reportsAndCommsItems.map(renderNavItem)}</div>
              </div>

              {/* Section 3: Account & Governance */}
              <div>
                <span className="px-2 text-[10px] font-bold uppercase tracking-wider text-[#806A56]/80 block mb-1.5">
                  Account &amp; Governance
                </span>
                <div className="space-y-1">
                  {accountItems.map(renderNavItem)}
                  {onOpenFirestoreDiagnostics && (
                    <motion.button
                      type="button"
                      whileTap={prefersReducedMotion ? undefined : { scale: 0.98 }}
                      onClick={() => {
                        onClose();
                        onOpenFirestoreDiagnostics();
                      }}
                      className="w-full min-h-[44px] flex items-center justify-between px-3 py-2.5 rounded-xl text-xs font-semibold text-[#38271C] hover:bg-[#F3E9DD] transition-colors cursor-pointer touch-manipulation"
                      aria-label="Open Firestore Client Diagnostics"
                    >
                      <div className="flex items-center gap-3 min-w-0">
                        <div className="p-1.5 rounded-lg shrink-0 bg-[#EFE3D3] text-[#493222]">
                          <Activity className="w-4 h-4" />
                        </div>
                        <span className="truncate">Firestore Diagnostics</span>
                      </div>
                      <ChevronRight className="w-4 h-4 text-[#806A56] shrink-0" aria-hidden="true" />
                    </motion.button>
                  )}
                </div>
              </div>

              {/* Section 4: Dual-Experience Workspace Switcher */}
              <div className="pt-2">
                <div className="border-t border-[#E6D8C7] pt-3 pb-1">
                  <span className="px-2 text-[10px] font-bold uppercase tracking-wider text-[#806A56] block mb-2">
                    Student Workspace
                  </span>
                  <motion.button
                    type="button"
                    whileTap={prefersReducedMotion ? undefined : { scale: 0.98 }}
                    onClick={handleSwitchToStudentPortal}
                    className="w-full min-h-[56px] flex items-center justify-between p-3.5 rounded-2xl text-xs font-bold text-[#FFF9F1] bg-[#493222] hover:bg-[#38271C] transition-all shadow-md group cursor-pointer border border-[#38271C] touch-manipulation"
                    aria-label="Switch to Student Portal"
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <div className="p-2.5 rounded-xl bg-amber-400/20 text-amber-300 ring-1 ring-amber-400/30 group-hover:scale-105 transition-transform shrink-0">
                        <GraduationCap className="w-5 h-5 text-amber-300" />
                      </div>
                      <div className="text-left min-w-0">
                        <span className="text-sm font-bold tracking-wide block truncate">
                          Switch to Student Portal
                        </span>
                        <span className="text-[11px] font-medium text-[#E6D8C7] block mt-0.5 truncate">
                          Return to subjects, tasks &amp; personal record
                        </span>
                      </div>
                    </div>
                    <ChevronRight
                      className="w-4 h-4 text-amber-300 group-hover:translate-x-0.5 transition-transform shrink-0 ml-1"
                      aria-hidden="true"
                    />
                  </motion.button>
                </div>
              </div>
            </nav>

            {/* Institutional Footer */}
            <div className="p-4 border-t border-[#E6D8C7] flex flex-col items-center text-center bg-[#F8F0E5]/40">
              <AwkumEmblem size={26} className="mb-1 text-[#493222]" />
              <span className="text-[11px] font-serif font-bold text-[#38271C]">
                Abdul Wali Khan University Mardan
              </span>
              <span className="text-[10px] text-[#806A56]">
                Garden Campus · {repShort} Workspace
              </span>
            </div>
          </motion.aside>
        </div>
      )}
    </AnimatePresence>
  );
};
