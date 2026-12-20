import React, { useState, useEffect, useMemo } from 'react';
import {
  ArrowLeft,
  Search,
  Download,
  CheckCircle2,
  X,
  FileText,
  AlertCircle,
  Save,
  Clock,
  Award,
  ExternalLink,
  MessageSquare,
  FileCheck,
  Calendar,
  Eye,
  UserX,
  Users,
  ShieldCheck,
  Timer,
  Image as ImageIcon,
  Lock,
  ArrowLeftRight,
} from 'lucide-react';
import { AssignmentItem } from '../../data/portalData';
import { SubjectConfig, AdminUser, StudentGender, normalizeStudentGender } from '../../data/adminData';
import {
  TeacherSubmissionItem,
  subscribeToAssignmentSubmissions,
  saveStudentGrade,
  updateAssignmentSubmissionMode,
} from '../../lib/teacherService';
import { ClassStudentItem } from '../../data/classRosterData';
import {
  generateAssignmentReportPDF,
  downloadAssignmentReportPDF,
} from '../../lib/pdfReportService';
import {
  generateAssignmentReportPNG,
  downloadAssignmentReportPNG,
} from '../../lib/assignmentPngExportService';
import {
  canSwitchAssignmentSubmissionMode,
  isPhysicalAssignment,
  resolveAssignmentDeadlineEpoch,
} from '../../lib/assignmentSubmissionPolicy';
import { PhysicalAssignmentGradingView } from './PhysicalAssignmentGradingView';
import { UserAvatar } from '../common/UserAvatar';
import { StudentGenderIcon, partitionRecordsByGender } from '../common/StudentGenderIcon';
import { subscribeToRealClassStudents } from '../../lib/attendanceService';
import { formatTeacherClassSectionBadge } from '../../lib/multiSubjectTeachingPolicy';

interface TeacherSubmissionsViewProps {
  selectedSubject: SubjectConfig;
  assignment: AssignmentItem;
  teacher: AdminUser;
  assignedSubjectsList?: SubjectConfig[];
  roster?: ClassStudentItem[];
  onBackToAssignments: () => void;
}

