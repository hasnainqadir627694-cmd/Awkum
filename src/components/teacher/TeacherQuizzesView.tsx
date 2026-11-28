import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  Calendar,
  CheckCircle2,
  ClipboardCheck,
  ClipboardList,
  FileDown,
  Image as ImageIcon,
  Layers,
  Plus,
  RefreshCw,
  Search,
  ShieldCheck,
  UserCheck,
  UserPlus,
  Users,
  X,
} from 'lucide-react';
import {
  AdminUser,
  SubjectConfig,
  SubjectTeacherAssignment,
} from '../../data/adminData';
import { ClassStudentItem } from '../../data/classRosterData';
import { formatTeacherClassSectionBadge } from '../../lib/multiSubjectTeachingPolicy';
import {
  QuizRecord,
  QuizStatus,
  formatQuizMark,
  getLocalIsoDateString,
  validateQuizDraftInput,
} from '../../lib/quizPolicy';
import {
  createQuiz,
  fetchFinalizedQuizResults,
  fetchTeacherQuizzes,
  recordQuizExportAudit,
  subscribeToTeacherQuizzes,
} from '../../lib/quizService';
import {
  downloadQuizResultImages,
  downloadQuizResultPDF,
} from '../../lib/quizExportService';
import {
  QuizWorkspacePanel,
  TeacherQuizWorkspaceView,
} from './TeacherQuizWorkspaceView';

interface TeacherQuizzesViewProps {
  currentUser: AdminUser;
  selectedAssignment: SubjectTeacherAssignment;
  selectedSubject: SubjectConfig;
  roster?: ClassStudentItem[];
  onBackToDashboard?: () => void;
}

type FilterStatus = 'all' | 'draft' | 'in_progress' | 'awaiting_review' | 'finalized';

function getStatusBadge(status: QuizStatus): { label: string; cls: string } {
  switch (status) {
    case 'finalized':
      return {
        label: 'Finalized',
        cls: 'bg-[#EAF2E9] text-[#4E6B4B] border-[#668064]/35',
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
        label: 'Finalizing',
        cls: 'bg-amber-50 text-amber-800 border-amber-200',
      };
    default:
      return {
        label: 'Draft',
        cls: 'bg-white text-[#806A56] border-[#E6D8C7]',
      };
  }
}

function getAssistantBadge(quiz: QuizRecord): string | null {
  if (!quiz.currentAssistantStatus || !quiz.currentAssistantName) return null;
  const nowMs = Date.now();
  if (
    (quiz.currentAssistantStatus === 'assigned' ||
      quiz.currentAssistantStatus === 'in_progress') &&
    quiz.currentAssistantExpiresAtMs &&
    quiz.currentAssistantExpiresAtMs <= nowMs
  ) {
    return `Assistant Expired (${quiz.currentAssistantName})`;
  }
  switch (quiz.currentAssistantStatus) {
    case 'assigned':
      return `Assistant Assigned: ${quiz.currentAssistantName}`;
    case 'in_progress':
      return `Assistant Entering Marks: ${quiz.currentAssistantName}`;
    case 'submitted':
      return `Assistant Submitted: ${quiz.currentAssistantName}`;
    case 'revoked':
      return 'Assistant Revoked';
    case 'expired':
      return 'Assistant Expired';
    default:
      return null;
  }
}

