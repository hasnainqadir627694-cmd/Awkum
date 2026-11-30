import React, { useState, useEffect, useRef, useMemo, lazy, Suspense } from 'react';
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
  NoticeItem,
} from './data/portalData';
import {
  AdminUser,
  AnnouncementItem,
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
import { db, auth } from './lib/firebase';
import { signOut, onAuthStateChanged } from 'firebase/auth';
import { collection, addDoc, serverTimestamp, query, onSnapshot, doc, setDoc } from 'firebase/firestore';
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
import { clearProfileImageCache } from './lib/profileImageService';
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
  isOnlineSubmissionAllowed,
  resolveStudentAssignmentViewState,
} from './lib/assignmentSubmissionPolicy';
import { subscribeToStudentSubmissions, TeacherSubmissionItem } from './lib/teacherService';
import { SubjectInfo } from './data/portalData';
import { subscribeToPublishedSchedule, subscribeToScheduleOverrides } from './lib/scheduleService';
import {
  RecurringSchedule,
  ScheduleOverrideItem,
  LiveScheduleState,
  calculateLiveScheduleState,
  getKarachiDateTime,
} from './lib/scheduleEngine';
import {
  type AcademicCalendarEntry,
  type AcademicCalendarSettings,
} from './lib/academicCalendarPolicy';
import {
  subscribeToAcademicCalendarEntries,
  subscribeToAcademicCalendarSettings,
} from './lib/academicCalendarService';
import { usePersistentState } from './hooks/usePersistentState';
import { useOnlineStatus } from './hooks/useOnlineStatus';
import { OfflineBanner } from './components/common/OfflineBanner';
import { PushPermissionBanner } from './components/common/PushPermissionBanner';
import {
  cacheWeeklyScheduleInSW,
  getCachedWeeklyScheduleFromSW,
  cacheLatestAnnouncementsInSW,
  getCachedLatestAnnouncementsFromSW,
  cacheOfflineStudentSessionInSW,
  getCachedOfflineStudentSessionFromSW,
  clearOfflineCacheInSW,
} from './lib/offlineCacheService';
import {
  readInstantSessionSnapshot,
  saveInstantSessionSnapshot,
  readInstantStudentPortalSnapshot,
  saveInstantStudentPortalSnapshot,
  clearAllInstantHydrationCaches,
} from './lib/instantHydrationCache';
import { motion, AnimatePresence } from 'motion/react';

// Screens & Layouts
import { LoginScreen } from './components/screens/LoginScreen';
import { HomeScreen } from './components/screens/HomeScreen';
import { ScheduleScreen } from './components/screens/ScheduleScreen';
import { ClassesScreen } from './components/screens/ClassesScreen';
import { AssignmentsScreen } from './components/screens/AssignmentsScreen';
import { ProgressScreen } from './components/screens/ProgressScreen';
import { AnnouncementReadGateModal } from './components/common/AnnouncementReadGateModal';
import { ProfileScreen } from './components/screens/ProfileScreen';
import {
  acknowledgeAnnouncement,
  announcementToNoticeItem,
  subscribeAnnouncementAcknowledgements,
  subscribeScopedAnnouncements,
} from './lib/announcementService';
import {
  getPendingPopupAnnouncements,
} from './lib/announcementPolicy';
import {
  syncExistingPushSubscription,
} from './lib/pwaNotificationService';
import { UnavailablePortalScreen } from './components/screens/UnavailablePortalScreen';
import { CRAccessGrantedModal } from './components/cr/CRAccessGrantedModal';
import { TeacherAccessRevokedScreen } from './components/screens/TeacherAccessRevokedScreen';
import { AwkumEmblem } from './components/common/AwkumLogo';
import {
  EmailVerificationPendingScreen,
  PendingVerificationContext,
} from './components/screens/EmailVerificationPendingScreen';

// Portal Layouts (statically imported so portal entry never fails with a dynamic chunk/proxy fetch error)
import { AdminLayout } from './components/admin/AdminLayout';
import { TeacherLayout } from './components/teacher/TeacherLayout';
import { CRLayout } from './components/cr/CRLayout';

function preloadPortalBundleForRole(_role: UserRole | null | undefined, _mode: 'student' | 'cr' = 'student'): void {
  // No-op: portal layouts are statically bundled for instant, fault-tolerant rendering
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
  preloadPortalBundleForRole(INITIAL_INSTANT_SESSION.userRole, INITIAL_INSTANT_SESSION.portalMode);
}
const AllAnnouncementsScreen = lazy(() =>
  import('./components/screens/AllAnnouncementsScreen').then((m) => ({
    default: m.AllAnnouncementsScreen,
  }))
);
const CoordinationHubView = lazy(() =>
  import('./components/common/CoordinationHubView').then((m) => ({
    default: m.CoordinationHubView,
  }))
);
const StudentQuizTaskScreen = lazy(() =>
  import('./components/screens/StudentQuizTaskScreen').then((m) => ({
    default: m.StudentQuizTaskScreen,
  }))
);
const StudentAttendanceAssistantView = lazy(() =>
  import('./components/screens/StudentAttendanceAssistantView').then((m) => ({
    default: m.StudentAttendanceAssistantView,
  }))
);

const PortalLoadingFallback: React.FC<{ label?: string }> = ({ label = 'Loading workspace...' }) => (
  <div className="min-h-screen bg-[#F8F0E5] flex flex-col items-center justify-center p-6 text-center">
    <div className="w-12 h-12 rounded-2xl bg-[#FFFDF9] border border-[#E6D8C7] flex items-center justify-center mb-3 shadow-sm">
      <AwkumEmblem size={28} />
    </div>
    <p className="text-sm font-semibold text-[#493222]">{label}</p>
    <p className="text-xs text-[#806A56] mt-1">AWKUM ClassHub</p>
  </div>
);
import { QuizMarkEntryTask } from './lib/quizPolicy';
import {
  fetchStudentActiveQuizTasks,
  subscribeToStudentActiveQuizTasks,
} from './lib/quizService';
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

