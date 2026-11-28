import React, { useState, useEffect, useRef } from 'react';
import {
  LayoutDashboard,
  CalendarCheck,
  Calendar,
  Users,
  History,
  BellRing,
  ArrowLeft,
  Menu,
} from 'lucide-react';
import {
  AdminUser,
  AnnouncementItem,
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
  getDailyAttendanceSession,
  formatDateKey,
  subscribeToClassAttendance,
  subscribeToRealClassStudents,
  resolveScheduledSubjectSessions,
} from '../../lib/attendanceService';
import { formatSectionDisplayLabel } from '../../lib/academicStructurePolicy';
import { AwkumEmblem } from '../common/AwkumLogo';
import { PushPermissionBanner } from '../common/PushPermissionBanner';
import { UserAvatar } from '../common/UserAvatar';
import { CoordinationHubView } from '../common/CoordinationHubView';
import { CRDashboardView } from './CRDashboardView';
import { CRAttendanceMarkingView } from './CRAttendanceMarkingView';
import { CRClassRosterView } from './CRClassRosterView';
import { CRAttendanceHistoryView } from './CRAttendanceHistoryView';
import { CRNotifyTeacherView } from './CRNotifyTeacherView';
import { CRAttendanceCorrectionModal } from './CRAttendanceCorrectionModal';
import { CRProfileView } from './CRProfileView';
import { CRSchedulePlannerView } from './CRSchedulePlannerView';
import { CRWeeklyReportView } from './CRWeeklyReportView';
import { CRMonthlyReportView } from './CRMonthlyReportView';
import { CRSideDrawer } from './CRSideDrawer';
import { CRAssignAssistantModal } from './CRAssignAssistantModal';
import { CRSmartAttendanceReviewCard } from './CRSmartAttendanceReviewCard';
import { CRAnnouncementsView } from './CRAnnouncementsView';
import { AnnouncementReadGateModal } from '../common/AnnouncementReadGateModal';
import {
  acknowledgeAnnouncement,
  subscribeAnnouncementAcknowledgements,
  subscribeScopedAnnouncements,
} from '../../lib/announcementService';
import { getPendingPopupAnnouncements } from '../../lib/announcementPolicy';
import {
  notifyTeacherForClass,
  syncExistingPushSubscription,
} from '../../lib/pwaNotificationService';

interface CRLayoutProps {
  currentUser: AdminUser;
  todaySchedule: ScheduleItem[];
  nextClass: ScheduleItem | undefined;
  onReturnToStudentPortal: () => void;
  onLogout: () => void;
}

