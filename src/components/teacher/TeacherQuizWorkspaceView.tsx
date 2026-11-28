import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  ClipboardCheck,
  Clock,
  Download,
  Edit3,
  FileDown,
  History,
  Image as ImageIcon,
  Lock,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  ShieldCheck,
  UserCheck,
  UserPlus,
  UserX,
  Users,
  X,
} from 'lucide-react';
import { AdminUser, StudentGender, SubjectTeacherAssignment, normalizeStudentGender } from '../../data/adminData';
import { ClassStudentItem } from '../../data/classRosterData';
import { StudentGenderIcon } from '../common/StudentGenderIcon';
import {
  EligibleAssistantCandidate,
  MarkConflictDetail,
  MarkEntryInputRow,
  QUIZ_DEFAULT_ASSISTANT_EXPIRY_HOURS,
  QuizAuditEvent,
  QuizMarkEntryTask,
  QuizRecord,
  QuizStudentResult,
  QuizSummaryStats,
  computeQuizSummaryStats,
  formatPercentageDisplay,
  formatQuizMark,
  isTaskEffectivelyActive,
  validateObtainedMark,
  validateQuizDraftInput,
} from '../../lib/quizPolicy';
import {
  QuizApiError,
  assignQuizMarkEntryAssistant,
  fetchEligibleQuizAssistants,
  fetchFinalizedQuizResults,
  fetchQuizAuditHistory,
  fetchQuizDetail,
  finalizeQuizResults,
  recordQuizExportAudit,
  refreshQuizRoster,
  reopenFinalizedQuiz,
  revokeQuizMarkEntryTask,
  saveTeacherQuizMarks,
  subscribeToQuizStudents,
  updateQuizDraft,
} from '../../lib/quizService';
import {
  downloadQuizResultImages,
  downloadQuizResultPDF,
} from '../../lib/quizExportService';

export type QuizWorkspacePanel = 'marks' | 'assistant' | 'review' | 'audit';

interface TeacherQuizWorkspaceViewProps {
  quizId: string;
  currentUser: AdminUser;
  selectedAssignment: SubjectTeacherAssignment;
  roster?: ClassStudentItem[];
  initialPanel?: QuizWorkspacePanel;
  onBack: () => void;
  onQuizUpdated?: (quiz: QuizRecord) => void;
}

const EXPIRY_OPTIONS = [
  { hours: 6, label: '6 hours' },
  { hours: 12, label: '12 hours' },
  { hours: 24, label: '24 hours (Default)' },
  { hours: 48, label: '48 hours (2 days)' },
  { hours: 72, label: '72 hours (3 days)' },
  { hours: 168, label: '168 hours (7 days max)' },
];

function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function getStatusPillStyle(status: QuizRecord['status']): {
  label: string;
  cls: string;
} {
  switch (status) {
    case 'finalized':
      return {
        label: 'Finalized',
        cls: 'bg-[#EAF2E9] text-[#4E6B4B] border-[#668064]/30',
      };
    case 'awaiting_review':
      return {
        label: 'Awaiting Review',
        cls: 'bg-amber-100 text-amber-900 border-amber-300',
      };
    case 'in_progress':
      return {
        label: 'In Progress',
        cls: 'bg-[#EFE3D3] text-[#493222] border-[#D8C7B4]',
      };
    case 'finalizing':
      return {
        label: 'Finalizing…',
        cls: 'bg-amber-50 text-amber-800 border-amber-200',
      };
    default:
      return {
        label: 'Draft',
        cls: 'bg-white text-[#806A56] border-[#E6D8C7]',
      };
  }
}

