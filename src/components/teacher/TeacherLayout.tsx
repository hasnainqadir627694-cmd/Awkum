import { ThemeToggle } from '../common/ThemeToggle';
import React, { lazy, startTransition, Suspense, useState, useEffect, useRef } from 'react';
import {
  LayoutDashboard,
  Users,
  FileText,
  ClipboardList,
  User,
  LogOut,
  BookOpen,
  BookPlus,
  RefreshCw,
  AlertCircle,
  X,
  Menu,
  ChevronDown,
  Check,
  Layers,
  CalendarDays,
  Activity,
  Code2,
} from 'lucide-react';
import {
  AdminUser,
  ProfileImageMetadata,
  SubjectTeacherAssignment,
} from '../../data/adminData';
import { AssignmentItem, DocumentItem } from '../../data/portalData';
import { AwkumEmblem } from '../common/AwkumLogo';
import { OfflineBanner } from '../common/OfflineBanner';
import { PushPermissionBanner } from '../common/PushPermissionBanner';
import { UserAvatar } from '../common/UserAvatar';
import { useOnlineStatus } from '../../hooks/useOnlineStatus';
import { TeacherDashboardView } from './TeacherDashboardView';
import { TeacherDesktopSidebar } from './TeacherDesktopSidebar';
import {
  TeacherSubjectProvider,
  useTeacherSubjectContext,
} from '../../contexts/TeacherSubjectContext';
import {
  formatAssignmentSectionLabel,
  formatTeacherClassSectionBadge,
} from '../../lib/multiSubjectTeachingPolicy';
import {
  refreshTeacherAssignmentsCache,
  refreshTeacherDocumentsCache,
  subscribeToTeacherAssignments,
  subscribeToTeacherDocuments,
} from '../../lib/teacherService';
import {
  subscribeToTeacherIncomingAlerts,
  TeacherAlertRecord,
} from '../../lib/teacherAlertService';
import { ClassStudentItem } from '../../data/classRosterData';
import {
  AttendanceSession,
  refreshTeacherClassRosterCache,
  subscribeToClassAttendance,
  getRollingAttendanceCutoffDateStr,
  subscribeToRealClassStudents,
} from '../../lib/attendanceService';
import { formatSectionDisplayLabel } from '../../lib/academicStructurePolicy';
import {
  syncExistingPushSubscription,
} from '../../lib/pwaNotificationService';
import {
  readInstantTeacherPortalSnapshot,
  saveInstantTeacherPortalSnapshot,
  readPortalNavState,
  savePortalNavState,
} from '../../lib/instantHydrationCache';

const loadTeacherTodaysClassesView = () =>
  import('./TeacherTodaysClassesView').then((m) => ({ default: m.TeacherTodaysClassesView }));
const loadTeacherStudentsView = () =>
  import('./TeacherStudentsView').then((m) => ({ default: m.TeacherStudentsView }));
const loadTeacherDocumentsView = () =>
  import('./TeacherDocumentsView').then((m) => ({ default: m.TeacherDocumentsView }));
const loadTeacherAssignmentsView = () =>
  import('./TeacherAssignmentsView').then((m) => ({ default: m.TeacherAssignmentsView }));
const loadTeacherSubmissionsView = () =>
  import('./TeacherSubmissionsView').then((m) => ({ default: m.TeacherSubmissionsView }));
const loadTeacherProfileView = () =>
  import('./TeacherProfileView').then((m) => ({ default: m.TeacherProfileView }));
const loadJoinAnotherSubjectView = () =>
  import('./JoinAnotherSubjectView').then((m) => ({ default: m.JoinAnotherSubjectView }));
const loadDeveloperProfileView = () =>
  import('../common/DeveloperProfileView').then((m) => ({
    default: m.DeveloperProfileView,
  }));

const TeacherTodaysClassesView = lazy(loadTeacherTodaysClassesView);
const TeacherStudentsView = lazy(loadTeacherStudentsView);
const TeacherDocumentsView = lazy(loadTeacherDocumentsView);
const TeacherAssignmentsView = lazy(loadTeacherAssignmentsView);
const TeacherSubmissionsView = lazy(loadTeacherSubmissionsView);
const TeacherProfileView = lazy(loadTeacherProfileView);
const JoinAnotherSubjectView = lazy(loadJoinAnotherSubjectView);
const FirestoreClientDiagnosticsModal = lazy(() =>
  import('../common/FirestoreClientDiagnosticsModal').then((m) => ({
    default: m.FirestoreClientDiagnosticsModal,
  }))
);
const DeveloperProfileView = lazy(loadDeveloperProfileView);

function preloadTeacherPortalModules(): void {
  void loadTeacherTodaysClassesView().catch(() => {});
  void loadTeacherStudentsView().catch(() => {});
  void loadTeacherDocumentsView().catch(() => {});
  void loadTeacherAssignmentsView().catch(() => {});
  void loadTeacherSubmissionsView().catch(() => {});
  void loadTeacherProfileView().catch(() => {});
  void loadJoinAnotherSubjectView().catch(() => {});
  void loadDeveloperProfileView().catch(() => {});
}

const TeacherTabLoadingFallback: React.FC = () => (
  <div className="bg-[#FFFDF9] border border-[#E6D8C7] rounded-3xl p-8 text-center shadow-xs">
    <p className="text-xs font-semibold text-[#806A56]">Loading workspace view...</p>
  </div>
);

interface TeacherLayoutProps {
  currentUser: AdminUser;
  onLogout: () => void;
}

export type TeacherTabType =
  | 'dashboard'
  | 'today-classes'
  | 'students'
  | 'documents'
  | 'assignments'
  | 'submissions'
  | 'profile'
  | 'join-subject'
  | 'about-developer';

