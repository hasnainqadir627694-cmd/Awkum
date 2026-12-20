import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  ArrowLeft,
  Calendar,
  CheckCircle2,
  ClipboardCheck,
  Clock,
  Download,
  RefreshCw,
  Save,
  Search,
  Send,
  Share2,
  ShieldCheck,
  Users,
  X,
} from 'lucide-react';
import { AdminUser } from '../../data/adminData';
import {
  AttendanceAssistantTaskDoc,
  AttendanceEntryStatus,
  AttendanceShareHistoryDoc,
  formatDisplayDateFromIso,
  formatTime24To12,
} from '../../lib/smartAttendancePolicy';
import {
  AttendanceWorkspaceResponse,
  AttendanceWorkspaceRow,
  ResolvedTeacherShareTarget,
  fetchAttendanceWorkspace,
  prepareAttendanceShare,
  recordAttendanceShareStatus,
  resolveScheduledTeacherShareTarget,
  saveAttendanceDraft,
  submitAttendanceToCR,
} from '../../lib/attendanceAssistantService';
import {
  executeWhatsAppReportShare,
  generatePaginatedAttendanceImages,
  triggerAttendanceImagesDownload,
} from '../../lib/attendanceImageService';

interface StudentAttendanceAssistantViewProps {
  currentUser: AdminUser;
  activeTask: AttendanceAssistantTaskDoc;
  onBack: () => void;
  onTaskCompleted: () => void;
}

type StatusFilter = 'all' | 'unmarked' | 'present' | 'absent' | 'late';

