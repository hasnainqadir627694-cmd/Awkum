import React, { useState, useEffect } from 'react';
import {
  Bell,
  MessageSquare,
  Megaphone,
  BookOpen,
  Calendar,
  Clock,
  Send,
  Plus,
  Search,
  Filter,
  CheckCircle2,
  AlertCircle,
  FileText,
  Paperclip,
  Check,
  ChevronRight,
  ExternalLink,
  User,
  Shield,
  X,
  Trash2,
  CheckCheck,
  LayoutDashboard,
  ArrowLeft,
  Lock,
} from 'lucide-react';
import {
  CoordinationAnnouncement,
  SubjectQuestion,
  QuestionReply,
  SmartNotification,
  subscribeToCoordinationAnnouncements,
  publishCoordinationAnnouncement,
  subscribeToUserNotifications,
  markNotificationAsRead,
  markAllNotificationsAsRead,
  deleteNotificationRecord,
  createSubjectQuestion,
  addQuestionReply,
  subscribeToStudentQuestions,
  subscribeToTeacherSubjectQuestions,
  subscribeToQuestionReplies,
  setQuestionStatus,
  AnnouncementCategory,
  AnnouncementPriority,
} from '../../lib/coordinationService';
import { AdminUser, SubjectConfig, TeacherAudienceMode } from '../../data/adminData';
import { StudentProfile, ScheduleItem } from '../../data/portalData';
import { uploadToCloudinary } from '../../lib/cloudinary';
import { formatTeacherClassSectionBadge } from '../../lib/multiSubjectTeachingPolicy';

export type CoordinationTab = 'overview' | 'announcements' | 'qa' | 'notifications';

interface CoordinationHubViewProps {
  userRole: 'student' | 'cr' | 'teacher' | 'admin';
  currentUser?: AdminUser | null;
  student?: StudentProfile | null;
  assignedSubjects?: SubjectConfig[];
  activeSubject?: SubjectConfig | null;
  todaySchedule?: ScheduleItem[];
  nextClass?: ScheduleItem;
  initialTab?: CoordinationTab;
  isOpenCreateAnnouncementModal?: boolean;
  onOpenCreateAnnouncementModal?: () => void;
  onCloseCreateAnnouncementModal?: () => void;
  onNavigateToTab?: (tab: string, itemId?: string) => void;
  onBack?: () => void;
  onClose?: () => void;
}