const TeacherPortalShell: React.FC<TeacherLayoutProps> = ({
  currentUser,
  onLogout,
}) => {
  const {
    activeAssignments,
    activeSubjects,
    selectedAssignment,
    selectedSubject,
    isLoading: isLoadingSubjects,
    hasSyncedOnce,
    syncError,
    revocationNoticeMode,
    switchSubject,
    refreshAssignments,
    hasMultipleSectionsForSameSubject,
    reactivationFocusTick,
  } = useTeacherSubjectContext();

  const isOnline = useOnlineStatus();
  const teacherActorUid = currentUser.uid || currentUser.id;
  const VALID_TEACHER_TABS = new Set<TeacherTabType>([
    'dashboard',
    'today-classes',
    'students',
    'documents',
    'assignments',
    'profile',
    'join-subject',
    'about-developer',
  ]);
  const [activeTab, setActiveTab] = useState<TeacherTabType>(() => {
    if (currentUser.teacherStatus === 'revoked') return 'dashboard';
    if (window.location.pathname === '/teacher/today-classes') return 'today-classes';
    const cachedTab = readPortalNavState(currentUser.uid || currentUser.id)?.teacherTab;
    return cachedTab && VALID_TEACHER_TABS.has(cachedTab as TeacherTabType)
      ? (cachedTab as TeacherTabType)
      : 'dashboard';
  });
  const [selectedAssignmentForSubmissions, setSelectedAssignmentForSubmissions] =
    useState<AssignmentItem | null>(null);
  const [profileImageOverride, setProfileImageOverride] = useState<
    ProfileImageMetadata | null | undefined
  >(undefined);

  useEffect(() => {
    setProfileImageOverride(undefined);
  }, [currentUser.uid, currentUser.profileImage?.publicId, currentUser.profileImage?.version]);

  const effectiveProfileImage =
    profileImageOverride !== undefined ? profileImageOverride : currentUser.profileImage ?? null;
  const effectiveTeacherUser: AdminUser = {
    ...currentUser,
    profileImage: effectiveProfileImage,
  };

  // Navigation Drawers & Switcher Popover
  const [isHamburgerOpen, setIsHamburgerOpen] = useState(false);
  const [isSwitcherOpen, setIsSwitcherOpen] = useState(false);
  const switcherRef = useRef<HTMLDivElement | null>(null);

  // Modals state
  const [isOpenUploadDocModal, setIsOpenUploadDocModal] = useState(false);
  const [isOpenCreateAsgModal, setIsOpenCreateAsgModal] = useState(false);
  const [isFirestoreDiagnosticsOpen, setIsFirestoreDiagnosticsOpen] = useState(false);

  // Dynamic Real-Time Firestore State scoped to selectedAssignment (hydrated instantaneously from UID-scoped cache when available)
  const initialTeacherCache =
    currentUser.teacherStatus !== 'revoked'
      ? readInstantTeacherPortalSnapshot(teacherActorUid, selectedAssignment?.id)
      : null;
  const [assignments, setAssignments] = useState<AssignmentItem[]>(
    () => initialTeacherCache?.assignments ?? []
  );
  const [documents, setDocuments] = useState<DocumentItem[]>(
    () => initialTeacherCache?.documents ?? []
  );
  const [roster, setRoster] = useState<ClassStudentItem[]>(
    () => initialTeacherCache?.roster ?? []
  );
  const [historyRequested, setHistoryRequested] = useState(false);
  const [sectionAttendanceSessions, setSectionAttendanceSessions] = useState<AttendanceSession[]>(
    () => initialTeacherCache?.sectionAttendanceSessions ?? []
  );
  const [incomingAlerts, setIncomingAlerts] = useState<TeacherAlertRecord[]>(
    () => initialTeacherCache?.incomingAlerts ?? []
  );

  // Close Switcher & Hamburger cleanly on Escape / outside click
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setIsSwitcherOpen(false);
        setIsHamburgerOpen(false);
      }
    };
    const handleClickOutside = (e: MouseEvent) => {
      if (switcherRef.current && !switcherRef.current.contains(e.target as Node)) {
        setIsSwitcherOpen(false);
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    document.addEventListener('mousedown', handleClickOutside);
    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      document.removeEventListener('mousedown', handleClickOutside);
    };
  }, []);

  // Persist Teacher navigation tab in localStorage for instant resume
  useEffect(() => {
    if (!teacherActorUid || currentUser.teacherStatus === 'revoked') return;
    savePortalNavState(teacherActorUid, {
      teacherTab: activeTab === 'submissions' ? 'assignments' : activeTab,
    });
  }, [teacherActorUid, currentUser.teacherStatus, activeTab]);

  // Reset transient sub-view modals, drawers, & submission drill-down on assignment switch, hydrating from UID-scoped cache when present
  useEffect(() => {
    setSelectedAssignmentForSubmissions(null);
    setIsOpenUploadDocModal(false);
    setIsOpenCreateAsgModal(false);
    setIsSwitcherOpen(false);
    const cached =
      teacherActorUid && selectedAssignment?.id && currentUser.teacherStatus !== 'revoked'
        ? readInstantTeacherPortalSnapshot(teacherActorUid, selectedAssignment.id)
        : null;
    setAssignments(cached?.assignments ?? []);
    setDocuments(cached?.documents ?? []);
    setRoster(cached?.roster ?? []);
    setSectionAttendanceSessions(cached?.sectionAttendanceSessions ?? []);
    if (cached?.incomingAlerts) {
      setIncomingAlerts(cached.incomingAlerts);
    }
    if (activeTab === 'submissions') {
      setActiveTab('assignments');
    }
    if (
      activeAssignments.length === 0 &&
      !['dashboard', 'profile', 'join-subject', 'about-developer'].includes(activeTab)
    ) {
      setActiveTab('dashboard');
    }
  }, [teacherActorUid, currentUser.teacherStatus, selectedAssignment?.id, activeAssignments.length]);

  // Pre-warm Teacher sub-views immediately after mount (and right away for restored tab)
  useEffect(() => {
    if (currentUser.teacherStatus === 'revoked') return;
    if (activeTab !== 'dashboard') {
      preloadTeacherPortalModules();
      return;
    }
    const timer = window.setTimeout(() => {
      preloadTeacherPortalModules();
    }, 120);
    return () => window.clearTimeout(timer);
  }, [currentUser.teacherStatus, activeTab]);

  // Debounce-save Teacher operational snapshot per UID + active assignment for fast navigation & reload
  useEffect(() => {
    if (!teacherActorUid || !selectedAssignment?.id || currentUser.teacherStatus === 'revoked') return;
    const timer = window.setTimeout(() => {
      saveInstantTeacherPortalSnapshot({
        uid: teacherActorUid,
        assignmentId: selectedAssignment.id,
        activeAssignments,
        activeSubjects,
        assignments,
        documents,
        roster,
        sectionAttendanceSessions,
        incomingAlerts,
      });
    }, 300);
    return () => window.clearTimeout(timer);
  }, [
    teacherActorUid,
    currentUser.teacherStatus,
    selectedAssignment?.id,
    activeAssignments,
    activeSubjects,
    assignments,
    documents,
    roster,
    sectionAttendanceSessions,
    incomingAlerts,
  ]);

  useEffect(() => {
    if (reactivationFocusTick > 0) {
      setActiveTab('dashboard');
    }
  }, [reactivationFocusTick]);

  // 1. Subscribe to Assignments scoped strictly to selectedSubject + class/section
  useEffect(() => {
    if (!selectedSubject || !selectedAssignment) {
      setAssignments([]);
      return;
    }
    const unsubscribe = subscribeToTeacherAssignments(
      {
        id: selectedSubject.id,
        name: selectedSubject.name,
        code: selectedSubject.code,
        assignmentId: selectedAssignment.id,
        classId: selectedAssignment.classId || selectedSubject.classId,
        className: selectedAssignment.className || selectedSubject.className,
        sectionId: selectedAssignment.sectionId || selectedSubject.sectionId,
        sectionName: selectedAssignment.sectionName || selectedSubject.sectionName,
        targetClass: selectedAssignment.assignedClass || selectedSubject.assignedClass,
        hasMultipleSectionsForSameSubject,
      },
      (asgs) => {
        setAssignments(asgs);
      }
    );
    return () => unsubscribe();
  }, [
    selectedSubject?.id,
    selectedSubject?.name,
    selectedSubject?.code,
    selectedSubject?.classId,
    selectedSubject?.sectionId,
    selectedAssignment?.id,
    selectedAssignment?.classId,
    selectedAssignment?.className,
    selectedAssignment?.sectionId,
    selectedAssignment?.sectionName,
    selectedAssignment?.assignedClass,
    hasMultipleSectionsForSameSubject,
  ]);

  // 2. Subscribe to Documents scoped strictly to selectedSubject + class/section
  useEffect(() => {
    if (!selectedSubject || !selectedAssignment) {
      setDocuments([]);
      return;
    }
    const unsubscribe = subscribeToTeacherDocuments(
      {
        id: selectedSubject.id,
        name: selectedSubject.name,
        code: selectedSubject.code,
        assignmentId: selectedAssignment.id,
        classId: selectedAssignment.classId || selectedSubject.classId,
        className: selectedAssignment.className || selectedSubject.className,
        sectionId: selectedAssignment.sectionId || selectedSubject.sectionId,
        sectionName: selectedAssignment.sectionName || selectedSubject.sectionName,
        targetClass: selectedAssignment.assignedClass || selectedSubject.assignedClass,
        hasMultipleSectionsForSameSubject,
      },
      (docs) => {
        setDocuments(docs);
      }
    );
    return () => unsubscribe();
  }, [
    selectedSubject?.id,
    selectedSubject?.name,
    selectedSubject?.code,
    selectedSubject?.classId,
    selectedSubject?.sectionId,
    selectedAssignment?.id,
    selectedAssignment?.classId,
    selectedAssignment?.className,
    selectedAssignment?.sectionId,
    selectedAssignment?.sectionName,
    selectedAssignment?.assignedClass,
    hasMultipleSectionsForSameSubject,
  ]);

  // 3. Fetch roster strictly scoped to active assignment's exact section in real-time
  useEffect(() => {
    const targetSectionId = selectedAssignment?.sectionId || selectedSubject?.sectionId || '';
    const targetClassName = selectedAssignment?.className || selectedSubject?.className || '';
    const targetSectionName = selectedAssignment?.sectionName || selectedSubject?.sectionName || '';
    const targetClass = selectedAssignment
      ? selectedAssignment.assignedClass ||
        selectedSubject?.assignedClass ||
        (targetClassName && targetSectionName
          ? formatSectionDisplayLabel(targetClassName, targetSectionName)
          : '') ||
        currentUser.assignedClass ||
        ''
      : '';

    if (!targetSectionId && (!targetClass || targetClass.trim().toLowerCase() === 'all')) {
      setRoster([]);
      return;
    }

    const unsubscribe = subscribeToRealClassStudents(
      targetClass,
      undefined,
      (students) => {
        setRoster(students);
      },
      {
        sectionId: targetSectionId || undefined,
        classId: selectedAssignment?.classId || selectedSubject?.classId || undefined,
        className: targetClassName || undefined,
        sectionName: targetSectionName || undefined,
        mode: 'cached_ttl',
        ttlMs: 12 * 60 * 1000,
        gracePeriodMs: 90_000,
        teacherScoped: true,
      }
    );
    const unsubAttendance = targetClass
      ? subscribeToClassAttendance(
          targetClass,
          (sessions) => {
            setSectionAttendanceSessions(sessions);
          },
          {
            sectionId: targetSectionId || undefined,
            liveWindowDays: 2,
            recentOnly: !historyRequested,
            pauseOnHidden: true,
            gracePeriodMs: 90_000,
          }
        )
      : () => {
          setSectionAttendanceSessions([]);
        };
    return () => {
      unsubscribe();
      unsubAttendance();
    };
  }, [
    historyRequested,
    selectedAssignment?.id,
    selectedAssignment?.sectionId,
    selectedAssignment?.classId,
    selectedAssignment?.className,
    selectedAssignment?.sectionName,
    selectedAssignment?.assignedClass,
    selectedSubject?.sectionId,
    selectedSubject?.classId,
    selectedSubject?.className,
    selectedSubject?.sectionName,
    selectedSubject?.assignedClass,
    currentUser.assignedClass,
  ]);

  // 5. Subscribe to CR/GR arrival reminder records for dashboard summary
  useEffect(() => {
    if (!currentUser.email && !teacherActorUid) return;
    const unsubscribe = subscribeToTeacherIncomingAlerts(
      currentUser.email,
      (alerts) => {
        setIncomingAlerts(alerts);
      },
      teacherActorUid
    );
    return () => unsubscribe();
  }, [currentUser.email, teacherActorUid]);

  // 6. Verify & heal Web Push subscription silently on authenticated portal / PWA boot & reconnect
  useEffect(() => {
    if (!teacherActorUid || currentUser.teacherStatus === 'revoked') return;
    const runTeacherPushSync = (forceReplayMissed = false) => {
      if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
      void syncExistingPushSubscription({
        uid: teacherActorUid,
        email: currentUser.email,
        role: 'teacher',
        roles: currentUser.roles || ['teacher'],
        classId: selectedAssignment?.classId || null,
        sectionId: selectedAssignment?.sectionId || null,
        assignedClass: selectedAssignment?.assignedClass || null,
        forceReplayMissed,
      });
    };
    runTeacherPushSync(false);
    const handleOnlineReconnect = () => runTeacherPushSync(true);
    window.addEventListener('online', handleOnlineReconnect);
    return () => {
      window.removeEventListener('online', handleOnlineReconnect);
    };
  }, [
    teacherActorUid,
    currentUser.teacherStatus,
    currentUser.email,
    selectedAssignment?.classId,
    selectedAssignment?.sectionId,
    selectedAssignment?.assignedClass,
  ]);

  // 7. Scheduled PKT teacher summaries (7:00 AM PKT) & per-class T-30m reminders are dispatched
  // exclusively by the server-side external cron-job.org scheduler (`POST /api/notifications/scheduler/tick`).
  // Browser-side polling is intentionally disabled so scheduled alerts work when all tabs are closed.

  const handleOpenSubmissions = (asg: AssignmentItem) => {
    startTransition(() => {
      setSelectedAssignmentForSubmissions(asg);
      setActiveTab('submissions');
    });
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const navigateTo = (tab: TeacherTabType) => {
    setIsOpenCreateAsgModal(false);
    setIsOpenUploadDocModal(false);
    setIsHamburgerOpen(false);
    setIsSwitcherOpen(false);
    startTransition(() => {
      setActiveTab(tab);
    });
    window.scrollTo({ top: 0, behavior: 'auto' });
  };

  // Immediate Dashboard Quick Action handlers: switch to target workspace and open modal in the same synchronous render frame
  const handleQuickCreateAssignment = () => {
    setIsHamburgerOpen(false);
    setIsSwitcherOpen(false);
    setIsOpenUploadDocModal(false);
    startTransition(() => {
      setActiveTab('assignments');
      setIsOpenCreateAsgModal(true);
    });
    window.scrollTo({ top: 0, behavior: 'auto' });
  };

  const handleQuickUploadDocument = () => {
    setIsHamburgerOpen(false);
    setIsSwitcherOpen(false);
    setIsOpenCreateAsgModal(false);
    startTransition(() => {
      setActiveTab('documents');
      setIsOpenUploadDocModal(true);
    });
    window.scrollTo({ top: 0, behavior: 'auto' });
  };

  const handleJoinSuccessGoToDashboard = (newAssignment?: SubjectTeacherAssignment) => {
    if (newAssignment?.id) {
      switchSubject(newAssignment.id);
    }
    navigateTo('dashboard');
  };

  if (currentUser.teacherStatus === 'revoked') {
    return null;
  }

  // Loading Screen while resolving faculty subjects
  if (isLoadingSubjects) {
    return (
      <div className="min-h-screen bg-[#F8F0E5] text-[#38271C] flex items-center justify-center p-4">
        <div className="bg-[#FFFDF9] border border-[#E6D8C7] rounded-3xl p-8 max-w-sm w-full text-center shadow-sm space-y-3">
          <AwkumEmblem size={44} className="mx-auto animate-pulse" />
          <h2 className="font-serif font-bold text-base text-[#38271C]">AWKUM ClassHub</h2>
          <p className="text-xs text-[#806A56] font-medium">
            Verifying faculty credentials and retrieving assigned subjects...
          </p>
        </div>
      </div>
    );
  }

  // Sync Error fallback before initial authoritative confirmation (never misclassify offline/error as revoked!)
  if (syncError && !hasSyncedOnce && activeAssignments.length === 0) {
    return (
      <div className="min-h-screen bg-[#F8F0E5] text-[#38271C] flex items-center justify-center p-4">
        <div className="bg-[#FFFDF9] border border-[#E6D8C7] rounded-3xl p-7 max-w-md w-full text-center shadow-sm space-y-4">
          <div className="w-12 h-12 rounded-2xl bg-amber-100 text-amber-800 flex items-center justify-center mx-auto border border-amber-200">
            <AlertCircle className="w-6 h-6" />
          </div>
          <div className="space-y-1">
            <h2 className="font-serif font-bold text-lg text-[#38271C]">
              {!isOnline ? 'Offline — Cached Subjects Unavailable' : 'Unable to Verify Teaching Assignments'}
            </h2>
            <p className="text-xs text-[#806A56] leading-relaxed">
              {!isOnline
                ? 'You are currently offline and no cached teaching assignments were saved on this device yet. Reconnect once to sync your subjects for offline access.'
                : `${syncError} Please check your connection and retry loading your faculty workspace.`}
            </p>
          </div>
          <div className="flex flex-col sm:flex-row items-center justify-center gap-2 pt-1">
            <button
              type="button"
              onClick={() => void refreshAssignments()}
              className="w-full sm:w-auto min-h-[44px] px-5 py-2.5 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] text-xs font-bold rounded-xl transition-colors cursor-pointer flex items-center justify-center gap-2"
            >
              <RefreshCw className="w-4 h-4" />
              <span>Retry Sync</span>
            </button>
            <button
              type="button"
              onClick={onLogout}
              className="w-full sm:w-auto min-h-[44px] px-4 py-2.5 bg-white border border-[#E6D8C7] text-[#C84B31] hover:bg-[#FDE8E4] text-xs font-bold rounded-xl transition-colors cursor-pointer"
            >
              Sign Out
            </button>
          </div>
        </div>
      </div>
    );
  }

  // Empty State: Authenticated teacher with 0 active subject assignments
  if (!selectedSubject || !selectedAssignment || activeAssignments.length === 0) {
    const isAllSubjectsRevoked = revocationNoticeMode === 'all_subjects_revoked';

    return (
      <div className="min-h-screen w-full bg-[#F8F0E5] text-[#38271C] flex flex-col justify-between selection:bg-[#493222] selection:text-[#FFF9F1]">
        <div className="w-full flex-1 flex flex-col pb-12">
          <header className="sticky top-0 z-30 bg-[#FFFDF9]/95 backdrop-blur-md border-b border-[#E6D8C7] px-4 md:px-6 py-2.5 shadow-2xs">
            <div className="max-w-6xl mx-auto flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <AwkumEmblem size={32} />
                <div className="flex flex-col leading-tight">
                  <span className="font-serif font-bold text-sm tracking-wide text-[#38271C]">
                    AWKUM ClassHub
                  </span>
                  <span className="text-[10px] font-semibold text-[#806A56]">
                    Teacher Portal · {isAllSubjectsRevoked ? 'Subject Access Status' : 'Faculty Verification'}
                  </span>
                </div>
              </div>

              <div className="flex items-center gap-2">
                <ThemeToggle />
                {activeTab === 'profile' || activeTab === 'about-developer' ? (
                  <button
                    type="button"
                    onClick={() => setActiveTab('dashboard')}
                    className="min-h-[40px] px-3 py-1.5 bg-[#FFF9F1] border border-[#E6D8C7] text-[#493222] hover:bg-[#EFE3D3] rounded-xl text-xs font-bold transition-colors cursor-pointer"
                  >
                    Back
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      onClick={() => setActiveTab('about-developer')}
                      className="min-h-[40px] px-2.5 py-1.5 bg-[#FFF9F1] border border-[#E6D8C7] text-[#38271C] hover:bg-[#EFE3D3] rounded-xl text-xs font-bold transition-colors cursor-pointer flex items-center gap-1.5"
                      title="About Developer"
                      aria-label="About Developer"
                    >
                      <Code2 className="w-3.5 h-3.5 text-[#493222]" />
                      <span className="hidden sm:inline">About Developer</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setActiveTab('profile')}
                      className="min-h-[40px] px-3 py-1.5 bg-[#FFF9F1] border border-[#E6D8C7] text-[#38271C] hover:bg-[#EFE3D3] rounded-xl text-xs font-bold transition-colors cursor-pointer flex items-center gap-1.5"
                    >
                      <User className="w-3.5 h-3.5" />
                      <span>Profile</span>
                    </button>
                  </>
                )}

                <button
                  type="button"
                  onClick={() => setIsFirestoreDiagnosticsOpen(true)}
                  aria-label="Open Firestore Client Diagnostics"
                  title="Firestore Diagnostics"
                  className="min-w-[40px] min-h-[40px] px-2.5 py-1.5 bg-[#FFF9F1] border border-[#E6D8C7] text-[#38271C] hover:bg-[#EFE3D3] rounded-xl text-xs font-bold transition-colors cursor-pointer flex items-center justify-center gap-1.5"
                >
                  <Activity className="w-3.5 h-3.5 text-[#493222]" />
                  <span className="hidden sm:inline">Diagnostics</span>
                </button>

                <button
                  type="button"
                  onClick={onLogout}
                  className="min-h-[40px] px-3 py-1.5 bg-[#FFF9F1] border border-[#E6D8C7] text-[#C84B31] hover:bg-[#FDE8E4] rounded-xl text-xs font-bold transition-colors cursor-pointer flex items-center gap-1.5"
                  title="Sign Out"
                >
                  <LogOut className="w-3.5 h-3.5" />
                  <span>Sign Out</span>
                </button>
              </div>
            </div>
          </header>

          <OfflineBanner
            isOnline={isOnline}
            lastSyncedAt={initialTeacherCache?.savedAt ?? null}
            message="Showing cached faculty profile & assignment status. Reconnect to sync changes."
          />

          <main className="p-4 md:p-8 flex-1 flex flex-col justify-center max-w-3xl w-full mx-auto">
            {activeTab === 'about-developer' ? (
              <Suspense
                fallback={
                  <div className="p-6 text-center text-xs text-[#806A56]">
                    Loading developer profile...
                  </div>
                }
              >
                <DeveloperProfileView
                  onBack={() => setActiveTab('dashboard')}
                  backLabel="Back to Teacher Portal"
                />
              </Suspense>
            ) : activeTab === 'profile' ? (
              <Suspense fallback={<TeacherTabLoadingFallback />}>
                <TeacherProfileView
                  teacher={effectiveTeacherUser}
                  assignedSubjectsList={[]}
                  activeAssignments={[]}
                  onProfileImageUpdated={(meta) => setProfileImageOverride(meta)}
                  onLogout={onLogout}
                />
              </Suspense>
            ) : activeTab === 'join-subject' && !isAllSubjectsRevoked ? (
              <Suspense fallback={<TeacherTabLoadingFallback />}>
                <JoinAnotherSubjectView
                  currentUser={currentUser}
                  onSuccessGoToDashboard={handleJoinSuccessGoToDashboard}
                  onCancel={() => setActiveTab('dashboard')}
                  refreshAssignments={refreshAssignments}
                />
              </Suspense>
            ) : isAllSubjectsRevoked ? (
              <div
                role="alert"
                className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl p-6 sm:p-8 shadow-sm space-y-5 text-center"
              >
                <div className="w-16 h-16 rounded-2xl bg-[#FDE8E4] text-[#C84B31] flex items-center justify-center mx-auto border border-[#C84B31]/30 shadow-xs">
                  <AlertCircle className="w-8 h-8" />
                </div>

                <div className="space-y-2">
                  <div className="inline-flex items-center gap-1.5 px-3 py-1 bg-[#FDE8E4] text-[#A73B24] border border-[#C84B31]/30 rounded-full text-[11px] font-bold">
                    <span>Teaching Subject Access Revoked · 0 Active Assignments</span>
                  </div>
                  <h1 className="text-xl sm:text-2xl font-bold text-[#38271C] pt-1">
                    No Active Teaching Assignments
                  </h1>
                  <p className="text-xs sm:text-sm text-[#493222] max-w-md mx-auto leading-relaxed font-medium">
                    Your access to all assigned teaching subjects has been revoked. Please contact your institution&apos;s administration.
                  </p>
                  <p className="text-[11px] text-[#806A56] max-w-md mx-auto leading-relaxed">
                    Your faculty account, profile photo, and historical academic records remain preserved. Subject teaching actions are unavailable until a new subject assignment is authorized.
                  </p>
                </div>

                <div className="bg-white border border-[#E6D8C7] rounded-2xl p-4 text-left space-y-2 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[#806A56]">Faculty Name:</span>
                    <span className="font-bold text-[#38271C]">{currentUser.name || 'Faculty Member'}</span>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[#806A56]">Registered Email:</span>
                    <span className="font-mono font-bold text-[#38271C] truncate">{currentUser.email}</span>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[#806A56]">Active Teaching Subjects:</span>
                    <span className="font-bold text-[#C84B31]">0 Assigned</span>
                  </div>
                  {currentUser.lastRevokedSubjectName && (
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[#806A56]">Last Revoked Subject:</span>
                      <span className="font-semibold text-[#38271C]">{currentUser.lastRevokedSubjectName}</span>
                    </div>
                  )}
                </div>

                <div className="flex flex-col sm:flex-row items-center justify-center gap-2 pt-2">
                  <button
                    type="button"
                    onClick={() => void refreshAssignments()}
                    className="w-full sm:w-auto min-h-[44px] px-5 py-2.5 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] text-xs font-bold rounded-xl transition-all shadow-xs cursor-pointer flex items-center justify-center gap-2"
                  >
                    <RefreshCw className="w-3.5 h-3.5" />
                    <span>Refresh Assignments</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setActiveTab('profile')}
                    className="w-full sm:w-auto min-h-[44px] px-4 py-2.5 bg-white border border-[#E6D8C7] hover:bg-[#F3E9DD] text-[#38271C] text-xs font-bold rounded-xl transition-all cursor-pointer flex items-center justify-center gap-2"
                  >
                    <User className="w-3.5 h-3.5" />
                    <span>View Profile</span>
                  </button>
                </div>
              </div>
            ) : (
              <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl p-6 shadow-sm space-y-5 text-center">
                <div className="w-16 h-16 rounded-2xl bg-amber-100 text-amber-800 flex items-center justify-center mx-auto border border-amber-200 shadow-xs">
                  <BookOpen className="w-8 h-8" />
                </div>

                <div className="space-y-1">
                  <div className="inline-flex items-center gap-1.5 px-3 py-1 bg-amber-50 text-amber-900 border border-amber-200 rounded-full text-[11px] font-bold">
                    <span>Faculty Verified · Awaiting Subject Allocation</span>
                  </div>
                  <h1 className="text-xl sm:text-2xl font-bold text-[#38271C] pt-2">
                    No Active Subject Assigned
                  </h1>
                  <p className="text-xs text-[#806A56] max-w-md mx-auto leading-relaxed">
                    Your university faculty account is active. You can redeem an institutional
                    subject invitation below or wait for the Master Admin to assign a course.
                  </p>
                </div>

                <div className="bg-white border border-[#E6D8C7] rounded-2xl p-4 text-left space-y-2 text-xs">
                  <div className="flex items-center justify-between">
                    <span className="text-[#806A56]">Faculty Name:</span>
                    <span className="font-bold text-[#38271C]">{currentUser.name || 'Faculty Member'}</span>
                  </div>
                  <div className="flex items-center justify-between">
                    <span className="text-[#806A56]">Registered Email:</span>
                    <span className="font-mono font-bold text-[#38271C]">{currentUser.email}</span>
                  </div>
                  <div className="flex items-center justify-between">
                    <span className="text-[#806A56]">Department:</span>
                    <span className="font-medium text-[#38271C]">
                      {currentUser.department || 'Department of Computer Science / SE'}
                    </span>
                  </div>
                </div>

                <div className="flex flex-col sm:flex-row items-center justify-center gap-2 pt-2">
                  <button
                    type="button"
                    onClick={() => setActiveTab('join-subject')}
                    className="w-full sm:w-auto min-h-[44px] px-5 py-2.5 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] text-xs font-bold rounded-xl transition-all shadow-xs cursor-pointer flex items-center justify-center gap-2"
                  >
                    <BookPlus className="w-4 h-4 text-amber-300" />
                    <span>Join Another Subject</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => void refreshAssignments()}
                    className="w-full sm:w-auto min-h-[44px] px-4 py-2.5 bg-white border border-[#E6D8C7] hover:bg-[#F3E9DD] text-[#38271C] text-xs font-bold rounded-xl transition-all cursor-pointer flex items-center justify-center gap-2"
                  >
                    <RefreshCw className="w-3.5 h-3.5" />
                    <span>Refresh Assignments</span>
                  </button>
                </div>
              </div>
            )}
          </main>
        </div>
        {isFirestoreDiagnosticsOpen && (
          <Suspense fallback={null}>
            <FirestoreClientDiagnosticsModal
              isOpen={isFirestoreDiagnosticsOpen}
              onClose={() => setIsFirestoreDiagnosticsOpen(false)}
              portalLabel="Teacher Portal"
            />
          </Suspense>
        )}
      </div>
    );
  }

  const activeClassSectionBadge = formatTeacherClassSectionBadge(selectedAssignment);
  const activeSectionTitle =
    activeTab === 'dashboard'
      ? 'Dashboard'
      : activeTab === 'today-classes'
        ? "My Schedule"
        : activeTab === 'students'
          ? 'Students Roster'
          : activeTab === 'documents'
            ? 'Documents Library'
            : activeTab === 'assignments'
              ? 'Tasks & Grading'
              : activeTab === 'submissions'
                ? 'Assignment Submissions'
                : activeTab === 'profile'
                  ? 'Faculty Profile'
                  : activeTab === 'join-subject'
                    ? 'Add Another Subject'
                    : 'About Developer';

  const cleanTeacherFirstName = (
    currentUser.name && !currentUser.name.includes('@')
      ? currentUser.name
      : currentUser.email
        ? currentUser.email
            .split('@')[0]
            .replace(/[._-]/g, ' ')
            .replace(/\d+/g, '')
            .trim()
            .replace(/\b\w/g, (c) => c.toUpperCase())
        : 'Teacher'
  ).split(' ')[0];

  return (
    <div className="min-h-screen w-full bg-[#F8F0E5] text-[#38271C] flex flex-col md:flex-row selection:bg-[#493222] selection:text-[#FFF9F1]">
      {/* Desktop Sidebar: visible on md: (768px) and wider */}
      <div className="hidden md:block shrink-0">
        <TeacherDesktopSidebar
          activeTab={activeTab}
          onNavigateTab={navigateTo}
          currentUser={currentUser}
          effectiveTeacherUser={effectiveTeacherUser}
          effectiveProfileImage={effectiveProfileImage}
          activeSubjects={activeSubjects}
          activeAssignments={activeAssignments}
          selectedAssignment={selectedAssignment}
          onSwitchSubject={switchSubject}
          rosterCount={roster.length}
          documentsCount={documents.length}
          assignmentsCount={assignments.length}
          onOpenFirestoreDiagnostics={() => setIsFirestoreDiagnosticsOpen(true)}
          onLogout={onLogout}
        />
      </div>
      {/* Accessible Hamburger Navigation Drawer */}
      {isHamburgerOpen && (
        <div
          className="fixed inset-0 z-50 flex"
          role="dialog"
          aria-modal="true"
          aria-label="Teacher Portal Navigation Menu"
        >
          <div
            className="fixed inset-0 bg-[#38271C]/45 backdrop-blur-xs"
            onClick={() => setIsHamburgerOpen(false)}
          />
          <aside className="relative z-10 w-72 max-w-[85vw] bg-[#FFFDF9] border-r border-[#E6D8C7] h-full flex flex-col justify-between shadow-2xl">
            <div className="p-4 space-y-5 overflow-y-auto">
              <div className="flex items-center justify-between pb-3 border-b border-[#E6D8C7]">
                <div className="flex items-center gap-2.5">
                  <AwkumEmblem size={30} />
                  <div className="leading-tight">
                    <span className="font-serif font-bold text-sm text-[#38271C] block">
                      AWKUM ClassHub
                    </span>
                    <span className="text-[10px] font-semibold text-[#806A56]">
                      Teacher Portal Menu
                    </span>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setIsHamburgerOpen(false)}
                  aria-label="Close menu"
                  className="min-w-[44px] min-h-[44px] flex items-center justify-center rounded-xl text-[#806A56] hover:text-[#38271C] hover:bg-[#F3E9DD] cursor-pointer"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>

              {/* Navigation Links */}
              <div className="space-y-1">
                <span className="px-3 text-[10px] font-bold uppercase tracking-wider text-[#806A56] block pb-1">
                  Subject Workspace
                </span>

                {(
                  [
                    { id: 'dashboard', label: 'Dashboard', icon: LayoutDashboard },
                    { id: 'today-classes', label: "My Schedule", icon: CalendarDays },
                    { id: 'students', label: 'Students Roster', icon: Users },
                    { id: 'documents', label: 'Documents Library', icon: FileText },
                    { id: 'assignments', label: 'Tasks & Grading', icon: ClipboardList },
                    { id: 'profile', label: 'Faculty Profile', icon: User },
                    { id: 'about-developer', label: 'About Developer', icon: Code2 },
                  ] as Array<{ id: TeacherTabType; label: string; icon: any }>
                ).map((item) => {
                  const Icon = item.icon;
                  const isActive =
                    activeTab === item.id ||
                    (item.id === 'assignments' && activeTab === 'submissions');
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => navigateTo(item.id)}
                      className={`w-full min-h-[44px] px-3.5 py-2.5 rounded-xl text-xs font-bold flex items-center gap-3 transition-colors cursor-pointer ${
                        isActive
                          ? 'bg-[#493222] text-[#FFF9F1] shadow-2xs'
                          : 'text-[#38271C] hover:bg-[#EFE3D3]/70'
                      }`}
                    >
                      <Icon className="w-4 h-4 shrink-0" />
                      <span>{item.label}</span>
                    </button>
                  );
                })}
              </div>

              {/* Subject Expansion Section */}
              <div className="pt-3 border-t border-[#E6D8C7] space-y-2">
                <span className="px-3 text-[10px] font-bold uppercase tracking-wider text-[#806A56] block">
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
                        onClick={() => {
                          switchSubject(assignment.id);
                          setIsHamburgerOpen(false);
                        }}
                        className={`w-full px-3 py-2 rounded-xl text-left border transition-colors cursor-pointer flex items-center justify-between gap-2 ${
                          isSelected
                            ? 'bg-[#EFE3D3] border-[#493222]/40 text-[#38271C]'
                            : 'bg-white border-[#E6D8C7] hover:bg-[#F8F0E5] text-[#38271C]'
                        }`}
                      >
                        <div className="min-w-0">
                          <div className="text-xs font-bold truncate">
                            {assignment.subjectCode ? `${assignment.subjectCode} — ` : ''}
                            {assignment.subjectName}
                          </div>
                          <div className="text-[10px] font-bold text-[#493222] truncate mt-0.5">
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
                  onClick={() => navigateTo('join-subject')}
                  className={`w-full min-h-[44px] px-3.5 py-2.5 rounded-xl text-xs font-bold flex items-center gap-3 border transition-colors cursor-pointer ${
                    activeTab === 'join-subject'
                      ? 'bg-[#493222] text-[#FFF9F1] border-[#493222]'
                      : 'bg-[#FFF9F1] border-[#D8C7B4] text-[#493222] hover:bg-[#EFE3D3]'
                  }`}
                >
                  <BookPlus className="w-4 h-4 shrink-0 text-amber-600" />
                  <span>Add Another Subject</span>
                </button>
              </div>
            </div>

            <div className="p-4 border-t border-[#E6D8C7] space-y-2">
              <button
                type="button"
                onClick={() => {
                  setIsHamburgerOpen(false);
                  setIsFirestoreDiagnosticsOpen(true);
                }}
                aria-label="Open Firestore Client Diagnostics"
                className="w-full min-h-[44px] px-3.5 py-2.5 rounded-xl text-xs font-bold text-[#38271C] bg-[#FFF9F1] hover:bg-[#EFE3D3] border border-[#E6D8C7] flex items-center justify-center gap-2 transition-colors cursor-pointer touch-manipulation"
              >
                <Activity className="w-4 h-4 text-[#493222]" />
                <span>Firestore Diagnostics</span>
              </button>
              <button
                type="button"
                onClick={onLogout}
                className="w-full min-h-[44px] px-3.5 py-2.5 rounded-xl text-xs font-bold text-[#C84B31] bg-[#FDE8E4]/60 hover:bg-[#FDE8E4] flex items-center justify-center gap-2 transition-colors cursor-pointer"
              >
                <LogOut className="w-4 h-4" />
                <span>Sign Out</span>
              </button>
            </div>
          </aside>
        </div>
      )}

      <div className="flex-1 flex flex-col min-w-0 w-full">
        {/* Top Header Bar + Persistent Global Subject Switcher */}
        <header className="sticky top-0 z-30 bg-[#FFFDF9]/95 backdrop-blur-md border-b border-[#E6D8C7] shadow-2xs">
          {/* Mobile Header Row (< 768px) */}
          <div className="px-4 py-2.5 flex items-center justify-between gap-2 md:hidden">
            {/* Left: Hamburger + AWKUM Teacher Brand */}
            <div className="flex items-center gap-2 min-w-0">
              <button
                type="button"
                onClick={() => setIsHamburgerOpen(true)}
                aria-label="Open Teacher Navigation Menu"
                aria-expanded={isHamburgerOpen}
                className="min-w-[44px] min-h-[44px] -ml-1.5 flex items-center justify-center rounded-xl text-[#38271C] hover:bg-[#EFE3D3] transition-colors cursor-pointer shrink-0"
              >
                <Menu className="w-5 h-5" />
              </button>

              <AwkumEmblem size={30} />
              <div className="flex flex-col leading-tight min-w-0">
                <span className="font-serif font-bold text-sm tracking-wide text-[#38271C]">
                  AWKUM ClassHub
                </span>
                <span className="text-[10px] font-semibold text-[#806A56] truncate">
                  Teacher Portal · {currentUser.name || 'Faculty'}
                </span>
              </div>
            </div>

            {/* Right: Teacher Profile Avatar & Sign Out */}
            <div className="flex items-center gap-1 sm:gap-1.5 shrink-0">