export default function App() {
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
    setPortalModeState(mode);
    if (typeof window !== 'undefined') {
      const targetHash = mode === 'cr' ? (repType === 'gr' ? '#gr' : '#cr') : '#student';
      if (window.location.hash.toLowerCase() !== targetHash) {
        history.replaceState(null, '', `${window.location.pathname}${targetHash}`);
      }
    }
  }, []);
  const [showCRAccessModal, setShowCRAccessModal] = useState<boolean>(false);

  // Navigation & View state for Student Portal initialized dynamically from current browser URL
  const [activeTab, setActiveTab] = useState<TabType>(() => {
    if (typeof window !== 'undefined') {
      const route = getRouteStateFromPath(window.location.pathname);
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
  const [showAllAnnouncements, setShowAllAnnouncements] = useState<boolean>(() => {
    if (typeof window !== 'undefined') {
      const route = getRouteStateFromPath(window.location.pathname);
      if (route?.showAllAnnouncements) return true;
    }
    return false;
  });
  const [showCoordinationHub, setShowCoordinationHub] = useState<boolean>(false);
  const [showManageQuiz, setShowManageQuiz] = useState<boolean>(false);
  const [activeQuizTasks, setActiveQuizTasks] = useState<QuizMarkEntryTask[]>([]);
  const [showAttendanceAssistant, setShowAttendanceAssistant] = useState<boolean>(false);
  const [activeAttendanceTasks, setActiveAttendanceTasks] = useState<AttendanceAssistantTaskDoc[]>([]);
  const [openedAttendanceTask, setOpenedAttendanceTask] = useState<AttendanceAssistantTaskDoc | null>(null);
  const [isDrawerOpen, setIsDrawerOpen] = useState<boolean>(false);
  const [isDeviceFrame, setIsDeviceFrame] = useState<boolean>(false);

  // Selected drill-down states
  const [selectedSubjectId, setSelectedSubjectId] = useState<string | null>(null);
  const [previewDocument, setPreviewDocument] = useState<DocumentItem | null>(null);
  const [activeAssignment, setActiveAssignment] = useState<AssignmentItem | null>(null);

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
  const [notices, setNotices] = useState<NoticeItem[]>(
    () => INITIAL_STUDENT_SNAPSHOT?.notices ?? []
  );
  const [scopedAnnouncements, setScopedAnnouncements] = useState<AnnouncementItem[]>([]);
  const [acknowledgedAnnouncementIds, setAcknowledgedAnnouncementIds] = useState<Set<string>>(new Set());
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
  const [liveScheduleState, setLiveScheduleState] = useState<LiveScheduleState | null>(null);

  // Offline Connectivity & Service Worker IndexedDB Cache Metadata
  const isOnline = useOnlineStatus();
  const [scheduleCachedAt, setScheduleCachedAt] = useState<number | null>(
    () => INITIAL_STUDENT_SNAPSHOT?.savedAt ?? null
  );
  const [announcementsCachedAt, setAnnouncementsCachedAt] = useState<number | null>(
    () => INITIAL_STUDENT_SNAPSHOT?.savedAt ?? null
  );
  const [isOfflineSessionFallback, setIsOfflineSessionFallback] = useState<boolean>(false);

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
  const pendingStudentPopupAnnouncements = useMemo(
    () =>
      getPendingPopupAnnouncements(
        scopedAnnouncements,
        acknowledgedAnnouncementIds,
        currentUser?.uid || currentUser?.id,
        currentUser?.email || student.email
      ),
    [
      scopedAnnouncements,
      acknowledgedAnnouncementIds,
      currentUser?.uid,
      currentUser?.id,
      currentUser?.email,
      student.email,
    ]
  );
  const unreadAnnouncementsCount = pendingStudentPopupAnnouncements.length;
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

  const handleSubmitAssignmentWork = (
    assignmentId: string,
    answerText: string,
    fileName: string,
    fileUrl?: string,
    isLate?: boolean
  ) => {
    const now = new Date();
    const formattedDate = `${now.toLocaleDateString('en-US', {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
    })} at ${now.toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
    })}`;

    const targetAsg = assignments.find((a) => a.id === assignmentId);
    if (targetAsg && !isOnlineSubmissionAllowed(targetAsg)) {
      console.warn('[Assignments] Blocked online submission attempt for physical/hardcopy assignment:', assignmentId);
      return;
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

    // Also update preview modal if open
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

    // Persist to Cloud Firestore strictly bound to this assignment and subject
    if (db) {
      const cleanStudentKey = (student.email || student.id || currentUser?.uid || 'st').replace(/[^a-zA-Z0-9]/g, '_');
      const subDocId = `${assignmentId}_${cleanStudentKey}`;

      setDoc(
        doc(db, 'submissions', subDocId),
        {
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
        },
        { merge: true }
      ).catch((err) => {
        console.info('[Firestore] Submission recorded in student session. Remote sync awaiting authenticated user:', err?.message || err);
      });
    }
  };

  const handleAcknowledgeAnnouncement = async (noticeId: string) => {
    setAcknowledgedAnnouncementIds((prev) => {
      const next = new Set(prev);
      next.add(noticeId);
      return next;
    });
    await acknowledgeAnnouncement(studentAckUid, noticeId);
  };

  const handleOpenAllAnnouncements = () => {
    setShowAllAnnouncements(true);
    setShowCoordinationHub(false);
    setShowProfile(false);
    setShowManageQuiz(false);
    setShowAttendanceAssistant(false);
    setOpenedAttendanceTask(null);
    setSelectedSubjectId(null);
    if (typeof window !== 'undefined') {
      if (window.location.pathname !== '/announcements') {
        history.pushState(null, '', '/announcements');
      }
    }
  };

  const handleUpdateStudent = (updated: Partial<StudentProfile>) => {
    setStudent((prev) => ({ ...prev, ...updated }));
    if ('profileImage' in updated) {
      setCurrentUser((prev) => (prev ? { ...prev, profileImage: updated.profileImage ?? null } : prev));
    }
  };

  const handleTabChange = (tab: TabType) => {
    setActiveTab(tab);
    setShowAllAnnouncements(false);
    setShowCoordinationHub(false);
    setShowProfile(false);
    setShowManageQuiz(false);
    setShowAttendanceAssistant(false);
    setOpenedAttendanceTask(null);
    if (tab !== 'classes') {
      setSelectedSubjectId(null);
    }
    if (typeof window !== 'undefined') {
      const targetPath = getPathFromRouteState(tab, false, false);
      if (window.location.pathname !== targetPath) {
        history.pushState(null, '', targetPath);
      }
    }
  };

  const handleOpenProfile = () => {
    setShowProfile(true);
    setShowAllAnnouncements(false);
    setShowCoordinationHub(false);
    setShowManageQuiz(false);
    setShowAttendanceAssistant(false);
    setOpenedAttendanceTask(null);
    setSelectedSubjectId(null);
    if (typeof window !== 'undefined') {
      if (window.location.pathname !== '/profile') {
        history.pushState(null, '', '/profile');
      }
    }
  };

  const handleOpenManageQuiz = () => {
    setShowManageQuiz(true);
    setShowAttendanceAssistant(false);
    setOpenedAttendanceTask(null);
    setShowAllAnnouncements(false);
    setShowCoordinationHub(false);
    setShowProfile(false);
    setSelectedSubjectId(null);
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
    setOpenedAttendanceTask(activeTask);
    setShowAttendanceAssistant(true);
    setShowManageQuiz(false);
    setShowAllAnnouncements(false);
    setShowCoordinationHub(false);
    setShowProfile(false);
    setSelectedSubjectId(null);
  };

  // Listen to browser & Android Back / Forward navigation (popstate)
  useEffect(() => {
    const handlePopState = () => {
      if (typeof window === 'undefined') return;
      const route = getRouteStateFromPath(window.location.pathname);
      if (route) {
        setActiveTab(route.activeTab);
        setShowAllAnnouncements(Boolean(route.showAllAnnouncements));
        setShowCoordinationHub(false);
        setShowProfile(route.showProfile);
        if (route.activeTab !== 'classes') {
          setSelectedSubjectId(null);
        }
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
            recordUserLoginEvent(resolution.user, 'session').catch(() => {});
            handleLoginSuccess(resolution.user, resolution.role);
          } else {
            // If offline on campus after a page refresh, safely keep the verified instant snapshot or restore Student session from SW IndexedDB
            if (typeof navigator !== 'undefined' && navigator.onLine === false) {
              const instantSnapshot = readInstantSessionSnapshot();
              if (instantSnapshot && instantSnapshot.user.uid === firebaseUser.uid) {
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
          if (typeof navigator !== 'undefined' && navigator.onLine === false) {
            const instantSnapshot = readInstantSessionSnapshot();
            if (instantSnapshot && instantSnapshot.user.uid === firebaseUser.uid) {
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
            if (instantSnapshot) {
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
        notices,
        assignments,
        documents,
        attendanceRecords,
        subjectAttendanceSummary,
        studentSubmissions,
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
    notices,
    assignments,
    documents,
    attendanceRecords,
    subjectAttendanceSummary,
    studentSubmissions,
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

  // 2. Real-time listener for current user permissions and role updates
  useEffect(() => {
    if (!currentUser?.email) return;

    const unsubscribe = subscribeToUserAccount(currentUser.email, (updatedUser) => {
      if (updatedUser) {
        setCurrentUser(updatedUser);

        // Keep StudentProfile avatar metadata in sync with canonical Firestore users/{uid} updates
        setStudent((prev) => ({
          ...prev,
          uid: updatedUser.uid || prev.uid,
          profileImage: updatedUser.profileImage !== undefined ? updatedUser.profileImage : prev.profileImage,
          avatarUrl:
            updatedUser.avatarUrl && !updatedUser.avatarUrl.includes('images.unsplash.com')
              ? updatedUser.avatarUrl
              : '',
        }));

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
    });

    return () => {
      unsubscribe();
    };
  }, [currentUser?.email]);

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

  // 2d-quiz. Real-time temporary student mark-entry task subscription (Student / CR only)
  const refreshActiveQuizTasksFromServer = React.useCallback(() => {
    if (
      !currentUser?.uid ||
      userRole === 'master_admin' ||
      userRole === 'teacher' ||
      isRevokedTeacher ||
      currentUser.teacherStatus === 'revoked'
    ) {
      setActiveQuizTasks([]);
      return;
    }
    fetchStudentActiveQuizTasks()
      .then((tasks) => setActiveQuizTasks(tasks))
      .catch(() => {});
  }, [currentUser?.uid, userRole, isRevokedTeacher, currentUser?.teacherStatus]);

  useEffect(() => {
    if (
      !currentUser?.uid ||
      userRole === 'master_admin' ||
      userRole === 'teacher' ||
      isRevokedTeacher ||
      currentUser.teacherStatus === 'revoked'
    ) {
      setActiveQuizTasks([]);
      setShowManageQuiz(false);
      return;
    }

    const unsubTasks = subscribeToStudentActiveQuizTasks(currentUser.uid, (tasks) => {
      setActiveQuizTasks(tasks);
    });
    refreshActiveQuizTasksFromServer();

    const handleWindowFocus = () => refreshActiveQuizTasksFromServer();
    if (typeof window !== 'undefined') {
      window.addEventListener('focus', handleWindowFocus);
    }

    return () => {
      unsubTasks();
      if (typeof window !== 'undefined') {
        window.removeEventListener('focus', handleWindowFocus);
      }
    };
  }, [currentUser?.uid, userRole, isRevokedTeacher, currentUser?.teacherStatus, refreshActiveQuizTasksFromServer]);

  // 2d-attendance. Real-time temporary Attendance Assistant task subscription (Student / CR only)
  const refreshActiveAttendanceTasksFromServer = React.useCallback(() => {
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
    fetchActiveAttendanceAssistantTask()
      .then((res) => {
        const active = (res.activeTasks || []).filter((t) =>
          isAttendanceAssistantTaskEffectivelyActive(t)
        );
        setActiveAttendanceTasks(active);
      })
      .catch(() => {});
  }, [currentUser?.uid, userRole, isRevokedTeacher, currentUser?.teacherStatus]);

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

    const unsubAttendanceTasks = subscribeToStudentActiveAttendanceTasks(
      currentUser.uid,
      (tasks) => {
        const active = tasks.filter((t) => isAttendanceAssistantTaskEffectivelyActive(t));
        setActiveAttendanceTasks(active);
      }
    );
    refreshActiveAttendanceTasksFromServer();

    const handleWindowFocus = () => refreshActiveAttendanceTasksFromServer();
    if (typeof window !== 'undefined') {
      window.addEventListener('focus', handleWindowFocus);
    }

    return () => {
      unsubAttendanceTasks();
      if (typeof window !== 'undefined') {
        window.removeEventListener('focus', handleWindowFocus);
      }
    };
  }, [
    currentUser?.uid,
    userRole,
    isRevokedTeacher,
    currentUser?.teacherStatus,
    refreshActiveAttendanceTasksFromServer,
  ]);

  // 2e. Real-time published schedule & date overrides subscription + SW IndexedDB offline caching
  useEffect(() => {
    if (!currentUser || userRole === 'master_admin' || userRole === 'teacher' || isRevokedTeacher || currentUser.teacherStatus === 'revoked') return;

    const classId =
      activeEnrollment?.assignedClass ||
      currentUser.assignedClass ||
      (student.department && student.section ? `${student.department} ${student.section}` : '');
    if (!classId) return;

    const cacheUid = currentUser.uid || currentUser.id;
    let cancelled = false;
    let hasLiveSchedule = false;
    let hasLiveOverrides = false;
    let latestSchedule: RecurringSchedule | null = null;
    let latestOverrides: ScheduleOverrideItem[] = [];

    // Hydrate cached Weekly Schedule & overrides immediately from Service Worker IndexedDB
    if (cacheUid) {
      getCachedWeeklyScheduleFromSW({ uid: cacheUid, classId })
        .then((cached) => {
          if (cancelled || !cached) return;
          if (!hasLiveSchedule && cached.schedule) {
            latestSchedule = cached.schedule;
            setPublishedSchedule(cached.schedule);
            setPublishedScheduleItems(mapRecurringToScheduleItems(cached.schedule));
          }
          if (!hasLiveOverrides && Array.isArray(cached.overrides)) {
            latestOverrides = cached.overrides;
            setScheduleOverrides(cached.overrides);
          }
          if (cached.cachedAt) {
            setScheduleCachedAt(cached.cachedAt);
          }
        })
        .catch(() => {});
    }

    const unsubSchedule = subscribeToPublishedSchedule(classId, (weeklySchedule) => {
      if (cancelled) return;
      hasLiveSchedule = true;
      if (weeklySchedule) {
        latestSchedule = weeklySchedule;
        setPublishedSchedule(weeklySchedule);
        setPublishedScheduleItems(mapRecurringToScheduleItems(weeklySchedule));
        if (cacheUid) {
          cacheWeeklyScheduleInSW({
            uid: cacheUid,
            classId,
            schedule: weeklySchedule,
            overrides: latestOverrides,
          })
            .then((saved) => {
              if (!cancelled && saved?.cachedAt) setScheduleCachedAt(saved.cachedAt);
            })
            .catch(() => {});
        }
      } else if (typeof navigator === 'undefined' || navigator.onLine !== false) {
        latestSchedule = null;
        setPublishedSchedule(null);
        setPublishedScheduleItems([]);
      }
    });

    const unsubOverrides = subscribeToScheduleOverrides(classId, (overrides) => {
      if (cancelled) return;
      hasLiveOverrides = true;
      latestOverrides = overrides;
      setScheduleOverrides(overrides);
      if (cacheUid && latestSchedule) {
        cacheWeeklyScheduleInSW({
          uid: cacheUid,
          classId,
          schedule: latestSchedule,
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
      unsubSchedule();
      unsubOverrides();
    };
  }, [
    currentUser?.uid,
    currentUser?.id,
    currentUser?.email,
    currentUser?.assignedClass,
    activeEnrollment?.assignedClass,
    student.department,
    student.section,
    userRole,
    isRevokedTeacher,
    currentUser?.teacherStatus,
    mapRecurringToScheduleItems,
  ]);

  // 2e-b. Read-only Institutional Academic Calendar subscription (Admin holidays, closures, semester bounds)
  useEffect(() => {
    if (!currentUser?.uid) {
      setAcademicCalendarSettings(null);
      setAcademicCalendarEntries([]);
      return;
    }
    const unsubCalSettings = subscribeToAcademicCalendarSettings((settings) => {
      setAcademicCalendarSettings(settings);
    });
    const unsubCalEntries = subscribeToAcademicCalendarEntries((entries) => {
      setAcademicCalendarEntries(entries);
    });
    return () => {
      unsubCalSettings();
      unsubCalEntries();
    };
  }, [currentUser?.uid]);

  // 2f. Deterministic 1-second interval effect for live active/upcoming class countdown
  useEffect(() => {
    const calendarContext = {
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
    };

    const updateLiveState = () => {
      const state = calculateLiveScheduleState(
        publishedSchedule,
        scheduleOverrides,
        new Date(),
        calendarContext
      );
      setLiveScheduleState(state);
    };

    updateLiveState();
    const interval = setInterval(updateLiveState, 1000);

    const handleFocus = () => updateLiveState();
    window.addEventListener('focus', handleFocus);
    window.addEventListener('visibilitychange', handleFocus);

    return () => {
      clearInterval(interval);
      window.removeEventListener('focus', handleFocus);
      window.removeEventListener('visibilitychange', handleFocus);
    };
  }, [
    publishedSchedule,
    scheduleOverrides,
    academicCalendarSettings,
    academicCalendarEntries,
    activeEnrollment?.classId,
    activeEnrollment?.className,
    activeEnrollment?.sectionId,
    activeEnrollment?.sectionName,
    activeEnrollment?.assignedClass,
    currentUser?.classId,
    currentUser?.className,
    currentUser?.sectionId,
    currentUser?.sectionName,
    currentUser?.assignedClass,
  ]);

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
    const runPushSync = () => {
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
      });
    };

    runPushSync();
    window.addEventListener('classhub_pwa_installed', runPushSync);
    window.addEventListener('appinstalled', runPushSync);
    return () => {
      window.removeEventListener('classhub_pwa_installed', runPushSync);
      window.removeEventListener('appinstalled', runPushSync);
    };
  }, [
    currentUser?.uid,
    currentUser?.email,
    currentUser?.gender,
    currentUser?.crStatus,
    currentUser?.grStatus,
    currentUser?.classId,
    currentUser?.sectionId,
    currentUser?.assignedClass,
    activeEnrollment?.classId,
    activeEnrollment?.sectionId,
    activeEnrollment?.assignedClass,
    userRole,
    isRevokedTeacher,
    currentUser?.teacherStatus,
  ]);

  // 2h. Scheduled PKT daily summaries (7:30 AM PKT) & first-class T-30m reminders are dispatched
  // exclusively by the server-side external cron-job.org scheduler (`POST /api/notifications/scheduler/tick`).
  // Browser-side polling is intentionally disabled so closed-tab delivery is authoritative and zero-duplicate.

  // 3. Real-time personal attendance subscription for enrolled student (daily + subject-wise)
  useEffect(() => {
    if (!currentUser || userRole === 'master_admin' || userRole === 'teacher' || isRevokedTeacher || currentUser.teacherStatus === 'revoked') return;

    const classId =
      activeEnrollment?.assignedClass ||
      currentUser.assignedClass ||
      (student.department && student.section ? `${student.department} ${student.section}` : '');
    if (!classId) return;
    const studentId = currentUser.studentId || currentUser.id || student.id;
    const email = currentUser.email || student.email;

    const unsubDaily = subscribeToStudentPersonalAttendance(classId, studentId, email, (records) => {
      setAttendanceRecords(records);
    });

    const unsubSubjectWise = subscribeToStudentSubjectWiseAttendance(classId, studentId, email, (summary) => {
      setSubjectAttendanceSummary(summary);
    });

    return () => {
      unsubDaily();
      unsubSubjectWise();
    };
  }, [
    currentUser?.email,
    currentUser?.assignedClass,
    currentUser?.studentId,
    activeEnrollment?.assignedClass,
    student.section,
    userRole,
  ]);

  // 4. Real-time Curriculum Subjects Subscription scoped to student's enrolled section
  useEffect(() => {
    const isStudentOrCR =
      Boolean(currentUser) &&
      userRole !== 'master_admin' &&
      userRole !== 'teacher' &&
      !isRevokedTeacher &&
      currentUser?.teacherStatus !== 'revoked';

    const studentScope = {
      sectionId: activeEnrollment?.sectionId || currentUser?.sectionId,
      classId: activeEnrollment?.classId || currentUser?.classId,
      assignedClass:
        activeEnrollment?.assignedClass ||
        currentUser?.assignedClass ||
        (student.section ? `${student.department} ${student.section}` : undefined),
    };

    const unsubscribe = subscribeToCurriculumSubjects((remoteSubjs) => {
      if (remoteSubjs && remoteSubjs.length > 0) {
        const filtered = isStudentOrCR
          ? remoteSubjs.filter((s) => doesOfferingMatchStudentSection(s, studentScope))
          : remoteSubjs;
        const colors = ['#493222', '#668064', '#C84B31', '#B78103', '#3A7BD5', '#6A5ACD'];
        const mapped: SubjectInfo[] = filtered.map((s, idx) => ({
          id: s.id,
          name: s.name,
          fullName: s.name,
          code: s.code,
          teacher: s.assignedTeacher || 'Faculty Member',
          teacherEmail: s.teacherEmail || 'faculty@awkum.edu.pk',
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
    });
    return () => unsubscribe();
  }, [
    currentUser?.uid,
    currentUser?.sectionId,
    currentUser?.classId,
    currentUser?.assignedClass,
    currentUser?.teacherStatus,
    activeEnrollment?.sectionId,
    activeEnrollment?.classId,
    activeEnrollment?.assignedClass,
    student.section,
    student.department,
    userRole,
    isRevokedTeacher,
  ]);

  // 5. Real-time Student Personal Submissions & Grades Subscription
  useEffect(() => {
    if (!currentUser || userRole === 'master_admin' || userRole === 'teacher' || isRevokedTeacher || currentUser.teacherStatus === 'revoked') return;
    const unsubscribe = subscribeToStudentSubmissions(
      {
        uid: currentUser.uid,
        studentId: currentUser.studentId || student.id || currentUser.id,
        email: currentUser.email,
      },
      (subs) => {
        setStudentSubmissions(subs);
      }
    );
    return () => unsubscribe();
  }, [currentUser?.uid, currentUser?.email, currentUser?.studentId, currentUser?.id, student.id, userRole, isRevokedTeacher, currentUser?.teacherStatus]);

  // 6. Real-time Firestore synchronization for assignments, documents, and announcements
  useEffect(() => {
    if (!db || !currentUser || userRole === 'master_admin' || userRole === 'teacher' || isRevokedTeacher || currentUser.teacherStatus === 'revoked') return;

    const studentClassRaw = (
      activeEnrollment?.assignedClass ||
      currentUser?.assignedClass ||
      (student.department && student.section ? `${student.department} ${student.section}` : '')
    ).trim();
    const studentClass = studentClassRaw.toLowerCase();

    const studentSectionScope = {
      sectionId: activeEnrollment?.sectionId || currentUser?.sectionId || undefined,
      classId: activeEnrollment?.classId || currentUser?.classId || undefined,
      className: activeEnrollment?.className || currentUser?.className || undefined,
      sectionName: activeEnrollment?.sectionName || currentUser?.sectionName || student.section || undefined,
      assignedClass: studentClassRaw || undefined,
    };

    // A. Real assignments with strict class/section/offering isolation and per-assignment submission isolation
    let unsubAssignments = () => {};
    try {
      unsubAssignments = onSnapshot(collection(db, 'assignments'), (snapshot) => {
        const list: AssignmentItem[] = [];
        const submissionMap = new Map(studentSubmissions.map((s) => [s.assignmentId, s]));

        snapshot.forEach((d) => {
          if (d.exists()) {
            const data = d.data();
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
            if (!belongsToSection) return;

            const mySub = submissionMap.get(d.id);
            const viewState = resolveStudentAssignmentViewState(data, mySub);

            list.push({
              id: d.id,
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
        });
        setAssignments(list);

        // Keep open AssignmentDetailModal synchronized in real time when teacher publishes/updates marks
        setActiveAssignment((prev) => {
          if (!prev) return null;
          return list.find((a) => a.id === prev.id) || prev;
        });
      }, (err) => {
        console.info('[App] Assignments sync notice:', err.message);
      });
    } catch (e) {}

    // B. Real documents strictly isolated to the student's enrolled class, section, and subject offerings
    let unsubDocuments = () => {};
    try {
      unsubDocuments = onSnapshot(collection(db, 'documents'), (snapshot) => {
        const list: DocumentItem[] = [];
        snapshot.forEach((d) => {
          if (d.exists()) {
            const data = d.data();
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
            if (!belongsToSection) return;

            list.push({ id: d.id, ...data } as DocumentItem);
          }
        });
        setDocuments(list);
      }, (err) => {
        console.info('[App] Documents sync notice:', err.message);
      });
    } catch (e) {}

    // C. Real-time role- & section-scoped announcements + persistent acknowledgements + SW offline cache
    const cacheUid = currentUser.uid || currentUser.id;
    let cancelledNotices = false;
    let hasLiveNotices = false;

    if (cacheUid) {
      getCachedLatestAnnouncementsFromSW({ uid: cacheUid, classId: studentClass || 'default' })
        .then((cached) => {
          if (cancelledNotices || hasLiveNotices || !cached) return;
          if (Array.isArray(cached.items)) {
            setNotices(cached.items);
          }
          if (cached.cachedAt) {
            setAnnouncementsCachedAt(cached.cachedAt);
          }
        })
        .catch(() => {});
    }

    const mappedSubjectConfigs: SubjectConfig[] = curriculumSubjects.map((s) => ({
      id: s.id,
      name: s.name,
      code: s.code,
      creditHours: parseInt(s.creditHours, 10) || 3,
      assignedTeacher: s.teacher || null,
      teacherEmail: s.teacherEmail || '',
      teacherUid: s.teacherUid,
      status: s.teacher ? 'Assigned' : 'Unassigned',
      assignedClass: s.assignedClass,
      classId: s.classId,
      className: s.className,
      sectionId: s.sectionId,
      sectionName: s.sectionName,
      description: s.fullName || s.name,
      isActive: true,
    }));

    const unsubAcks = subscribeAnnouncementAcknowledgements(cacheUid, (ackSet) => {
      if (!cancelledNotices) {
        setAcknowledgedAnnouncementIds(ackSet);
      }
    });

    const unsubNotices = subscribeScopedAnnouncements(
      {
        portalContext: 'student',
        uid: currentUser.uid || currentUser.id,
        email: currentUser.email || student.email,
        role: isUserGR(currentUser) && !isUserCR(currentUser)
          ? 'gr'
          : isUserCR(currentUser)
            ? 'cr'
            : 'student',
        roles: currentUser.roles,
        isCR: isUserCR(currentUser),
        isGR: isUserGR(currentUser),
        crStatus: currentUser.crStatus,
        grStatus: currentUser.grStatus,
        gender: normalizeStudentGender(currentUser.gender, 'male'),
        classId: studentSectionScope.classId,
        className: studentSectionScope.className,
        sectionId: studentSectionScope.sectionId,
        sectionName: studentSectionScope.sectionName,
        assignedClass: studentSectionScope.assignedClass,
      },
      mappedSubjectConfigs,
      (scopedItems) => {
        if (cancelledNotices) return;
        hasLiveNotices = true;
        setScopedAnnouncements(scopedItems);

        const mappedNotices = scopedItems.map(announcementToNoticeItem);
        setNotices(mappedNotices);

        if (cacheUid) {
          cacheLatestAnnouncementsInSW({
            uid: cacheUid,
            classId: studentClass || 'default',
            items: mappedNotices,
          })
            .then((saved) => {
              if (!cancelledNotices && saved?.cachedAt) {
                setAnnouncementsCachedAt(saved.cachedAt);
              }
            })
            .catch(() => {});
        }
      }
    );

    return () => {
      cancelledNotices = true;
      unsubAssignments();
      unsubDocuments();
      unsubAcks();
      unsubNotices();
    };
  }, [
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
    activeEnrollment?.assignedClass,
    activeEnrollment?.sectionId,
    activeEnrollment?.classId,
    activeEnrollment?.className,
    activeEnrollment?.sectionName,
    student.department,
    student.section,
    userRole,
    curriculumSubjects,
    studentSubmissions,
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

    // If a different account is signing in on this device, clear prior account's cached operational state
    if (student.uid && student.uid !== user.uid) {
      clearAllInstantHydrationCaches();
      setActiveEnrollment(null);
      setCurriculumSubjects(SUBJECTS);
      setPublishedSchedule(null);
      setPublishedScheduleItems(SCHEDULE_ITEMS);
      setScheduleOverrides([]);
      setNotices([]);
      setAssignments([]);
      setDocuments([]);
      setAttendanceRecords([]);
      setSubjectAttendanceSummary(null);
      setStudentSubmissions([]);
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
          setShowAllAnnouncements(Boolean(route.showAllAnnouncements));
          setShowProfile(route.showProfile);
          if (typeof window !== 'undefined') {
            history.pushState(null, '', pendingRedirect);
          }
        }
      } else if (typeof window !== 'undefined') {
        if (window.location.pathname === '/' || window.location.pathname === '') {
          history.replaceState(null, '', '/home');
          setActiveTab('home');
          setShowAllAnnouncements(false);
          setShowProfile(false);
        } else {
          const route = getRouteStateFromPath(window.location.pathname);
          if (route) {
            setActiveTab(route.activeTab);
            setShowAllAnnouncements(Boolean(route.showAllAnnouncements));
            setShowProfile(route.showProfile);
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
    setAnnouncementsCachedAt(null);
    setStudent(INITIAL_STUDENT);
    setActiveEnrollment(null);
    setCurriculumSubjects(SUBJECTS);
    setPublishedSchedule(null);
    setPublishedScheduleItems(SCHEDULE_ITEMS);
    setScheduleOverrides([]);
    setNotices([]);
    setPortalMode('student');
    setShowCRAccessModal(false);
    setShowProfile(false);
    setShowManageQuiz(false);
    setActiveQuizTasks([]);
    setShowAttendanceAssistant(false);
    setActiveAttendanceTasks([]);
    setOpenedAttendanceTask(null);
    setSelectedSubjectId(null);
    setAttendanceRecords([]);
    setSubjectAttendanceSummary(null);
    setStudentSubmissions([]);
    setAssignments([]);
    setDocuments([]);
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
        onLoginSuccess={(user, role, meta) => {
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
      <TeacherAccessRevokedScreen
        user={currentUser}
        onLogout={handleLogout}
        revocationDetails={revocationDetails || undefined}
      />
    );
  }

  // 2. If Master Admin, render protected Master Admin Control Room
  if (userRole === 'master_admin') {
    return (
      <Suspense fallback={<PortalLoadingFallback label="Loading Master Admin Portal..." />}>
        <AdminLayout currentUser={currentUser} onLogout={handleLogout} />
      </Suspense>
    );
  }

  // 3. If Faculty/Teacher (active & unrevoked), render dedicated Teacher Portal directly
  if (userRole === 'teacher') {
    return (
      <Suspense fallback={<PortalLoadingFallback label="Loading Teacher Portal..." />}>
        <TeacherLayout currentUser={currentUser} onLogout={handleLogout} />
      </Suspense>
    );
  }

  // 4. One Account, Two Experiences: If student activated CR or GR workspace
  if (isUserRepresentative(currentUser) && portalMode === 'cr') {
    const activeRepType = getUserRepresentativeType(currentUser);
    return (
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
    );
  }

  const currentActiveAttendanceTask =
    activeAttendanceTasks.find((t) => isAttendanceAssistantTaskEffectivelyActive(t)) || null;

  const activeSectionTitle = showAttendanceAssistant
    ? 'Attendance Assistant'
    : showManageQuiz
    ? 'Manage Quiz (Temporary)'
    : showAllAnnouncements
    ? 'All Announcements'
    : showCoordinationHub
    ? 'Coordination Hub & Q&A'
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
    <div className="min-h-screen bg-[#EFE3D3]/40 text-[#38271C] flex justify-center selection:bg-[#493222] selection:text-[#FFF9F1]">
      {/* Container: If isDeviceFrame is on, wraps into an authentic smartphone shell; otherwise, responsive full layout */}
      <div
        className={`w-full transition-all duration-300 ${
          isDeviceFrame
            ? 'max-w-[430px] my-4 sm:my-8 rounded-[40px] shadow-2xl border-[10px] border-[#38271C] overflow-hidden bg-[#F8F0E5] ring-1 ring-black/10 mx-auto'
            : 'w-full bg-[#F8F0E5] min-h-screen flex flex-col lg:flex-row'
        }`}
      >
        {/* Device Speaker Notch in Phone Mode */}
        {isDeviceFrame && (
          <div className="bg-[#38271C] h-5 w-full flex items-center justify-center">
            <div className="w-16 h-1.5 bg-[#493222] rounded-full" />
          </div>
        )}

        {/* Desktop Sidebar: strictly visible on lg: (1024px) and wider when NOT in device frame emulation */}
        {!isDeviceFrame && (
          <div className="hidden lg:block shrink-0">
            <StudentDesktopSidebar
              activeTab={activeTab}
              onChangeTab={(tab) => {
                handleTabChange(tab);
              }}
              student={student}
              viewer={currentUser}
              unreadAnnouncementsCount={unreadAnnouncementsCount}
              pendingAssignmentsCount={pendingAssignmentsCount}
              showAllAnnouncements={showAllAnnouncements}
              onOpenAllAnnouncements={handleOpenAllAnnouncements}
              showCoordinationHub={showCoordinationHub}
              onOpenCoordinationHub={() => {
                setShowCoordinationHub(true);
                setShowAllAnnouncements(false);
                setShowProfile(false);
                setShowManageQuiz(false);
                setShowAttendanceAssistant(false);
                setOpenedAttendanceTask(null);
                setSelectedSubjectId(null);
              }}
              showProfile={showProfile}
              onOpenProfile={handleOpenProfile}
              isCR={isUserCR(currentUser)}
              isGR={isUserGR(currentUser)}
              assignedClass={authoritativeAssignedClass}
              onOpenCRPanel={() => {
                const repType = getUserRepresentativeType(currentUser);
                setPortalMode('cr', repType);
              }}
              activeQuizTasksCount={activeQuizTasks.length}
              showManageQuiz={showManageQuiz}
              onOpenManageQuiz={handleOpenManageQuiz}
              activeAssistantTask={currentActiveAttendanceTask}
              showAttendanceAssistant={showAttendanceAssistant}
              onOpenAttendanceAssistant={handleOpenAttendanceAssistant}
              onLogout={handleLogout}
            />
          </div>
        )}

        {/* Content Column (Header + Main Content Area) */}
        <div className={`flex-1 flex flex-col min-w-0 ${!isDeviceFrame ? 'w-full max-w-2xl lg:max-w-none mx-auto' : ''}`}>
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
            isDeviceFrame={isDeviceFrame}
            onToggleDeviceFrame={() => setIsDeviceFrame(!isDeviceFrame)}
            isCR={isUserCR(currentUser)}
            isGR={isUserGR(currentUser)}
            assignedClass={authoritativeAssignedClass}
            onOpenCRPanel={() => setPortalMode('cr', getUserRepresentativeType(currentUser))}
            activeSectionTitle={activeSectionTitle}
          />

          {/* Offline Campus Connectivity Banner (renders only while offline) */}
          <OfflineBanner
            isOnline={isOnline}
            lastSyncedAt={Math.max(scheduleCachedAt || 0, announcementsCachedAt || 0) || null}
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
            className="mx-4 mt-3 lg:mx-8 lg:mt-4"
          />

          {/* Main Content Area with Smooth Page Transitions */}
          <main className={`relative min-h-[calc(100vh-120px)] overflow-x-hidden ${
            isDeviceFrame
              ? 'p-4 pb-28'
              : 'p-4 pb-28 lg:p-8 lg:pb-12 max-w-7xl mx-auto w-full flex-1'
          }`}>
          <AnimatePresence mode="wait" initial={false}>
            <motion.div
              key={
                showAttendanceAssistant
                  ? 'attendance-assistant'
                  : showManageQuiz
                  ? 'manage-quiz'
                  : showAllAnnouncements
                  ? 'all-announcements'
                  : showCoordinationHub
                  ? 'coordination-hub'
                  : showProfile
                  ? 'profile'
                  : selectedSubjectId
                  ? `subject-${selectedSubjectId}`
                  : activeTab
              }
              initial={{ opacity: 0, y: 10, scale: 0.99 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: -8, scale: 0.99 }}
              transition={{
                duration: 0.2,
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
                  onTaskCompleted={refreshActiveAttendanceTasksFromServer}
                />
              ) : showManageQuiz ? (
                <StudentQuizTaskScreen
                  activeTasks={activeQuizTasks}
                  onBack={() => setShowManageQuiz(false)}
                  onTasksChanged={refreshActiveQuizTasksFromServer}
                />
              ) : showAllAnnouncements ? (
                <AllAnnouncementsScreen
                  announcements={scopedAnnouncements}
                  acknowledgedIds={acknowledgedAnnouncementIds}
                  onAcknowledge={handleAcknowledgeAnnouncement}
                  onBack={() => handleTabChange(activeTab)}
                  studentSectionLabel={authoritativeAssignedClass || undefined}
                />
              ) : showCoordinationHub ? (
                <CoordinationHubView
                  userRole={isUserRepresentative(currentUser) ? 'cr' : 'student'}
                  currentUser={currentUser}
                  student={student}
                  assignedSubjects={curriculumSubjects.map((s) => ({
                    id: s.id,
                    name: s.name,
                    code: s.code,
                    creditHours: Number(s.creditHours) || 3,
                    assignedTeacher: s.teacher || null,
                    teacherEmail: s.teacherEmail || '',
                    status: (s.teacher ? 'Assigned' : 'Unassigned') as 'Assigned' | 'Unassigned',
                    assignedClass: `${student.program || 'BSCS'} ${student.section || '3A'}`,
                    description: s.fullName || s.name,
                    isActive: true,
                  }))}
                  todaySchedule={todaySchedule}
                  nextClass={nextClass}
                  onBack={() => {
                    setShowCoordinationHub(false);
                  }}
                  onNavigateToTab={(tab, itemId) => {
                    setShowCoordinationHub(false);
                    if (tab === 'assignments' && itemId) {
                      const found = assignments.find((a) => a.id === itemId);
                      if (found) setActiveAssignment(found);
                    }
                    if (['home', 'schedule', 'classes', 'assignments', 'progress'].includes(tab)) {
                      handleTabChange(tab as TabType);
                    }
                  }}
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
                      notices={notices}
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
                      isOffline={!isOnline}
                      announcementsCachedAt={announcementsCachedAt}
                      onOpenAllAnnouncements={handleOpenAllAnnouncements}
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
                      notices={notices}
                      selectedSubjectId={selectedSubjectId}
                      onSelectSubject={(id) => setSelectedSubjectId(id)}
                      onOpenDocument={(doc) => setPreviewDocument(doc)}
                      onOpenAssignment={(asg) => setActiveAssignment(asg)}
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
          </AnimatePresence>
        </main>
      </div>

        {/* Docked Mobile Bottom Navigation */}
        <BottomNav
          activeTab={activeTab}
          onChangeTab={handleTabChange}
          pendingAssignmentsCount={pendingAssignmentsCount}
          isDeviceFrame={isDeviceFrame}
        />

        {/* Side Drawer Menu */}
        <SideDrawer
          isOpen={isDrawerOpen}
          onClose={() => setIsDrawerOpen(false)}
          activeTab={activeTab}
          onChangeTab={handleTabChange}
          student={student}
          viewer={currentUser}
          unreadAnnouncementsCount={unreadAnnouncementsCount}
          pendingAssignmentsCount={pendingAssignmentsCount}
          onOpenAllAnnouncements={() => {
            handleOpenAllAnnouncements();
          }}
          onOpenCoordinationHub={() => {
            setShowCoordinationHub(true);
            setShowAllAnnouncements(false);
            setShowProfile(false);
          }}
          onOpenProfile={() => {
            handleOpenProfile();
          }}
          onOpenSettings={() => {
            handleOpenProfile();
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
          activeQuizTasksCount={activeQuizTasks.length}
          onOpenManageQuiz={() => {
            setIsDrawerOpen(false);
            handleOpenManageQuiz();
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
        />

        <AssignmentDetailModal
          assignment={activeAssignment}
          onClose={() => setActiveAssignment(null)}
          onSubmitWork={handleSubmitAssignmentWork}
        />

        <CRAccessGrantedModal
          isOpen={
            showCRAccessModal &&
            isUserRepresentative(currentUser) &&
            (currentUser?.crStatus === 'active' || currentUser?.grStatus === 'active') &&
            currentUser?.role !== 'teacher' &&
            !isRevokedTeacher
          }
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

        {/* Mandatory 7-Second Read-Gate Live Announcement Popup */}
        <AnnouncementReadGateModal
          announcements={pendingStudentPopupAnnouncements}
          onAcknowledge={handleAcknowledgeAnnouncement}
        />
      </div>
    </div>
    </TeacherIdentityProvider>
  );
}
