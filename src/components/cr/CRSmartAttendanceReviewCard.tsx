import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  ClipboardCheck,
  Clock,
  Download,
  RefreshCw,
  Save,
  Share2,
  ShieldCheck,
  UserCheck,
  X,
} from 'lucide-react';
import { AdminUser, RepresentativeRoleType, StudentGender } from '../../data/adminData';
import {
  AttendanceEntryStatus,
  AttendanceShareHistoryDoc,
  formatDisplayDateFromIso,
  formatTime24To12,
  isAttendanceAssistantTaskEffectivelyActive,
} from '../../lib/smartAttendancePolicy';
import {
  AttendanceWorkspaceResponse,
  AttendanceWorkspaceRow,
  CRAttendanceReviewResponse,
  ResolvedTeacherShareTarget,
  SmartAttendanceApiError,
  confirmCRAttendance,
  fetchAttendanceWorkspace,
  fetchCRAttendanceReview,
  prepareAttendanceShare,
  recordAttendanceShareStatus,
  resolveScheduledTeacherShareTarget,
  saveAttendanceDraft,
} from '../../lib/attendanceAssistantService';
import {
  executeWhatsAppReportShare,
  generatePaginatedAttendanceImages,
  triggerAttendanceImagesDownload,
} from '../../lib/attendanceImageService';

interface CRSmartAttendanceReviewCardProps {
  currentUser: AdminUser;
  assignedClass: string;
  sectionId?: string;
  attendanceDate: string;
  representativeMode?: RepresentativeRoleType;
  genderScope?: StudentGender;
  onOpenAssignAssistant: () => void;
  refreshTrigger?: number;
}

const SMART_ATTENDANCE_CACHE_TTL_MS = 5 * 60 * 1000;
interface SmartAttendanceCardCacheEntry {
  fetchedAt: number;
  rev: CRAttendanceReviewResponse;
  ws: AttendanceWorkspaceResponse;
}
const smartAttendanceCardCache = new Map<string, SmartAttendanceCardCacheEntry>();

