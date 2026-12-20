import React, { lazy, startTransition, Suspense, useState, useEffect, useRef } from 'react';
import {
  LayoutDashboard,
  CalendarCheck,
  Calendar,
  Users,
  History,
  BellRing,
  ArrowLeft,
  Menu,
  RefreshCw,
} from 'lucide-react';
import {
  AdminUser,
  isUserCR,
  isUserGR,
  normalizeStudentGender,
  RepresentativeRoleType,
  StudentGender,
} from '../../data/adminData';
import { ScheduleItem } from '../../data/portalData';
import { ClassStudentItem } from '../../data/classRosterData';
import {
  AttendanceSession,
  formatDateKey,
  refreshClassAttendanceSessionsNow,
  subscribeToClassAttendance,
  subscribeToRealClassStudents,
  resolveScheduledSubjectSessions,
} from '../../lib/attendanceService';
import { formatSectionDisplayLabel } from '../../lib/academicStructurePolicy';
import { AwkumEmblem } from '../common/AwkumLogo';
import { OfflineBanner } from '../common/OfflineBanner';
import { PushPermissionBanner } from '../common/PushPermissionBanner';
import { UserAvatar } from '../common/UserAvatar';
import { useOnlineStatus } from '../../hooks/useOnlineStatus';
import { CRDashboardView } from './CRDashboardView';
import { CRSideDrawer } from './CRSideDrawer';
import { CRDesktopSidebar } from './CRDesktopSidebar';
import { CRSmartAttendanceReviewCard } from './CRSmartAttendanceReviewCard';
import {
  notifyTeacherForClass,
  syncExistingPushSubscription,
} from '../../lib/pwaNotificationService';
import {
  readInstantCrPortalSnapshot,
  saveInstantCrPortalSnapshot,
  readPortalNavState,
  savePortalNavState,
} from '../../lib/instantHydrationCache';

const loadCRAttendanceMarkingView = () =>
  import('./CRAttendanceMarkingView').then((m) => ({ default: m.CRAttendanceMarkingView }));
const loadCRClassRosterView = () =>
  import('./CRClassRosterView').then((m) => ({ default: m.CRClassRosterView }));
const loadCRAttendanceHistoryView = () =>
  import('./CRAttendanceHistoryView').then((m) => ({ default: m.CRAttendanceHistoryView }));
const loadCRNotifyTeacherView = () =>
  import('./CRNotifyTeacherView').then((m) => ({ default: m.CRNotifyTeacherView }));
const loadCRProfileView = () =>
  import('./CRProfileView').then((m) => ({ default: m.CRProfileView }));
const loadCRSchedulePlannerView = () =>
  import('./CRSchedulePlannerView').then((m) => ({ default: m.CRSchedulePlannerView }));
const loadCRWeeklyReportView = () =>
  import('./CRWeeklyReportView').then((m) => ({ default: m.CRWeeklyReportView }));
const loadCRMonthlyReportView = () =>
  import('./CRMonthlyReportView').then((m) => ({ default: m.CRMonthlyReportView }));
const loadDeveloperProfileView = () =>
  import('../common/DeveloperProfileView').then((m) => ({
    default: m.DeveloperProfileView,
  }));

const CRAttendanceMarkingView = lazy(loadCRAttendanceMarkingView);
const CRClassRosterView = lazy(loadCRClassRosterView);
const CRAttendanceHistoryView = lazy(loadCRAttendanceHistoryView);
const CRNotifyTeacherView = lazy(loadCRNotifyTeacherView);
const CRAttendanceCorrectionModal = lazy(() =>
  import('./CRAttendanceCorrectionModal').then((m) => ({ default: m.CRAttendanceCorrectionModal }))
);
const CRProfileView = lazy(loadCRProfileView);
const CRSchedulePlannerView = lazy(loadCRSchedulePlannerView);
const CRWeeklyReportView = lazy(loadCRWeeklyReportView);
const CRMonthlyReportView = lazy(loadCRMonthlyReportView);
const CRAssignAssistantModal = lazy(() =>
  import('./CRAssignAssistantModal').then((m) => ({ default: m.CRAssignAssistantModal }))
);
const FirestoreClientDiagnosticsModal = lazy(() =>
  import('../common/FirestoreClientDiagnosticsModal').then((m) => ({
    default: m.FirestoreClientDiagnosticsModal,
  }))
);
const DeveloperProfileView = lazy(loadDeveloperProfileView);

