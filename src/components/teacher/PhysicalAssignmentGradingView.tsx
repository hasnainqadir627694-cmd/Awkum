import React, { useState, useMemo, useRef, useEffect } from 'react';
import {
  Search,
  Save,
  CheckCircle2,
  AlertCircle,
  FileSpreadsheet,
  Download,
  Image as ImageIcon,
  Eye,
  ShieldCheck,
  Users,
  X,
  ClipboardCheck,
  Sparkles,
} from 'lucide-react';
import { AssignmentItem } from '../../data/portalData';
import { SubjectConfig, AdminUser, StudentGender } from '../../data/adminData';
import { ClassStudentItem } from '../../data/classRosterData';
import {
  TeacherSubmissionItem,
  savePhysicalAssignmentDraftMarks,
  finalizePhysicalAssignmentResults,
} from '../../lib/teacherService';
import {
  computePhysicalGradingSummary,
  PhysicalRosterGradingRow,
} from '../../lib/assignmentSubmissionPolicy';
import { UserAvatar } from '../common/UserAvatar';
import { StudentGenderIcon, partitionRecordsByGender } from '../common/StudentGenderIcon';

interface PhysicalAssignmentGradingViewProps {
  assignment: AssignmentItem;
  selectedSubject: SubjectConfig;
  teacher: AdminUser;
  teacherScopeSubjects: SubjectConfig[];
  eligibleStudents: ClassStudentItem[];
  submissions: TeacherSubmissionItem[];
  isLoading: boolean;
  onPreviewPdf: () => void;
  onExportPdf: () => void;
  onPreviewPng: () => void;
  onExportPng: () => void;
}