export const CRSmartAttendanceReviewCard: React.FC<CRSmartAttendanceReviewCardProps> = ({
  currentUser,
  assignedClass,
  sectionId,
  attendanceDate,
  representativeMode = 'cr',
  genderScope,
  onOpenAssignAssistant,
  refreshTrigger = 0,
}) => {
  const isGR = representativeMode === 'gr';
  const resolvedGenderScope: StudentGender = genderScope || (isGR ? 'female' : 'male');
  const repShort = isGR ? 'GR' : 'CR';
  const groupLabel = isGR ? 'Girls' : 'Boys';
  const [reviewData, setReviewData] = useState<CRAttendanceReviewResponse | null>(null);
  const [workspace, setWorkspace] = useState<AttendanceWorkspaceResponse | null>(null);
  const [isExpanded, setIsExpanded] = useState(false);

  const [draftStatuses, setDraftStatuses] = useState<Record<string, AttendanceEntryStatus>>({});
  const [isLoading, setIsLoading] = useState(true);
  const [isSaving, setIsSaving] = useState(false);
  const [isConfirming, setIsConfirming] = useState(false);
  const [isSharing, setIsSharing] = useState(false);

  const [unmarkedPrompt, setUnmarkedPrompt] = useState<{
    count: number;
    students: Array<{ studentUid: string; studentName: string; rollNumber: string }>;
  } | null>(null);

  const [shareTarget, setShareTarget] = useState<ResolvedTeacherShareTarget | null>(null);
  const [pendingShare, setPendingShare] = useState<AttendanceShareHistoryDoc | null>(null);
  const [isConfirmingSent, setIsConfirmingSent] = useState(false);

  const [bannerSuccess, setBannerSuccess] = useState<string | null>(null);
  const [bannerError, setBannerError] = useState<string | null>(null);

  const cacheKey = `${currentUser.uid || currentUser.id || currentUser.email}::${assignedClass}::${sectionId || ''}::${attendanceDate}::${resolvedGenderScope}`;

  const applyBundle = useCallback(
    (bundle: SmartAttendanceCardCacheEntry) => {
      const { rev, ws } = bundle;
      setReviewData(rev);
      setWorkspace(ws);
      setDraftStatuses({});

      const scopedTrack =
        resolvedGenderScope === 'female' ? ws.dailyRecord.femaleTrack : ws.dailyRecord.maleTrack;
      const scopedWorkflowStatus =
        scopedTrack?.workflowStatus ||
        (!isGR && !ws.dailyRecord.femaleTrack ? ws.dailyRecord.workflowStatus : 'draft');

      if (scopedWorkflowStatus === 'awaiting_cr_review') {
        setIsExpanded(true);
      }

      if (ws.shareHistory.length > 0) {
        const scopedShares = ws.shareHistory.filter((s) =>
          resolvedGenderScope === 'female'
            ? s.sharingActorRole === 'gr' || s.sharingActorRole === 'assistant'
            : true
        );
        const latest = scopedShares[0] || ws.shareHistory[0];
        if (latest.shareStatus === 'whatsapp_opened' || latest.shareStatus === 'share_prepared') {
          setPendingShare(latest);
        } else {
          setPendingShare(null);
        }
      }
    },
    [resolvedGenderScope, isGR]
  );

  const loadAll = useCallback(
    async (forceRefresh = false) => {
      if (!assignedClass) return;

      const cached = smartAttendanceCardCache.get(cacheKey);
      if (
        cached &&
        !forceRefresh &&
        Date.now() - cached.fetchedAt < SMART_ATTENDANCE_CACHE_TTL_MS
      ) {
        applyBundle(cached);
        setIsLoading(false);
        return;
      }

      setIsLoading(true);
      setBannerError(null);
      try {
        const [rev, ws] = await Promise.all([
          fetchCRAttendanceReview({ projection: 'today-task', date: attendanceDate, classId: assignedClass }),
          fetchAttendanceWorkspace({ date: attendanceDate, classId: assignedClass, sectionId }),
        ]);
        const nextEntry: SmartAttendanceCardCacheEntry = {
          fetchedAt: Date.now(),
          rev,
          ws,
        };
        smartAttendanceCardCache.set(cacheKey, nextEntry);
        applyBundle(nextEntry);
      } catch (err: any) {
        setBannerError(err?.message || 'Unable to synchronize live smart attendance state.');
      } finally {
        setIsLoading(false);
      }
    },
    [assignedClass, sectionId, attendanceDate, cacheKey, applyBundle]
  );

  const lastRefreshTriggerRef = useRef<number>(refreshTrigger);

  useEffect(() => {
    const triggerIncreased = refreshTrigger > lastRefreshTriggerRef.current;
    lastRefreshTriggerRef.current = refreshTrigger;
    void loadAll(triggerIncreased);
  }, [loadAll, refreshTrigger]);

  // Lazy-resolve scheduled teacher WhatsApp target only when the review panel is expanded
  useEffect(() => {
    if (!isExpanded || !workspace?.attendanceRecordId || shareTarget) return;
    let cancelled = false;
    resolveScheduledTeacherShareTarget({
      attendanceRecordId: workspace.attendanceRecordId,
      scheduledSessionId:
        workspace?.timetable.liveSession?.scheduledSessionId ||
        workspace?.timetable.previousPendingSession?.scheduledSessionId ||
        null,
    })
      .then((t) => {
        if (!cancelled) setShareTarget(t);
      })
      .catch(() => {
        if (!cancelled) setShareTarget(null);
      });
    return () => {
      cancelled = true;
    };
  }, [
    isExpanded,
    workspace?.attendanceRecordId,
    workspace?.timetable.liveSession?.scheduledSessionId,
    workspace?.timetable.previousPendingSession?.scheduledSessionId,
    shareTarget,
  ]);

  const effectiveRows = useMemo<AttendanceWorkspaceRow[]>(() => {
    if (!workspace) return [];
    return workspace.rows.map((r) => ({
      ...r,
      status: Object.prototype.hasOwnProperty.call(draftStatuses, r.studentUid)
        ? draftStatuses[r.studentUid]
        : r.status,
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
    return { total: effectiveRows.length, present, absent, late, unmarked };
  }, [effectiveRows]);

  const unsavedEntries = useMemo(
    () =>
      Object.entries(draftStatuses).map(([studentUid, status]) => ({
        studentUid,
        status,
      })),
    [draftStatuses]
  );

  const activeTrackState =
    resolvedGenderScope === 'female'
      ? workspace?.dailyRecord.femaleTrack
      : workspace?.dailyRecord.maleTrack;
  const isTrackConfirmed = activeTrackState
    ? Boolean(activeTrackState.finalized || activeTrackState.workflowStatus === 'confirmed')
    : !isGR &&
      !workspace?.dailyRecord.femaleTrack &&
      Boolean(workspace?.dailyRecord.finalized || workspace?.dailyRecord.workflowStatus === 'confirmed');

  const handleToggleRow = (row: AttendanceWorkspaceRow, nextStatus: AttendanceEntryStatus) => {
    if (isTrackConfirmed) return;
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

  const handleSaveCREdits = async () => {
    if (!workspace || isSaving || unsavedEntries.length === 0) return;
    setIsSaving(true);
    setBannerError(null);
    setBannerSuccess(null);
    try {
      const res = await saveAttendanceDraft({
        attendanceDate,
        classId: assignedClass,
        scheduledSessionId:
          workspace?.timetable.liveSession?.scheduledSessionId ||
          workspace?.timetable.previousPendingSession?.scheduledSessionId ||
          null,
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
      smartAttendanceCardCache.delete(cacheKey);
      setBannerSuccess(`Saved ${res.savedCount} ${repShort} attendance correction(s).`);
    } catch (err: any) {
      setBannerError(err?.message || 'Failed to save attendance edits.');
    } finally {
      setIsSaving(false);
    }
  };

  const handleConfirmOfficialAttendance = async (
    unmarkedResolution: 'require_all_marked' | 'mark_unmarked_absent' = 'require_all_marked'
  ) => {
    if (!workspace || isConfirming) return;
    setIsConfirming(true);
    setBannerError(null);
    setBannerSuccess(null);
    try {
      const res = await confirmCRAttendance({
        attendanceRecordId: workspace.attendanceRecordId,
        attendanceDate,
        classId: assignedClass,
        entries: unsavedEntries,
        unmarkedResolution,
      });
      setUnmarkedPrompt(null);
      setDraftStatuses({});
      setBannerSuccess(
        `Official ${groupLabel.toLowerCase()} attendance confirmed by ${currentUser.name} (${res.counts.present} Present, ${res.counts.absent} Absent).`
      );
      await loadAll(true);
    } catch (err: any) {
      if (
        err instanceof SmartAttendanceApiError &&
        err.code === 'UNMARKED_STUDENTS_EXIST' &&
        err.unmarkedStudents
      ) {
        setUnmarkedPrompt({
          count: err.unmarkedCount || err.unmarkedStudents.length,
          students: err.unmarkedStudents,
        });
      } else {
        setBannerError(err?.message || 'Failed to confirm official attendance.');
      }
    } finally {
      setIsConfirming(false);
    }
  };

  const handleCRShareWithTeacher = async () => {
    if (!workspace || isSharing) return;
    setIsSharing(true);
    setBannerError(null);
    setBannerSuccess(null);
    try {
      const activeSession =
        workspace?.timetable.liveSession || workspace?.timetable.previousPendingSession;
      const target = await resolveScheduledTeacherShareTarget({
        attendanceRecordId: workspace.attendanceRecordId,
        scheduledSessionId: activeSession?.scheduledSessionId || null,
      });
      setShareTarget(target);

      const isConfirmed = isTrackConfirmed;
      const images = await generatePaginatedAttendanceImages({
        attendanceRecordId: workspace.attendanceRecordId,
        className: workspace.dailyRecord.className || assignedClass,
        sectionName: workspace.dailyRecord.sectionName,
        assignedClass,
        attendanceDate,
        displayDate: workspace.dailyRecord.displayDate,
        dayOfWeek: workspace.dailyRecord.dayOfWeek,
        subjectName: target.subjectName || activeSession?.subjectName,
        subjectCode: target.subjectCode || activeSession?.subjectCode,
        teacherName: target.teacherName || activeSession?.teacherName,
        room: activeSession?.room || workspace.dailyRecord.sourceRoom,
        displayTime: target.scheduledTime || activeSession?.displayTime,
        crName: activeTrackState?.confirmedByName || workspace.dailyRecord.confirmedByName || currentUser.name,
        representativeMode,
        genderScope: resolvedGenderScope,
        assistantName: workspace.latestTask?.assistantName || null,
        assistantRollNumber: workspace.latestTask?.assistantRollNumber || null,
        isConfirmedByCR: isConfirmed,
        confirmedAt: activeTrackState?.confirmedAt || workspace.dailyRecord.confirmedAt,
        entries: effectiveRows,
      });

      if (!target.available) {
        triggerAttendanceImagesDownload(images);
        setBannerError(
          target.unavailableReason ||
            'Scheduled teacher WhatsApp number is not registered. Report PNG downloaded for manual forwarding.'
        );
        return;
      }

      const prep = await prepareAttendanceShare({
        attendanceRecordId: workspace.attendanceRecordId,
        scheduledSessionId: target.scheduledSessionId,
        teacherUid: target.teacherUid,
        teacherName: target.teacherName,
        subjectName: target.subjectName,
        method:
          typeof navigator !== 'undefined' && typeof navigator.canShare === 'function'
            ? 'web_share'
            : 'wa_link',
        messagePreview: target.whatsappMessage,
      });
      setPendingShare(prep.shareRecord);

      const shareRes = await executeWhatsAppReportShare({
        images,
        waDigits: target.waDigits,
        whatsappMessage: target.whatsappMessage,
        teacherName: target.teacherName,
        subjectName: target.subjectName || assignedClass,
      });

      const updated = await recordAttendanceShareStatus({
        shareId: prep.shareRecord.id,
        shareStatus: shareRes.shareStatus,
        method: shareRes.method,
        failureReason: shareRes.success ? undefined : shareRes.message,
      });
      setPendingShare(updated.shareRecord);

      if (shareRes.success) {
        setBannerSuccess(shareRes.message);
      } else {
        setBannerError(shareRes.message);
      }
    } catch (err: any) {
      setBannerError(err?.message || 'Unable to prepare WhatsApp attendance report.');
    } finally {
      setIsSharing(false);
    }
  };

  const handleConfirmWhatsAppSent = async () => {
    if (!pendingShare || isConfirmingSent) return;
    setIsConfirmingSent(true);
    try {
      const res = await recordAttendanceShareStatus({
        shareId: pendingShare.id,
        shareStatus: 'user_confirmed_sent',
      });
      setPendingShare(null);
      setBannerSuccess(`Share status marked as Sent to ${res.shareRecord.teacherName}.`);
      await loadAll();
    } catch (err: any) {
      setBannerError(err?.message || 'Failed to confirm sent status.');
    } finally {
      setIsConfirmingSent(false);
    }
  };

  if (!assignedClass) return null;

  const timetable = workspace?.timetable;
  const activeTask =
    reviewData?.activeTodayTask &&
    isAttendanceAssistantTaskEffectivelyActive(reviewData.activeTodayTask)
      ? reviewData.activeTodayTask
      : null;
  const workflowStatus =
    activeTrackState?.workflowStatus ||
    (!isGR && !workspace?.dailyRecord.femaleTrack
      ? workspace?.dailyRecord.workflowStatus
      : 'draft') ||
    'draft';
  const isConfirmed = isTrackConfirmed;
  const isAwaitingReview = workflowStatus === 'awaiting_cr_review';
  const activeSession = timetable?.liveSession || timetable?.previousPendingSession || null;

  return (
    <section className="student-card bg-white border border-[#E9E2D9] rounded-2xl overflow-hidden shadow-xs">
      <details open={isAwaitingReview || !!bannerError} className="group/review">
        <summary className="flex min-h-14 list-none items-center gap-2 px-4 cursor-pointer text-sm font-bold">
          <ClipboardCheck size={17} />
          <span className="shrink-0">Live attendance</span>
          <span className="ml-auto min-w-0 truncate text-xs text-[#705843] font-medium">
            {isAwaitingReview ? 'Review needed' : isConfirmed ? 'Confirmed' : activeTask ? 'Assistant active' : activeSession?.subjectName}
          </span>
          <ChevronDown size={16} className="shrink-0 group-open/review:rotate-180" />
        </summary>
      <div className="px-4 py-3.5 bg-[#FFFDF9] border-b border-[#E6D8C7] flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="w-9 h-9 rounded-xl bg-[#493222] text-[#FFF9F1] flex items-center justify-center shrink-0">
            <ClipboardCheck className="w-4.5 h-4.5" />
          </div>
          <div className="min-w-0">
            <h3 className="text-sm font-bold text-[#38271C]">
              Live {groupLabel.toLowerCase()} attendance
            </h3>
            <p className="text-xs text-[#705843]">
              {assignedClass} · {groupLabel} ({repShort}) · {formatDisplayDateFromIso(attendanceDate)}
              {timetable ? ` · PKT ${formatTime24To12(timetable.karachiTime)}` : ''}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={onOpenAssignAssistant}
            className="min-h-11 px-3 py-1.5 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] rounded-xl text-xs font-bold flex items-center gap-1.5 cursor-pointer"
          >
            <UserCheck className="w-3.5 h-3.5" />
            <span>{activeTask ? 'Manage Assistant' : 'Assign Assistant'}</span>
          </button>
          <button
            type="button"
            onClick={() => void loadAll(true)}
            disabled={isLoading}
            className="min-w-11 min-h-11 flex items-center justify-center rounded-xl border border-[#E6D8C7] bg-[#FFF9F1] hover:bg-[#EFE3D3] text-[#493222] cursor-pointer"
            title="Refresh live attendance status"
            aria-label="Refresh smart attendance"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      <div className="p-4 space-y-3">
        {bannerError && (
          <div className="p-3 bg-[#FDE8E4] border border-[#C84B31]/40 rounded-xl flex items-start gap-2 text-xs text-[#A9321D]">
            <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
            <span className="flex-1">{bannerError}</span>
            <button type="button" onClick={() => setBannerError(null)} className="cursor-pointer">
              <X className="w-4 h-4" />
            </button>
          </div>
        )}

        {bannerSuccess && (
          <div className="p-3 bg-[#EAF2E9] border border-[#668064]/40 rounded-xl flex items-start gap-2 text-xs text-[#3E5B3C]">
            <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
            <span className="flex-1">{bannerSuccess}</span>
            <button type="button" onClick={() => setBannerSuccess(null)} className="cursor-pointer">
              <X className="w-4 h-4" />
            </button>
          </div>
        )}

        {isLoading && !workspace ? (
          <p className="text-xs text-[#806A56] py-3 text-center">
            Loading attendance...
          </p>
        ) : (
          <>
            {/* Status Row: Timetable State + Active Assistant */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              {/* Live / Previous Pending Status */}
              <div
                className={`p-3 rounded-xl border text-xs space-y-1 ${
                  isConfirmed
                    ? 'bg-[#EAF2E9] border-[#668064]/40'
                    : isAwaitingReview
                    ? 'bg-[#FFF3CD]/70 border-[#856404]/40'
                    : timetable?.mode === 'previous_class_pending'
                    ? 'bg-[#FFF3CD]/60 border-[#856404]/35'
                    : timetable?.mode === 'schedule_conflict'
                    ? 'bg-[#FDE8E4] border-[#C84B31]/40'
                    : 'bg-[#F8F0E5] border-[#E6D8C7]'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-bold text-[#38271C] flex items-center gap-1.5">
                    <Clock className="w-3.5 h-3.5 text-[#493222]" />
                    {isConfirmed
                      ? `Official ${groupLabel} Attendance Confirmed`
                      : isAwaitingReview
                      ? `${groupLabel} Attendance Awaiting ${repShort} Review`
                      : timetable?.mode === 'live_class'
                      ? 'Live Class Active'
                      : timetable?.mode === 'previous_class_pending'
                      ? 'Previous Class Attendance Pending'
                      : timetable?.mode === 'schedule_conflict'
                      ? 'Schedule Conflict Detected'
                      : timetable?.mode === 'before_class'
                      ? 'Before First Class'
                      : `Daily ${groupLabel} Attendance Status`}
                  </span>
                </div>
                <p className="text-[11px] text-[#5C4B3B] leading-snug">
                  {activeSession
                    ? `${activeSession.subjectName} · ${activeSession.teacherName || 'Faculty'} (${activeSession.displayTime})`
                    : timetable?.statusMessage || 'Single daily whole-section record.'}
                </p>
              </div>

              {/* Active Assistant Card */}
              <div className="p-3 rounded-xl border border-[#E6D8C7] bg-[#F8F0E5] text-xs space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-bold text-[#38271C] flex items-center gap-1.5">
                    <ShieldCheck className="w-3.5 h-3.5 text-[#668064]" />
                    Temporary Assistant
                  </span>
                  {activeTask && (
                    <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-[#EAF2E9] text-[#3E5B3C]">
                      ACTIVE
                    </span>
                  )}
                </div>
                {activeTask ? (
                  <p className="text-[11px] text-[#5C4B3B]">
                    <strong>{activeTask.assistantName}</strong> ({activeTask.assistantRollNumber}) ·
                    Status: {activeTask.status.replace('_', ' ')}
                  </p>
                ) : workspace?.dailyRecord.submittedByName ? (
                  <p className="text-[11px] text-[#5C4B3B]">
                    Submitted by <strong>{workspace.dailyRecord.submittedByName}</strong> (access ended)
                  </p>
                ) : (
                  <p className="text-[11px] text-[#806A56]">
                    No assistant today. Choose a {resolvedGenderScope === 'female' ? 'female' : 'male'} student who is present.
                  </p>
                )}
              </div>
            </div>

            {/* Pending WhatsApp Sent Confirmation Prompt */}
            {pendingShare && (
              <div className="p-3 bg-[#EAF2E9]/70 border border-[#668064]/45 rounded-xl flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 text-xs">
                <div>
                  <p className="font-bold text-[#38271C]">
                    WhatsApp Opened for {pendingShare.teacherName}
                  </p>
                  <p className="text-[11px] text-[#5C4B3B]">
                    Confirm after sending the PNG on WhatsApp.
                  </p>
                </div>
                <button
                  type="button"
                  disabled={isConfirmingSent}
                  onClick={handleConfirmWhatsAppSent}
                  className="min-h-[40px] px-3.5 py-1.5 bg-[#668064] hover:bg-[#526950] text-[#FFF9F1] rounded-xl text-xs font-bold shrink-0 cursor-pointer"
                >
                  {isConfirmingSent ? 'Updating...' : 'Confirm Sent'}
                </button>
              </div>
            )}

            {/* Summary Metrics + Primary Action Row */}
            {workspace && (
              <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                <div className="flex flex-wrap items-center gap-1.5 text-[11px] font-bold">
                  <span className="px-2.5 py-1 rounded-lg bg-[#EAF2E9] text-[#3E5B3C]">
                    Present: {liveCounts.present}
                  </span>
                  <span className="px-2.5 py-1 rounded-lg bg-[#FDE8E4] text-[#A9321D]">
                    Absent: {liveCounts.absent}
                  </span>
                  {liveCounts.unmarked > 0 && (
                    <span className="px-2.5 py-1 rounded-lg bg-[#FFF3CD] text-[#856404]">
                      Unmarked: {liveCounts.unmarked}
                    </span>
                  )}
                  <span className="px-2.5 py-1 rounded-lg bg-[#EFE3D3] text-[#493222]">
                    Share: {workspace.dailyRecord.shareStatus.replace(/_/g, ' ')}
                  </span>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setIsExpanded((prev) => !prev)}
                    className="min-h-[40px] px-3 py-1.5 bg-[#EFE3D3] hover:bg-[#E6D8C7] text-[#38271C] rounded-xl text-xs font-bold flex items-center gap-1.5 cursor-pointer"
                  >
                    {isAwaitingReview
                      ? 'Review & Confirm Roster'
                      : timetable?.mode === 'previous_class_pending' && !isConfirmed
                      ? 'Fill Previous Class Attendance'
                      : isConfirmed
                      ? 'Inspect Confirmed Roster'
                      : 'Open Daily Roster'}
                    {isExpanded ? (
                      <ChevronUp className="w-4 h-4" />
                    ) : (
                      <ChevronDown className="w-4 h-4" />
                    )}
                  </button>

                  <button
                    type="button"
                    disabled={isSharing || (shareTarget !== null && !shareTarget.available)}
                    onClick={handleCRShareWithTeacher}
                    title={
                      shareTarget && !shareTarget.available
                        ? shareTarget.unavailableReason || 'Teacher WhatsApp unavailable'
                        : 'Share Attendance Report with Scheduled Teacher on WhatsApp'
                    }
                    className="min-h-[40px] px-3.5 py-1.5 bg-[#668064] hover:bg-[#526950] text-[#FFF9F1] rounded-xl text-xs font-bold flex items-center gap-1.5 cursor-pointer disabled:opacity-45"
                  >
                    <Share2 className="w-3.5 h-3.5" />
                    {isSharing ? 'Preparing...' : 'Share with Teacher'}
                  </button>
                </div>
              </div>
            )}

            {shareTarget && !shareTarget.available && (
              <p className="text-[11px] text-[#856404] bg-[#FFF3CD]/50 border border-[#856404]/25 rounded-lg px-3 py-1.5">
                WhatsApp Share Notice: {shareTarget.unavailableReason}
              </p>
            )}

            {/* Expandable CR Review / Correction / Confirmation Roster */}
            {isExpanded && workspace && (
              <div className="pt-2 border-t border-[#E6D8C7] space-y-3">
                {effectiveRows.length === 0 ? (
                  <p className="text-xs text-[#806A56] text-center py-4">
                    No active {resolvedGenderScope === 'female' ? 'female' : 'male'} students are enrolled in {assignedClass} yet.
                  </p>
                ) : (
                  <div className="max-h-72 overflow-y-auto border border-[#E6D8C7] rounded-xl divide-y divide-[#EFE3D3] bg-white">
                    {effectiveRows.map((row) => (
                      <div
                        key={row.studentUid}
                        className="px-3.5 py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2"
                      >
                        <div className="min-w-0">
                          <p className="text-sm font-bold text-[#38271C] [overflow-wrap:anywhere]">
                            {row.studentName}
                          </p>
                          <p className="hidden md:block text-[11px] font-mono text-[#806A56]">
                            {row.rollNumber}
                            {row.markedByName
                              ? ` · Marked by ${row.markedByName} (${row.markedByRole || 'user'})`
                              : ' · Unmarked'}
                          </p>
                        </div>

                        <div className="flex items-center gap-1.5 shrink-0">
                          <button
                            type="button"
                            disabled={isConfirmed}
                            onClick={() => handleToggleRow(row, 'present')}
                            className={`min-h-[36px] px-3 py-1 rounded-lg text-xs font-bold border cursor-pointer disabled:opacity-55 ${
                              row.status === 'present'
                                ? 'bg-[#668064] text-[#FFF9F1] border-[#668064]'
                                : 'bg-white text-[#3E5B3C] border-[#668064]/40 hover:bg-[#EAF2E9]'
                            }`}
                          >
                            Present
                          </button>
                          <button
                            type="button"
                            disabled={isConfirmed}
                            onClick={() => handleToggleRow(row, 'absent')}
                            className={`min-h-[36px] px-3 py-1 rounded-lg text-xs font-bold border cursor-pointer disabled:opacity-55 ${
                              row.status === 'absent'
                                ? 'bg-[#C84B31] text-white border-[#C84B31]'
                                : 'bg-white text-[#A9321D] border-[#C84B31]/40 hover:bg-[#FDE8E4]'
                            }`}
                          >
                            Absent
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                {!isConfirmed && (
                  <div className="flex flex-wrap items-center justify-end gap-2">
                    {unsavedEntries.length > 0 && (
                      <button
                        type="button"
                        disabled={isSaving}
                        onClick={handleSaveCREdits}
                        className="min-h-[42px] px-4 py-2 bg-[#EFE3D3] hover:bg-[#E6D8C7] text-[#38271C] rounded-xl text-xs font-bold flex items-center gap-1.5 cursor-pointer"
                      >
                        <Save className="w-3.5 h-3.5" />
                        {isSaving ? 'Saving...' : `Save Corrections (${unsavedEntries.length})`}
                      </button>
                    )}

                    <button
                      type="button"
                      disabled={isConfirming || effectiveRows.length === 0}
                      onClick={() => handleConfirmOfficialAttendance('require_all_marked')}
                      className="min-h-[42px] px-5 py-2 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] rounded-xl text-xs font-bold flex items-center gap-1.5 cursor-pointer disabled:opacity-45"
                    >
                      <CheckCircle2 className="w-4 h-4" />
                      {isConfirming ? 'Confirming...' : 'Confirm Official Attendance'}
                    </button>
                  </div>
                )}
              </div>
            )}
          </>
        )}
      </div>

      {/* Explicit Unmarked Resolution Confirmation Modal (Never Silently Marks Absent) */}
      {unmarkedPrompt && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-[#2A1B12]/60 backdrop-blur-xs"
          role="dialog"
          aria-modal="true"
        >
          <div className="student-card bg-white border border-[#E9E2D9] rounded-2xl max-w-md w-full shadow-2xl overflow-hidden">
            <div className="px-5 py-4 bg-[#493222] text-[#FFF9F1] flex items-center justify-between">
              <div className="flex items-center gap-2">
                <AlertTriangle className="w-5 h-5 text-amber-300" />
                <h4 className="text-sm font-bold">Unmarked Students Remaining</h4>
              </div>
              <button
                type="button"
                onClick={() => setUnmarkedPrompt(null)}
                className="p-1 text-[#E6D8C7] hover:text-white cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-5 space-y-3">
              <p className="text-xs text-[#38271C] leading-relaxed">
                <strong>{unmarkedPrompt.count} student(s)</strong> are still unmarked. Please mark them individually or confirm marking all remaining unmarked students as <strong>Absent</strong>.
              </p>
              <div className="max-h-36 overflow-y-auto bg-[#F8F0E5] border border-[#E6D8C7] rounded-xl p-2.5 space-y-1 text-[11px]">
                {unmarkedPrompt.students.map((s) => (
                  <div key={s.studentUid} className="flex justify-between text-[#38271C]">
                    <span className="font-semibold">{s.studentName}</span>
                    <span className="hidden md:inline font-mono text-[#806A56]">{s.rollNumber}</span>
                  </div>
                ))}
              </div>
              <div className="flex flex-wrap items-center justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setUnmarkedPrompt(null)}
                  className="min-h-[42px] px-4 py-2 rounded-xl text-xs font-bold text-[#5C4B3B] hover:bg-[#EFE3D3] cursor-pointer"
                >
                  Go Back & Mark
                </button>
                <button
                  type="button"
                  disabled={isConfirming}
                  onClick={() => handleConfirmOfficialAttendance('mark_unmarked_absent')}
                  className="min-h-[42px] px-4 py-2 bg-[#C84B31] hover:bg-[#A9321D] text-white rounded-xl text-xs font-bold cursor-pointer disabled:opacity-50"
                >
                  {isConfirming ? 'Confirming...' : 'Mark Unmarked Absent & Confirm'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
      </details>
    </section>
  );
};
