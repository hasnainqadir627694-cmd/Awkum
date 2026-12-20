import React, { useState, useEffect, useRef, lazy, Suspense, startTransition } from 'react';
import { AlertCircle, CheckCircle2 } from 'lucide-react';
import {
  StudentProfile,
  INITIAL_STUDENT,
  SUBJECTS,
  SCHEDULE_ITEMS,
  ScheduleItem,
  DocumentItem,
  AssignmentItem,
  DailyAttendanceRecord,
} from './data/portalData';
import {
  AdminUser,
  StudentEnrollment,
  SubjectConfig,
  UserRole,
  getUserRepresentativeType,
  isUserCR,
  isUserGR,
  isUserRepresentative,
  normalizeStudentGender,
} from './data/adminData';
import { Header } from './components/common/Header';
import { BottomNav, TabType } from './components/common/BottomNav';
import { SideDrawer } from './components/common/SideDrawer';
import { StudentDesktopSidebar } from './components/common/StudentDesktopSidebar';
import { DocumentPreviewModal } from './components/common/DocumentPreviewModal';
import { AssignmentDetailModal } from './components/common/AssignmentDetailModal';
import { db, auth, evaluateAccountSwitchCacheHygiene } from './lib/firebase';
import { signOut, onAuthStateChanged } from 'firebase/auth';
import {
  serverTimestamp,
  doc,
  setDoc,
  type QueryDocumentSnapshot,
  type DocumentData,
} from 'firebase/firestore';
import {
  resetAllSharedSubscriptions,
  setSharedCacheUserScope,
} from './lib/firestoreSharedCache';
import {
  resetClientFirestoreMetrics,
  setClientMetricsRole,
} from './lib/clientFirestoreMetrics';
import {
  subscribeToUserAccount,
  markCRAccessAcknowledged,
  markGRAccessAcknowledged,
  resolveUserRole,
  hasUserAcknowledgedCR,
  hasUserAcknowledgedGR,
  recordUserLoginEvent,
  recordAuditLog,
  isAuthOnboardingInProgress,
} from './lib/authService';
import {
  clearProfileImageCache,
  subscribeToProfileImageSync,
} from './lib/profileImageService';
import { ProfileImageToastHost } from './components/common/ProfileImageToastHost';
import { TeacherIdentityProvider } from './contexts/TeacherIdentityContext';
import {
  subscribeToStudentPersonalAttendance,
  subscribeToStudentSubjectWiseAttendance,
  StudentSubjectAttendanceSummary,
} from './lib/attendanceService';
import { subscribeToCurriculumSubjects } from './lib/subjectService';
import { subscribeToStudentActiveEnrollment } from './lib/academicStructureService';
import { doesOfferingMatchStudentSection } from './lib/academicStructurePolicy';
import { doesStudentContentBelongToSection } from './lib/multiSubjectTeachingPolicy';
import {
  canStudentSubmitOnlineAssignment,
  isOnlineSubmissionAllowed,
  persistOnlineAssignmentSubmission,
  resolveStudentAssignmentViewState,
} from './lib/assignmentSubmissionPolicy';
import { subscribeToStudentSubmissions, TeacherSubmissionItem } from './lib/teacherService';
import { SubjectInfo } from './data/portalData';
import {
  fetchPublishedScheduleOnce,
  clearInFlightScheduleFetches,
  subscribeToScheduleOverrides,
} from './lib/scheduleService';
import {
  buildStudentContentScopeKey,
  fetchStudentAssignmentsOnce,
  fetchStudentDocumentsOnce,
  invalidateStudentContentSessionScope,
} from './lib/studentContentRefreshService';
import {
  evaluateSectionContentSyncDecision,
  resolveSyncTimestampForChannel,
  subscribeToSectionContentSync,
} from './lib/sectionContentSyncService';
import {
  RecurringSchedule,
  ScheduleOverrideItem,
  getKarachiDateTime,
} from './lib/scheduleEngine';
import { useLiveScheduleState } from './hooks/useLiveScheduleState';
import {
  type AcademicCalendarEntry,
  type AcademicCalendarSettings,
} from './lib/academicCalendarPolicy';
import {
  fetchAcademicCalendarBundle,
  fetchInstitutionalNoticesOnce,
} from './lib/academicCalendarService';
import { usePersistentState } from './hooks/usePersistentState';
import { useOnlineStatus } from './hooks/useOnlineStatus';
import { OfflineBanner } from './components/common/OfflineBanner';
import { PushPermissionBanner } from './components/common/PushPermissionBanner';
import {
  cacheWeeklyScheduleInSW,
  getCachedWeeklyScheduleFromSW,
  cachePendingAssignmentsInSW,
  getCachedPendingAssignmentsFromSW,
  listDownloadedNotesFromSW,
  saveNoteForOfflineInSW,
  removeDownloadedNoteFromSW,
  cacheOfflineStudentSessionInSW,
  getCachedOfflineStudentSessionFromSW,
  clearOfflineCacheInSW,
  isApprovedStudyMaterialUrl,
} from './lib/offlineCacheService';
import { fetchDeveloperProfile } from './lib/developerProfileService';
import { initHeartbeatSync, subscribeHeartbeatSync } from './lib/heartbeatSync';
import {
  readInstantSessionSnapshot,
  saveInstantSessionSnapshot,
  readInstantStudentPortalSnapshot,
  saveInstantStudentPortalSnapshot,
  readPortalNavState,
  savePortalNavState,
  clearAllInstantHydrationCaches,
} from './lib/instantHydrationCache';
import { motion } from 'motion/react';

// Screens & Layouts (keep LoginScreen and HomeScreen eager for instant boot; preload secondary student tabs after mount)
import { LoginScreen } from './components/screens/LoginScreen';
import { HomeScreen } from './components/screens/HomeScreen';

const loadScheduleScreen = () =>
  import('./components/screens/ScheduleScreen').then((m) => ({ default: m.ScheduleScreen }));
const loadClassesScreen = () =>
  import('./components/screens/ClassesScreen').then((m) => ({ default: m.ClassesScreen }));
const loadAssignmentsScreen = () =>
  import('./components/screens/AssignmentsScreen').then((m) => ({ default: m.AssignmentsScreen }));
const loadProgressScreen = () =>
  import('./components/screens/ProgressScreen').then((m) => ({ default: m.ProgressScreen }));
const loadProfileScreen = () =>
  import('./components/screens/ProfileScreen').then((m) => ({ default: m.ProfileScreen }));

const ScheduleScreen = lazy(loadScheduleScreen);
const ClassesScreen = lazy(loadClassesScreen);
const AssignmentsScreen = lazy(loadAssignmentsScreen);
const ProgressScreen = lazy(loadProgressScreen);
const ProfileScreen = lazy(loadProfileScreen);
import {
  resetPushClientSessionState,
  syncExistingPushSubscription,
} from './lib/pwaNotificationService';
import {
  PWA_UPDATE_READY_EVENT,
  type PwaUpdateNoticeDetail,
  isChunkOrDynamicImportError,
  recoverFromChunkLoadError,
  triggerSafeAppReload,
} from './lib/pwaUpdateManager';
import { AwkumEmblem } from './components/common/AwkumLogo';
import {
  EmailVerificationPendingScreen,
  type PendingVerificationContext,
} from './components/screens/EmailVerificationPendingScreen';

// Lazy-loaded Portal Layouts & Heavy Tools (never downloaded on initial Student Portal load)
const loadAdminLayout = () =>
  import('./components/admin/AdminLayout').then((m) => ({ default: m.AdminLayout }));
const loadTeacherLayout = () =>
  import('./components/teacher/TeacherLayout').then((m) => ({ default: m.TeacherLayout }));
const loadCRLayout = () =>
  import('./components/cr/CRLayout').then((m) => ({ default: m.CRLayout }));

const AdminLayout = lazy(loadAdminLayout);
const TeacherLayout = lazy(loadTeacherLayout);
const CRLayout = lazy(loadCRLayout);

const FirestoreClientDiagnosticsModal = lazy(() =>
  import('./components/common/FirestoreClientDiagnosticsModal').then((m) => ({
    default: m.FirestoreClientDiagnosticsModal,
  }))
);
const CRAccessGrantedModal = lazy(() =>
  import('./components/cr/CRAccessGrantedModal').then((m) => ({
    default: m.CRAccessGrantedModal,
  }))
);
const TeacherAccessRevokedScreen = lazy(() =>
  import('./components/screens/TeacherAccessRevokedScreen').then((m) => ({
    default: m.TeacherAccessRevokedScreen,
  }))
);

function preloadPortalBundleForRole(
  role: UserRole | null | undefined,
  mode: 'student' | 'cr' = 'student'
): void {
  if (role === 'master_admin') {
    void loadAdminLayout().catch(() => {});
  } else if (role === 'teacher') {
    void loadTeacherLayout().catch(() => {});
  } else if ((role === 'cr' || role === 'gr') && mode === 'cr') {
    void loadCRLayout().catch(() => {});
  }
}

function isLikelyOfflineError(err: unknown): boolean {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return true;
  }
  const msg =
    typeof err === 'string'
      ? err
      : err && typeof err === 'object'
      ? `${String((err as { code?: unknown }).code || '')} ${String((err as { message?: unknown }).message || '')}`
      : '';
  const lower = msg.toLowerCase();
  return (
    lower.includes('offline') ||
    lower.includes('network') ||
    lower.includes('unavailable') ||
    lower.includes('failed to fetch') ||
    lower.includes('internet_disconnected') ||
    lower.includes('timeout') ||
    lower.includes('aborted')
  );
}

class PortalChunkErrorBoundary extends React.Component<
  { children: React.ReactNode },
  { hasError: boolean; isChunkError: boolean }
> {
  constructor(props: { children: React.ReactNode }) {
    super(props);
    this.state = { hasError: false, isChunkError: false };
  }

  static getDerivedStateFromError(error: unknown): { hasError: boolean; isChunkError: boolean } {
    return {
      hasError: true,
      isChunkError: isChunkOrDynamicImportError(error),
    };
  }

  componentDidCatch(error: unknown): void {
    if (isChunkOrDynamicImportError(error)) {
      void recoverFromChunkLoadError({ versionToken: 'portal-chunk-recovery' });
    }
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="min-h-screen bg-[#F8F0E5] flex flex-col items-center justify-center p-6 text-center">
          <div className="max-w-sm w-full bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl p-6 shadow-md space-y-3">
            <h2 className="text-base font-bold text-[#38271C]">
              {this.state.isChunkError ? 'App Update Required' : 'Unable to load workspace'}
            </h2>
            <p className="text-xs text-[#806A56]">
              {this.state.isChunkError
                ? 'A newer version of AWKUM ClassHub was published. Reload to fetch the updated module.'
                : 'Check your network connection and retry loading this portal.'}
            </p>
            <button
              type="button"
              onClick={() => {
                if (this.state.isChunkError) {
                  void recoverFromChunkLoadError({ versionToken: 'portal-chunk-recovery-manual' }).then(
                    (reloaded) => {
                      if (!reloaded) {
                        this.setState({ hasError: false, isChunkError: false });
                      }
                    }
                  );
                } else {
                  this.setState({ hasError: false, isChunkError: false });
                }
              }}
              className="w-full py-2.5 px-4 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] text-xs font-bold rounded-xl transition-colors cursor-pointer"
            >
              {this.state.isChunkError ? 'Reload Updated App' : 'Retry'}
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

function buildStudentProfileFromUser(user: AdminUser, prev?: StudentProfile): StudentProfile {
  const cleanStudentName =
    user.name && !user.name.includes('@')
      ? user.name
      : user.email
      ? user.email
          .split('@')[0]
          .replace(/[._-]/g, ' ')
          .replace(/\d+/g, '')
          .trim()
          .replace(/\b\w/g, (c) => c.toUpperCase())
      : 'Student';

  const sameUser = Boolean(prev && prev.uid && prev.uid === user.uid);
  return {
    id: user.studentId || user.id || (sameUser ? prev!.id : INITIAL_STUDENT.id),
    uid: user.uid,
    name: cleanStudentName,
    fatherName: user.fatherName || (sameUser ? prev!.fatherName : 'Not Provided'),
    email: user.email,
    department: user.department || (sameUser ? prev!.department : 'Software Engineering'),
    program: `BS ${user.department || (sameUser ? prev!.department : 'Software Engineering')}`,
    university: 'Abdul Wali Khan University Mardan',
    session:
      user.academicSession ||
      (sameUser && prev!.session ? prev!.session : user.semester?.includes('3rd') ? '2023 – 2027' : '2026 – 2030'),
    semester: user.semester || (sameUser ? prev!.semester : '1st Semester'),
    section:
      user.sectionName ||
      (user.assignedClass ? user.assignedClass.split(' ').pop() || '1A' : sameUser ? prev!.section : '1A'),
    cgpa: sameUser ? prev!.cgpa : 0.0,
    phone: user.phone || (sameUser ? prev!.phone : ''),
    emergencyContact: sameUser ? prev!.emergencyContact : '',
    address: sameUser && prev!.address ? prev!.address : 'Garden Campus, Mardan, Khyber Pakhtunkhwa',
    avatarUrl:
      user.avatarUrl && !user.avatarUrl.includes('images.unsplash.com')
        ? user.avatarUrl
        : sameUser
        ? prev!.avatarUrl
        : '',
    profileImage: user.profileImage !== undefined ? user.profileImage : sameUser ? prev!.profileImage : null,
  };
}

// Synchronous frame-0 snapshot read at module bootstrap so repeat visits open instantly with zero loading screen
const INITIAL_INSTANT_SESSION =
  typeof window !== 'undefined' ? readInstantSessionSnapshot() : null;
const INITIAL_STUDENT_SNAPSHOT =
  INITIAL_INSTANT_SESSION &&
  (INITIAL_INSTANT_SESSION.userRole === 'student' ||
    INITIAL_INSTANT_SESSION.userRole === 'cr' ||
    INITIAL_INSTANT_SESSION.userRole === 'gr')
    ? readInstantStudentPortalSnapshot(INITIAL_INSTANT_SESSION.user.uid)
    : null;

if (INITIAL_INSTANT_SESSION) {
  // Align shared Firestore listener cache scope & PII-free telemetry role synchronously on frame 0
  // so effects mounted before the scope-sync effect never open un-namespaced listeners.
  setSharedCacheUserScope(INITIAL_INSTANT_SESSION.user.uid || null);
  setClientMetricsRole(INITIAL_INSTANT_SESSION.userRole || 'anonymous');
  preloadPortalBundleForRole(INITIAL_INSTANT_SESSION.userRole, INITIAL_INSTANT_SESSION.portalMode);
}
const loadStudentAttendanceAssistantView = () =>
  import('./components/screens/StudentAttendanceAssistantView').then((m) => ({
    default: m.StudentAttendanceAssistantView,
  }));
const loadDeveloperProfileView = () =>
  import('./components/common/DeveloperProfileView').then((m) => ({
    default: m.DeveloperProfileView,
  }));

const StudentAttendanceAssistantView = lazy(loadStudentAttendanceAssistantView);
const DeveloperProfileView = lazy(loadDeveloperProfileView);

let studentSecondaryModulesPreloaded = false;
function preloadStudentSecondaryModules(): void {
  if (studentSecondaryModulesPreloaded) return;
  studentSecondaryModulesPreloaded = true;
  void loadScheduleScreen().catch(() => {});
  void loadClassesScreen().catch(() => {});
  void loadAssignmentsScreen().catch(() => {});
  void loadProgressScreen().catch(() => {});
  void loadProfileScreen().catch(() => {});
  void loadStudentAttendanceAssistantView().catch(() => {});
  void loadDeveloperProfileView().catch(() => {});
}

if (
  typeof window !== 'undefined' &&
  INITIAL_INSTANT_SESSION &&
  (INITIAL_INSTANT_SESSION.userRole === 'student' ||
    INITIAL_INSTANT_SESSION.userRole === 'cr' ||
    INITIAL_INSTANT_SESSION.userRole === 'gr')
) {
  const initialPath = window.location.pathname.toLowerCase();
  if (initialPath === '/schedule') void loadScheduleScreen().catch(() => {});
  else if (initialPath === '/classes') void loadClassesScreen().catch(() => {});
  else if (initialPath === '/assignments') void loadAssignmentsScreen().catch(() => {});
  else if (initialPath === '/progress') void loadProgressScreen().catch(() => {});
  else if (initialPath === '/profile') void loadProfileScreen().catch(() => {});
  else if (initialPath === '/about-developer') void loadDeveloperProfileView().catch(() => {});
}

const PortalLoadingFallback: React.FC<{ label?: string }> = ({ label = 'Loading workspace...' }) => (
  <div className="min-h-screen bg-[#F8F0E5] flex flex-col items-center justify-center p-6 text-center">
    <div className="w-12 h-12 rounded-2xl bg-[#FFFDF9] border border-[#E6D8C7] flex items-center justify-center mb-3 shadow-sm">
      <AwkumEmblem size={28} />
    </div>
    <p className="text-sm font-semibold text-[#493222]">{label}</p>
    <p className="text-xs text-[#806A56] mt-1">AWKUM ClassHub</p>
  </div>
);
import {
  AttendanceAssistantTaskDoc,
  isAttendanceAssistantTaskEffectivelyActive,
} from './lib/smartAttendancePolicy';
import {
  fetchActiveAttendanceAssistantTask,
  subscribeToStudentActiveAttendanceTasks,
} from './lib/attendanceAssistantService';
import {
  getRouteStateFromPath,
  getPathFromRouteState,
  setPendingStudentRedirect,
  popPendingStudentRedirect,
  enforceRootUrl,
} from './lib/routeService';

const AppUpdateBanner: React.FC = () => {
  const [updateNotice, setUpdateNotice] = useState<PwaUpdateNoticeDetail | null>(null);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handleUpdateReady = (event: Event) => {
      const detail = (event as CustomEvent<PwaUpdateNoticeDetail>)?.detail;
      if (detail) {
        setUpdateNotice(detail);
      }
    };
    window.addEventListener(PWA_UPDATE_READY_EVENT, handleUpdateReady);
    return () => {
      window.removeEventListener(PWA_UPDATE_READY_EVENT, handleUpdateReady);
    };
  }, []);

  if (!updateNotice) return null;

  return (
    <div
      role="status"
      aria-live="polite"
      className="fixed bottom-4 right-4 left-4 sm:left-auto sm:w-96 z-50 bg-[#FFF9F1] border border-[#E6D8C7] text-[#38271C] rounded-2xl shadow-xl p-4 flex flex-col gap-3"
    >
      <div className="space-y-1">
        <p className="text-xs font-bold uppercase tracking-wider text-[#493222]">
          Update Available
        </p>
        <p className="text-xs text-[#806A56] leading-relaxed">
          {updateNotice.deferredDueToUnsavedInput
            ? 'A newer version of AWKUM ClassHub is ready. Finish or save your active form before refreshing.'
            : 'A newer version of AWKUM ClassHub has been cached and is ready to load.'}
        </p>
      </div>
      <div className="flex items-center justify-end gap-2">
        <button
          type="button"
          onClick={() => setUpdateNotice(null)}
          className="px-3 py-1.5 rounded-xl border border-[#E6D8C7] text-xs font-semibold text-[#493222] hover:bg-[#F8F0E5] transition-colors cursor-pointer"
        >
          Later
        </button>
        <button
          type="button"
          onClick={() => {
            triggerSafeAppReload({
              versionToken: updateNotice.versionToken,
              force: true,
            });
          }}
          className="px-3.5 py-1.5 rounded-xl bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] text-xs font-bold transition-colors cursor-pointer"
        >
          Refresh Now
        </button>
      </div>
    </div>
  );
};