export const PhysicalAssignmentGradingView: React.FC<PhysicalAssignmentGradingViewProps> = ({
  assignment,
  selectedSubject,
  teacher,
  teacherScopeSubjects,
  eligibleStudents,
  submissions,
  isLoading,
  onPreviewPdf,
  onExportPdf,
  onPreviewPng,
  onExportPng,
}) => {
  type PhysicalFilter = 'All' | 'Marked' | 'Unmarked';

  const [activeGenderTab, setActiveGenderTab] = useState<StudentGender>('male');
  const [hasUserPickedGenderTab, setHasUserPickedGenderTab] = useState(false);
  const [filterTab, setFilterTab] = useState<PhysicalFilter>('All');
  const [searchQuery, setSearchQuery] = useState('');
  const [draftMarksMap, setDraftMarksMap] = useState<Record<string, string>>({});

  const [isSavingDraft, setIsSavingDraft] = useState(false);
  const [isFinalizing, setIsFinalizing] = useState(false);
  const [showFinalizeModal, setShowFinalizeModal] = useState(false);
  const [statusMessage, setStatusMessage] = useState<{
    type: 'success' | 'error';
    text: string;
  } | null>(null);

  const inputRefs = useRef<Record<string, HTMLInputElement | null>>({});
  const maxMarks = assignment.totalMarks || 10;
  const resultsFinalized = Boolean(assignment.resultsFinalized);

  // Reset draft map if assignment changes
  useEffect(() => {
    setDraftMarksMap({});
    setStatusMessage(null);
    setShowFinalizeModal(false);
    setHasUserPickedGenderTab(false);
    setActiveGenderTab('male');
  }, [assignment.id]);

  const summary = useMemo(
    () =>
      computePhysicalGradingSummary({
        assignmentId: assignment.id,
        eligibleRoster: eligibleStudents,
        submissions,
        draftMarksMap,
        maxMarks,
        resultsFinalized,
      }),
    [assignment.id, eligibleStudents, submissions, draftMarksMap, maxMarks, resultsFinalized]
  );

  const { male: maleRows, female: femaleRows } = useMemo(
    () => partitionRecordsByGender(summary.rows, (row) => row.student.gender),
    [summary.rows]
  );

  useEffect(() => {
    if (hasUserPickedGenderTab) return;
    if (maleRows.length === 0 && femaleRows.length > 0) {
      setActiveGenderTab('female');
    }
  }, [hasUserPickedGenderTab, maleRows.length, femaleRows.length]);

  const activeGenderRows = activeGenderTab === 'female' ? femaleRows : maleRows;
  const activeGenderLabel = activeGenderTab === 'female' ? 'Girls' : 'Boys';

  const activeGenderMetrics = useMemo(() => {
    const marked = activeGenderRows.filter((r) => r.isMarked);
    const unmarkedCount = activeGenderRows.length - marked.length;
    const numericScores = marked
      .map((r) => r.effectiveMark)
      .filter((v): v is number => v !== null && !Number.isNaN(v));
    const averageMarks =
      numericScores.length > 0
        ? Number((numericScores.reduce((acc, v) => acc + v, 0) / numericScores.length).toFixed(1))
        : null;
    const highestMark = numericScores.length > 0 ? Math.max(...numericScores) : null;
    return {
      totalEligible: activeGenderRows.length,
      markedCount: marked.length,
      unmarkedCount,
      averageMarks,
      highestMark,
      dirtyCount: activeGenderRows.filter((r) => r.isDirty).length,
      maleMarkedCount: maleRows.filter((r) => r.isMarked).length,
      femaleMarkedCount: femaleRows.filter((r) => r.isMarked).length,
    };
  }, [activeGenderRows, maleRows, femaleRows]);

  const q = searchQuery.toLowerCase().trim();
  const visibleRows = useMemo(() => {
    return activeGenderRows.filter((row) => {
      if (filterTab === 'Marked' && !row.isMarked) return false;
      if (filterTab === 'Unmarked' && row.isMarked) return false;
      if (q) {
        const matchName = row.student.name.toLowerCase().includes(q);
        const matchRoll = (row.student.rollNumber || '').toLowerCase().includes(q);
        const matchEmail = (row.student.email || '').toLowerCase().includes(q);
        return matchName || matchRoll || matchEmail;
      }
      return true;
    });
  }, [activeGenderRows, filterTab, q]);

  const handleMarkChange = (studentKey: string, val: string) => {
    setStatusMessage(null);
    setDraftMarksMap((prev) => ({
      ...prev,
      [studentKey]: val,
    }));
  };

  const handleKeyDownEnter = (e: React.KeyboardEvent<HTMLInputElement>, currentIdx: number) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      const nextRow = visibleRows[currentIdx + 1];
      if (nextRow) {
        const nextEl = inputRefs.current[nextRow.studentKey];
        if (nextEl) {
          nextEl.focus();
          nextEl.select();
        }
      }
    }
  };

  const handleSaveDraft = async () => {
    setStatusMessage(null);
    if (summary.hasValidationErrors) {
      setStatusMessage({
        type: 'error',
        text: `Please fix highlighted invalid marks (must be between 0 and ${maxMarks}) before saving.`,
      });
      return;
    }

    const dirtyEntries: Record<string, string> = {};
    summary.rows.forEach((row) => {
      if (row.isDirty) {
        dirtyEntries[row.studentKey] = row.draftRawValue;
      }
    });

    if (Object.keys(dirtyEntries).length === 0) {
      setStatusMessage({
        type: 'success',
        text: 'All entered marks are already saved.',
      });
      return;
    }

    setIsSavingDraft(true);
    try {
      const res = await savePhysicalAssignmentDraftMarks({
        assignment,
        eligibleRoster: eligibleStudents,
        draftMarksMap: dirtyEntries,
        existingSubmissions: submissions,
        teacherName: teacher.name,
        teacherEmail: teacher.email,
      });

      if (!res.success) {
        setStatusMessage({
          type: 'error',
          text: res.error || 'Could not save marks. Please retry.',
        });
      } else {
        setDraftMarksMap({});
        setStatusMessage({
          type: 'success',
          text: resultsFinalized
            ? `Saved ${res.savedCount} mark update${res.savedCount === 1 ? '' : 's'} and updated published results.`
            : `Saved draft progress for ${res.savedCount} student${res.savedCount === 1 ? '' : 's'}. Unmarked students remain pending until you finalize.`,
        });
      }
    } catch (err: any) {
      setStatusMessage({
        type: 'error',
        text: err?.message || 'Unexpected error while saving marks.',
      });
    } finally {
      setIsSavingDraft(false);
    }
  };

  const handleOpenFinalizeDialog = () => {
    setStatusMessage(null);
    if (summary.hasValidationErrors) {
      setStatusMessage({
        type: 'error',
        text: `Please fix invalid marks (must be between 0 and ${maxMarks}) before finalizing.`,
      });
      return;
    }
    if (summary.totalEligible === 0) {
      setStatusMessage({
        type: 'error',
        text: 'Cannot finalize because no enrolled students exist for this class/section yet.',
      });
      return;
    }
    setShowFinalizeModal(true);
  };

  const handleConfirmFinalize = async () => {
    setIsFinalizing(true);
    setStatusMessage(null);
    try {
      const res = await finalizePhysicalAssignmentResults({
        assignment,
        eligibleRoster: eligibleStudents,
        existingSubmissions: submissions,
        draftMarksMap,
        teacherName: teacher.name,
        teacherEmail: teacher.email,
        teacherUid: teacher.uid,
      });

      if (!res.success) {
        setStatusMessage({
          type: 'error',
          text: res.error || 'Failed to finalize physical assignment results.',
        });
      } else {
        setDraftMarksMap({});
        setShowFinalizeModal(false);
        setStatusMessage({
          type: 'success',
          text: `Results finalized & published! ${res.markedCount} marked as Physically Submitted, ${res.autoZeroCount} unmarked student${res.autoZeroCount === 1 ? '' : 's'} automatically received 0 / ${maxMarks}.`,
        });
      }
    } catch (err: any) {
      setStatusMessage({
        type: 'error',
        text: err?.message || 'Unexpected error while finalizing results.',
      });
    } finally {
      setIsFinalizing(false);
    }
  };

  const renderRowStatusBadge = (row: PhysicalRosterGradingRow) => {
    if (row.validationError) {
      return (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 bg-[#FDE8E4] border border-[#F5C2B8] text-[#C84B31] text-[10px] font-bold rounded-md">
          <AlertCircle className="w-3 h-3 shrink-0" />
          <span>{row.validationError}</span>
        </span>
      );
    }
    if (row.isMarked) {
      return (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 bg-[#EAF2E9] border border-[#C5DCC3] text-[#446342] text-[10px] font-bold rounded-md">
          <CheckCircle2 className="w-3 h-3 shrink-0" />
          <span>Submitted · Marked</span>
        </span>
      );
    }
    if (row.isAutoZeroed) {
      return (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 bg-[#FDE8E4] border border-[#F5C2B8] text-[#C84B31] text-[10px] font-bold rounded-md">
          <span>0 · Auto-Zero (Not Submitted)</span>
        </span>
      );
    }
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 bg-[#EFE3D3] border border-[#D8C7B4] text-[#806A56] text-[10px] font-bold rounded-md">
        <span>Unmarked · Pending</span>
      </span>
    );
  };

  return (
    <div className="space-y-4">
      {/* 1. Physical Grading Control Banner & KPI Strip */}
      <div className="p-5 bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl shadow-2xs space-y-4">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          <div className="space-y-1">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="px-2.5 py-0.5 bg-[#493222] text-[#FFF9F1] text-[10px] font-bold uppercase tracking-wider rounded-md">
                Physical / Hardcopy Grading Sheet
              </span>
              {resultsFinalized ? (
                <span className="px-2.5 py-0.5 bg-[#EAF2E9] border border-[#C5DCC3] text-[#446342] text-[10px] font-bold uppercase tracking-wider rounded-md inline-flex items-center gap-1">
                  <ShieldCheck className="w-3 h-3" />
                  <span>Results Finalized &amp; Published</span>
                </span>
              ) : (
                <span className="px-2.5 py-0.5 bg-amber-100 border border-amber-200 text-amber-900 text-[10px] font-bold uppercase tracking-wider rounded-md">
                  Draft Grading · Auto-Zero on Finalize
                </span>
              )}
            </div>
            <p className="text-xs text-[#806A56] leading-relaxed">
              Online submission is disabled for students. Enter marks directly for every student who handed in a hardcopy — entering marks automatically counts them as submitted. Leaving a student blank assigns <strong className="text-[#C84B31]">0 / {maxMarks}</strong> automatically when you click <strong>Finalize &amp; Publish Results</strong>.
            </p>
            {assignment.physicalInstructions && (
              <p className="text-[11px] font-medium text-[#493222] bg-[#F8F0E5] border border-[#E6D8C7] px-3 py-1.5 rounded-xl inline-block mt-1">
                Hand-In Note: {assignment.physicalInstructions}
              </p>
            )}
          </div>

          {/* Primary Save & Finalize Actions */}
          <div className="flex items-center gap-2 flex-wrap shrink-0">
            <button
              type="button"
              onClick={handleSaveDraft}
              disabled={isSavingDraft || isFinalizing || summary.hasValidationErrors}
              className="px-3.5 py-2 bg-white hover:bg-[#F8F0E5] border border-[#D8C7B4] text-[#493222] rounded-xl text-xs font-bold transition-all flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              <Save className="w-3.5 h-3.5" />
              <span>
                {isSavingDraft
                  ? 'Saving...'
                  : resultsFinalized
                  ? 'Save Mark Updates'
                  : 'Save Draft Progress'}
              </span>
            </button>

            <button
              type="button"
              onClick={handleOpenFinalizeDialog}
              disabled={isFinalizing || isSavingDraft || summary.hasValidationErrors || summary.totalEligible === 0}
              className="px-4 py-2 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] rounded-xl text-xs font-bold transition-all flex items-center gap-1.5 shadow-xs cursor-pointer disabled:opacity-50 active:scale-95"
            >
              <ClipboardCheck className="w-4 h-4 text-amber-300" />
              <span>
                {resultsFinalized ? 'Re-Finalize & Publish' : 'Finalize & Publish Results'}
              </span>
            </button>
          </div>
        </div>

        {/* Status Notification Banner */}
        {statusMessage && (
          <div
            className={`p-3 rounded-2xl text-xs font-semibold flex items-center justify-between gap-2 border ${
              statusMessage.type === 'success'
                ? 'bg-[#EAF2E9] border-[#C5DCC3] text-[#446342]'
                : 'bg-[#FDE8E4] border-[#F5C2B8] text-[#C84B31]'
            }`}
          >
            <div className="flex items-center gap-2">
              {statusMessage.type === 'success' ? (
                <CheckCircle2 className="w-4 h-4 shrink-0" />
              ) : (
                <AlertCircle className="w-4 h-4 shrink-0" />
              )}
              <span>{statusMessage.text}</span>
            </div>
            <button
              type="button"
              onClick={() => setStatusMessage(null)}
              className="p-1 opacity-70 hover:opacity-100 cursor-pointer"
              aria-label="Dismiss message"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {/* Separate Boys & Girls Grading Tabs (Strictly Never Mixed) */}
        <div className="pt-2 border-t border-[#E6D8C7] flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
          <div
            className="grid grid-cols-2 gap-2 p-1 bg-[#F8F0E5] border border-[#E6D8C7] rounded-2xl sm:w-auto"
            role="tablist"
            aria-label="Separate Boys and Girls Physical Grading"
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
              <span>Boys Marks</span>
              <span
                className={`text-[10px] font-mono tabular-nums px-1.5 py-0.5 rounded-md ${
                  activeGenderTab === 'male'
                    ? 'bg-blue-500 text-white'
                    : 'bg-white text-blue-700 border border-blue-200'
                }`}
              >
                {activeGenderMetrics.maleMarkedCount}/{maleRows.length}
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
              <span>Girls Marks</span>
              <span
                className={`text-[10px] font-mono tabular-nums px-1.5 py-0.5 rounded-md ${
                  activeGenderTab === 'female'
                    ? 'bg-pink-500 text-white'
                    : 'bg-white text-pink-700 border border-pink-200'
                }`}
              >
                {activeGenderMetrics.femaleMarkedCount}/{femaleRows.length}
              </span>
            </button>
          </div>

          <span className="text-[11px] font-semibold text-[#806A56]">
            Viewing <strong className="text-[#38271C]">{activeGenderLabel} Only</strong> · Unsaved edits persist when switching tabs
          </span>
        </div>

        {/* KPI Cards with tabular-nums (Scoped to Active Gender Tab) */}
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2.5">
          <div className="p-3 bg-white border border-[#E6D8C7] rounded-2xl text-center">
            <span className="text-[10px] font-bold text-[#806A56] uppercase tracking-wider block">
              Eligible ({activeGenderLabel})
            </span>
            <span className="text-base font-extrabold text-[#38271C] font-mono tabular-nums">
              {activeGenderMetrics.totalEligible}
            </span>
          </div>

          <div className="p-3 bg-[#EAF2E9] border border-[#C5DCC3] rounded-2xl text-center">
            <span className="text-[10px] font-bold text-[#446342] uppercase tracking-wider block">
              Marked / Submitted
            </span>
            <span className="text-base font-extrabold text-[#446342] font-mono tabular-nums">
              {activeGenderMetrics.markedCount}
            </span>
          </div>

          <div className="p-3 bg-[#FDE8E4] border border-[#F5C2B8] rounded-2xl text-center">
            <span className="text-[10px] font-bold text-[#C84B31] uppercase tracking-wider block">
              {resultsFinalized ? 'Auto-Zero (0)' : 'Unmarked Pending'}
            </span>
            <span className="text-base font-extrabold text-[#C84B31] font-mono tabular-nums">
              {activeGenderMetrics.unmarkedCount}
            </span>
          </div>

          <div className="p-3 bg-[#F8F0E5] border border-[#E6D8C7] rounded-2xl text-center">
            <span className="text-[10px] font-bold text-[#806A56] uppercase tracking-wider block">
              {activeGenderLabel} Average
            </span>
            <span className="text-base font-extrabold text-[#493222] font-mono tabular-nums">
              {activeGenderMetrics.averageMarks !== null ? `${activeGenderMetrics.averageMarks} / ${maxMarks}` : 'N/A'}
            </span>
          </div>

          <div className="p-3 bg-[#FFFDF9] border border-[#E6D8C7] rounded-2xl text-center">
            <span className="text-[10px] font-bold text-[#806A56] uppercase tracking-wider block">
              Highest Score
            </span>
            <span className="text-base font-extrabold text-[#493222] font-mono tabular-nums">
              {activeGenderMetrics.highestMark !== null ? `${activeGenderMetrics.highestMark} / ${maxMarks}` : 'N/A'}
            </span>
          </div>

          <div className="p-3 bg-[#EFE3D3]/70 border border-[#D8C7B4] rounded-2xl text-center">
            <span className="text-[10px] font-bold text-[#493222] uppercase tracking-wider block">
              Unsaved Edits
            </span>
            <span className="text-base font-extrabold text-[#493222] font-mono tabular-nums">
              {summary.rows.filter((r) => r.isDirty).length}
            </span>
          </div>
        </div>

        {/* Filter, Search & Export Toolbar */}
        <div className="pt-2 border-t border-[#E6D8C7] flex flex-col md:flex-row md:items-center justify-between gap-3">
          <div className="flex items-center gap-1.5 flex-wrap">
            {(
              [
                { key: 'All', label: `All ${activeGenderLabel}`, count: activeGenderMetrics.totalEligible },
                { key: 'Marked', label: 'Marked / Submitted', count: activeGenderMetrics.markedCount },
                {
                  key: 'Unmarked',
                  label: resultsFinalized ? 'Auto-Zero (0)' : 'Unmarked',
                  count: activeGenderMetrics.unmarkedCount,
                },
              ] as const
            ).map((t) => {
              const active = filterTab === t.key;
              return (
                <button
                  key={t.key}
                  type="button"
                  onClick={() => setFilterTab(t.key)}
                  className={`px-3 py-1.5 rounded-xl text-xs font-bold transition-all cursor-pointer flex items-center gap-1.5 ${
                    active
                      ? 'bg-[#493222] text-[#FFF9F1] shadow-2xs'
                      : 'bg-white border border-[#E6D8C7] text-[#806A56] hover:text-[#38271C]'
                  }`}
                >
                  <span>{t.label}</span>
                  <span
                    className={`text-[10px] px-1.5 py-0.2 rounded-md font-mono tabular-nums ${
                      active ? 'bg-amber-400 text-[#38271C]' : 'bg-[#EFE3D3] text-[#493222]'
                    }`}
                  >
                    {t.count}
                  </span>
                </button>
              );
            })}
          </div>

          <div className="flex items-center gap-2 flex-wrap">
            <div className="relative flex-1 sm:w-56">
              <Search className="w-3.5 h-3.5 text-[#806A56] absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search roll no. or name..."
                className="w-full pl-8 pr-14 py-1.5 bg-white border border-[#D8C7B4] rounded-xl text-xs text-[#38271C] placeholder-[#806A56]/60 focus:outline-none focus:ring-2 focus:ring-[#493222]"
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => setSearchQuery('')}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[11px] font-bold text-[#806A56] hover:text-[#38271C] cursor-pointer"
                >
                  Clear
                </button>
              )}
            </div>

            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={onPreviewPdf}
                className="px-2.5 py-1.5 bg-white hover:bg-[#F8F0E5] border border-[#D8C7B4] text-[#493222] rounded-xl text-xs font-bold flex items-center gap-1 cursor-pointer"
                title="Preview A4 PDF Marks Sheet"
              >
                <Eye className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">PDF</span>
              </button>
              <button
                type="button"
                onClick={onExportPdf}
                className="px-3 py-1.5 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] rounded-xl text-xs font-bold flex items-center gap-1 cursor-pointer"
                title="Download Official A4 PDF Marks Sheet"
              >
                <Download className="w-3.5 h-3.5 text-amber-300" />
                <span>PDF</span>
              </button>
              <button
                type="button"
                onClick={onPreviewPng}
                className="px-2.5 py-1.5 bg-white hover:bg-[#F8F0E5] border border-[#D8C7B4] text-[#493222] rounded-xl text-xs font-bold flex items-center gap-1 cursor-pointer"
                title="Preview High-DPI PNG Marks Sheet"
              >
                <ImageIcon className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">Preview PNG</span>
              </button>
              <button
                type="button"
                onClick={onExportPng}
                className="px-3 py-1.5 bg-[#668064] hover:bg-[#526950] text-white rounded-xl text-xs font-bold flex items-center gap-1 cursor-pointer"
                title="Download High-DPI PNG Results Image"
              >
                <Download className="w-3.5 h-3.5" />
                <span>PNG</span>
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* 2. Section Student Marks Sheet */}
      {isLoading ? (
        <div className="p-8 bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl text-center text-xs text-[#806A56]">
          Loading real-time section roster &amp; saved physical assignment marks...
        </div>
      ) : summary.totalEligible === 0 ? (
        <div className="p-10 bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl text-center space-y-3">
          <div className="w-12 h-12 rounded-2xl bg-[#EFE3D3] text-[#493222] flex items-center justify-center mx-auto">
            <Users className="w-6 h-6" />
          </div>
          <div>
            <h3 className="text-sm font-bold text-[#38271C]">No Enrolled Students Found</h3>
            <p className="text-xs text-[#806A56] max-w-md mx-auto mt-1">
              No students are currently assigned to this class and section. Once students enroll in this section, they will appear here for physical assignment grading.
            </p>
          </div>
        </div>
      ) : visibleRows.length === 0 ? (
        <div className="p-8 bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl text-center space-y-2.5">
          <FileSpreadsheet className="w-7 h-7 text-[#806A56] mx-auto" />
          <h3 className="text-sm font-bold text-[#38271C]">No Matching Students</h3>
          <p className="text-xs text-[#806A56]">
            {searchQuery.trim()
              ? `No ${activeGenderLabel.toLowerCase()} matching "${searchQuery.trim()}" were found.`
              : `No ${activeGenderLabel.toLowerCase()} match the "${filterTab}" filter.`}
          </p>
          {(searchQuery.trim() || filterTab !== 'All') && (
            <button
              type="button"
              onClick={() => {
                setSearchQuery('');
                setFilterTab('All');
              }}
              className="mt-1 px-4 py-2 bg-white hover:bg-[#EFE3D3] border border-[#D8C7B4] text-[#493222] text-xs font-bold rounded-xl inline-flex items-center gap-1.5 cursor-pointer"
            >
              <span>Reset Search &amp; Filter</span>
            </button>
          )}
        </div>
      ) : (
        <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl overflow-hidden shadow-2xs">
          {/* Desktop Table Header */}
          <div className="hidden md:grid md:grid-cols-12 gap-3 px-5 py-3 bg-[#493222] text-[#FFF9F1] text-[11px] font-bold uppercase tracking-wider">
            <div className="col-span-1 text-center">#</div>
            <div className="col-span-2">Roll Number</div>
            <div className="col-span-4">Student Name</div>
            <div className="col-span-3">Status</div>
            <div className="col-span-2 text-right">Marks (0–{maxMarks})</div>
          </div>

          <div className="divide-y divide-[#E6D8C7]">
            {visibleRows.map((row, idx) => (
              <div
                key={row.studentKey}
                className={`px-4 py-3 sm:px-5 transition-colors ${
                  row.validationError
                    ? 'bg-[#FDE8E4]/40'
                    : row.isDirty
                    ? 'bg-amber-50/60'
                    : idx % 2 === 0
                    ? 'bg-white'
                    : 'bg-[#FFF9F1]'
                }`}
              >
                <div className="grid grid-cols-1 md:grid-cols-12 gap-2.5 md:gap-3 items-center">
                  {/* Index */}
                  <div className="hidden md:block md:col-span-1 text-center text-xs font-mono font-semibold text-[#806A56] tabular-nums">
                    {idx + 1}
                  </div>

                  {/* Roll Number */}
                  <div className="hidden md:block md:col-span-2 text-xs font-mono font-bold text-[#38271C] truncate">
                    {row.student.rollNumber || '--'}
                  </div>

                  {/* Student Identity */}
                  <div className="md:col-span-4 flex items-center gap-2.5 min-w-0">
                    <UserAvatar
                      name={row.student.name}
                      target={{
                        uid: row.student.uid,
                        id: row.student.id,
                        email: row.student.email,
                        assignedClass:
                          row.student.class || assignment.targetClass || selectedSubject.assignedClass,
                        subjectIds: [selectedSubject.id, selectedSubject.name, selectedSubject.code].filter(
                          Boolean
                        ) as string[],
                        profileImage: row.student.profileImage ?? null,
                      }}
                      viewer={teacher}
                      portalContext="teacher_portal"
                      teacherSubjects={teacherScopeSubjects}
                      fallbackAvatarUrl={row.student.avatarUrl}
                      size="sm"
                      shape="rounded"
                      tone="warm"
                      className="w-8 h-8 rounded-xl shrink-0"
                    />
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <p className="text-xs sm:text-sm font-bold text-[#38271C] truncate">
                          {row.student.name}
                        </p>
                        <StudentGenderIcon gender={row.student.gender} size="sm" />
                      </div>
                      <p className="text-[11px] font-mono text-[#806A56] md:hidden">
                        {row.student.rollNumber || '--'}
                      </p>
                    </div>
                  </div>

                  {/* Status Badge */}
                  <div className="md:col-span-3 flex items-center justify-between md:justify-start gap-2">
                    {renderRowStatusBadge(row)}
                    {row.isDirty && (
                      <span className="text-[10px] font-bold text-amber-800 uppercase">
                        Unsaved
                      </span>
                    )}
                  </div>

                  {/* Numeric Marks Input Only (Enter advances to next row) */}
                  <div className="md:col-span-2 flex items-center justify-between md:justify-end gap-2">
                    <span className="text-[11px] font-semibold text-[#806A56] md:hidden">
                      Marks (0–{maxMarks}):
                    </span>
                    <div className="flex items-center gap-1.5">
                      <input
                        ref={(el) => {
                          inputRefs.current[row.studentKey] = el;
                        }}
                        type="number"
                        inputMode="decimal"
                        step="0.5"
                        min={0}
                        max={maxMarks}
                        value={row.draftRawValue}
                        onChange={(e) => handleMarkChange(row.studentKey, e.target.value)}
                        onKeyDown={(e) => handleKeyDownEnter(e, idx)}
                        placeholder={row.isAutoZeroed ? '0 (auto)' : '—'}
                        aria-label={`Marks for ${row.student.name}`}
                        className={`w-24 min-h-[40px] px-3 py-1.5 rounded-xl text-sm font-mono font-bold text-right tabular-nums focus:outline-none focus:ring-2 transition-colors ${
                          row.validationError
                            ? 'bg-white border-2 border-[#C84B31] text-[#C84B31] focus:ring-[#C84B31]'
                            : row.isMarked
                            ? 'bg-[#EAF2E9]/50 border border-[#668064] text-[#38271C] focus:ring-[#493222]'
                            : 'bg-white border border-[#D8C7B4] text-[#38271C] placeholder-[#806A56]/60 focus:ring-[#493222]'
                        }`}
                      />
                      <span className="text-xs font-mono font-bold text-[#806A56] tabular-nums w-9">
                        / {maxMarks}
                      </span>
                    </div>
                  </div>
                </div>
              </div>
            ))}
          </div>

          {/* Bottom Keyboard Hint & Action Footer */}
          <div className="px-5 py-3.5 bg-[#F8F0E5] border-t border-[#E6D8C7] flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <span className="text-[11px] text-[#806A56]">
              Tip: Press <kbd className="px-1.5 py-0.5 bg-white border border-[#D8C7B4] rounded text-[10px] font-mono text-[#38271C]">Enter</kbd> after typing a score to jump directly to the next student.
            </span>
            <div className="flex items-center gap-2 self-end sm:self-auto">
              <button
                type="button"
                onClick={handleSaveDraft}
                disabled={isSavingDraft || isFinalizing || summary.hasValidationErrors}
                className="px-3.5 py-2 bg-white hover:bg-[#FFF9F1] border border-[#D8C7B4] text-[#493222] rounded-xl text-xs font-bold cursor-pointer disabled:opacity-50"
              >
                {isSavingDraft ? 'Saving...' : resultsFinalized ? 'Save Updates' : 'Save Draft'}
              </button>
              <button
                type="button"
                onClick={handleOpenFinalizeDialog}
                disabled={isFinalizing || isSavingDraft || summary.hasValidationErrors}
                className="px-4 py-2 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] rounded-xl text-xs font-bold shadow-xs cursor-pointer disabled:opacity-50"
              >
                {resultsFinalized ? 'Re-Finalize & Publish' : 'Finalize & Publish Results'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 3. Finalize & Publish Results Confirmation Modal */}
      {showFinalizeModal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-xs"
          role="dialog"
          aria-modal="true"
          aria-label="Confirm Finalize and Publish Results"
        >
          <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl p-6 max-w-md w-full shadow-2xl space-y-4">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-3">
                <div className="w-11 h-11 rounded-2xl bg-[#EFE3D3] border border-[#D8C7B4] text-[#493222] flex items-center justify-center shrink-0">
                  <Sparkles className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="text-base font-extrabold text-[#38271C]">
                    Finalize &amp; Publish Results
                  </h3>
                  <p className="text-xs text-[#806A56]">
                    {assignment.title} · Max {maxMarks} Marks
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => !isFinalizing && setShowFinalizeModal(false)}
                className="p-1.5 text-[#806A56] hover:text-[#38271C] rounded-xl hover:bg-[#EFE3D3] cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="grid grid-cols-2 gap-2.5">
              <div className="p-3 bg-[#EAF2E9] border border-[#C5DCC3] rounded-2xl text-center">
                <span className="text-[10px] font-bold text-[#446342] uppercase block">
                  Marked (Submitted)
                </span>
                <span className="text-xl font-extrabold font-mono text-[#446342] tabular-nums">
                  {summary.markedCount}
                </span>
              </div>
              <div className="p-3 bg-[#FDE8E4] border border-[#F5C2B8] rounded-2xl text-center">
                <span className="text-[10px] font-bold text-[#C84B31] uppercase block">
                  Unmarked → Auto 0
                </span>
                <span className="text-xl font-extrabold font-mono text-[#C84B31] tabular-nums">
                  {summary.unmarkedCount}
                </span>
              </div>
            </div>

            <div className="p-3.5 bg-white border border-[#E6D8C7] rounded-2xl text-xs text-[#38271C] space-y-1.5 leading-relaxed">
              <p>
                • <strong>{summary.markedCount}</strong> student{summary.markedCount === 1 ? '' : 's'} with entered scores will be published as <strong>Physically Submitted &amp; Graded</strong>.
              </p>
              <p>
                • <strong>{summary.unmarkedCount}</strong> unmarked student{summary.unmarkedCount === 1 ? '' : 's'} will automatically receive <strong className="text-[#C84B31]">0 / {maxMarks} (Not Submitted)</strong>.
              </p>
              <p>
                • Published marks will become immediately visible in the <strong>Student Portal</strong> and ready for <strong>PDF</strong> &amp; <strong>PNG</strong> export. You can still update any individual mark later if needed.
              </p>
            </div>

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-[#E6D8C7]">
              <button
                type="button"
                disabled={isFinalizing}
                onClick={() => setShowFinalizeModal(false)}
                className="px-4 py-2 text-xs font-bold text-[#806A56] hover:text-[#38271C] cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={isFinalizing}
                onClick={handleConfirmFinalize}
                className="px-5 py-2 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] rounded-xl text-xs font-bold shadow-xs flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
              >
                <CheckCircle2 className="w-4 h-4 text-amber-300" />
                <span>{isFinalizing ? 'Finalizing & Publishing...' : 'Confirm Finalize & Publish'}</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