function preloadCrPortalModules(): void {
  void loadCRAttendanceMarkingView().catch(() => {});
  void loadCRClassRosterView().catch(() => {});
  void loadCRAttendanceHistoryView().catch(() => {});
  void loadCRNotifyTeacherView().catch(() => {});
  void loadCRProfileView().catch(() => {});
  void loadCRSchedulePlannerView().catch(() => {});
  void loadCRWeeklyReportView().catch(() => {});
  void loadCRMonthlyReportView().catch(() => {});
  void loadDeveloperProfileView().catch(() => {});
}

const CRTabLoadingFallback: React.FC = () => (
  <div className="bg-[#FFFDF9] border border-[#E6D8C7] rounded-3xl p-8 text-center shadow-xs">
    <p className="text-xs font-semibold text-[#806A56]">Loading workspace module...</p>
  </div>
);

interface CRLayoutProps {
  currentUser: AdminUser;
  todaySchedule: ScheduleItem[];
  nextClass: ScheduleItem | undefined;
  onReturnToStudentPortal: () => void;
  onLogout: () => void;
}

export type CRTabType =
  | 'dashboard'
  | 'attendance'
  | 'schedule'
  | 'students'
  | 'history'
  | 'weekly'
  | 'monthly'
  | 'notify'
  | 'profile'
  | 'about-developer';