export const StudentAttendanceAssistantView: React.FC<StudentAttendanceAssistantViewProps> = ({
  activeTask,
  onBack,
  onTaskCompleted,
}) => {
  const isGRTrack =
    activeTask.representativeRole === 'gr' || activeTask.genderScope === 'female';
  const repShort = isGRTrack ? 'GR' : 'CR';
  const groupLabel = isGRTrack ? 'Girls' : 'Boys';

  const [workspace, setWorkspace] = useState<AttendanceWorkspaceResponse | null>(null);
  const [draftStatuses, setDraftStatuses] = useState<Record<string, AttendanceEntryStatus>>({});
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');

  const [isLoading, setIsLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isSharing, setIsSharing] = useState(false);

  const [showSubmitModal, setShowSubmitModal] = useState(false);
  const [submittedNotice, setSubmittedNotice] = useState<string | null>(null);
  const [bannerSuccess, setBannerSuccess] = useState<string | null>(null);
  const [bannerError, setBannerError] = useState<string | null>(null);

  // WhatsApp share state
  const [shareTarget, setShareTarget] = useState<ResolvedTeacherShareTarget | null>(null);
  const [pendingShareRecord, setPendingShareRecord] = useState<AttendanceShareHistoryDoc | null>(
    null
  );
  const [isConfirmingSent, setIsConfirmingSent] = useState(false);

  const resolveTaskExpiryMs = useCallback(() => {
    if (typeof activeTask.expiresAtMs === 'number' && Number.isFinite(activeTask.expiresAtMs)) {
      return activeTask.expiresAtMs;
    }
    const parsed = Date.parse(activeTask.expiresAt || '');
    return Number.isFinite(parsed) ? parsed : 0;
  }, [activeTask.expiresAt, activeTask.expiresAtMs]);

  const [isTaskExpired, setIsTaskExpired] = useState<boolean>(() => {
    const expMs =
      typeof activeTask.expiresAtMs === 'number' && Number.isFinite(activeTask.expiresAtMs)
        ? activeTask.expiresAtMs
        : Date.parse(activeTask.expiresAt || '');
    return Number.isFinite(expMs) && expMs > 0 ? Date.now() >= expMs : false;
  });

  const loadWorkspace = useCallback(async () => {
    setIsLoading(true);
    setLoadError(null);
    setBannerError(null);
    try {
      const data = await fetchAttendanceWorkspace({ taskId: activeTask.id });
      setWorkspace(data);
      setDraftStatuses({});
      if (data.shareHistory && data.shareHistory.length > 0) {
        const latest = data.shareHistory[0];
        if (latest.shareStatus === 'whatsapp_opened' || latest.shareStatus === 'share_prepared') {
          setPendingShareRecord(latest);
        }
      }
      // Pre-resolve scheduled teacher WhatsApp availability without exposing phone unnecessarily
      if (data.timetable.canMarkNow && data.attendanceRecordId) {
        resolveScheduledTeacherShareTarget({
          attendanceRecordId: data.attendanceRecordId,
          taskId: activeTask.id,
          scheduledSessionId:
            data.timetable.liveSession?.scheduledSessionId ||
            data.timetable.previousPendingSession?.scheduledSessionId ||
            null,
        })
          .then((target) => setShareTarget(target))
          .catch(() => setShareTarget(null));
      }
    } catch (err: any) {
      setLoadError(
        err?.message ||
          'Your temporary Attendance Assistant access is no longer active (it may have been revoked, submitted, completed, or expired).'
      );
      if (err?.status === 403 || err?.status === 404) {
        onTaskCompleted();
      }
    } finally {
      setIsLoading(false);
    }
  }, [activeTask.id, onTaskCompleted]);

  useEffect(() => {
    const expMs = resolveTaskExpiryMs();
    const checkExpiry = () => {
      if (expMs > 0 && Date.now() >= expMs) {
        setIsTaskExpired(true);
        setShowSubmitModal(false);
        setLoadError(
          'Your temporary Attendance Assistant access has expired at the attendance cutoff time. Further edits or submissions are disabled.'
        );
        onTaskCompleted();
        return true;
      }
      return false;
    };

    if (checkExpiry()) return;
    setIsTaskExpired(false);

    const timer = setInterval(() => {
      if (checkExpiry()) {
        clearInterval(timer);
      }
    }, 15_000);

    return () => clearInterval(timer);
  }, [activeTask.id, resolveTaskExpiryMs, onTaskCompleted]);

  useEffect(() => {
    if (submittedNotice || isTaskExpired) return;
    void loadWorkspace();
  }, [loadWorkspace, submittedNotice, isTaskExpired]);

  const effectiveRows = useMemo<AttendanceWorkspaceRow[]>(() => {
    if (!workspace) return [];
    return workspace.rows.map((row) => ({
      ...row,
      status: Object.prototype.hasOwnProperty.call(draftStatuses, row.studentUid)
        ? draftStatuses[row.studentUid]
        : row.status,
    }));
  }, [workspace, draftStatuses]);

  const liveCounts = useMemo(() => {
    let present = 0;
    let absent = 0;
    let late = 0;
    let unmarked = 0;
    for (const r of effectiveRows) {
      if (r.status === 'present') present += 1;
      else if (r.status === 'absent') absent += 1;
      else if (r.status === 'late') late += 1;
      else unmarked += 1;
    }
    return {
      total: effectiveRows.length,
      present,
      absent,
      late,
      unmarked,
    };
  }, [effectiveRows]);

  const filteredRows = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return effectiveRows.filter((r) => {
      if (statusFilter !== 'all' && r.status !== statusFilter) return false;
      if (!q) return true;
      return (
        r.studentName.toLowerCase().includes(q) || r.rollNumber.toLowerCase().includes(q)
      );
    });
  }, [effectiveRows, searchQuery, statusFilter]);

  const unsavedEntries = useMemo(() => {
    return Object.entries(draftStatuses).map(([studentUid, status]) => ({
      studentUid,
      status,
    }));
  }, [draftStatuses]);

  const handleSetRowStatus = (row: AttendanceWorkspaceRow, nextStatus: AttendanceEntryStatus) => {
    if (!row.canEdit || isTaskExpired) return;
    setBannerError(null);
    setBannerSuccess(null);

    const serverRow = workspace?.rows.find((r) => r.studentUid === row.studentUid);
    const serverStatus = serverRow?.status || 'unmarked';
    const toggled = row.status === nextStatus ? 'unmarked' : nextStatus;

    if (toggled === serverStatus) {
      setDraftStatuses((prev) => {
        const next = { ...prev };
        delete next[row.studentUid];
        return next;
      });
    } else {
      setDraftStatuses((prev) => ({ ...prev, [row.studentUid]: toggled }));
    }
  };

  const handleSaveDraft = async () => {
    if (!workspace || isSaving || isTaskExpired || unsavedEntries.length === 0) return;
    setIsSaving(true);
    setBannerError(null);
    setBannerSuccess(null);
    try {
      const activeSession =
        workspace.timetable.liveSession || workspace.timetable.previousPendingSession;
      const res = await saveAttendanceDraft({
        taskId: activeTask.id,
        scheduledSessionId: activeSession?.scheduledSessionId || null,
        entries: unsavedEntries,
      });
      setWorkspace((prev) =>
        prev
          ? {
              ...prev,
              rows: res.rows,
              counts: res.counts,
              dailyRecord: {
                ...prev.dailyRecord,
                workflowStatus: res.workflowStatus,
              },
            }
          : prev
      );
      setDraftStatuses({});
      setBannerSuccess(`Saved ${res.savedCount} attendance update(s) to Firestore draft.`);
    } catch (err: any) {
      setBannerError(err?.message || 'Failed to save attendance draft.');
      if (err?.status === 403) {
        onTaskCompleted();
      }
    } finally {
      setIsSaving(false);
    }
  };

  const handleConfirmSubmitToCR = async () => {
    if (!workspace || isSubmitting || isTaskExpired) return;
    setIsSubmitting(true);
    setBannerError(null);
    try {
      const res = await submitAttendanceToCR({
        taskId: activeTask.id,
        entries: unsavedEntries,
      });
      setShowSubmitModal(false);
      setDraftStatuses({});
      setSubmittedNotice(
        res.message ||
          `Attendance submitted successfully to your ${repShort}. Your temporary access has ended.`
      );
      onTaskCompleted();
    } catch (err: any) {
      setBannerError(err?.message || `Failed to submit attendance to ${repShort}.`);
      setShowSubmitModal(false);
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleShareWithTeacher = async () => {
    if (!workspace || isSharing || isTaskExpired) return;
    setIsSharing(true);
    setBannerError(null);
    setBannerSuccess(null);
    try {
      // 1. Save any unsaved edits first so image & server state match 100%
      if (unsavedEntries.length > 0) {
        await saveAttendanceDraft({
          taskId: activeTask.id,
          scheduledSessionId:
            workspace.timetable.liveSession?.scheduledSessionId ||
            workspace.timetable.previousPendingSession?.scheduledSessionId ||
            null,
          entries: unsavedEntries,
        });
        setDraftStatuses({});
      }

      // 2. Resolve authoritative scheduled teacher WhatsApp target via backend
      const activeSession =
        workspace.timetable.liveSession || workspace.timetable.previousPendingSession;
      const target = await resolveScheduledTeacherShareTarget({
        attendanceRecordId: workspace.attendanceRecordId,
        taskId: activeTask.id,
        scheduledSessionId: activeSession?.scheduledSessionId || null,
      });
      setShareTarget(target);

      // 3. Generate paginated high-resolution institutional PNG(s)
      const images = await generatePaginatedAttendanceImages({
        attendanceRecordId: workspace.attendanceRecordId,
        className: workspace.dailyRecord.className || workspace.dailyRecord.assignedClass,
        sectionName: workspace.dailyRecord.sectionName,
        assignedClass: workspace.dailyRecord.assignedClass,
        attendanceDate: workspace.dailyRecord.attendanceDate,
        displayDate: workspace.dailyRecord.displayDate,
        dayOfWeek: workspace.dailyRecord.dayOfWeek,
        subjectName: target.subjectName || activeSession?.subjectName,
        subjectCode: target.subjectCode || activeSession?.subjectCode,
        teacherName: target.teacherName || activeSession?.teacherName,
        room: activeSession?.room || workspace.dailyRecord.sourceRoom,
        displayTime: target.scheduledTime || activeSession?.displayTime,
        crName: activeTask.crName,
        assistantName: activeTask.assistantName,
        assistantRollNumber: activeTask.assistantRollNumber,
        isConfirmedByCR: false, // Assistant direct share is ALWAYS awaiting CR confirmation
        entries: effectiveRows,
      });

      if (!target.available) {
        triggerAttendanceImagesDownload(images);
        setBannerError(
          target.unavailableReason ||
            'Scheduled teacher WhatsApp number is not registered yet. The attendance report PNG has been downloaded so you can forward it manually.'
        );
        return;
      }

      // 4. Path B backend prepare: preserves/submits record for CR review (NEVER confirms!)
      const prep = await prepareAttendanceShare({
        attendanceRecordId: workspace.attendanceRecordId,
        taskId: activeTask.id,
        scheduledSessionId: target.scheduledSessionId,
        teacherUid: target.teacherUid,
        teacherName: target.teacherName,
        subjectName: target.subjectName,
        method: typeof navigator !== 'undefined' && typeof navigator.canShare === 'function' ? 'web_share' : 'wa_link',
        messagePreview: target.whatsappMessage,
      });
      setPendingShareRecord(prep.shareRecord);

      // 5. Execute Web Share API or PNG download + wa.me link
      const shareResult = await executeWhatsAppReportShare({
        images,
        waDigits: target.waDigits,
        whatsappMessage: target.whatsappMessage,
        teacherName: target.teacherName,
        subjectName: target.subjectName || workspace.dailyRecord.assignedClass,
      });

      // 6. Record truthful status (whatsapp_opened / share_prepared / share_failed)
      const updated = await recordAttendanceShareStatus({
        shareId: prep.shareRecord.id,
        shareStatus: shareResult.shareStatus,
        method: shareResult.method,
        failureReason: shareResult.success ? undefined : shareResult.message,
      });
      setPendingShareRecord(updated.shareRecord);

      if (shareResult.success) {
        setBannerSuccess(
          `${shareResult.message} Note: Official ${groupLabel.toLowerCase()} attendance remains "Awaiting ${repShort} Confirmation" until your ${repShort} reviews and confirms it.`
        );
      } else {
        setBannerError(shareResult.message);
      }
    } catch (err: any) {
      setBannerError(err?.message || 'Unable to prepare WhatsApp attendance report.');
    } finally {
      setIsSharing(false);
    }
  };

  const handleConfirmWhatsAppSent = async () => {
    if (!pendingShareRecord || isConfirmingSent) return;
    setIsConfirmingSent(true);
    try {
      const res = await recordAttendanceShareStatus({
        shareId: pendingShareRecord.id,
        shareStatus: 'user_confirmed_sent',
      });
      setPendingShareRecord(res.shareRecord);
      setBannerSuccess(
        `Confirmed sent to ${res.shareRecord.teacherName}. Attendance remains queued for your ${repShort}'s official review.`
      );
    } catch (err: any) {
      setBannerError(err?.message || 'Failed to update share confirmation status.');
    } finally {
      setIsConfirmingSent(false);
    }
  };

  const handleDownloadPngOnly = async () => {
    if (!workspace) return;
    try {
      const activeSession =
        workspace.timetable.liveSession || workspace.timetable.previousPendingSession;
      const images = await generatePaginatedAttendanceImages({
        attendanceRecordId: workspace.attendanceRecordId,
        className: workspace.dailyRecord.className || workspace.dailyRecord.assignedClass,
        sectionName: workspace.dailyRecord.sectionName,
        assignedClass: workspace.dailyRecord.assignedClass,
        attendanceDate: workspace.dailyRecord.attendanceDate,
        displayDate: workspace.dailyRecord.displayDate,
        dayOfWeek: workspace.dailyRecord.dayOfWeek,
        subjectName: shareTarget?.subjectName || activeSession?.subjectName,
        subjectCode: shareTarget?.subjectCode || activeSession?.subjectCode,
        teacherName: shareTarget?.teacherName || activeSession?.teacherName,
        room: activeSession?.room || workspace.dailyRecord.sourceRoom,
        displayTime: activeSession?.displayTime,
        crName: activeTask.crName,
        assistantName: activeTask.assistantName,
        assistantRollNumber: activeTask.assistantRollNumber,
        isConfirmedByCR: false,
        entries: effectiveRows,
      });
      triggerAttendanceImagesDownload(images);
      setBannerSuccess(`Downloaded ${images.length} attendance PNG page(s).`);
    } catch (err: any) {
      setBannerError(err?.message || 'Failed to generate PNG image.');
    }
  };

  // Terminal submission confirmation screen
  if (submittedNotice) {
    return (
      <div className="min-h-screen bg-[#F8F0E5] p-4 sm:p-6 flex items-center justify-center">
        <div className="max-w-md w-full bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl p-6 text-center space-y-4 shadow-md">
          <div className="w-14 h-14 rounded-2xl bg-[#EAF2E9] border border-[#668064]/40 flex items-center justify-center mx-auto text-[#668064]">
            <CheckCircle2 className="w-8 h-8" />
          </div>
          <h2 className="font-serif text-lg font-bold text-[#38271C]">
            Attendance Submitted to {repShort}
          </h2>
          <p className="text-xs text-[#5C4B3B] leading-relaxed">{submittedNotice}</p>
          <button
            type="button"
            onClick={onBack}
            className="w-full min-h-[44px] px-4 py-2.5 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] rounded-xl text-xs font-bold transition-colors cursor-pointer"
          >
            Return to Student Portal
          </button>
        </div>
      </div>
    );
  }

  const timetable = workspace?.timetable;
  const activeSession = timetable?.liveSession || timetable?.previousPendingSession || null;

  return (
    <div className="min-h-screen bg-[#F8F0E5] text-[#38271C] pb-24">
      {/* Top Bar */}
      <header className="sticky top-0 z-30 bg-[#FFF9F1]/95 backdrop-blur-md border-b border-[#E6D8C7] px-4 py-3">
        <div className="max-w-3xl mx-auto flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <button
              type="button"
              onClick={onBack}
              className="min-w-[44px] min-h-[44px] flex items-center justify-center rounded-xl bg-[#EFE3D3] hover:bg-[#E6D8C7] text-[#493222] transition-colors cursor-pointer shrink-0"
              aria-label="Back to Student Portal"
            >
              <ArrowLeft className="w-5 h-5" />
            </button>
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <ClipboardCheck className="w-4 h-4 text-[#668064] shrink-0" />
                <h1 className="font-serif text-sm sm:text-base font-bold text-[#38271C] truncate">
                  {groupLabel} Attendance Assistant
                </h1>
                <span className="px-2 py-0.5 rounded-md bg-[#EAF2E9] text-[#3E5B3C] border border-[#668064]/35 text-[10px] font-bold uppercase tracking-wider shrink-0">
                  Delegated by {repShort}
                </span>
              </div>
              <p className="text-[11px] text-[#806A56] truncate">
                {activeTask.assignedClass || activeTask.classId} ·{' '}
                {formatDisplayDateFromIso(activeTask.attendanceDate)} · Assigned by{' '}
                {activeTask.crName} ({repShort})
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={() => void loadWorkspace()}
            disabled={isLoading}
            className="min-w-[44px] min-h-[44px] flex items-center justify-center rounded-xl border border-[#E6D8C7] bg-[#FFF9F1] hover:bg-[#EFE3D3] text-[#493222] transition-colors cursor-pointer shrink-0"
            title="Refresh live timetable and roster"
            aria-label="Refresh workspace"
          >
            <RefreshCw className={`w-4 h-4 ${isLoading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </header>

      <main className="max-w-3xl mx-auto p-4 space-y-4">
        {/* Banners */}
        {bannerError && (
          <div className="p-3.5 bg-[#FDE8E4] border border-[#C84B31]/40 rounded-xl flex items-start gap-2.5 text-xs text-[#A9321D]">
            <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
            <span className="flex-1">{bannerError}</span>
            <button
              type="button"
              onClick={() => setBannerError(null)}
              className="text-[#A9321D] hover:opacity-75 cursor-pointer"
              aria-label="Dismiss error"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        )}

        {bannerSuccess && (
          <div className="p-3.5 bg-[#EAF2E9] border border-[#668064]/40 rounded-xl flex items-start gap-2.5 text-xs text-[#3E5B3C]">
            <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
            <span className="flex-1">{bannerSuccess}</span>
            <button
              type="button"
              onClick={() => setBannerSuccess(null)}
              className="text-[#3E5B3C] hover:opacity-75 cursor-pointer"
              aria-label="Dismiss notice"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        )}

        {/* Loading / Load Error */}
        {isLoading ? (
          <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl p-8 text-center text-xs text-[#806A56]">
            Synchronizing live timetable (Asia/Karachi) and section roster...
          </div>
        ) : loadError || !workspace || !timetable ? (
          <div className="bg-[#FFF9F1] border border-[#C84B31]/35 rounded-2xl p-6 text-center space-y-3">
            <AlertTriangle className="w-8 h-8 text-[#C84B31] mx-auto" />
            <p className="text-sm font-bold text-[#38271C]">Temporary Access Unavailable</p>
            <p className="text-xs text-[#5C4B3B] max-w-md mx-auto">
              {loadError || 'This temporary Attendance Assistant task is no longer active.'}
            </p>
            <button
              type="button"
              onClick={onBack}
              className="min-h-[44px] px-5 py-2 bg-[#493222] text-[#FFF9F1] rounded-xl text-xs font-bold cursor-pointer"
            >
              Back to Student Portal
            </button>
          </div>
        ) : (
          <>
            {/* Live Timetable Status Card */}
            <section
              className={`rounded-2xl border p-4 space-y-2.5 ${
                timetable.mode === 'live_class'
                  ? 'bg-[#EAF2E9] border-[#668064]/50'
                  : timetable.mode === 'previous_class_pending'
                  ? 'bg-[#FFF3CD]/60 border-[#856404]/40'
                  : timetable.mode === 'schedule_conflict' || timetable.mode === 'expired'
                  ? 'bg-[#FDE8E4] border-[#C84B31]/40'
                  : 'bg-[#FFF9F1] border-[#E6D8C7]'
              }`}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-xs font-bold text-[#38271C]">
                  <Clock className="w-4 h-4 text-[#493222]" />
                  {timetable.mode === 'live_class' && 'Live Class Attendance Active'}
                  {timetable.mode === 'previous_class_pending' && 'Previous Class Attendance Pending'}
                  {timetable.mode === 'before_class' && 'Scheduled Class Has Not Started Yet'}
                  {timetable.mode === 'no_classes' && 'No Scheduled Classes Active'}
                  {timetable.mode === 'schedule_conflict' && 'Timetable Conflict Detected'}
                  {timetable.mode === 'expired' && 'Attendance-Day Cutoff Passed'}
                  {timetable.mode === 'completed' && 'Daily Attendance Confirmed'}
                </span>
                <span className="text-[11px] font-mono text-[#5C4B3B] bg-[#FFF9F1]/80 px-2.5 py-0.5 rounded-full border border-[#E6D8C7]">
                  PKT {formatTime24To12(timetable.karachiTime)} · Cutoff{' '}
                  {formatTime24To12(timetable.cutoffHHmm)}
                </span>
              </div>

              <p className="text-xs text-[#38271C] leading-relaxed">{timetable.statusMessage}</p>

              {activeSession && (
                <div className="p-3 bg-[#FFF9F1] border border-[#E6D8C7] rounded-xl grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs">
                  <div>
                    <span className="text-[10px] uppercase font-bold text-[#806A56] block">
                      {timetable.isPreviousRecovery ? 'Previous Scheduled Class' : 'Scheduled Class'}
                    </span>
                    <span className="font-bold text-[#38271C]">
                      {activeSession.subjectName}
                      {activeSession.subjectCode ? ` (${activeSession.subjectCode})` : ''}
                    </span>
                  </div>
                  <div>
                    <span className="text-[10px] uppercase font-bold text-[#806A56] block">
                      Teacher & Schedule
                    </span>
                    <span className="font-semibold text-[#38271C]">
                      {activeSession.teacherName || 'Assigned Faculty'} · {activeSession.displayTime}
                    </span>
                    {activeSession.room && (
                      <span className="text-[11px] text-[#806A56] block">
                        Room: {activeSession.room}
                      </span>
                    )}
                  </div>
                </div>
              )}

              {timetable.mode === 'schedule_conflict' && timetable.conflictSessions.length > 0 && (
                <div className="space-y-1 pt-1">
                  {timetable.conflictSessions.map((cs) => (
                    <div
                      key={cs.scheduledSessionId}
                      className="text-[11px] px-3 py-1.5 bg-[#FFF9F1] border border-[#C84B31]/30 rounded-lg text-[#A9321D]"
                    >
                      {cs.subjectName} ({cs.displayTime}) — {cs.teacherName}
                    </div>
                  ))}
                </div>
              )}
            </section>

            {/* Pending WhatsApp Sent Confirmation Bar */}
            {pendingShareRecord &&
              (pendingShareRecord.shareStatus === 'whatsapp_opened' ||
                pendingShareRecord.shareStatus === 'share_prepared') && (
                <section className="p-3.5 bg-[#FFF9F1] border border-[#668064]/50 rounded-xl flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div className="text-xs space-y-0.5">
                    <p className="font-bold text-[#38271C]">
                      WhatsApp Opened for {pendingShareRecord.teacherName}
                    </p>
                    <p className="text-[11px] text-[#5C4B3B]">
                      After attaching &amp; sending the PNG report in WhatsApp, confirm below. Your {repShort} still needs to confirm the official {groupLabel.toLowerCase()} attendance.
                    </p>
                  </div>
                  <button
                    type="button"
                    disabled={isConfirmingSent}
                    onClick={handleConfirmWhatsAppSent}
                    className="min-h-[44px] px-4 py-2 bg-[#668064] hover:bg-[#526950] text-[#FFF9F1] rounded-xl text-xs font-bold shrink-0 cursor-pointer disabled:opacity-50"
                  >
                    {isConfirmingSent ? 'Updating...' : 'Confirm I Sent on WhatsApp'}
                  </button>
                </section>
              )}

            {/* Main Attendance Marking Workspace (Only when timetable allows live or previous recovery) */}
            {timetable.canMarkNow && (
              <>
                {/* Summary Strip */}
                <section className="grid grid-cols-4 gap-2">
                  <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-xl p-3 text-center">
                    <span className="text-[10px] font-bold uppercase text-[#806A56] block">
                      Enrolled
                    </span>
                    <span className="text-lg font-bold text-[#38271C] tabular-nums">
                      {liveCounts.total}
                    </span>
                  </div>
                  <div className="bg-[#EAF2E9] border border-[#668064]/35 rounded-xl p-3 text-center">
                    <span className="text-[10px] font-bold uppercase text-[#3E5B3C] block">
                      Present
                    </span>
                    <span className="text-lg font-bold text-[#3E5B3C] tabular-nums">
                      {liveCounts.present}
                    </span>
                  </div>
                  <div className="bg-[#FDE8E4] border border-[#C84B31]/35 rounded-xl p-3 text-center">
                    <span className="text-[10px] font-bold uppercase text-[#A9321D] block">
                      Absent
                    </span>
                    <span className="text-lg font-bold text-[#A9321D] tabular-nums">
                      {liveCounts.absent}
                    </span>
                  </div>
                  <div className="bg-[#FFF3CD]/60 border border-[#856404]/30 rounded-xl p-3 text-center">
                    <span className="text-[10px] font-bold uppercase text-[#856404] block">
                      Unmarked
                    </span>
                    <span className="text-lg font-bold text-[#856404] tabular-nums">
                      {liveCounts.unmarked}
                    </span>
                  </div>
                </section>

                {/* Action Bar: Save Draft, Share with Teacher, Submit to CR */}
                <section className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl p-3.5 space-y-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      disabled={isSaving || unsavedEntries.length === 0}
                      onClick={handleSaveDraft}
                      className="min-h-[44px] flex-1 sm:flex-none px-4 py-2 bg-[#EFE3D3] hover:bg-[#E6D8C7] text-[#38271C] rounded-xl text-xs font-bold flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-45"
                    >
                      <Save className="w-4 h-4" />
                      {isSaving
                        ? 'Saving...'
                        : unsavedEntries.length > 0
                        ? `Save Draft (${unsavedEntries.length})`
                        : 'Draft Saved'}
                    </button>

                    <button
                      type="button"
                      disabled={isSharing || (shareTarget !== null && !shareTarget.available)}
                      onClick={handleShareWithTeacher}
                      title={
                        shareTarget && !shareTarget.available
                          ? shareTarget.unavailableReason || 'Teacher WhatsApp unavailable'
                          : 'Share Attendance Report with Scheduled Teacher on WhatsApp'
                      }
                      className="min-h-[44px] flex-1 sm:flex-none px-4 py-2 bg-[#668064] hover:bg-[#526950] text-[#FFF9F1] rounded-xl text-xs font-bold flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-45"
                    >
                      <Share2 className="w-4 h-4" />
                      {isSharing ? 'Preparing...' : 'Share with Teacher'}
                    </button>

                    <button
                      type="button"
                      onClick={handleDownloadPngOnly}
                      className="min-h-[44px] px-3 py-2 border border-[#E6D8C7] bg-[#FFF9F1] hover:bg-[#F8F0E5] text-[#493222] rounded-xl text-xs font-bold flex items-center justify-center gap-1.5 cursor-pointer"
                      title="Download PNG Attendance Report"
                    >
                      <Download className="w-4 h-4" />
                      <span className="hidden sm:inline">PNG</span>
                    </button>

                    <button
                      type="button"
                      disabled={isSubmitting || isTaskExpired}
                      onClick={() => setShowSubmitModal(true)}
                      className="min-h-[44px] w-full sm:w-auto sm:ml-auto px-5 py-2 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] rounded-xl text-xs font-bold flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
                    >
                      <Send className="w-4 h-4" />
                      {isSubmitting ? 'Submitting...' : `Submit Attendance to ${repShort}`}
                    </button>
                  </div>

                  {shareTarget && !shareTarget.available && (
                    <p className="text-[11px] text-[#856404] bg-[#FFF3CD]/50 border border-[#856404]/25 rounded-lg px-3 py-2">
                      WhatsApp sharing notice: {shareTarget.unavailableReason}
                    </p>
                  )}
                </section>

                {/* Search & Status Filter */}
                <section className="flex flex-col sm:flex-row gap-2">
                  <div className="relative flex-1">
                    <Search className="w-4 h-4 text-[#806A56] absolute left-3.5 top-1/2 -translate-y-1/2" />
                    <input
                      type="text"
                      value={searchQuery}
                      onChange={(e) => setSearchQuery(e.target.value)}
                      placeholder="Filter students by name or roll number..."
                      className="w-full min-h-[44px] pl-10 pr-4 py-2 bg-[#FFF9F1] border border-[#E6D8C7] rounded-xl text-xs text-[#38271C] placeholder:text-[#806A56] focus:outline-none focus:border-[#493222]"
                    />
                  </div>
                  <div className="flex items-center gap-1.5 overflow-x-auto pb-1 sm:pb-0">
                    {(['all', 'unmarked', 'present', 'absent'] as StatusFilter[]).map((f) => (
                      <button
                        key={f}
                        type="button"
                        onClick={() => setStatusFilter(f)}
                        className={`min-h-[40px] px-3 py-1.5 rounded-xl text-xs font-bold capitalize transition-colors cursor-pointer shrink-0 ${
                          statusFilter === f
                            ? 'bg-[#493222] text-[#FFF9F1]'
                            : 'bg-[#FFF9F1] border border-[#E6D8C7] text-[#5C4B3B] hover:bg-[#EFE3D3]'
                        }`}
                      >
                        {f}
                      </button>
                    ))}
                  </div>
                </section>

                {/* Enrolled Student Roster */}
                <section className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl overflow-hidden">
                  <div className="px-4 py-3 bg-[#F8F0E5] border-b border-[#E6D8C7] flex items-center justify-between text-xs">
                    <span className="font-bold text-[#38271C] flex items-center gap-1.5">
                      <Users className="w-4 h-4 text-[#493222]" />
                      Enrolled {groupLabel} Roster ({filteredRows.length})
                    </span>
                    <span className="text-[11px] text-[#806A56]">
                      Unmarked rows are never auto-marked Absent
                    </span>
                  </div>

                  {filteredRows.length === 0 ? (
                    <div className="p-8 text-center text-xs text-[#806A56]">
                      {effectiveRows.length === 0
                        ? `No ${isGRTrack ? 'female' : 'male'} students are assigned to this section yet.`
                        : 'No students match the current search or filter.'}
                    </div>
                  ) : (
                    <div className="divide-y divide-[#EFE3D3]">
                      {filteredRows.map((row) => (
                        <div
                          key={row.studentUid}
                          className="px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 bg-[#FFF9F1]"
                        >
                          <div className="min-w-0">
                            <div className="flex items-center gap-2">
                              <span className="text-xs font-bold text-[#38271C] truncate">
                                {row.studentName}
                              </span>
                              {row.isOwnRow && (
                                <span className="inline-flex items-center text-[10px] font-bold px-2 py-0.5 rounded-full bg-[#493222] text-[#FFF9F1] shrink-0">
                                  You
                                </span>
                              )}
                            </div>
                            <span className="text-[11px] font-mono text-[#806A56] block">
                              {row.rollNumber}
                            </span>
                          </div>

                          <div className="flex items-center gap-2 shrink-0">
                            <button
                              type="button"
                              disabled={!row.canEdit}
                              onClick={() => handleSetRowStatus(row, 'present')}
                              className={`min-h-[42px] px-3.5 py-1.5 rounded-xl text-xs font-bold border transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
                                row.status === 'present'
                                  ? 'bg-[#668064] text-[#FFF9F1] border-[#668064]'
                                  : 'bg-white text-[#3E5B3C] border-[#668064]/40 hover:bg-[#EAF2E9]'
                              }`}
                            >
                              Present
                            </button>
                            <button
                              type="button"
                              disabled={!row.canEdit}
                              onClick={() => handleSetRowStatus(row, 'absent')}
                              className={`min-h-[42px] px-3.5 py-1.5 rounded-xl text-xs font-bold border transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
                                row.status === 'absent'
                                  ? 'bg-[#C84B31] text-white border-[#C84B31]'
                                  : 'bg-white text-[#A9321D] border-[#C84B31]/40 hover:bg-[#FDE8E4]'
                              }`}
                            >
                              Absent
                            </button>
                            {row.status !== 'unmarked' && row.canEdit && (
                              <button
                                type="button"
                                onClick={() => handleSetRowStatus(row, row.status)}
                                className="min-h-[42px] px-2.5 py-1.5 rounded-xl text-[11px] font-semibold text-[#806A56] hover:bg-[#EFE3D3] cursor-pointer"
                                title="Reset to Unmarked"
                              >
                                Clear
                              </button>
                            )}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </section>
              </>
            )}
          </>
        )}
      </main>

      {/* Submit Attendance to CR Confirmation Modal */}
      {showSubmitModal && workspace && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-[#2A1B12]/60 backdrop-blur-xs"
          role="dialog"
          aria-modal="true"
          aria-labelledby="submit-to-cr-title"
        >
          <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl max-w-md w-full shadow-2xl overflow-hidden">
            <div className="px-5 py-4 bg-[#493222] text-[#FFF9F1] flex items-center justify-between">
              <div className="flex items-center gap-2">
                <ShieldCheck className="w-5 h-5 text-[#E6D8C7]" />
                <h3 id="submit-to-cr-title" className="text-sm font-bold">
                  Confirm Submission to {repShort}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setShowSubmitModal(false)}
                className="p-1.5 rounded-lg hover:bg-white/10 text-[#E6D8C7] cursor-pointer"
                aria-label="Close confirmation dialog"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 space-y-4">
              <div className="p-3.5 bg-[#F8F0E5] border border-[#E6D8C7] rounded-xl space-y-1.5 text-xs">
                <div className="flex justify-between">
                  <span className="text-[#806A56]">Section</span>
                  <strong>{workspace.dailyRecord.assignedClass}</strong>
                </div>
                <div className="flex justify-between">
                  <span className="text-[#806A56]">Date</span>
                  <strong>{workspace.dailyRecord.displayDate}</strong>
                </div>
                {activeSession && (
                  <div className="flex justify-between">
                    <span className="text-[#806A56]">Scheduled Class</span>
                    <strong>{activeSession.subjectName}</strong>
                  </div>
                )}
                <div className="flex justify-between">
                  <span className="text-[#806A56]">Submitted By</span>
                  <strong>
                    {activeTask.assistantName} ({activeTask.assistantRollNumber})
                  </strong>
                </div>
              </div>

              <div className="grid grid-cols-4 gap-2 text-center">
                <div className="p-2.5 bg-white border border-[#E6D8C7] rounded-xl">
                  <span className="text-[10px] text-[#806A56] block font-bold">Total</span>
                  <span className="text-base font-bold text-[#38271C]">{liveCounts.total}</span>
                </div>
                <div className="p-2.5 bg-[#EAF2E9] rounded-xl">
                  <span className="text-[10px] text-[#3E5B3C] block font-bold">Present</span>
                  <span className="text-base font-bold text-[#3E5B3C]">{liveCounts.present}</span>
                </div>
                <div className="p-2.5 bg-[#FDE8E4] rounded-xl">
                  <span className="text-[10px] text-[#A9321D] block font-bold">Absent</span>
                  <span className="text-base font-bold text-[#A9321D]">{liveCounts.absent}</span>
                </div>
                <div className="p-2.5 bg-[#FFF3CD]/70 rounded-xl">
                  <span className="text-[10px] text-[#856404] block font-bold">Unmarked</span>
                  <span className="text-base font-bold text-[#856404]">{liveCounts.unmarked}</span>
                </div>
              </div>

              <div className="p-3 bg-[#FFF3CD]/50 border border-[#856404]/30 rounded-xl text-[11px] text-[#5C4B3B] leading-relaxed">
                Submitting hands this {groupLabel.toLowerCase()} attendance record over to <strong>{activeTask.crName} ({repShort})</strong> for official review and confirmation. Your temporary Attendance Assistant access will end immediately. Any unmarked students will remain unmarked for the {repShort} to resolve.
              </div>

              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  disabled={isSubmitting}
                  onClick={() => setShowSubmitModal(false)}
                  className="min-h-[44px] px-4 py-2 rounded-xl text-xs font-bold text-[#5C4B3B] hover:bg-[#EFE3D3] cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={isSubmitting}
                  onClick={handleConfirmSubmitToCR}
                  className="min-h-[44px] px-5 py-2 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] rounded-xl text-xs font-bold flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                >
                  <Calendar className="w-4 h-4" />
                  {isSubmitting ? 'Submitting...' : `Confirm & Submit to ${repShort}`}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