function AppContent() {
  // Authentication & Role-Based Access State (Hydrated synchronously on repeat visits for zero-splash instant boot)
  const [currentUser, setCurrentUser] = useState<AdminUser | null>(
    () => INITIAL_INSTANT_SESSION?.user ?? null
  );
  const [userRole, setUserRole] = useState<UserRole | null>(
    () => INITIAL_INSTANT_SESSION?.userRole ?? null
  );
  const [pendingVerificationEmail, setPendingVerificationEmail] = useState<string | null>(null);
  const [pendingVerificationContext, setPendingVerificationContext] = useState<PendingVerificationContext | null>(null);
  const [authResolutionError, setAuthResolutionError] = useState<string | null>(null);

  // Centralized Authentication Lifecycle State (Skips full-screen splash on repeat visits while revalidating silently in background)
  const [isAuthResolving, setIsAuthResolving] = useState<boolean>(() => !INITIAL_INSTANT_SESSION);
  const lastExplicitLoginRef = useRef<{ uid: string; at: number } | null>(null);
  const [isRevokedTeacher, setIsRevokedTeacher] = useState<boolean>(false);
  const [revocationDetails, setRevocationDetails] = useState<{
    revokedAt?: string;
    revokedBy?: string;
    reason?: string;
    subjectName?: string;
  } | null>(null);

  // One Account, Two Experiences: Allows CR & GR to seamlessly switch between Student Portal and Representative Panel
  const [portalMode, setPortalModeState] = useState<'student' | 'cr'>(() => {
    if (typeof window !== 'undefined') {
      const h = window.location.hash.toLowerCase();
      if (h === '#cr' || h === '#gr') return 'cr';
      if (h === '#student') return 'student';
    }
    if (
      INITIAL_INSTANT_SESSION?.portalMode === 'cr' &&
      isUserRepresentative(INITIAL_INSTANT_SESSION.user)
    ) {
      return 'cr';
    }
    return 'student';
  });

  const setPortalMode = React.useCallback((mode: 'student' | 'cr', repType?: 'cr' | 'gr' | null) => {
    startTransition(() => {
      setPortalModeState(mode);
    });
    if (typeof window !== 'undefined') {
      const targetHash = mode === 'cr' ? (repType === 'gr' ? '#gr' : '#cr') : '#student';
      if (window.location.hash.toLowerCase() !== targetHash) {
        history.replaceState(null, '', `${window.location.pathname}${targetHash}`);
      }
    }
  }, []);
  const [showCRAccessModal, setShowCRAccessModal] = useState<boolean>(false);

  // Navigation & View state for Student Portal initialized dynamically from current browser URL or cached nav state
  const [activeTab, setActiveTab] = useState<TabType>(() => {
    if (typeof window !== 'undefined') {
      const route = getRouteStateFromPath(window.location.pathname);
      if (route && window.location.pathname !== '/' && window.location.pathname !== '') {
        return route.activeTab;
      }
      const cachedUid = INITIAL_INSTANT_SESSION?.user?.uid;
      if (cachedUid) {
        const savedNav = readPortalNavState(cachedUid);
        if (
          savedNav?.studentTab &&
          ['home', 'schedule', 'classes', 'assignments', 'progress'].includes(savedNav.studentTab)
        ) {
          return savedNav.studentTab as TabType;
        }
      }
      if (route) return route.activeTab;
    }
    return 'home';
  });

  const [showProfile, setShowProfile] = useState<boolean>(() => {
    if (typeof window !== 'undefined') {
      const route = getRouteStateFromPath(window.location.pathname);
      if (route) return route.showProfile;
    }
    return false;
  });
  const [showAboutDeveloper, setShowAboutDeveloper] = useState<boolean>(() => {
    if (typeof window !== 'undefined') {
      const route = getRouteStateFromPath(window.location.pathname);
      if (route) return Boolean(route.showAboutDeveloper);
    }
    return false;
  });
  const [showAttendanceAssistant, setShowAttendanceAssistant] = useState<boolean>(false);
  const [activeAttendanceTasks, setActiveAttendanceTasks] = useState<AttendanceAssistantTaskDoc[]>([]);
  const [openedAttendanceTask, setOpenedAttendanceTask] = useState<AttendanceAssistantTaskDoc | null>(null);
  const [isDrawerOpen, setIsDrawerOpen] = useState<boolean>(false);
  const [showFirestoreDiagnostics, setShowFirestoreDiagnostics] = useState<boolean>(false);

  // Selected drill-down states
  const [selectedSubjectId, setSelectedSubjectId] = useState<string | null>(() => {
    const cachedUid = INITIAL_INSTANT_SESSION?.user?.uid;
    if (!cachedUid || typeof window === 'undefined') return null;
    const savedNav = readPortalNavState(cachedUid);
    if (savedNav?.studentTab === 'classes' && savedNav.selectedSubjectId) {
      return savedNav.selectedSubjectId;
    }
    return null;
  });
  const [previewDocument, setPreviewDocument] = useState<DocumentItem | null>(null);
  const [activeAssignment, setActiveAssignment] = useState<AssignmentItem | null>(null);
  const [offlineNoteDocIds, setOfflineNoteDocIds] = useState<Set<string>>(() => new Set());
  const [savingOfflineDocId, setSavingOfflineDocId] = useState<string | null>(null);
  const [offlineCacheVersion, setOfflineCacheVersion] = useState<number>(0);

  // Centralized Dynamic Application State (Hydrated from last verified per-UID snapshot on repeat opens; never fabricated)
  const [student, setStudent] = useState<StudentProfile>(() => {
    if (INITIAL_STUDENT_SNAPSHOT?.student) return INITIAL_STUDENT_SNAPSHOT.student;
    if (
      INITIAL_INSTANT_SESSION &&
      (INITIAL_INSTANT_SESSION.userRole === 'student' ||
        INITIAL_INSTANT_SESSION.userRole === 'cr' ||
        INITIAL_INSTANT_SESSION.userRole === 'gr')
    ) {
      return buildStudentProfileFromUser(INITIAL_INSTANT_SESSION.user);
    }
    return INITIAL_STUDENT;
  });
  const [activeEnrollment, setActiveEnrollment] = useState<StudentEnrollment | null>(
    () => INITIAL_STUDENT_SNAPSHOT?.activeEnrollment ?? null
  );
  const [rawCurriculumSubjects, setRawCurriculumSubjects] = useState<SubjectConfig[] | null>(null);
  const [curriculumSubjects, setCurriculumSubjects] = useState<SubjectInfo[]>(
    () =>
      INITIAL_STUDENT_SNAPSHOT && INITIAL_STUDENT_SNAPSHOT.curriculumSubjects.length > 0
        ? INITIAL_STUDENT_SNAPSHOT.curriculumSubjects
        : SUBJECTS
  );
  const [assignments, setAssignments] = useState<AssignmentItem[]>(
    () => INITIAL_STUDENT_SNAPSHOT?.assignments ?? []
  );
  const [documents, setDocuments] = useState<DocumentItem[]>(
    () => INITIAL_STUDENT_SNAPSHOT?.documents ?? []
  );
  const [rawAssignmentDocs, setRawAssignmentDocs] = useState<Array<{ id: string; data: Record<string, any> }> | null>(null);
  const [rawDocumentDocs, setRawDocumentDocs] = useState<Array<{ id: string; data: Record<string, any> }> | null>(null);
  const [attendanceRecords, setAttendanceRecords] = useState<DailyAttendanceRecord[]>(
    () => INITIAL_STUDENT_SNAPSHOT?.attendanceRecords ?? []
  );
  const [subjectAttendanceSummary, setSubjectAttendanceSummary] = useState<StudentSubjectAttendanceSummary | null>(
    () => INITIAL_STUDENT_SNAPSHOT?.subjectAttendanceSummary ?? null
  );
  const [reminders, setReminders] = useState<Record<string, { enabled: boolean; minutes: number }>>({});
  const [studentSubmissions, setStudentSubmissions] = useState<TeacherSubmissionItem[]>(
    () => INITIAL_STUDENT_SNAPSHOT?.studentSubmissions ?? []
  );

  const [publishedScheduleItems, setPublishedScheduleItems] = useState<ScheduleItem[]>(
    () =>
      INITIAL_STUDENT_SNAPSHOT && INITIAL_STUDENT_SNAPSHOT.publishedScheduleItems.length > 0
        ? INITIAL_STUDENT_SNAPSHOT.publishedScheduleItems
        : SCHEDULE_ITEMS
  );
  const [publishedSchedule, setPublishedSchedule] = useState<RecurringSchedule | null>(
    () => INITIAL_STUDENT_SNAPSHOT?.publishedSchedule ?? null
  );
  const [scheduleOverrides, setScheduleOverrides] = useState<ScheduleOverrideItem[]>(
    () => INITIAL_STUDENT_SNAPSHOT?.scheduleOverrides ?? []
  );
  const [academicCalendarSettings, setAcademicCalendarSettings] =
    useState<AcademicCalendarSettings | null>(null);
  const [academicCalendarEntries, setAcademicCalendarEntries] = useState<AcademicCalendarEntry[]>([]);

  // Offline Connectivity & Service Worker IndexedDB Cache Metadata
  const isOnline = useOnlineStatus();
  const [scheduleCachedAt, setScheduleCachedAt] = useState<number | null>(
    () => INITIAL_STUDENT_SNAPSHOT?.scheduleRefreshedAt ?? INITIAL_STUDENT_SNAPSHOT?.savedAt ?? null
  );
  const [isOfflineSessionFallback, setIsOfflineSessionFallback] = useState<boolean>(false);

  // Manual Refresh & One-Time Fetch Sync State for Student Portal (Assignments, Documents, Published Schedule)
  type StudentSyncStatus = 'idle' | 'loading' | 'updated' | 'up_to_date' | 'offline' | 'error';
  interface StudentContentSyncState {
    isRefreshing: boolean;
    isLoadingMore: boolean;
    status: StudentSyncStatus;
    message: string | null;
    error: string | null;
    lastRefreshedAt: number | null;
    hasMore: boolean;
    nextCursor: QueryDocumentSnapshot<DocumentData> | null;
  }
  interface StudentScheduleSyncState {
    isChecking: boolean;
    status: StudentSyncStatus;
    message: string | null;
    error: string | null;
    lastCheckedAt: number | null;
  }

  const [assignmentsSync, setAssignmentsSync] = useState<StudentContentSyncState>(() => ({
    isRefreshing: false,
    isLoadingMore: false,
    status: 'idle',
    message: null,
    error: null,
    lastRefreshedAt:
      INITIAL_STUDENT_SNAPSHOT?.assignmentsRefreshedAt ?? INITIAL_STUDENT_SNAPSHOT?.savedAt ?? null,
    hasMore: false,
    nextCursor: null,
  }));
  const [documentsSync, setDocumentsSync] = useState<StudentContentSyncState>(() => ({
    isRefreshing: false,
    isLoadingMore: false,
    status: 'idle',
    message: null,
    error: null,
    lastRefreshedAt:
      INITIAL_STUDENT_SNAPSHOT?.documentsRefreshedAt ?? INITIAL_STUDENT_SNAPSHOT?.savedAt ?? null,
    hasMore: false,
    nextCursor: null,
  }));
  const [scheduleSync, setScheduleSync] = useState<StudentScheduleSyncState>(() => ({
    isChecking: false,
    status: 'idle',
    message: null,
    error: null,
    lastCheckedAt:
      INITIAL_STUDENT_SNAPSHOT?.scheduleRefreshedAt ?? INITIAL_STUDENT_SNAPSHOT?.savedAt ?? null,
  }));

  const isMountedRef = useRef<boolean>(true);
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const studentSessionTokenRef = useRef<number>(1);
  const initialScheduleFetchedKeyRef = useRef<string | null>(null);
  const initialAssignmentsFetchedKeyRef = useRef<string | null>(null);
  const initialDocumentsFetchedKeyRef = useRef<string | null>(null);

  const [assignmentsSyncVersionMs, setAssignmentsSyncVersionMs] = useState<number | null>(
    () =>
      INITIAL_STUDENT_SNAPSHOT?.assignmentsSyncVersionMs ??
      INITIAL_STUDENT_SNAPSHOT?.assignmentsRefreshedAt ??
      INITIAL_STUDENT_SNAPSHOT?.savedAt ??
      null
  );
  const [documentsSyncVersionMs, setDocumentsSyncVersionMs] = useState<number | null>(
    () =>
      INITIAL_STUDENT_SNAPSHOT?.documentsSyncVersionMs ??
      INITIAL_STUDENT_SNAPSHOT?.documentsRefreshedAt ??
      INITIAL_STUDENT_SNAPSHOT?.savedAt ??
      null
  );
  const assignmentsSyncVersionRef = useRef<number | null>(assignmentsSyncVersionMs);
  assignmentsSyncVersionRef.current = assignmentsSyncVersionMs;
  const documentsSyncVersionRef = useRef<number | null>(documentsSyncVersionMs);
  documentsSyncVersionRef.current = documentsSyncVersionMs;
  const remoteAssignmentsSignalRef = useRef<number>(0);
  const remoteDocumentsSignalRef = useRef<number>(0);

  const publishedScheduleRef = useRef<RecurringSchedule | null>(publishedSchedule);
  publishedScheduleRef.current = publishedSchedule;
  const scheduleOverridesRef = useRef<ScheduleOverrideItem[]>(scheduleOverrides);
  scheduleOverridesRef.current = scheduleOverrides;
  const rawAssignmentDocsRef = useRef<Array<{ id: string; data: Record<string, any> }> | null>(rawAssignmentDocs);
  rawAssignmentDocsRef.current = rawAssignmentDocs;
  const rawDocumentDocsRef = useRef<Array<{ id: string; data: Record<string, any> }> | null>(rawDocumentDocs);
  rawDocumentDocsRef.current = rawDocumentDocs;
  const assignmentsRef = useRef<AssignmentItem[]>(assignments);
  assignmentsRef.current = assignments;
  const documentsRef = useRef<DocumentItem[]>(documents);
  documentsRef.current = documents;

  const mapRecurringToScheduleItems = React.useCallback((weeklySchedule: RecurringSchedule): ScheduleItem[] => {
    if (!Array.isArray(weeklySchedule.items) || weeklySchedule.items.length === 0) return [];
    return weeklySchedule.items.map((item) => ({
      id: item.id,
      subjectId: item.subjectId,
      subjectName: item.subjectName,
      time: `${item.startTime} - ${item.endTime}`,
      startTime: item.startTime,
      endTime: item.endTime,
      room: item.room || 'Department Lecture Hall',
      day: item.day as any,
      dateNum: 22,
      teacher: item.teacherName || 'Faculty Instructor',
      teacherUid: item.teacherUid,
      teacherEmail: item.teacherEmail,
      status: 'upcoming',
    }));
  }, []);

  // Dynamic Real-time Calculations
  const studentAckUid = currentUser?.uid || currentUser?.id || student.uid || student.id;
  const pendingAssignmentsCount = assignments.filter((a) => a.status === 'todo').length;

  const totalFinalizedDays =
    subjectAttendanceSummary?.totalSessions ??
    attendanceRecords.filter((r) => r.finalized).length;
  const presentDaysCount =
    subjectAttendanceSummary?.totalPresent ??
    attendanceRecords.filter((r) => r.finalized && r.status === 'present').length;
  const overallAttendancePercentage =
    subjectAttendanceSummary?.overallPercentage !== undefined
      ? subjectAttendanceSummary.overallPercentage
      : totalFinalizedDays > 0
      ? Math.round((presentDaysCount / totalFinalizedDays) * 100)
      : 0;

  // Institutional Karachi timezone date & schedule resolution
  const karachiTime = getKarachiDateTime();
  const currentDay = karachiTime.weekday;
  const isWeekend = currentDay === 'Sun' || currentDay === 'Sat';

  const activeScheduleItems = publishedScheduleItems.length > 0 ? publishedScheduleItems : SCHEDULE_ITEMS;

  const todaySchedule = isWeekend
    ? []
    : activeScheduleItems.filter((item) => item.day === currentDay);

  const dueSoonAssignments = assignments.filter((item) => item.status === 'todo').slice(0, 2);

  // 2f. Isolated boundary-driven schedule state (never runs a 1-second timer in App.tsx)
  const isStudentOrCRPortalRole =
    Boolean(currentUser?.uid) &&
    userRole !== 'master_admin' &&
    userRole !== 'teacher' &&
    !isRevokedTeacher &&
    currentUser?.teacherStatus !== 'revoked';

  const { liveScheduleState, refreshLiveScheduleState } = useLiveScheduleState({
    enabled: isStudentOrCRPortalRole,
    publishedSchedule,
    scheduleOverrides,
    calendarContext: {
      settings: academicCalendarSettings,
      entries: academicCalendarEntries,
      classId: activeEnrollment?.classId || currentUser?.classId || null,
      className: activeEnrollment?.className || currentUser?.className || null,
      sectionId: activeEnrollment?.sectionId || currentUser?.sectionId || null,
      sectionName: activeEnrollment?.sectionName || currentUser?.sectionName || null,
      assignedClass:
        activeEnrollment?.assignedClass ||
        currentUser?.assignedClass ||
        publishedSchedule?.classId ||
        null,
    },
  });

  // Dynamic live next class fallback
  const nextClass = liveScheduleState?.nextClass
    ? {
        id: liveScheduleState.nextClass.entryId,
        subjectId: liveScheduleState.nextClass.subjectId,
        subjectName: liveScheduleState.nextClass.subjectName,
        time: `${liveScheduleState.nextClass.startTime} - ${liveScheduleState.nextClass.endTime}`,
        startTime: liveScheduleState.nextClass.startTime,
        endTime: liveScheduleState.nextClass.endTime,
        room: liveScheduleState.nextClass.room || 'Department Lecture Hall',
        day: liveScheduleState.nextClass.day as any,
        dateNum: 22,
        teacher: liveScheduleState.nextClass.teacherName || 'Faculty Instructor',
        teacherUid: liveScheduleState.nextClass.teacherUid,
        teacherEmail: liveScheduleState.nextClass.teacherEmail,
        status: 'upcoming' as const,
        startsIn: liveScheduleState.countdown?.type === 'starts_in' ? liveScheduleState.countdown.formatted : undefined,
      }
    : todaySchedule.length > 0
    ? todaySchedule[0]
    : undefined;

  // Handlers
  const handleToggleReminder = (classId: string, minutes: number) => {
    setReminders((prev) => {
      const current = prev[classId];
      if (current?.enabled) {
        const next = { ...prev };
        delete next[classId];
        return next;
      } else {
        return {
          ...prev,
          [classId]: { enabled: true, minutes },
        };
      }
    });
  };

  const submittingAssignmentIdsRef = useRef<Set<string>>(new Set());

  const handleSubmitAssignmentWork = async (
    assignmentId: string,
    answerText: string,
    fileName: string,
    fileUrl?: string,
    isLate?: boolean
  ): Promise<{ ok: boolean; error?: string }> => {
    if (submittingAssignmentIdsRef.current.has(assignmentId)) {
      return { ok: false, error: 'Submission is already in progress. Please wait.' };
    }

    const targetAsg = assignments.find((a) => a.id === assignmentId);
    if (targetAsg) {
      const eligibility = canStudentSubmitOnlineAssignment(targetAsg, Date.now());
      if (!eligibility.allowed) {
        console.warn('[Assignments] Blocked submission attempt:', assignmentId, eligibility.reason);
        return {
          ok: false,
          error: eligibility.reason || 'Submissions are not permitted for this assignment.',
        };
      }
    }

    submittingAssignmentIdsRef.current.add(assignmentId);
    try {
      const now = new Date();
      const formattedDate = `${now.toLocaleDateString('en-US', {
        month: 'short',
        day: 'numeric',
        year: 'numeric',
      })} at ${now.toLocaleTimeString([], {
        hour: '2-digit',
        minute: '2-digit',
      })}`;

      const cleanStudentKey = (student.email || student.id || currentUser?.uid || 'st').replace(
        /[^a-zA-Z0-9]/g,
        '_'
      );
      const subDocId = `${assignmentId}_${cleanStudentKey}`;
      const submissionPayload = {
        assignmentId,
        subjectId: targetAsg?.subjectId || null,
        subjectName: targetAsg?.subjectName || null,
        assignmentTitle: targetAsg?.title || null,
        studentId: student.id,
        studentEmail: student.email || currentUser?.email || '',
        uid: currentUser?.uid || student.id,
        studentName: student.name,
        submittedContent: answerText,
        submittedFileName: fileName,
        fileUrl: fileUrl || null,
        storageProvider: fileUrl ? 'cloudinary' : 'local',
        submissionType: 'online',
        status: 'submitted',
        isLate: !!isLate,
        submittedAt: formattedDate,
        timestamp: serverTimestamp(),
        updatedAt: serverTimestamp(),
      };

      const persistResult = await persistOnlineAssignmentSubmission({
        assignment: targetAsg,
        subDocId,
        uid: currentUser?.uid,
        payload: submissionPayload,
        writeSubmissionDoc: db
          ? (docId, data) => setDoc(doc(db, 'submissions', docId), data, { merge: true })
          : null,
      });

      if (!persistResult.ok) {
        return {
          ok: false,
          error:
            persistResult.error ||
            'Failed to save your assignment submission. Please check your connection and try again.',
        };
      }

      setAssignments((prev) =>
        prev.map((asg) =>
          asg.id === assignmentId
            ? {
                ...asg,
                status: 'submitted',
                submissionDate: formattedDate,
                submittedContent: answerText,
                submittedFileName: fileName,
                submittedFileUrl: fileUrl,
                isLate: !!isLate,
              }
            : asg
        )
      );

      setActiveAssignment((prev) =>
        prev && prev.id === assignmentId
          ? {
              ...prev,
              status: 'submitted',
              submissionDate: formattedDate,
              submittedContent: answerText,
              submittedFileName: fileName,
              submittedFileUrl: fileUrl,
              isLate: !!isLate,
            }
          : prev
      );

      return { ok: true };
    } finally {
      submittingAssignmentIdsRef.current.delete(assignmentId);
    }
  };

  const handleUpdateStudent = (updated: Partial<StudentProfile>) => {
    setStudent((prev) => ({ ...prev, ...updated }));
    if ('profileImage' in updated) {
      setCurrentUser((prev) => (prev ? { ...prev, profileImage: updated.profileImage ?? null } : prev));
    }
  };

  const handleTabChange = (tab: TabType) => {
    startTransition(() => {
      setActiveTab(tab);
      setShowProfile(false);
      setShowAboutDeveloper(false);
      setShowAttendanceAssistant(false);
      setOpenedAttendanceTask(null);
      if (tab !== 'classes') {
        setSelectedSubjectId(null);
      }
    });
    if (typeof window !== 'undefined') {
      const targetPath = getPathFromRouteState(tab, false, false);
      if (window.location.pathname !== targetPath) {
        history.pushState(null, '', targetPath);
      }
    }
  };

  const handleOpenProfile = () => {
    startTransition(() => {
      setShowProfile(true);
      setShowAboutDeveloper(false);
      setShowAttendanceAssistant(false);
      setOpenedAttendanceTask(null);
      setSelectedSubjectId(null);
    });
    if (typeof window !== 'undefined') {
      if (window.location.pathname !== '/profile') {
        history.pushState(null, '', '/profile');
      }
    }
  };

  const handleOpenAboutDeveloper = () => {
    startTransition(() => {
      setShowAboutDeveloper(true);
      setShowProfile(false);
      setShowAttendanceAssistant(false);
      setOpenedAttendanceTask(null);
      setSelectedSubjectId(null);
    });
    if (typeof window !== 'undefined') {
      if (window.location.pathname !== '/about-developer') {
        history.pushState(null, '', '/about-developer');
      }
    }
  };

  const handleOpenAttendanceAssistant = () => {
    const activeTask = activeAttendanceTasks.find((t) =>
      isAttendanceAssistantTaskEffectivelyActive(t)
    );
    if (!activeTask) {
      setShowAttendanceAssistant(false);
      setOpenedAttendanceTask(null);
      return;
    }
    startTransition(() => {
      setOpenedAttendanceTask(activeTask);
      setShowAttendanceAssistant(true);
      setShowProfile(false);
      setShowAboutDeveloper(false);
      setSelectedSubjectId(null);
    });
  };

  // Listen to browser & Android Back / Forward navigation (popstate)
  useEffect(() => {
    const handlePopState = () => {
      if (typeof window === 'undefined') return;
      const route = getRouteStateFromPath(window.location.pathname);
      if (route) {
        startTransition(() => {
          setActiveTab(route.activeTab);
          setShowProfile(route.showProfile);
          setShowAboutDeveloper(Boolean(route.showAboutDeveloper));
          if (route.activeTab !== 'classes') {
            setSelectedSubjectId(null);
          }
        });
      }
    };

    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);

  // Enforce root URL invariant for Master Admin
  useEffect(() => {
    if (userRole === 'master_admin') {
      enforceRootUrl();
    }
  }, [userRole]);

  // Capture deep link attempt when unauthenticated
  useEffect(() => {
    if (!currentUser && typeof window !== 'undefined') {
      if (window.location.pathname !== '/') {
        setPendingStudentRedirect(window.location.pathname);
      }
    }
  }, [currentUser]);

  // Initialize 6-hour heartbeat sync
  useEffect(() => {
    return initHeartbeatSync(() => {
      console.info('[Heartbeat Sync] 6-hour data refresh checkpoint triggered.');
    });
  }, []);

  // 1. Session Restoration on Initial Load & Firebase Auth State Listener
  useEffect(() => {
    if (!auth) {
      setIsAuthResolving(false);
      return;
    }

    const unsubscribe = onAuthStateChanged(auth, async (firebaseUser) => {
      // Do not race with active Teacher Invitation reservation or Student enrollment transactions.
      if (isAuthOnboardingInProgress()) {
        return;
      }

      console.info('[App Auth] onAuthStateChanged triggered:', {
        email: firebaseUser?.email,
        uid: firebaseUser?.uid,
        emailVerified: firebaseUser?.emailVerified,
      });

      if (firebaseUser?.email) {
        const cleanEmail = firebaseUser.email.trim().toLowerCase();
        const isMasterAdmin = cleanEmail === 'hasnainbuilds724656@gmail.com';
        setAuthResolutionError(null);
        setSharedCacheUserScope(firebaseUser.uid);

        // Check if email is verified in Firebase Auth
        if (!isMasterAdmin && !firebaseUser.emailVerified) {
          console.info('[App Auth] User email pending verification:', cleanEmail);
          clearAllInstantHydrationCaches();
          setPendingVerificationEmail(cleanEmail);
          setCurrentUser(null);
          setUserRole(null);
          setIsOfflineSessionFallback(false);
          setIsAuthResolving(false);
          return;
        }

        if (isMasterAdmin) {
          preloadPortalBundleForRole('master_admin');
        }

        setPendingVerificationEmail(null);
        setPendingVerificationContext(null);

        try {
          const resolution = await resolveUserRole(cleanEmail, undefined, firebaseUser.uid);
          console.info('[App Auth] resolveUserRole result in onAuthStateChanged:', {
            success: resolution.success,
            role: resolution.role,
            isRevokedTeacher: resolution.isRevokedTeacher,
            requiresVerification: resolution.requiresVerification,
          });

          if (resolution.requiresVerification) {
            clearAllInstantHydrationCaches();
            setPendingVerificationEmail(resolution.unverifiedEmail || cleanEmail);
            setCurrentUser(null);
            setUserRole(null);
            setIsOfflineSessionFallback(false);
            setIsAuthResolving(false);
            return;
          }

          if (resolution.isRevokedTeacher || resolution.user?.teacherStatus === 'revoked') {
            if (resolution.user) {
              handleLoginSuccess(resolution.user, 'teacher', {
                isRevokedTeacher: true,
                revocationDetails: resolution.revocationDetails,
              });
            }
          } else if (resolution.success && resolution.user && resolution.role) {
            const hashMode =
              typeof window !== 'undefined' &&
              (window.location.hash.toLowerCase() === '#cr' || window.location.hash.toLowerCase() === '#gr')
                ? 'cr'
                : 'student';
            preloadPortalBundleForRole(resolution.role, hashMode);

            const justLoggedInExplicitly =
              Boolean(
                lastExplicitLoginRef.current &&
                  lastExplicitLoginRef.current.uid === firebaseUser.uid &&
                  Date.now() - lastExplicitLoginRef.current.at < 10000
              );

            setIsOfflineSessionFallback(false);
            setAuthResolutionError(null);
            if (!isMasterAdmin && firebaseUser.emailVerified && resolution.user.emailVerified === false) {
              recordAuditLog({
                action: 'Email Verified',
                performedBy: cleanEmail,
                details: `${resolution.user.name} verified their email address (${cleanEmail}).`,
                category: 'user',
                status: 'success',
              }).catch(() => {});
            }
            if (!justLoggedInExplicitly) {
              recordUserLoginEvent(resolution.user, 'session').catch(() => {});
              handleLoginSuccess(resolution.user, resolution.role);
            }
          } else {
            // If offline or experiencing a network failure after page refresh, keep the verified non-revoked snapshot or restore cached Student session
            if (resolution.isOffline || isLikelyOfflineError(resolution.error)) {
              const instantSnapshot = readInstantSessionSnapshot();
              if (
                instantSnapshot &&
                instantSnapshot.user.uid === firebaseUser.uid &&
                instantSnapshot.user.teacherStatus !== 'revoked' &&
                instantSnapshot.user.status !== 'suspended'
              ) {
                preloadPortalBundleForRole(instantSnapshot.userRole, instantSnapshot.portalMode);
                setIsOfflineSessionFallback(true);
                setAuthResolutionError(null);
                setCurrentUser(instantSnapshot.user);
                setUserRole(instantSnapshot.userRole);
                setIsAuthResolving(false);
                return;
              }
              const cachedSession = await getCachedOfflineStudentSessionFromSW(firebaseUser.uid);
              if (cachedSession && cachedSession.uid === firebaseUser.uid) {
                const offlineStudentUser: AdminUser = {
                  id: cachedSession.uid,
                  uid: cachedSession.uid,
                  name: cachedSession.name || cleanEmail.split('@')[0],
                  email: cachedSession.email || cleanEmail,
                  studentId: cachedSession.studentId || undefined,
                  role: 'student',
                  roles: ['student'],
                  isCR: false,
                  crStatus: 'none',
                  status: 'active',
                  emailVerified: true,
                  registeredDate: '',
                  department: cachedSession.department || undefined,
                  semester: cachedSession.semester || undefined,
                  assignedClass: cachedSession.assignedClass || undefined,
                  classId: cachedSession.classId || undefined,
                  className: cachedSession.className || undefined,
                  sectionId: cachedSession.sectionId || undefined,
                  sectionName: cachedSession.sectionName || undefined,
                  academicSession: cachedSession.academicSession || undefined,
                  profileImage: cachedSession.profileImage ?? null,
                };
                setIsOfflineSessionFallback(true);
                setAuthResolutionError(null);
                handleLoginSuccess(offlineStudentUser, 'student');
                return;
              }
            }
            console.error('[App Auth] Role resolution failed for user:', cleanEmail, resolution.error);
            clearAllInstantHydrationCaches();
            setCurrentUser(null);
            setUserRole(null);
            setAuthResolutionError(
              resolution.error ||
                'Unable to resolve your account portal authorization. Please sign out and try again or contact administration.'
            );
            setIsAuthResolving(false);
          }
        } catch (e) {
          if (isLikelyOfflineError(e)) {
            const instantSnapshot = readInstantSessionSnapshot();
            if (
              instantSnapshot &&
              instantSnapshot.user.uid === firebaseUser.uid &&
              instantSnapshot.user.teacherStatus !== 'revoked' &&
              instantSnapshot.user.status !== 'suspended'
            ) {
              preloadPortalBundleForRole(instantSnapshot.userRole, instantSnapshot.portalMode);
              setIsOfflineSessionFallback(true);
              setAuthResolutionError(null);
              setCurrentUser(instantSnapshot.user);
              setUserRole(instantSnapshot.userRole);
              setIsAuthResolving(false);
              return;
            }
            const cachedSession = await getCachedOfflineStudentSessionFromSW(firebaseUser.uid);
            if (cachedSession && cachedSession.uid === firebaseUser.uid) {
              const offlineStudentUser: AdminUser = {
                id: cachedSession.uid,
                uid: cachedSession.uid,
                name: cachedSession.name || cleanEmail.split('@')[0],
                email: cachedSession.email || cleanEmail,
                studentId: cachedSession.studentId || undefined,
                role: 'student',
                roles: ['student'],
                isCR: false,
                crStatus: 'none',
                status: 'active',
                emailVerified: true,
                registeredDate: '',
                department: cachedSession.department || undefined,
                semester: cachedSession.semester || undefined,
                assignedClass: cachedSession.assignedClass || undefined,
                classId: cachedSession.classId || undefined,
                className: cachedSession.className || undefined,
                sectionId: cachedSession.sectionId || undefined,
                sectionName: cachedSession.sectionName || undefined,
                academicSession: cachedSession.academicSession || undefined,
                profileImage: cachedSession.profileImage ?? null,
              };
              setIsOfflineSessionFallback(true);
              setAuthResolutionError(null);
              handleLoginSuccess(offlineStudentUser, 'student');
              return;
            }
          }
          console.error('[App Auth] State resolution error exception:', e);
          setAuthResolutionError('An error occurred while verifying your session. Please sign out and sign in again.');
          setIsAuthResolving(false);
        }
      } else {
        console.info('[App Auth] No active Firebase user in onAuthStateChanged');
        // Strictly allow read-only offline snapshot restoration ONLY when offline; online unauthenticated sessions MUST immediately purge cached snapshots and return to Login.
        if (typeof window !== 'undefined') {
          const isOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
          if (isOffline) {
            const instantSnapshot = readInstantSessionSnapshot();
            if (
              instantSnapshot &&
              instantSnapshot.user.teacherStatus !== 'revoked' &&
              instantSnapshot.user.status !== 'suspended'
            ) {
              preloadPortalBundleForRole(instantSnapshot.userRole, instantSnapshot.portalMode);
              setIsOfflineSessionFallback(true);
              setAuthResolutionError(null);
              setCurrentUser(instantSnapshot.user);
              setUserRole(instantSnapshot.userRole);
              setIsAuthResolving(false);
              return;
            }
            try {
              const savedSession = localStorage.getItem('awkum_active_session');
              if (savedSession) {
                const parsed = JSON.parse(savedSession);
                if (parsed?.email && parsed?.uid) {
                  const cachedSession = await getCachedOfflineStudentSessionFromSW(parsed.uid);
                  if (cachedSession && cachedSession.uid === parsed.uid) {
                    const offlineStudentUser: AdminUser = {
                      id: cachedSession.uid,
                      uid: cachedSession.uid,
                      name: cachedSession.name || parsed.email.split('@')[0],
                      email: cachedSession.email || parsed.email,
                      studentId: cachedSession.studentId || undefined,
                      role: 'student',
                      roles: ['student'],
                      isCR: false,
                      crStatus: 'none',
                      status: 'active',
                      emailVerified: true,
                      registeredDate: '',
                      department: cachedSession.department || undefined,
                      semester: cachedSession.semester || undefined,
                      assignedClass: cachedSession.assignedClass || undefined,
                      classId: cachedSession.classId || undefined,
                      className: cachedSession.className || undefined,
                      sectionId: cachedSession.sectionId || undefined,
                      sectionName: cachedSession.sectionName || undefined,
                      academicSession: cachedSession.academicSession || undefined,
                      profileImage: cachedSession.profileImage ?? null,
                    };
                    setIsOfflineSessionFallback(true);
                    setAuthResolutionError(null);
                    handleLoginSuccess(offlineStudentUser, 'student');
                    return;
                  }
                }
              }
            } catch (e) {
              console.error('[App Auth] Local storage session parse error:', e);
            }
          } else {
            // Online with no authenticated Firebase session -> immediately discard any cached instant snapshot and require real sign-in.
            clearAllInstantHydrationCaches();
            setCurrentUser(null);
            setUserRole(null);
            setIsRevokedTeacher(false);
            setRevocationDetails(null);
            setIsOfflineSessionFallback(false);
          }
        }
        setIsAuthResolving(false);
      }
    });

    return () => unsubscribe();
  }, []);

  // 1b. Re-verify authoritative role & enrollment live as soon as device reconnects from an offline refresh
  useEffect(() => {
    if (!isOnline || !isOfflineSessionFallback || !currentUser?.email) return;
    let cancelled = false;

    const liveAuthUser = auth?.currentUser;
    if (!liveAuthUser) {
      clearAllInstantHydrationCaches();
      setIsOfflineSessionFallback(false);
      setCurrentUser(null);
      setUserRole(null);
      return;
    }

    resolveUserRole(liveAuthUser.email || currentUser.email, undefined, liveAuthUser.uid)
      .then((resolution) => {
        if (cancelled) return;
        setIsOfflineSessionFallback(false);
        if (resolution.isRevokedTeacher || resolution.user?.teacherStatus === 'revoked') {
          if (resolution.user) {
            handleLoginSuccess(resolution.user, 'teacher', {
              isRevokedTeacher: true,
              revocationDetails: resolution.revocationDetails,
            });
          }
        } else if (resolution.success && resolution.user && resolution.role) {
          handleLoginSuccess(resolution.user, resolution.role);
        } else {
          clearAllInstantHydrationCaches();
          setCurrentUser(null);
          setUserRole(null);
        }
      })
      .catch(() => {});

    return () => {
      cancelled = true;
    };
  }, [isOnline, isOfflineSessionFallback, currentUser?.email, currentUser?.uid]);

  // 1c. Persist non-privileged student display session to SW IndexedDB when online for offline page-refresh continuity
  useEffect(() => {
    if (
      !isOnline ||
      isOfflineSessionFallback ||
      !currentUser?.uid ||
      !currentUser?.email ||
      (userRole !== 'student' && userRole !== 'cr' && userRole !== 'gr')
    ) {
      return;
    }
    cacheOfflineStudentSessionInSW({
      uid: currentUser.uid,
      email: currentUser.email,
      name: currentUser.name,
      studentId: currentUser.studentId,
      department: currentUser.department || activeEnrollment?.className,
      semester: currentUser.semester,
      assignedClass: activeEnrollment?.assignedClass || currentUser.assignedClass,
      classId: activeEnrollment?.classId || currentUser.classId,
      className: activeEnrollment?.className || currentUser.className,
      sectionId: activeEnrollment?.sectionId || currentUser.sectionId,
      sectionName: activeEnrollment?.sectionName || currentUser.sectionName,
      academicSession: activeEnrollment?.academicSession || currentUser.academicSession,
      profileImage: currentUser.profileImage ?? null,
    }).catch(() => {});
  }, [
    isOnline,
    isOfflineSessionFallback,
    currentUser?.uid,
    currentUser?.email,
    currentUser?.name,
    currentUser?.studentId,
    currentUser?.department,
    currentUser?.semester,
    currentUser?.assignedClass,
    currentUser?.classId,
    currentUser?.className,
    currentUser?.sectionId,
    currentUser?.sectionName,
    currentUser?.academicSession,
    currentUser?.profileImage?.publicId,
    currentUser?.profileImage?.version,
    activeEnrollment?.assignedClass,
    activeEnrollment?.classId,
    activeEnrollment?.className,
    activeEnrollment?.sectionId,
    activeEnrollment?.sectionName,
    activeEnrollment?.academicSession,
    userRole,
  ]);

  // 1d. Persist debounced full Student portal snapshot per UID for instant zero-loading-screen repeat launches
  useEffect(() => {
    if (
      !isOnline ||
      isOfflineSessionFallback ||
      isRevokedTeacher ||
      !currentUser?.uid ||
      student.uid !== currentUser.uid ||
      (userRole !== 'student' && userRole !== 'cr' && userRole !== 'gr')
    ) {
      return;
    }

    const activeUid = currentUser.uid;
    const timer = window.setTimeout(() => {
      saveInstantStudentPortalSnapshot({
        uid: activeUid,
        student,
        activeEnrollment,
        curriculumSubjects,
        publishedSchedule,
        publishedScheduleItems,
        scheduleOverrides,
        assignments,
        documents,
        attendanceRecords,
        subjectAttendanceSummary,
        studentSubmissions,
        assignmentsRefreshedAt: assignmentsSync.lastRefreshedAt,
        documentsRefreshedAt: documentsSync.lastRefreshedAt,
        assignmentsSyncVersionMs,
        documentsSyncVersionMs,
        scheduleRefreshedAt: scheduleSync.lastCheckedAt ?? scheduleCachedAt,
      });
    }, 250);

    return () => window.clearTimeout(timer);
  }, [
    isOnline,
    isOfflineSessionFallback,
    isRevokedTeacher,
    currentUser?.uid,
    userRole,
    student,
    activeEnrollment,
    curriculumSubjects,
    publishedSchedule,
    publishedScheduleItems,
    scheduleOverrides,
    assignments,
    documents,
    attendanceRecords,
    subjectAttendanceSummary,
    studentSubmissions,
    assignmentsSync.lastRefreshedAt,
    documentsSync.lastRefreshedAt,
    assignmentsSyncVersionMs,
    documentsSyncVersionMs,
    scheduleSync.lastCheckedAt,
    scheduleCachedAt,
  ]);

  // 1e. Keep instant session snapshot's active portalMode synced and pre-warm CR chunk when switching workspaces
  useEffect(() => {
    if (
      !currentUser?.uid ||
      !userRole ||
      isRevokedTeacher ||
      isOfflineSessionFallback ||
      currentUser.teacherStatus === 'revoked' ||
      currentUser.status === 'suspended'
    ) {
      return;
    }
    preloadPortalBundleForRole(userRole, portalMode);
    saveInstantSessionSnapshot({
      user: currentUser,
      userRole,
      portalMode,
    });
  }, [currentUser, userRole, portalMode, isRevokedTeacher, isOfflineSessionFallback]);

  const currentUserSeedRef = useRef<AdminUser | null>(currentUser);
  currentUserSeedRef.current = currentUser;

  // 2. Real-time listener for current user permissions and role updates
  useEffect(() => {
    if (!currentUser?.email) return;

    const unsubscribe = subscribeToUserAccount(
      currentUser.email,
      (updatedUser) => {
        if (updatedUser) {
          setCurrentUser((prev) => {
            const keepOptimistic =
              Boolean(prev?.profileImage?.assetId?.startsWith('pending_')) &&
              (updatedUser.profileImage?.version || 0) < (prev?.profileImage?.version || 0);
            const resolvedProfileImage = keepOptimistic
              ? prev!.profileImage
              : updatedUser.profileImage;
            if (
              prev &&
              prev.email?.toLowerCase() === updatedUser.email?.toLowerCase() &&
              !updatedUser.uid &&
              prev.uid
            ) {
              return {
                ...updatedUser,
                uid: prev.uid,
                id: prev.id || prev.uid,
                profileImage: resolvedProfileImage,
              };
            }
            return keepOptimistic
              ? { ...updatedUser, profileImage: resolvedProfileImage }
              : updatedUser;
          });

        // Keep StudentProfile avatar metadata in sync with canonical Firestore users/{uid} updates
        setStudent((prev) => {
          const keepOptimistic =
            Boolean(prev.profileImage?.assetId?.startsWith('pending_')) &&
            (updatedUser.profileImage?.version || 0) < (prev.profileImage?.version || 0);
          return {
            ...prev,
            uid: updatedUser.uid || prev.uid,
            profileImage: keepOptimistic
              ? prev.profileImage
              : updatedUser.profileImage !== undefined
              ? updatedUser.profileImage
              : prev.profileImage,
            avatarUrl:
              updatedUser.avatarUrl && !updatedUser.avatarUrl.includes('images.unsplash.com')
                ? updatedUser.avatarUrl
                : '',
          };
        });

        // Immediate real-time response to Teacher Revocation or account suspension
        if (updatedUser.teacherStatus === 'revoked' || updatedUser.status === 'suspended') {
          clearAllInstantHydrationCaches();
        }
        if (updatedUser.teacherStatus === 'revoked') {
          setIsRevokedTeacher(true);
          setUserRole('teacher');
          setShowCRAccessModal(false);
          setRevocationDetails({
            revokedAt: updatedUser.teacherRevokedAt,
            revokedBy: updatedUser.teacherRevokedBy,
            reason: updatedUser.teacherRevocationReason,
            subjectName: updatedUser.teacherRevocationSubject || updatedUser.assignedSubjects?.[0],
          });
        } else if (updatedUser.role) {
          setUserRole(updatedUser.role);
          if (updatedUser.role === 'teacher') {
            setIsRevokedTeacher(false);
            setRevocationDetails(null);
            setShowCRAccessModal(false);
          }
        }

        const isAuthenticCR = updatedUser.role !== 'teacher' && updatedUser.crStatus === 'active' && isUserCR(updatedUser);
        const isAuthenticGR = updatedUser.role !== 'teacher' && updatedUser.grStatus === 'active' && isUserGR(updatedUser);
        if (isAuthenticCR || isAuthenticGR) {
          const needsCRAck = isAuthenticCR && !updatedUser.crAcknowledged && !hasUserAcknowledgedCR(updatedUser);
          const needsGRAck = isAuthenticGR && !updatedUser.grAcknowledged && !hasUserAcknowledgedGR(updatedUser);
          if (needsCRAck || needsGRAck) {
            setShowCRAccessModal(true);
          }
        } else {
          // If not an authentic CR/GR (student or revoked)
          setShowCRAccessModal(false);
          if (updatedUser.role !== 'teacher' && portalMode === 'cr') {
            setPortalMode('student');
          }
          if (typeof window !== 'undefined' && (window.location.hash === '#cr' || window.location.hash === '#gr')) {
            history.replaceState(null, '', window.location.pathname);
          }
          }
        }
      },
      currentUserSeedRef.current
    );

    return () => {
      unsubscribe();
    };
  }, [currentUser?.email]);

  // 2a. Keep optimistic, committed, and rolled-back background profile image updates synchronized across all portals
  useEffect(() => {
    return subscribeToProfileImageSync((event) => {
      setCurrentUser((prev) => {
        if (!prev) return prev;
        const activeUid = prev.uid || prev.id;
        if (!activeUid || activeUid !== event.uid) return prev;
        return {
          ...prev,
          profileImage: event.profileImage,
          avatarUrl: '',
        };
      });
      setStudent((prev) => {
        if (prev.uid && prev.uid !== event.uid) return prev;
        return {
          ...prev,
          profileImage: event.profileImage,
          avatarUrl: '',
        };
      });
    });
  }, []);

  // 2b. URL Hash Guard: Respects #cr, #gr, or #student in browser URL without flickering
  useEffect(() => {
    const handleHashCheck = () => {
      if (typeof window === 'undefined') return;
      const hash = window.location.hash.toLowerCase();
      if (hash === '#cr' || hash === '#gr') {
        if (!currentUser || isUserRepresentative(currentUser)) {
          setPortalModeState('cr');
        }
      } else if (hash === '#student') {
        setPortalModeState('student');
      }
    };

    handleHashCheck();
    window.addEventListener('hashchange', handleHashCheck);
    return () => window.removeEventListener('hashchange', handleHashCheck);
  }, [currentUser]);

  // 2c. Real-time revocation guard: kick out if CR/GR privileges are explicitly revoked by Master Admin
  useEffect(() => {
    const repRevoked =
      currentUser &&
      !isUserRepresentative(currentUser) &&
      (currentUser.crStatus === 'revoked' || currentUser.grStatus === 'revoked');
    if (portalMode === 'cr' && repRevoked) {
      setPortalMode('student');
      if (typeof window !== 'undefined' && (window.location.hash === '#cr' || window.location.hash === '#gr')) {
        history.replaceState(null, '', window.location.pathname);
      }
    }
  }, [currentUser?.crStatus, currentUser?.grStatus, currentUser, portalMode]);



  // 2d. Real-time authoritative student section enrollment subscription
  useEffect(() => {
    if (
      !currentUser?.uid ||
      userRole === 'master_admin' ||
      userRole === 'teacher' ||
      isRevokedTeacher ||
      currentUser.teacherStatus === 'revoked'
    ) {
      setActiveEnrollment(null);
      return;
    }

    const unsubEnrollment = subscribeToStudentActiveEnrollment(currentUser.uid, (enrollment) => {
      setActiveEnrollment(enrollment);
      if (enrollment) {
        setStudent((prev) => ({
          ...prev,
          department: enrollment.className || prev.department,
          section: enrollment.sectionName || prev.section,
          session: enrollment.academicSession || prev.session,
        }));
      }
    });

    return () => unsubEnrollment();
  }, [currentUser?.uid, userRole, isRevokedTeacher, currentUser?.teacherStatus]);

  // 2d-attendance. Real-time temporary Attendance Assistant task subscription (Student / CR only)
  const attendanceTasksRefreshInFlightRef = React.useRef(false);
  const attendanceTasksBackoffUntilRef = React.useRef(0);

  const refreshActiveAttendanceTasksFromServer = React.useCallback(
    (force = false) => {
      if (
        !currentUser?.uid ||
        userRole === 'master_admin' ||
        userRole === 'teacher' ||
        isRevokedTeacher ||
        currentUser.teacherStatus === 'revoked'
      ) {
        setActiveAttendanceTasks([]);
        return;
      }
      const nowMs = Date.now();
      if (attendanceTasksRefreshInFlightRef.current) return;
      if (!force && nowMs < attendanceTasksBackoffUntilRef.current) return;

      attendanceTasksRefreshInFlightRef.current = true;
      fetchActiveAttendanceAssistantTask()
        .then((res) => {
          attendanceTasksBackoffUntilRef.current = 0;
          const active = (res.activeTasks || []).filter((t) =>
            isAttendanceAssistantTaskEffectivelyActive(t)
          );
          setActiveAttendanceTasks(active);
        })
        .catch((err: any) => {
          const status = Number(err?.status || 0);
          const code = String(err?.code || '');
          if (
            status === 429 ||
            status === 503 ||
            code === 'FIRESTORE_QUOTA_EXHAUSTED' ||
            code === 'FIRESTORE_UNAVAILABLE'
          ) {
            attendanceTasksBackoffUntilRef.current = Date.now() + 60_000;
          }
        })
        .finally(() => {
          attendanceTasksRefreshInFlightRef.current = false;
        });
    },
    [currentUser?.uid, userRole, isRevokedTeacher, currentUser?.teacherStatus]
  );

  useEffect(() => {
    if (
      !currentUser?.uid ||
      userRole === 'master_admin' ||
      userRole === 'teacher' ||
      isRevokedTeacher ||
      currentUser.teacherStatus === 'revoked'
    ) {
      setActiveAttendanceTasks([]);
      setShowAttendanceAssistant(false);
      setOpenedAttendanceTask(null);
      return;
    }

    // Rely on the live bounded Firestore subscription instead of duplicating server reads
    // on every mount and window focus event; fall back to the server endpoint only on listener error.
    const unsubAttendanceTasks = subscribeToStudentActiveAttendanceTasks(
      currentUser.uid,
      (tasks) => {
        const active = tasks.filter((t) => isAttendanceAssistantTaskEffectivelyActive(t));
        setActiveAttendanceTasks(active);
      },
      () => {
        refreshActiveAttendanceTasksFromServer(false);
      }
    );

    return () => {
      unsubAttendanceTasks();
    };
  }, [
    currentUser?.uid,
    userRole,
    isRevokedTeacher,
    currentUser?.teacherStatus,
    refreshActiveAttendanceTasksFromServer,
  ]);

  // Derived primitive student/CR subscription scope keys so profile metadata updates never tear down live listeners
  const isStudentOrCR =
    Boolean(currentUser) &&
    userRole !== 'master_admin' &&
    userRole !== 'teacher' &&
    !isRevokedTeacher &&
    currentUser?.teacherStatus !== 'revoked';
  const effectiveStudentUid = (currentUser?.uid || currentUser?.id || '').trim();
  const effectiveStudentSectionId = (activeEnrollment?.sectionId || currentUser?.sectionId || '').trim();
  const effectiveStudentClassRaw = (
    activeEnrollment?.assignedClass ||
    currentUser?.assignedClass ||
    (student.department && student.section ? `${student.department} ${student.section}` : '')
  ).trim();

  // 2e. Cached Weekly Schedule hydration + live date overrides + manual/one-shot published schedule check
  const triggerScheduleCheck = React.useCallback(
    async (mode: 'initial' | 'manual') => {
      if (!isStudentOrCR) return;
      const classId = effectiveStudentClassRaw;
      const cacheUid = effectiveStudentUid;
      if (!classId) {
        if (mode === 'manual') {
          setScheduleSync((prev) => ({
            ...prev,
            isChecking: false,
            status: 'error',
            error: 'Your class section assignment is still loading. Try again shortly.',
            message: null,
          }));
        }
        return;
      }

      const capturedToken = studentSessionTokenRef.current;
      setScheduleSync((prev) => ({
        ...prev,
        isChecking: true,
        status: 'loading',
        error: null,
        message: mode === 'manual' ? 'Checking server for latest timetable...' : prev.message,
      }));

      const [res, calendarRes] = await Promise.all([
        fetchPublishedScheduleOnce({
          classId,
          uid: cacheUid,
          mode,
          currentSchedule: publishedScheduleRef.current,
          includeOverridesOnManual: mode === 'manual',
          isCancelled: () => !isMountedRef.current || studentSessionTokenRef.current !== capturedToken,
        }),
        mode === 'manual'
          ? fetchAcademicCalendarBundle({ forceRefresh: true }).catch(() => null)
          : Promise.resolve(null),
      ]);

      if (
        calendarRes &&
        calendarRes.success &&
        isMountedRef.current &&
        studentSessionTokenRef.current === capturedToken
      ) {
        if (calendarRes.settings) setAcademicCalendarSettings(calendarRes.settings);
        setAcademicCalendarEntries(calendarRes.entries);
      }

      if (
        !isMountedRef.current ||
        studentSessionTokenRef.current !== capturedToken ||
        res.outcome === 'cancelled'
      ) {
        return;
      }

      if (res.ok) {
        if (res.changed && res.schedule) {
          setPublishedSchedule(res.schedule);
          setPublishedScheduleItems(mapRecurringToScheduleItems(res.schedule));
          setScheduleCachedAt(res.checkedAtMs);
          if (cacheUid) {
            cacheWeeklyScheduleInSW({
              uid: cacheUid,
              classId,
              schedule: res.schedule,
              overrides: res.overrides ?? scheduleOverridesRef.current,
            })
              .then((saved) => {
                if (
                  isMountedRef.current &&
                  studentSessionTokenRef.current === capturedToken &&
                  saved?.cachedAt
                ) {
                  setScheduleCachedAt(saved.cachedAt);
                }
              })
              .catch(() => {});
          }
        }
        if (Array.isArray(res.overrides)) {
          setScheduleOverrides(res.overrides);
        }
        setScheduleSync({
          isChecking: false,
          status: res.changed
            ? 'updated'
            : 'up_to_date',
          message: res.message,
          error: null,
          lastCheckedAt: res.checkedAtMs,
        });
      } else {
        setScheduleSync((prev) => ({
          ...prev,
          isChecking: false,
          status: res.outcome === 'offline' ? 'offline' : 'error',
          message: null,
          error: res.message,
        }));
      }
    },
    [
      isStudentOrCR,
      effectiveStudentClassRaw,
      effectiveStudentUid,
      mapRecurringToScheduleItems,
    ]
  );

  // Hydrate SW IndexedDB schedule + pending assignments cache + subscribe to live class cancellations/reschedules
  useEffect(() => {
    if (!isStudentOrCR) return;

    const classId = effectiveStudentClassRaw;
    if (!classId) return;

    const cacheUid = effectiveStudentUid;
    let cancelled = false;
    let hasLiveOverrides = false;

    // Hydrate cached Weekly Schedule, overrides, & pending assignments immediately from Service Worker IndexedDB (0 Firestore reads)
    if (cacheUid) {
      getCachedWeeklyScheduleFromSW({ uid: cacheUid, classId })
        .then((cached) => {
          if (cancelled || !cached) return;
          if (!publishedScheduleRef.current && cached.schedule) {
            setPublishedSchedule(cached.schedule);
            setPublishedScheduleItems(mapRecurringToScheduleItems(cached.schedule));
          }
          if (!hasLiveOverrides && Array.isArray(cached.overrides) && scheduleOverridesRef.current.length === 0) {
            setScheduleOverrides(cached.overrides);
          }
          if (cached.cachedAt) {
            setScheduleCachedAt((prev) => prev ?? cached.cachedAt);
          }
        })
        .catch(() => {});

      getCachedPendingAssignmentsFromSW({ uid: cacheUid, classId })
        .then((cached) => {
          if (cancelled || !cached || !Array.isArray(cached.assignments) || cached.assignments.length === 0) return;
          if (assignmentsRef.current.length === 0) {
            setAssignments(cached.assignments);
          }
        })
        .catch(() => {});
    }

    // Keep live scheduleOverrides listener intact for urgent class cancellation & room reschedule alerts
    const unsubOverrides = subscribeToScheduleOverrides(classId, (overrides) => {
      if (cancelled) return;
      hasLiveOverrides = true;
      setScheduleOverrides(overrides);
      if (cacheUid && publishedScheduleRef.current) {
        cacheWeeklyScheduleInSW({
          uid: cacheUid,
          classId,
          schedule: publishedScheduleRef.current,
          overrides,
        })
          .then((saved) => {
            if (!cancelled && saved?.cachedAt) setScheduleCachedAt(saved.cachedAt);
          })
          .catch(() => {});
      }
    });

    return () => {
      cancelled = true;
      unsubOverrides();
    };
  }, [
    isStudentOrCR,
    effectiveStudentUid,
    effectiveStudentClassRaw,
    mapRecurringToScheduleItems,
  ]);

  // Write-through pending/active student assignments to SW IndexedDB when online for full offline continuity
  useEffect(() => {
    if (
      !isOnline ||
      isOfflineSessionFallback ||
      !isStudentOrCR ||
      !effectiveStudentUid ||
      !effectiveStudentClassRaw
    ) {
      return;
    }
    const timer = window.setTimeout(() => {
      void cachePendingAssignmentsInSW({
        uid: effectiveStudentUid,
        classId: effectiveStudentClassRaw,
        assignments,
      });
    }, 250);
    return () => window.clearTimeout(timer);
  }, [
    isOnline,
    isOfflineSessionFallback,
    isStudentOrCR,
    effectiveStudentUid,
    effectiveStudentClassRaw,
    assignments,
  ]);

  // Keep offline cached note/file index synced with SW IndexedDB + handle Save Offline pins
  useEffect(() => {
    if (!isStudentOrCR || !effectiveStudentUid) {
      setOfflineNoteDocIds(new Set());
      return;
    }
    let cancelled = false;
    listDownloadedNotesFromSW(effectiveStudentUid)
      .then((summary) => {
        if (cancelled) return;
        setOfflineNoteDocIds(new Set(summary.entries.map((e) => e.docId)));
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [isStudentOrCR, effectiveStudentUid, offlineCacheVersion]);

  const handleToggleSaveNoteOffline = React.useCallback(
    async (doc: DocumentItem) => {
      if (!effectiveStudentUid || !doc.id) return;
      const isAlreadySaved = offlineNoteDocIds.has(doc.id);
      if (!isAlreadySaved && (!isOnline || !doc.fileUrl)) return;
      setSavingOfflineDocId(doc.id);
      try {
        if (isAlreadySaved) {
          await removeDownloadedNoteFromSW(effectiveStudentUid, doc.id);
        } else if (doc.fileUrl) {
          await saveNoteForOfflineInSW({
            uid: effectiveStudentUid,
            docId: doc.id,
            fileUrl: doc.fileUrl,
            fileName: doc.fileName || doc.title,
            fileType: doc.fileType || 'pdf',
            subjectId: doc.subjectId || '',
            subjectName: doc.subjectName || '',
            title: doc.title,
            sourceType: 'document',
            pinnedOffline: true,
          });
        }
        setOfflineCacheVersion((v) => v + 1);
      } catch {
        // Non-fatal offline cache error
      } finally {
        setSavingOfflineDocId((prev) => (prev === doc.id ? null : prev));
      }
    },
    [effectiveStudentUid, isOnline, offlineNoteDocIds]
  );

  // Persist UID-scoped student portal tab & subject drill-down in localStorage for instant navigation recall
  useEffect(() => {
    if (!isStudentOrCR || !effectiveStudentUid || showProfile || showAboutDeveloper) return;
    savePortalNavState(effectiveStudentUid, {
      studentTab: activeTab,
      selectedSubjectId,
    });
  }, [isStudentOrCR, effectiveStudentUid, activeTab, selectedSubjectId, showProfile, showAboutDeveloper]);

  // 1f. Ref for deduplicating auto-cached recent study notes per session
  const autoCachedDocIdsAttemptedRef = useRef<Set<string>>(new Set());

  // Eagerly auto-cache up to 6 recent approved course documents (<= 8 MB) for seamless offline reading within 100 MB LRU cap
  useEffect(() => {
    if (
      !isStudentOrCR ||
      !effectiveStudentUid ||
      !isOnline ||
      isOfflineSessionFallback ||
      documents.length === 0
    ) {
      return;
    }
    const navConn =
      typeof navigator !== 'undefined'
        ? (navigator as Navigator & { connection?: { saveData?: boolean } }).connection
        : undefined;
    if (navConn?.saveData === true) return;

    const candidates = documents
      .filter((doc) => {
        if (!doc.id || !doc.fileUrl) return false;
        if (offlineNoteDocIds.has(doc.id) || autoCachedDocIdsAttemptedRef.current.has(doc.id)) {
          return false;
        }
        if (!isApprovedStudyMaterialUrl(doc.fileUrl)) return false;
        const rawBytes = Number((doc as DocumentItem & { fileSizeBytes?: number }).fileSizeBytes || 0);
        if (rawBytes > 8 * 1024 * 1024) return false;
        return true;
      })
      .slice(0, 6);

    if (candidates.length === 0) return;

    let cancelled = false;
    const timer = window.setTimeout(async () => {
      let cachedAny = false;
      for (const doc of candidates) {
        if (cancelled) break;
        autoCachedDocIdsAttemptedRef.current.add(doc.id);
        try {
          const saved = await saveNoteForOfflineInSW({
            uid: effectiveStudentUid,
            docId: doc.id,
            fileUrl: doc.fileUrl!,
            fileName: doc.fileName || doc.title,
            fileType: doc.fileType || 'pdf',
            subjectId: doc.subjectId || '',
            subjectName: doc.subjectName || '',
            title: doc.title,
            sourceType: 'document',
            pinnedOffline: false,
            estimatedBytes: Number((doc as DocumentItem & { fileSizeBytes?: number }).fileSizeBytes || 0) || undefined,
          });
          if (saved) cachedAny = true;
        } catch {
          // Non-fatal background cache skip
        }
      }
      if (!cancelled && cachedAny) {
        setOfflineCacheVersion((v) => v + 1);
      }
    }, 900);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [
    isStudentOrCR,
    effectiveStudentUid,
    isOnline,
    isOfflineSessionFallback,
    documents,
    offlineNoteDocIds,
  ]);

  // Controlled one-time initial schedule fetch when opening Schedule page (or initial boot if cache is empty)
  useEffect(() => {
    if (!isStudentOrCR || !effectiveStudentUid || !effectiveStudentClassRaw) return;
    const scopeKey = `${effectiveStudentUid}::${effectiveStudentClassRaw.toLowerCase()}`;
    if (initialScheduleFetchedKeyRef.current === scopeKey) return;

    const hasCachedSchedule = Boolean(publishedScheduleRef.current);
    if (activeTab !== 'schedule' && hasCachedSchedule) return;

    initialScheduleFetchedKeyRef.current = scopeKey;
    void triggerScheduleCheck('initial');
  }, [
    isStudentOrCR,
    effectiveStudentUid,
    effectiveStudentClassRaw,
    activeTab,
    triggerScheduleCheck,
  ]);

  // 2e-b. Boot + 6-hour heartbeat Institutional Academic Calendar & non-urgent notices loader
  useEffect(() => {
    if (!currentUser?.uid) {
      setAcademicCalendarSettings(null);
      setAcademicCalendarEntries([]);
      return;
    }

    let cancelled = false;
    const syncCalendarAndNotices = async (forceRefresh = false) => {
      const [bundle] = await Promise.all([
        fetchAcademicCalendarBundle({ forceRefresh }).catch(() => null),
        fetchInstitutionalNoticesOnce({ forceRefresh }).catch(() => []),
      ]);
      if (cancelled || !bundle || !bundle.success) return;
      if (bundle.settings) {
        setAcademicCalendarSettings(bundle.settings);
      }
      setAcademicCalendarEntries(bundle.entries);
    };

    void syncCalendarAndNotices(false);
    const unsubHeartbeat = subscribeHeartbeatSync(() => {
      void syncCalendarAndNotices(true);
    });

    return () => {
      cancelled = true;
      unsubHeartbeat();
    };
  }, [currentUser?.uid]);

  // 2g. Verify & heal Web Push subscription silently on authenticated Student/CR/GR/Master Admin portal or PWA boot
  useEffect(() => {
    if (
      !currentUser?.uid ||
      userRole === 'teacher' ||
      isRevokedTeacher ||
      currentUser.teacherStatus === 'revoked'
    ) {
      return;
    }

    const effectiveRole =
      userRole === 'master_admin'
        ? 'admin'
        : isUserGR(currentUser) && !isUserCR(currentUser)
          ? 'gr'
          : isUserCR(currentUser)
            ? 'cr'
            : 'student';

    const activeUid = currentUser.uid;
    const runPushSync = (forceReplayMissed = false) => {
      if (isOfflineSessionFallback) return;
      if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
      void syncExistingPushSubscription({
        uid: activeUid,
        email: currentUser.email,
        role: effectiveRole,
        roles:
          currentUser.roles ||
          (effectiveRole === 'admin'
            ? ['master_admin']
            : effectiveRole === 'student'
              ? ['student']
              : ['student', effectiveRole]),
        gender: normalizeStudentGender(currentUser.gender, 'male'),
        isCR: isUserCR(currentUser),
        isGR: isUserGR(currentUser),
        classId: activeEnrollment?.classId || currentUser.classId || null,
        sectionId: activeEnrollment?.sectionId || currentUser.sectionId || null,
        assignedClass:
          activeEnrollment?.assignedClass || currentUser.assignedClass || null,
        forceReplayMissed,
      });
    };

    runPushSync(false);
    const handlePwaSync = () => runPushSync(false);
    const handleOnlineReconnect = () => runPushSync(true);
    window.addEventListener('classhub_pwa_installed', handlePwaSync);
    window.addEventListener('appinstalled', handlePwaSync);
    window.addEventListener('online', handleOnlineReconnect);
    return () => {
      window.removeEventListener('classhub_pwa_installed', handlePwaSync);
      window.removeEventListener('appinstalled', handlePwaSync);
      window.removeEventListener('online', handleOnlineReconnect);
    };
    // Enrollment hydration & profile field updates must not re-fire POST /api/push/subscribe;
    // backend resolves academic scope from Firestore users/{uid}.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    currentUser?.uid,
    userRole,
    isRevokedTeacher,
    currentUser?.teacherStatus,
    isOfflineSessionFallback,
  ]);

  useEffect(() => {
    const activeUid = currentUser?.uid;
    return () => {
      if (activeUid) {
        resetPushClientSessionState(activeUid);
      }
    };
  }, [currentUser?.uid]);

  // 2h. Scheduled PKT daily summaries (7:30 AM PKT) & first-class T-30m reminders are dispatched
  // exclusively by the server-side external cron-job.org scheduler (`POST /api/notifications/scheduler/tick`).
  // Browser-side polling is intentionally disabled so closed-tab delivery is authoritative and zero-duplicate.

  // 3. Real-time personal attendance subscription for enrolled student (daily + subject-wise)
  const effectiveStudentRosterId = currentUser?.studentId || currentUser?.id || student.id || '';
  const effectiveStudentEmail = currentUser?.email || student.email || '';
  useEffect(() => {
    if (!isStudentOrCR) return;

    const classId = effectiveStudentClassRaw;
    if (!classId) return;

    const unsubDaily = subscribeToStudentPersonalAttendance(
      classId,
      effectiveStudentRosterId,
      effectiveStudentEmail,
      (records) => {
        setAttendanceRecords(records);
      },
      { sectionId: effectiveStudentSectionId || undefined }
    );

    const unsubSubjectWise = subscribeToStudentSubjectWiseAttendance(
      classId,
      effectiveStudentRosterId,
      effectiveStudentEmail,
      (summary) => {
        setSubjectAttendanceSummary(summary);
      },
      { sectionId: effectiveStudentSectionId || undefined }
    );

    return () => {
      unsubDaily();
      unsubSubjectWise();
    };
  }, [
    isStudentOrCR,
    effectiveStudentClassRaw,
    effectiveStudentSectionId,
    effectiveStudentRosterId,
    effectiveStudentEmail,
  ]);

  // Keep shared Firestore listener cache scope & PII-free telemetry role aligned with active user.
  // Never clear the shared cache scope if a currentUser is still authenticated with a transiently missing uid.
  const hasCurrentUser = Boolean(currentUser);
  useEffect(() => {
    if (!hasCurrentUser) {
      setSharedCacheUserScope(null);
    } else if (currentUser?.uid) {
      setSharedCacheUserScope(currentUser.uid);
    }
    setClientMetricsRole(userRole || 'anonymous');
  }, [hasCurrentUser, currentUser?.uid, userRole]);

  // 4. Real-time Curriculum Subjects Subscription strictly scoped to active student/CR's enrolled section
  // Depends ONLY on student portal eligibility and authoritative sectionId so metadata hydration never re-subscribes.
  useEffect(() => {
    if (!isStudentOrCR) return;

    const unsubscribe = subscribeToCurriculumSubjects(
      (remoteSubjs) => {
        setRawCurriculumSubjects(remoteSubjs || []);
      },
      effectiveStudentSectionId ? { sectionId: effectiveStudentSectionId } : undefined
    );
    return () => unsubscribe();
  }, [isStudentOrCR, effectiveStudentSectionId]);

  // 4B. Pure in-memory curriculum subject filtering & mapping (0 Firestore reads)
  useEffect(() => {
    if (!isStudentOrCR || rawCurriculumSubjects === null) return;

    const studentScope = {
      sectionId: effectiveStudentSectionId || undefined,
      classId: activeEnrollment?.classId || currentUser?.classId,
      assignedClass: effectiveStudentClassRaw || undefined,
    };

    if (rawCurriculumSubjects.length > 0) {
      const filtered = rawCurriculumSubjects.filter((s) => doesOfferingMatchStudentSection(s, studentScope));
      const colors = ['#493222', '#668064', '#C84B31', '#B78103', '#3A7BD5', '#6A5ACD'];
      const mapped: SubjectInfo[] = filtered.map((s, idx) => ({
        id: s.id,
        name: s.name,
        fullName: s.name,
        code: s.code,
        teacher: s.assignedTeacher || 'Faculty Member',
        teacherEmail: s.teacherEmail || '',
        teacherUid: s.teacherUid || undefined,
        assignedClass: s.assignedClass || undefined,
        classId: s.classId || undefined,
        className: s.className || undefined,
        sectionId: s.sectionId || undefined,
        sectionName: s.sectionName || undefined,
        room: s.assignedClass ? `Class: ${s.assignedClass}` : 'Main Campus',
        iconName: 'code',
        creditHours: `${s.creditHours} Credit Hours`,
        totalNotes: 0,
        totalAssignments: 0,
        color: colors[idx % colors.length],
      }));
      setCurriculumSubjects(mapped);
    } else {
      setCurriculumSubjects([]);
    }
  }, [
    isStudentOrCR,
    rawCurriculumSubjects,
    effectiveStudentSectionId,
    activeEnrollment?.classId,
    currentUser?.classId,
    effectiveStudentClassRaw,
  ]);

  // 5. Real-time Student Personal Submissions & Grades Subscription
  useEffect(() => {
    if (!isStudentOrCR) return;
    const unsubscribe = subscribeToStudentSubmissions(
      {
        uid: currentUser?.uid,
        studentId: effectiveStudentRosterId,
        email: currentUser?.email,
      },
      (subs) => {
        setStudentSubmissions(subs);
      }
    );
    return () => unsubscribe();
  }, [isStudentOrCR, currentUser?.uid, currentUser?.email, effectiveStudentRosterId]);

  // 5B. Lightweight Section Content Sync Signal Listener (1 doc per section, shared across coursework & attendance archive)
  const triggerAssignmentsFetchRef = useRef<
    ((opts: {
      mode: 'initial' | 'manual';
      append?: boolean;
      cursor?: QueryDocumentSnapshot<DocumentData> | null;
      preferServer?: boolean;
      syncedSignalVersionMs?: number;
    }) => Promise<void>) | null
  >(null);
  const triggerDocumentsFetchRef = useRef<
    ((opts: {
      mode: 'initial' | 'manual';
      append?: boolean;
      cursor?: QueryDocumentSnapshot<DocumentData> | null;
      preferServer?: boolean;
      syncedSignalVersionMs?: number;
    }) => Promise<void>) | null
  >(null);

  useEffect(() => {
    if (!db || !isStudentOrCR || !effectiveStudentUid) return;
    if (!effectiveStudentSectionId && !effectiveStudentClassRaw) return;

    const scopeSuffix = buildStudentContentScopeKey({
      sectionId: effectiveStudentSectionId,
      targetClass: effectiveStudentClassRaw,
    });
    const contentScopeKey = `${effectiveStudentUid}::${scopeSuffix}`;

    const unsubscribe = subscribeToSectionContentSync(
      {
        sectionId: effectiveStudentSectionId || undefined,
        classId: effectiveStudentClassRaw || undefined,
      },
      (syncDoc) => {
        if (!syncDoc) return;
        const remoteAsgMs = resolveSyncTimestampForChannel(syncDoc, 'assignments');
        const remoteDocMs = resolveSyncTimestampForChannel(syncDoc, 'documents');
        remoteAssignmentsSignalRef.current = remoteAsgMs;
        remoteDocumentsSignalRef.current = remoteDocMs;

        const hasCachedAsg = Boolean(
          assignmentsRef.current.length > 0 || assignmentsSyncVersionRef.current
        );
        const asgDecision = evaluateSectionContentSyncDecision({
          mode: 'initial',
          hasCachedItems: hasCachedAsg,
          localSyncedVersionMs: assignmentsSyncVersionRef.current,
          remoteSignalVersionMs: remoteAsgMs,
        });
        if (asgDecision.reason === 'remote_signal_newer' && triggerAssignmentsFetchRef.current) {
          initialAssignmentsFetchedKeyRef.current = contentScopeKey;
          void triggerAssignmentsFetchRef.current({
            mode: 'initial',
            preferServer: true,
            syncedSignalVersionMs: remoteAsgMs,
          });
        }

        const hasCachedDoc = Boolean(
          documentsRef.current.length > 0 || documentsSyncVersionRef.current
        );
        const docDecision = evaluateSectionContentSyncDecision({
          mode: 'initial',
          hasCachedItems: hasCachedDoc,
          localSyncedVersionMs: documentsSyncVersionRef.current,
          remoteSignalVersionMs: remoteDocMs,
        });
        if (docDecision.reason === 'remote_signal_newer' && triggerDocumentsFetchRef.current) {
          initialDocumentsFetchedKeyRef.current = contentScopeKey;
          void triggerDocumentsFetchRef.current({
            mode: 'initial',
            preferServer: true,
            syncedSignalVersionMs: remoteDocMs,
          });
        }
      }
    );

    return () => unsubscribe();
  }, [
    isStudentOrCR,
    effectiveStudentUid,
    effectiveStudentSectionId,
    effectiveStudentClassRaw,
  ]);

  // 6A. Controlled One-Shot Initial Fetch & Manual Refresh for Student Assignments and Documents
  // Real-time snapshot listeners for assignments and documents are intentionally removed in the Student Portal
  // to eliminate unnecessary idle/session Firestore reads.
  const triggerAssignmentsFetch = React.useCallback(
    async (opts: {
      mode: 'initial' | 'manual';
      append?: boolean;
      cursor?: QueryDocumentSnapshot<DocumentData> | null;
      preferServer?: boolean;
      syncedSignalVersionMs?: number;
    }) => {
      if (!isStudentOrCR || !effectiveStudentUid) return;
      const capturedToken = studentSessionTokenRef.current;

      setAssignmentsSync((prev) => ({
        ...prev,
        isRefreshing: !opts.append,
        isLoadingMore: Boolean(opts.append),
        status: opts.append ? prev.status : 'loading',
        error: null,
        message: opts.mode === 'manual' && !opts.append ? 'Refreshing assignments...' : prev.message,
      }));

      const res = await fetchStudentAssignmentsOnce({
        uid: effectiveStudentUid,
        sectionId: effectiveStudentSectionId,
        targetClass: effectiveStudentClassRaw,
        mode: opts.mode,
        preferServer: opts.preferServer,
        append: opts.append,
        cursor: opts.cursor ?? null,
        cursorId: opts.cursor?.id,
        existingRawDocs: rawAssignmentDocsRef.current,
        existingDisplayIds: assignmentsRef.current.map((a) => a.id),
        isCancelled: () => !isMountedRef.current || studentSessionTokenRef.current !== capturedToken,
      });

      if (
        !isMountedRef.current ||
        studentSessionTokenRef.current !== capturedToken ||
        res.outcome === 'cancelled'
      ) {
        return;
      }

      if (res.ok && res.rawDocs !== null) {
        setRawAssignmentDocs(res.rawDocs);
        const syncedMs = Math.max(
          opts.syncedSignalVersionMs || 0,
          remoteAssignmentsSignalRef.current || 0,
          res.fetchedAtMs || Date.now()
        );
        setAssignmentsSyncVersionMs(syncedMs);
        setAssignmentsSync({
          isRefreshing: false,
          isLoadingMore: false,
          status: res.changed ? 'updated' : 'up_to_date',
          message: res.message,
          error: null,
          lastRefreshedAt: res.fetchedAtMs,
          hasMore: res.hasMore,
          nextCursor: res.nextCursor,
        });
      } else {
        setAssignmentsSync((prev) => ({
          ...prev,
          isRefreshing: false,
          isLoadingMore: false,
          status: res.outcome === 'offline' ? 'offline' : 'error',
          message: null,
          error: res.message,
        }));
      }
    },
    [
      isStudentOrCR,
      effectiveStudentUid,
      effectiveStudentSectionId,
      effectiveStudentClassRaw,
    ]
  );
  triggerAssignmentsFetchRef.current = triggerAssignmentsFetch;

  const triggerDocumentsFetch = React.useCallback(
    async (opts: {
      mode: 'initial' | 'manual';
      append?: boolean;
      cursor?: QueryDocumentSnapshot<DocumentData> | null;
      preferServer?: boolean;
      syncedSignalVersionMs?: number;
    }) => {
      if (!isStudentOrCR || !effectiveStudentUid) return;
      const capturedToken = studentSessionTokenRef.current;

      setDocumentsSync((prev) => ({
        ...prev,
        isRefreshing: !opts.append,
        isLoadingMore: Boolean(opts.append),
        status: opts.append ? prev.status : 'loading',
        error: null,
        message: opts.mode === 'manual' && !opts.append ? 'Refreshing documents...' : prev.message,
      }));

      const res = await fetchStudentDocumentsOnce({
        uid: effectiveStudentUid,
        sectionId: effectiveStudentSectionId,
        targetClass: effectiveStudentClassRaw,
        mode: opts.mode,
        preferServer: opts.preferServer,
        append: opts.append,
        cursor: opts.cursor ?? null,
        cursorId: opts.cursor?.id,
        existingRawDocs: rawDocumentDocsRef.current,
        existingDisplayIds: documentsRef.current.map((d) => d.id),
        isCancelled: () => !isMountedRef.current || studentSessionTokenRef.current !== capturedToken,
      });

      if (
        !isMountedRef.current ||
        studentSessionTokenRef.current !== capturedToken ||
        res.outcome === 'cancelled'
      ) {
        return;
      }

      if (res.ok && res.rawDocs !== null) {
        setRawDocumentDocs(res.rawDocs);
        const syncedMs = Math.max(
          opts.syncedSignalVersionMs || 0,
          remoteDocumentsSignalRef.current || 0,
          res.fetchedAtMs || Date.now()
        );
        setDocumentsSyncVersionMs(syncedMs);
        setDocumentsSync({
          isRefreshing: false,
          isLoadingMore: false,
          status: res.changed ? 'updated' : 'up_to_date',
          message: res.message,
          error: null,
          lastRefreshedAt: res.fetchedAtMs,
          hasMore: res.hasMore,
          nextCursor: res.nextCursor,
        });
      } else {
        setDocumentsSync((prev) => ({
          ...prev,
          isRefreshing: false,
          isLoadingMore: false,
          status: res.outcome === 'offline' ? 'offline' : 'error',
          message: null,
          error: res.message,
        }));
      }
    },
    [
      isStudentOrCR,
      effectiveStudentUid,
      effectiveStudentSectionId,
      effectiveStudentClassRaw,
    ]
  );
  triggerDocumentsFetchRef.current = triggerDocumentsFetch;

  // Background warm-up of secondary tabs, developer profile cache, and recent study notes on login & PWA install
  useEffect(() => {
    if (!currentUser?.uid) return;
    const warmTimer = window.setTimeout(() => {
      if (isOnline && !isOfflineSessionFallback) {
        void fetchDeveloperProfile({ mode: 'public' }).catch(() => {});
      }
      if (isStudentOrCR) {
        preloadStudentSecondaryModules();
      }
    }, 120);

    const handlePwaInstalledWarmup = () => {
      preloadPortalBundleForRole(userRole, portalMode);
      if (isOnline && !isOfflineSessionFallback) {
        void fetchDeveloperProfile({ mode: 'public' }).catch(() => {});
        if (isStudentOrCR && effectiveStudentUid && effectiveStudentClassRaw) {
          preloadStudentSecondaryModules();
          void triggerScheduleCheck('initial');
          void triggerAssignmentsFetch({ mode: 'initial' });
          void triggerDocumentsFetch({ mode: 'initial' });
        }
      }
    };

    window.addEventListener('appinstalled', handlePwaInstalledWarmup);
    window.addEventListener('classhub_pwa_installed', handlePwaInstalledWarmup);
    return () => {
      window.clearTimeout(warmTimer);
      window.removeEventListener('appinstalled', handlePwaInstalledWarmup);
      window.removeEventListener('classhub_pwa_installed', handlePwaInstalledWarmup);
    };
  }, [
    currentUser?.uid,
    userRole,
    portalMode,
    isStudentOrCR,
    isOnline,
    isOfflineSessionFallback,
    effectiveStudentUid,
    effectiveStudentClassRaw,
    triggerScheduleCheck,
    triggerAssignmentsFetch,
    triggerDocumentsFetch,
  ]);

  useEffect(() => {
    if (!db || !isStudentOrCR || !effectiveStudentUid) return;

    const scopeSuffix = buildStudentContentScopeKey({
      sectionId: effectiveStudentSectionId,
      targetClass: effectiveStudentClassRaw,
    });
    const contentScopeKey = `${effectiveStudentUid}::${scopeSuffix}`;
    const hasCachedPortalSnapshot = Boolean(
      INITIAL_STUDENT_SNAPSHOT && INITIAL_STUDENT_SNAPSHOT.uid === effectiveStudentUid
    );

    const shouldFetchAssignments =
      initialAssignmentsFetchedKeyRef.current !== contentScopeKey &&
      (activeTab === 'assignments' ||
        (activeTab === 'classes' && Boolean(selectedSubjectId)) ||
        !hasCachedPortalSnapshot);

    if (shouldFetchAssignments) {
      initialAssignmentsFetchedKeyRef.current = contentScopeKey;
      const hasCachedAssignments = Boolean(
        hasCachedPortalSnapshot &&
          (assignmentsRef.current.length > 0 || assignmentsSyncVersionRef.current)
      );
      const asgDecision = evaluateSectionContentSyncDecision({
        mode: 'initial',
        hasCachedItems: hasCachedAssignments,
        localSyncedVersionMs: assignmentsSyncVersionRef.current,
        remoteSignalVersionMs: remoteAssignmentsSignalRef.current,
      });
      if (asgDecision.shouldFetchFromFirestore) {
        void triggerAssignmentsFetch({
          mode: 'initial',
          preferServer: asgDecision.reason === 'remote_signal_newer',
          syncedSignalVersionMs: remoteAssignmentsSignalRef.current || undefined,
        });
      }
    }

    const shouldFetchDocuments =
      initialDocumentsFetchedKeyRef.current !== contentScopeKey &&
      (activeTab === 'classes' || !hasCachedPortalSnapshot);

    if (shouldFetchDocuments) {
      initialDocumentsFetchedKeyRef.current = contentScopeKey;
      const hasCachedDocuments = Boolean(
        hasCachedPortalSnapshot &&
          (documentsRef.current.length > 0 || documentsSyncVersionRef.current)
      );
      const docDecision = evaluateSectionContentSyncDecision({
        mode: 'initial',
        hasCachedItems: hasCachedDocuments,
        localSyncedVersionMs: documentsSyncVersionRef.current,
        remoteSignalVersionMs: remoteDocumentsSignalRef.current,
      });
      if (docDecision.shouldFetchFromFirestore) {
        void triggerDocumentsFetch({
          mode: 'initial',
          preferServer: docDecision.reason === 'remote_signal_newer',
          syncedSignalVersionMs: remoteDocumentsSignalRef.current || undefined,
        });
      }
    }
  }, [
    isStudentOrCR,
    effectiveStudentUid,
    effectiveStudentSectionId,
    effectiveStudentClassRaw,
    activeTab,
    selectedSubjectId,
    triggerAssignmentsFetch,
    triggerDocumentsFetch,
  ]);

  // 6B. Pure in-memory derivation of student assignments and documents (0 Firestore reads)
  useEffect(() => {
    if (!currentUser || userRole === 'master_admin' || userRole === 'teacher' || isRevokedTeacher || currentUser.teacherStatus === 'revoked') return;

    const studentClassRaw = (
      activeEnrollment?.assignedClass ||
      currentUser?.assignedClass ||
      (student.department && student.section ? `${student.department} ${student.section}` : '')
    ).trim();

    const studentSectionScope = {
      sectionId: activeEnrollment?.sectionId || currentUser?.sectionId || undefined,
      classId: activeEnrollment?.classId || currentUser?.classId || undefined,
      className: activeEnrollment?.className || currentUser?.className || undefined,
      sectionName: activeEnrollment?.sectionName || currentUser?.sectionName || student.section || undefined,
      assignedClass: studentClassRaw || undefined,
    };

    if (rawAssignmentDocs !== null) {
      const submissionMap = new Map(studentSubmissions.map((s) => [s.assignmentId, s]));
      const list: AssignmentItem[] = [];
      for (const { id, data } of rawAssignmentDocs) {
        const belongsToSection = doesStudentContentBelongToSection(
          {
            subjectId: data.subjectId || data.subject,
            subjectName: data.subjectName || data.subject,
            subjectCode: data.subjectCode,
            assignmentId: data.assignmentId,
            classId: data.classId,
            className: data.className,
            sectionId: data.sectionId,
            sectionName: data.sectionName,
            targetClass: data.targetClass || data.assignedClass,
          },
          curriculumSubjects,
          studentSectionScope,
          { allowInstitutionWide: false }
        );
        if (!belongsToSection) continue;

        const mySub = submissionMap.get(id);
        const viewState = resolveStudentAssignmentViewState(data, mySub);

        list.push({
          id,
          ...data,
          submissionMode: viewState.submissionMode,
          allowOnlineSubmission: viewState.allowOnlineSubmission,
          physicalInstructions: data.physicalInstructions || undefined,
          resultsFinalized: viewState.resultsFinalized,
          resultsFinalizedAt: data.resultsFinalizedAt || undefined,
          resultsFinalizedBy: data.resultsFinalizedBy || undefined,
          status: viewState.status,
          grade: viewState.grade,
          teacherFeedback: viewState.teacherFeedback,
          submissionDate: viewState.submissionDate,
          submittedContent: viewState.submittedContent,
          submittedFileName: viewState.submittedFileName,
          submittedFileUrl: viewState.submittedFileUrl,
          isLate: viewState.isLate,
          submissionType: viewState.submissionType,
          submittedPhysically: viewState.submittedPhysically,
          autoZeroed: viewState.autoZeroed,
          publishedToStudent: viewState.publishedToStudent,
        } as unknown as AssignmentItem);
      }
      setAssignments(list);
      setActiveAssignment((prev) => {
        if (!prev) return null;
        return list.find((a) => a.id === prev.id) || prev;
      });
    } else if (studentSubmissions.length > 0 && assignmentsRef.current.length > 0) {
      // Keep submission & grading statuses live even while assignments list is served from instant cache
      const submissionMap = new Map(studentSubmissions.map((s) => [s.assignmentId, s]));
      setAssignments((prev) =>
        prev.map((asg) => {
          const mySub = submissionMap.get(asg.id);
          if (!mySub) return asg;
          const viewState = resolveStudentAssignmentViewState(asg as unknown as Record<string, any>, mySub);
          return {
            ...asg,
            status: viewState.status,
            grade: viewState.grade,
            teacherFeedback: viewState.teacherFeedback,
            submissionDate: viewState.submissionDate,
            submittedContent: viewState.submittedContent,
            submittedFileName: viewState.submittedFileName,
            submittedFileUrl: viewState.submittedFileUrl,
            isLate: viewState.isLate,
            submissionType: viewState.submissionType,
            submittedPhysically: viewState.submittedPhysically,
            autoZeroed: viewState.autoZeroed,
            publishedToStudent: viewState.publishedToStudent,
          };
        })
      );
    }

    if (rawDocumentDocs !== null) {
      const docList: DocumentItem[] = [];
      for (const { id, data } of rawDocumentDocs) {
        const belongsToSection = doesStudentContentBelongToSection(
          {
            subjectId: data.subjectId || data.subject,
            subjectName: data.subjectName || data.subject,
            subjectCode: data.subjectCode,
            assignmentId: data.assignmentId,
            classId: data.classId,
            className: data.className,
            sectionId: data.sectionId,
            sectionName: data.sectionName,
            targetClass: data.targetClass || data.assignedClass,
          },
          curriculumSubjects,
          studentSectionScope,
          { allowInstitutionWide: false }
        );
        if (!belongsToSection) continue;
        docList.push({ id, ...data } as DocumentItem);
      }
      setDocuments(docList);
    }
  }, [
    rawAssignmentDocs,
    rawDocumentDocs,
    curriculumSubjects,
    studentSubmissions,
    currentUser?.uid,
    currentUser?.id,
    currentUser?.email,
    currentUser?.assignedClass,
    currentUser?.sectionId,
    currentUser?.classId,
    currentUser?.className,
    currentUser?.sectionName,
    currentUser?.gender,
    currentUser?.isCR,
    currentUser?.isGR,
    currentUser?.crStatus,
    currentUser?.grStatus,
    currentUser?.teacherStatus,
    activeEnrollment?.assignedClass,
    activeEnrollment?.sectionId,
    activeEnrollment?.classId,
    activeEnrollment?.className,
    activeEnrollment?.sectionName,
    student.department,
    student.section,
    student.email,
    userRole,
    isRevokedTeacher,
  ]);

  const handleLoginSuccess = (
    user: AdminUser,
    role: UserRole,
    resolutionMeta?: {
      isRevokedTeacher?: boolean;
      revocationDetails?: {
        revokedAt?: string;
        revokedBy?: string;
        reason?: string;
        subjectName?: string;
      };
    }
  ) => {
    setIsAuthResolving(false);

    // Strict Revocation Gate: If teacher access is revoked, lock to dedicated Revocation Screen & wipe instant caches
    if (user.teacherStatus === 'revoked' || resolutionMeta?.isRevokedTeacher) {
      clearAllInstantHydrationCaches();
      setCurrentUser(user);
      setUserRole('teacher');
      setIsRevokedTeacher(true);
      if (resolutionMeta?.revocationDetails) {
        setRevocationDetails(resolutionMeta.revocationDetails);
      }
      return;
    }

    // Enforce multi-user persistent cache & shared-listener isolation before switching sessions
    const accountCacheHygiene = evaluateAccountSwitchCacheHygiene(user.uid);
    setSharedCacheUserScope(user.uid);
    setClientMetricsRole(role);

    // If a different account is signing in on this device, clear prior account's cached operational state & session metrics
    if ((student.uid && student.uid !== user.uid) || accountCacheHygiene.switchedAccount) {
      studentSessionTokenRef.current += 1;
      invalidateStudentContentSessionScope();
      clearInFlightScheduleFetches();
      initialScheduleFetchedKeyRef.current = null;
      initialAssignmentsFetchedKeyRef.current = null;
      initialDocumentsFetchedKeyRef.current = null;
      remoteAssignmentsSignalRef.current = 0;
      remoteDocumentsSignalRef.current = 0;
      setAssignmentsSyncVersionMs(null);
      setDocumentsSyncVersionMs(null);
      resetClientFirestoreMetrics();
      setClientMetricsRole(role);
      setShowFirestoreDiagnostics(false);
      clearAllInstantHydrationCaches();
      clearOfflineCacheInSW().catch(() => {});
      setActiveEnrollment(null);
      setRawCurriculumSubjects(null);
      setCurriculumSubjects(SUBJECTS);
      setPublishedSchedule(null);
      setPublishedScheduleItems(SCHEDULE_ITEMS);
      setScheduleOverrides([]);
      setScheduleCachedAt(null);
      setRawAssignmentDocs(null);
      setRawDocumentDocs(null);
      setAssignments([]);
      setDocuments([]);
      setAssignmentsSync({
        isRefreshing: false,
        isLoadingMore: false,
        status: 'idle',
        message: null,
        error: null,
        lastRefreshedAt: null,
        hasMore: false,
        nextCursor: null,
      });
      setDocumentsSync({
        isRefreshing: false,
        isLoadingMore: false,
        status: 'idle',
        message: null,
        error: null,
        lastRefreshedAt: null,
        hasMore: false,
        nextCursor: null,
      });
      setScheduleSync({
        isChecking: false,
        status: 'idle',
        message: null,
        error: null,
        lastCheckedAt: null,
      });
      setAttendanceRecords([]);
      setSubjectAttendanceSummary(null);
      setStudentSubmissions([]);
      setOfflineNoteDocIds(new Set());
      autoCachedDocIdsAttemptedRef.current.clear();
      setSavingOfflineDocId(null);
      setOfflineCacheVersion((v) => v + 1);
    }

    setIsRevokedTeacher(false);
    setRevocationDetails(null);
    setCurrentUser(user);
    setUserRole(role);

    const effectivePortalMode: 'student' | 'cr' =
      role !== 'teacher' && role !== 'master_admin' && isUserRepresentative(user) && portalMode === 'cr'
        ? 'cr'
        : 'student';

    // Pre-warm the active portal chunk and persist verified instant-hydration snapshot for next launch
    preloadPortalBundleForRole(role, effectivePortalMode);
    saveInstantSessionSnapshot({
      user,
      userRole: role,
      portalMode: effectivePortalMode,
    });

    // Preserve legacy active session marker for backward compatibility with SW offline fallback
    if (typeof window !== 'undefined') {
      try {
        localStorage.setItem(
          'awkum_active_session',
          JSON.stringify({
            email: user.email,
            uid: user.uid,
            role,
            savedAt: Date.now(),
          })
        );
      } catch (e) {}
    }

    if (role === 'master_admin') {
      enforceRootUrl();
    } else if (role === 'teacher') {
      // Direct Faculty Routing: Zero CR modals, zero student redirects
      setShowCRAccessModal(false);
      setPortalMode('student');
    } else if (role === 'student' || role === 'cr' || role === 'gr') {
      const pendingRedirect = popPendingStudentRedirect();
      if (pendingRedirect) {
        const route = getRouteStateFromPath(pendingRedirect);
        if (route) {
          setActiveTab(route.activeTab);
          setShowProfile(route.showProfile);
          setShowAboutDeveloper(Boolean(route.showAboutDeveloper));
          if (typeof window !== 'undefined') {
            history.pushState(null, '', pendingRedirect);
          }
        }
      } else if (typeof window !== 'undefined') {
        if (window.location.pathname === '/' || window.location.pathname === '') {
          const savedNav = readPortalNavState(user.uid);
          const restoredTab: TabType =
            savedNav?.studentTab &&
            ['home', 'schedule', 'classes', 'assignments', 'progress'].includes(savedNav.studentTab)
              ? (savedNav.studentTab as TabType)
              : 'home';
          const targetPath = getPathFromRouteState(restoredTab, false, false);
          history.replaceState(null, '', targetPath);
          setActiveTab(restoredTab);
          if (restoredTab === 'classes' && savedNav?.selectedSubjectId) {
            setSelectedSubjectId(savedNav.selectedSubjectId);
          }
          setShowProfile(false);
          setShowAboutDeveloper(false);
        } else {
          const route = getRouteStateFromPath(window.location.pathname);
          if (route) {
            setActiveTab(route.activeTab);
            setShowProfile(route.showProfile);
            setShowAboutDeveloper(Boolean(route.showAboutDeveloper));
          }
        }
      }

      setStudent((prev) => buildStudentProfileFromUser(user, prev));
    }

    // Check if newly granted CR or GR requires the official access granted confirmation
    const isAuthenticActiveCR =
      role !== 'teacher' &&
      user.role !== 'teacher' &&
      user.teacherStatus !== 'active' &&
      user.crStatus === 'active' &&
      isUserCR(user);
    const isAuthenticActiveGR =
      role !== 'teacher' &&
      user.role !== 'teacher' &&
      user.teacherStatus !== 'active' &&
      user.grStatus === 'active' &&
      isUserGR(user);
    if (
      (isAuthenticActiveCR && !user.crAcknowledged && !hasUserAcknowledgedCR(user)) ||
      (isAuthenticActiveGR && !user.grAcknowledged && !hasUserAcknowledgedGR(user))
    ) {
      setShowCRAccessModal(true);
    } else {
      setShowCRAccessModal(false);
    }
  };

  const handleLogout = () => {
    lastExplicitLoginRef.current = null;
    studentSessionTokenRef.current += 1;
    invalidateStudentContentSessionScope();
    clearInFlightScheduleFetches();
    initialScheduleFetchedKeyRef.current = null;
    initialAssignmentsFetchedKeyRef.current = null;
    initialDocumentsFetchedKeyRef.current = null;
    remoteAssignmentsSignalRef.current = 0;
    remoteDocumentsSignalRef.current = 0;
    setAssignmentsSyncVersionMs(null);
    setDocumentsSyncVersionMs(null);
    setSharedCacheUserScope(null);
    resetAllSharedSubscriptions();
    resetClientFirestoreMetrics();
    setClientMetricsRole('anonymous');
    setShowFirestoreDiagnostics(false);
    resetPushClientSessionState();
    clearProfileImageCache();
    clearAllInstantHydrationCaches();
    clearOfflineCacheInSW().catch(() => {});
    if (typeof window !== 'undefined') {
      try {
        if (window.location.hash) {
          history.replaceState(null, '', window.location.pathname);
        }
      } catch (e) {}
    }
    if (auth) {
      signOut(auth).catch(() => {});
    }
    setCurrentUser(null);
    setUserRole(null);
    setPendingVerificationEmail(null);
    setPendingVerificationContext(null);
    setAuthResolutionError(null);
    setIsRevokedTeacher(false);
    setRevocationDetails(null);
    setIsAuthResolving(false);
    setIsOfflineSessionFallback(false);
    setScheduleCachedAt(null);
    setAssignmentsSync({
      isRefreshing: false,
      isLoadingMore: false,
      status: 'idle',
      message: null,
      error: null,
      lastRefreshedAt: null,
      hasMore: false,
      nextCursor: null,
    });
    setDocumentsSync({
      isRefreshing: false,
      isLoadingMore: false,
      status: 'idle',
      message: null,
      error: null,
      lastRefreshedAt: null,
      hasMore: false,
      nextCursor: null,
    });
    setScheduleSync({
      isChecking: false,
      status: 'idle',
      message: null,
      error: null,
      lastCheckedAt: null,
    });
    setStudent(INITIAL_STUDENT);
    setActiveEnrollment(null);
    setRawCurriculumSubjects(null);
    setCurriculumSubjects(SUBJECTS);
    setPublishedSchedule(null);
    setPublishedScheduleItems(SCHEDULE_ITEMS);
    setScheduleOverrides([]);
    setRawAssignmentDocs(null);
    setRawDocumentDocs(null);
    setPortalMode('student');
    setShowCRAccessModal(false);
    setShowProfile(false);
    setShowAboutDeveloper(false);
    setShowAttendanceAssistant(false);
    setActiveAttendanceTasks([]);
    setOpenedAttendanceTask(null);
    setSelectedSubjectId(null);
    setAttendanceRecords([]);
    setSubjectAttendanceSummary(null);
    setStudentSubmissions([]);
    setAssignments([]);
    setDocuments([]);
    setOfflineNoteDocIds(new Set());
    autoCachedDocIdsAttemptedRef.current.clear();
    setSavingOfflineDocId(null);
    setOfflineCacheVersion((v) => v + 1);
  };

  // 0. Email verification pending screen: blocks all access to portals until verified
  if (pendingVerificationEmail) {
    return (
      <EmailVerificationPendingScreen
        email={pendingVerificationEmail}
        pendingContext={pendingVerificationContext}
        onVerificationSuccess={(user, role) => {
          setPendingVerificationEmail(null);
          setPendingVerificationContext(null);
          setAuthResolutionError(null);
          handleLoginSuccess(user, role, {
            isRevokedTeacher: user.teacherStatus === 'revoked',
            revocationDetails: user.teacherStatus === 'revoked' ? {
              revokedAt: user.teacherRevokedAt,
              revokedBy: user.teacherRevokedBy,
              reason: user.teacherRevocationReason,
              subjectName: user.teacherRevocationSubject || user.assignedSubjects?.[0],
            } : undefined,
          });
        }}
        onVerified={async () => {
          setPendingVerificationEmail(null);
          setPendingVerificationContext(null);
          if (auth?.currentUser) {
            try {
              const res = await resolveUserRole(auth.currentUser.email || '', undefined, auth.currentUser.uid);
              if (res.success && res.user && res.role) {
                handleLoginSuccess(res.user, res.role, {
                  isRevokedTeacher: res.isRevokedTeacher,
                  revocationDetails: res.revocationDetails,
                });
              } else if (res.error) {
                setAuthResolutionError(res.error);
              }
            } catch (e) {}
          }
        }}
        onBackToLogin={() => {
          setPendingVerificationEmail(null);
          setPendingVerificationContext(null);
          handleLogout();
        }}
      />
    );
  }

  // 0.1 Unified Branded Authentication & Authorization Loading Screen
  // Prevents any flashing between Student Portal / CR Modal / Teacher Portal
  if (isAuthResolving) {
    return (
      <div className="min-h-screen bg-[#FDFBF7] flex flex-col items-center justify-center p-6 text-center select-none">
        <div className="w-16 h-16 rounded-2xl bg-[#493222] p-2 flex items-center justify-center shadow-lg shadow-[#493222]/15 mb-5 animate-pulse">
          <AwkumEmblem className="w-full h-full object-contain" />
        </div>
        <h2 className="text-xl font-bold font-serif text-[#38271C] mb-2 tracking-wide">
          Abdul Wali Khan University Mardan
        </h2>
        <p className="text-sm text-[#806A56] font-sans tracking-wide">
          Verifying security credentials &amp; active portal authorization...
        </p>
        <div className="mt-6 flex items-center gap-2">
          <span className="w-2.5 h-2.5 rounded-full bg-[#493222] animate-bounce" style={{ animationDelay: '0ms' }} />
          <span className="w-2.5 h-2.5 rounded-full bg-[#493222] animate-bounce" style={{ animationDelay: '150ms' }} />
          <span className="w-2.5 h-2.5 rounded-full bg-[#493222] animate-bounce" style={{ animationDelay: '300ms' }} />
        </div>
      </div>
    );
  }

  // 0.2 Recoverable Authorization / Provisioning Failure Gate (Never falls back to Student Portal)
  if (!currentUser && authResolutionError) {
    return (
      <div className="min-h-screen bg-[#F8F0E5] flex items-center justify-center p-4">
        <div className="max-w-md w-full bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl p-6 sm:p-8 shadow-xl text-center space-y-5">
          <div className="w-14 h-14 mx-auto rounded-2xl bg-[#FDF0ED] border border-[#F5C2C1] text-[#C84B31] flex items-center justify-center">
            <AlertCircle className="w-7 h-7" />
          </div>
          <div className="space-y-2">
            <h2 className="text-lg font-bold text-[#38271C]">Account Provisioning Required</h2>
            <p className="text-xs text-[#806A56] leading-relaxed">{authResolutionError}</p>
          </div>
          <button
            type="button"
            onClick={handleLogout}
            className="w-full py-3 px-4 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] text-xs font-bold rounded-2xl transition-colors cursor-pointer"
          >
            Sign Out &amp; Return to Login
          </button>
        </div>
      </div>
    );
  }

  // 1. If not authenticated, render the shared Login Screen
  if (!currentUser || !userRole) {
    return (
      <LoginScreen
        onPreloadRole={preloadPortalBundleForRole}
        onLoginSuccess={(user, role, meta) => {
          lastExplicitLoginRef.current = { uid: user.uid || user.id || '', at: Date.now() };
          setAuthResolutionError(null);
          handleLoginSuccess(user, role, meta);
        }}
        onRequireEmailVerification={(email, context) => {
          setPendingVerificationEmail(email);
          setPendingVerificationContext(context || null);
          setCurrentUser(null);
          setUserRole(null);
        }}
      />
    );
  }

  // 1.1 Dedicated Teacher Access Revoked Screen (Strict Priority - Zero Student Portal Leak)
  if (currentUser.teacherStatus === 'revoked' || isRevokedTeacher) {
    return (
      <PortalChunkErrorBoundary>
        <Suspense fallback={<PortalLoadingFallback label="Loading status screen..." />}>
          <TeacherAccessRevokedScreen
            user={currentUser}
            onLogout={handleLogout}
            revocationDetails={revocationDetails || undefined}
          />
        </Suspense>
      </PortalChunkErrorBoundary>
    );
  }

  // 2. If Master Admin, render protected Master Admin Control Room
  if (userRole === 'master_admin') {
    return (
      <>
        <PortalChunkErrorBoundary>
          <Suspense fallback={<PortalLoadingFallback label="Loading Master Admin Portal..." />}>
            <AdminLayout currentUser={currentUser} onLogout={handleLogout} />
          </Suspense>
        </PortalChunkErrorBoundary>
        <ProfileImageToastHost />
      </>
    );
  }

  // 3. If Faculty/Teacher (active & unrevoked), render dedicated Teacher Portal directly
  if (userRole === 'teacher') {
    return (
      <>
        <PortalChunkErrorBoundary>
          <Suspense fallback={<PortalLoadingFallback label="Loading Teacher Portal..." />}>
            <TeacherLayout currentUser={currentUser} onLogout={handleLogout} />
          </Suspense>
        </PortalChunkErrorBoundary>
        <ProfileImageToastHost />
      </>
    );
  }

  // 4. One Account, Two Experiences: If student activated CR or GR workspace
  if (isUserRepresentative(currentUser) && portalMode === 'cr') {
    const activeRepType = getUserRepresentativeType(currentUser);
    return (
      <>
        <PortalChunkErrorBoundary>
          <Suspense
            fallback={
              <PortalLoadingFallback
                label={activeRepType === 'gr' ? 'Loading GR Workspace...' : 'Loading CR Workspace...'}
              />
            }
          >
            <CRLayout
              currentUser={currentUser}
              todaySchedule={todaySchedule}
              nextClass={nextClass}
              onReturnToStudentPortal={() => {
                setPortalMode('student');
                if (
                  typeof window !== 'undefined' &&
                  (window.location.hash === '#cr' || window.location.hash === '#gr')
                ) {
                  history.replaceState(null, '', window.location.pathname);
                }
              }}
              onLogout={handleLogout}
            />
          </Suspense>
        </PortalChunkErrorBoundary>
        <ProfileImageToastHost />
      </>
    );
  }

  const currentActiveAttendanceTask =
    activeAttendanceTasks.find((t) => isAttendanceAssistantTaskEffectivelyActive(t)) || null;

  const activeSectionTitle = showAttendanceAssistant
    ? 'Attendance Assistant'
    : showAboutDeveloper
    ? 'About Developer'
    : showProfile
    ? 'Profile & Settings'
    : selectedSubjectId
    ? 'Class Details'
    : activeTab === 'home'
    ? 'Dashboard'
    : activeTab === 'schedule'
    ? 'Weekly Timetable'
    : activeTab === 'classes'
    ? 'My Classes'
    : activeTab === 'assignments'
    ? 'Assignments & Tasks'
    : 'Attendance & Progress';

  const authoritativeClassName = activeEnrollment?.className || currentUser?.className || '';
  const authoritativeSectionName = activeEnrollment?.sectionName || currentUser?.sectionName || '';
  const authoritativeAcademicSession =
    activeEnrollment?.academicSession || currentUser?.academicSession || '';
  const authoritativeAssignedClass =
    activeEnrollment?.assignedClass ||
    currentUser?.assignedClass ||
    (authoritativeClassName && authoritativeSectionName
      ? `${authoritativeClassName} ${authoritativeSectionName}`
      : authoritativeClassName || '');

  // 5. Default: Render verified Student Portal (available to all students & CRs)
  return (
    <TeacherIdentityProvider
      viewer={currentUser}
      subjects={curriculumSubjects}
      publishedSchedule={publishedSchedule}
      assignments={assignments}
    >
    <div className="min-h-screen w-full bg-[#F8F0E5] text-[#38271C] flex flex-col md:flex-row selection:bg-[#493222] selection:text-[#FFF9F1]">
      {/* Desktop Sidebar: visible on md: (768px) and wider */}
      <div className="hidden md:block shrink-0">
        <StudentDesktopSidebar
          activeTab={activeTab}
          onChangeTab={(tab) => {
            handleTabChange(tab);
          }}
          student={student}
          viewer={currentUser}
          pendingAssignmentsCount={pendingAssignmentsCount}
          showProfile={showProfile}
          onOpenProfile={handleOpenProfile}
          showAboutDeveloper={showAboutDeveloper}
          onOpenAboutDeveloper={handleOpenAboutDeveloper}
          isCR={isUserCR(currentUser)}
          isGR={isUserGR(currentUser)}
          assignedClass={authoritativeAssignedClass}
          onOpenCRPanel={() => {
            const repType = getUserRepresentativeType(currentUser);
            setPortalMode('cr', repType);
          }}
          activeAssistantTask={currentActiveAttendanceTask}
          showAttendanceAssistant={showAttendanceAssistant}
          onOpenAttendanceAssistant={handleOpenAttendanceAssistant}
          onOpenFirestoreDiagnostics={() => setShowFirestoreDiagnostics(true)}
          onLogout={handleLogout}
        />
      </div>

      {/* Content Column (Header + Main Content Area) */}
      <div className="flex-1 flex flex-col min-w-0 w-full">
        {/* Global App Shell Header */}
        <Header
          student={student}
          viewer={currentUser}
          onOpenProfile={() => {
            if (showProfile) {
              handleTabChange(activeTab);
            } else {
              handleOpenProfile();
            }
          }}
          onOpenDrawer={() => setIsDrawerOpen(true)}
          isCR={isUserCR(currentUser)}
          isGR={isUserGR(currentUser)}
          assignedClass={authoritativeAssignedClass}
          onOpenCRPanel={() => setPortalMode('cr', getUserRepresentativeType(currentUser))}
          activeSectionTitle={activeSectionTitle}
        />

        {/* Offline Campus Connectivity Banner (renders only while offline) */}
        <OfflineBanner
          isOnline={isOnline}
          lastSyncedAt={scheduleCachedAt || null}
        />

        {/* One-Tap Phone & Browser Push Permission Banner (shown until permission granted) */}
        <PushPermissionBanner
          uid={studentAckUid}
          email={currentUser?.email || student.email}
          role={
            isUserGR(currentUser) && !isUserCR(currentUser)
              ? 'gr'
              : isUserCR(currentUser)
                ? 'cr'
                : 'student'
          }
          roles={
            currentUser?.roles ||
            (isUserGR(currentUser) && !isUserCR(currentUser)
              ? ['student', 'gr']
              : isUserCR(currentUser)
                ? ['student', 'cr']
                : ['student'])
          }
          gender={normalizeStudentGender(currentUser?.gender, 'male')}
          isCR={isUserCR(currentUser)}
          isGR={isUserGR(currentUser)}
          classId={activeEnrollment?.classId || currentUser?.classId || null}
          sectionId={activeEnrollment?.sectionId || currentUser?.sectionId || null}
          assignedClass={authoritativeAssignedClass || null}
          className="mx-4 mt-3 md:mx-6 md:mt-4 lg:mx-8"
        />

        {/* Main Content Area with Instant Non-Blocking Transitions */}
        <main className="relative min-h-[calc(100vh-120px)] overflow-x-hidden p-4 pb-28 md:p-6 md:pb-10 lg:p-8 lg:pb-12 w-full flex-1">
          <motion.div
            key={
              showAttendanceAssistant
                ? 'attendance-assistant'
                : showAboutDeveloper
                ? 'about-developer'
                : showProfile
                ? 'profile'
                : selectedSubjectId
                ? `subject-${selectedSubjectId}`
                : activeTab
            }
            initial={{ opacity: 0.92, y: 4 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{
              duration: 0.14,
              ease: [0.22, 1, 0.36, 1],
            }}
          >
            <Suspense fallback={<PortalLoadingFallback label="Loading view..." />}>
              {showAttendanceAssistant && (currentActiveAttendanceTask || openedAttendanceTask) ? (
                <StudentAttendanceAssistantView
                  currentUser={currentUser}
                  activeTask={(currentActiveAttendanceTask || openedAttendanceTask)!}
                  onBack={() => {
                    setShowAttendanceAssistant(false);
                    setOpenedAttendanceTask(null);
                  }}
                  onTaskCompleted={() => refreshActiveAttendanceTasksFromServer(true)}
                />
              ) : showAboutDeveloper ? (
                <DeveloperProfileView
                  onBack={() => handleTabChange('home')}
                  backLabel="Back to Student Portal"
                />
              ) : showProfile ? (
                <ProfileScreen
                  student={student}
                  viewer={currentUser}
                  onUpdateStudent={handleUpdateStudent}
                  onLogout={handleLogout}
                  isCR={isUserCR(currentUser)}
                  isGR={isUserGR(currentUser)}
                  assignedClass={currentUser?.assignedClass}
                  onOpenCRPanel={() => setPortalMode('cr', getUserRepresentativeType(currentUser))}
                  isOffline={!isOnline}
                  offlineCacheVersion={offlineCacheVersion}
                />
              ) : (
                <>
                  {activeTab === 'home' && (
                    <HomeScreen
                      student={student}
                      nextClass={nextClass}
                      todaySchedule={todaySchedule}
                      recentDocuments={documents}
                      dueSoonAssignments={dueSoonAssignments}
                      onChangeTab={handleTabChange}
                      onOpenDocument={(doc) => setPreviewDocument(doc)}
                      onOpenAssignment={(asg) => setActiveAssignment(asg)}
                      overallAttendancePercentage={overallAttendancePercentage}
                      presentDaysCount={presentDaysCount}
                      totalDaysCount={totalFinalizedDays}
                      isCR={isUserCR(currentUser)}
                      isGR={isUserGR(currentUser)}
                      assignedClass={authoritativeAssignedClass}
                      enrolledClassName={authoritativeClassName}
                      enrolledSectionName={authoritativeSectionName}
                      academicSession={authoritativeAcademicSession}
                      enrollmentStatus={activeEnrollment?.status || (authoritativeClassName ? 'Active' : undefined)}
                      onOpenCRPanel={() => setPortalMode('cr', getUserRepresentativeType(currentUser))}
                      totalSubjectsCount={curriculumSubjects.length}
                      liveScheduleState={liveScheduleState}
                      onLiveBoundaryCrossed={refreshLiveScheduleState}
                      isOffline={!isOnline}
                    />
                  )}

                  {activeTab === 'schedule' && (
                    <ScheduleScreen
                      scheduleItems={activeScheduleItems}
                      reminders={reminders}
                      onToggleReminder={handleToggleReminder}
                      publishedSchedule={publishedSchedule}
                      scheduleOverrides={scheduleOverrides}
                      liveScheduleState={liveScheduleState}
                      isOffline={!isOnline}
                      scheduleCachedAt={scheduleCachedAt}
                      onCheckLatestSchedule={() => {
                        void triggerScheduleCheck('manual');
                      }}
                      isCheckingSchedule={scheduleSync.isChecking}
                      scheduleSyncStatus={scheduleSync.status}
                      scheduleSyncMessage={scheduleSync.message}
                      scheduleSyncError={scheduleSync.error}
                      scheduleLastCheckedAt={scheduleSync.lastCheckedAt}
                    />
                  )}

                  {activeTab === 'classes' && (
                    <ClassesScreen
                      subjects={curriculumSubjects.map((s) => ({
                        ...s,
                        totalNotes: documents.filter((d) => d.subjectId === s.id || d.subjectName?.toLowerCase() === s.name.toLowerCase()).length,
                        totalAssignments: assignments.filter((a) => a.subjectId === s.id || a.subjectName?.toLowerCase() === s.name.toLowerCase()).length,
                      }))}
                      documents={documents}
                      assignments={assignments}
                      selectedSubjectId={selectedSubjectId}
                      onSelectSubject={(id) => setSelectedSubjectId(id)}
                      onOpenDocument={(doc) => setPreviewDocument(doc)}
                      onOpenAssignment={(asg) => setActiveAssignment(asg)}
                      isOffline={!isOnline}
                      onRefreshDocuments={() => {
                        void triggerDocumentsFetch({ mode: 'manual' });
                      }}
                      isRefreshingDocuments={documentsSync.isRefreshing}
                      documentsSyncStatus={documentsSync.status}
                      documentsSyncMessage={documentsSync.message}
                      documentsSyncError={documentsSync.error}
                      documentsLastRefreshedAt={documentsSync.lastRefreshedAt}
                      hasMoreDocuments={documentsSync.hasMore}
                      isLoadingMoreDocuments={documentsSync.isLoadingMore}
                      onLoadMoreDocuments={
                        documentsSync.nextCursor
                          ? () => {
                              void triggerDocumentsFetch({
                                mode: 'manual',
                                append: true,
                                cursor: documentsSync.nextCursor,
                              });
                            }
                          : undefined
                      }
                      onRefreshAssignments={() => {
                        void triggerAssignmentsFetch({ mode: 'manual' });
                      }}
                      isRefreshingAssignments={assignmentsSync.isRefreshing}
                      assignmentsSyncStatus={assignmentsSync.status}
                      assignmentsSyncMessage={assignmentsSync.message}
                      assignmentsSyncError={assignmentsSync.error}
                      assignmentsLastRefreshedAt={assignmentsSync.lastRefreshedAt}
                      offlineNoteDocIds={offlineNoteDocIds}
                      savingOfflineDocId={savingOfflineDocId}
                      onToggleSaveNoteOffline={handleToggleSaveNoteOffline}
                    />
                  )}

                  {activeTab === 'assignments' && (
                    <AssignmentsScreen
                      assignments={assignments}
                      subjects={curriculumSubjects.map((s) => ({
                        ...s,
                        totalNotes: documents.filter((d) => d.subjectId === s.id || d.subjectName?.toLowerCase() === s.name.toLowerCase()).length,
                        totalAssignments: assignments.filter((a) => a.subjectId === s.id || a.subjectName?.toLowerCase() === s.name.toLowerCase()).length,
                      }))}
                      onOpenAssignment={(asg) => setActiveAssignment(asg)}
                      isOffline={!isOnline}
                      onRefreshAssignments={() => {
                        void triggerAssignmentsFetch({ mode: 'manual' });
                      }}
                      isRefreshingAssignments={assignmentsSync.isRefreshing}
                      assignmentsSyncStatus={assignmentsSync.status}
                      assignmentsSyncMessage={assignmentsSync.message}
                      assignmentsSyncError={assignmentsSync.error}
                      assignmentsLastRefreshedAt={assignmentsSync.lastRefreshedAt}
                      hasMoreAssignments={assignmentsSync.hasMore}
                      isLoadingMoreAssignments={assignmentsSync.isLoadingMore}
                      onLoadMoreAssignments={
                        assignmentsSync.nextCursor
                          ? () => {
                              void triggerAssignmentsFetch({
                                mode: 'manual',
                                append: true,
                                cursor: assignmentsSync.nextCursor,
                              });
                            }
                          : undefined
                      }
                    />
                  )}

                  {activeTab === 'progress' && (
                    <ProgressScreen
                      attendanceRecords={attendanceRecords}
                      subjectAttendanceSummary={subjectAttendanceSummary}
                      curriculumSubjects={curriculumSubjects}
                    />
                  )}
                </>
              )}
            </Suspense>
          </motion.div>
        </main>
      </div>

      {/* Docked Mobile Bottom Navigation */}
      <BottomNav
        activeTab={activeTab}
        onChangeTab={handleTabChange}
        pendingAssignmentsCount={pendingAssignmentsCount}
      />

        {/* Side Drawer Menu */}
        <SideDrawer
          isOpen={isDrawerOpen}
          onClose={() => setIsDrawerOpen(false)}
          activeTab={activeTab}
          onChangeTab={handleTabChange}
          student={student}
          viewer={currentUser}
          pendingAssignmentsCount={pendingAssignmentsCount}
          onOpenProfile={() => {
            handleOpenProfile();
          }}
          onOpenAboutDeveloper={() => {
            handleOpenAboutDeveloper();
          }}
          onOpenHelp={() => {
            handleOpenProfile();
          }}
          onLogout={handleLogout}
          isCR={isUserCR(currentUser)}
          isGR={isUserGR(currentUser)}
          assignedClass={authoritativeAssignedClass}
          onOpenCRPanel={() => {
            setIsDrawerOpen(false);
            setPortalMode('cr', getUserRepresentativeType(currentUser));
          }}
          activeAssistantTask={currentActiveAttendanceTask}
          onOpenAttendanceAssistant={() => {
            setIsDrawerOpen(false);
            handleOpenAttendanceAssistant();
          }}
        />

        {/* Modals */}
        <DocumentPreviewModal
          document={previewDocument}
          onClose={() => setPreviewDocument(null)}
          studentUid={effectiveStudentUid}
          isOffline={!isOnline}
          onOfflineCacheChange={() => setOfflineCacheVersion((v) => v + 1)}
        />

        <AssignmentDetailModal
          assignment={activeAssignment}
          onClose={() => setActiveAssignment(null)}
          studentUid={effectiveStudentUid}
          isOffline={!isOnline}
          onOfflineCacheChange={() => setOfflineCacheVersion((v) => v + 1)}
          onSubmitWork={handleSubmitAssignmentWork}
        />

        {showCRAccessModal &&
          isUserRepresentative(currentUser) &&
          (currentUser?.crStatus === 'active' || currentUser?.grStatus === 'active') &&
          currentUser?.role !== 'teacher' &&
          !isRevokedTeacher && (
          <Suspense fallback={null}>
            <CRAccessGrantedModal
              isOpen={true}
              representativeRole={getUserRepresentativeType(currentUser) || 'cr'}
              assignedClass={authoritativeAssignedClass}
              classNameLabel={authoritativeClassName}
              sectionNameLabel={authoritativeSectionName}
              onOpenCRPanel={() => {
                const repType = getUserRepresentativeType(currentUser) || 'cr';
                setShowCRAccessModal(false);
                if (currentUser?.email) {
                  if (repType === 'gr') {
                    markGRAccessAcknowledged(currentUser.email, currentUser.uid);
                    setCurrentUser((prev) => (prev ? { ...prev, grAcknowledged: true } : null));
                  } else {
                    markCRAccessAcknowledged(currentUser.email, currentUser.uid);
                    setCurrentUser((prev) => (prev ? { ...prev, crAcknowledged: true } : null));
                  }
                }
                setPortalMode('cr', repType);
              }}
              onContinueStudentPortal={() => {
                const repType = getUserRepresentativeType(currentUser) || 'cr';
                setShowCRAccessModal(false);
                if (currentUser?.email) {
                  if (repType === 'gr') {
                    markGRAccessAcknowledged(currentUser.email, currentUser.uid);
                    setCurrentUser((prev) => (prev ? { ...prev, grAcknowledged: true } : null));
                  } else {
                    markCRAccessAcknowledged(currentUser.email, currentUser.uid);
                    setCurrentUser((prev) => (prev ? { ...prev, crAcknowledged: true } : null));
                  }
                }
              }}
            />
          </Suspense>
        )}

        {/* Read-only Current Session Firestore Client Diagnostics Panel */}
        {showFirestoreDiagnostics && (
          <Suspense fallback={null}>
            <FirestoreClientDiagnosticsModal
              isOpen={showFirestoreDiagnostics}
              onClose={() => setShowFirestoreDiagnostics(false)}
              portalLabel="Student Portal"
            />
          </Suspense>
        )}
        <ProfileImageToastHost />
    </div>
    </TeacherIdentityProvider>
  );
}

export default function App() {
  return (
    <>
      <AppUpdateBanner />
      <AppContent />
    </>
  );
}