export const CoordinationHubView: React.FC<CoordinationHubViewProps> = ({
  userRole,
  currentUser,
  student,
  assignedSubjects = [],
  activeSubject = null,
  todaySchedule = [],
  nextClass,
  initialTab = 'overview',
  isOpenCreateAnnouncementModal,
  onOpenCreateAnnouncementModal,
  onCloseCreateAnnouncementModal,
  onNavigateToTab,
  onBack,
  onClose,
}) => {
  const [activeTab, setActiveTab] = useState<CoordinationTab>(initialTab);

  // Author identity
  const userUid = currentUser?.uid || student?.id || 'usr_anonymous';
  const userName = currentUser?.name || student?.name || 'Authorized Member';
  const userEmail = currentUser?.email || student?.email || '';
  const assignedClass =
    (userRole === 'teacher' && activeSubject?.assignedClass) ||
    currentUser?.assignedClass ||
    (student ? `${student.program || 'BSCS'} ${student.section || '3A'}` : 'BSCS 3A');

  const scopedSubjects =
    userRole === 'teacher' && activeSubject ? [activeSubject] : assignedSubjects;
  const subjectIds = scopedSubjects.map((s) => s.id);

  // Live collections
  const [announcements, setAnnouncements] = useState<CoordinationAnnouncement[]>([]);
  const [notifications, setNotifications] = useState<SmartNotification[]>([]);
  const [questions, setQuestions] = useState<SubjectQuestion[]>([]);

  // Q&A active thread modal
  const [activeQuestion, setActiveQuestion] = useState<SubjectQuestion | null>(null);
  const [activeThreadReplies, setActiveThreadReplies] = useState<QuestionReply[]>([]);
  const [replyInput, setReplyInput] = useState('');
  const [isSendingReply, setIsSendingReply] = useState(false);

  // New Question modal (Student)
  const [showAskModal, setShowAskModal] = useState(false);
  const [askSubjectId, setAskSubjectId] = useState('');
  const [askTitle, setAskTitle] = useState('');
  const [askText, setAskText] = useState('');
  const [askFile, setAskFile] = useState<File | null>(null);
  const [isSubmittingQuestion, setIsSubmittingQuestion] = useState(false);
  const [askSuccess, setAskSuccess] = useState('');
  const [askError, setAskError] = useState('');

  // New Announcement modal (CR / Teacher / Admin) — supports both controlled (parent quick action) and uncontrolled modes
  const [internalShowAnnouncementModal, setInternalShowAnnouncementModal] = useState(false);
  const showCreateAnnouncementModal =
    isOpenCreateAnnouncementModal !== undefined
      ? isOpenCreateAnnouncementModal
      : internalShowAnnouncementModal;

  const openCreateAnnouncementModal = () => {
    setAnnError('');
    setAnnSuccess('');
    if (onOpenCreateAnnouncementModal) {
      onOpenCreateAnnouncementModal();
    } else {
      setInternalShowAnnouncementModal(true);
    }
  };

  const closeCreateAnnouncementModal = () => {
    if (isPublishingAnn) return;
    setAnnError('');
    setAnnSuccess('');
    if (onCloseCreateAnnouncementModal) {
      onCloseCreateAnnouncementModal();
    } else {
      setInternalShowAnnouncementModal(false);
    }
  };

  const [annTitle, setAnnTitle] = useState('');
  const [annContent, setAnnContent] = useState('');
  const [annCategory, setAnnCategory] = useState<AnnouncementCategory>('General');
  const [annPriority, setAnnPriority] = useState<AnnouncementPriority>('normal');
  const [annSubjectId, setAnnSubjectId] = useState(
    activeSubject?.id || assignedSubjects[0]?.id || ''
  );
  const [annTeacherAudienceMode, setAnnTeacherAudienceMode] =
    useState<TeacherAudienceMode>('enrolled_students');
  const [isPublishingAnn, setIsPublishingAnn] = useState(false);
  const [annSuccess, setAnnSuccess] = useState('');
  const [annError, setAnnError] = useState('');

  // Keep selected subject scope synchronized when teacher switches active subject or modal opens
  useEffect(() => {
    const preferredSubjectId = activeSubject?.id || assignedSubjects[0]?.id || '';
    if (preferredSubjectId) {
      setAnnSubjectId(preferredSubjectId);
    }
  }, [activeSubject?.id, assignedSubjects]);

  // Dismiss announcement modal cleanly on Escape
  useEffect(() => {
    if (!showCreateAnnouncementModal) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isPublishingAnn) {
        if (onCloseCreateAnnouncementModal) {
          onCloseCreateAnnouncementModal();
        } else {
          setInternalShowAnnouncementModal(false);
        }
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [showCreateAnnouncementModal, isPublishingAnn, onCloseCreateAnnouncementModal]);

  // Filtering
  const [annSearch, setAnnSearch] = useState('');
  const [annFilterCat, setAnnFilterCat] = useState<string>('all');
  const [notifFilterCat, setNotifFilterCat] = useState<string>('all');

  const activeSectionId =
    (userRole === 'teacher' && activeSubject?.sectionId) ||
    currentUser?.sectionId ||
    undefined;

  // 1. Subscribe to announcements
  useEffect(() => {
    const unsubAnn = subscribeToCoordinationAnnouncements(
      { role: userRole, assignedClass, sectionId: activeSectionId, subjectIds },
      (list) => setAnnouncements(list)
    );
    return () => unsubAnn();
  }, [userRole, assignedClass, activeSectionId, subjectIds.join(',')]);

  // 2. Subscribe to notifications
  useEffect(() => {
    const unsubNotif = subscribeToUserNotifications(
      { uid: userUid, email: userEmail, role: userRole, assignedClass },
      (list) => setNotifications(list)
    );
    return () => unsubNotif();
  }, [userUid, userEmail, userRole, assignedClass]);

  // 3. Subscribe to Q&A questions
  useEffect(() => {
    if (userRole === 'teacher') {
      const unsubQ = subscribeToTeacherSubjectQuestions(subjectIds, (list) => {
        setQuestions(list);
      });
      return () => unsubQ();
    } else {
      const unsubQ = subscribeToStudentQuestions(userEmail || userUid, (list) => {
        setQuestions(list);
      });
      return () => unsubQ();
    }
  }, [userRole, subjectIds.join(','), userEmail, userUid]);

  // 4. Subscribe to replies when thread opened
  useEffect(() => {
    if (!activeQuestion) {
      setActiveThreadReplies([]);
      return;
    }
    const unsubReplies = subscribeToQuestionReplies(activeQuestion.id, (reps) => {
      setActiveThreadReplies(reps);
    });
    return () => unsubReplies();
  }, [activeQuestion?.id]);

  // Handlers
  const unreadNotifsCount = notifications.filter((n) => !n.read).length;
  const urgentAnnouncements = announcements.filter((a) => a.priority === 'urgent');

  const handlePostReply = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeQuestion || !replyInput.trim()) return;

    setIsSendingReply(true);
    const isTeacher = userRole === 'teacher';

    const res = await addQuestionReply({
      questionId: activeQuestion.id,
      authorUid: userUid,
      authorName: userName,
      authorRole: isTeacher ? 'teacher' : 'student',
      authorEmail: userEmail,
      messageText: replyInput.trim(),
      recipientUid: isTeacher ? activeQuestion.studentUid : undefined,
      recipientEmail: isTeacher ? activeQuestion.studentEmail : undefined,
      subjectName: activeQuestion.subjectName,
    });

    setIsSendingReply(false);
    if (res.success) {
      setReplyInput('');
    }
  };

  const handleCreateQuestionSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setAskError('');
    setAskSuccess('');

    if (!askTitle.trim() || !askText.trim()) {
      setAskError('Please provide both question title and details.');
      return;
    }

    setIsSubmittingQuestion(true);
    try {
      let attachmentUrl = '';
      let attachmentName = '';
      if (askFile) {
        attachmentName = askFile.name;
        const uploadRes = await uploadToCloudinary(askFile, 'awkum_classhub/qa_attachments');
        attachmentUrl = uploadRes.secureUrl;
      }

      const chosenSubj = assignedSubjects.find((s) => s.id === askSubjectId) || assignedSubjects[0];

      const res = await createSubjectQuestion({
        subjectId: chosenSubj?.id || 'cs_general',
        subjectName: chosenSubj?.name || 'General Course',
        subjectCode: chosenSubj?.code || 'CS',
        targetClass: assignedClass,
        studentUid: userUid,
        studentName: userName,
        studentRollNumber: student?.id || 'STU-OFFICIAL',
        studentEmail: userEmail,
        title: askTitle,
        questionText: askText,
        attachmentUrl,
        attachmentName,
        teacherEmail: chosenSubj?.teacherEmail || undefined,
      });

      setIsSubmittingQuestion(false);
      if (res.success) {
        setAskSuccess('Your question was sent to the course instructor.');
        setAskTitle('');
        setAskText('');
        setAskFile(null);
        setTimeout(() => {
          setShowAskModal(false);
          setAskSuccess('');
        }, 1200);
      } else {
        setAskError(res.error || 'Failed to submit question.');
      }
    } catch (err: any) {
      setIsSubmittingQuestion(false);
      setAskError(err?.message || 'Error uploading file or saving question.');
    }
  };

  const handleCreateAnnouncementSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setAnnError('');
    setAnnSuccess('');

    if (!annTitle.trim() || !annContent.trim()) {
      setAnnError('Please provide both title and announcement body.');
      return;
    }

    setIsPublishingAnn(true);
    try {
      const scope = userRole === 'admin' ? 'institution' : userRole === 'cr' ? 'class' : 'subject';
      const targetSubj =
        assignedSubjects.find((s) => s.id === annSubjectId) ||
        activeSubject ||
        assignedSubjects[0];
      const resolvedTargetClass =
        userRole === 'cr'
          ? assignedClass
          : userRole === 'teacher'
          ? targetSubj?.assignedClass || activeSubject?.assignedClass || assignedClass || undefined
          : undefined;

      const res = await publishCoordinationAnnouncement({
        title: annTitle,
        content: annContent,
        category: annCategory,
        priority: annPriority,
        scope,
        targetClass: resolvedTargetClass,
        classId: userRole === 'teacher' ? (targetSubj?.classId || activeSubject?.classId) : currentUser?.classId,
        className: userRole === 'teacher' ? (targetSubj?.className || activeSubject?.className) : currentUser?.className,
        sectionId: userRole === 'teacher' ? (targetSubj?.sectionId || activeSubject?.sectionId) : currentUser?.sectionId,
        sectionName: userRole === 'teacher' ? (targetSubj?.sectionName || activeSubject?.sectionName) : currentUser?.sectionName,
        subjectCode: userRole === 'teacher' ? (targetSubj?.code || activeSubject?.code) : undefined,
        assignmentId: userRole === 'teacher' ? (targetSubj?.assignmentId || activeSubject?.assignmentId || undefined) : undefined,
        targetSubjectId: userRole === 'teacher' ? (targetSubj?.id || annSubjectId) : undefined,
        targetSubjectName: userRole === 'teacher' ? (targetSubj?.name || 'Course') : undefined,
        authorUid: userUid,
        authorName: userName,
        authorRole: userRole === 'cr' ? 'cr' : userRole === 'teacher' ? 'teacher' : 'admin',
        authorEmail: userEmail,
        teacherAudienceMode: userRole === 'teacher' ? 'enrolled_students' : undefined,
      });

      setIsPublishingAnn(false);
      if (res.success) {
        setAnnSuccess(
          userRole === 'teacher'
            ? `Announcement published live to enrolled students in ${resolvedTargetClass || 'your assigned section'}.`
            : 'Announcement published live with 7-second read confirmation.'
        );
        setAnnTitle('');
        setAnnContent('');
        setAnnTeacherAudienceMode('enrolled_students');
        setActiveTab('announcements');
        setTimeout(() => {
          setAnnSuccess('');
          if (onCloseCreateAnnouncementModal) {
            onCloseCreateAnnouncementModal();
          } else {
            setInternalShowAnnouncementModal(false);
          }
        }, 700);
      } else {
        setAnnError(res.error || 'Failed to publish announcement.');
      }
    } catch (err: any) {
      setIsPublishingAnn(false);
      setAnnError(err?.message || 'Error publishing announcement.');
    }
  };

  // Filtered lists
  const filteredAnnouncements = announcements.filter((a) => {
    if (annFilterCat !== 'all' && a.category !== annFilterCat) return false;
    if (annSearch.trim()) {
      const q = annSearch.toLowerCase();
      return (
        a.title.toLowerCase().includes(q) ||
        a.content.toLowerCase().includes(q) ||
        a.authorName.toLowerCase().includes(q)
      );
    }
    return true;
  });

  const filteredNotifications = notifications.filter((n) => {
    if (notifFilterCat !== 'all' && n.category !== notifFilterCat) return false;
    return true;
  });

  return (
    <div className="space-y-4 max-w-5xl mx-auto pb-16 lg:pb-8">
      {/* 1. Header with Title & Back */}
      <div className="p-4 sm:p-5 bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl shadow-2xs space-y-3">
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            {onBack && (
              <button
                type="button"
                onClick={onBack}
                className="p-1.5 bg-[#FFFDF9] border border-[#E6D8C7] hover:border-[#493222] text-[#493222] rounded-xl transition-colors cursor-pointer"
                aria-label="Back"
              >
                <ArrowLeft className="w-4 h-4" />
              </button>
            )}
            <div>
              <span className="text-[10px] font-bold uppercase tracking-wider text-[#806A56] block">
                Communication & Coordination
              </span>
              <h2 className="text-lg sm:text-xl font-bold font-serif text-[#38271C]">
                ClassHub Coordination Hub
              </h2>
            </div>
          </div>

          <div className="flex items-center gap-2 flex-wrap justify-end">
            {userRole === 'teacher' && activeSubject ? (
              <span className="text-xs font-extrabold text-[#493222] bg-[#EFE3D3] border border-[#D8C7B4] px-3 py-1 rounded-xl">
                {activeSubject.name} · {formatTeacherClassSectionBadge(activeSubject)}
              </span>
            ) : (
              <span className="text-xs font-bold text-[#806A56] bg-[#EFE3D3] px-3 py-1 rounded-xl">
                {assignedClass} · {userRole.toUpperCase()}
              </span>
            )}

            {/* Quick action buttons based on role */}
            {userRole === 'student' && (
              <button
                type="button"
                onClick={() => setShowAskModal(true)}
                className="px-3.5 py-1.5 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] rounded-xl text-xs font-bold transition-all shadow-2xs flex items-center gap-1.5 cursor-pointer active:scale-95"
              >
                <MessageSquare className="w-3.5 h-3.5 text-amber-300" />
                <span>Ask Instructor</span>
              </button>
            )}

            {(userRole === 'cr' || userRole === 'teacher' || userRole === 'admin') && (
              <button
                type="button"
                onClick={openCreateAnnouncementModal}
                className="px-3.5 py-1.5 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] rounded-xl text-xs font-bold transition-all shadow-2xs flex items-center gap-1.5 cursor-pointer active:scale-95"
              >
                <Plus className="w-3.5 h-3.5 text-amber-300" />
                <span>Publish Notice</span>
              </button>
            )}
          </div>
        </div>

        {/* Urgent Announcement Alert Banner (if any) */}
        {urgentAnnouncements.length > 0 && (
          <div className="p-3 bg-[#FDE8E4] border border-[#F5C2B8] rounded-2xl flex items-start gap-2.5 animate-in fade-in">
            <AlertCircle className="w-4 h-4 text-[#C84B31] shrink-0 mt-0.5" />
            <div className="min-w-0 flex-1 text-xs">
              <span className="font-bold text-[#C84B31] block">
                Urgent Notice: {urgentAnnouncements[0].title}
              </span>
              <p className="text-[#C84B31]/90 text-[11px] leading-relaxed mt-0.5">
                {urgentAnnouncements[0].content}
              </p>
            </div>
          </div>
        )}

        {/* Navigation Tabs */}
        <div className="flex items-center gap-1.5 overflow-x-auto pt-2 border-t border-[#E6D8C7] pb-1">
          {[
            { id: 'overview' as const, label: 'Overview', icon: LayoutDashboard },
            { id: 'announcements' as const, label: 'Announcements', count: announcements.length, icon: Megaphone },
            { id: 'qa' as const, label: 'Course Q&A', count: questions.length, icon: MessageSquare },
            { id: 'notifications' as const, label: 'Notifications', count: unreadNotifsCount, icon: Bell },
          ].map((tab) => {
            const Icon = tab.icon;
            const active = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setActiveTab(tab.id)}
                className={`px-3.5 py-1.5 rounded-xl text-xs font-bold transition-all flex items-center gap-2 cursor-pointer shrink-0 ${
                  active
                    ? 'bg-[#493222] text-[#FFF9F1] shadow-2xs'
                    : 'bg-[#FFFDF9] border border-[#E6D8C7] text-[#806A56] hover:text-[#38271C]'
                }`}
              >
                <Icon className="w-3.5 h-3.5" />
                <span>{tab.label}</span>
                {tab.count !== undefined && tab.count > 0 && (
                  <span
                    className={`text-[10px] px-1.5 py-0.2 rounded-full font-mono ${
                      active ? 'bg-amber-400 text-[#38271C]' : 'bg-[#EFE3D3] text-[#493222]'
                    }`}
                  >
                    {tab.count}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      </div>

      {/* 2. TAB 1: OVERVIEW */}
      {activeTab === 'overview' && (
        <div className="space-y-4 animate-in fade-in">
          {/* Next Scheduled Class Card */}
          {nextClass && (
            <div className="p-4 bg-white border border-[#E6D8C7] rounded-3xl shadow-2xs flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-2xl bg-[#EAF2E9] border border-[#C5DCC3] text-[#668064] flex items-center justify-center shrink-0">
                  <Clock className="w-5 h-5" />
                </div>
                <div>
                  <span className="text-[10px] font-bold text-[#806A56] uppercase tracking-wider block">
                    Upcoming Class Session
                  </span>
                  <h3 className="font-bold text-sm text-[#38271C]">{nextClass.subjectName}</h3>
                  <div className="flex items-center gap-2 text-xs text-[#806A56] mt-0.5">
                    <span>{nextClass.time}</span>
                    <span>•</span>
                    <span>Room {nextClass.room}</span>
                    <span>•</span>
                    <span>Instructor: {nextClass.teacher}</span>
                  </div>
                </div>
              </div>

              {onNavigateToTab && (
                <button
                  type="button"
                  onClick={() => onNavigateToTab('schedule')}
                  className="px-3.5 py-1.5 bg-[#F8F0E5] hover:bg-[#EFE3D3] text-[#493222] font-bold text-xs rounded-xl transition-colors cursor-pointer self-start sm:self-auto"
                >
                  View Schedule
                </button>
              )}
            </div>
          )}

          {/* Quick Metrics Grid */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
            <div className="p-3 bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl text-center shadow-2xs">
              <span className="text-[10px] font-bold text-[#806A56] uppercase tracking-wider block">
                Class Notices
              </span>
              <span className="text-base font-bold text-[#38271C] font-mono">
                {announcements.length}
              </span>
            </div>

            <div className="p-3 bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl text-center shadow-2xs">
              <span className="text-[10px] font-bold text-[#806A56] uppercase tracking-wider block">
                Active Q&A
              </span>
              <span className="text-base font-bold text-[#493222] font-mono">
                {questions.filter((q) => q.status === 'open').length}
              </span>
            </div>

            <div className="p-3 bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl text-center shadow-2xs">
              <span className="text-[10px] font-bold text-[#806A56] uppercase tracking-wider block">
                Unread Alerts
              </span>
              <span className="text-base font-bold text-[#C84B31] font-mono">
                {unreadNotifsCount}
              </span>
            </div>

            <div className="p-3 bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl text-center shadow-2xs">
              <span className="text-[10px] font-bold text-[#806A56] uppercase tracking-wider block">
                Enrolled Class
              </span>
              <span className="text-xs font-bold text-[#668064] block truncate mt-1">
                {assignedClass}
              </span>
            </div>
          </div>

          {/* Recent Announcements Feed Preview */}
          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <h3 className="font-bold text-sm text-[#38271C] flex items-center gap-1.5">
                <Megaphone className="w-4 h-4 text-[#493222]" />
                <span>Recent Coordination Announcements</span>
              </h3>
              <button
                type="button"
                onClick={() => setActiveTab('announcements')}
                className="text-xs font-bold text-[#806A56] hover:text-[#493222] flex items-center gap-0.5 cursor-pointer"
              >
                <span>View All</span>
                <ChevronRight className="w-3.5 h-3.5" />
              </button>
            </div>

            {announcements.slice(0, 3).map((item) => (
              <div
                key={item.id}
                className="p-4 bg-white border border-[#E6D8C7] rounded-2xl space-y-2 shadow-2xs"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span
                      className={`text-[10px] font-bold px-2 py-0.5 rounded-md ${
                        item.priority === 'urgent'
                          ? 'bg-[#FDE8E4] text-[#C84B31]'
                          : 'bg-[#F8F0E5] text-[#806A56]'
                      }`}
                    >
                      {item.category}
                    </span>
                    {item.targetClass && (
                      <span className="text-[10px] font-mono font-bold text-[#493222] bg-[#EFE3D3] px-2 py-0.5 rounded-md">
                        {item.targetClass}
                      </span>
                    )}
                  </div>
                  <span className="text-[11px] text-[#806A56]">{item.createdAt}</span>
                </div>

                <h4 className="font-bold text-sm text-[#38271C]">{item.title}</h4>
                <p className="text-xs text-[#806A56] leading-relaxed whitespace-pre-line">
                  {item.content}
                </p>

                <div className="pt-2 border-t border-[#E6D8C7] flex items-center justify-between text-[11px] text-[#806A56]">
                  <span>
                    Posted by <strong>{item.authorName}</strong> ({item.authorRole.toUpperCase()})
                  </span>
                  {item.isEdited && <span className="italic text-[10px]">Edited</span>}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* 3. TAB 2: ANNOUNCEMENTS */}
      {activeTab === 'announcements' && (
        <div className="space-y-4 animate-in fade-in">
          {/* Search and Category Filters */}
          <div className="p-3 bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl flex flex-col sm:flex-row items-center justify-between gap-3">
            <div className="relative w-full sm:w-72">
              <Search className="w-3.5 h-3.5 text-[#806A56] absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={annSearch}
                onChange={(e) => setAnnSearch(e.target.value)}
                placeholder="Search announcements..."
                className="w-full pl-8 pr-3 py-1.5 bg-white border border-[#D8C7B4] rounded-xl text-xs text-[#38271C] placeholder-[#806A56]/60 focus:outline-none focus:ring-2 focus:ring-[#493222]"
              />
            </div>

            <div className="flex items-center gap-1.5 overflow-x-auto w-full sm:w-auto">
              {['all', 'General', 'Schedule', 'Urgent', 'Academic', 'Attendance'].map((cat) => (
                <button
                  key={cat}
                  type="button"
                  onClick={() => setAnnFilterCat(cat)}
                  className={`px-3 py-1 rounded-xl text-[11px] font-bold transition-all cursor-pointer ${
                    annFilterCat === cat
                      ? 'bg-[#493222] text-[#FFF9F1]'
                      : 'bg-[#FFFDF9] border border-[#E6D8C7] text-[#806A56] hover:text-[#38271C]'
                  }`}
                >
                  {cat === 'all' ? 'All Notices' : cat}
                </button>
              ))}
            </div>
          </div>

          {filteredAnnouncements.length === 0 ? (
            <div className="p-10 bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl text-center space-y-2">
              <Megaphone className="w-8 h-8 text-[#806A56] mx-auto opacity-50" />
              <h4 className="text-sm font-bold text-[#38271C]">No Announcements Found</h4>
              <p className="text-xs text-[#806A56]">
                {annSearch ? 'No notices matching your search criteria.' : 'No announcements posted yet for your class.'}
              </p>
            </div>
          ) : (
            <div className="space-y-3">
              {filteredAnnouncements.map((item) => (
                <div
                  key={item.id}
                  className="p-4.5 bg-white border border-[#E6D8C7] rounded-3xl space-y-3 shadow-2xs transition-colors hover:border-[#D8C7B4]"
                >
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <div className="flex items-center gap-2">
                      <span
                        className={`text-[10px] font-bold px-2.5 py-0.5 rounded-full ${
                          item.priority === 'urgent'
                            ? 'bg-[#FDE8E4] text-[#C84B31]'
                            : item.category === 'Schedule'
                            ? 'bg-[#EAF2E9] text-[#668064]'
                            : 'bg-[#F8F0E5] text-[#806A56]'
                        }`}
                      >
                        {item.category}
                      </span>
                      {item.targetClass && (
                        <span className="text-[10px] font-mono font-bold text-[#493222] bg-[#EFE3D3] px-2 py-0.5 rounded-md">
                          Class: {item.targetClass}
                        </span>
                      )}
                      {item.targetSubjectName && (
                        <span className="text-[10px] font-bold text-[#806A56] bg-[#F8F0E5] px-2 py-0.5 rounded-md">
                          {item.targetSubjectName}
                        </span>
                      )}
                    </div>
                    <span className="text-[11px] text-[#806A56]">{item.createdAt}</span>
                  </div>

                  <h3 className="font-bold text-sm sm:text-base text-[#38271C]">{item.title}</h3>
                  <p className="text-xs text-[#38271C] leading-relaxed whitespace-pre-line">
                    {item.content}
                  </p>

                  <div className="pt-2 border-t border-[#E6D8C7] flex items-center justify-between text-[11px] text-[#806A56]">
                    <div className="flex items-center gap-1.5">
                      <div className="w-5 h-5 rounded-full bg-[#493222] text-[#FFF9F1] text-[10px] font-bold flex items-center justify-center">
                        {item.authorName.charAt(0)}
                      </div>
                      <span>
                        Posted by <strong>{item.authorName}</strong> ({item.authorRole.toUpperCase()})
                      </span>
                    </div>
                    {item.isEdited && <span className="italic text-[10px]">Edited</span>}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* 4. TAB 3: COURSE Q&A THREADS */}
      {activeTab === 'qa' && (
        <div className="space-y-4 animate-in fade-in">
          <div className="flex items-center justify-between">
            <div>
              <h3 className="font-bold text-sm text-[#38271C]">
                {userRole === 'teacher' ? 'Student Inquiries for Your Subjects' : 'Your Academic Question Threads'}
              </h3>
              <p className="text-xs text-[#806A56]">
                {userRole === 'teacher'
                  ? 'Private, secure question threads between you and enrolled students'
                  : 'Ask course-specific questions directly to the assigned faculty member'}
              </p>
            </div>

            {userRole === 'student' && (
              <button
                type="button"
                onClick={() => setShowAskModal(true)}
                className="px-3.5 py-1.5 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] rounded-xl text-xs font-bold transition-all shadow-2xs flex items-center gap-1.5 cursor-pointer active:scale-95"
              >
                <Plus className="w-3.5 h-3.5 text-amber-300" />
                <span>Ask New Question</span>
              </button>
            )}
          </div>

          {questions.length === 0 ? (
            <div className="p-10 bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl text-center space-y-2">
              <MessageSquare className="w-8 h-8 text-[#806A56] mx-auto opacity-50" />
              <h4 className="text-sm font-bold text-[#38271C]">No Question Threads Yet</h4>
              <p className="text-xs text-[#806A56] max-w-sm mx-auto">
                {userRole === 'teacher'
                  ? 'No students have posted inquiries for your assigned subjects yet.'
                  : 'Have a question about a lecture or assignment? Click "Ask New Question" to contact your teacher.'}
              </p>
            </div>
          ) : (
            <div className="space-y-3">
              {questions.map((q) => (
                <div
                  key={q.id}
                  onClick={() => setActiveQuestion(q)}
                  className="p-4 bg-white border border-[#E6D8C7] hover:border-[#D8C7B4] rounded-3xl space-y-2.5 shadow-2xs cursor-pointer transition-all active:scale-[0.99]"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[10px] font-bold px-2.5 py-0.5 rounded-full bg-[#EFE3D3] text-[#493222]">
                      {q.subjectName}
                    </span>
                    <span
                      className={`text-[10px] font-bold px-2 py-0.5 rounded-full ${
                        q.status === 'answered'
                          ? 'bg-[#EAF2E9] text-[#668064]'
                          : q.status === 'closed'
                          ? 'bg-gray-100 text-gray-600'
                          : 'bg-amber-100 text-amber-800'
                      }`}
                    >
                      {q.status === 'answered' ? 'Answered by Faculty' : q.status === 'closed' ? 'Closed' : 'Awaiting Faculty Reply'}
                    </span>
                  </div>

                  <h4 className="font-bold text-sm text-[#38271C]">{q.title}</h4>
                  <p className="text-xs text-[#806A56] line-clamp-2 leading-relaxed">
                    {q.questionText}
                  </p>

                  <div className="pt-2 border-t border-[#E6D8C7] flex items-center justify-between text-[11px] text-[#806A56]">
                    <span>
                      Asked by <strong>{q.studentName}</strong> ({q.studentRollNumber})
                    </span>
                    <span className="flex items-center gap-1 font-bold text-[#493222]">
                      <span>Open Thread</span>
                      <ChevronRight className="w-3.5 h-3.5" />
                    </span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* 5. TAB 4: NOTIFICATIONS INBOX */}
      {activeTab === 'notifications' && (
        <div className="space-y-4 animate-in fade-in">
          <div className="flex items-center justify-between">
            <div>
              <h3 className="font-bold text-sm text-[#38271C]">Notifications & Alerts</h3>
              <p className="text-xs text-[#806A56]">
                {unreadNotifsCount > 0 ? `${unreadNotifsCount} unread alert(s)` : 'All alerts caught up'}
              </p>
            </div>

            {unreadNotifsCount > 0 && (
              <button
                type="button"
                onClick={() => markAllNotificationsAsRead(notifications)}
                className="px-3 py-1 bg-[#F8F0E5] hover:bg-[#EFE3D3] text-[#493222] font-bold text-xs rounded-xl flex items-center gap-1 transition-colors cursor-pointer"
              >
                <CheckCheck className="w-3.5 h-3.5" />
                <span>Mark All Read</span>
              </button>
            )}
          </div>

          {filteredNotifications.length === 0 ? (
            <div className="p-10 bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl text-center space-y-2">
              <Bell className="w-8 h-8 text-[#806A56] mx-auto opacity-50" />
              <h4 className="text-sm font-bold text-[#38271C]">No Notifications</h4>
              <p className="text-xs text-[#806A56]">You are all caught up with your classes and tasks.</p>
            </div>
          ) : (
            <div className="space-y-2">
              {filteredNotifications.map((notif) => (
                <div
                  key={notif.id}
                  onClick={() => {
                    markNotificationAsRead(notif.id);
                    if (notif.actionTarget?.tab && onNavigateToTab) {
                      onNavigateToTab(notif.actionTarget.tab, notif.actionTarget.itemId);
                    }
                  }}
                  className={`p-3.5 rounded-2xl border transition-all cursor-pointer flex items-start justify-between gap-3 shadow-2xs ${
                    notif.read ? 'bg-[#FFF9F1] border-[#E6D8C7]' : 'bg-white border-[#493222]/40 ring-1 ring-[#493222]/15'
                  }`}
                >
                  <div className="flex items-start gap-3">
                    <div className="w-8 h-8 rounded-xl bg-[#F8F0E5] text-[#493222] flex items-center justify-center shrink-0 mt-0.5">
                      <Bell className="w-4 h-4" />
                    </div>
                    <div>
                      <div className="flex items-center gap-2">
                        <span className="font-bold text-xs text-[#38271C]">{notif.title}</span>
                        {!notif.read && (
                          <span className="w-2 h-2 rounded-full bg-[#C84B31]" />
                        )}
                      </div>
                      <p className="text-xs text-[#806A56] mt-0.5 leading-relaxed">{notif.message}</p>
                      <span className="text-[10px] text-[#806A56]/80 block mt-1">{notif.createdAt}</span>
                    </div>
                  </div>

                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      deleteNotificationRecord(notif.id);
                    }}
                    className="p-1 text-[#806A56] hover:text-[#C84B31] rounded-lg transition-colors cursor-pointer shrink-0"
                    title="Dismiss alert"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* 6. MODAL: ASK A QUESTION (STUDENT) */}
      {showAskModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-xs animate-in fade-in">
          <div className="bg-[#FFFDF9] border border-[#E6D8C7] rounded-3xl max-w-lg w-full p-6 shadow-xl space-y-4">
            <div className="flex items-center justify-between">
              <div>
                <h3 className="text-base font-bold text-[#38271C]">Ask Faculty Instructor</h3>
                <p className="text-xs text-[#806A56]">
                  Your question is private between you and the course instructor
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowAskModal(false)}
                className="p-1.5 text-[#806A56] hover:text-[#38271C] rounded-xl hover:bg-[#EFE3D3] transition-colors cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {askError && (
              <div className="p-3 bg-[#FDE8E4] border border-[#F5C2B8] text-[#C84B31] text-xs rounded-xl flex items-center gap-2">
                <AlertCircle className="w-4 h-4 shrink-0" />
                <span>{askError}</span>
              </div>
            )}

            {askSuccess && (
              <div className="p-3 bg-[#EAF2E9] border border-[#C5DCC3] text-[#668064] text-xs rounded-xl flex items-center gap-2">
                <CheckCircle2 className="w-4 h-4 shrink-0" />
                <span>{askSuccess}</span>
              </div>
            )}

            <form onSubmit={handleCreateQuestionSubmit} className="space-y-3.5">
              <div>
                <label className="block text-xs font-bold text-[#38271C] mb-1">Select Course / Subject *</label>
                <select
                  value={askSubjectId}
                  onChange={(e) => setAskSubjectId(e.target.value)}
                  className="w-full px-3 py-2 bg-white border border-[#D8C7B4] rounded-xl text-xs font-semibold text-[#38271C]"
                >
                  {assignedSubjects.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name} ({s.code}) {s.assignedTeacher ? `· ${s.assignedTeacher}` : ''}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block text-xs font-bold text-[#38271C] mb-1">Question Topic / Subject *</label>
                <input
                  type="text"
                  required
                  value={askTitle}
                  onChange={(e) => setAskTitle(e.target.value)}
                  placeholder="e.g. Clarification regarding Question 3 on Binary Search Trees"
                  className="w-full px-3.5 py-2 bg-white border border-[#D8C7B4] rounded-xl text-xs text-[#38271C] focus:outline-none focus:ring-2 focus:ring-[#493222]"
                />
              </div>

              <div>
                <label className="block text-xs font-bold text-[#38271C] mb-1">Question Details *</label>
                <textarea
                  rows={4}
                  required
                  value={askText}
                  onChange={(e) => setAskText(e.target.value)}
                  placeholder="Explain what concept, exercise, or schedule detail you need help with..."
                  className="w-full px-3.5 py-2.5 bg-white border border-[#D8C7B4] rounded-xl text-xs text-[#38271C] leading-relaxed focus:outline-none focus:ring-2 focus:ring-[#493222]"
                />
              </div>

              <div>
                <label className="block text-xs font-bold text-[#38271C] mb-1">Attach File or Image (Optional)</label>
                <input
                  type="file"
                  onChange={(e) => setAskFile(e.target.files ? e.target.files[0] : null)}
                  className="text-xs text-[#806A56] file:mr-2 file:py-1.5 file:px-3 file:rounded-xl file:border-0 file:text-xs file:font-bold file:bg-[#F8F0E5] file:text-[#493222] cursor-pointer"
                />
              </div>

              <div className="flex items-center justify-end gap-2 pt-2 border-t border-[#E6D8C7]">
                <button
                  type="button"
                  onClick={() => setShowAskModal(false)}
                  className="px-4 py-2 text-xs font-bold text-[#806A56] hover:text-[#38271C] cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isSubmittingQuestion}
                  className="px-4 py-2 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] rounded-xl text-xs font-bold transition-all shadow-xs flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                >
                  <Send className="w-3.5 h-3.5 text-amber-300" />
                  <span>{isSubmittingQuestion ? 'Submitting...' : 'Send to Teacher'}</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* 7. MODAL: PUBLISH ANNOUNCEMENT (CR / TEACHER / ADMIN) */}
      {showCreateAnnouncementModal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-xs"
          role="dialog"
          aria-modal="true"
          aria-label="Publish Class Coordination Notice"
          onClick={(e) => {
            if (e.target === e.currentTarget) closeCreateAnnouncementModal();
          }}
        >
          <div className="bg-[#FFFDF9] border border-[#E6D8C7] rounded-3xl max-w-lg w-full p-6 shadow-xl space-y-4 max-h-[92vh] overflow-y-auto">
            <div className="flex items-center justify-between">
              <div>
                <h3 className="text-base font-bold text-[#38271C]">Publish Class Coordination Notice</h3>
                <p className="text-xs text-[#806A56]">
                  {userRole === 'cr'
                    ? `Scoped to your assigned class (${assignedClass})`
                    : userRole === 'teacher'
                    ? activeSubject
                      ? `Scoped to ${activeSubject.name} · ${formatTeacherClassSectionBadge(activeSubject)}`
                      : 'Scoped to your course students'
                    : 'Institution-wide announcement'}
                </p>
              </div>
              <button
                type="button"
                onClick={closeCreateAnnouncementModal}
                aria-label="Close notice dialog"
                className="p-1.5 text-[#806A56] hover:text-[#38271C] rounded-xl hover:bg-[#EFE3D3] transition-colors cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {annError && (
              <div className="p-3 bg-[#FDE8E4] border border-[#F5C2B8] text-[#C84B31] text-xs rounded-xl flex items-center gap-2">
                <AlertCircle className="w-4 h-4 shrink-0" />
                <span>{annError}</span>
              </div>
            )}

            {annSuccess && (
              <div className="p-3 bg-[#EAF2E9] border border-[#C5DCC3] text-[#668064] text-xs rounded-xl flex items-center gap-2">
                <CheckCircle2 className="w-4 h-4 shrink-0" />
                <span>{annSuccess}</span>
              </div>
            )}

            <form onSubmit={handleCreateAnnouncementSubmit} className="space-y-3.5">
              <div>
                <label className="block text-xs font-bold text-[#38271C] mb-1">Title *</label>
                <input
                  type="text"
                  required
                  value={annTitle}
                  onChange={(e) => setAnnTitle(e.target.value)}
                  placeholder="e.g. Schedule Update for Tomorrow or Lab Room Relocation"
                  className="w-full px-3.5 py-2 bg-white border border-[#D8C7B4] rounded-xl text-xs text-[#38271C] focus:outline-none focus:ring-2 focus:ring-[#493222]"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-bold text-[#38271C] mb-1">Category</label>
                  <select
                    value={annCategory}
                    onChange={(e) => setAnnCategory(e.target.value as any)}
                    className="w-full px-3 py-2 bg-white border border-[#D8C7B4] rounded-xl text-xs font-semibold text-[#38271C]"
                  >
                    <option value="General">General Notice</option>
                    <option value="Schedule">Schedule Change</option>
                    <option value="Urgent">Urgent Alert</option>
                    <option value="Attendance">Attendance Reminder</option>
                    <option value="Academic">Academic Task</option>
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-bold text-[#38271C] mb-1">Priority</label>
                  <select
                    value={annPriority}
                    onChange={(e) => setAnnPriority(e.target.value as any)}
                    className="w-full px-3 py-2 bg-white border border-[#D8C7B4] rounded-xl text-xs font-semibold text-[#38271C]"
                  >
                    <option value="normal">Normal</option>
                    <option value="important">Important</option>
                    <option value="urgent">Urgent</option>
                  </select>
                </div>
              </div>

              {userRole === 'teacher' && (() => {
                const chosenTarget =
                  assignedSubjects.find((s) => s.id === annSubjectId) ||
                  activeSubject ||
                  assignedSubjects[0];
                return (
                  <div className="space-y-2.5">
                    {chosenTarget && (
                      <div className="p-3 bg-[#EAF2E9] border border-[#C5DEC3] rounded-2xl flex items-start justify-between gap-2.5">
                        <div className="flex items-start gap-2 min-w-0">
                          <Lock className="w-3.5 h-3.5 text-[#2F4F2E] shrink-0 mt-0.5" />
                          <div className="min-w-0">
                            <span className="text-[10px] font-bold uppercase tracking-wider text-[#2F4F2E] block">
                              Publishing Exclusively To
                            </span>
                            <span className="text-xs font-extrabold text-[#38271C] block truncate">
                              {chosenTarget.name} ({chosenTarget.code})
                            </span>
                          </div>
                        </div>
                        <span className="px-2.5 py-1 bg-white border border-[#C5DEC3] rounded-lg font-extrabold text-[#2F4F2E] text-[11px] whitespace-nowrap shrink-0">
                          {formatTeacherClassSectionBadge(chosenTarget)}
                        </span>
                      </div>
                    )}
                    <div>
                      <label className="block text-xs font-bold text-[#38271C] mb-1">Course &amp; Section Scope</label>
                      <select
                        value={annSubjectId}
                        onChange={(e) => setAnnSubjectId(e.target.value)}
                        className="w-full px-3 py-2 bg-white border border-[#D8C7B4] rounded-xl text-xs font-semibold text-[#38271C]"
                      >
                        {assignedSubjects.map((s) => (
                          <option key={s.id} value={s.id}>
                            {s.name} ({s.code}) · {formatTeacherClassSectionBadge(s)}
                          </option>
                        ))}
                      </select>
                    </div>

                    {chosenTarget?.sectionId ? (
                      <div>
                        <label className="block text-xs font-bold text-[#38271C] mb-1">
                          Target Audience *
                        </label>
                        <button
                          type="button"
                          onClick={() => setAnnTeacherAudienceMode('enrolled_students')}
                          aria-pressed={annTeacherAudienceMode === 'enrolled_students'}
                          className="w-full min-h-[44px] px-3.5 py-2.5 rounded-xl border bg-[#493222] border-[#493222] text-[#FFF9F1] text-left transition-all cursor-pointer"
                        >
                          <span className="block text-xs font-bold">
                            Enrolled Students ({formatTeacherClassSectionBadge(chosenTarget)})
                          </span>
                          <span className="block text-[10px] mt-0.5 text-[#E6D5C3]">
                            Sent only to active students enrolled in this authorized class &amp; section
                          </span>
                        </button>
                      </div>
                    ) : (
                      <div className="p-3 bg-[#FDE8E4] border border-[#F5C2B8] text-[#C84B31] text-xs rounded-xl">
                        Select an authorized course and section assignment before publishing.
                      </div>
                    )}
                  </div>
                );
              })()}

              <div>
                <label className="block text-xs font-bold text-[#38271C] mb-1">Announcement Body *</label>
                <textarea
                  rows={4}
                  required
                  value={annContent}
                  onChange={(e) => setAnnContent(e.target.value)}
                  placeholder="Type the full message details..."
                  className="w-full px-3.5 py-2.5 bg-white border border-[#D8C7B4] rounded-xl text-xs text-[#38271C] leading-relaxed focus:outline-none focus:ring-2 focus:ring-[#493222]"
                />
              </div>

              <div className="flex items-center justify-end gap-2 pt-2 border-t border-[#E6D8C7]">
                <button
                  type="button"
                  onClick={closeCreateAnnouncementModal}
                  className="px-4 py-2 text-xs font-bold text-[#806A56] hover:text-[#38271C] cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isPublishingAnn}
                  className="px-4 py-2 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] rounded-xl text-xs font-bold transition-all shadow-xs flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                >
                  <Megaphone className="w-3.5 h-3.5 text-amber-300" />
                  <span>{isPublishingAnn ? 'Publishing...' : 'Publish Announcement'}</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* 8. MODAL: QUESTION THREAD & REPLIES */}
      {activeQuestion && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-5 bg-black/60 backdrop-blur-xs animate-in fade-in">
          <div className="bg-[#FFFDF9] border border-[#E6D8C7] rounded-3xl max-w-xl w-full max-h-[90vh] flex flex-col shadow-2xl overflow-hidden">
            <div className="flex items-center justify-between p-4 border-b border-[#E6D8C7] bg-[#F8F0E5]">
              <div>
                <span className="text-[10px] font-bold text-[#806A56] uppercase tracking-wider block">
                  {activeQuestion.subjectName} · Private Thread
                </span>
                <h3 className="font-bold text-sm sm:text-base text-[#38271C] truncate">
                  {activeQuestion.title}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setActiveQuestion(null)}
                className="p-1.5 text-[#806A56] hover:text-[#38271C] rounded-xl hover:bg-[#EFE3D3] transition-colors cursor-pointer shrink-0"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-4 space-y-3.5">
              {/* Original Question Card */}
              <div className="p-4 bg-white border border-[#E6D8C7] rounded-2xl space-y-2 shadow-2xs">
                <div className="flex items-center justify-between text-xs text-[#806A56]">
                  <span className="font-bold text-[#38271C]">{activeQuestion.studentName} ({activeQuestion.studentRollNumber})</span>
                  <span>{activeQuestion.createdAt}</span>
                </div>
                <p className="text-xs text-[#38271C] leading-relaxed whitespace-pre-line">
                  {activeQuestion.questionText}
                </p>
                {activeQuestion.attachmentUrl && (
                  <div className="pt-2 border-t border-[#E6D8C7] flex items-center gap-2 text-xs">
                    <Paperclip className="w-3.5 h-3.5 text-[#493222]" />
                    <a
                      href={activeQuestion.attachmentUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="font-bold text-[#493222] hover:underline"
                    >
                      {activeQuestion.attachmentName || 'View Attachment'}
                    </a>
                  </div>
                )}
              </div>

              {/* Thread Replies */}
              <div className="space-y-2.5">
                {activeThreadReplies.map((rep) => {
                  const isTeacher = rep.authorRole === 'teacher';
                  return (
                    <div
                      key={rep.id}
                      className={`p-3.5 rounded-2xl border text-xs space-y-1 shadow-2xs ${
                        isTeacher
                          ? 'bg-[#EAF2E9] border-[#C5DCC3] ml-4'
                          : 'bg-[#FFF9F1] border-[#E6D8C7] mr-4'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-bold text-[#38271C]">
                          {rep.authorName} ({rep.authorRole.toUpperCase()})
                        </span>
                        <span className="text-[10px] text-[#806A56]">{rep.createdAt}</span>
                      </div>
                      <p className="text-[#38271C] leading-relaxed whitespace-pre-line">
                        {rep.messageText}
                      </p>
                    </div>
                  );
                })}
              </div>
            </div>

            {/* Reply Input Bar */}
            <form onSubmit={handlePostReply} className="p-3 bg-[#FFFDF9] border-t border-[#E6D8C7] flex items-center gap-2">
              <input
                type="text"
                required
                value={replyInput}
                onChange={(e) => setReplyInput(e.target.value)}
                placeholder="Type your response..."
                className="flex-1 px-3.5 py-2 bg-white border border-[#D8C7B4] rounded-xl text-xs text-[#38271C] placeholder-[#806A56]/60 focus:outline-none focus:ring-2 focus:ring-[#493222]"
              />
              <button
                type="submit"
                disabled={isSendingReply || !replyInput.trim()}
                className="px-4 py-2 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] text-xs font-bold rounded-xl transition-all shadow-xs flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
              >
                <Send className="w-3.5 h-3.5 text-amber-300" />
                <span>Send</span>
              </button>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