export const TeacherQuizzesView: React.FC<TeacherQuizzesViewProps> = ({
  currentUser,
  selectedAssignment,
  selectedSubject,
  roster,
  onBackToDashboard,
}) => {
  const [quizzes, setQuizzes] = useState<QuizRecord[]>([]);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [statusFilter, setStatusFilter] = useState<FilterStatus>('all');
  const [searchQuery, setSearchQuery] = useState<string>('');

  // Selected quiz workspace
  const [openQuizId, setOpenQuizId] = useState<string | null>(null);
  const [openInitialPanel, setOpenInitialPanel] = useState<QuizWorkspacePanel>('marks');

  // Create New Quiz modal state
  const [isCreateModalOpen, setIsCreateModalOpen] = useState<boolean>(false);
  const [quizName, setQuizName] = useState<string>('');
  const [quizNumber, setQuizNumber] = useState<string>('');
  const [questionCount, setQuestionCount] = useState<string>('');
  const [totalMarks, setTotalMarks] = useState<string>('10');
  const [quizDate, setQuizDate] = useState<string>(() => getLocalIsoDateString());
  const [createError, setCreateError] = useState<string | null>(null);
  const [isCreating, setIsCreating] = useState<boolean>(false);

  // Quick export feedback on list screen
  const [exportingQuizId, setExportingQuizId] = useState<string | null>(null);
  const [listMessage, setListMessage] = useState<string | null>(null);
  const [listError, setListError] = useState<string | null>(null);

  const sectionSubjectId = selectedAssignment.subjectId || selectedSubject.id;
  const classSectionBadge = formatTeacherClassSectionBadge(selectedAssignment);

  const loadQuizzes = useCallback(async () => {
    setIsLoading(true);
    setLoadError(null);
    try {
      const items = await fetchTeacherQuizzes({
        assignmentId: selectedAssignment.id,
        sectionSubjectId,
      });
      setQuizzes(items);
    } catch (err: any) {
      setLoadError(err?.message || 'Unable to load quizzes for this subject.');
    } finally {
      setIsLoading(false);
    }
  }, [selectedAssignment.id, sectionSubjectId]);

  useEffect(() => {
    setOpenQuizId(null);
    void loadQuizzes();
  }, [loadQuizzes]);

  // Real-time Firestore sync scoped to this teacher and active section-subject
  useEffect(() => {
    if (!currentUser.uid || !sectionSubjectId) return;
    const unsubscribe = subscribeToTeacherQuizzes(
      currentUser.uid,
      sectionSubjectId,
      (liveItems) => {
        setQuizzes(liveItems);
        setLoadError(null);
        setIsLoading(false);
      },
      (err) => {
        console.warn('[TeacherQuizzesView] Live quiz listener error:', err?.message || err);
        setIsLoading(false);
      }
    );
    return () => unsubscribe();
  }, [currentUser.uid, sectionSubjectId]);

  const counts = useMemo(() => {
    return {
      all: quizzes.length,
      draft: quizzes.filter((q) => q.status === 'draft').length,
      in_progress: quizzes.filter((q) => q.status === 'in_progress').length,
      awaiting_review: quizzes.filter((q) => q.status === 'awaiting_review').length,
      finalized: quizzes.filter((q) => q.status === 'finalized').length,
    };
  }, [quizzes]);

  const filteredQuizzes = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return quizzes.filter((item) => {
      if (statusFilter !== 'all' && item.status !== statusFilter) return false;
      if (!q) return true;
      return (
        item.quizName.toLowerCase().includes(q) ||
        (item.quizNumber !== null && `quiz ${item.quizNumber}`.includes(q)) ||
        item.quizDate.toLowerCase().includes(q) ||
        (item.currentAssistantName || '').toLowerCase().includes(q)
      );
    });
  }, [quizzes, statusFilter, searchQuery]);

  const handleOpenCreateModal = () => {
    setQuizName('');
    setQuizNumber(String(quizzes.length + 1));
    setQuestionCount('');
    setTotalMarks('10');
    setQuizDate(getLocalIsoDateString());
    setCreateError(null);
    setIsCreateModalOpen(true);
  };

  const handleCreateQuiz = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isCreating) return;

    const validation = validateQuizDraftInput({
      quizName,
      quizNumber,
      questionCount,
      totalMarks,
      quizDate,
    });
    if (!validation.ok) {
      setCreateError(validation.error);
      return;
    }

    setIsCreating(true);
    setCreateError(null);
    try {
      const res = await createQuiz({
        teacherAssignmentId: selectedAssignment.id,
        sectionSubjectId,
        quizName: validation.value.quizName,
        quizNumber: validation.value.quizNumber,
        questionCount: validation.value.questionCount,
        totalMarks: validation.value.totalMarks,
        quizDate: validation.value.quizDate,
      });
      setQuizzes((prev) => [res.quiz, ...prev.filter((q) => q.id !== res.quiz.id)]);
      setIsCreateModalOpen(false);
      setOpenInitialPanel('marks');
      setOpenQuizId(res.quiz.id);
    } catch (err: any) {
      setCreateError(err?.message || 'Failed to create quiz.');
    } finally {
      setIsCreating(false);
    }
  };

  const handleQuickExport = async (quiz: QuizRecord, format: 'pdf' | 'png') => {
    if (exportingQuizId) return;
    setExportingQuizId(`${quiz.id}_${format}`);
    setListMessage(null);
    setListError(null);
    try {
      const data = await fetchFinalizedQuizResults(quiz.id);
      if (format === 'pdf') {
        const res = downloadQuizResultPDF({
          quiz: data.quiz,
          students: data.students,
          summary: data.summary,
        });
        await recordQuizExportAudit(quiz.id, 'pdf');
        setListMessage(`Downloaded official PDF (${res.filename}).`);
      } else {
        const pages = await downloadQuizResultImages({
          quiz: data.quiz,
          students: data.students,
          summary: data.summary,
        });
        await recordQuizExportAudit(quiz.id, 'png');
        setListMessage(
          pages.length > 1
            ? `Downloaded ${pages.length} paginated PNG result sheets.`
            : `Downloaded result image (${pages[0]?.filename || 'result.png'}).`
        );
      }
    } catch (err: any) {
      setListError(err?.message || `Failed to export ${format.toUpperCase()}.`);
    } finally {
      setExportingQuizId(null);
    }
  };

  const openWorkspace = (quizId: string, panel: QuizWorkspacePanel) => {
    setOpenInitialPanel(panel);
    setOpenQuizId(quizId);
    window.scrollTo({ top: 0, behavior: 'auto' });
  };

  if (openQuizId) {
    return (
      <TeacherQuizWorkspaceView
        key={openQuizId}
        quizId={openQuizId}
        currentUser={currentUser}
        selectedAssignment={selectedAssignment}
        roster={roster}
        initialPanel={openInitialPanel}
        onBack={() => {
          setOpenQuizId(null);
          void loadQuizzes();
        }}
        onQuizUpdated={(updated) => {
          setQuizzes((prev) =>
            prev.map((q) => (q.id === updated.id ? updated : q))
          );
        }}
      />
    );
  }

  return (
    <div className="space-y-4">
      {/* Header Card */}
      <div className="bg-[#FFFDF9] border border-[#E6D8C7] rounded-3xl p-4 sm:p-5 shadow-xs space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="space-y-1 min-w-0">
            <div className="flex items-center gap-2">
              {onBackToDashboard && (
                <button
                  type="button"
                  onClick={onBackToDashboard}
                  aria-label="Back to Dashboard"
                  className="p-1.5 rounded-xl text-[#806A56] hover:text-[#38271C] hover:bg-[#EFE3D3] transition-colors cursor-pointer"
                >
                  <ArrowLeft className="w-4 h-4" />
                </button>
              )}
              <h1 className="text-lg sm:text-xl font-bold font-serif text-[#38271C]">
                My Quizzes
              </h1>
            </div>
            <p className="text-xs text-[#806A56] font-medium">
              {selectedAssignment.subjectName}
              {selectedAssignment.subjectCode ? ` (${selectedAssignment.subjectCode})` : ''} ·{' '}
              <span className="font-bold text-[#493222]">{classSectionBadge}</span>
              {selectedAssignment.academicSession ? ` · ${selectedAssignment.academicSession}` : ''}
            </p>
          </div>

          <button
            type="button"
            onClick={handleOpenCreateModal}
            className="min-h-[44px] px-4 py-2.5 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] rounded-xl text-xs font-bold flex items-center justify-center gap-2 shadow-xs transition-colors cursor-pointer shrink-0"
          >
            <Plus className="w-4 h-4 text-amber-300" />
            <span>Create New Quiz</span>
          </button>
        </div>

        {/* Search & Status Filters */}
        <div className="space-y-2.5">
          <div className="relative">
            <Search className="w-4 h-4 text-[#806A56] absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search quizzes by name, number, date, or assistant..."
              className="w-full min-h-[42px] pl-9 pr-3 py-2 bg-[#FFF9F1] border border-[#E6D8C7] rounded-xl text-xs text-[#38271C] placeholder:text-[#806A56] focus:outline-none focus:border-[#493222]"
            />
          </div>

          <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5">
            {(
              [
                { id: 'all', label: `All (${counts.all})` },
                { id: 'draft', label: `Draft (${counts.draft})` },
                { id: 'in_progress', label: `In Progress (${counts.in_progress})` },
                { id: 'awaiting_review', label: `Awaiting Review (${counts.awaiting_review})` },
                { id: 'finalized', label: `Finalized (${counts.finalized})` },
              ] as Array<{ id: FilterStatus; label: string }>
            ).map((f) => (
              <button
                key={f.id}
                type="button"
                onClick={() => setStatusFilter(f.id)}
                className={`min-h-[36px] px-3 py-1 rounded-xl text-[11px] font-bold border whitespace-nowrap transition-colors cursor-pointer ${
                  statusFilter === f.id
                    ? 'bg-[#493222] text-[#FFF9F1] border-[#493222]'
                    : 'bg-white text-[#493222] border-[#E6D8C7] hover:bg-[#F8F0E5]'
                }`}
              >
                {f.label}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Feedback Banners */}
      {listMessage && (
        <div className="p-3.5 bg-[#EAF2E9] border border-[#668064]/40 text-[#344E32] rounded-2xl text-xs font-semibold flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 text-[#4E6B4B] shrink-0" />
            <span>{listMessage}</span>
          </div>
          <button
            type="button"
            onClick={() => setListMessage(null)}
            className="text-[#4E6B4B] cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {(listError || loadError) && (
        <div className="p-3.5 bg-[#FDE8E4] border border-[#C84B31]/40 text-[#8F2F1B] rounded-2xl text-xs font-semibold flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <AlertCircle className="w-4 h-4 text-[#C84B31] shrink-0" />
            <span>{listError || loadError}</span>
          </div>
          <button
            type="button"
            onClick={() => {
              setListError(null);
              void loadQuizzes();
            }}
            className="underline font-bold cursor-pointer"
          >
            Retry
          </button>
        </div>
      )}

      {/* Quizzes List or Empty State */}
      {isLoading ? (
        <div className="bg-[#FFFDF9] border border-[#E6D8C7] rounded-3xl p-8 text-center space-y-2 shadow-xs">
          <RefreshCw className="w-5 h-5 text-[#493222] animate-spin mx-auto" />
          <p className="text-xs text-[#806A56] font-medium">Loading quizzes...</p>
        </div>
      ) : filteredQuizzes.length === 0 ? (
        <div className="bg-[#FFFDF9] border border-[#E6D8C7] rounded-3xl p-8 text-center space-y-3 shadow-xs">
          <div className="w-12 h-12 rounded-2xl bg-[#EFE3D3] text-[#493222] flex items-center justify-center mx-auto">
            <ClipboardList className="w-6 h-6" />
          </div>
          <div className="space-y-1">
            <h2 className="text-sm font-bold text-[#38271C]">
              {quizzes.length === 0
                ? 'No Quizzes Created Yet'
                : 'No Quizzes Match Your Filter'}
            </h2>
            <p className="text-xs text-[#806A56] max-w-sm mx-auto leading-relaxed">
              {quizzes.length === 0
                ? `Create your first quiz for ${selectedAssignment.subjectName} (${classSectionBadge}) to manage marks, optionally assign a temporary student assistant, and export official PDF or PNG result sheets.`
                : 'Try adjusting your search query or status filter.'}
            </p>
          </div>
          {quizzes.length === 0 && (
            <button
              type="button"
              onClick={handleOpenCreateModal}
              className="min-h-[42px] px-4 py-2 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] rounded-xl text-xs font-bold inline-flex items-center gap-2 cursor-pointer"
            >
              <Plus className="w-4 h-4 text-amber-300" />
              <span>Create First Quiz</span>
            </button>
          )}
        </div>
      ) : (
        <div className="space-y-3">
          {filteredQuizzes.map((quiz) => {
            const badge = getStatusBadge(quiz.status);
            const assistantBadge = getAssistantBadge(quiz);
            const recorded = (quiz.enteredCount || 0) + (quiz.autoZeroCount || 0);
            const pct =
              quiz.rosterCount > 0
                ? Math.min(100, Math.round((recorded / quiz.rosterCount) * 100))
                : 0;
            const isFinal = quiz.status === 'finalized';

            return (
              <div
                key={quiz.id}
                className="bg-[#FFFDF9] border border-[#E6D8C7] rounded-3xl p-4 shadow-xs space-y-3"
              >
                <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-2">
                  <div className="space-y-1 min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      {quiz.quizNumber !== null && (
                        <span className="px-2 py-0.5 bg-[#493222] text-[#FFF9F1] rounded-md text-[10px] font-bold">
                          Quiz #{quiz.quizNumber}
                        </span>
                      )}
                      <span
                        className={`px-2 py-0.5 border rounded-md text-[10px] font-bold ${badge.cls}`}
                      >
                        {badge.label}
                        {isFinal && quiz.resultRevision > 0 ? ` · Rev #${quiz.resultRevision}` : ''}
                      </span>
                      {assistantBadge && (
                        <span className="px-2 py-0.5 bg-amber-50 text-amber-900 border border-amber-200 rounded-md text-[10px] font-semibold flex items-center gap-1">
                          <UserCheck className="w-3 h-3" />
                          <span>{assistantBadge}</span>
                        </span>
                      )}
                    </div>

                    <h3 className="text-sm sm:text-base font-bold text-[#38271C] truncate">
                      {quiz.quizName}
                    </h3>

                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-[#806A56] font-medium">
                      <span className="inline-flex items-center gap-1">
                        <Calendar className="w-3 h-3" />
                        {quiz.quizDate}
                      </span>
                      <span>
                        Total Marks: <strong className="text-[#38271C]">{formatQuizMark(quiz.totalMarks)}</strong>
                      </span>
                      {quiz.questionCount !== null && (
                        <span>Questions: {quiz.questionCount}</span>
                      )}
                      <span className="inline-flex items-center gap-1">
                        <Users className="w-3 h-3" />
                        {recorded}/{quiz.rosterCount} marks
                      </span>
                    </div>
                  </div>
                </div>

                {/* Progress Bar */}
                <div className="h-1.5 bg-[#EFE3D3] rounded-full overflow-hidden">
                  <div
                    className={`h-full transition-all ${
                      isFinal ? 'bg-[#668064]' : 'bg-[#493222]'
                    }`}
                    style={{ width: `${pct}%` }}
                  />
                </div>

                {/* Status-Aware Actions */}
                <div className="flex flex-wrap items-center gap-2 pt-1">
                  {!isFinal ? (
                    <>
                      <button
                        type="button"
                        onClick={() => openWorkspace(quiz.id, 'marks')}
                        className="min-h-[38px] px-3.5 py-1.5 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] rounded-xl text-xs font-bold flex items-center gap-1.5 cursor-pointer"
                      >
                        <ClipboardCheck className="w-3.5 h-3.5" />
                        <span>
                          {quiz.status === 'awaiting_review' ? 'Review Marks' : 'Enter Marks'}
                        </span>
                      </button>

                      <button
                        type="button"
                        onClick={() => openWorkspace(quiz.id, 'assistant')}
                        className="min-h-[38px] px-3 py-1.5 bg-[#FFF9F1] hover:bg-[#EFE3D3] border border-[#E6D8C7] text-[#38271C] rounded-xl text-xs font-bold flex items-center gap-1.5 cursor-pointer"
                      >
                        <UserPlus className="w-3.5 h-3.5" />
                        <span>
                          {quiz.currentAssistantStatus === 'assigned' ||
                          quiz.currentAssistantStatus === 'in_progress'
                            ? 'Manage Assistant'
                            : 'Assign Assistant'}
                        </span>
                      </button>

                      <button
                        type="button"
                        onClick={() => openWorkspace(quiz.id, 'review')}
                        className="min-h-[38px] px-3 py-1.5 bg-[#EAF2E9] hover:bg-[#dce9da] border border-[#668064]/35 text-[#344E32] rounded-xl text-xs font-bold flex items-center gap-1.5 cursor-pointer"
                      >
                        <ShieldCheck className="w-3.5 h-3.5" />
                        <span>Finalize</span>
                      </button>
                    </>
                  ) : (
                    <>
                      <button
                        type="button"
                        onClick={() => void handleQuickExport(quiz, 'pdf')}
                        disabled={Boolean(exportingQuizId)}
                        className="min-h-[38px] px-3.5 py-1.5 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] rounded-xl text-xs font-bold flex items-center gap-1.5 cursor-pointer disabled:opacity-60"
                      >
                        <FileDown className="w-3.5 h-3.5 text-amber-300" />
                        <span>
                          {exportingQuizId === `${quiz.id}_pdf` ? 'Exporting…' : 'Export PDF'}
                        </span>
                      </button>

                      <button
                        type="button"
                        onClick={() => void handleQuickExport(quiz, 'png')}
                        disabled={Boolean(exportingQuizId)}
                        className="min-h-[38px] px-3 py-1.5 bg-white hover:bg-[#F8F0E5] border border-[#493222] text-[#493222] rounded-xl text-xs font-bold flex items-center gap-1.5 cursor-pointer disabled:opacity-60"
                      >
                        <ImageIcon className="w-3.5 h-3.5" />
                        <span>
                          {exportingQuizId === `${quiz.id}_png` ? 'Rendering…' : 'Export Image'}
                        </span>
                      </button>

                      <button
                        type="button"
                        onClick={() => openWorkspace(quiz.id, 'review')}
                        className="min-h-[38px] px-3 py-1.5 bg-[#FFF9F1] hover:bg-[#EFE3D3] border border-[#E6D8C7] text-[#38271C] rounded-xl text-xs font-bold cursor-pointer"
                      >
                        View / Reopen
                      </button>
                    </>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* ===================================================================== */}
      {/* MODAL: CREATE NEW QUIZ                                                */}
      {/* ===================================================================== */}
      {isCreateModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/55 backdrop-blur-xs"
          role="dialog"
          aria-modal="true"
          aria-label="Create New Quiz"
        >
          <form
            onSubmit={handleCreateQuiz}
            className="bg-[#FFFDF9] border border-[#E6D8C7] rounded-3xl max-w-lg w-full max-h-[90vh] overflow-y-auto p-5 shadow-2xl space-y-4"
          >
            <div className="flex items-start justify-between gap-2">
              <div>
                <h2 className="text-base font-bold font-serif text-[#38271C]">
                  Create New Quiz
                </h2>
                <p className="text-xs text-[#806A56]">
                  Enrolled students of your active section will be loaded automatically.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setIsCreateModalOpen(false)}
                className="p-1.5 text-[#806A56] hover:text-[#38271C] rounded-xl cursor-pointer"
                aria-label="Close modal"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* Read-Only Academic Context Preview */}
            <div className="p-3.5 bg-[#F8F0E5] border border-[#E6D8C7] rounded-2xl space-y-1.5 text-xs">
              <div className="flex items-center gap-1.5 text-[10px] font-extrabold uppercase tracking-wider text-[#806A56]">
                <Layers className="w-3.5 h-3.5 text-[#493222]" />
                <span>Verified Academic Context (Read-Only)</span>
              </div>
              <div className="grid grid-cols-2 gap-x-3 gap-y-1 pt-0.5">
                <div>
                  <span className="text-[#806A56] text-[11px] block">Subject</span>
                  <span className="font-bold text-[#38271C]">
                    {selectedAssignment.subjectName}
                    {selectedAssignment.subjectCode ? ` (${selectedAssignment.subjectCode})` : ''}
                  </span>
                </div>
                <div>
                  <span className="text-[#806A56] text-[11px] block">Class &amp; Section</span>
                  <span className="font-bold text-[#38271C]">{classSectionBadge}</span>
                </div>
                <div>
                  <span className="text-[#806A56] text-[11px] block">Academic Session</span>
                  <span className="font-semibold text-[#38271C]">
                    {selectedAssignment.academicSession || 'Current Session'}
                  </span>
                </div>
                <div>
                  <span className="text-[#806A56] text-[11px] block">Instructor</span>
                  <span className="font-semibold text-[#38271C]">
                    {currentUser.name || currentUser.email}
                  </span>
                </div>
              </div>
            </div>

            {createError && (
              <div className="p-3 bg-[#FDE8E4] border border-[#C84B31]/40 text-[#8F2F1B] rounded-xl text-xs font-semibold flex items-start gap-2">
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-[#C84B31]" />
                <span>{createError}</span>
              </div>
            )}

            <div className="space-y-3 text-xs">
              <div>
                <label className="font-bold text-[#38271C] block mb-1">
                  Quiz Name *
                </label>
                <input
                  type="text"
                  required
                  value={quizName}
                  onChange={(e) => setQuizName(e.target.value)}
                  placeholder="e.g., Quiz 1 — Software Process Models"
                  className="w-full min-h-[42px] px-3 py-2 bg-white border border-[#D8C7B4] rounded-xl text-[#38271C] focus:outline-none focus:border-[#493222]"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="font-bold text-[#38271C] block mb-1">
                    Quiz Number (Optional)
                  </label>
                  <input
                    type="number"
                    min={1}
                    max={999}
                    value={quizNumber}
                    onChange={(e) => setQuizNumber(e.target.value)}
                    placeholder="e.g., 1"
                    className="w-full min-h-[42px] px-3 py-2 bg-white border border-[#D8C7B4] rounded-xl text-[#38271C] focus:outline-none focus:border-[#493222]"
                  />
                </div>
                <div>
                  <label className="font-bold text-[#38271C] block mb-1">
                    Number of Questions (Optional)
                  </label>
                  <input
                    type="number"
                    min={1}
                    max={500}
                    value={questionCount}
                    onChange={(e) => setQuestionCount(e.target.value)}
                    placeholder="e.g., 10"
                    className="w-full min-h-[42px] px-3 py-2 bg-white border border-[#D8C7B4] rounded-xl text-[#38271C] focus:outline-none focus:border-[#493222]"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="font-bold text-[#38271C] block mb-1">
                    Total Marks *
                  </label>
                  <input
                    type="number"
                    step="0.01"
                    min="0.01"
                    max="1000"
                    required
                    value={totalMarks}
                    onChange={(e) => setTotalMarks(e.target.value)}
                    placeholder="e.g., 10 or 15"
                    className="w-full min-h-[42px] px-3 py-2 bg-white border border-[#D8C7B4] rounded-xl text-[#38271C] focus:outline-none focus:border-[#493222]"
                  />
                </div>
                <div>
                  <label className="font-bold text-[#38271C] block mb-1">
                    Quiz Date *
                  </label>
                  <input
                    type="date"
                    required
                    value={quizDate}
                    onChange={(e) => setQuizDate(e.target.value)}
                    className="w-full min-h-[42px] px-3 py-2 bg-white border border-[#D8C7B4] rounded-xl text-[#38271C] focus:outline-none focus:border-[#493222]"
                  />
                </div>
              </div>
            </div>

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-[#E6D8C7]">
              <button
                type="button"
                onClick={() => setIsCreateModalOpen(false)}
                disabled={isCreating}
                className="min-h-[42px] px-4 py-2 bg-white border border-[#E6D8C7] text-[#38271C] rounded-xl text-xs font-bold cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={isCreating}
                className="min-h-[42px] px-5 py-2 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] rounded-xl text-xs font-bold flex items-center gap-2 cursor-pointer disabled:opacity-60"
              >
                <Plus className="w-4 h-4 text-amber-300" />
                <span>{isCreating ? 'Creating Quiz…' : 'Create Quiz'}</span>
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};