export const CRLayout: React.FC<CRLayoutProps> = ({
  currentUser,
  todaySchedule,
  nextClass,
  onReturnToStudentPortal,
  onLogout,
}) => {
  const assignedClass =
    currentUser.assignedClass ||
    (currentUser.className && currentUser.sectionName
      ? formatSectionDisplayLabel(currentUser.className, currentUser.sectionName)
      : '');
  const repMode: RepresentativeRoleType =
    isUserGR(currentUser) && !isUserCR(currentUser) ? 'gr' : 'cr';
  const isGR = repMode === 'gr';
  const genderScope: StudentGender = isGR ? 'female' : 'male';
  const repShortLabel = isGR ? 'GR' : 'CR';
  const isTrackFinalized = (sess: AttendanceSession | null | undefined): boolean => {
    if (!sess) return false;
    const track = isGR ? sess.femaleTrack : sess.maleTrack;
    if (track) return Boolean(track.finalized);
    return !isGR && Boolean(sess.finalized && !sess.femaleTrack);
  };
  const crActorUid = currentUser.uid || currentUser.id;
  const VALID_CR_TABS = new Set<CRTabType>([
    'dashboard',
    'attendance',
    'schedule',
    'students',
    'history',
    'weekly',
    'monthly',
    'notify',
    'profile',
    'about-developer',
  ]);
  const isOnline = useOnlineStatus();
  const initialCrSnapshot = crActorUid ? readInstantCrPortalSnapshot(crActorUid) : null;
  const [activeTab, setActiveTab] = useState<CRTabType>(() => {
    const cached = readPortalNavState(currentUser.uid || currentUser.id)?.crTab;
    return cached && VALID_CR_TABS.has(cached as CRTabType) ? (cached as CRTabType) : 'dashboard';
  });
  const [isDrawerOpen, setIsDrawerOpen] = useState(false);
  const [isFirestoreDiagnosticsOpen, setIsFirestoreDiagnosticsOpen] = useState(false);
  const [roster, setRoster] = useState<ClassStudentItem[]>(() => initialCrSnapshot?.roster ?? []);
  const [todaySession, setTodaySession] = useState<AttendanceSession | null>(
    () => initialCrSnapshot?.todaySession ?? null
  );
  const [allSessions, setAllSessions] = useState<AttendanceSession[]>(
    () => initialCrSnapshot?.allSessions ?? []
  );
  const [selectedSubjectSession, setSelectedSubjectSession] = useState<AttendanceSession | null>(null);
  const [correctingSession, setCorrectingSession] = useState<AttendanceSession | null>(null);
  const [preselectedNotifyClass, setPreselectedNotifyClass] = useState<ScheduleItem | undefined>(undefined);
  const [isAssignAssistantOpen, setIsAssignAssistantOpen] = useState(false);
  const [successToast, setSuccessToast] = useState<string | null>(null);
  const [smartAttendanceRefreshKey, setSmartAttendanceRefreshKey] = useState(0);
  const [isRefreshingAttendance, setIsRefreshingAttendance] = useState(false);

  useEffect(() => {
    if (!crActorUid) return;
    savePortalNavState(crActorUid, { crTab: activeTab });
  }, [crActorUid, activeTab]);

  // Pre-warm all CR/GR sub-views so switching tabs is instantaneous with zero fallback flash
  useEffect(() => {
    if (activeTab !== 'dashboard') {
      preloadCrPortalModules();
      return;
    }
    const timer = window.setTimeout(() => {
      preloadCrPortalModules();
    }, 120);
    return () => window.clearTimeout(timer);
  }, [activeTab]);

  // Persist UID-scoped CR roster & attendance snapshot for instant offline/repeat launches
  useEffect(() => {
    if (!crActorUid) return;
    if (roster.length === 0 && !todaySession && allSessions.length === 0) return;
    const timer = window.setTimeout(() => {
      saveInstantCrPortalSnapshot({
        uid: crActorUid,
        roster,
        todaySession,
        allSessions,
      });
    }, 300);
    return () => window.clearTimeout(timer);
  }, [crActorUid, roster, todaySession, allSessions]);

  useEffect(() => {
    if (!crActorUid) return;
    const runCrPushSync = (forceReplayMissed = false) => {
      if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
      void syncExistingPushSubscription({
        uid: crActorUid,
        email: currentUser.email,
        role: repMode,
        roles: currentUser.roles || ['student', repMode],
        gender: normalizeStudentGender(currentUser.gender, genderScope),
        isCR: isUserCR(currentUser),
        isGR: isUserGR(currentUser),
        classId: currentUser.classId || null,
        sectionId: currentUser.sectionId || null,
        assignedClass: assignedClass || null,
        forceReplayMissed,
      });
    };
    runCrPushSync(false);
    const handleOnlineReconnect = () => runCrPushSync(true);
    window.addEventListener('online', handleOnlineReconnect);
    return () => {
      window.removeEventListener('online', handleOnlineReconnect);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [crActorUid]);

  const todayKey = formatDateKey();
  const todaySubjectSessions = assignedClass
    ? resolveScheduledSubjectSessions(
        assignedClass,
        todayKey,
        todaySchedule,
        allSessions,
        genderScope
      )
    : [];

  // Load real enrolled students and real-time attendance sessions strictly scoped to CR's assigned section
  const currentUserRef = React.useRef(currentUser);
  currentUserRef.current = currentUser;

  useEffect(() => {
    if (!assignedClass && !currentUser.sectionId) {
      setRoster([]);
      setTodaySession(null);
      setAllSessions([]);
      return;
    }

    const unsubStudents = subscribeToRealClassStudents(
      assignedClass,
      currentUserRef.current,
      (realStudents) => {
        setRoster(realStudents);
      },
      {
        sectionId: currentUser.sectionId,
        classId: currentUser.classId,
        className: currentUser.className,
        sectionName: currentUser.sectionName,
        genderScope,
      }
    );

    // Real-time listener for class attendance sessions (2-day live window + cached older archive + hidden-tab pause)
    const unsubAttendance = assignedClass
      ? subscribeToClassAttendance(
          assignedClass,
          (sessions) => {
            setAllSessions(sessions);
            const todayMatch = sessions.find((s) => s.date === todayKey) || null;
            setTodaySession(todayMatch);
          },
          {
            sectionId: currentUser.sectionId,
            liveWindowDays: 2,
            pauseOnHidden: true,
          }
        )
      : () => {};

    return () => {
      unsubStudents();
      unsubAttendance();
    };
  }, [
    assignedClass,
    currentUser.uid,
    currentUser.id,
    currentUser.email,
    currentUser.name,
    currentUser.studentId,
    currentUser.gender,
    currentUser.sectionId,
    currentUser.classId,
    currentUser.className,
    currentUser.sectionName,
    genderScope,
    todayKey,
  ]);

  const handleManualRefresh = async () => {
    if (!assignedClass || isRefreshingAttendance) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      setSuccessToast('You are offline. Showing cached attendance and reports.');
      return;
    }
    setIsRefreshingAttendance(true);
    try {
      const freshSessions = await refreshClassAttendanceSessionsNow(assignedClass, {
        liveWindowDays: 2,
      });
      setAllSessions(freshSessions);
      const todayMatch = freshSessions.find((s) => s.date === todayKey) || null;
      setTodaySession(todayMatch);
      setSmartAttendanceRefreshKey((prev) => prev + 1);
      setSuccessToast('Attendance records and reports refreshed.');
    } finally {
      setIsRefreshingAttendance(false);
    }
  };

  const handleNavigateTab = (tab: CRTabType) => {
    setIsDrawerOpen(false);
    startTransition(() => {
      setActiveTab(tab);
    });
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const handleOpenNotifyTeacher = async (classItem: ScheduleItem) => {
    setPreselectedNotifyClass(classItem);
    const res = await notifyTeacherForClass({
      assignedClass,
      sectionId: currentUser.sectionId || null,
      representativeMode: repMode,
      entryId: classItem.id,
      subjectId: classItem.subjectId,
      subjectName: classItem.subjectName,
      displayTime: classItem.time || `${classItem.startTime} - ${classItem.endTime}`,
      startTime: classItem.startTime,
      room: classItem.room,
      teacherUid: classItem.teacherUid || null,
      teacherEmail: classItem.teacherEmail || null,
      teacherName: classItem.teacher,
    });

    if (res.success) {
      setSuccessToast(
        `${repShortLabel} reminder sent to ${res.teacherName || classItem.teacher} for ${classItem.subjectName} (${classItem.room}).`
      );
    } else if (res.error) {
      setSuccessToast(res.error);
    }
  };

  const groupLabel = isGR ? 'Girls' : 'Boys';
  const activeSectionTitle =
    activeTab === 'dashboard'
      ? 'Dashboard'
      : activeTab === 'attendance'
        ? 'Mark Attendance'
        : activeTab === 'schedule'
          ? 'Weekly Schedule'
          : activeTab === 'students'
            ? `${groupLabel} Roster`
            : activeTab === 'history'
              ? 'Attendance History'
              : activeTab === 'weekly'
                ? 'Weekly Report'
                : activeTab === 'monthly'
                  ? 'Monthly Report'
                  : activeTab === 'notify'
                    ? 'Notify Teacher'
                    : activeTab === 'profile'
                      ? `${repShortLabel} Profile & Governance`
                      : 'About Developer';

  return (
    <div className="min-h-screen w-full bg-[#F8F0E5] text-[#38271C] flex flex-col md:flex-row selection:bg-[#493222] selection:text-[#FFF9F1]">
      {/* Desktop Sidebar: visible on md: (768px) and wider */}
      <div className="hidden md:block shrink-0">
        <CRDesktopSidebar
          activeTab={activeTab}
          onSelectTab={handleNavigateTab}
          currentUser={currentUser}
          assignedClass={assignedClass}
          rosterCount={roster.length}
          sessionsCount={allSessions.length}
          isTodayAttendanceFinalized={isTrackFinalized(todaySession)}
          representativeMode={repMode}
          onReturnToStudentPortal={onReturnToStudentPortal}
          onOpenAssignAssistant={() => setIsAssignAssistantOpen(true)}
          onOpenFirestoreDiagnostics={() => setIsFirestoreDiagnosticsOpen(true)}
          onLogout={onLogout}
        />
      </div>

      <div className="flex-1 flex flex-col min-w-0 w-full">
        {/* Top Persistent Bar: Mobile Header (< md) & Desktop Breadcrumb Bar (>= md) */}
        <header className="sticky top-0 z-30 bg-[#FFFDF9]/95 backdrop-blur-md border-b border-[#E6D8C7] px-3 sm:px-4 md:px-6 py-2 md:py-2.5 transition-all">
          {/* Mobile Header (< 768px) */}
          <div className="flex items-center justify-between gap-2 md:hidden">
            {/* Left: Hamburger Trigger + CR Portal Brand */}
            <div className="flex items-center gap-1.5 sm:gap-2 min-w-0">
              <button
                type="button"
                onClick={() => setIsDrawerOpen(true)}
                aria-label={`Open ${repShortLabel} navigation menu`}
                aria-expanded={isDrawerOpen}
                aria-controls="cr-navigation-drawer"
                className="min-w-[44px] min-h-[44px] -ml-1.5 flex items-center justify-center rounded-xl text-[#493222] hover:bg-[#F3E9DD] active:scale-95 transition-all cursor-pointer touch-manipulation shrink-0"
              >
                <Menu className="w-5 h-5" />
              </button>

              <AwkumEmblem size={30} className="shrink-0" />
              <div className="flex flex-col leading-tight min-w-0">
                <span className="font-serif font-bold text-sm tracking-wide text-[#38271C] truncate">
                  AWKUM
                </span>
                <span className="text-[10px] font-semibold text-[#806A56] truncate">
                  {isGR ? 'GR Portal' : 'CR Panel'}
                  {currentUser.className && currentUser.sectionName
                    ? ` · ${currentUser.className} · Sec ${currentUser.sectionName.replace(/^section\s+/i, '')}`
                    : assignedClass
                    ? ` · ${assignedClass}`
                    : ''}
                </span>
              </div>
            </div>

            {/* Right: Refresh + Student Portal Switch Pill + Representative Profile Avatar */}
            <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
              <button
                type="button"
                onClick={() => void handleManualRefresh()}
                disabled={isRefreshingAttendance}
                className="min-w-[38px] min-h-[38px] flex items-center justify-center rounded-full border border-[#E6D8C7] bg-[#FFF9F1] hover:bg-[#EFE3D3] text-[#493222] transition-colors cursor-pointer disabled:opacity-50 touch-manipulation"
                title="Refresh attendance and reports"
                aria-label="Refresh attendance and reports"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${isRefreshingAttendance ? 'animate-spin' : ''}`} />
              </button>

              <button
                type="button"
                onClick={onReturnToStudentPortal}
                className="min-h-[38px] flex items-center gap-1.5 px-3 py-1.5 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] rounded-full text-xs font-bold transition-all shadow-md hover:shadow-lg cursor-pointer active:scale-95 group border border-[#38271C] touch-manipulation"
                title="Return to Student Portal"
              >
                <ArrowLeft className="w-3.5 h-3.5 text-amber-300 group-hover:-translate-x-0.5 transition-transform shrink-0" />
                <span className="tracking-wide uppercase font-extrabold text-[10px] sm:text-xs">STUDENT PORTAL</span>
              </button>

              <button
                type="button"
                onClick={() => handleNavigateTab('profile')}
                className="min-w-[44px] min-h-[44px] flex items-center justify-center gap-2 cursor-pointer px-1 -mr-1 rounded-xl hover:bg-[#F3E9DD] transition-colors touch-manipulation"
                title={`View ${repShortLabel} Profile`}
                aria-label={`View ${repShortLabel} Profile`}
              >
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
                  size="xs"
                  shape="circle"
                  tone="warm"
                  className="border-[#493222]/30"
                />
                <div className="hidden sm:flex flex-col text-right leading-tight pr-1">
                  <span className="font-bold text-xs text-[#38271C]">{currentUser.name.split(' ')[0]}</span>
                  <span className="text-[9px] text-[#668064] font-semibold">Active {repShortLabel}</span>
                </div>
              </button>
            </div>
          </div>

          {/* Desktop Header Bar (>= 768px) */}
          <div className="hidden md:flex items-center justify-between w-full gap-4">
            <div className="flex items-center gap-3 min-w-0">
              <div className="flex items-center gap-2 text-xs text-[#806A56] truncate">
                <span className="font-semibold text-[#806A56] whitespace-nowrap">
                  {isGR ? 'GR Portal' : 'CR Panel'}
                </span>
                <span aria-hidden="true">/</span>
                <span className="font-bold text-[#38271C] text-sm tracking-tight truncate">
                  {activeSectionTitle}
                </span>
              </div>
              {assignedClass && (
                <span className="px-2.5 py-0.5 bg-[#EFE3D3] text-[#493222] text-[11px] font-bold rounded-md border border-[#D8C7B4] whitespace-nowrap">
                  {assignedClass} · {groupLabel} Track
                </span>
              )}
            </div>

            <div className="flex items-center gap-2.5 shrink-0">
              <button
                type="button"
                onClick={() => void handleManualRefresh()}
                disabled={isRefreshingAttendance}
                className="min-h-[36px] flex items-center gap-1.5 px-3 py-1.5 bg-[#FFF9F1] hover:bg-[#EFE3D3] text-[#493222] border border-[#E6D8C7] rounded-xl text-xs font-bold transition-colors cursor-pointer disabled:opacity-50"
                title="Refresh attendance and reports"
                aria-label="Refresh attendance and reports"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${isRefreshingAttendance ? 'animate-spin' : ''}`} />
                <span className="hidden lg:inline">{isRefreshingAttendance ? 'Refreshing...' : 'Refresh'}</span>
              </button>

              <button
                type="button"
                onClick={onReturnToStudentPortal}
                className="min-h-[36px] flex items-center gap-1.5 px-3 py-1.5 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] rounded-xl text-xs font-bold transition-all shadow-2xs cursor-pointer active:scale-98 group border border-[#38271C]"
                title="Return to Student Portal"
              >
                <ArrowLeft className="w-3.5 h-3.5 text-amber-300 group-hover:-translate-x-0.5 transition-transform shrink-0" />
                <span>Student Portal</span>
              </button>

              <button
                type="button"
                onClick={() => handleNavigateTab('profile')}
                className="flex items-center gap-2.5 p-1.5 pr-3 rounded-xl border border-[#E6D8C7] bg-[#FFFDF9] hover:bg-[#F3E9DD] transition-colors cursor-pointer"
                title={`View ${repShortLabel} Profile`}
                aria-label={`View ${repShortLabel} Profile`}
              >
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
                  size="xs"
                  shape="rounded"
                  tone="warm"
                  className="w-7 h-7 rounded-lg border border-[#493222]/30"
                />
                <div className="flex flex-col text-left leading-none">
                  <span className="text-xs font-bold text-[#38271C]">
                    {currentUser.name.split(' ')[0]}
                  </span>
                  <span className="text-[10px] font-semibold text-[#668064] mt-0.5">
                    Active {repShortLabel}
                  </span>
                </div>
              </button>
            </div>
          </div>
        </header>

        <OfflineBanner
          isOnline={isOnline}
          lastSyncedAt={initialCrSnapshot?.savedAt ?? null}
          message="Showing cached class roster, schedule, daily attendance & reports."
        />

        <PushPermissionBanner
          uid={crActorUid}
          email={currentUser.email}
          role={repMode}
          roles={currentUser.roles || ['student', repMode]}
          gender={normalizeStudentGender(currentUser.gender, genderScope)}
          isCR={isUserCR(currentUser)}
          isGR={isUserGR(currentUser)}
          classId={currentUser.classId || null}
          sectionId={currentUser.sectionId || null}
          assignedClass={assignedClass || null}
          className="mx-4 mt-3 md:mx-6 md:mt-4 lg:mx-8"
        />

        {/* Main Work Area */}
        <main className="p-4 pb-24 md:p-6 md:pb-10 lg:p-8 lg:pb-12 flex-1 w-full">
          <div className="w-full max-w-7xl mx-auto">
          {activeTab === 'dashboard' && (
            <div className="space-y-4">
              {successToast && (
                <div className="p-3.5 bg-emerald-50 border border-emerald-200 rounded-2xl flex items-center justify-between text-xs text-emerald-900 font-medium">
                  <span>{successToast}</span>
                  <button onClick={() => setSuccessToast(null)} className="text-emerald-700 font-bold ml-2 cursor-pointer">×</button>
                </div>
              )}
              <CRSmartAttendanceReviewCard
                currentUser={currentUser}
                assignedClass={assignedClass}
                sectionId={currentUser.sectionId}
                attendanceDate={todayKey}
                representativeMode={repMode}
                genderScope={genderScope}
                onOpenAssignAssistant={() => setIsAssignAssistantOpen(true)}
                refreshTrigger={smartAttendanceRefreshKey}
              />
              <CRDashboardView
                assignedClass={assignedClass}
                classNameLabel={currentUser.className}
                sectionNameLabel={currentUser.sectionName}
                todaySession={todaySession}
                todaySubjectSessions={todaySubjectSessions}
                totalEnrolled={roster.length}
                recentSessions={allSessions}
                nextClass={nextClass}
                representativeMode={repMode}
                genderScope={genderScope}
                onNavigateTab={(tab) => {
                  handleNavigateTab(tab);
                }}
                onSelectSessionToMark={(sess) => {
                  setSelectedSubjectSession(sess);
                }}
                onNotifyTeacherClick={handleOpenNotifyTeacher}
                onOpenAssignAssistant={() => setIsAssignAssistantOpen(true)}
              />
            </div>
          )}

          {activeTab !== 'dashboard' && (
            <Suspense fallback={<CRTabLoadingFallback />}>
              {activeTab === 'attendance' && (
                <CRAttendanceMarkingView
                  assignedClass={assignedClass}
                  crUser={{
                    id: currentUser.uid || currentUser.id,
                    uid: currentUser.uid,
                    name: currentUser.name,
                    email: currentUser.email,
                    classId: currentUser.classId,
                    className: currentUser.className,
                    sectionId: currentUser.sectionId,
                    sectionName: currentUser.sectionName,
                  }}
                  viewer={currentUser}
                  roster={roster}
                  todaySubjectSessions={todaySubjectSessions}
                  preselectedSession={selectedSubjectSession}
                  representativeMode={repMode}
                  genderScope={genderScope}
                  onSelectSubjectSession={(sess) => setSelectedSubjectSession(sess)}
                  onBackToDashboard={() => handleNavigateTab('dashboard')}
                  onGoToHistory={() => handleNavigateTab('history')}
                  onAttendanceFinalized={(sess) => {
                    setTodaySession(sess);
                    setAllSessions((prev: AttendanceSession[]) => [sess, ...prev.filter((p: AttendanceSession) => p.id !== sess.id)]);
                  }}
                />
              )}

              {activeTab === 'schedule' && (
                <CRSchedulePlannerView
                  assignedClass={assignedClass}
                  classId={currentUser.classId}
                  className={currentUser.className}
                  sectionId={currentUser.sectionId}
                  sectionName={currentUser.sectionName}
                  crUser={{ id: currentUser.id, name: currentUser.name, email: currentUser.email, uid: currentUser.uid }}
                  representativeMode={repMode}
                  onBackToDashboard={() => handleNavigateTab('dashboard')}
                />
              )}

              {activeTab === 'students' && (
                <CRClassRosterView
                  assignedClass={assignedClass}
                  roster={roster}
                  viewer={currentUser}
                  todaySession={todaySession}
                  representativeMode={repMode}
                  genderScope={genderScope}
                  onBackToDashboard={() => handleNavigateTab('dashboard')}
                />
              )}

              {activeTab === 'history' && (
                <CRAttendanceHistoryView
                  assignedClass={assignedClass}
                  sessions={allSessions}
                  roster={roster}
                  viewer={currentUser}
                  representativeMode={repMode}
                  genderScope={genderScope}
                  onBackToDashboard={() => handleNavigateTab('dashboard')}
                  onOpenSessionCorrection={(sess) => setCorrectingSession(sess)}
                  onRefresh={() => void handleManualRefresh()}
                  isRefreshing={isRefreshingAttendance}
                />
              )}

              {activeTab === 'weekly' && (
                <CRWeeklyReportView
                  assignedClass={assignedClass}
                  roster={roster}
                  sessions={allSessions}
                  representativeMode={repMode}
                  genderScope={genderScope}
                  onBackToDashboard={() => handleNavigateTab('dashboard')}
                  onRefresh={() => void handleManualRefresh()}
                  isRefreshing={isRefreshingAttendance}
                />
              )}

              {activeTab === 'monthly' && (
                <CRMonthlyReportView
                  assignedClass={assignedClass}
                  roster={roster}
                  sessions={allSessions}
                  representativeMode={repMode}
                  genderScope={genderScope}
                  onBackToDashboard={() => handleNavigateTab('dashboard')}
                  onRefresh={() => void handleManualRefresh()}
                  isRefreshing={isRefreshingAttendance}
                />
              )}

              {activeTab === 'notify' && (
                <CRNotifyTeacherView
                  assignedClass={assignedClass}
                  sectionId={currentUser.sectionId}
                  representativeMode={repMode}
                  crUser={{ id: currentUser.id, name: currentUser.name, email: currentUser.email }}
                  todaySchedule={todaySchedule}
                  preselectedClass={preselectedNotifyClass}
                  onBackToDashboard={() => handleNavigateTab('dashboard')}
                />
              )}

              {activeTab === 'profile' && (
                <CRProfileView
                  currentUser={currentUser}
                  representativeMode={repMode}
                  onBackToDashboard={() => handleNavigateTab('dashboard')}
                  onReturnToStudentPortal={onReturnToStudentPortal}
                  onLogout={onLogout}
                />
              )}

              {activeTab === 'about-developer' && (
                <DeveloperProfileView
                  onBack={() => handleNavigateTab('dashboard')}
                  backLabel={`Back to ${repShortLabel} Portal`}
                />
              )}
            </Suspense>
          )}
          </div>
        </main>
      </div>

      {/* Bottom Sticky Mobile Navigation for CR/GR Portal (mobile only) */}
      <nav
        aria-label={isGR ? 'GR Portal Bottom Navigation' : 'CR Bottom Navigation'}
        className="md:hidden fixed bottom-0 left-0 right-0 z-40 bg-[#FFFDF9]/95 backdrop-blur-md border-t border-[#E6D8C7] py-2 px-3 shadow-lg"
      >
        <div className="flex items-center justify-around">
          <button
            type="button"
            onClick={() => handleNavigateTab('dashboard')}
            className={`flex flex-col items-center gap-1 py-1 px-2.5 rounded-xl transition-all cursor-pointer touch-manipulation ${
              activeTab === 'dashboard' ? 'text-[#493222] font-bold' : 'text-[#806A56]'
            }`}
          >
            <LayoutDashboard className={`w-5 h-5 ${activeTab === 'dashboard' ? 'stroke-[2.2]' : 'stroke-[1.8]'}`} />
            <span className="text-[10px]">Dashboard</span>
          </button>

          <button
            type="button"
            onClick={() => handleNavigateTab('attendance')}
            className={`flex flex-col items-center gap-1 py-1 px-2.5 rounded-xl transition-all cursor-pointer touch-manipulation ${
              activeTab === 'attendance' ? 'text-[#493222] font-bold' : 'text-[#806A56]'
            }`}
          >
            <CalendarCheck className={`w-5 h-5 ${activeTab === 'attendance' ? 'stroke-[2.2]' : 'stroke-[1.8]'}`} />
            <span className="text-[10px]">Attendance</span>
          </button>

          <button
            type="button"
            onClick={() => handleNavigateTab('schedule')}
            className={`flex flex-col items-center gap-1 py-1 px-2.5 rounded-xl transition-all cursor-pointer touch-manipulation ${
              activeTab === 'schedule' ? 'text-[#493222] font-bold' : 'text-[#806A56]'
            }`}
          >
            <Calendar className={`w-5 h-5 ${activeTab === 'schedule' ? 'stroke-[2.2]' : 'stroke-[1.8]'}`} />
            <span className="text-[10px]">Schedule</span>
          </button>

          <button
            type="button"
            onClick={() => handleNavigateTab('students')}
            className={`flex flex-col items-center gap-1 py-1 px-2.5 rounded-xl transition-all cursor-pointer touch-manipulation ${
              activeTab === 'students' ? 'text-[#493222] font-bold' : 'text-[#806A56]'
            }`}
          >
            <Users className={`w-5 h-5 ${activeTab === 'students' ? 'stroke-[2.2]' : 'stroke-[1.8]'}`} />
            <span className="text-[10px]">Students</span>
          </button>

          <button
            type="button"
            onClick={() => handleNavigateTab('history')}
            className={`flex flex-col items-center gap-1 py-1 px-2.5 rounded-xl transition-all cursor-pointer touch-manipulation ${
              activeTab === 'history' ? 'text-[#493222] font-bold' : 'text-[#806A56]'
            }`}
          >
            <History className={`w-5 h-5 ${activeTab === 'history' ? 'stroke-[2.2]' : 'stroke-[1.8]'}`} />
            <span className="text-[10px]">History</span>
          </button>

          <button
            type="button"
            onClick={() => handleNavigateTab('notify')}
            className={`flex flex-col items-center gap-1 py-1 px-2.5 rounded-xl transition-all cursor-pointer touch-manipulation ${
              activeTab === 'notify' ? 'text-[#493222] font-bold' : 'text-[#806A56]'
            }`}
          >
            <BellRing className={`w-5 h-5 ${activeTab === 'notify' ? 'stroke-[2.2]' : 'stroke-[1.8]'}`} />
            <span className="text-[10px]">Alerts</span>
          </button>
        </div>
      </nav>

      {/* Representative Slide-Out Hamburger Navigation Drawer */}
      <CRSideDrawer
        isOpen={isDrawerOpen}
        onClose={() => setIsDrawerOpen(false)}
        activeTab={activeTab}
        onSelectTab={handleNavigateTab}
        currentUser={currentUser}
        assignedClass={assignedClass}
        rosterCount={roster.length}
        sessionsCount={allSessions.length}
        isTodayAttendanceFinalized={isTrackFinalized(todaySession)}
        representativeMode={repMode}
        onReturnToStudentPortal={onReturnToStudentPortal}
        onOpenAssignAssistant={() => setIsAssignAssistantOpen(true)}
        onOpenFirestoreDiagnostics={() => setIsFirestoreDiagnosticsOpen(true)}
      />

      {/* Global Attendance Correction Modal when initiated from history */}
      {correctingSession && (
        <Suspense fallback={null}>
          <CRAttendanceCorrectionModal
            session={correctingSession}
            roster={roster}
            crName={currentUser.name}
            viewer={currentUser}
            representativeMode={repMode}
            genderScope={genderScope}
            onClose={() => setCorrectingSession(null)}
            onSuccess={(revised) => {
              setCorrectingSession(null);
              setAllSessions((prev: AttendanceSession[]) => [revised, ...prev.filter((p: AttendanceSession) => p.id !== revised.id)]);
              if (revised.date === formatDateKey()) {
                setTodaySession(revised);
              }
            }}
          />
        </Suspense>
      )}

      {/* Assign Attendance Assistant Modal */}
      {isAssignAssistantOpen && (
        <Suspense fallback={null}>
          <CRAssignAssistantModal
            isOpen={isAssignAssistantOpen}
            onClose={() => setIsAssignAssistantOpen(false)}
            currentUser={currentUser}
            assignedClass={assignedClass}
            sectionId={currentUser.sectionId}
            attendanceDate={todayKey}
            representativeMode={repMode}
            genderScope={genderScope}
            onTaskAssigned={(task) => {
              setSuccessToast(
                `${task.assistantName} assigned as temporary ${isGR ? 'Girls' : 'Boys'} Attendance Assistant for ${assignedClass}.`
              );
              setSmartAttendanceRefreshKey((k) => k + 1);
            }}
            onTaskRevoked={() => {
              setSuccessToast(
                `${isGR ? 'Girls' : 'Boys'} Attendance Assistant access revoked. Saved attendance entries were preserved.`
              );
              setSmartAttendanceRefreshKey((k) => k + 1);
            }}
          />
        </Suspense>
      )}

      {/* Read-only Current Session Firestore Client Diagnostics Panel */}
      {isFirestoreDiagnosticsOpen && (
        <Suspense fallback={null}>
          <FirestoreClientDiagnosticsModal
            isOpen={isFirestoreDiagnosticsOpen}
            onClose={() => setIsFirestoreDiagnosticsOpen(false)}
            portalLabel={isGR ? 'GR Portal' : 'CR Portal'}
          />
        </Suspense>
      )}
    </div>
  );
};