export const TeacherSubmissionsView: React.FC<TeacherSubmissionsViewProps> = ({
  selectedSubject,
  assignment,
  teacher,
  assignedSubjectsList,
  roster: initialRoster,
  onBackToAssignments,
}) => {
  type FilterTab = 'All' | 'Submitted' | 'Ungraded' | 'Graded' | 'NotSubmitted';

  const [activeGenderTab, setActiveGenderTab] = useState<StudentGender>('male');
  const [hasUserPickedGenderTab, setHasUserPickedGenderTab] = useState(false);
  const [activeTab, setActiveTab] = useState<FilterTab>('All');
  const [searchQuery, setSearchQuery] = useState('');
  const [submissions, setSubmissions] = useState<TeacherSubmissionItem[]>([]);
  const [eligibleStudents, setEligibleStudents] = useState<ClassStudentItem[]>(
    initialRoster && initialRoster.length > 0 ? initialRoster : []
  );
  const [isLoading, setIsLoading] = useState(true);

  // Selected Submission Modal state for Review & Grading
  const [gradingSubmission, setGradingSubmission] = useState<TeacherSubmissionItem | null>(null);
  const [inputGrade, setInputGrade] = useState<string>('');
  const [inputFeedback, setInputFeedback] = useState<string>('');
  const [isSavingGrade, setIsSavingGrade] = useState(false);
  const [gradeSuccess, setGradeSuccess] = useState('');
  const [gradeError, setGradeError] = useState('');

  // PDF & PNG Preview Modal state
  const [showPdfPreview, setShowPdfPreview] = useState(false);
  const [pdfDataUri, setPdfDataUri] = useState<string | null>(null);
  const [isGeneratingPdf, setIsGeneratingPdf] = useState(false);
  const [showPngPreview, setShowPngPreview] = useState(false);
  const [pngDataUrl, setPngDataUrl] = useState<string | null>(null);
  const [pngFilename, setPngFilename] = useState<string>('AWKUM_Assignment_Results.png');
  const [isGeneratingPng, setIsGeneratingPng] = useState(false);

  // Mode switching & export feedback state
  const [isSwitchingMode, setIsSwitchingMode] = useState(false);
  const [modeSwitchError, setModeSwitchError] = useState('');
  const [modeSwitchSuccess, setModeSwitchSuccess] = useState('');
  const [exportError, setExportError] = useState('');

  const physicalMode = isPhysicalAssignment(assignment);
  const modeSwitchGuard = useMemo(
    () => canSwitchAssignmentSubmissionMode(assignment, submissions),
    [assignment, submissions]
  );

  // 1. Subscribe strictly to real submissions for this specific assignment
  useEffect(() => {
    setIsLoading(true);
    const subjectScopeId = selectedSubject.id || assignment.subjectId || '';
    const unsubscribe = subscribeToAssignmentSubmissions(
      assignment.id,
      (subs) => {
        // Sort newest submission first
        const sorted = [...subs].sort((a, b) => {
          const timeA = new Date(a.submittedAt || a.timestamp || 0).getTime();
          const timeB = new Date(b.submittedAt || b.timestamp || 0).getTime();
          return timeB - timeA;
        });
        setSubmissions(sorted);
        setIsLoading(false);
      },
      subjectScopeId
    );
    return () => unsubscribe();
  }, [assignment.id, assignment.subjectId, selectedSubject.id]);

  // 2. Fetch authoritative eligible roster strictly scoped to this offering's section
  useEffect(() => {
    const targetClass = assignment.targetClass || selectedSubject.assignedClass || '';
    const targetSectionId = selectedSubject.sectionId || '';

    if (
      !targetSectionId &&
      (!targetClass || targetClass.trim().toLowerCase() === 'all') &&
      !(selectedSubject.className && selectedSubject.sectionName)
    ) {
      setEligibleStudents(initialRoster && initialRoster.length > 0 ? initialRoster : []);
      return;
    }

    const unsub = subscribeToRealClassStudents(
      targetClass,
      undefined,
      (students) => {
        if (students.length === 0 && initialRoster && initialRoster.length > 0) {
          setEligibleStudents(initialRoster);
        } else {
          setEligibleStudents(students);
        }
      },
      {
        sectionId: targetSectionId || undefined,
        classId: selectedSubject.classId || undefined,
        className: selectedSubject.className || undefined,
        sectionName: selectedSubject.sectionName || undefined,
        mode: 'cached_ttl',
        ttlMs: 12 * 60 * 1000,
        gracePeriodMs: 90_000,
        teacherScoped: true,
      }
    );

    return () => unsub();
  }, [
    assignment.targetClass,
    selectedSubject.assignedClass,
    selectedSubject.sectionId,
    selectedSubject.classId,
    selectedSubject.className,
    selectedSubject.sectionName,
    initialRoster,
  ]);

  // 3. Set of student roll numbers/emails/UIDs that have submitted
  const submittedKeys = useMemo(() => {
    const set = new Set<string>();
    submissions.forEach((s) => {
      if (s.studentId) set.add(s.studentId.trim().toLowerCase());
      if (s.studentEmail) set.add(s.studentEmail.trim().toLowerCase());
      if (s.studentUid) set.add(s.studentUid.trim().toLowerCase());
    });
    return set;
  }, [submissions]);

  // 3.5 Student profile lookup map (strictly keyed by UID, rollNumber, or verified email)
  const studentLookup = useMemo(() => {
    const map = new Map<string, ClassStudentItem>();
    eligibleStudents.forEach((st) => {
      if (st.uid) map.set(`uid:${st.uid.trim()}`, st);
      if (st.id) map.set(`id:${st.id.trim()}`, st);
      if (st.rollNumber) map.set(`roll:${st.rollNumber.trim().toLowerCase()}`, st);
      if (st.email) map.set(`email:${st.email.trim().toLowerCase()}`, st);
    });
    return map;
  }, [eligibleStudents]);

  const resolveSubmissionStudent = (sub: TeacherSubmissionItem): ClassStudentItem | undefined => {
    if (sub.studentUid) {
      const byUid = studentLookup.get(`uid:${sub.studentUid.trim()}`) || studentLookup.get(`id:${sub.studentUid.trim()}`);
      if (byUid) return byUid;
    }
    if (sub.studentEmail) {
      const byEmail = studentLookup.get(`email:${sub.studentEmail.trim().toLowerCase()}`);
      if (byEmail) return byEmail;
    }
    if (sub.studentId) {
      const byRoll = studentLookup.get(`roll:${sub.studentId.trim().toLowerCase()}`);
      if (byRoll) return byRoll;
    }
    return undefined;
  };

  const resolveSubmissionGender = (sub: TeacherSubmissionItem): StudentGender => {
    const matched = resolveSubmissionStudent(sub);
    return normalizeStudentGender(matched?.gender ?? (sub as any).studentGender);
  };

  // Partition eligible students & submissions into strictly non-mixed Boys / Girls groups
  const { male: maleEligibleStudents, female: femaleEligibleStudents } = useMemo(
    () => partitionRecordsByGender(eligibleStudents, (st) => st.gender),
    [eligibleStudents]
  );

  const { male: maleSubmissions, female: femaleSubmissions } = useMemo(
    () =>
      partitionRecordsByGender(submissions, (sub) => {
        const matched = resolveSubmissionStudent(sub);
        return matched?.gender ?? (sub as any).studentGender;
      }),
    [submissions, studentLookup]
  );

  // Auto-select Girls tab if section currently has 0 Boys and >0 Girls (until user switches manually)
  useEffect(() => {
    if (hasUserPickedGenderTab) return;
    if (
      maleEligibleStudents.length === 0 &&
      maleSubmissions.length === 0 &&
      (femaleEligibleStudents.length > 0 || femaleSubmissions.length > 0)
    ) {
      setActiveGenderTab('female');
    }
  }, [
    hasUserPickedGenderTab,
    maleEligibleStudents.length,
    maleSubmissions.length,
    femaleEligibleStudents.length,
    femaleSubmissions.length,
  ]);

  // Reset manual tab lock when opening a different assignment
  useEffect(() => {
    setHasUserPickedGenderTab(false);
    setActiveGenderTab('male');
  }, [assignment.id]);

  const activeGenderEligible =
    activeGenderTab === 'female' ? femaleEligibleStudents : maleEligibleStudents;
  const activeGenderSubmissions =
    activeGenderTab === 'female' ? femaleSubmissions : maleSubmissions;
  const activeGenderLabel = activeGenderTab === 'female' ? 'Girls' : 'Boys';

  const teacherScopeSubjects = useMemo(
    () =>
      assignedSubjectsList && assignedSubjectsList.length > 0
        ? assignedSubjectsList
        : [selectedSubject],
    [assignedSubjectsList, selectedSubject]
  );

  // 4. Eligible students in the ACTIVE gender tab who have NOT submitted
  const notSubmittedList = useMemo(() => {
    return activeGenderEligible.filter((st) => {
      const matchRoll = st.rollNumber ? submittedKeys.has(st.rollNumber.trim().toLowerCase()) : false;
      const matchEmail = st.email ? submittedKeys.has(st.email.trim().toLowerCase()) : false;
      const matchUid = (st.uid || st.id)
        ? submittedKeys.has((st.uid || st.id).trim().toLowerCase())
        : false;
      return !matchRoll && !matchEmail && !matchUid;
    });
  }, [activeGenderEligible, submittedKeys]);

  // 5. Computed authoritative metrics (strictly scoped to the active Boys/Girls tab)
  const totalEligible = activeGenderEligible.length;
  const totalSubmitted = activeGenderSubmissions.length;
  const gradedList = activeGenderSubmissions.filter(
    (s) => s.grade !== undefined && s.grade !== null && s.grade !== ''
  );
  const gradedCount = gradedList.length;
  const ungradedCount = totalSubmitted - gradedCount;
  const notSubmittedCount = notSubmittedList.length;
  const lateCount = activeGenderSubmissions.filter((s) => s.isLate).length;

  const maxMarks = assignment.totalMarks || 10;
  const avgScore =
    gradedCount > 0
      ? (gradedList.reduce((acc, s) => acc + (Number(s.grade) || 0), 0) / gradedCount).toFixed(1)
      : 'N/A';

  // 6. Deadline status check
  const nowEpoch = Date.now();
  const deadlineEpoch = resolveAssignmentDeadlineEpoch(assignment);

  const isPastDeadline = deadlineEpoch > 0 && nowEpoch > deadlineEpoch;
  const isClosed =
    assignment.status === 'closed' || (isPastDeadline && !assignment.allowLate);

  // Time remaining text
  const timeRemainingText = useMemo(() => {
    if (deadlineEpoch === 0) return 'No strict deadline';
    const diff = deadlineEpoch - nowEpoch;
    if (diff <= 0) return 'Deadline Expired';
    const hours = Math.floor(diff / (1000 * 60 * 60));
    const days = Math.floor(hours / 24);
    if (days > 1) return `${days} days remaining`;
    if (hours > 0) return `${hours} hours remaining`;
    const mins = Math.floor(diff / (1000 * 60));
    return `${mins} minutes remaining`;
  }, [deadlineEpoch, nowEpoch]);

  // 7. Filtering logic for cards
  const q = searchQuery.toLowerCase().trim();

  const filteredSubmitted = activeGenderSubmissions.filter((sub) => {
    if (activeTab === 'Ungraded') {
      const isGraded = sub.grade !== undefined && sub.grade !== null && sub.grade !== '';
      if (isGraded) return false;
    }
    if (activeTab === 'Graded') {
      const isGraded = sub.grade !== undefined && sub.grade !== null && sub.grade !== '';
      if (!isGraded) return false;
    }
    if (activeTab === 'NotSubmitted') return false;

    if (q) {
      const matchName = (sub.studentName || '').toLowerCase().includes(q);
      const matchId = (sub.studentId || '').toLowerCase().includes(q);
      const matchEmail = (sub.studentEmail || '').toLowerCase().includes(q);
      const matchFile = (sub.submittedFileName || '').toLowerCase().includes(q);
      return matchName || matchId || matchEmail || matchFile;
    }
    return true;
  });

  const filteredNotSubmitted = (activeTab === 'All' || activeTab === 'NotSubmitted')
    ? notSubmittedList.filter((st) => {
        if (!q) return true;
        const matchName = st.name.toLowerCase().includes(q);
        const matchRoll = st.rollNumber.toLowerCase().includes(q);
        const matchEmail = st.email.toLowerCase().includes(q);
        return matchName || matchRoll || matchEmail;
      })
    : [];

  const handleOpenGrading = (sub: TeacherSubmissionItem) => {
    setGradingSubmission(sub);
    setInputGrade(sub.grade !== undefined && sub.grade !== null ? String(sub.grade) : '');
    setInputFeedback(sub.feedback || '');
    setGradeError('');
    setGradeSuccess('');
  };

  const handleSaveGradeSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!gradingSubmission) return;
    setGradeError('');
    setGradeSuccess('');

    const trimmedGrade = inputGrade.trim();
    const numGrade = Number(trimmedGrade);

    if (!trimmedGrade || !Number.isFinite(numGrade) || numGrade < 0 || numGrade > maxMarks) {
      setGradeError(`Please enter a valid mark between 0 and ${maxMarks}.`);
      return;
    }
    const roundedGrade = Math.round(numGrade * 100) / 100;

    setIsSavingGrade(true);

    try {
      const res = await saveStudentGrade({
        submissionId: gradingSubmission.id,
        assignmentId: assignment.id,
        grade: roundedGrade,
        maxMarks,
        feedback: inputFeedback.trim(),
        teacherEmail: teacher.email,
        teacherName: teacher.name,
      });

      setIsSavingGrade(false);

      if (!res.success) {
        setGradeError(res.error || 'Failed to save grade.');
        return;
      }

      setGradeSuccess(
        `Grade (${roundedGrade}/${maxMarks}) saved successfully for ${gradingSubmission.studentName}!`
      );
      setTimeout(() => {
        setGradingSubmission(null);
      }, 1000);
    } catch (err: any) {
      setIsSavingGrade(false);
      setGradeError(err?.message || 'Error saving grade.');
    }
  };

  const handlePreviewPdfReport = () => {
    setExportError('');
    setIsGeneratingPdf(true);
    try {
      const res = generateAssignmentReportPDF({
        assignment,
        subject: selectedSubject,
        teacher,
        eligibleRoster: eligibleStudents,
        submissions,
      });
      setPdfDataUri(res.dataUri);
      setShowPdfPreview(true);
    } catch (err: any) {
      setExportError(err?.message || 'Failed to generate PDF preview.');
    } finally {
      setIsGeneratingPdf(false);
    }
  };

  const handleExportPdfReport = () => {
    setExportError('');
    try {
      downloadAssignmentReportPDF({
        assignment,
        subject: selectedSubject,
        teacher,
        eligibleRoster: eligibleStudents,
        submissions,
      });
    } catch (err: any) {
      setExportError(err?.message || 'Failed to export PDF marks sheet.');
    }
  };

  const handlePreviewPngReport = () => {
    setExportError('');
    setIsGeneratingPng(true);
    try {
      const res = generateAssignmentReportPNG({
        assignment,
        subject: selectedSubject,
        teacher,
        eligibleRoster: eligibleStudents,
        submissions,
      });
      setPngDataUrl(res.dataUrl);
      setPngFilename(res.filename);
      setShowPngPreview(true);
    } catch (err: any) {
      setExportError(err?.message || 'Failed to generate PNG preview.');
    } finally {
      setIsGeneratingPng(false);
    }
  };

  const handleExportPngReport = () => {
    setExportError('');
    try {
      downloadAssignmentReportPNG({
        assignment,
        subject: selectedSubject,
        teacher,
        eligibleRoster: eligibleStudents,
        submissions,
      });
    } catch (err: any) {
      setExportError(err?.message || 'Failed to export PNG marks image.');
    }
  };

  const handleSwitchSubmissionMode = async () => {
    setModeSwitchError('');
    setModeSwitchSuccess('');
    if (!modeSwitchGuard.allowed) {
      setModeSwitchError(modeSwitchGuard.reason || 'Submission mode switching is currently locked.');
      return;
    }

    const targetMode = physicalMode ? 'online' : 'physical';
    setIsSwitchingMode(true);
    try {
      const res = await updateAssignmentSubmissionMode({
        assignmentId: assignment.id,
        subjectId: selectedSubject.id || assignment.subjectId || undefined,
        sectionId: (assignment as any).sectionId || selectedSubject.sectionId || null,
        classId: (assignment as any).classId || selectedSubject.classId || null,
        targetClass: assignment.targetClass || selectedSubject.assignedClass || null,
        targetMode,
      });
      if (!res.success) {
        setModeSwitchError(res.error || 'Failed to update submission mode.');
      } else {
        setModeSwitchSuccess(
          targetMode === 'physical'
            ? 'Switched to Physical / Hardcopy Only mode. Online student uploads are now disabled.'
            : 'Switched to Online Submissions Allowed mode. Students can now submit in the Student Portal.'
        );
      }
    } catch (err: any) {
      setModeSwitchError(err?.message || 'Error switching submission mode.');
    } finally {
      setIsSwitchingMode(false);
    }
  };

  return (
    <div className="space-y-4">
      {/* 1. Header Bar with Back navigation & Assignment Context */}
      <div className="p-5 bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl shadow-2xs space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <button
            type="button"
            onClick={onBackToAssignments}
            className="px-3.5 py-1.5 bg-[#FFFDF9] border border-[#E6D8C7] hover:border-[#493222] text-[#493222] rounded-xl text-xs font-bold transition-colors cursor-pointer flex items-center gap-1.5 shadow-2xs self-start"
          >
            <ArrowLeft className="w-4 h-4" />
            <span>Back to Assignments</span>
          </button>

          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-xs font-bold text-[#806A56] bg-[#EFE3D3] px-3 py-1 rounded-xl">
              {selectedSubject.name} ({selectedSubject.code})
            </span>
            <span className="text-xs font-extrabold text-[#493222] bg-[#EFE3D3] border border-[#D8C7B4] px-3 py-1 rounded-xl">
              {formatTeacherClassSectionBadge({
                assignedClass: assignment.targetClass || selectedSubject.assignedClass,
                className: selectedSubject.className,
                sectionName: selectedSubject.sectionName,
              })}
            </span>
            <button
              type="button"
              onClick={handlePreviewPdfReport}
              disabled={isGeneratingPdf}
              className="px-3 py-1.5 bg-[#FFFDF9] border border-[#E6D8C7] hover:border-[#493222] text-[#493222] rounded-xl text-xs font-bold transition-all flex items-center gap-1.5 shadow-2xs cursor-pointer active:scale-95"
            >
              <Eye className="w-3.5 h-3.5" />
              <span>Preview PDF</span>
            </button>
            <button
              type="button"
              onClick={handleExportPdfReport}
              className="px-3.5 py-1.5 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] rounded-xl text-xs font-bold transition-all flex items-center gap-1.5 shadow-2xs cursor-pointer active:scale-95"
            >
              <Download className="w-3.5 h-3.5 text-amber-300" />
              <span>Export PDF</span>
            </button>
            <button
              type="button"
              onClick={handlePreviewPngReport}
              disabled={isGeneratingPng}
              className="px-3 py-1.5 bg-[#FFFDF9] border border-[#E6D8C7] hover:border-[#493222] text-[#493222] rounded-xl text-xs font-bold transition-all flex items-center gap-1.5 shadow-2xs cursor-pointer active:scale-95"
            >
              <ImageIcon className="w-3.5 h-3.5" />
              <span>Preview PNG</span>
            </button>
            <button
              type="button"
              onClick={handleExportPngReport}
              className="px-3.5 py-1.5 bg-[#668064] hover:bg-[#526950] text-white rounded-xl text-xs font-bold transition-all flex items-center gap-1.5 shadow-2xs cursor-pointer active:scale-95"
            >
              <Download className="w-3.5 h-3.5" />
              <span>Export PNG</span>
            </button>
          </div>
        </div>

        {/* Title and metadata row */}
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-3 pt-1">
          <div>
            <span className="text-[11px] font-bold uppercase tracking-wider text-[#806A56] block">
              {physicalMode
                ? 'Physical / Hardcopy Assignment Marks Manager'
                : 'Assignment Submission Queue & Evaluation'}
            </span>
            <h2 className="text-lg sm:text-xl font-serif font-bold text-[#38271C]">
              {assignment.title}
            </h2>
            <div className="flex items-center gap-3 mt-1.5 text-xs text-[#806A56] flex-wrap">
              <span className="flex items-center gap-1 font-medium">
                <Calendar className="w-3.5 h-3.5 text-[#493222]" />
                Due: {assignment.dueDate} {assignment.dueTime ? `(${assignment.dueTime})` : ''}
              </span>
              <span>•</span>
              <span className="flex items-center gap-1 font-bold text-[#493222] font-mono tabular-nums">
                <Award className="w-3.5 h-3.5 text-[#493222]" />
                Max Marks: {maxMarks} Points
              </span>
              {!physicalMode && (
                <>
                  <span>•</span>
                  <span className="flex items-center gap-1">
                    <Timer className="w-3.5 h-3.5 text-[#806A56]" />
                    <span className={isPastDeadline ? 'text-[#C84B31] font-bold' : 'text-[#668064] font-bold'}>
                      {timeRemainingText}
                    </span>
                  </span>
                </>
              )}
            </div>
          </div>

          {/* Submission Mode & Switcher Control */}
          <div className="flex flex-col sm:items-end gap-1.5">
            <div className="flex items-center gap-2 flex-wrap">
              <span
                className={`px-3 py-1 text-xs font-bold rounded-xl border inline-flex items-center gap-1.5 ${
                  physicalMode
                    ? 'bg-[#493222] text-[#FFF9F1] border-[#493222]'
                    : isClosed
                    ? 'bg-[#FDE8E4] border-[#F5C2B8] text-[#C84B31]'
                    : 'bg-[#EAF2E9] border-[#C5DCC3] text-[#668064]'
                }`}
              >
                <span>
                  {physicalMode
                    ? 'Physical / Hardcopy Only'
                    : isClosed
                    ? 'Online · Closed'
                    : 'Online · Accepting Submissions'}
                </span>
              </span>

              <button
                type="button"
                onClick={handleSwitchSubmissionMode}
                disabled={isSwitchingMode || !modeSwitchGuard.allowed}
                title={
                  modeSwitchGuard.allowed
                    ? physicalMode
                      ? 'Switch to Online Submissions Allowed'
                      : 'Switch to Physical / Hardcopy Only'
                    : modeSwitchGuard.reason
                }
                className={`px-3 py-1 text-xs font-bold rounded-xl border inline-flex items-center gap-1.5 transition-colors ${
                  modeSwitchGuard.allowed
                    ? 'bg-white hover:bg-[#F8F0E5] text-[#493222] border-[#D8C7B4] cursor-pointer'
                    : 'bg-[#F8F0E5] text-[#806A56] border-[#E6D8C7] cursor-not-allowed opacity-75'
                }`}
              >
                {modeSwitchGuard.allowed ? (
                  <ArrowLeftRight className="w-3.5 h-3.5" />
                ) : (
                  <Lock className="w-3.5 h-3.5" />
                )}
                <span>
                  {isSwitchingMode
                    ? 'Switching...'
                    : physicalMode
                    ? 'Switch to Online'
                    : 'Switch to Physical Copy'}
                </span>
              </button>
            </div>

            {!modeSwitchGuard.allowed && modeSwitchGuard.reason && (
              <span className="text-[10px] text-[#806A56]">{modeSwitchGuard.reason}</span>
            )}
          </div>
        </div>

        {modeSwitchError && (
          <div className="p-2.5 bg-[#FDE8E4] border border-[#F5C2B8] text-[#C84B31] text-xs rounded-xl flex items-center gap-2">
            <AlertCircle className="w-4 h-4 shrink-0" />
            <span>{modeSwitchError}</span>
          </div>
        )}
        {modeSwitchSuccess && (
          <div className="p-2.5 bg-[#EAF2E9] border border-[#C5DCC3] text-[#446342] text-xs font-semibold rounded-xl flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 shrink-0" />
            <span>{modeSwitchSuccess}</span>
          </div>
        )}
        {exportError && (
          <div className="p-2.5 bg-[#FDE8E4] border border-[#F5C2B8] text-[#C84B31] text-xs rounded-xl flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <AlertCircle className="w-4 h-4 shrink-0" />
              <span>{exportError}</span>
            </div>
            <button
              type="button"
              onClick={() => setExportError('')}
              className="text-xs font-bold underline cursor-pointer shrink-0"
            >
              Dismiss
            </button>
          </div>
        )}

        {/* 2. Separate Boys & Girls Submissions Switcher + KPI Cards (Online Mode only — strictly never mixed) */}
        {!physicalMode && (
        <div className="space-y-3 pt-2 border-t border-[#E6D8C7]">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
            <div
              className="grid grid-cols-2 gap-2 p-1 bg-[#F8F0E5] border border-[#E6D8C7] rounded-2xl sm:w-auto"
              role="tablist"
              aria-label="Separate Boys and Girls Submissions"
            >
              <button
                type="button"
                role="tab"
                aria-selected={activeGenderTab === 'male'}
                onClick={() => {
                  setHasUserPickedGenderTab(true);
                  setActiveGenderTab('male');
                }}
                className={`min-h-[42px] px-4 py-2 rounded-xl text-xs font-bold transition-all cursor-pointer flex items-center justify-center gap-2 ${
                  activeGenderTab === 'male'
                    ? 'bg-[#493222] text-[#FFF9F1] shadow-xs'
                    : 'bg-transparent text-[#493222] hover:bg-[#EFE3D3]'
                }`}
              >
                <StudentGenderIcon gender="male" size="xs" />
                <span>Boys Submissions</span>
                <span
                  className={`text-[10px] font-mono tabular-nums px-1.5 py-0.5 rounded-md ${
                    activeGenderTab === 'male'
                      ? 'bg-blue-500 text-white'
                      : 'bg-white text-blue-700 border border-blue-200'
                  }`}
                >
                  {maleSubmissions.length}/{maleEligibleStudents.length}
                </span>
              </button>

              <button
                type="button"
                role="tab"
                aria-selected={activeGenderTab === 'female'}
                onClick={() => {
                  setHasUserPickedGenderTab(true);
                  setActiveGenderTab('female');
                }}
                className={`min-h-[42px] px-4 py-2 rounded-xl text-xs font-bold transition-all cursor-pointer flex items-center justify-center gap-2 ${
                  activeGenderTab === 'female'
                    ? 'bg-[#493222] text-[#FFF9F1] shadow-xs'
                    : 'bg-transparent text-[#493222] hover:bg-[#EFE3D3]'
                }`}
              >
                <StudentGenderIcon gender="female" size="xs" />
                <span>Girls Submissions</span>
                <span
                  className={`text-[10px] font-mono tabular-nums px-1.5 py-0.5 rounded-md ${
                    activeGenderTab === 'female'
                      ? 'bg-pink-500 text-white'
                      : 'bg-white text-pink-700 border border-pink-200'
                  }`}
                >
                  {femaleSubmissions.length}/{femaleEligibleStudents.length}
                </span>
              </button>
            </div>

            <span className="text-[11px] font-semibold text-[#806A56]">
              Shared class assignment · Viewing{' '}
              <strong className="text-[#38271C]">{activeGenderLabel} Only</strong> (never mixed)
            </span>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2.5">
            <div className="p-3 bg-white border border-[#E6D8C7] rounded-2xl text-center shadow-2xs">
              <span className="text-[10px] font-bold text-[#806A56] uppercase tracking-wider block">
                Eligible ({activeGenderLabel})
              </span>
              <span className="text-base font-extrabold text-[#38271C] font-mono tabular-nums">
                {totalEligible}
              </span>
            </div>

            <div className="p-3 bg-[#EAF2E9] border border-[#C5DCC3] rounded-2xl text-center shadow-2xs">
              <span className="text-[10px] font-bold text-[#4A5B49] uppercase tracking-wider block">
                Submitted
              </span>
              <span className="text-base font-extrabold text-[#668064] font-mono tabular-nums">
                {totalSubmitted}
              </span>
            </div>

            <div className="p-3 bg-[#FFFDF9] border border-[#E6D8C7] rounded-2xl text-center shadow-2xs">
              <span className="text-[10px] font-bold text-[#806A56] uppercase tracking-wider block">
                Graded
              </span>
              <span className="text-base font-extrabold text-[#493222] font-mono tabular-nums">
                {gradedCount}
              </span>
            </div>

            <div className="p-3 bg-[#FFF9E6] border border-[#F5E2B8] rounded-2xl text-center shadow-2xs">
              <span className="text-[10px] font-bold text-amber-800 uppercase tracking-wider block">
                Pending Review
              </span>
              <span className="text-base font-extrabold text-amber-900 font-mono tabular-nums">
                {ungradedCount}
              </span>
            </div>

            <div className="p-3 bg-[#FDE8E4] border border-[#F5C2B8] rounded-2xl text-center shadow-2xs">
              <span className="text-[10px] font-bold text-[#C84B31] uppercase tracking-wider block">
                Not Submitted
              </span>
              <span className="text-base font-extrabold text-[#C84B31] font-mono tabular-nums">
                {notSubmittedCount}
              </span>
            </div>

            <div className="p-3 bg-[#F8F0E5] border border-[#E6D8C7] rounded-2xl text-center shadow-2xs">
              <span className="text-[10px] font-bold text-[#806A56] uppercase tracking-wider block">
                Avg Marks
              </span>
              <span className="text-base font-extrabold text-[#493222] font-mono tabular-nums">
                {avgScore}
              </span>
            </div>
          </div>
        </div>
        )}

        {/* 3. Filter Tabs & Search Bar (Online Mode only) */}
        {!physicalMode && (
        <div className="pt-2 border-t border-[#E6D8C7] flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-center gap-1.5 overflow-x-auto pb-1 sm:pb-0">
            {(
              [
                { key: 'All', label: `All ${activeGenderLabel}`, count: totalEligible },
                { key: 'Submitted', label: 'Submitted', count: totalSubmitted },
                { key: 'Ungraded', label: 'Pending Review', count: ungradedCount },
                { key: 'Graded', label: 'Graded', count: gradedCount },
                { key: 'NotSubmitted', label: 'Not Submitted', count: notSubmittedCount },
              ] as const
            ).map((t) => {
              const active = activeTab === t.key;
              return (
                <button
                  key={t.key}
                  type="button"
                  onClick={() => setActiveTab(t.key)}
                  className={`px-3 py-1.5 rounded-xl text-xs font-bold transition-all cursor-pointer flex items-center gap-1.5 shrink-0 ${
                    active
                      ? 'bg-[#493222] text-[#FFF9F1] shadow-2xs'
                      : 'bg-[#FFFDF9] border border-[#E6D8C7] text-[#806A56] hover:text-[#38271C]'
                  }`}
                >
                  <span>{t.label}</span>
                  <span
                    className={`text-[10px] px-1.5 py-0.2 rounded-full font-mono ${
                      active ? 'bg-amber-400 text-[#38271C]' : 'bg-[#EFE3D3] text-[#493222]'
                    }`}
                  >
                    {t.count}
                  </span>
                </button>
              );
            })}
          </div>

          <div className="relative sm:w-64">
            <Search className="w-3.5 h-3.5 text-[#806A56] absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search student, roll, file..."
              className="w-full pl-8 pr-3 py-1.5 bg-[#FFFDF9] border border-[#D8C7B4] rounded-xl text-xs text-[#38271C] placeholder-[#806A56]/60 focus:outline-none focus:ring-2 focus:ring-[#493222]"
            />
          </div>
        </div>
        )}
      </div>

      {/* 4. Physical Copy Grading Workspace OR Online Submissions List View */}
      {physicalMode ? (
        <PhysicalAssignmentGradingView
          assignment={assignment}
          selectedSubject={selectedSubject}
          teacher={teacher}
          teacherScopeSubjects={teacherScopeSubjects}
          eligibleStudents={eligibleStudents}
          submissions={submissions}
          isLoading={isLoading}
          onPreviewPdf={handlePreviewPdfReport}
          onExportPdf={handleExportPdfReport}
          onPreviewPng={handlePreviewPngReport}
          onExportPng={handleExportPngReport}
        />
      ) : isLoading ? (
        <div className="p-8 bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl text-center text-xs text-[#806A56]">
          Loading authoritative assignment submissions...
        </div>
      ) : filteredSubmitted.length === 0 && filteredNotSubmitted.length === 0 ? (
        <div className="p-10 bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl text-center space-y-3">
          <div className="w-12 h-12 rounded-2xl bg-[#EFE3D3] text-[#493222] flex items-center justify-center mx-auto shadow-2xs">
            <FileText className="w-6 h-6" />
          </div>
          <div>
            <h3 className="text-sm font-bold text-[#38271C]">
              {searchQuery
                ? `No Matching ${activeGenderLabel} Found`
                : activeTab === 'Ungraded'
                ? `No Pending ${activeGenderLabel} Submissions to Grade`
                : activeTab === 'Graded'
                ? `No ${activeGenderLabel} Submissions Graded Yet`
                : activeTab === 'NotSubmitted'
                ? `All Eligible ${activeGenderLabel} Have Submitted`
                : `No ${activeGenderLabel} Submissions Received Yet`}
            </h3>
            <p className="text-xs text-[#806A56] max-w-md mx-auto mt-1 leading-relaxed">
              {searchQuery
                ? `No ${activeGenderLabel.toLowerCase()} records matching "${searchQuery}" were found.`
                : `When ${activeGenderTab === 'female' ? 'female' : 'male'} students submit their solutions for this shared class assignment, their records will appear here separately in real time.`}
            </p>
          </div>
          {(searchQuery.trim() || activeTab !== 'All') && (
            <button
              type="button"
              onClick={() => {
                setSearchQuery('');
                setActiveTab('All');
              }}
              className="px-4 py-2 bg-white hover:bg-[#EFE3D3] border border-[#D8C7B4] text-[#493222] text-xs font-bold rounded-xl inline-flex items-center gap-1.5 cursor-pointer"
            >
              <span>Reset Search &amp; Filter</span>
            </button>
          )}
        </div>
      ) : (
        <div className="space-y-3">
          {/* SECTION A: SUBMITTED STUDENTS (Sorted newest submission first) */}
          {filteredSubmitted.map((sub) => {
            const isGraded = sub.grade !== undefined && sub.grade !== null && sub.grade !== '';
            const matchedStudent = resolveSubmissionStudent(sub);

            return (
              <div
                key={sub.id}
                className="p-4.5 bg-[#FFF9F1] border border-[#E6D8C7] hover:border-[#D8C7B4] rounded-3xl shadow-2xs space-y-3 transition-colors"
              >
                {/* Student header row */}
                <div className="flex items-start justify-between gap-3">
                  <div className="flex items-start gap-3">
                    <UserAvatar
                      name={sub.studentName || matchedStudent?.name || 'Student'}
                      target={{
                        uid: sub.studentUid || matchedStudent?.uid,
                        id: matchedStudent?.id || sub.studentId,
                        email: sub.studentEmail || matchedStudent?.email,
                        assignedClass:
                          matchedStudent?.class ||
                          assignment.targetClass ||
                          selectedSubject.assignedClass,
                        subjectIds: [
                          selectedSubject.id,
                          selectedSubject.name,
                          selectedSubject.code,
                        ].filter(Boolean) as string[],
                        profileImage: matchedStudent?.profileImage ?? null,
                      }}
                      viewer={teacher}
                      portalContext="teacher_portal"
                      teacherSubjects={teacherScopeSubjects}
                      fallbackAvatarUrl={matchedStudent?.avatarUrl}
                      size="md"
                      shape="rounded"
                      tone="dark"
                      className="w-10 h-10 rounded-2xl shadow-2xs"
                    />
                    <div>
                      <h4 className="font-bold text-sm text-[#38271C] flex items-center gap-2 flex-wrap">
                        <span>{sub.studentName}</span>
                        <StudentGenderIcon gender={resolveSubmissionGender(sub)} size="sm" />
                        {sub.isLate && (
                          <span className="px-2 py-0.5 bg-amber-100 text-amber-800 text-[10px] font-bold rounded-md">
                            Late Submission
                          </span>
                        )}
                        <span className="px-2 py-0.5 bg-[#EAF2E9] text-[#668064] text-[10px] font-bold rounded-md">
                          Submitted
                        </span>
                      </h4>
                      <div className="flex items-center gap-2 text-xs text-[#806A56] mt-0.5 flex-wrap">
                        <span className="font-mono font-medium">{sub.studentId}</span>
                        {sub.studentEmail && (
                          <>
                            <span>•</span>
                            <span>{sub.studentEmail}</span>
                          </>
                        )}
                        <span>•</span>
                        <span className="flex items-center gap-1">
                          <Clock className="w-3 h-3" />
                          {sub.submittedAt || sub.timestamp || 'Recently'}
                        </span>
                      </div>
                    </div>
                  </div>

                  {/* Grade Pill */}
                  <div>
                    {isGraded ? (
                      <div className="text-right">
                        <span className="px-2.5 py-1 bg-[#EAF2E9] border border-[#C5DCC3] text-[#668064] text-xs font-extrabold rounded-xl inline-flex items-center gap-1 font-mono">
                          <CheckCircle2 className="w-3.5 h-3.5" />
                          <span>
                            {sub.grade} / {maxMarks}
                          </span>
                        </span>
                      </div>
                    ) : (
                      <span className="px-2.5 py-1 bg-amber-50 border border-amber-200 text-amber-800 text-xs font-bold rounded-xl inline-block">
                        Needs Grading
                      </span>
                    )}
                  </div>
                </div>

                {/* Submitted Content Preview */}
                {sub.submittedContent && (
                  <div className="p-3 bg-[#FFFDF9] border border-[#E6D8C7] rounded-2xl text-xs text-[#38271C] space-y-1">
                    <span className="text-[10px] uppercase font-bold text-[#806A56] block">
                      Student Response / Notes:
                    </span>
                    <p className="leading-relaxed whitespace-pre-line">{sub.submittedContent}</p>
                  </div>
                )}

                {/* Submitted File Link */}
                {sub.submittedFileName && (
                  <div className="p-2.5 bg-white border border-[#E6D8C7] rounded-xl flex items-center justify-between text-xs text-[#493222]">
                    <div className="flex items-center gap-2 font-semibold truncate">
                      <FileCheck className="w-4 h-4 text-[#668064] shrink-0" />
                      <span className="truncate">{sub.submittedFileName}</span>
                    </div>

                    {sub.fileUrl && (
                      <a
                        href={sub.fileUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="px-2.5 py-1 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] rounded-lg text-[11px] font-bold flex items-center gap-1 transition-colors cursor-pointer shrink-0 ml-2"
                      >
                        <ExternalLink className="w-3 h-3" />
                        <span>Inspect Solution File</span>
                      </a>
                    )}
                  </div>
                )}

                {/* Teacher Feedback Preview (if already graded) */}
                {sub.feedback && (
                  <div className="p-2.5 bg-[#F8F0E5] border border-[#E6D8C7] rounded-xl text-xs text-[#493222] flex items-start gap-2">
                    <MessageSquare className="w-3.5 h-3.5 text-[#806A56] shrink-0 mt-0.5" />
                    <div className="min-w-0">
                      <span className="font-bold text-[11px] block">Your Feedback:</span>
                      <span className="text-[11px] text-[#806A56]">{sub.feedback}</span>
                    </div>
                  </div>
                )}

                {/* Bottom Action: Grade / Edit Grade */}
                <div className="flex items-center justify-end pt-2 border-t border-[#E6D8C7]">
                  <button
                    type="button"
                    onClick={() => handleOpenGrading(sub)}
                    className="px-3.5 py-1.5 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] rounded-xl text-xs font-bold transition-all cursor-pointer flex items-center gap-1.5 shadow-2xs active:scale-95"
                  >
                    <Award className="w-3.5 h-3.5 text-amber-300" />
                    <span>{isGraded ? 'Update Grade & Feedback' : 'Evaluate & Enter Grade'}</span>
                  </button>
                </div>
              </div>
            );
          })}

          {/* SECTION B: NOT SUBMITTED ELIGIBLE STUDENTS */}
          {filteredNotSubmitted.map((st) => (
            <div
              key={st.id || st.rollNumber}
              className="p-4 bg-white border border-[#E6D8C7] rounded-3xl shadow-2xs flex flex-col sm:flex-row sm:items-center justify-between gap-3 opacity-80 hover:opacity-100 transition-opacity"
            >
              <div className="flex items-center gap-3">
                <UserAvatar
                  name={st.name}
                  target={{
                    uid: st.uid,
                    id: st.id,
                    email: st.email,
                    assignedClass:
                      st.class || assignment.targetClass || selectedSubject.assignedClass,
                    subjectIds: [
                      selectedSubject.id,
                      selectedSubject.name,
                      selectedSubject.code,
                    ].filter(Boolean) as string[],
                    profileImage: st.profileImage ?? null,
                  }}
                  viewer={teacher}
                  portalContext="teacher_portal"
                  teacherSubjects={teacherScopeSubjects}
                  fallbackAvatarUrl={st.avatarUrl}
                  size="md"
                  shape="rounded"
                  tone="warm"
                  className="w-10 h-10 rounded-2xl"
                />
                <div>
                  <h4 className="font-bold text-xs sm:text-sm text-[#38271C] flex items-center gap-2 flex-wrap">
                    <span>{st.name}</span>
                    <StudentGenderIcon gender={st.gender} size="sm" />
                    <span className="px-2 py-0.5 bg-[#FDE8E4] text-[#C84B31] text-[10px] font-bold rounded-md">
                      Not Submitted
                    </span>
                  </h4>
                  <div className="flex items-center gap-2 text-xs text-[#806A56] mt-0.5">
                    <span className="font-mono font-medium">{st.rollNumber}</span>
                    {st.email && (
                      <>
                        <span>•</span>
                        <span>{st.email}</span>
                      </>
                    )}
                    <span>•</span>
                    <span>Enrolled in {st.class}</span>
                  </div>
                </div>
              </div>

              <div className="text-right self-end sm:self-auto">
                <span className="text-xs text-[#806A56] italic">
                  Awaiting student submission
                </span>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* 5. Grading Modal */}
      {gradingSubmission && (() => {
        const matchedGradingStudent = resolveSubmissionStudent(gradingSubmission);
        return (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-xs animate-in fade-in">
          <div className="bg-[#FFFDF9] border border-[#E6D8C7] rounded-3xl max-w-lg w-full p-6 shadow-xl space-y-4">
            <div className="flex items-center justify-between gap-3">
              <div className="flex items-center gap-3 min-w-0">
                <UserAvatar
                  name={gradingSubmission.studentName || matchedGradingStudent?.name || 'Student'}
                  target={{
                    uid: gradingSubmission.studentUid || matchedGradingStudent?.uid,
                    id: matchedGradingStudent?.id || gradingSubmission.studentId,
                    email: gradingSubmission.studentEmail || matchedGradingStudent?.email,
                    assignedClass:
                      matchedGradingStudent?.class ||
                      assignment.targetClass ||
                      selectedSubject.assignedClass,
                    subjectIds: [
                      selectedSubject.id,
                      selectedSubject.name,
                      selectedSubject.code,
                    ].filter(Boolean) as string[],
                    profileImage: matchedGradingStudent?.profileImage ?? null,
                  }}
                  viewer={teacher}
                  portalContext="teacher_portal"
                  teacherSubjects={teacherScopeSubjects}
                  fallbackAvatarUrl={matchedGradingStudent?.avatarUrl}
                  size="sm"
                  shape="rounded"
                  tone="dark"
                />
                <div className="min-w-0">
                  <h3 className="text-base font-bold text-[#38271C]">
                    Evaluate Student Submission
                  </h3>
                  <p className="text-xs text-[#806A56] truncate flex items-center gap-1.5 mt-0.5">
                    <span className="truncate">{gradingSubmission.studentName} ({gradingSubmission.studentId})</span>
                    <StudentGenderIcon gender={resolveSubmissionGender(gradingSubmission)} size="xs" />
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setGradingSubmission(null)}
                className="p-1.5 text-[#806A56] hover:text-[#38271C] rounded-xl hover:bg-[#EFE3D3] transition-colors cursor-pointer shrink-0"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {gradeError && (
              <div className="p-3 bg-[#FDE8E4] border border-[#F5C2B8] text-[#C84B31] text-xs rounded-xl flex items-center gap-2">
                <AlertCircle className="w-4 h-4 shrink-0" />
                <span>{gradeError}</span>
              </div>
            )}

            {gradeSuccess && (
              <div className="p-3 bg-[#EAF2E9] border border-[#C5DCC3] text-[#668064] text-xs rounded-xl flex items-center gap-2">
                <CheckCircle2 className="w-4 h-4 shrink-0" />
                <span>{gradeSuccess}</span>
              </div>
            )}

            <form onSubmit={handleSaveGradeSubmit} className="space-y-3.5">
              <div>
                <label className="block text-xs font-bold text-[#38271C] mb-1">
                  Marks Awarded (Out of {maxMarks}) *
                </label>
                <div className="flex items-center gap-2">
                  <input
                    type="number"
                    step="0.5"
                    min="0"
                    max={maxMarks}
                    required
                    value={inputGrade}
                    onChange={(e) => setInputGrade(e.target.value)}
                    placeholder="e.g. 9"
                    className="w-32 px-3.5 py-2 bg-white border border-[#D8C7B4] rounded-xl text-sm font-bold text-[#38271C] focus:outline-none focus:ring-2 focus:ring-[#493222]"
                  />
                  <span className="text-xs font-bold text-[#806A56]">
                    / {maxMarks} Total Marks
                  </span>
                </div>
              </div>

              <div>
                <label className="block text-xs font-bold text-[#38271C] mb-1">
                  Feedback & Comments for Student (Optional)
                </label>
                <textarea
                  rows={3}
                  value={inputFeedback}
                  onChange={(e) => setInputFeedback(e.target.value)}
                  placeholder="e.g. Excellent solution structure. Pay attention to edge conditions in boundary cases."
                  className="w-full px-3.5 py-2.5 bg-white border border-[#D8C7B4] rounded-xl text-xs text-[#38271C] placeholder-[#806A56]/60 focus:outline-none focus:ring-2 focus:ring-[#493222] leading-relaxed"
                />
              </div>

              <div className="flex items-center justify-end gap-2 pt-2 border-t border-[#E6D8C7]">
                <button
                  type="button"
                  onClick={() => setGradingSubmission(null)}
                  className="px-4 py-2 text-xs font-bold text-[#806A56] hover:text-[#38271C] transition-colors cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isSavingGrade}
                  className="px-4 py-2 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] rounded-xl text-xs font-bold transition-all shadow-xs flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                >
                  <Save className="w-3.5 h-3.5 text-amber-300" />
                  <span>{isSavingGrade ? 'Saving Grade...' : 'Save Grade & Feedback'}</span>
                </button>
              </div>
            </form>
          </div>
        </div>
        );
      })()}

      {/* 6. PDF Report Preview Modal */}
      {showPdfPreview && pdfDataUri && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-6 bg-black/60 backdrop-blur-xs animate-in fade-in">
          <div className="bg-[#FFFDF9] border border-[#E6D8C7] rounded-3xl w-full max-w-4xl h-[90vh] flex flex-col shadow-2xl overflow-hidden">
            <div className="flex items-center justify-between p-4 border-b border-[#E6D8C7] bg-[#F8F0E5]">
              <div>
                <h3 className="text-base font-bold text-[#38271C]">
                  Official Assignment Evaluation PDF Report
                </h3>
                <p className="text-xs text-[#806A56]">
                  {assignment.title} · {selectedSubject.name} ({assignment.targetClass || 'BSSE 1A'})
                </p>
              </div>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={handleExportPdfReport}
                  className="px-3.5 py-1.5 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] rounded-xl text-xs font-bold flex items-center gap-1.5 transition-colors cursor-pointer"
                >
                  <Download className="w-3.5 h-3.5 text-amber-300" />
                  <span>Download PDF</span>
                </button>
                <button
                  type="button"
                  onClick={() => setShowPdfPreview(false)}
                  className="p-1.5 text-[#806A56] hover:text-[#38271C] rounded-xl hover:bg-[#EFE3D3] transition-colors cursor-pointer"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>
            </div>

            <div className="flex-1 bg-gray-100 p-2">
              <iframe
                src={pdfDataUri}
                className="w-full h-full rounded-2xl border border-gray-300 bg-white"
                title="Assignment Report Preview"
              />
            </div>
          </div>
        </div>
      )}

      {/* 7. PNG Results Sheet Preview Modal */}
      {showPngPreview && pngDataUrl && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-6 bg-black/60 backdrop-blur-xs animate-in fade-in">
          <div className="bg-[#FFFDF9] border border-[#E6D8C7] rounded-3xl w-full max-w-4xl max-h-[90vh] flex flex-col shadow-2xl overflow-hidden">
            <div className="flex items-center justify-between p-4 border-b border-[#E6D8C7] bg-[#F8F0E5]">
              <div>
                <h3 className="text-base font-bold text-[#38271C]">
                  Official Assignment Results Sheet (PNG Image)
                </h3>
                <p className="text-xs text-[#806A56]">
                  {assignment.title} · {selectedSubject.name} ({assignment.targetClass || selectedSubject.assignedClass || 'Section'})
                </p>
              </div>

              <div className="flex items-center gap-2">
                <a
                  href={pngDataUrl}
                  download={pngFilename}
                  className="px-3.5 py-1.5 bg-[#668064] hover:bg-[#526950] text-white rounded-xl text-xs font-bold flex items-center gap-1.5 transition-colors cursor-pointer"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>Download PNG</span>
                </a>
                <button
                  type="button"
                  onClick={() => setShowPngPreview(false)}
                  className="p-1.5 text-[#806A56] hover:text-[#38271C] rounded-xl hover:bg-[#EFE3D3] transition-colors cursor-pointer"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>
            </div>

            <div className="flex-1 overflow-auto bg-[#F3E9DD] p-4 flex justify-center">
              <img
                src={pngDataUrl}
                alt="Official AWKUM Assignment Results PNG Preview"
                className="max-w-full h-auto rounded-2xl border border-[#D8C7B4] shadow-md self-start"
              />
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