export const TeacherQuizWorkspaceView: React.FC<TeacherQuizWorkspaceViewProps> = ({
  quizId,
  roster = [],
  initialPanel = 'marks',
  onBack,
  onQuizUpdated,
}) => {
  const [activePanel, setActivePanel] = useState<QuizWorkspacePanel>(initialPanel);
  const [quiz, setQuiz] = useState<QuizRecord | null>(null);
  const [students, setStudents] = useState<QuizStudentResult[]>([]);
  const [activeTask, setActiveTask] = useState<QuizMarkEntryTask | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  // Feedback banners
  const [bannerSuccess, setBannerSuccess] = useState<string | null>(null);
  const [bannerError, setBannerError] = useState<string | null>(null);

  // Editable draft marks keyed by studentUid (only tracks modified rows)
  const [draftInputs, setDraftInputs] = useState<Record<string, string>>({});
  const [draftErrors, setDraftErrors] = useState<Record<string, string>>({});
  const [rowSearch, setRowSearch] = useState<string>('');
  const [rowFilter, setRowFilter] = useState<'all' | 'blank' | 'entered' | 'zero'>('all');
  const [rowGenderFilter, setRowGenderFilter] = useState<'all' | 'male' | 'female'>('all');
  const [isSavingMarks, setIsSavingMarks] = useState<boolean>(false);
  const [markConflicts, setMarkConflicts] = useState<MarkConflictDetail[]>([]);

  // Roster refresh
  const [isRefreshingRoster, setIsRefreshingRoster] = useState<boolean>(false);

  // Assistant delegation state
  const [candidates, setCandidates] = useState<EligibleAssistantCandidate[]>([]);
  const [candidateSearch, setCandidateSearch] = useState<string>('');
  const [candidateGenderFilter, setCandidateGenderFilter] = useState<'all' | 'male' | 'female'>('all');
  const [isLoadingCandidates, setIsLoadingCandidates] = useState<boolean>(false);
  const [selectedCandidate, setSelectedCandidate] = useState<EligibleAssistantCandidate | null>(null);
  const [expiryHours, setExpiryHours] = useState<number>(QUIZ_DEFAULT_ASSISTANT_EXPIRY_HOURS);
  const [isReplacingAssistant, setIsReplacingAssistant] = useState<boolean>(false);
  const [isAssigningAssistant, setIsAssigningAssistant] = useState<boolean>(false);
  const [isRevokingAssistant, setIsRevokingAssistant] = useState<boolean>(false);
  const [showRevokeConfirm, setShowRevokeConfirm] = useState<boolean>(false);

  // Edit Draft Quiz modal
  const [showEditModal, setShowEditModal] = useState<boolean>(false);
  const [editQuizName, setEditQuizName] = useState<string>('');
  const [editQuizNumber, setEditQuizNumber] = useState<string>('');
  const [editQuestionCount, setEditQuestionCount] = useState<string>('');
  const [editTotalMarks, setEditTotalMarks] = useState<string>('');
  const [editQuizDate, setEditQuizDate] = useState<string>('');
  const [editError, setEditError] = useState<string | null>(null);
  const [isSavingEdit, setIsSavingEdit] = useState<boolean>(false);

  // Finalization state
  const [confirmAutoZeroChecked, setConfirmAutoZeroChecked] = useState<boolean>(false);
  const [showFinalizeModal, setShowFinalizeModal] = useState<boolean>(false);
  const [isFinalizing, setIsFinalizing] = useState<boolean>(false);

  // Reopen modal state
  const [showReopenModal, setShowReopenModal] = useState<boolean>(false);
  const [reopenReason, setReopenReason] = useState<string>('');
  const [isReopening, setIsReopening] = useState<boolean>(false);

  // Export state
  const [isExportingPdf, setIsExportingPdf] = useState<boolean>(false);
  const [isExportingImage, setIsExportingImage] = useState<boolean>(false);

  // Audit history state
  const [auditEvents, setAuditEvents] = useState<QuizAuditEvent[]>([]);
  const [isLoadingAudit, setIsLoadingAudit] = useState<boolean>(false);

  const onQuizUpdatedRef = useRef(onQuizUpdated);
  onQuizUpdatedRef.current = onQuizUpdated;

  const loadQuizDetail = useCallback(async (silent = false) => {
    if (!silent) {
      setIsLoading(true);
      setLoadError(null);
    }
    try {
      const detail = await fetchQuizDetail(quizId);
      if (detail.actorRole === 'assistant') {
        setLoadError('Teacher ownership is required to open the quiz management workspace.');
        return;
      }
      setQuiz(detail.quiz);
      setStudents(detail.students);
      setActiveTask(detail.activeTask);
      onQuizUpdatedRef.current?.(detail.quiz);
    } catch (err: any) {
      setLoadError(err?.message || 'Failed to load quiz details.');
    } finally {
      if (!silent) setIsLoading(false);
    }
  }, [quizId]);

  useEffect(() => {
    void loadQuizDetail();
  }, [loadQuizDetail]);

  // Real-time Firestore listener for student marks (keeps teacher updated live while assistant enters marks)
  useEffect(() => {
    if (!quizId) return;
    const unsubscribe = subscribeToQuizStudents(quizId, (liveRows) => {
      if (liveRows.length > 0) {
        setStudents(liveRows);
      }
    });
    return () => unsubscribe();
  }, [quizId]);

  const loadCandidates = useCallback(async () => {
    setIsLoadingCandidates(true);
    try {
      const list = await fetchEligibleQuizAssistants(quizId);
      setCandidates(list);
    } catch (err: any) {
      setBannerError(err?.message || 'Unable to load eligible students for this section.');
    } finally {
      setIsLoadingCandidates(false);
    }
  }, [quizId]);

  useEffect(() => {
    if (activePanel === 'assistant' && quiz && quiz.status !== 'finalized') {
      void loadCandidates();
    }
  }, [activePanel, quiz?.id, quiz?.status, loadCandidates]);

  const loadAudit = useCallback(async () => {
    setIsLoadingAudit(true);
    try {
      const events = await fetchQuizAuditHistory(quizId);
      setAuditEvents(events);
    } catch (err: any) {
      setBannerError(err?.message || 'Failed to load quiz audit history.');
    } finally {
      setIsLoadingAudit(false);
    }
  }, [quizId]);

  useEffect(() => {
    if (activePanel === 'audit') {
      void loadAudit();
    }
  }, [activePanel, loadAudit]);

  const summary: QuizSummaryStats = useMemo(() => {
    return computeQuizSummaryStats(students, quiz?.totalMarks ?? 0);
  }, [students, quiz?.totalMarks]);

  const blankStudents = useMemo(
    () => students.filter((s) => s.entryStatus === 'blank' || s.obtainedMarks === null),
    [students]
  );

  const isFinalized = quiz?.status === 'finalized';
  const isFinalizingLock = quiz?.status === 'finalizing';
  const isEditable = Boolean(quiz && !isFinalized && !isFinalizingLock);

  const hasActiveAssistant = Boolean(
    activeTask && isTaskEffectivelyActive(activeTask, Date.now())
  );

  const unsavedEntriesCount = Object.keys(draftInputs).length;
  const hasDraftValidationErrors = Object.keys(draftErrors).length > 0;

  const rosterGenderByKey = useMemo(() => {
    const map = new Map<string, StudentGender>();
    for (const st of roster) {
      const g = normalizeStudentGender(st.gender);
      if (st.uid) map.set(`uid:${st.uid.trim()}`, g);
      if (st.id) map.set(`uid:${st.id.trim()}`, g);
      if (st.rollNumber) map.set(`roll:${st.rollNumber.trim().toLowerCase()}`, g);
    }
    return map;
  }, [roster]);

  const resolveQuizRowGender = useCallback(
    (row: Pick<QuizStudentResult, 'studentUid' | 'rollNumberSnapshot' | 'gender'>): StudentGender => {
      if (row.gender) return normalizeStudentGender(row.gender);
      const byUid = rosterGenderByKey.get(`uid:${row.studentUid.trim()}`);
      if (byUid) return byUid;
      if (row.rollNumberSnapshot) {
        const byRoll = rosterGenderByKey.get(`roll:${row.rollNumberSnapshot.trim().toLowerCase()}`);
        if (byRoll) return byRoll;
      }
      return 'male';
    },
    [rosterGenderByKey]
  );

  const resolveCandidateGender = useCallback(
    (cand: Pick<EligibleAssistantCandidate, 'studentUid' | 'rollNumber' | 'gender'>): StudentGender => {
      if (cand.gender) return normalizeStudentGender(cand.gender);
      const byUid = rosterGenderByKey.get(`uid:${cand.studentUid.trim()}`);
      if (byUid) return byUid;
      if (cand.rollNumber) {
        const byRoll = rosterGenderByKey.get(`roll:${cand.rollNumber.trim().toLowerCase()}`);
        if (byRoll) return byRoll;
      }
      return 'male';
    },
    [rosterGenderByKey]
  );

  const studentGenderCounts = useMemo(() => {
    let male = 0;
    let female = 0;
    for (const row of students) {
      if (resolveQuizRowGender(row) === 'female') female += 1;
      else male += 1;
    }
    return { male, female };
  }, [students, resolveQuizRowGender]);

  const candidateGenderCounts = useMemo(() => {
    let male = 0;
    let female = 0;
    for (const c of candidates) {
      if (resolveCandidateGender(c) === 'female') female += 1;
      else male += 1;
    }
    return { male, female };
  }, [candidates, resolveCandidateGender]);

  const filteredStudents = useMemo(() => {
    const q = rowSearch.trim().toLowerCase();
    return students.filter((row) => {
      if (rowFilter === 'blank' && row.entryStatus !== 'blank') return false;
      if (rowFilter === 'entered' && row.entryStatus === 'blank') return false;
      if (rowFilter === 'zero' && row.obtainedMarks !== 0) return false;
      if (rowGenderFilter !== 'all' && resolveQuizRowGender(row) !== rowGenderFilter) return false;
      if (!q) return true;
      return (
        row.studentNameSnapshot.toLowerCase().includes(q) ||
        row.rollNumberSnapshot.toLowerCase().includes(q)
      );
    });
  }, [students, rowSearch, rowFilter, rowGenderFilter, resolveQuizRowGender]);

  const filteredCandidates = useMemo(() => {
    const q = candidateSearch.trim().toLowerCase();
    return candidates.filter((c) => {
      if (candidateGenderFilter !== 'all' && resolveCandidateGender(c) !== candidateGenderFilter) {
        return false;
      }
      if (!q) return true;
      return (
        c.studentName.toLowerCase().includes(q) ||
        c.rollNumber.toLowerCase().includes(q)
      );
    });
  }, [candidates, candidateSearch, candidateGenderFilter, resolveCandidateGender]);

  const getDisplayInputValue = (row: QuizStudentResult): string => {
    if (Object.prototype.hasOwnProperty.call(draftInputs, row.studentUid)) {
      return draftInputs[row.studentUid];
    }
    return row.obtainedMarks === null || row.obtainedMarks === undefined
      ? ''
      : formatQuizMark(row.obtainedMarks);
  };

  const handleMarkChange = (row: QuizStudentResult, rawValue: string) => {
    if (!quiz || !isEditable) return;
    setBannerError(null);
    setBannerSuccess(null);

    const canonicalCurrent =
      row.obtainedMarks === null || row.obtainedMarks === undefined
        ? ''
        : formatQuizMark(row.obtainedMarks);

    if (rawValue.trim() === canonicalCurrent) {
      setDraftInputs((prev) => {
        const next = { ...prev };
        delete next[row.studentUid];
        return next;
      });
      setDraftErrors((prev) => {
        const next = { ...prev };
        delete next[row.studentUid];
        return next;
      });
      return;
    }

    setDraftInputs((prev) => ({ ...prev, [row.studentUid]: rawValue }));

    const validation = validateObtainedMark(rawValue, quiz.totalMarks);
    if (!validation.ok) {
      setDraftErrors((prev) => ({ ...prev, [row.studentUid]: validation.error }));
    } else {
      setDraftErrors((prev) => {
        const next = { ...prev };
        delete next[row.studentUid];
        return next;
      });
    }
  };

  const handleSaveTeacherMarks = async (forceOverwrite = false) => {
    if (!quiz || !isEditable || isSavingMarks) return;
    if (unsavedEntriesCount === 0) return;

    // Validate all edited rows before sending
    const newErrors: Record<string, string> = {};
    const entries: MarkEntryInputRow[] = [];
    const rowByUid = new Map(students.map((s) => [s.studentUid, s]));

    for (const [studentUid, rawVal] of Object.entries(draftInputs)) {
      const check = validateObtainedMark(rawVal, quiz.totalMarks);
      if (!check.ok) {
        newErrors[studentUid] = check.error;
      } else {
        const row = rowByUid.get(studentUid);
        entries.push({
          studentUid,
          obtainedMarks: check.value,
          expectedVersion: row?.version,
          forceOverwrite,
        });
      }
    }

    if (Object.keys(newErrors).length > 0) {
      setDraftErrors(newErrors);
      setBannerError('Please fix the highlighted mark validation errors before saving.');
      return;
    }

    setIsSavingMarks(true);
    setBannerError(null);
    setBannerSuccess(null);

    try {
      const result = await saveTeacherQuizMarks(quiz.id, entries);
      setQuiz(result.quiz);
      setStudents(result.students);
      setDraftInputs({});
      setDraftErrors({});
      setMarkConflicts([]);
      onQuizUpdatedRef.current?.(result.quiz);
      setBannerSuccess(
        `Saved ${result.savedCount} student ${result.savedCount === 1 ? 'mark' : 'marks'} to Firestore.`
      );
    } catch (err: any) {
      if (err instanceof QuizApiError && err.status === 409 && err.conflicts?.length) {
        setMarkConflicts(err.conflicts);
        if (err.latestStudents && err.latestStudents.length > 0) {
          setStudents(err.latestStudents as QuizStudentResult[]);
        }
        setBannerError(
          'Some student rows were updated recently (likely by the assigned assistant). Review conflicts below or confirm your override.'
        );
      } else {
        setBannerError(err?.message || 'Failed to save marks.');
      }
    } finally {
      setIsSavingMarks(false);
    }
  };

  const handleRefreshRoster = async () => {
    if (!quiz || !isEditable || isRefreshingRoster) return;
    setIsRefreshingRoster(true);
    setBannerError(null);
    setBannerSuccess(null);
    try {
      const res = await refreshQuizRoster(quiz.id);
      setQuiz(res.quiz);
      setStudents(res.students);
      onQuizUpdatedRef.current?.(res.quiz);
      setBannerSuccess(
        res.addedCount > 0
          ? `Added ${res.addedCount} newly enrolled ${res.addedCount === 1 ? 'student' : 'students'} to the quiz roster.`
          : 'Quiz roster is already up to date with all active enrolled students.'
      );
    } catch (err: any) {
      setBannerError(err?.message || 'Failed to refresh quiz roster.');
    } finally {
      setIsRefreshingRoster(false);
    }
  };

  const openEditDraftModal = () => {
    if (!quiz || !isEditable) return;
    setEditQuizName(quiz.quizName);
    setEditQuizNumber(quiz.quizNumber !== null ? String(quiz.quizNumber) : '');
    setEditQuestionCount(quiz.questionCount !== null ? String(quiz.questionCount) : '');
    setEditTotalMarks(formatQuizMark(quiz.totalMarks));
    setEditQuizDate(quiz.quizDate);
    setEditError(null);
    setShowEditModal(true);
  };

  const handleSaveEditDraft = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!quiz || isSavingEdit) return;
    const validation = validateQuizDraftInput({
      quizName: editQuizName,
      quizNumber: editQuizNumber,
      questionCount: editQuestionCount,
      totalMarks: editTotalMarks,
      quizDate: editQuizDate,
    });
    if (!validation.ok) {
      setEditError(validation.error);
      return;
    }

    setIsSavingEdit(true);
    setEditError(null);
    try {
      const res = await updateQuizDraft(quiz.id, validation.value);
      setQuiz(res.quiz);
      onQuizUpdatedRef.current?.(res.quiz);
      setShowEditModal(false);
      setBannerSuccess('Quiz details updated successfully.');
    } catch (err: any) {
      setEditError(err?.message || 'Failed to update quiz details.');
    } finally {
      setIsSavingEdit(false);
    }
  };

  const handleConfirmAssignAssistant = async () => {
    if (!quiz || !selectedCandidate || isAssigningAssistant) return;
    setIsAssigningAssistant(true);
    setBannerError(null);
    setBannerSuccess(null);
    try {
      const res = await assignQuizMarkEntryAssistant(quiz.id, {
        helperUid: selectedCandidate.studentUid,
        expiryHours,
        replaceExisting: hasActiveAssistant || isReplacingAssistant,
      });
      setQuiz(res.quiz);
      setActiveTask(res.task);
      setSelectedCandidate(null);
      setIsReplacingAssistant(false);
      onQuizUpdatedRef.current?.(res.quiz);
      setBannerSuccess(
        `Assigned temporary mark-entry access to ${res.task.helperName} (${res.task.helperRollNumber}) for ${expiryHours} hours. They can now access "Manage Quiz" in their Student Portal menu.`
      );
    } catch (err: any) {
      setBannerError(err?.message || 'Failed to assign student assistant.');
    } finally {
      setIsAssigningAssistant(false);
    }
  };

  const handleRevokeAssistant = async () => {
    if (!quiz || isRevokingAssistant) return;
    setIsRevokingAssistant(true);
    setBannerError(null);
    setBannerSuccess(null);
    try {
      const res = await revokeQuizMarkEntryTask(quiz.id, 'Revoked by teacher from Quiz Workspace.');
      setQuiz(res.quiz);
      setActiveTask(res.task);
      setShowRevokeConfirm(false);
      onQuizUpdatedRef.current?.(res.quiz);
      setBannerSuccess(
        'Temporary assistant access has been revoked immediately. All marks saved so far are preserved.'
      );
    } catch (err: any) {
      setBannerError(err?.message || 'Failed to revoke assistant access.');
    } finally {
      setIsRevokingAssistant(false);
    }
  };

  const handleFinalizeQuiz = async () => {
    if (!quiz || isFinalizing) return;
    if (unsavedEntriesCount > 0) {
      setBannerError('Please save or discard your unsaved draft marks before finalizing.');
      setShowFinalizeModal(false);
      return;
    }
    if (summary.blankCount > 0 && !confirmAutoZeroChecked) {
      return;
    }

    setIsFinalizing(true);
    setBannerError(null);
    setBannerSuccess(null);
    try {
      const res = await finalizeQuizResults(quiz.id, summary.blankCount > 0 ? confirmAutoZeroChecked : true);
      setQuiz(res.quiz);
      setStudents(res.students);
      setActiveTask(null);
      setShowFinalizeModal(false);
      setConfirmAutoZeroChecked(false);
      onQuizUpdatedRef.current?.(res.quiz);
      setBannerSuccess(
        res.autoZeroedCount > 0
          ? `Quiz finalized (Revision #${res.quiz.resultRevision}). ${res.autoZeroedCount} remaining blank ${
              res.autoZeroedCount === 1 ? 'mark was' : 'marks were'
            } automatically recorded as 0. Official PDF and Result Image exports are now ready.`
          : `Quiz finalized (Revision #${res.quiz.resultRevision}). Official PDF and Result Image exports are now ready.`
      );
    } catch (err: any) {
      setBannerError(err?.message || 'Failed to finalize quiz.');
      setShowFinalizeModal(false);
    } finally {
      setIsFinalizing(false);
    }
  };

  const handleReopenQuiz = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!quiz || isReopening) return;
    const cleanReason = reopenReason.trim();
    if (cleanReason.length < 3) {
      setBannerError('Please provide a brief reason for reopening this finalized quiz.');
      return;
    }

    setIsReopening(true);
    setBannerError(null);
    setBannerSuccess(null);
    try {
      const res = await reopenFinalizedQuiz(quiz.id, cleanReason);
      setQuiz(res.quiz);
      setShowReopenModal(false);
      setReopenReason('');
      onQuizUpdatedRef.current?.(res.quiz);
      setBannerSuccess(
        'Quiz reopened for controlled edits. Existing marks and prior finalization history have been preserved.'
      );
      setActivePanel('marks');
    } catch (err: any) {
      setBannerError(err?.message || 'Failed to reopen finalized quiz.');
    } finally {
      setIsReopening(false);
    }
  };

  const handleExportPDF = async () => {
    if (!quiz || !isFinalized || isExportingPdf) return;
    setIsExportingPdf(true);
    setBannerError(null);
    try {
      const finalizedData = await fetchFinalizedQuizResults(quiz.id);
      const pdfResult = downloadQuizResultPDF({
        quiz: finalizedData.quiz,
        students: finalizedData.students,
        summary: finalizedData.summary,
      });
      await recordQuizExportAudit(quiz.id, 'pdf');
      setBannerSuccess(
        `Downloaded official PDF (${pdfResult.filename}, ${pdfResult.pageCount} ${
          pdfResult.pageCount === 1 ? 'page' : 'pages'
        }, Revision #${pdfResult.revision}).`
      );
    } catch (err: any) {
      setBannerError(err?.message || 'Failed to export official PDF.');
    } finally {
      setIsExportingPdf(false);
    }
  };

  const handleExportImages = async () => {
    if (!quiz || !isFinalized || isExportingImage) return;
    setIsExportingImage(true);
    setBannerError(null);
    try {
      const finalizedData = await fetchFinalizedQuizResults(quiz.id);
      const pages = await downloadQuizResultImages({
        quiz: finalizedData.quiz,
        students: finalizedData.students,
        summary: finalizedData.summary,
      });
      await recordQuizExportAudit(quiz.id, 'png');
      setBannerSuccess(
        pages.length > 1
          ? `Downloaded ${pages.length} paginated high-resolution PNG result sheets (Revision #${finalizedData.revision}).`
          : `Downloaded high-resolution PNG result sheet (${pages[0]?.filename || 'result.png'}, Revision #${finalizedData.revision}).`
      );
    } catch (err: any) {
      setBannerError(err?.message || 'Failed to export result sheet image.');
    } finally {
      setIsExportingImage(false);
    }
  };

  if (isLoading) {
    return (
      <div className="bg-[#FFFDF9] border border-[#E6D8C7] rounded-3xl p-8 text-center space-y-3 shadow-xs">
        <RefreshCw className="w-6 h-6 text-[#493222] animate-spin mx-auto" />
        <p className="text-xs font-semibold text-[#806A56]">
          Loading quiz roster and assessment records...
        </p>
      </div>
    );
  }

  if (loadError || !quiz) {
    return (
      <div className="bg-[#FFFDF9] border border-[#E6D8C7] rounded-3xl p-6 space-y-4 shadow-xs">
        <div className="flex items-center gap-2.5 text-[#C84B31]">
          <AlertCircle className="w-5 h-5 shrink-0" />
          <h3 className="text-sm font-bold">Unable to Open Quiz</h3>
        </div>
        <p className="text-xs text-[#493222]">{loadError || 'Quiz record not found.'}</p>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={onBack}
            className="min-h-[44px] px-4 py-2 bg-[#493222] text-[#FFF9F1] rounded-xl text-xs font-bold cursor-pointer flex items-center gap-2"
          >
            <ArrowLeft className="w-4 h-4" />
            <span>Back to My Quizzes</span>
          </button>
          <button
            type="button"
            onClick={() => void loadQuizDetail()}
            className="min-h-[44px] px-4 py-2 bg-white border border-[#E6D8C7] text-[#38271C] rounded-xl text-xs font-bold cursor-pointer"
          >
            Retry
          </button>
        </div>
      </div>
    );
  }

  const statusPill = getStatusPillStyle(quiz.status);

  return (
    <div className="space-y-4">
      {/* Top Back Bar & Quiz Header */}
      <div className="bg-[#FFFDF9] border border-[#E6D8C7] rounded-3xl p-4 sm:p-5 shadow-xs space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <button
            type="button"
            onClick={onBack}
            className="min-h-[40px] px-3 py-1.5 bg-[#FFF9F1] hover:bg-[#EFE3D3] border border-[#E6D8C7] text-[#38271C] rounded-xl text-xs font-bold flex items-center gap-1.5 transition-colors cursor-pointer"
          >
            <ArrowLeft className="w-4 h-4" />
            <span>My Quizzes</span>
          </button>

          <div className="flex flex-wrap items-center gap-2">
            {isEditable && (
              <>
                <button
                  type="button"
                  onClick={openEditDraftModal}
                  className="min-h-[40px] px-3 py-1.5 bg-white hover:bg-[#F8F0E5] border border-[#E6D8C7] text-[#38271C] rounded-xl text-xs font-bold flex items-center gap-1.5 cursor-pointer"
                >
                  <Edit3 className="w-3.5 h-3.5" />
                  <span>Edit Details</span>
                </button>
                <button
                  type="button"
                  onClick={() => void handleRefreshRoster()}
                  disabled={isRefreshingRoster}
                  className="min-h-[40px] px-3 py-1.5 bg-white hover:bg-[#F8F0E5] border border-[#E6D8C7] text-[#38271C] rounded-xl text-xs font-bold flex items-center gap-1.5 cursor-pointer disabled:opacity-60"
                  title="Sync any newly approved students in this section"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${isRefreshingRoster ? 'animate-spin' : ''}`} />
                  <span>Refresh Roster</span>
                </button>
              </>
            )}

            {isFinalized && (
              <button
                type="button"
                onClick={() => {
                  setReopenReason('');
                  setShowReopenModal(true);
                }}
                className="min-h-[40px] px-3 py-1.5 bg-white hover:bg-[#FDE8E4]/60 border border-[#E6D8C7] text-[#493222] rounded-xl text-xs font-bold flex items-center gap-1.5 cursor-pointer"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                <span>Reopen Quiz</span>
              </button>
            )}
          </div>
        </div>

        <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
          <div className="space-y-1 min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              {quiz.quizNumber !== null && (
                <span className="px-2 py-0.5 bg-[#493222] text-[#FFF9F1] rounded-md text-[10px] font-bold">
                  Quiz #{quiz.quizNumber}
                </span>
              )}
              <span
                className={`px-2.5 py-0.5 border rounded-md text-[10px] font-bold ${statusPill.cls}`}
              >
                {statusPill.label}
                {isFinalized && quiz.resultRevision > 0 ? ` · Rev #${quiz.resultRevision}` : ''}
              </span>
              {hasActiveAssistant && activeTask && (
                <span className="px-2 py-0.5 bg-amber-50 text-amber-900 border border-amber-200 rounded-md text-[10px] font-bold flex items-center gap-1">
                  <UserCheck className="w-3 h-3" />
                  <span>Assistant: {activeTask.helperName}</span>
                </span>
              )}
            </div>

            <h1 className="text-lg sm:text-xl font-bold text-[#38271C] font-serif leading-snug">
              {quiz.quizName}
            </h1>
            <p className="text-xs text-[#806A56] font-medium">
              {quiz.subjectName}
              {quiz.subjectCode ? ` (${quiz.subjectCode})` : ''} · {quiz.assignedClass}
              {quiz.academicSession ? ` · ${quiz.academicSession}` : ''}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0 text-xs">
            <div className="px-3 py-2 bg-[#F8F0E5] border border-[#E6D8C7] rounded-xl text-center">
              <span className="text-[10px] font-bold uppercase text-[#806A56] block">Total Marks</span>
              <span className="text-sm font-extrabold text-[#38271C]">
                {formatQuizMark(quiz.totalMarks)}
              </span>
            </div>
            {quiz.questionCount !== null && (
              <div className="px-3 py-2 bg-[#F8F0E5] border border-[#E6D8C7] rounded-xl text-center">
                <span className="text-[10px] font-bold uppercase text-[#806A56] block">Questions</span>
                <span className="text-sm font-extrabold text-[#38271C]">{quiz.questionCount}</span>
              </div>
            )}
            <div className="px-3 py-2 bg-[#F8F0E5] border border-[#E6D8C7] rounded-xl text-center">
              <span className="text-[10px] font-bold uppercase text-[#806A56] block">Quiz Date</span>
              <span className="text-xs font-bold text-[#38271C]">{quiz.quizDate}</span>
            </div>
          </div>
        </div>

        {/* Progress Strip */}
        <div className="pt-2 border-t border-[#E6D8C7]/70 space-y-1.5">
          <div className="flex items-center justify-between text-[11px] font-semibold">
            <span className="text-[#493222]">
              Marks Progress: {summary.enteredCount + summary.autoZeroCount} / {summary.totalStudents} recorded
            </span>
            <span className="text-[#806A56]">
              {summary.blankCount} remaining blank
            </span>
          </div>
          <div className="h-2 bg-[#EFE3D3] rounded-full overflow-hidden">
            <div
              className="h-full bg-[#668064] transition-all duration-300"
              style={{
                width:
                  summary.totalStudents > 0
                    ? `${Math.min(
                        100,
                        Math.round(
                          ((summary.enteredCount + summary.autoZeroCount) / summary.totalStudents) *
                            100
                        )
                      )}%`
                    : '0%',
              }}
            />
          </div>
        </div>

        {/* Workspace Sub-Navigation */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 pt-1">
          {(
            [
              { id: 'marks', label: 'Marks Entry', icon: ClipboardCheck },
              { id: 'assistant', label: 'Student Assistant', icon: UserPlus },
              {
                id: 'review',
                label: isFinalized ? 'Results & Export' : 'Review & Finalize',
                icon: isFinalized ? Download : ShieldCheck,
              },
              { id: 'audit', label: 'Audit History', icon: History },
            ] as Array<{ id: QuizWorkspacePanel; label: string; icon: any }>
          ).map((tab) => {
            const Icon = tab.icon;
            const active = activePanel === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setActivePanel(tab.id)}
                className={`min-h-[42px] px-3 py-2 rounded-xl text-xs font-bold flex items-center justify-center gap-1.5 border transition-colors cursor-pointer ${
                  active
                    ? 'bg-[#493222] text-[#FFF9F1] border-[#493222] shadow-2xs'
                    : 'bg-[#FFF9F1] text-[#38271C] border-[#E6D8C7] hover:bg-[#EFE3D3]'
                }`}
              >
                <Icon className="w-3.5 h-3.5 shrink-0" />
                <span className="truncate">{tab.label}</span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Feedback Banners */}
      {bannerSuccess && (
        <div
          role="status"
          className="p-3.5 bg-[#EAF2E9] border border-[#668064]/40 text-[#344E32] rounded-2xl text-xs font-semibold flex items-start justify-between gap-2"
        >
          <div className="flex items-start gap-2">
            <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5 text-[#4E6B4B]" />
            <span>{bannerSuccess}</span>
          </div>
          <button
            type="button"
            onClick={() => setBannerSuccess(null)}
            className="text-[#4E6B4B] hover:text-[#38271C] cursor-pointer"
            aria-label="Dismiss message"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {bannerError && (
        <div
          role="alert"
          className="p-3.5 bg-[#FDE8E4] border border-[#C84B31]/40 text-[#8F2F1B] rounded-2xl text-xs font-semibold flex items-start justify-between gap-2"
        >
          <div className="flex items-start gap-2">
            <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-[#C84B31]" />
            <span>{bannerError}</span>
          </div>
          <button
            type="button"
            onClick={() => setBannerError(null)}
            className="text-[#C84B31] hover:text-[#38271C] cursor-pointer"
            aria-label="Dismiss error"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* ===================================================================== */}
      {/* PANEL 1: MARKS ENTRY                                                  */}
      {/* ===================================================================== */}
      {activePanel === 'marks' && (
        <div className="bg-[#FFFDF9] border border-[#E6D8C7] rounded-3xl p-4 sm:p-5 shadow-xs space-y-4">
          {isFinalized && (
            <div className="p-3.5 bg-[#EAF2E9] border border-[#668064]/35 rounded-2xl flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 text-xs">
              <div className="flex items-start gap-2 text-[#344E32]">
                <Lock className="w-4 h-4 shrink-0 mt-0.5" />
                <div>
                  <span className="font-bold block">
                    Finalized Official Results (Revision #{quiz.resultRevision})
                  </span>
                  <span>
                    Marks are locked. Switch to &quot;Results &amp; Export&quot; to download the official PDF or Result Image, or reopen the quiz for audited edits.
                  </span>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setActivePanel('review')}
                className="min-h-[38px] px-3.5 py-1.5 bg-[#493222] text-[#FFF9F1] rounded-xl text-xs font-bold shrink-0 cursor-pointer"
              >
                Open Exports
              </button>
            </div>
          )}

          {/* Conflict Resolution Banner */}
          {markConflicts.length > 0 && (
            <div className="p-4 bg-amber-50 border border-amber-300 rounded-2xl space-y-3 text-xs">
              <div className="flex items-start gap-2 text-amber-950">
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-amber-700" />
                <div className="space-y-1">
                  <span className="font-bold block">
                    Concurrent Edit Detected ({markConflicts.length}{' '}
                    {markConflicts.length === 1 ? 'row' : 'rows'})
                  </span>
                  <p className="text-amber-900">
                    The latest saved values are shown below. You can discard your conflicting inputs to accept the latest marks, or confirm your authoritative Teacher Override.
                  </p>
                </div>
              </div>
              <ul className="space-y-1 pl-6 list-disc text-amber-950">
                {markConflicts.map((c) => (
                  <li key={c.studentUid}>
                    <strong>{c.studentName}</strong>: Current saved mark is{' '}
                    <strong>{formatQuizMark(c.currentMarks)}</strong> ({c.currentEntrySource}).
                  </li>
                ))}
              </ul>
              <div className="flex flex-wrap items-center gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => {
                    setDraftInputs({});
                    setDraftErrors({});
                    setMarkConflicts([]);
                    void loadQuizDetail(true);
                  }}
                  className="min-h-[38px] px-3.5 py-1.5 bg-white border border-amber-300 text-amber-950 rounded-xl font-bold cursor-pointer"
                >
                  Refresh Latest &amp; Discard Draft
                </button>
                <button
                  type="button"
                  onClick={() => void handleSaveTeacherMarks(true)}
                  disabled={isSavingMarks}
                  className="min-h-[38px] px-3.5 py-1.5 bg-[#493222] text-[#FFF9F1] rounded-xl font-bold cursor-pointer disabled:opacity-60"
                >
                  Confirm Teacher Override
                </button>
              </div>
            </div>
          )}

          {/* Search & Filter Row */}
          <div className="space-y-2.5">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
              <div className="relative flex-1">
                <Search className="w-4 h-4 text-[#806A56] absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={rowSearch}
                  onChange={(e) => setRowSearch(e.target.value)}
                  placeholder="Search student by name or roll number..."
                  className="w-full min-h-[42px] pl-9 pr-3 py-2 bg-[#FFF9F1] border border-[#E6D8C7] rounded-xl text-xs text-[#38271C] placeholder:text-[#806A56] focus:outline-none focus:border-[#493222]"
                />
              </div>

              {/* Optional All / Boys / Girls Segmented Filter */}
              <div
                className="inline-flex items-center gap-1 p-1 bg-[#F8F0E5] border border-[#E6D8C7] rounded-xl self-start sm:self-auto shrink-0"
                role="group"
                aria-label="Filter quiz students by gender"
              >
                {(
                  [
                    { id: 'all', label: 'All', count: students.length },
                    { id: 'male', label: 'Boys', count: studentGenderCounts.male },
                    { id: 'female', label: 'Girls', count: studentGenderCounts.female },
                  ] as const
                ).map((opt) => {
                  const active = rowGenderFilter === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => setRowGenderFilter(opt.id)}
                      className={`min-h-[34px] px-2.5 py-1 rounded-lg text-[11px] font-bold transition-colors cursor-pointer inline-flex items-center gap-1.5 ${
                        active
                          ? 'bg-[#493222] text-[#FFF9F1] shadow-2xs'
                          : 'text-[#493222] hover:bg-[#EFE3D3]'
                      }`}
                    >
                      {opt.id === 'male' && <StudentGenderIcon gender="male" size="xs" />}
                      {opt.id === 'female' && <StudentGenderIcon gender="female" size="xs" />}
                      <span>{opt.label}</span>
                      <span
                        className={`text-[10px] font-mono tabular-nums px-1 py-0.2 rounded ${
                          active
                            ? 'bg-amber-400 text-[#38271C]'
                            : 'bg-white text-[#806A56] border border-[#E6D8C7]'
                        }`}
                      >
                        {opt.count}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="flex items-center gap-1.5 overflow-x-auto">
              {(
                [
                  { id: 'all', label: `All (${students.length})` },
                  { id: 'blank', label: `Blank (${summary.blankCount})` },
                  { id: 'entered', label: `Entered (${summary.enteredCount + summary.autoZeroCount})` },
                  { id: 'zero', label: `Zero (${summary.totalZeroCount})` },
                ] as const
              ).map((f) => (
                <button
                  key={f.id}
                  type="button"
                  onClick={() => setRowFilter(f.id)}
                  className={`min-h-[36px] px-2.5 py-1 rounded-lg text-[11px] font-bold border whitespace-nowrap cursor-pointer font-mono tabular-nums ${
                    rowFilter === f.id
                      ? 'bg-[#493222] text-[#FFF9F1] border-[#493222]'
                      : 'bg-white text-[#493222] border-[#E6D8C7] hover:bg-[#F8F0E5]'
                  }`}
                >
                  {f.label}
                </button>
              ))}
            </div>
          </div>

          {/* Empty Roster State */}
          {students.length === 0 ? (
            <div className="p-8 bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl text-center space-y-2">
              <Users className="w-8 h-8 text-[#806A56] mx-auto" />
              <h3 className="text-sm font-bold text-[#38271C]">No Enrolled Students Found</h3>
              <p className="text-xs text-[#806A56] max-w-md mx-auto">
                No approved students are currently enrolled in {quiz.assignedClass}. Once students are approved in this section, click &quot;Refresh Roster&quot; to add them.
              </p>
            </div>
          ) : (
            <div className="overflow-x-auto border border-[#E6D8C7] rounded-2xl">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="bg-[#F8F0E5] border-b border-[#E6D8C7] text-[10px] font-extrabold uppercase tracking-wider text-[#806A56]">
                    <th className="py-2.5 px-3 w-12">S.No</th>
                    <th className="py-2.5 px-3">Roll / Reg. No.</th>
                    <th className="py-2.5 px-3">Student Name</th>
                    <th className="py-2.5 px-3 w-32">
                      Marks / {formatQuizMark(quiz.totalMarks)}
                    </th>
                    <th className="py-2.5 px-3">Status &amp; Source</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#E6D8C7]/70 text-xs">
                  {filteredStudents.map((row, idx) => {
                    const inputVal = getDisplayInputValue(row);
                    const rowErr = draftErrors[row.studentUid];
                    const isDirty = Object.prototype.hasOwnProperty.call(
                      draftInputs,
                      row.studentUid
                    );
                    const statusBadge =
                      row.entryStatus === 'auto_zero'
                        ? {
                            label: 'Auto-Zero',
                            cls: 'bg-[#FDE8E4] text-[#A73B24] border-[#C84B31]/30',
                          }
                        : row.entryStatus === 'entered'
                        ? {
                            label: row.obtainedMarks === 0 ? 'Entered (0)' : 'Entered',
                            cls: 'bg-[#EAF2E9] text-[#4E6B4B] border-[#668064]/30',
                          }
                        : {
                            label: 'Not Entered',
                            cls: 'bg-[#F8F0E5] text-[#806A56] border-[#E6D8C7]',
                          };

                    const sourceLabel =
                      row.entrySource === 'teacher'
                        ? 'Teacher'
                        : row.entrySource === 'assistant'
                        ? 'Assistant'
                        : row.entrySource === 'system_finalization'
                        ? 'System'
                        : '—';

                    return (
                      <tr
                        key={row.studentUid}
                        className={`${
                          isDirty ? 'bg-amber-50/50' : idx % 2 === 0 ? 'bg-white' : 'bg-[#FFFDF9]'
                        }`}
                      >
                        <td className="py-2.5 px-3 font-mono text-[11px] text-[#806A56]">
                          {idx + 1}
                        </td>
                        <td className="py-2.5 px-3 font-mono font-bold text-[#38271C] whitespace-nowrap">
                          {row.rollNumberSnapshot || '—'}
                        </td>
                        <td className="py-2.5 px-3 font-semibold text-[#38271C]">
                          <div className="inline-flex items-center gap-1.5">
                            <span>{row.studentNameSnapshot}</span>
                            <StudentGenderIcon gender={resolveQuizRowGender(row)} size="sm" />
                          </div>
                        </td>
                        <td className="py-2 px-3">
                          {isEditable ? (
                            <div className="space-y-1">
                              <input
                                type="text"
                                inputMode="decimal"
                                value={inputVal}
                                onChange={(e) => handleMarkChange(row, e.target.value)}
                                placeholder="Blank"
                                aria-label={`Marks for ${row.studentNameSnapshot}`}
                                className={`w-24 min-h-[38px] px-2.5 py-1.5 rounded-lg border text-xs font-mono font-bold text-right focus:outline-none ${
                                  rowErr
                                    ? 'border-[#C84B31] bg-[#FDE8E4]/40 text-[#8F2F1B]'
                                    : isDirty
                                    ? 'border-[#493222] bg-white text-[#38271C]'
                                    : 'border-[#D8C7B4] bg-[#FFF9F1] text-[#38271C] focus:border-[#493222]'
                                }`}
                              />
                              {rowErr && (
                                <span className="text-[10px] font-semibold text-[#C84B31] block leading-tight">
                                  {rowErr}
                                </span>
                              )}
                            </div>
                          ) : (
                            <div className="font-mono font-bold text-[#38271C]">
                              {formatQuizMark(row.obtainedMarks)}{' '}
                              <span className="text-[10px] font-normal text-[#806A56]">
                                ({formatPercentageDisplay(row.obtainedMarks, quiz.totalMarks)})
                              </span>
                            </div>
                          )}
                        </td>
                        <td className="py-2.5 px-3">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span
                              className={`px-2 py-0.5 border rounded-md text-[10px] font-bold ${statusBadge.cls}`}
                            >
                              {statusBadge.label}
                            </span>
                            {sourceLabel !== '—' && (
                              <span className="text-[10px] font-semibold text-[#806A56]">
                                by {sourceLabel}
                              </span>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          {/* Save Draft Sticky Action Bar */}
          {isEditable && (
            <div className="pt-2 border-t border-[#E6D8C7] flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
              <div className="text-xs text-[#806A56] font-medium">
                {unsavedEntriesCount > 0 ? (
                  <span className="font-bold text-[#493222]">
                    {unsavedEntriesCount} unsaved {unsavedEntriesCount === 1 ? 'change' : 'changes'} ready to save.
                  </span>
                ) : (
                  <span>
                    Leave a cell blank for &quot;Not Entered&quot;; enter <strong>0</strong> for an explicit zero score.
                  </span>
                )}
              </div>

              <div className="flex items-center gap-2">
                {unsavedEntriesCount > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      setDraftInputs({});
                      setDraftErrors({});
                      setMarkConflicts([]);
                    }}
                    className="min-h-[42px] px-3.5 py-2 bg-white border border-[#E6D8C7] text-[#38271C] rounded-xl text-xs font-bold cursor-pointer"
                  >
                    Discard
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => void handleSaveTeacherMarks(false)}
                  disabled={unsavedEntriesCount === 0 || hasDraftValidationErrors || isSavingMarks}
                  className="min-h-[42px] px-4 py-2 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] rounded-xl text-xs font-bold flex items-center gap-2 transition-colors cursor-pointer disabled:opacity-50"
                >
                  <Save className="w-4 h-4" />
                  <span>{isSavingMarks ? 'Saving Draft…' : 'Save Draft'}</span>
                </button>
                <button
                  type="button"
                  onClick={() => setActivePanel('review')}
                  className="min-h-[42px] px-3.5 py-2 bg-[#668064] hover:bg-[#526950] text-white rounded-xl text-xs font-bold flex items-center gap-1.5 cursor-pointer"
                >
                  <ShieldCheck className="w-4 h-4" />
                  <span>Review &amp; Finalize</span>
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* ===================================================================== */}
      {/* PANEL 2: TEMPORARY STUDENT ASSISTANT                                  */}
      {/* ===================================================================== */}
      {activePanel === 'assistant' && (
        <div className="bg-[#FFFDF9] border border-[#E6D8C7] rounded-3xl p-4 sm:p-5 shadow-xs space-y-4">
          <div className="space-y-1">
            <h2 className="text-base font-bold text-[#38271C]">
              Temporary Student Mark-Entry Assistant
            </h2>
            <p className="text-xs text-[#806A56] leading-relaxed">
              Optionally delegate temporary marks entry for this quiz to{' '}
              <strong>any enrolled Male or Female student</strong> of{' '}
              <strong>{quiz.assignedClass}</strong> (ordinary student, CR, or GR). Delegation does{' '}
              <strong>not</strong> grant permanent roles or representative privileges, protects teacher-entered marks, and expires automatically upon submission, revocation, timeout, or finalization.
            </p>
          </div>

          {isFinalized ? (
            <div className="p-4 bg-[#F8F0E5] border border-[#E6D8C7] rounded-2xl text-xs text-[#493222]">
              This quiz is finalized. Assistant delegation is disabled while results are locked.
            </div>
          ) : (
            <>
              {/* Active Assistant Card */}
              {hasActiveAssistant && activeTask && (
                <div className="p-4 bg-[#FFF9F1] border border-[#D8C7B4] rounded-2xl space-y-3">
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                    <div className="flex items-center gap-2.5">
                      <div className="w-10 h-10 rounded-xl bg-[#493222] text-[#FFF9F1] flex items-center justify-center shrink-0">
                        <UserCheck className="w-5 h-5 text-amber-300" />
                      </div>
                      <div>
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span className="text-sm font-bold text-[#38271C]">
                            {activeTask.helperName}
                          </span>
                          <StudentGenderIcon
                            gender={
                              activeTask.helperGender ||
                              rosterGenderByKey.get(`uid:${activeTask.helperUid}`) ||
                              rosterGenderByKey.get(`roll:${(activeTask.helperRollNumber || '').trim().toLowerCase()}`)
                            }
                            size="sm"
                          />
                          {activeTask.helperIsCR && (
                            <span className="px-1.5 py-0.5 bg-[#493222] text-[#FFF9F1] text-[9px] font-bold rounded-sm">
                              CR
                            </span>
                          )}
                          {activeTask.helperIsGR && (
                            <span className="px-1.5 py-0.5 bg-pink-700 text-white text-[9px] font-bold rounded-sm">
                              GR
                            </span>
                          )}
                          <span className="px-2 py-0.5 bg-[#EAF2E9] text-[#4E6B4B] border border-[#668064]/30 text-[10px] font-bold rounded-md capitalize">
                            {activeTask.status.replace('_', ' ')}
                          </span>
                        </div>
                        <p className="text-xs font-mono text-[#806A56]">
                          Roll No: {activeTask.helperRollNumber || '—'} · Expires{' '}
                          {formatDateTime(activeTask.expiresAt)}
                        </p>
                      </div>
                    </div>

                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => setIsReplacingAssistant((prev) => !prev)}
                        className="min-h-[38px] px-3 py-1.5 bg-white border border-[#E6D8C7] text-[#38271C] hover:bg-[#F8F0E5] rounded-xl text-xs font-bold cursor-pointer"
                      >
                        {isReplacingAssistant ? 'Cancel Replace' : 'Replace Assistant'}
                      </button>
                      <button
                        type="button"
                        onClick={() => setShowRevokeConfirm(true)}
                        className="min-h-[38px] px-3 py-1.5 bg-[#FDE8E4] border border-[#C84B31]/30 text-[#A73B24] hover:bg-[#C84B31] hover:text-white rounded-xl text-xs font-bold flex items-center gap-1.5 transition-colors cursor-pointer"
                      >
                        <UserX className="w-3.5 h-3.5" />
                        <span>Revoke Access</span>
                      </button>
                    </div>
                  </div>
                </div>
              )}

              {/* Previous Submitted / Revoked / Expired Task Notice */}
              {!hasActiveAssistant && activeTask && (
                <div className="p-3.5 bg-[#F8F0E5] border border-[#E6D8C7] rounded-2xl text-xs text-[#493222] flex items-center gap-2">
                  <Clock className="w-4 h-4 text-[#806A56] shrink-0" />
                  <span>
                    Last assistant task ({activeTask.helperName}) ended with status{' '}
                    <strong className="capitalize">{activeTask.status}</strong>. You may review and finalize directly or assign a new assistant below.
                  </span>
                </div>
              )}

              {/* Eligible Section Students Picker */}
              {(!hasActiveAssistant || isReplacingAssistant) && (
                <div className="space-y-3 pt-1">
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                    <div className="relative flex-1">
                      <Search className="w-4 h-4 text-[#806A56] absolute left-3 top-1/2 -translate-y-1/2" />
                      <input
                        type="text"
                        value={candidateSearch}
                        onChange={(e) => setCandidateSearch(e.target.value)}
                        placeholder={`Search any Male or Female student in ${quiz.assignedClass} by name or roll number...`}
                        className="w-full min-h-[42px] pl-9 pr-3 py-2 bg-[#FFF9F1] border border-[#E6D8C7] rounded-xl text-xs text-[#38271C] placeholder:text-[#806A56] focus:outline-none focus:border-[#493222]"
                      />
                    </div>
                    <div className="flex items-center gap-2 flex-wrap">
                      <div
                        className="inline-flex items-center gap-1 p-1 bg-[#F8F0E5] border border-[#E6D8C7] rounded-xl"
                        role="group"
                        aria-label="Filter assistant candidates by gender"
                      >
                        {(
                          [
                            { id: 'all', label: 'All', count: candidates.length },
                            { id: 'male', label: 'Boys', count: candidateGenderCounts.male },
                            { id: 'female', label: 'Girls', count: candidateGenderCounts.female },
                          ] as const
                        ).map((opt) => {
                          const active = candidateGenderFilter === opt.id;
                          return (
                            <button
                              key={opt.id}
                              type="button"
                              onClick={() => setCandidateGenderFilter(opt.id)}
                              className={`min-h-[34px] px-2 py-1 rounded-lg text-[11px] font-bold transition-colors cursor-pointer inline-flex items-center gap-1 ${
                                active
                                  ? 'bg-[#493222] text-[#FFF9F1]'
                                  : 'text-[#493222] hover:bg-[#EFE3D3]'
                              }`}
                            >
                              {opt.id === 'male' && <StudentGenderIcon gender="male" size="xs" />}
                              {opt.id === 'female' && <StudentGenderIcon gender="female" size="xs" />}
                              <span>{opt.label}</span>
                              <span className="text-[10px] font-mono tabular-nums opacity-80">
                                ({opt.count})
                              </span>
                            </button>
                          );
                        })}
                      </div>
                      <button
                        type="button"
                        onClick={() => void loadCandidates()}
                        disabled={isLoadingCandidates}
                        className="min-h-[42px] px-3 py-2 bg-white border border-[#E6D8C7] text-[#38271C] rounded-xl text-xs font-bold flex items-center gap-1.5 cursor-pointer"
                      >
                        <RefreshCw className={`w-3.5 h-3.5 ${isLoadingCandidates ? 'animate-spin' : ''}`} />
                        <span>Refresh List</span>
                      </button>
                    </div>
                  </div>

                  {isLoadingCandidates ? (
                    <div className="p-6 text-center text-xs text-[#806A56]">
                      Loading eligible enrolled students...
                    </div>
                  ) : filteredCandidates.length === 0 ? (
                    <div className="p-6 bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl text-center text-xs text-[#806A56]">
                      No eligible enrolled students matched your search in {quiz.assignedClass}.
                    </div>
                  ) : (
                    <div className="max-h-72 overflow-y-auto divide-y divide-[#E6D8C7]/70 border border-[#E6D8C7] rounded-2xl bg-white">
                      {filteredCandidates.map((cand) => (
                        <div
                          key={cand.studentUid}
                          className="p-3 flex items-center justify-between gap-3 hover:bg-[#FFF9F1] transition-colors"
                        >
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5 flex-wrap">
                              <span className="text-xs font-bold text-[#38271C] truncate">
                                {cand.studentName}
                              </span>
                              <StudentGenderIcon gender={resolveCandidateGender(cand)} size="sm" />
                              {cand.isCR && (
                                <span className="px-1.5 py-0.5 bg-[#493222] text-[#FFF9F1] text-[9px] font-bold rounded-sm shrink-0">
                                  CR
                                </span>
                              )}
                              {cand.isGR && (
                                <span className="px-1.5 py-0.5 bg-pink-700 text-white text-[9px] font-bold rounded-sm shrink-0">
                                  GR
                                </span>
                              )}
                            </div>
                            <div className="text-[11px] font-mono text-[#806A56] truncate">
                              {cand.rollNumber || 'No Roll No.'} · {cand.assignedClass}
                            </div>
                          </div>

                          <button
                            type="button"
                            onClick={() => {
                              setSelectedCandidate(cand);
                              setExpiryHours(QUIZ_DEFAULT_ASSISTANT_EXPIRY_HOURS);
                            }}
                            className="min-h-[38px] px-3 py-1.5 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] rounded-xl text-xs font-bold shrink-0 cursor-pointer"
                          >
                            Select
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      )}

      {/* ===================================================================== */}
      {/* PANEL 3: REVIEW, FINALIZE & OFFICIAL EXPORTS                          */}
      {/* ===================================================================== */}
      {activePanel === 'review' && (
        <div className="bg-[#FFFDF9] border border-[#E6D8C7] rounded-3xl p-4 sm:p-5 shadow-xs space-y-5">
          {/* Real Summary Metrics */}
          <div className="grid grid-cols-2 sm:grid-cols-5 gap-2.5">
            <div className="p-3 bg-white border border-[#E6D8C7] rounded-2xl">
              <span className="text-[10px] font-bold uppercase text-[#806A56] block">Total Roster</span>
              <span className="text-lg font-extrabold text-[#38271C]">{summary.totalStudents}</span>
            </div>
            <div className="p-3 bg-[#EAF2E9] border border-[#668064]/30 rounded-2xl">
              <span className="text-[10px] font-bold uppercase text-[#4E6B4B] block">Entered</span>
              <span className="text-lg font-extrabold text-[#344E32]">{summary.enteredCount}</span>
            </div>
            <div className="p-3 bg-amber-50 border border-amber-200 rounded-2xl">
              <span className="text-[10px] font-bold uppercase text-amber-800 block">Blank</span>
              <span className="text-lg font-extrabold text-amber-950">{summary.blankCount}</span>
            </div>
            <div className="p-3 bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl">
              <span className="text-[10px] font-bold uppercase text-[#806A56] block">Explicit Zeros</span>
              <span className="text-lg font-extrabold text-[#38271C]">{summary.explicitZeroCount}</span>
            </div>
            <div className="p-3 bg-[#FDE8E4]/70 border border-[#C84B31]/30 rounded-2xl">
              <span className="text-[10px] font-bold uppercase text-[#A73B24] block">Auto-Zeroed</span>
              <span className="text-lg font-extrabold text-[#A73B24]">{summary.autoZeroCount}</span>
            </div>
          </div>

          {/* Score Distribution (when marks exist) */}
          {summary.averageMarks !== null && (
            <div className="grid grid-cols-3 gap-2.5">
              <div className="p-3 bg-[#F8F0E5] border border-[#E6D8C7] rounded-2xl text-center">
                <span className="text-[10px] font-bold uppercase text-[#806A56] block">Highest</span>
                <span className="text-base font-extrabold text-[#4E6B4B]">
                  {formatQuizMark(summary.highestMarks)} / {formatQuizMark(quiz.totalMarks)}
                </span>
              </div>
              <div className="p-3 bg-[#F8F0E5] border border-[#E6D8C7] rounded-2xl text-center">
                <span className="text-[10px] font-bold uppercase text-[#806A56] block">Lowest</span>
                <span className="text-base font-extrabold text-[#A73B24]">
                  {formatQuizMark(summary.lowestMarks)} / {formatQuizMark(quiz.totalMarks)}
                </span>
              </div>
              <div className="p-3 bg-[#F8F0E5] border border-[#E6D8C7] rounded-2xl text-center">
                <span className="text-[10px] font-bold uppercase text-[#806A56] block">Class Average</span>
                <span className="text-base font-extrabold text-[#38271C]">
                  {formatQuizMark(summary.averageMarks)} ({summary.averagePercentage ?? 0}%)
                </span>
              </div>
            </div>
          )}

          {!isFinalized ? (
            <div className="space-y-4">
              {unsavedEntriesCount > 0 && (
                <div className="p-3.5 bg-amber-50 border border-amber-300 rounded-2xl text-xs text-amber-950 font-semibold flex items-center justify-between gap-2">
                  <span>
                    You have {unsavedEntriesCount} unsaved draft mark edits. Save them in Marks Entry before finalizing.
                  </span>
                  <button
                    type="button"
                    onClick={() => setActivePanel('marks')}
                    className="px-3 py-1.5 bg-[#493222] text-[#FFF9F1] rounded-lg text-xs font-bold shrink-0 cursor-pointer"
                  >
                    Go to Marks
                  </button>
                </div>
              )}

              {summary.blankCount > 0 ? (
                <div className="p-4 bg-[#FDE8E4] border-2 border-[#C84B31]/50 rounded-2xl space-y-3">
                  <div className="flex items-start gap-2.5 text-[#8F2F1B]">
                    <AlertTriangle className="w-5 h-5 shrink-0 mt-0.5 text-[#C84B31]" />
                    <div className="space-y-1">
                      <h3 className="text-sm font-bold">
                        {summary.blankCount}{' '}
                        {summary.blankCount === 1 ? 'Student Has' : 'Students Have'} No Marks Entered
                      </h3>
                      <p className="text-xs leading-relaxed font-medium">
                        Some students still have no marks entered. When you finalize this quiz, all remaining blank marks will automatically be recorded as zero.
                      </p>
                    </div>
                  </div>

                  <div className="max-h-40 overflow-y-auto bg-white border border-[#E6D8C7] rounded-xl divide-y divide-[#E6D8C7]/70 text-xs">
                    {blankStudents.map((s) => (
                      <div
                        key={s.studentUid}
                        className="px-3 py-2 flex items-center justify-between gap-2"
                      >
                        <span className="font-semibold text-[#38271C] inline-flex items-center gap-1.5">
                          <span>{s.studentNameSnapshot}</span>
                          <StudentGenderIcon gender={resolveQuizRowGender(s)} size="xs" />
                        </span>
                        <span className="font-mono text-[11px] text-[#806A56]">
                          {s.rollNumberSnapshot || '—'}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              ) : (
                <div className="p-4 bg-[#EAF2E9] border border-[#668064]/40 rounded-2xl flex items-start gap-2.5 text-xs text-[#344E32]">
                  <CheckCircle2 className="w-5 h-5 shrink-0 text-[#4E6B4B]" />
                  <div>
                    <span className="font-bold block">All Student Marks Entered</span>
                    <span>
                      Every enrolled student has an explicit mark recorded. You can now finalize this quiz to lock official results and unlock PDF &amp; Result Image exports.
                    </span>
                  </div>
                </div>
              )}

              <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setActivePanel('marks')}
                  className="min-h-[44px] px-4 py-2 bg-white border border-[#E6D8C7] text-[#38271C] rounded-xl text-xs font-bold cursor-pointer"
                >
                  Edit Marks First
                </button>
                <button
                  type="button"
                  disabled={unsavedEntriesCount > 0 || isFinalizingLock}
                  onClick={() => {
                    setConfirmAutoZeroChecked(summary.blankCount === 0);
                    setShowFinalizeModal(true);
                  }}
                  className="min-h-[44px] px-5 py-2.5 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] rounded-xl text-xs font-bold flex items-center gap-2 transition-colors cursor-pointer disabled:opacity-50"
                >
                  <ShieldCheck className="w-4 h-4 text-amber-300" />
                  <span>
                    {summary.blankCount > 0
                      ? 'Finalize Results & Set Missing Marks to 0'
                      : 'Finalize Official Results'}
                  </span>
                </button>
              </div>
            </div>
          ) : (
            /* FINALIZED EXPORTS & REVISION HISTORY */
            <div className="space-y-4">
              <div className="p-4 bg-[#EAF2E9] border border-[#668064]/40 rounded-2xl flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="space-y-0.5 text-xs text-[#344E32]">
                  <div className="flex items-center gap-1.5 font-bold text-sm">
                    <CheckCircle2 className="w-4 h-4 text-[#4E6B4B]" />
                    <span>Official Quiz Results Finalized (Revision #{quiz.resultRevision})</span>
                  </div>
                  <p>
                    Finalized by <strong>{quiz.finalizedByName || quiz.createdByTeacherName}</strong> on{' '}
                    {formatDateTime(quiz.finalizedAt)}.
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void handleExportPDF()}
                    disabled={isExportingPdf}
                    className="min-h-[44px] px-4 py-2 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] rounded-xl text-xs font-bold flex items-center gap-2 transition-colors cursor-pointer disabled:opacity-60"
                  >
                    <FileDown className="w-4 h-4 text-amber-300" />
                    <span>{isExportingPdf ? 'Generating PDF…' : 'Download PDF'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleExportImages()}
                    disabled={isExportingImage}
                    className="min-h-[44px] px-4 py-2 bg-white hover:bg-[#F8F0E5] border border-[#493222] text-[#493222] rounded-xl text-xs font-bold flex items-center gap-2 transition-colors cursor-pointer disabled:opacity-60"
                  >
                    <ImageIcon className="w-4 h-4" />
                    <span>{isExportingImage ? 'Rendering Image…' : 'Download Result Image'}</span>
                  </button>
                </div>
              </div>

              {Array.isArray(quiz.finalizationHistory) && quiz.finalizationHistory.length > 0 && (
                <div className="space-y-2">
                  <h3 className="text-xs font-bold uppercase tracking-wider text-[#806A56]">
                    Finalization Revision History
                  </h3>
                  <div className="divide-y divide-[#E6D8C7]/70 border border-[#E6D8C7] rounded-2xl bg-white text-xs">
                    {quiz.finalizationHistory.map((rev) => (
                      <div
                        key={rev.revision}
                        className="p-3 flex flex-wrap items-center justify-between gap-2"
                      >
                        <div>
                          <span className="font-bold text-[#38271C]">
                            Revision #{rev.revision}
                          </span>{' '}
                          <span className="text-[#806A56]">
                            · {formatDateTime(rev.finalizedAt)} by {rev.finalizedByName}
                          </span>
                        </div>
                        <div className="text-[11px] font-semibold text-[#493222]">
                          {rev.enteredCount} entered · {rev.autoZeroCount} auto-zero · Avg{' '}
                          {rev.averageMarks !== null ? formatQuizMark(rev.averageMarks) : '—'}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* ===================================================================== */}
      {/* PANEL 4: AUDIT HISTORY                                                */}
      {/* ===================================================================== */}
      {activePanel === 'audit' && (
        <div className="bg-[#FFFDF9] border border-[#E6D8C7] rounded-3xl p-4 sm:p-5 shadow-xs space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-bold text-[#38271C]">Quiz Audit Trail</h2>
            <button
              type="button"
              onClick={() => void loadAudit()}
              disabled={isLoadingAudit}
              className="min-h-[36px] px-3 py-1 bg-white border border-[#E6D8C7] rounded-xl text-xs font-bold text-[#38271C] flex items-center gap-1.5 cursor-pointer"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isLoadingAudit ? 'animate-spin' : ''}`} />
              <span>Refresh</span>
            </button>
          </div>

          {isLoadingAudit ? (
            <p className="text-xs text-[#806A56] py-6 text-center">Loading audit records...</p>
          ) : auditEvents.length === 0 ? (
            <p className="text-xs text-[#806A56] py-6 text-center">
              No audit events have been recorded yet.
            </p>
          ) : (
            <div className="divide-y divide-[#E6D8C7]/70 border border-[#E6D8C7] rounded-2xl bg-white">
              {auditEvents.map((ev) => (
                <div key={ev.id} className="p-3 space-y-1 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="px-2 py-0.5 bg-[#F8F0E5] border border-[#E6D8C7] rounded-md text-[10px] font-bold uppercase text-[#493222]">
                      {ev.eventType.replace(/_/g, ' ')}
                    </span>
                    <span className="text-[11px] text-[#806A56]">
                      {formatDateTime(ev.createdAt)}
                    </span>
                  </div>
                  {ev.details && <p className="text-[#38271C] font-medium">{ev.details}</p>}
                  <p className="text-[11px] text-[#806A56]">
                    Actor: <strong className="text-[#493222]">{ev.actorName}</strong> ({ev.actorType})
                    {ev.affectedStudentName ? ` · Student: ${ev.affectedStudentName}` : ''}
                  </p>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* ===================================================================== */}
      {/* MODAL: ASSIGN ASSISTANT CONFIRMATION                                  */}
      {/* ===================================================================== */}
      {selectedCandidate && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-xs"
          role="dialog"
          aria-modal="true"
          aria-label="Confirm Temporary Student Assistant Assignment"
        >
          <div className="bg-[#FFFDF9] border border-[#E6D8C7] rounded-3xl max-w-md w-full p-5 shadow-2xl space-y-4">
            <div className="flex items-start justify-between gap-2">
              <div>
                <h3 className="text-base font-bold text-[#38271C]">
                  {hasActiveAssistant ? 'Replace Temporary Assistant' : 'Assign Temporary Access'}
                </h3>
                <p className="text-xs text-[#806A56]">
                  Scoped strictly to {quiz.quizName} ({quiz.assignedClass})
                </p>
              </div>
              <button
                type="button"
                onClick={() => setSelectedCandidate(null)}
                className="p-1.5 text-[#806A56] hover:text-[#38271C] rounded-xl cursor-pointer"
                aria-label="Close modal"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-3.5 bg-[#F8F0E5] border border-[#E6D8C7] rounded-2xl text-xs space-y-1.5">
              <div className="flex justify-between items-center gap-2">
                <span className="text-[#806A56]">Selected Student:</span>
                <span className="font-bold text-[#38271C] inline-flex items-center gap-1.5">
                  <span>{selectedCandidate.studentName}</span>
                  <StudentGenderIcon gender={resolveCandidateGender(selectedCandidate)} size="xs" />
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-[#806A56]">Roll / Reg. No.:</span>
                <span className="font-mono font-bold text-[#38271C]">
                  {selectedCandidate.rollNumber || '—'}
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-[#806A56]">Section:</span>
                <span className="font-semibold text-[#38271C]">{selectedCandidate.assignedClass}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-[#806A56]">Current Status:</span>
                <span className="font-semibold text-[#38271C]">
                  {selectedCandidate.isGR
                    ? 'Student (Girl Representative)'
                    : selectedCandidate.isCR
                    ? 'Student (Class Representative)'
                    : 'Enrolled Student'}
                </span>
              </div>
            </div>

            <div className="space-y-1.5">
              <label className="text-xs font-bold text-[#38271C] block">
                Temporary Access Expiry
              </label>
              <select
                value={expiryHours}
                onChange={(e) => setExpiryHours(Number(e.target.value))}
                className="w-full min-h-[42px] px-3 py-2 bg-white border border-[#D8C7B4] rounded-xl text-xs font-semibold text-[#38271C]"
              >
                {EXPIRY_OPTIONS.map((opt) => (
                  <option key={opt.hours} value={opt.hours}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>

            <div className="p-3 bg-[#FFF9F1] border border-[#E6D8C7] rounded-xl text-[11px] text-[#493222] space-y-1">
              <p className="font-bold">Security Boundaries Enforced Automatically:</p>
              <ul className="list-disc pl-4 space-y-0.5 text-[#806A56]">
                <li>Cannot overwrite marks already entered by you.</li>
                <li>Cannot finalize, edit quiz settings, or access audit logs.</li>
                <li>Does not alter their permanent Student, CR, or GR role.</li>
              </ul>
            </div>

            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setSelectedCandidate(null)}
                className="min-h-[42px] px-4 py-2 bg-white border border-[#E6D8C7] text-[#38271C] rounded-xl text-xs font-bold cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void handleConfirmAssignAssistant()}
                disabled={isAssigningAssistant}
                className="min-h-[42px] px-4 py-2 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] rounded-xl text-xs font-bold cursor-pointer disabled:opacity-60"
              >
                {isAssigningAssistant ? 'Assigning…' : 'Assign Temporary Access'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ===================================================================== */}
      {/* MODAL: REVOKE ASSISTANT CONFIRMATION                                  */}
      {/* ===================================================================== */}
      {showRevokeConfirm && activeTask && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-xs"
          role="dialog"
          aria-modal="true"
          aria-label="Revoke Temporary Assistant Access"
        >
          <div className="bg-[#FFFDF9] border border-[#E6D8C7] rounded-3xl max-w-md w-full p-5 shadow-2xl space-y-4">
            <h3 className="text-base font-bold text-[#38271C]">Revoke Temporary Assistant Access?</h3>
            <p className="text-xs text-[#493222] leading-relaxed">
              This will immediately remove <strong>Manage Quiz</strong> from{' '}
              <strong>{activeTask.helperName}</strong>&apos;s Student Portal menu and block any further mark saves from them. All marks already saved will be preserved.
            </p>
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowRevokeConfirm(false)}
                className="min-h-[42px] px-4 py-2 bg-white border border-[#E6D8C7] text-[#38271C] rounded-xl text-xs font-bold cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void handleRevokeAssistant()}
                disabled={isRevokingAssistant}
                className="min-h-[42px] px-4 py-2 bg-[#C84B31] hover:bg-[#A73B24] text-white rounded-xl text-xs font-bold cursor-pointer disabled:opacity-60"
              >
                {isRevokingAssistant ? 'Revoking…' : 'Revoke Immediately'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ===================================================================== */}
      {/* MODAL: FINALIZE CONFIRMATION (WITH EXPLICIT AUTO-ZERO CONSENT)        */}
      {/* ===================================================================== */}
      {showFinalizeModal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/55 backdrop-blur-xs"
          role="dialog"
          aria-modal="true"
          aria-label="Confirm Quiz Finalization"
        >
          <div className="bg-[#FFFDF9] border border-[#E6D8C7] rounded-3xl max-w-md w-full p-5 shadow-2xl space-y-4">
            <div className="flex items-start gap-2.5">
              <div className="w-10 h-10 rounded-xl bg-[#493222] text-amber-300 flex items-center justify-center shrink-0">
                <ShieldCheck className="w-5 h-5" />
              </div>
              <div>
                <h3 className="text-base font-bold text-[#38271C]">Finalize Quiz Results</h3>
                <p className="text-xs text-[#806A56]">
                  {quiz.quizName} · {quiz.assignedClass}
                </p>
              </div>
            </div>

            <div className="p-3.5 bg-[#F8F0E5] border border-[#E6D8C7] rounded-2xl text-xs space-y-1">
              <div className="flex justify-between">
                <span>Total Students:</span>
                <strong>{summary.totalStudents}</strong>
              </div>
              <div className="flex justify-between">
                <span>Marks Entered:</span>
                <strong>{summary.enteredCount}</strong>
              </div>
              <div className="flex justify-between">
                <span>Explicit Zeros:</span>
                <strong>{summary.explicitZeroCount}</strong>
              </div>
              <div className="flex justify-between text-[#A73B24]">
                <span>Remaining Blank Marks:</span>
                <strong>{summary.blankCount}</strong>
              </div>
            </div>

            {summary.blankCount > 0 && (
              <div className="p-3.5 bg-[#FDE8E4] border border-[#C84B31]/40 rounded-2xl space-y-2.5 text-xs text-[#8F2F1B]">
                <p className="font-semibold leading-relaxed">
                  Some students still have no marks entered. When you finalize this quiz, all remaining blank marks will automatically be recorded as zero.
                </p>
                <label className="flex items-start gap-2 cursor-pointer font-bold">
                  <input
                    type="checkbox"
                    checked={confirmAutoZeroChecked}
                    onChange={(e) => setConfirmAutoZeroChecked(e.target.checked)}
                    className="mt-0.5 accent-[#493222]"
                  />
                  <span>
                    I confirm finalizing this quiz and automatically recording {summary.blankCount}{' '}
                    blank {summary.blankCount === 1 ? 'mark' : 'marks'} as 0.
                  </span>
                </label>
              </div>
            )}

            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setShowFinalizeModal(false)}
                disabled={isFinalizing}
                className="min-h-[42px] px-4 py-2 bg-white border border-[#E6D8C7] text-[#38271C] rounded-xl text-xs font-bold cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void handleFinalizeQuiz()}
                disabled={isFinalizing || (summary.blankCount > 0 && !confirmAutoZeroChecked)}
                className="min-h-[42px] px-4 py-2 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] rounded-xl text-xs font-bold cursor-pointer disabled:opacity-50"
              >
                {isFinalizing
                  ? 'Finalizing…'
                  : summary.blankCount > 0
                  ? 'Finalize Results & Set Missing Marks to 0'
                  : 'Confirm Finalization'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ===================================================================== */}
      {/* MODAL: EDIT QUIZ DRAFT DETAILS                                        */}
      {/* ===================================================================== */}
      {showEditModal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-xs"
          role="dialog"
          aria-modal="true"
          aria-label="Edit Quiz Details"
        >
          <form
            onSubmit={handleSaveEditDraft}
            className="bg-[#FFFDF9] border border-[#E6D8C7] rounded-3xl max-w-md w-full p-5 shadow-2xl space-y-4"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-base font-bold text-[#38271C]">Edit Quiz Details</h3>
              <button
                type="button"
                onClick={() => setShowEditModal(false)}
                className="p-1.5 text-[#806A56] hover:text-[#38271C] rounded-xl cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {editError && (
              <div className="p-3 bg-[#FDE8E4] border border-[#C84B31]/40 text-[#8F2F1B] rounded-xl text-xs font-semibold">
                {editError}
              </div>
            )}

            <div className="space-y-3 text-xs">
              <div>
                <label className="font-bold text-[#38271C] block mb-1">Quiz Name *</label>
                <input
                  type="text"
                  required
                  value={editQuizName}
                  onChange={(e) => setEditQuizName(e.target.value)}
                  className="w-full min-h-[42px] px-3 py-2 bg-white border border-[#D8C7B4] rounded-xl text-[#38271C]"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="font-bold text-[#38271C] block mb-1">Quiz Number</label>
                  <input
                    type="number"
                    min={1}
                    max={999}
                    value={editQuizNumber}
                    onChange={(e) => setEditQuizNumber(e.target.value)}
                    placeholder="Optional"
                    className="w-full min-h-[42px] px-3 py-2 bg-white border border-[#D8C7B4] rounded-xl text-[#38271C]"
                  />
                </div>
                <div>
                  <label className="font-bold text-[#38271C] block mb-1">Questions</label>
                  <input
                    type="number"
                    min={1}
                    max={500}
                    value={editQuestionCount}
                    onChange={(e) => setEditQuestionCount(e.target.value)}
                    placeholder="Optional"
                    className="w-full min-h-[42px] px-3 py-2 bg-white border border-[#D8C7B4] rounded-xl text-[#38271C]"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="font-bold text-[#38271C] block mb-1">Total Marks *</label>
                  <input
                    type="number"
                    step="0.01"
                    min="0.01"
                    required
                    value={editTotalMarks}
                    onChange={(e) => setEditTotalMarks(e.target.value)}
                    className="w-full min-h-[42px] px-3 py-2 bg-white border border-[#D8C7B4] rounded-xl text-[#38271C]"
                  />
                </div>
                <div>
                  <label className="font-bold text-[#38271C] block mb-1">Quiz Date *</label>
                  <input
                    type="date"
                    required
                    value={editQuizDate}
                    onChange={(e) => setEditQuizDate(e.target.value)}
                    className="w-full min-h-[42px] px-3 py-2 bg-white border border-[#D8C7B4] rounded-xl text-[#38271C]"
                  />
                </div>
              </div>
            </div>

            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setShowEditModal(false)}
                className="min-h-[42px] px-4 py-2 bg-white border border-[#E6D8C7] text-[#38271C] rounded-xl text-xs font-bold cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={isSavingEdit}
                className="min-h-[42px] px-4 py-2 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] rounded-xl text-xs font-bold cursor-pointer disabled:opacity-60"
              >
                {isSavingEdit ? 'Saving…' : 'Save Changes'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* ===================================================================== */}
      {/* MODAL: REOPEN FINALIZED QUIZ                                          */}
      {/* ===================================================================== */}
      {showReopenModal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-xs"
          role="dialog"
          aria-modal="true"
          aria-label="Reopen Finalized Quiz"
        >
          <form
            onSubmit={handleReopenQuiz}
            className="bg-[#FFFDF9] border border-[#E6D8C7] rounded-3xl max-w-md w-full p-5 shadow-2xl space-y-4"
          >
            <h3 className="text-base font-bold text-[#38271C]">Reopen Finalized Quiz?</h3>
            <p className="text-xs text-[#493222] leading-relaxed">
              Reopening allows controlled edits and will increment the result revision when finalized again. Existing scores and previous finalization history are preserved (auto-zeroed scores are not reverted to blank).
            </p>
            <div className="space-y-1">
              <label className="text-xs font-bold text-[#38271C] block">
                Reason for Reopening *
              </label>
              <textarea
                required
                minLength={3}
                rows={3}
                value={reopenReason}
                onChange={(e) => setReopenReason(e.target.value)}
                placeholder="e.g., Rechecking student answer sheet for Q3"
                className="w-full p-3 bg-white border border-[#D8C7B4] rounded-xl text-xs text-[#38271C]"
              />
            </div>
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowReopenModal(false)}
                className="min-h-[42px] px-4 py-2 bg-white border border-[#E6D8C7] text-[#38271C] rounded-xl text-xs font-bold cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={isReopening || reopenReason.trim().length < 3}
                className="min-h-[42px] px-4 py-2 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] rounded-xl text-xs font-bold cursor-pointer disabled:opacity-50"
              >
                {isReopening ? 'Reopening…' : 'Confirm Reopen'}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};
