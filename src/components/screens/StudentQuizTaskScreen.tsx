import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  ClipboardCheck,
  Clock,
  Lock,
  RefreshCw,
  Save,
  Search,
  Send,
  ShieldCheck,
  X,
} from 'lucide-react';
import {
  MarkConflictDetail,
  MarkEntryInputRow,
  QuizMarkEntryTask,
  formatQuizMark,
  isTaskEffectivelyActive,
  validateObtainedMark,
} from '../../lib/quizPolicy';
import {
  QuizApiError,
  RestrictedAssistantQuizSummary,
  RestrictedAssistantStudentRow,
  fetchQuizDetail,
  saveAssistantQuizMarks,
  submitQuizMarkEntryTask,
} from '../../lib/quizService';

interface StudentQuizTaskScreenProps {
  activeTasks: QuizMarkEntryTask[];
  onBack: () => void;
  onTasksChanged: () => void;
}

function formatExpiry(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export const StudentQuizTaskScreen: React.FC<StudentQuizTaskScreenProps> = ({
  activeTasks,
  onBack,
  onTasksChanged,
}) => {
  const [selectedTaskId, setSelectedTaskId] = useState<string>(() => activeTasks[0]?.id || '');
  const [quiz, setQuiz] = useState<RestrictedAssistantQuizSummary | null>(null);
  const [students, setStudents] = useState<RestrictedAssistantStudentRow[]>([]);
  const [activeTask, setActiveTask] = useState<QuizMarkEntryTask | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [draftInputs, setDraftInputs] = useState<Record<string, string>>({});
  const [draftErrors, setDraftErrors] = useState<Record<string, string>>({});
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [conflicts, setConflicts] = useState<MarkConflictDetail[]>([]);

  const [isSaving, setIsSaving] = useState<boolean>(false);
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  const [showSubmitModal, setShowSubmitModal] = useState<boolean>(false);
  const [submittedSummary, setSubmittedSummary] = useState<{
    quizName: string;
    totalStudents: number;
    enteredCount: number;
    blankCount: number;
  } | null>(null);

  const [bannerSuccess, setBannerSuccess] = useState<string | null>(null);
  const [bannerError, setBannerError] = useState<string | null>(null);

  // Keep selectedTaskId synced with currently active tasks
  useEffect(() => {
    if (activeTasks.length === 0) return;
    if (!selectedTaskId || !activeTasks.some((t) => t.id === selectedTaskId)) {
      setSelectedTaskId(activeTasks[0].id);
    }
  }, [activeTasks, selectedTaskId]);

  const currentTaskFromList = useMemo(
    () => activeTasks.find((t) => t.id === selectedTaskId) || activeTasks[0] || null,
    [activeTasks, selectedTaskId]
  );

  const loadTaskDetail = useCallback(async () => {
    if (!currentTaskFromList) {
      setIsLoading(false);
      setQuiz(null);
      setStudents([]);
      setActiveTask(null);
      return;
    }

    setIsLoading(true);
    setLoadError(null);
    setBannerError(null);
    setBannerSuccess(null);
    setConflicts([]);

    try {
      const detail = await fetchQuizDetail(currentTaskFromList.quizId);
      if (detail.actorRole !== 'assistant') {
        setLoadError('Temporary assistant access is no longer active for this quiz.');
        onTasksChanged();
        return;
      }
      setQuiz(detail.quiz);
      setStudents(detail.students);
      setActiveTask(detail.activeTask);
      setDraftInputs({});
      setDraftErrors({});
    } catch (err: any) {
      setLoadError(
        err?.message ||
          'This temporary quiz mark-entry assignment is no longer available (it may have been revoked, submitted, expired, or finalized).'
      );
      onTasksChanged();
    } finally {
      setIsLoading(false);
    }
  }, [currentTaskFromList?.id, currentTaskFromList?.quizId, onTasksChanged]);

  useEffect(() => {
    if (submittedSummary) return;
    void loadTaskDetail();
  }, [loadTaskDetail, submittedSummary]);

  const filteredStudents = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return students;
    return students.filter(
      (row) =>
        row.studentNameSnapshot.toLowerCase().includes(q) ||
        row.rollNumberSnapshot.toLowerCase().includes(q)
    );
  }, [students, searchQuery]);

  const unsavedCount = Object.keys(draftInputs).length;
  const hasValidationErrors = Object.keys(draftErrors).length > 0;

  const progressCounts = useMemo(() => {
    let entered = 0;
    let blank = 0;
    for (const row of students) {
      const hasDraft = Object.prototype.hasOwnProperty.call(draftInputs, row.studentUid);
      if (hasDraft) {
        const val = draftInputs[row.studentUid].trim();
        if (val === '') blank += 1;
        else entered += 1;
      } else if (row.entryStatus === 'blank' || row.obtainedMarks === null) {
        blank += 1;
      } else {
        entered += 1;
      }
    }
    return { total: students.length, entered, blank };
  }, [students, draftInputs]);

  const getDisplayValue = (row: RestrictedAssistantStudentRow): string => {
    if (Object.prototype.hasOwnProperty.call(draftInputs, row.studentUid)) {
      return draftInputs[row.studentUid];
    }
    return row.obtainedMarks === null || row.obtainedMarks === undefined
      ? ''
      : formatQuizMark(row.obtainedMarks);
  };

  const handleMarkChange = (row: RestrictedAssistantStudentRow, rawVal: string) => {
    if (!quiz || row.isTeacherLocked) return;
    setBannerError(null);
    setBannerSuccess(null);

    const currentCanonical =
      row.obtainedMarks === null || row.obtainedMarks === undefined
        ? ''
        : formatQuizMark(row.obtainedMarks);

    if (rawVal.trim() === currentCanonical) {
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

    setDraftInputs((prev) => ({ ...prev, [row.studentUid]: rawVal }));
    const check = validateObtainedMark(rawVal, quiz.totalMarks);
    if (!check.ok) {
      setDraftErrors((prev) => ({ ...prev, [row.studentUid]: check.error }));
    } else {
      setDraftErrors((prev) => {
        const next = { ...prev };
        delete next[row.studentUid];
        return next;
      });
    }
  };

  const collectValidatedDraftEntries = (): {
    ok: true;
    entries: MarkEntryInputRow[];
  } | { ok: false } => {
    if (!quiz) return { ok: false };
    const rowByUid = new Map(students.map((s) => [s.studentUid, s]));
    const newErrors: Record<string, string> = {};
    const entries: MarkEntryInputRow[] = [];

    for (const [studentUid, rawVal] of Object.entries(draftInputs)) {
      const row = rowByUid.get(studentUid);
      if (!row || row.isTeacherLocked) continue;

      const check = validateObtainedMark(rawVal, quiz.totalMarks);
      if (!check.ok) {
        newErrors[studentUid] = check.error;
      } else {
        entries.push({
          studentUid,
          obtainedMarks: check.value,
          expectedVersion: row.version,
        });
      }
    }

    if (Object.keys(newErrors).length > 0) {
      setDraftErrors(newErrors);
      setBannerError('Please correct the highlighted mark values before continuing.');
      return { ok: false };
    }
    return { ok: true, entries };
  };

  const handleSaveProgress = async () => {
    if (!quiz || !activeTask || isSaving || unsavedCount === 0) return;
    const validated = collectValidatedDraftEntries();
    if (!validated.ok || validated.entries.length === 0) return;

    setIsSaving(true);
    setBannerError(null);
    setBannerSuccess(null);
    setConflicts([]);

    try {
      const res = await saveAssistantQuizMarks(quiz.id, activeTask.id, validated.entries);
      setActiveTask(res.task);
      setStudents(res.students);
      setQuiz((prev) =>
        prev
          ? {
              ...prev,
              rosterCount: res.progress.rosterCount,
              enteredCount: res.progress.enteredCount,
              blankCount: res.progress.blankCount,
            }
          : prev
      );
      setDraftInputs({});
      setDraftErrors({});
      setBannerSuccess(
        `Progress saved (${res.savedCount} ${res.savedCount === 1 ? 'mark' : 'marks'} stored).`
      );
    } catch (err: any) {
      if (err instanceof QuizApiError && err.status === 409 && err.conflicts?.length) {
        setConflicts(err.conflicts);
        if (err.latestStudents && err.latestStudents.length > 0) {
          setStudents(err.latestStudents as RestrictedAssistantStudentRow[]);
        }
        setBannerError(
          'Some rows were updated by your teacher while you were editing. Those latest values have been refreshed—please review and save remaining marks.'
        );
      } else {
        setBannerError(err?.message || 'Failed to save progress.');
        if (err instanceof QuizApiError && (err.status === 403 || err.status === 409)) {
          onTasksChanged();
        }
      }
    } finally {
      setIsSaving(false);
    }
  };

  const handleConfirmSubmit = async () => {
    if (!quiz || !activeTask || isSubmitting) return;
    const validated = collectValidatedDraftEntries();
    if (!validated.ok) {
      setShowSubmitModal(false);
      return;
    }

    setIsSubmitting(true);
    setBannerError(null);

    try {
      const res = await submitQuizMarkEntryTask(quiz.id, activeTask.id, validated.entries);
      setShowSubmitModal(false);
      setDraftInputs({});
      setDraftErrors({});
      setSubmittedSummary({
        quizName: quiz.quizName,
        totalStudents: res.summary.totalStudents,
        enteredCount: res.summary.enteredCount,
        blankCount: res.summary.blankCount,
      });
      onTasksChanged();
    } catch (err: any) {
      setShowSubmitModal(false);
      if (err instanceof QuizApiError && err.status === 409 && err.conflicts?.length) {
        setConflicts(err.conflicts);
        if (err.latestStudents && err.latestStudents.length > 0) {
          setStudents(err.latestStudents as RestrictedAssistantStudentRow[]);
        }
        setBannerError(
          'Some rows were updated by your teacher before submission. Refresh has loaded the latest marks—review and submit again.'
        );
      } else {
        setBannerError(err?.message || 'Failed to submit marks to your teacher.');
        if (err instanceof QuizApiError && err.status === 403) {
          onTasksChanged();
        }
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  // Post-Submission Confirmation Screen (temporary access ended)
  if (submittedSummary) {
    return (
      <div className="max-w-xl mx-auto bg-[#FFFDF9] border border-[#E6D8C7] rounded-3xl p-6 sm:p-8 shadow-sm text-center space-y-4">
        <div className="w-14 h-14 rounded-2xl bg-[#EAF2E9] text-[#4E6B4B] flex items-center justify-center mx-auto border border-[#668064]/30">
          <CheckCircle2 className="w-7 h-7" />
        </div>
        <div className="space-y-1.5">
          <h1 className="text-lg font-bold font-serif text-[#38271C]">
            Quiz Marks Submitted to Teacher
          </h1>
          <p className="text-xs text-[#493222] leading-relaxed">
            Your mark entries for <strong>{submittedSummary.quizName}</strong> have been submitted for teacher review. Your temporary <strong>Manage Quiz</strong> access has ended automatically.
          </p>
        </div>

        <div className="p-3.5 bg-[#F8F0E5] border border-[#E6D8C7] rounded-2xl text-xs space-y-1 text-left">
          <div className="flex justify-between">
            <span className="text-[#806A56]">Total Students:</span>
            <strong className="text-[#38271C]">{submittedSummary.totalStudents}</strong>
          </div>
          <div className="flex justify-between">
            <span className="text-[#806A56]">Marks Recorded:</span>
            <strong className="text-[#4E6B4B]">{submittedSummary.enteredCount}</strong>
          </div>
          <div className="flex justify-between">
            <span className="text-[#806A56]">Left Blank (for Teacher Review):</span>
            <strong className="text-[#493222]">{submittedSummary.blankCount}</strong>
          </div>
        </div>

        <button
          type="button"
          onClick={onBack}
          className="min-h-[44px] px-5 py-2.5 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] rounded-xl text-xs font-bold inline-flex items-center gap-2 cursor-pointer"
        >
          <ArrowLeft className="w-4 h-4" />
          <span>Return to Student Portal</span>
        </button>
      </div>
    );
  }

  // No active tasks remaining
  if (!currentTaskFromList || !isTaskEffectivelyActive(currentTaskFromList, Date.now())) {
    return (
      <div className="max-w-xl mx-auto bg-[#FFFDF9] border border-[#E6D8C7] rounded-3xl p-6 text-center space-y-4 shadow-xs">
        <div className="w-12 h-12 rounded-2xl bg-[#EFE3D3] text-[#493222] flex items-center justify-center mx-auto">
          <Lock className="w-6 h-6" />
        </div>
        <div className="space-y-1">
          <h2 className="text-base font-bold text-[#38271C]">
            No Active Quiz Mark-Entry Task
          </h2>
          <p className="text-xs text-[#806A56] leading-relaxed">
            Your temporary mark-entry assignment has either been submitted, revoked by the teacher, expired, or finalized. Your Student Portal access remains unaffected.
          </p>
        </div>
        <button
          type="button"
          onClick={onBack}
          className="min-h-[44px] px-5 py-2 bg-[#493222] text-[#FFF9F1] rounded-xl text-xs font-bold inline-flex items-center gap-2 cursor-pointer"
        >
          <ArrowLeft className="w-4 h-4" />
          <span>Return to Student Portal</span>
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {/* Header Card */}
      <div className="bg-[#FFFDF9] border border-[#E6D8C7] rounded-3xl p-4 sm:p-5 shadow-xs space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <button
            type="button"
            onClick={onBack}
            className="min-h-[40px] px-3 py-1.5 bg-[#FFF9F1] hover:bg-[#EFE3D3] border border-[#E6D8C7] text-[#38271C] rounded-xl text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer"
          >
            <ArrowLeft className="w-4 h-4" />
            <span>Back to Student Portal</span>
          </button>

          <span className="px-2.5 py-1 bg-amber-100 text-amber-900 border border-amber-300 rounded-lg text-[10px] font-extrabold uppercase tracking-wider inline-flex items-center gap-1">
            <Clock className="w-3 h-3" />
            <span>Temporary Task · Expires {formatExpiry(currentTaskFromList.expiresAt)}</span>
          </span>
        </div>

        {/* Selector if student has multiple active temporary tasks */}
        {activeTasks.length > 1 && (
          <div className="flex items-center gap-2 overflow-x-auto pb-1">
            {activeTasks.map((task) => (
              <button
                key={task.id}
                type="button"
                onClick={() => setSelectedTaskId(task.id)}
                className={`min-h-[38px] px-3 py-1.5 rounded-xl text-xs font-bold border whitespace-nowrap cursor-pointer ${
                  task.id === currentTaskFromList.id
                    ? 'bg-[#493222] text-[#FFF9F1] border-[#493222]'
                    : 'bg-white text-[#38271C] border-[#E6D8C7] hover:bg-[#F8F0E5]'
                }`}
              >
                {task.quizName} ({task.subjectCode || task.subjectName})
              </button>
            ))}
          </div>
        )}

        <div className="space-y-1">
          <h1 className="text-lg sm:text-xl font-bold font-serif text-[#38271C]">
            Manage Quiz: {quiz?.quizName || currentTaskFromList.quizName}
          </h1>
          <p className="text-xs text-[#806A56] font-medium">
            {currentTaskFromList.subjectName}
            {currentTaskFromList.subjectCode ? ` (${currentTaskFromList.subjectCode})` : ''} ·{' '}
            <strong className="text-[#493222]">{currentTaskFromList.assignedClass}</strong> · Teacher:{' '}
            {currentTaskFromList.teacherName} · Total Marks:{' '}
            <strong className="text-[#38271C]">
              {formatQuizMark(quiz?.totalMarks ?? currentTaskFromList.totalMarks)}
            </strong>
          </p>
        </div>

        <div className="p-3 bg-[#F8F0E5] border border-[#E6D8C7] rounded-2xl text-[11px] text-[#493222] flex items-start gap-2">
          <ShieldCheck className="w-4 h-4 text-[#493222] shrink-0 mt-0.5" />
          <span>
            Enter marks for the class below, including your own row if needed. Marks already entered by your teacher cannot be overwritten. Leave absent/missing marks blank—only your teacher finalizes results.
          </span>
        </div>

        {/* Progress Bar */}
        {!isLoading && quiz && (
          <div className="space-y-1">
            <div className="flex justify-between text-[11px] font-semibold">
              <span className="text-[#493222]">
                Entered: {progressCounts.entered} / {progressCounts.total}
              </span>
              <span className="text-[#806A56]">Blank: {progressCounts.blank}</span>
            </div>
            <div className="h-2 bg-[#EFE3D3] rounded-full overflow-hidden">
              <div
                className="h-full bg-[#668064] transition-all"
                style={{
                  width:
                    progressCounts.total > 0
                      ? `${Math.min(100, Math.round((progressCounts.entered / progressCounts.total) * 100))}%`
                      : '0%',
                }}
              />
            </div>
          </div>
        )}
      </div>

      {/* Feedback Banners */}
      {bannerSuccess && (
        <div
          role="status"
          className="p-3.5 bg-[#EAF2E9] border border-[#668064]/40 text-[#344E32] rounded-2xl text-xs font-semibold flex items-center justify-between gap-2"
        >
          <div className="flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 text-[#4E6B4B] shrink-0" />
            <span>{bannerSuccess}</span>
          </div>
          <button type="button" onClick={() => setBannerSuccess(null)} className="cursor-pointer">
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {(bannerError || loadError) && (
        <div
          role="alert"
          className="p-3.5 bg-[#FDE8E4] border border-[#C84B31]/40 text-[#8F2F1B] rounded-2xl text-xs font-semibold flex items-start justify-between gap-2"
        >
          <div className="flex items-start gap-2">
            <AlertCircle className="w-4 h-4 text-[#C84B31] shrink-0 mt-0.5" />
            <span>{bannerError || loadError}</span>
          </div>
          <button
            type="button"
            onClick={() => void loadTaskDetail()}
            className="underline font-bold shrink-0 cursor-pointer"
          >
            Refresh
          </button>
        </div>
      )}

      {conflicts.length > 0 && (
        <div className="p-3.5 bg-amber-50 border border-amber-300 rounded-2xl text-xs text-amber-950 space-y-1.5">
          <div className="flex items-center gap-1.5 font-bold">
            <AlertTriangle className="w-4 h-4 text-amber-700" />
            <span>Protected / Updated Rows</span>
          </div>
          <ul className="list-disc pl-5 space-y-0.5">
            {conflicts.map((c) => (
              <li key={c.studentUid}>{c.message}</li>
            ))}
          </ul>
        </div>
      )}

      {/* Main Restricted Marks Entry Table */}
      {isLoading ? (
        <div className="bg-[#FFFDF9] border border-[#E6D8C7] rounded-3xl p-8 text-center space-y-2">
          <RefreshCw className="w-5 h-5 text-[#493222] animate-spin mx-auto" />
          <p className="text-xs text-[#806A56]">Loading class student list...</p>
        </div>
      ) : quiz ? (
        <div className="bg-[#FFFDF9] border border-[#E6D8C7] rounded-3xl p-4 sm:p-5 shadow-xs space-y-4">
          <div className="relative">
            <Search className="w-4 h-4 text-[#806A56] absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search classmate by name or roll number..."
              className="w-full min-h-[42px] pl-9 pr-3 py-2 bg-[#FFF9F1] border border-[#E6D8C7] rounded-xl text-xs text-[#38271C] placeholder:text-[#806A56] focus:outline-none focus:border-[#493222]"
            />
          </div>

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
                  <th className="py-2.5 px-3">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E6D8C7]/70 text-xs">
                {filteredStudents.map((row, idx) => {
                  const locked = row.isTeacherLocked;
                  const inputVal = getDisplayValue(row);
                  const rowErr = draftErrors[row.studentUid];
                  const isDirty = Object.prototype.hasOwnProperty.call(
                    draftInputs,
                    row.studentUid
                  );

                  return (
                    <tr
                      key={row.studentUid}
                      className={
                        isDirty
                          ? 'bg-amber-50/50'
                          : idx % 2 === 0
                          ? 'bg-white'
                          : 'bg-[#FFFDF9]'
                      }
                    >
                      <td className="py-2.5 px-3 font-mono text-[11px] text-[#806A56]">
                        {idx + 1}
                      </td>
                      <td className="py-2.5 px-3 font-mono font-bold text-[#38271C] whitespace-nowrap">
                        {row.rollNumberSnapshot || '—'}
                      </td>
                      <td className="py-2.5 px-3 font-semibold text-[#38271C]">
                        <span>{row.studentNameSnapshot}</span>
                        {row.isOwnRow && (
                          <span className="ml-1.5 px-1.5 py-0.5 bg-[#493222] text-[#FFF9F1] rounded-sm text-[9px] font-bold">
                            You
                          </span>
                        )}
                      </td>
                      <td className="py-2 px-3">
                        {locked ? (
                          <div className="inline-flex items-center gap-1.5 px-2.5 py-1.5 bg-[#F8F0E5] border border-[#E6D8C7] rounded-lg text-xs font-mono font-bold text-[#806A56]">
                            <Lock className="w-3 h-3 shrink-0" />
                            <span>
                              {row.obtainedMarks !== null
                                ? formatQuizMark(row.obtainedMarks)
                                : 'Locked'}
                            </span>
                          </div>
                        ) : (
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
                              <span className="text-[10px] font-semibold text-[#C84B31] block">
                                {rowErr}
                              </span>
                            )}
                          </div>
                        )}
                      </td>
                      <td className="py-2.5 px-3">
                        {row.isTeacherLocked ? (
                          <span className="px-2 py-0.5 bg-[#EFE3D3] text-[#493222] border border-[#D8C7B4] rounded-md text-[10px] font-bold">
                            Entered by Teacher
                          </span>
                        ) : row.entryStatus === 'entered' ? (
                          <span className="px-2 py-0.5 bg-[#EAF2E9] text-[#4E6B4B] border border-[#668064]/30 rounded-md text-[10px] font-bold">
                            Saved
                          </span>
                        ) : (
                          <span className="px-2 py-0.5 bg-[#F8F0E5] text-[#806A56] border border-[#E6D8C7] rounded-md text-[10px] font-bold">
                            Not Entered
                          </span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {/* Save Progress & Submit Marks Action Bar */}
          <div className="pt-2 border-t border-[#E6D8C7] flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
            <span className="text-xs text-[#806A56]">
              {unsavedCount > 0
                ? `${unsavedCount} unsaved ${unsavedCount === 1 ? 'change' : 'changes'}`
                : 'Save progress anytime or submit when finished.'}
            </span>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => void handleSaveProgress()}
                disabled={unsavedCount === 0 || hasValidationErrors || isSaving}
                className="min-h-[42px] px-4 py-2 bg-white hover:bg-[#F8F0E5] border border-[#493222] text-[#493222] rounded-xl text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
              >
                <Save className="w-4 h-4" />
                <span>{isSaving ? 'Saving…' : 'Save Progress'}</span>
              </button>

              <button
                type="button"
                onClick={() => setShowSubmitModal(true)}
                disabled={hasValidationErrors || isSubmitting || isSaving}
                className="min-h-[42px] px-4 py-2 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] rounded-xl text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
              >
                <Send className="w-4 h-4 text-amber-300" />
                <span>Submit Marks</span>
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {/* Submit Marks Confirmation Modal */}
      {showSubmitModal && quiz && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/55 backdrop-blur-xs"
          role="dialog"
          aria-modal="true"
          aria-label="Confirm Quiz Marks Submission"
        >
          <div className="bg-[#FFFDF9] border border-[#E6D8C7] rounded-3xl max-w-md w-full p-5 shadow-2xl space-y-4">
            <div className="flex items-start gap-2.5">
              <div className="w-10 h-10 rounded-xl bg-[#493222] text-amber-300 flex items-center justify-center shrink-0">
                <ClipboardCheck className="w-5 h-5" />
              </div>
              <div>
                <h3 className="text-base font-bold text-[#38271C]">
                  Submit Marks to Teacher?
                </h3>
                <p className="text-xs text-[#806A56]">{quiz.quizName}</p>
              </div>
            </div>

            <div className="p-3.5 bg-[#F8F0E5] border border-[#E6D8C7] rounded-2xl text-xs space-y-1">
              <div className="flex justify-between">
                <span>Total Students:</span>
                <strong>{progressCounts.total}</strong>
              </div>
              <div className="flex justify-between">
                <span>Marks Entered:</span>
                <strong className="text-[#4E6B4B]">{progressCounts.entered}</strong>
              </div>
              <div className="flex justify-between">
                <span>Remaining Blank:</span>
                <strong>{progressCounts.blank}</strong>
              </div>
            </div>

            <p className="text-xs text-[#493222] leading-relaxed">
              Submitting sends all entered marks to your teacher for review. Any blank marks will remain blank until your teacher reviews and finalizes the quiz. Once submitted, your temporary <strong>Manage Quiz</strong> access will end immediately.
            </p>

            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowSubmitModal(false)}
                disabled={isSubmitting}
                className="min-h-[42px] px-4 py-2 bg-white border border-[#E6D8C7] text-[#38271C] rounded-xl text-xs font-bold cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void handleConfirmSubmit()}
                disabled={isSubmitting}
                className="min-h-[42px] px-4 py-2 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] rounded-xl text-xs font-bold cursor-pointer disabled:opacity-60"
              >
                {isSubmitting ? 'Submitting…' : 'Confirm Submit Marks'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