<ThemeToggle />

              <button
                type="button"
                onClick={() => navigateTo('profile')}
                className="flex items-center gap-2 p-1 rounded-xl hover:bg-[#F3E9DD] transition-colors cursor-pointer"
                title="View Teacher Profile"
              >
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
                  size="xs"
                  shape="circle"
                  tone="dark"
                  className="w-8 h-8 border-[#D8C7B4]"
                />
                <div className="hidden sm:flex flex-col text-right leading-tight">
                  <span className="font-bold text-xs text-[#38271C]">
                    {(currentUser.name && !currentUser.name.includes('@')
                      ? currentUser.name
                      : currentUser.email
                      ? currentUser.email
                          .split('@')[0]
                          .replace(/[._-]/g, ' ')
                          .replace(/\d+/g, '')
                          .trim()
                          .replace(/\b\w/g, (c) => c.toUpperCase())
                      : 'Teacher'
                    ).split(' ')[0]}
                  </span>
                  <span className="text-[9px] text-[#668064] font-semibold">Faculty</span>
                </div>
              </button>

              <button
                type="button"
                onClick={onLogout}
                className="min-w-[40px] min-h-[40px] flex items-center justify-center text-[#806A56] hover:text-[#C84B31] hover:bg-[#FDE8E4] rounded-xl transition-colors cursor-pointer"
                title="Sign Out"
                aria-label="Sign Out"
              >
                <LogOut className="w-4 h-4" />
              </button>
            </div>
          </div>

          {/* Persistent "Currently Managing" Class & Section Bar (mobile + desktop switcher) */}
          <div
            ref={switcherRef}
            className="relative px-4 md:px-6 py-2 bg-[#EFE3D3]/65 md:bg-[#FFFDF9] border-t md:border-t-0 border-[#E6D8C7] flex items-center justify-between gap-3"
          >
            {/* Desktop Left Breadcrumb + Active Subject Context */}
            <div className="hidden md:flex items-center gap-3 min-w-0">
              <div className="flex items-center gap-2 text-xs text-[#806A56] whitespace-nowrap">
                <span className="font-semibold text-[#806A56]">Teacher Portal</span>
                <span aria-hidden="true">/</span>
                <span className="font-bold text-[#38271C] text-sm tracking-tight">
                  {activeSectionTitle}
                </span>
              </div>
              <span className="h-4 w-px bg-[#D8C7B4]" aria-hidden="true" />
              <div className="flex items-center gap-2 min-w-0">
                <span className="text-xs font-extrabold text-[#38271C] truncate max-w-[260px] lg:max-w-[360px]">
                  {selectedAssignment.subjectCode ? `${selectedAssignment.subjectCode} — ` : ''}
                  {selectedAssignment.subjectName}
                </span>
                <span className="px-2 py-0.5 bg-[#493222] text-[#FFF9F1] text-[10px] font-bold rounded-md tracking-tight shrink-0">
                  {activeClassSectionBadge}
                </span>
                {selectedAssignment.academicSession && (
                  <span className="hidden lg:inline text-[11px] font-semibold text-[#806A56] whitespace-nowrap">
                    · {selectedAssignment.academicSession}
                  </span>
                )}
              </div>
            </div>

            {/* Mobile Left Subject Context */}
            <div className="flex md:hidden items-center gap-2 min-w-0">
              <Layers className="w-3.5 h-3.5 text-[#493222] shrink-0" />
              <div className="min-w-0 leading-tight">
                <span className="text-[10px] font-bold uppercase tracking-wider text-[#806A56] block">
                  Currently Managing
                </span>
                <div className="flex items-center gap-1.5 flex-wrap mt-0.5">
                  <span className="text-xs font-extrabold text-[#38271C] truncate max-w-[200px] sm:max-w-[280px]">
                    {selectedAssignment.subjectCode ? `${selectedAssignment.subjectCode} — ` : ''}
                    {selectedAssignment.subjectName}
                  </span>
                  <span className="px-2 py-0.5 bg-[#493222] text-[#FFF9F1] text-[10px] font-bold rounded-md tracking-tight shrink-0">
                    {activeClassSectionBadge}
                  </span>
                  {selectedAssignment.academicSession && (
                    <span className="text-[10px] font-semibold text-[#806A56] hidden sm:inline">
                      · {selectedAssignment.academicSession}
                    </span>
                  )}
                </div>
              </div>
            </div>

            <div className="flex items-center gap-2.5 shrink-0">
              <span className="hidden md:block"><ThemeToggle /></span>
              {activeAssignments.length > 1 && (
                <>
                  <button
                    type="button"
                    onClick={() => setIsSwitcherOpen((prev) => !prev)}
                    aria-expanded={isSwitcherOpen}
                    aria-haspopup="listbox"
                    className="min-h-[38px] px-3 py-1.5 bg-[#FFFDF9] border border-[#D8C7B4] hover:border-[#493222] text-[#38271C] text-xs font-bold rounded-xl flex items-center gap-1.5 transition-colors cursor-pointer shrink-0 shadow-2xs"
                  >
                    <span>Switch Subject</span>
                    <ChevronDown
                      className={`w-3.5 h-3.5 transition-transform ${
                        isSwitcherOpen ? 'rotate-180' : ''
                      }`}
                    />
                  </button>

                  {isSwitcherOpen && (
                    <div
                      role="listbox"
                      aria-label="Active Teaching Subject Assignments"
                      className="absolute right-4 md:right-6 top-full mt-1.5 w-80 max-w-[calc(100vw-2rem)] bg-[#FFFDF9] border border-[#D8C7B4] rounded-2xl shadow-xl z-50 overflow-hidden"
                    >
                      <div className="px-3.5 py-2.5 bg-[#F8F0E5] border-b border-[#E6D8C7] flex items-center justify-between">
                        <span className="text-[11px] font-bold text-[#38271C]">
                          Assigned Teaching Subjects ({activeAssignments.length})
                        </span>
                        <span className="text-[10px] font-semibold text-[#806A56]">Select Active</span>
                      </div>

                      <div className="max-h-64 overflow-y-auto divide-y divide-[#E6D8C7]/60">
                        {activeAssignments.map((assignment) => {
                          const isSelected = assignment.id === selectedAssignment.id;
                          return (
                            <button
                              key={assignment.id}
                              type="button"
                              role="option"
                              aria-selected={isSelected}
                              onClick={() => {
                                switchSubject(assignment.id);
                                setIsSwitcherOpen(false);
                              }}
                              className={`w-full min-h-[44px] px-3.5 py-2.5 text-left flex items-center justify-between gap-2 transition-colors cursor-pointer ${
                                isSelected
                                  ? 'bg-[#EFE3D3]/80 text-[#38271C]'
                                  : 'hover:bg-[#F8F0E5] text-[#38271C]'
                              }`}
                            >
                              <div className="min-w-0">
                                <div className="text-xs font-bold truncate">
                                  {assignment.subjectCode ? `${assignment.subjectCode} — ` : ''}
                                  {assignment.subjectName}
                                </div>
                                <div className="text-[11px] font-semibold text-[#493222] truncate mt-0.5">
                                  {formatAssignmentSectionLabel(assignment)}
                                  {assignment.academicSession ? ` · ${assignment.academicSession}` : ''}
                                </div>
                              </div>
                              {isSelected && (
                                <Check className="w-4 h-4 text-[#668064] shrink-0" />
                              )}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </>
              )}

              {/* Desktop Profile Quick Button */}
              <button
                type="button"
                onClick={() => navigateTo('profile')}
                className="hidden md:flex items-center gap-2.5 p-1.5 pr-3 rounded-xl border border-[#E6D8C7] bg-[#FFFDF9] hover:bg-[#F3E9DD] transition-colors cursor-pointer"
                title="View Teacher Profile"
              >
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
                  size="xs"
                  shape="rounded"
                  tone="dark"
                  className="w-7 h-7 rounded-lg border border-[#D8C7B4]"
                />
                <div className="flex flex-col text-left leading-none">
                  <span className="text-xs font-bold text-[#38271C]">
                    {cleanTeacherFirstName}
                  </span>
                  <span className="text-[10px] font-semibold text-[#668064] mt-0.5">
                    Faculty
                  </span>
                </div>
              </button>
            </div>
          </div>
        </header>

        {/* Active subjects > 0: NEVER display any revocation notice, warning banner, or modal */}
        <OfflineBanner
          isOnline={isOnline}
          lastSyncedAt={initialTeacherCache?.savedAt ?? null}
          message="Showing cached subjects, student roster, documents, assignments & attendance."
        />

        <PushPermissionBanner
          uid={teacherActorUid}
          email={currentUser.email}
          role="teacher"
          roles={currentUser.roles || ['teacher']}
          classId={selectedAssignment?.classId || null}
          sectionId={selectedAssignment?.sectionId || null}
          assignedClass={selectedAssignment?.assignedClass || null}
          className="mx-4 mt-3 md:mx-6 md:mt-4 lg:mx-8"
        />

        {/* Main Content View Container */}
        <main className="p-4 pb-24 md:p-6 md:pb-10 lg:p-8 lg:pb-12 flex-1 w-full">
          <div className="w-full max-w-7xl mx-auto">
          {activeTab === 'dashboard' && (
            <TeacherDashboardView
              onAttendanceDateChange={(date) => {
                if (date && date < getRollingAttendanceCutoffDateStr(2)) setHistoryRequested(true);
              }}
              teacher={currentUser}
              assignedSubjectsList={activeSubjects}
              activeAssignments={activeAssignments}
              selectedAssignment={selectedAssignment}
              selectedSubject={selectedSubject}
              onSelectAssignment={(assignmentId) => switchSubject(assignmentId)}
              onSelectSubject={(subj) => {
                const match = activeAssignments.find(
                  (a) =>
                    (subj.assignmentId && a.id === subj.assignmentId) ||
                    (a.subjectId === subj.id &&
                      (a.assignedClass || '') === (subj.assignedClass || ''))
                );
                if (match) switchSubject(match.id);
              }}
              assignments={assignments}
              documents={documents}
              roster={roster}
              sectionAttendanceSessions={sectionAttendanceSessions}
              totalEnrolledStudents={roster.length}
              incomingAlerts={incomingAlerts}
              onNavigateTab={(tab) => navigateTo(tab)}
              onOpenCreateAssignment={handleQuickCreateAssignment}
              onOpenUploadDocument={handleQuickUploadDocument}
              onSelectAssignmentForSubmissions={handleOpenSubmissions}
            />
          )}

          {activeTab !== 'dashboard' && (
            <Suspense fallback={<TeacherTabLoadingFallback />}>
              {activeTab === 'join-subject' && (
                <JoinAnotherSubjectView
                  currentUser={currentUser}
                  onSuccessGoToDashboard={handleJoinSuccessGoToDashboard}
                  onCancel={() => navigateTo('dashboard')}
                  refreshAssignments={refreshAssignments}
                />
              )}

              {activeTab === 'today-classes' && (
                <TeacherTodaysClassesView
                  currentUser={effectiveTeacherUser}
                  onAttendance={(subjectId, label) => {
                    const assignment = activeAssignments.find(a => a.subjectId === subjectId && a.assignedClass === label);
                    if (!assignment) return false;
                    switchSubject(assignment.id);
                    navigateTo('dashboard');
                    setTimeout(() => document.getElementById('teacher-attendance')?.scrollIntoView(), 150);
                    return true;
                  }}
                  onBackToDashboard={() => navigateTo('dashboard')}
                />
              )}

              {activeTab === 'students' && (
                <TeacherStudentsView
                  key={selectedAssignment.id}
                  selectedSubject={selectedSubject}
                  roster={roster}
                  viewer={currentUser}
                  assignedSubjectsList={activeSubjects}
                  onBackToDashboard={() => navigateTo('dashboard')}
                  onRefreshRoster={() =>
                    refreshTeacherClassRosterCache(
                      selectedAssignment.sectionId || selectedSubject.sectionId
                    )
                  }
                />
              )}

              {activeTab === 'documents' && (
                <TeacherDocumentsView
                  key={selectedAssignment.id}
                  selectedSubject={selectedSubject}
                  teacher={currentUser}
                  documents={documents}
                  isOpenUploadModal={isOpenUploadDocModal}
                  onCloseUploadModal={() => setIsOpenUploadDocModal(false)}
                  onOpenUploadModal={() => setIsOpenUploadDocModal(true)}
                  onRefreshDocuments={() => refreshTeacherDocumentsCache(selectedSubject.id)}
                />
              )}

              {activeTab === 'assignments' && (
                <TeacherAssignmentsView
                  key={selectedAssignment.id}
                  selectedSubject={selectedSubject}
                  teacher={currentUser}
                  assignments={assignments}
                  isOpenCreateModal={isOpenCreateAsgModal}
                  onCloseCreateModal={() => setIsOpenCreateAsgModal(false)}
                  onOpenCreateModal={() => setIsOpenCreateAsgModal(true)}
                  onSelectAssignmentForSubmissions={handleOpenSubmissions}
                  onRefreshAssignments={() => refreshTeacherAssignmentsCache(selectedSubject.id)}
                />
              )}

              {activeTab === 'submissions' && selectedAssignmentForSubmissions && (() => {
                const liveSelectedAssignment =
                  assignments.find((a) => a.id === selectedAssignmentForSubmissions.id) ||
                  selectedAssignmentForSubmissions;
                return (
                  <TeacherSubmissionsView
                    key={`${selectedAssignment.id}_${liveSelectedAssignment.id}`}
                    selectedSubject={selectedSubject}
                    assignment={liveSelectedAssignment}
                    teacher={currentUser}
                    assignedSubjectsList={activeSubjects}
                    roster={roster}
                    onBackToAssignments={() => navigateTo('assignments')}
                  />
                );
              })()}

              {activeTab === 'profile' && (
                <TeacherProfileView
                  teacher={effectiveTeacherUser}
                  assignedSubjectsList={activeSubjects}
                  activeAssignments={activeAssignments}
                  onJoinAnotherSubject={() => navigateTo('join-subject')}
                  onProfileImageUpdated={(meta) => setProfileImageOverride(meta)}
                  onLogout={onLogout}
                />
              )}

              {activeTab === 'about-developer' && (
                <DeveloperProfileView
                  onBack={() => navigateTo('dashboard')}
                  backLabel="Back to Teacher Portal"
                />
              )}
            </Suspense>
          )}
          </div>
        </main>
      </div>

      {/* Docked Mobile Bottom Navigation Bar (mobile only) */}
      <nav className="md:hidden fixed bottom-0 left-0 right-0 z-40 bg-[#FFFDF9]/95 backdrop-blur-md border-t border-[#E6D8C7] py-2 px-3 shadow-lg">
        <div className="flex items-center justify-around">
          <button
            type="button"
            onClick={() => navigateTo('dashboard')}
            className={`flex flex-col items-center gap-1 py-1 px-3 rounded-xl transition-all cursor-pointer ${
              activeTab === 'dashboard' ? 'text-[#493222] font-bold' : 'text-[#806A56]'
            }`}
          >
            <LayoutDashboard
              className={`w-5 h-5 ${
                activeTab === 'dashboard' ? 'stroke-[2.2]' : 'stroke-[1.8]'
              }`}
            />
            <span className="text-[10px]">Dashboard</span>
          </button>

          <button
            type="button"
            onClick={() => navigateTo('students')}
            className={`flex flex-col items-center gap-1 py-1 px-3 rounded-xl transition-all cursor-pointer ${
              activeTab === 'students' ? 'text-[#493222] font-bold' : 'text-[#806A56]'
            }`}
          >
            <Users
              className={`w-5 h-5 ${activeTab === 'students' ? 'stroke-[2.2]' : 'stroke-[1.8]'}`}
            />
            <span className="text-[10px]">Students</span>
          </button>

          <button
            type="button"
            onClick={() => navigateTo('documents')}
            className={`flex flex-col items-center gap-1 py-1 px-3 rounded-xl transition-all cursor-pointer ${
              activeTab === 'documents' ? 'text-[#493222] font-bold' : 'text-[#806A56]'
            }`}
          >
            <FileText
              className={`w-5 h-5 ${
                activeTab === 'documents' ? 'stroke-[2.2]' : 'stroke-[1.8]'
              }`}
            />
            <span className="text-[10px]">Documents</span>
          </button>

          <button
            type="button"
            onClick={() => navigateTo('assignments')}
            className={`flex flex-col items-center gap-1 py-1 px-3 rounded-xl transition-all cursor-pointer ${
              activeTab === 'assignments' || activeTab === 'submissions'
                ? 'text-[#493222] font-bold'
                : 'text-[#806A56]'
            }`}
          >
            <ClipboardList
              className={`w-5 h-5 ${
                activeTab === 'assignments' || activeTab === 'submissions'
                  ? 'stroke-[2.2]'
                  : 'stroke-[1.8]'
              }`}
            />
            <span className="text-[10px]">Tasks</span>
          </button>

          <button
            type="button"
            onClick={() => navigateTo('profile')}
            className={`flex flex-col items-center gap-1 py-1 px-3 rounded-xl transition-all cursor-pointer ${
              activeTab === 'profile' ? 'text-[#493222] font-bold' : 'text-[#806A56]'
            }`}
          >
            <User
              className={`w-5 h-5 ${activeTab === 'profile' ? 'stroke-[2.2]' : 'stroke-[1.8]'}`}
            />
            <span className="text-[10px]">Profile</span>
          </button>
        </div>
      </nav>

      {/* Read-only Current Session Firestore Client Diagnostics Panel */}
      {isFirestoreDiagnosticsOpen && (
        <Suspense fallback={null}>
          <FirestoreClientDiagnosticsModal
            isOpen={isFirestoreDiagnosticsOpen}
            onClose={() => setIsFirestoreDiagnosticsOpen(false)}
            portalLabel="Teacher Portal"
          />
        </Suspense>
      )}
    </div>
  );
};

export const TeacherLayout: React.FC<TeacherLayoutProps> = (props) => {
  return (
    <TeacherSubjectProvider currentUser={props.currentUser}>
      <TeacherPortalShell {...props} />
    </TeacherSubjectProvider>
  );
};