export type CRTabType = 'dashboard' | 'attendance' | 'schedule' | 'students' | 'history' | 'weekly' | 'monthly' | 'notify' | 'coordination' | 'profile';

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
    return !isGR && Boolean(sess.finalized);
  };
  const [activeTab, setActiveTab] = useState<CRTabType>('dashboard');
  const [isDrawerOpen, setIsDrawerOpen] = useState(false);
  const [roster, setRoster] = useState<ClassStudentItem[]>([]);
  const [todaySession, setTodaySession] = useState<AttendanceSession | null>(null);
  const [allSessions, setAllSessions] = useState<AttendanceSession[]>([]);
  const [selectedSubjectSession, setSelectedSubjectSession] = useState<AttendanceSession | null>(null);
  const [correctingSession, setCorrectingSession] = useState<AttendanceSession | null>(null);
  const [preselectedNotifyClass, setPreselectedNotifyClass] = useState<ScheduleItem | undefined>(undefined);
  const [isAssignAssistantOpen, setIsAssignAssistantOpen] = useState(false);
  const [successToast, setSuccessToast] = useState<string | null>(null);
  const [smartAttendanceRefreshKey, setSmartAttendanceRefreshKey] = useState(0);

  // Live Announcements Read-Gate Popup for CR (Teacher CR-only, Teacher All+CR, Admin CR alerts)
  const [liveCRAnnouncements, setLiveCRAnnouncements] = useState<AnnouncementItem[]>([]);
  const [acknowledgedAnnouncementIds, setAcknowledgedAnnouncementIds] = useState<Set<string>>(
    () => new Set()
  );
  const crActorUid = currentUser.uid || currentUser.id;

  useEffect(() => {
    const unsubAck = subscribeAnnouncementAcknowledgements(crActorUid, (ids) => {
      setAcknowledgedAnnouncementIds(ids);
    });
    return () => unsubAck();
  }, [crActorUid]);

  useEffect(() => {
    if (!crActorUid) return;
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
    });
  }, [
    crActorUid,
    currentUser.email,
    currentUser.gender,
    currentUser.classId,
    currentUser.sectionId,
    assignedClass,
    repMode,
    genderScope,
  ]);

  useEffect(() => {
    const unsubAnn = subscribeScopedAnnouncements(
      {
        uid: crActorUid,
        email: currentUser.email,
        role: repMode,
        roles: currentUser.roles,
        isCR: isUserCR(currentUser),
        isGR: isUserGR(currentUser),
        crStatus: currentUser.crStatus,
        grStatus: currentUser.grStatus,
        gender: normalizeStudentGender(currentUser.gender, genderScope),
        portalContext: repMode,
        classId: currentUser.classId,
        className: currentUser.className,
        sectionId: currentUser.sectionId,
        sectionName: currentUser.sectionName,
        assignedClass,
      },
      [],
      (items) => {
        setLiveCRAnnouncements(items);
      }
    );
    return () => unsubAnn();
  }, [
    crActorUid,
    currentUser.email,
    currentUser.role,
    currentUser.crStatus,
    currentUser.grStatus,
    currentUser.gender,
    currentUser.classId,
    currentUser.className,
    currentUser.sectionId,
    currentUser.sectionName,
    assignedClass,
    repMode,
    genderScope,
  ]);

  const pendingCRPopupAnnouncements = getPendingPopupAnnouncements(
    liveCRAnnouncements,
    acknowledgedAnnouncementIds,
    crActorUid,
    currentUser.email
  );

  const handleAcknowledgeCRAnnouncement = async (announcementId: string) => {
    setAcknowledgedAnnouncementIds((prev) => {
      const next = new Set(prev);
      next.add(announcementId);
      return next;
    });
    await acknowledgeAnnouncement(crActorUid, announcementId);
  };

  const todayKey = formatDateKey();
  const todaySubjectSessions = assignedClass
    ? resolveScheduledSubjectSessions(
        assignedClass,
        todayKey,
        todaySchedule,
        allSessions
      )
    : [];

  // Load real enrolled students and real-time attendance sessions strictly scoped to CR's assigned section
  useEffect(() => {
    if (!assignedClass && !currentUser.sectionId) {
      setRoster([]);
      setTodaySession(null);
      setAllSessions([]);
      return;
    }

    const unsubStudents = subscribeToRealClassStudents(
      assignedClass,
      currentUser,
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

    // Initial fetch of today's session
    if (assignedClass) {
      getDailyAttendanceSession(assignedClass, formatDateKey()).then((sess) => {
        setTodaySession(sess);
      });
    }

    // Real-time listener for class attendance sessions
    const unsubAttendance = assignedClass
      ? subscribeToClassAttendance(assignedClass, (sessions) => {
          setAllSessions(sessions);
          const todayMatch = sessions.find((s) => s.date === todayKey);
          if (todayMatch) {
            setTodaySession(todayMatch);
          }
        })
      : () => {};

    return () => {
      unsubStudents();
      unsubAttendance();
    };
  }, [
    assignedClass,
    currentUser,
    currentUser.sectionId,
    currentUser.classId,
    currentUser.className,
    currentUser.sectionName,
    genderScope,
    todayKey,
  ]);

  const handleNavigateTab = (tab: CRTabType) => {
    setActiveTab(tab);
    setIsDrawerOpen(false);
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

  return (
    <div className="min-h-screen bg-[#F8F0E5] text-[#38271C] flex flex-col justify-between selection:bg-[#493222] selection:text-[#FFF9F1]">
      <div className="w-full max-w-2xl mx-auto flex-1 flex flex-col">
        {/* Top Persistent Bar: Hamburger Drawer Trigger, CR Brand, Student Portal Pill & CR Avatar */}
        <header className="sticky top-0 z-30 bg-[#FFFDF9]/95 backdrop-blur-md border-b border-[#E6D8C7] px-3 sm:px-4 py-2 transition-all">
          <div className="flex items-center justify-between gap-2">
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

            {/* Right: Student Portal Switch Pill + Representative Profile Avatar */}
            <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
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
        </header>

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
          className="mx-4 mt-3"
        />

        {/* Main Work Area */}
        <main className="p-4 pb-24 flex-1">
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
                  setActiveTab(tab);
                  window.scrollTo({ top: 0, behavior: 'smooth' });
                }}
                onSelectSessionToMark={(sess) => {
                  setSelectedSubjectSession(sess);
                }}
                onNotifyTeacherClick={handleOpenNotifyTeacher}
                onOpenAssignAssistant={() => setIsAssignAssistantOpen(true)}
              />
            </div>
          )}

          {activeTab === 'attendance' && (
            <CRAttendanceMarkingView
              assignedClass={assignedClass}
              crUser={{ id: currentUser.id, name: currentUser.name, email: currentUser.email }}
              viewer={currentUser}
              roster={roster}
              todaySubjectSessions={todaySubjectSessions}
              preselectedSession={selectedSubjectSession}
              representativeMode={repMode}
              genderScope={genderScope}
              onSelectSubjectSession={(sess) => setSelectedSubjectSession(sess)}
              onBackToDashboard={() => setActiveTab('dashboard')}
              onGoToHistory={() => {
                setActiveTab('history');
                window.scrollTo({ top: 0, behavior: 'smooth' });
              }}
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
              onBackToDashboard={() => setActiveTab('dashboard')}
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
              onBackToDashboard={() => setActiveTab('dashboard')}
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
              onBackToDashboard={() => setActiveTab('dashboard')}
              onOpenSessionCorrection={(sess) => setCorrectingSession(sess)}
            />
          )}

          {activeTab === 'weekly' && (
            <CRWeeklyReportView
              assignedClass={assignedClass}
              roster={roster}
              sessions={allSessions}
              representativeMode={repMode}
              genderScope={genderScope}
              onBackToDashboard={() => setActiveTab('dashboard')}
            />
          )}

          {activeTab === 'monthly' && (
            <CRMonthlyReportView
              assignedClass={assignedClass}
              roster={roster}
              sessions={allSessions}
              representativeMode={repMode}
              genderScope={genderScope}
              onBackToDashboard={() => setActiveTab('dashboard')}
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
              onBackToDashboard={() => setActiveTab('dashboard')}
            />
          )}

          {activeTab === 'profile' && (
            <CRProfileView
              currentUser={currentUser}
              representativeMode={repMode}
              onBackToDashboard={() => setActiveTab('dashboard')}
              onReturnToStudentPortal={onReturnToStudentPortal}
              onLogout={onLogout}
            />
          )}

          {activeTab === 'coordination' && (
            <div className="pt-2 space-y-5">
              <CRAnnouncementsView
                currentUser={currentUser}
                assignedClass={assignedClass}
                representativeMode={repMode}
              />
              <CoordinationHubView
                userRole="cr"
                currentUser={currentUser}
                todaySchedule={todaySchedule}
                nextClass={nextClass}
                onClose={() => setActiveTab('dashboard')}
                initialTab="announcements"
              />
            </div>
          )}
        </main>
      </div>

      {/* Bottom Sticky Mobile Navigation for CR/GR Portal */}
      <nav
        aria-label={isGR ? 'GR Portal Bottom Navigation' : 'CR Bottom Navigation'}
        className="fixed bottom-0 left-0 right-0 z-40 bg-[#FFFDF9]/95 backdrop-blur-md border-t border-[#E6D8C7] py-2 px-3 shadow-lg max-w-2xl mx-auto"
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
      />

      {/* Global Attendance Correction Modal when initiated from history */}
      {correctingSession && (
        <CRAttendanceCorrectionModal
          session={correctingSession}
          roster={roster}
          crName={currentUser.name}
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
      )}

      {/* Assign Attendance Assistant Modal */}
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

      {/* Mandatory 7-Second Read-Gate Popup for Teacher & Admin Live Announcements */}
      <AnnouncementReadGateModal
        announcements={pendingCRPopupAnnouncements}
        onAcknowledge={handleAcknowledgeCRAnnouncement}
      />
    </div>
  );
};
