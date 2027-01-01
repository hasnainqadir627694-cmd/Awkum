import { getKarachiDateTime, timeStringToMinutes } from '../../lib/scheduleEngine';
import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  CalendarDays,
  Clock,
  MapPin,
  Users,
  RefreshCw,
  AlertCircle,
  CheckCircle2,
  RotateCcw,
  Ban,
  X,
  ArrowLeft,
  Bell,
  ShieldAlert,
  History,
  Send,
} from 'lucide-react';
import { AdminUser } from '../../data/adminData';
import {
  CANCELLATION_REASON_OPTIONS,
  ClassScheduleExceptionDoc,
  NotificationDeliverySummary,
  TeacherOccurrenceLifecycleStatus,
  TeacherScheduledClassItem,
  formatHumanDateFromIso,
} from '../../lib/classCancellationPolicy';
import {
  TeacherTodaysClassesResponse,
  cancelScheduledClassOccurrence,
  fetchScheduledOccurrenceDetails,
  fetchTeacherTodaysClasses,
  restoreScheduledClassOccurrence,
  retryNotificationOutbox,
  sendManualCancellationAlert,
  subscribeToTeacherClassExceptions,
} from '../../lib/classCancellationService';

interface TeacherTodaysClassesViewProps {
  currentUser: AdminUser;
  onAttendance: (id: string, label: string) => boolean;
  onBackToDashboard: () => void;
}

const STATUS_BADGE_MAP: Record<
  TeacherOccurrenceLifecycleStatus,
  { label: string; className: string }
> = {
  upcoming: {
    label: 'Upcoming',
    className: 'bg-[#F8F0E5] text-[#493222] border-[#D8C7B4]',
  },
  live: {
    label: 'Live',
    className: 'bg-[#EAF2E9] text-[#355233] border-[#668064]/40',
  },
  completed: {
    label: 'Completed',
    className: 'bg-[#F3E9DD] text-[#6E5B49] border-[#E6D8C7]',
  },
  cancelled: {
    label: 'Cancelled',
    className: 'bg-[#FDE8E4] text-[#A73B24] border-[#C84B31]/35',
  },
  restored: {
    label: 'Restored',
    className: 'bg-[#EAF2E9] text-[#355233] border-[#668064]/40',
  },
};

export const TeacherTodaysClassesView: React.FC<TeacherTodaysClassesViewProps> = ({
  currentUser,
  onBackToDashboard, onAttendance,
}) => {
  const [dayIndex, selectDay] = useState(0);
  const [attendanceError, setAttendanceError] = useState(false);
  const [data, setData] = useState<TeacherTodaysClassesResponse | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  // Feedback banner after cancel / restore / retry
  const [feedback, setFeedback] = useState<{
    tone: 'success' | 'warning' | 'error';
    message: string;
    detail?: string | null;
    delivery?: NotificationDeliverySummary | null;
  } | null>(null);

  // Cancel confirmation dialog state
  const [cancelTarget, setCancelTarget] = useState<TeacherScheduledClassItem | null>(null);
  const [isLoadingTargetDetails, setIsLoadingTargetDetails] = useState(false);
  const [selectedReason, setSelectedReason] = useState<string>('');
  const [customNote, setCustomNote] = useState<string>('');
  const [isSubmittingCancel, setIsSubmittingCancel] = useState(false);
  const [dialogError, setDialogError] = useState<string | null>(null);

  // Restore confirmation dialog state
  const [restoreTarget, setRestoreTarget] = useState<TeacherScheduledClassItem | null>(null);
  const [restoreNote, setRestoreNote] = useState<string>('');
  const [isSubmittingRestore, setIsSubmittingRestore] = useState(false);
  const [restoreError, setRestoreError] = useState<string | null>(null);

  // Manual push / resend alert modal state
  const [manualNotifyTarget, setManualNotifyTarget] = useState<TeacherScheduledClassItem | null>(null);
  const [manualNotifyNote, setManualNotifyNote] = useState<string>('');
  const [isSubmittingManualNotify, setIsSubmittingManualNotify] = useState(false);
  const [manualNotifyError, setManualNotifyError] = useState<string | null>(null);

  // Retry outbox state
  const [retryingOutboxId, setRetryingOutboxId] = useState<string | null>(null);

  const isSubmittingRef = useRef(false);
  const suppressExceptionReloadUntilRef = useRef(0);

  const formatPushDeliveryLabel = (delivery: NotificationDeliverySummary): string => {
    if (delivery.pushStatus === 'sent' || (delivery.pushSentCount ?? 0) > 0) {
      const count = delivery.pushSentCount ?? 0;
      return `Push: ${count} device${count === 1 ? '' : 's'} notified`;
    }
    if (delivery.pushConfigured || delivery.pushStatus === 'no_subscribers') {
      return 'Push: ready (0 subscribed devices)';
    }
    return 'Push: not configured on this server';
  };

  const loadTodaysClasses = useCallback(async (silent = false, forceRefresh = false) => {
    if (silent) {
      setIsRefreshing(true);
    } else {
      setIsLoading(true);
    }
    setLoadError(null);
    try {
      const response = await fetchTeacherTodaysClasses(
        forceRefresh ? { refresh: true } : undefined
      );
      setData(response);
    } catch (err: any) {
      setLoadError(
        err?.message || 'Unable to load your scheduled classes for today. Please try again.'
      );
    } finally {
      setIsLoading(false);
      setIsRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void loadTodaysClasses(false);
  }, [loadTodaysClasses]);

  useEffect(() => {
    if (!data?.serverDate) return;
    const timer = setInterval(() => {
      if (getKarachiDateTime().date !== data.serverDate) {
        selectDay(0);
        void loadTodaysClasses(true);
      }
    }, 60000);
    return () => clearInterval(timer);
  }, [data?.serverDate, loadTodaysClasses]);

  // Real-time refresh whenever one of the teacher's classScheduleExceptions changes remotely
  useEffect(() => {
    if (!currentUser.uid) return;
    let initialSnapshot = true;
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    const unsub = subscribeToTeacherClassExceptions(currentUser.uid, () => {
      if (initialSnapshot) {
        initialSnapshot = false;
        return;
      }
      if (Date.now() < suppressExceptionReloadUntilRef.current) {
        return;
      }
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        if (Date.now() >= suppressExceptionReloadUntilRef.current) {
          void loadTodaysClasses(true, true);
        }
      }, 350);
    });
    return () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      unsub();
    };
  }, [currentUser.uid, loadTodaysClasses]);

  // Close dialogs cleanly on Escape when not submitting
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (cancelTarget && !isSubmittingCancel) {
        setCancelTarget(null);
        setDialogError(null);
      }
      if (restoreTarget && !isSubmittingRestore) {
        setRestoreTarget(null);
        setRestoreError(null);
      }
      if (manualNotifyTarget && !isSubmittingManualNotify) {
        setManualNotifyTarget(null);
        setManualNotifyError(null);
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [cancelTarget, isSubmittingCancel, restoreTarget, isSubmittingRestore, manualNotifyTarget, isSubmittingManualNotify]);

  const handleOpenCancelDialog = async (item: TeacherScheduledClassItem) => {
    setCancelTarget(item);
    setSelectedReason('');
    setCustomNote('');
    setDialogError(null);
    setIsLoadingTargetDetails(true);
    try {
      const res = await fetchScheduledOccurrenceDetails(item.exceptionId, item.occurrenceDate);
      if (res?.occurrence) {
        setCancelTarget(res.occurrence);
      }
    } catch {
      // Keep the already loaded item details if refresh check fails transiently
    } finally {
      setIsLoadingTargetDetails(false);
    }
  };

  const handleConfirmCancellation = async () => {
    if (!cancelTarget || isSubmittingRef.current) return;
    isSubmittingRef.current = true;
    setIsSubmittingCancel(true);
    setDialogError(null);

    try {
      const response = await cancelScheduledClassOccurrence({
        recurringScheduleId: cancelTarget.recurringScheduleId,
        classId: cancelTarget.classId,
        entryId: cancelTarget.entryId,
        subjectId: cancelTarget.subjectId,
        occurrenceDate: cancelTarget.occurrenceDate,
        reason: selectedReason || null,
        note: customNote.trim() || null,
      });

      setCancelTarget(null);
      const delivery = response.notificationDelivery || null;
      const hasDeliveryWarning = Boolean(delivery && delivery.failedCount > 0);
      setFeedback({
        tone: hasDeliveryWarning ? 'warning' : 'success',
        message:
          response.message ||
          `${cancelTarget.subjectName} (${cancelTarget.assignedClass}) has been cancelled for today.`,
        detail: response.attendanceActionTaken || null,
        delivery,
      });
      suppressExceptionReloadUntilRef.current = Date.now() + 3000;
      await loadTodaysClasses(true, true);
    } catch (err: any) {
      setDialogError(
        err?.message || 'Unable to cancel this class occurrence. Please try again.'
      );
    } finally {
      setIsSubmittingCancel(false);
      isSubmittingRef.current = false;
    }
  };

  const handleOpenRestoreDialog = (item: TeacherScheduledClassItem) => {
    setRestoreTarget(item);
    setRestoreNote('');
    setRestoreError(null);
  };

  const handleConfirmRestore = async () => {
    if (!restoreTarget || isSubmittingRef.current) return;
    isSubmittingRef.current = true;
    setIsSubmittingRestore(true);
    setRestoreError(null);

    try {
      const response = await restoreScheduledClassOccurrence({
        exceptionId: restoreTarget.exceptionId,
        reason: restoreNote.trim() || null,
      });

      setRestoreTarget(null);
      const delivery = response.notificationDelivery || null;
      const hasDeliveryWarning = Boolean(delivery && delivery.failedCount > 0);
      setFeedback({
        tone: hasDeliveryWarning ? 'warning' : 'success',
        message:
          response.message ||
          `${restoreTarget.subjectName} (${restoreTarget.assignedClass}) has been restored.`,
        delivery,
      });
      suppressExceptionReloadUntilRef.current = Date.now() + 3000;
      await loadTodaysClasses(true, true);
    } catch (err: any) {
      setRestoreError(
        err?.message || 'Unable to restore this cancelled class occurrence.'
      );
    } finally {
      setIsSubmittingRestore(false);
      isSubmittingRef.current = false;
    }
  };

  const handleOpenManualNotifyDialog = (item: TeacherScheduledClassItem) => {
    setManualNotifyTarget(item);
    setManualNotifyNote(item.exception?.cancellationNote || '');
    setManualNotifyError(null);
  };

  const handleConfirmManualNotify = async () => {
    if (!manualNotifyTarget || isSubmittingRef.current) return;
    isSubmittingRef.current = true;
    setIsSubmittingManualNotify(true);
    setManualNotifyError(null);

    try {
      const res = await sendManualCancellationAlert({
        exceptionId: manualNotifyTarget.exceptionId,
        customNote: manualNotifyNote.trim() || null,
      });
      setManualNotifyTarget(null);
      const delivery = res.notificationDelivery || null;
      setFeedback({
        tone: delivery && delivery.failedCount > 0 ? 'warning' : 'success',
        message:
          res.message ||
          `Cancellation alert pushed for ${manualNotifyTarget.subjectName} (${manualNotifyTarget.assignedClass}).`,
        delivery,
      });
      suppressExceptionReloadUntilRef.current = Date.now() + 3000;
      await loadTodaysClasses(true, true);
    } catch (err: any) {
      setManualNotifyError(
        err?.message || 'Unable to send manual cancellation alert right now.'
      );
    } finally {
      setIsSubmittingManualNotify(false);
      isSubmittingRef.current = false;
    }
  };

  const handleRetryNotificationOutbox = async (outboxId: string) => {
    if (retryingOutboxId) return;
    setRetryingOutboxId(outboxId);
    try {
      const res = await retryNotificationOutbox(outboxId);
      const delivery = res.notificationDelivery || null;
      setFeedback({
        tone: delivery && delivery.failedCount > 0 ? 'warning' : 'success',
        message: res.message || 'Notification delivery retried.',
        delivery,
      });
      suppressExceptionReloadUntilRef.current = Date.now() + 3000;
      await loadTodaysClasses(true, true);
    } catch (err: any) {
      setFeedback({
        tone: 'error',
        message: err?.message || 'Failed to retry student notification delivery.',
      });
    } finally {
      setRetryingOutboxId(null);
    }
  };

  const classes = data?.classes || [];
  const todayHistory: ClassScheduleExceptionDoc[] = data?.todayHistory || [];
  const formattedDate = data?.requestedDate ? formatHumanDateFromIso(data.requestedDate) : '';

  const days = data?.week || [];
  const day = days[dayIndex];
  const minutes = days.flatMap(d => d.classes).reduce((n,c) => n + (c.cancelled ? 0 :
    Math.max(0, timeStringToMinutes(c.endTime) - timeStringToMinutes(c.startTime))), 0);
  return (
    <div className="space-y-5 min-w-0">
      {/* Header Section */}
      <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl p-5 shadow-2xs space-y-4">
        <div className="flex items-start justify-between gap-3">
          <div className="space-y-1 min-w-0">
            <button
              type="button"
              onClick={onBackToDashboard}
              className="inline-flex items-center gap-1.5 text-xs font-bold text-[#806A56] hover:text-[#493222] transition-colors cursor-pointer mb-1"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              <span>Back to Dashboard</span>
            </button>
            <div className="flex items-center gap-2.5">
              <div className="w-10 h-10 rounded-2xl bg-[#493222] text-[#FFF9F1] flex items-center justify-center shrink-0">
                <CalendarDays className="w-5 h-5" />
              </div>
              <div className="min-w-0">
                <h1 className="text-lg sm:text-xl font-bold text-[#38271C] leading-tight">
                  My Schedule
                </h1>
                <p className="text-xs text-[#806A56] font-medium mt-0.5 tabular-nums">
                  {formattedDate
                    ? `${formattedDate} · ${data?.serverTimeKarachi || ''} PKT`
                    : 'All assigned classes scheduled for today'}
                </p>
              </div>
            </div>
          </div>

          <button
            type="button"
            onClick={() => void loadTodaysClasses(true, true)}
            disabled={isRefreshing || isLoading}
            className="min-h-[40px] px-3 py-2 bg-[#FFFDF9] border border-[#D8C7B4] hover:border-[#493222] text-[#38271C] text-xs font-bold rounded-xl flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50 shrink-0"
            aria-label="Refresh My Schedule"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isRefreshing ? 'animate-spin' : ''}`} />
            <span className="hidden sm:inline">Refresh</span>
          </button>
        </div>

        <p className="text-xs text-[#6E5B49] leading-relaxed">
          Showing all of your scheduled classes for today across every active class and section
          assignment. Cancelling an occurrence only affects today&apos;s session and leaves your
          recurring weekly timetable unchanged.
        </p>

        {day && <section className="space-y-3 min-w-0">
          <div className="flex flex-wrap justify-between gap-2 text-sm font-semibold">
            <span>Next 7 days</span><span>{Math.floor(minutes / 60)}h {minutes % 60}m teaching</span>
          </div>
          <div className="grid grid-cols-7 gap-1">
            {days.map(({ date, classes }, i) => <button key={date} aria-pressed={dayIndex === i}
              onClick={() => { selectDay(i); setAttendanceError(false); }}
              className={'rounded-xl py-2 min-w-0 text-[11px] sm:text-sm ' + (dayIndex === i ? 'bg-[#493222] text-white' : 'border border-[#D8C7B4]')}>
              {new Date(date).toLocaleDateString('en', { weekday: 'short', timeZone: 'UTC' })}
              <strong className="block text-base">{date.slice(-2)}</strong>
              <span>{classes.filter(c => !c.cancelled).length}</span>
            </button>)}
          </div>
          {!day.classes.length && <p className="text-sm py-3">No classes scheduled.</p>}
          {day.classes.map((c,i) => {
            const prior = day.classes.slice(0,i).filter(p => !p.cancelled);
            const gap = timeStringToMinutes(c.startTime) - Math.max(...prior.map(p => timeStringToMinutes(p.endTime)));
            return <div key={i}>
              {!c.cancelled && prior.length > 0 && gap !== 0 && <p className="text-xs font-semibold mb-2">{gap < 0 ? 'Schedule conflict · overlapping classes' : gap + ' min free'}</p>}
              <div className="rounded-xl border border-[#D8C7B4] p-3 sm:flex items-center gap-4 break-words">
                <span className="font-semibold text-sm tabular-nums">{c.startTime} – {c.endTime}</span>
                <div className="flex-1 min-w-0"><strong className="block">{c.subjectName}</strong>
                  <span className="text-sm">{c.assignedClass} · {c.room || 'Room TBA'}</span></div>
                {c.cancelled ? <strong>Cancelled</strong> : dayIndex === 0 && <button className="min-h-11 text-sm font-bold underline"
                  onClick={() => setAttendanceError(!onAttendance(c.subjectId,c.assignedClass))}>View attendance</button>}
              </div>
            </div>;
          })}
          {attendanceError && <p role="alert">Select this section from your dashboard to view attendance.</p>}
          <h2 className="font-bold pt-3">Today’s class management</h2>
        </section>}
        {/* Compact Real-Data Summary Strip */}
        {data && (
          <div className="grid grid-cols-3 sm:grid-cols-4 gap-2 pt-1">
            <div className="bg-[#FFFDF9] border border-[#E6D8C7] rounded-2xl px-3 py-2.5">
              <span className="text-[10px] font-bold uppercase tracking-wider text-[#806A56] block">
                Scheduled
              </span>
              <span className="text-lg font-extrabold text-[#38271C] tabular-nums">
                {data.summary.total}
              </span>
            </div>
            <div className="bg-[#FFFDF9] border border-[#E6D8C7] rounded-2xl px-3 py-2.5">
              <span className="text-[10px] font-bold uppercase tracking-wider text-[#668064] block">
                Active / Next
              </span>
              <span className="text-lg font-extrabold text-[#355233] tabular-nums">
                {data.summary.upcoming + data.summary.live + data.summary.restored}
              </span>
            </div>
            <div className="bg-[#FFFDF9] border border-[#E6D8C7] rounded-2xl px-3 py-2.5">
              <span className="text-[10px] font-bold uppercase tracking-wider text-[#C84B31] block">
                Cancelled
              </span>
              <span className="text-lg font-extrabold text-[#A73B24] tabular-nums">
                {data.summary.cancelled}
              </span>
            </div>
            <div className="hidden sm:block bg-[#FFFDF9] border border-[#E6D8C7] rounded-2xl px-3 py-2.5">
              <span className="text-[10px] font-bold uppercase tracking-wider text-[#806A56] block">
                Completed
              </span>
              <span className="text-lg font-extrabold text-[#6E5B49] tabular-nums">
                {data.summary.completed}
              </span>
            </div>
          </div>
        )}
      </div>

      {/* Action Feedback Banner */}
      {feedback && (
        <div
          role="status"
          className={`rounded-2xl border p-4 flex flex-col sm:flex-row sm:items-start justify-between gap-3 ${
            feedback.tone === 'success'
              ? 'bg-[#EAF2E9] border-[#668064]/40 text-[#2B4229]'
              : feedback.tone === 'warning'
                ? 'bg-[#FFF5E5] border-amber-300 text-[#5C3D12]'
                : 'bg-[#FDE8E4] border-[#C84B31]/40 text-[#8F2F1B]'
          }`}
        >
          <div className="flex items-start gap-2.5 min-w-0">
            {feedback.tone === 'success' ? (
              <CheckCircle2 className="w-4.5 h-4.5 shrink-0 mt-0.5 text-[#355233]" />
            ) : (
              <AlertCircle className="w-4.5 h-4.5 shrink-0 mt-0.5" />
            )}
            <div className="space-y-1 min-w-0 text-xs">
              <p className="font-bold leading-snug">{feedback.message}</p>
              {feedback.detail && (
                <p className="opacity-90 leading-snug">{feedback.detail}</p>
              )}
              {feedback.delivery && (
                <p className="text-[11px] opacity-85 tabular-nums">
                  In-app: {feedback.delivery.deliveredCount}/
                  {feedback.delivery.totalRecipients} delivered
                  {feedback.delivery.failedCount > 0
                    ? ` · ${feedback.delivery.failedCount} failed`
                    : ''}
                  {` · ${formatPushDeliveryLabel(feedback.delivery)}`}
                </p>
              )}
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0 self-end sm:self-start">
            {feedback.delivery?.canRetry && (
              <button
                type="button"
                onClick={() => void handleRetryNotificationOutbox(feedback.delivery!.outboxId)}
                disabled={retryingOutboxId === feedback.delivery.outboxId}
                className="min-h-[36px] px-3 py-1.5 bg-[#493222] text-[#FFF9F1] rounded-xl text-xs font-bold hover:bg-[#38271C] transition-colors cursor-pointer disabled:opacity-50"
              >
                {retryingOutboxId === feedback.delivery.outboxId
                  ? 'Retrying...'
                  : 'Retry Delivery'}
              </button>
            )}
            <button
              type="button"
              onClick={() => setFeedback(null)}
              aria-label="Dismiss notification"
              className="p-1.5 rounded-lg hover:bg-black/5 transition-colors cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>
      )}

      {/* Loading State */}
      {isLoading && (
        <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl p-8 text-center space-y-3">
          <RefreshCw className="w-6 h-6 text-[#806A56] animate-spin mx-auto" />
          <p className="text-xs font-semibold text-[#806A56]">
            Loading your scheduled classes for today...
          </p>
        </div>
      )}

      {/* Error State */}
      {!isLoading && loadError && (
        <div
          role="alert"
          className="bg-[#FDE8E4] border border-[#C84B31]/35 rounded-3xl p-6 text-center space-y-3"
        >
          <AlertCircle className="w-7 h-7 text-[#C84B31] mx-auto" />
          <div className="space-y-1">
            <h2 className="text-sm font-bold text-[#38271C]">Could Not Load My Schedule</h2>
            <p className="text-xs text-[#6E5B49] max-w-md mx-auto">{loadError}</p>
          </div>
          <button
            type="button"
            onClick={() => void loadTodaysClasses(false)}
            className="min-h-[42px] px-4 py-2 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] text-xs font-bold rounded-xl transition-colors cursor-pointer inline-flex items-center gap-2"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            <span>Try Again</span>
          </button>
        </div>
      )}

      {/* Empty State */}
      {!isLoading && !loadError && classes.length === 0 && (
        <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl p-8 text-center space-y-3">
          <div className="w-12 h-12 rounded-2xl bg-[#EFE3D3] text-[#493222] flex items-center justify-center mx-auto">
            <CalendarDays className="w-6 h-6" />
          </div>
          <div className="space-y-1">
            <h2 className="text-base font-bold text-[#38271C]">No Scheduled Classes Today</h2>
            <p className="text-xs text-[#806A56] max-w-sm mx-auto leading-relaxed">
              None of your active assigned subjects are scheduled on today&apos;s published class
              timetables ({data?.dayOfWeek || 'today'}).
            </p>
          </div>
        </div>
      )}

      {/* Today's Scheduled Classes List */}
      {!isLoading && !loadError && classes.length > 0 && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 items-start">
          {classes.map((item) => {
            const badge = STATUS_BADGE_MAP[item.lifecycleStatus];
            const isCancelled = item.lifecycleStatus === 'cancelled';
            const sectionBadge =
              item.className && item.sectionName
                ? `${item.className} · Section ${item.sectionName}`
                : item.assignedClass;

            return (
              <article
                key={item.exceptionId}
                className={`rounded-3xl border p-4 sm:p-5 transition-colors shadow-2xs space-y-3.5 ${
                  isCancelled
                    ? 'bg-[#FFF5F3] border-[#C84B31]/35'
                    : item.lifecycleStatus === 'live'
                      ? 'bg-[#FFFDF9] border-[#668064]/50'
                      : 'bg-[#FFF9F1] border-[#E6D8C7]'
                }`}
              >
                {/* Top Row: Subject Identity & Status */}
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0 space-y-1">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="px-2 py-0.5 bg-[#493222] text-[#FFF9F1] text-[10px] font-bold rounded-md tracking-tight">
                        {sectionBadge}
                      </span>
                      {item.subjectCode && (
                        <span className="px-2 py-0.5 bg-[#EFE3D3] text-[#493222] text-[10px] font-mono font-bold rounded-md">
                          {item.subjectCode}
                        </span>
                      )}
                    </div>
                    <h2
                      className={`text-base font-bold leading-snug ${
                        isCancelled ? 'text-[#8F2F1B] line-through decoration-[#C84B31]/60' : 'text-[#38271C]'
                      }`}
                    >
                      {item.subjectName}
                    </h2>
                  </div>

                  <span
                    className={`px-2.5 py-1 text-[11px] font-bold rounded-lg border shrink-0 ${badge.className}`}
                  >
                    {badge.label}
                  </span>
                </div>

                {/* Metadata Row: Time, Room, Enrolled Students */}
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs text-[#6E5B49]">
                  <span className="inline-flex items-center gap-1.5 font-semibold text-[#38271C] tabular-nums">
                    <Clock className="w-3.5 h-3.5 text-[#806A56]" />
                    {item.displayTime}
                  </span>
                  <span className="inline-flex items-center gap-1.5">
                    <MapPin className="w-3.5 h-3.5 text-[#806A56]" />
                    {item.room}
                  </span>
                  <span className="inline-flex items-center gap-1.5 tabular-nums">
                    <Users className="w-3.5 h-3.5 text-[#806A56]" />
                    {item.enrolledStudentCount}{' '}
                    {item.enrolledStudentCount === 1 ? 'enrolled student' : 'enrolled students'}
                  </span>
                </div>

                {/* Cancellation Details Block (when cancelled) */}
                {isCancelled && item.exception && (
                  <div className="bg-[#FFFDF9] border border-[#C84B31]/25 rounded-2xl p-3 space-y-1.5 text-xs">
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <span className="font-bold text-[#A73B24]">
                        Cancelled for {formatHumanDateFromIso(item.occurrenceDate)}
                      </span>
                      {item.notificationSummary && (
                        <span className="text-[11px] font-semibold text-[#6E5B49] inline-flex items-center gap-1.5 tabular-nums flex-wrap">
                          <Bell className="w-3 h-3 text-[#806A56]" />
                          <span>
                            {item.notificationSummary.deliveredCount}/
                            {item.notificationSummary.totalRecipients} notified
                          </span>
                          <span>·</span>
                          <span>{formatPushDeliveryLabel(item.notificationSummary)}</span>
                          {(item.exception.manualAlertCount ?? item.notificationSummary.manualAlertCount ?? 0) > 0 && (
                            <>
                              <span>·</span>
                              <span>
                                {item.exception.manualAlertCount ?? item.notificationSummary.manualAlertCount} manual resend
                                {(item.exception.manualAlertCount ?? item.notificationSummary.manualAlertCount) === 1 ? '' : 's'}
                              </span>
                            </>
                          )}
                        </span>
                      )}
                    </div>
                    {(item.exception.cancellationReason || item.exception.cancellationNote) && (
                      <p className="text-[#493222] leading-snug">
                        <span className="font-semibold">Reason: </span>
                        {item.exception.cancellationReason}
                        {item.exception.cancellationReason && item.exception.cancellationNote
                          ? ' — '
                          : ''}
                        {item.exception.cancellationNote}
                      </p>
                    )}
                    {item.notificationSummary?.canRetry && (
                      <div className="pt-1 flex items-center justify-between gap-2 flex-wrap">
                        <span className="text-[11px] font-semibold text-amber-800">
                          {item.notificationSummary.failedCount} notification(s) pending retry.
                        </span>
                        <button
                          type="button"
                          onClick={() =>
                            void handleRetryNotificationOutbox(item.notificationSummary!.outboxId)
                          }
                          disabled={retryingOutboxId === item.notificationSummary.outboxId}
                          className="px-2.5 py-1 bg-[#493222] text-[#FFF9F1] rounded-lg text-[11px] font-bold hover:bg-[#38271C] cursor-pointer disabled:opacity-50"
                        >
                          {retryingOutboxId === item.notificationSummary.outboxId
                            ? 'Retrying...'
                            : 'Retry Notifications'}
                        </button>
                      </div>
                    )}
                  </div>
                )}

                {/* Attendance Note (if in-progress or finalized on this session) */}
                {!isCancelled && item.attendanceWarning && (
                  <div className="bg-[#FFF5E5] border border-amber-300/80 rounded-2xl p-3 flex items-start gap-2 text-xs text-[#5C3D12]">
                    <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5 text-amber-700" />
                    <span className="leading-snug">{item.attendanceWarning}</span>
                  </div>
                )}

                {/* Action Footer */}
                <div className="pt-2 border-t border-[#E6D8C7]/80 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                  {isCancelled ? (
                    <>
                      <span className="text-[11px] text-[#806A56]">
                        {item.canRestore
                          ? 'Push a follow-up alert or restore this class before its scheduled end time.'
                          : item.restoreBlockedReason || 'Class time has passed.'}
                      </span>
                      <div className="flex flex-wrap items-center gap-2 shrink-0">
                        <button
                          type="button"
                          onClick={() => handleOpenManualNotifyDialog(item)}
                          className="min-h-[40px] px-3.5 py-2 bg-[#FFFDF9] border border-[#D8C7B4] hover:border-[#493222] text-[#38271C] text-xs font-bold rounded-xl transition-colors cursor-pointer inline-flex items-center justify-center gap-1.5 shrink-0"
                        >
                          <Send className="w-3.5 h-3.5 text-[#C84B31]" />
                          <span>Push / Resend Alert</span>
                        </button>
                        {item.canRestore && (
                          <button
                            type="button"
                            onClick={() => handleOpenRestoreDialog(item)}
                            className="min-h-[40px] px-4 py-2 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] text-xs font-bold rounded-xl transition-colors cursor-pointer inline-flex items-center justify-center gap-1.5 shrink-0"
                          >
                            <RotateCcw className="w-3.5 h-3.5" />
                            <span>Restore Class</span>
                          </button>
                        )}
                      </div>
                    </>
                  ) : item.canCancel ? (
                    <>
                      <span className="text-[11px] text-[#806A56]">
                        Cancels today&apos;s session only and notifies this section immediately.
                      </span>
                      <button
                        type="button"
                        onClick={() => void handleOpenCancelDialog(item)}
                        className="min-h-[40px] px-4 py-2 bg-[#FFFDF9] border border-[#C84B31]/50 text-[#A73B24] hover:bg-[#FDE8E4] text-xs font-bold rounded-xl transition-colors cursor-pointer inline-flex items-center justify-center gap-1.5 shrink-0"
                      >
                        <Ban className="w-3.5 h-3.5" />
                        <span>Cancel This Class</span>
                      </button>
                    </>
                  ) : (
                    <span className="text-[11px] text-[#806A56] font-medium">
                      {item.cancelBlockedReason || 'No cancellation actions available for this slot.'}
                    </span>
                  )}
                </div>
              </article>
            );
          })}
        </div>
      )}

      {/* Today's Schedule Exceptions Audit Trail */}
      {!isLoading && todayHistory.length > 0 && (
        <section className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl p-5 space-y-3">
          <div className="flex items-center gap-2">
            <History className="w-4 h-4 text-[#806A56]" />
            <h2 className="text-xs font-bold uppercase tracking-wider text-[#806A56]">
              Today&apos;s Cancellation &amp; Restoration Log
            </h2>
          </div>
          <div className="space-y-2">
            {todayHistory.map((exc) => (
              <div
                key={exc.id}
                className="bg-[#FFFDF9] border border-[#E6D8C7] rounded-2xl p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs"
              >
                <div className="space-y-0.5 min-w-0">
                  <div className="font-bold text-[#38271C] truncate">
                    {exc.subjectCode ? `${exc.subjectCode} — ` : ''}
                    {exc.subjectName} · {exc.assignedClass}
                  </div>
                  <div className="text-[11px] text-[#806A56] tabular-nums">
                    {exc.displayTime}
                    {exc.cancellationReason ? ` · ${exc.cancellationReason}` : ''}
                    {exc.status === 'restored' && exc.restoredByName
                      ? ` · Restored by ${exc.restoredByName}`
                      : ''}
                  </div>
                </div>
                <span
                  className={`px-2 py-0.5 text-[10px] font-bold rounded-md border self-start sm:self-center shrink-0 ${
                    exc.status === 'cancelled'
                      ? 'bg-[#FDE8E4] text-[#A73B24] border-[#C84B31]/30'
                      : 'bg-[#EAF2E9] text-[#355233] border-[#668064]/35'
                  }`}
                >
                  {exc.status === 'cancelled' ? 'Cancelled' : 'Restored'}
                </span>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Explicit Cancel Confirmation Dialog */}
      {cancelTarget && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="cancel-class-dialog-title"
        >
          <div
            className="fixed inset-0 bg-[#38271C]/50 backdrop-blur-xs"
            onClick={() => {
              if (!isSubmittingCancel) {
                setCancelTarget(null);
                setDialogError(null);
              }
            }}
          />
          <div className="relative z-10 w-full max-w-md bg-[#FFFDF9] border border-[#D8C7B4] rounded-3xl shadow-2xl overflow-hidden max-h-[92vh] flex flex-col">
            <div className="px-5 py-4 bg-[#FFF9F1] border-b border-[#E6D8C7] flex items-center justify-between gap-2">
              <div className="flex items-center gap-2.5">
                <div className="w-9 h-9 rounded-xl bg-[#FDE8E4] text-[#C84B31] flex items-center justify-center shrink-0">
                  <Ban className="w-4.5 h-4.5" />
                </div>
                <div>
                  <h2
                    id="cancel-class-dialog-title"
                    className="text-base font-bold text-[#38271C]"
                  >
                    Confirm Class Cancellation
                  </h2>
                  <p className="text-[11px] text-[#806A56]">
                    Single-occurrence cancellation for today only
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => {
                  if (!isSubmittingCancel) {
                    setCancelTarget(null);
                    setDialogError(null);
                  }
                }}
                aria-label="Close dialog"
                className="min-w-[36px] min-h-[36px] flex items-center justify-center rounded-xl text-[#806A56] hover:bg-[#EFE3D3] cursor-pointer"
              >
                <X className="w-4.5 h-4.5" />
              </button>
            </div>

            <div className="p-5 space-y-4 overflow-y-auto">
              {/* Academic Context Summary */}
              <div className="bg-[#F8F0E5] border border-[#E6D8C7] rounded-2xl p-3.5 space-y-1.5 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[#806A56]">Subject</span>
                  <span className="font-bold text-[#38271C] text-right">
                    {cancelTarget.subjectCode ? `${cancelTarget.subjectCode} — ` : ''}
                    {cancelTarget.subjectName}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[#806A56]">Class &amp; Section</span>
                  <span className="font-bold text-[#493222] text-right">
                    {cancelTarget.className && cancelTarget.sectionName
                      ? `${cancelTarget.className} · Section ${cancelTarget.sectionName}`
                      : cancelTarget.assignedClass}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[#806A56]">Date &amp; Time</span>
                  <span className="font-semibold text-[#38271C] text-right tabular-nums">
                    {formatHumanDateFromIso(cancelTarget.occurrenceDate)} ·{' '}
                    {cancelTarget.displayTime}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[#806A56]">Room</span>
                  <span className="font-semibold text-[#38271C]">{cancelTarget.room}</span>
                </div>
                <div className="flex items-center justify-between gap-2 pt-1 border-t border-[#E6D8C7]">
                  <span className="text-[#806A56]">Students to Notify</span>
                  <span className="font-extrabold text-[#38271C] tabular-nums">
                    {isLoadingTargetDetails
                      ? 'Checking...'
                      : `${cancelTarget.enrolledStudentCount} active ${
                          cancelTarget.enrolledStudentCount === 1 ? 'student' : 'students'
                        }${cancelTarget.crIncludedInCount ? ' (incl. CR)' : ''}`}
                  </span>
                </div>
              </div>

              {/* Attendance Warning if applicable */}
              {cancelTarget.attendanceWarning && (
                <div className="bg-[#FFF5E5] border border-amber-300 rounded-2xl p-3 flex items-start gap-2 text-xs text-[#5C3D12]">
                  <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5 text-amber-700" />
                  <span className="leading-snug">{cancelTarget.attendanceWarning}</span>
                </div>
              )}

              {/* Optional Reason Selection */}
              <div className="space-y-2">
                <label className="text-xs font-bold text-[#38271C] block">
                  Cancellation Reason <span className="font-normal text-[#806A56]">(Optional)</span>
                </label>
                <div className="grid grid-cols-2 gap-2">
                  {CANCELLATION_REASON_OPTIONS.map((preset) => {
                    const active = selectedReason === preset;
                    return (
                      <button
                        key={preset}
                        type="button"
                        onClick={() => setSelectedReason(active ? '' : preset)}
                        className={`px-3 py-2 rounded-xl border text-left text-xs font-semibold transition-colors cursor-pointer ${
                          active
                            ? 'bg-[#493222] text-[#FFF9F1] border-[#493222]'
                            : 'bg-white text-[#38271C] border-[#E6D8C7] hover:bg-[#F8F0E5]'
                        }`}
                      >
                        {preset}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Optional Short Note */}
              <div className="space-y-1.5">
                <label
                  htmlFor="cancel-class-note"
                  className="text-xs font-bold text-[#38271C] block"
                >
                  Additional Note for Students{' '}
                  <span className="font-normal text-[#806A56]">(Optional)</span>
                </label>
                <textarea
                  id="cancel-class-note"
                  rows={2}
                  maxLength={280}
                  value={customNote}
                  onChange={(e) => setCustomNote(e.target.value)}
                  placeholder="e.g., Makeup lecture will be announced next week."
                  className="w-full px-3 py-2 bg-white border border-[#D8C7B4] focus:border-[#493222] focus:outline-none rounded-xl text-xs text-[#38271C] placeholder:text-[#9E8B78] resize-none"
                />
              </div>

              <p className="text-[11px] text-[#806A56] leading-relaxed">
                This cancels only today&apos;s occurrence. Future weeks in the recurring timetable
                and other sections remain unaffected.
              </p>

              {dialogError && (
                <div
                  role="alert"
                  className="bg-[#FDE8E4] border border-[#C84B31]/40 rounded-xl p-3 text-xs font-semibold text-[#8F2F1B]"
                >
                  {dialogError}
                </div>
              )}
            </div>

            <div className="px-5 py-4 bg-[#FFF9F1] border-t border-[#E6D8C7] flex flex-col-reverse sm:flex-row sm:items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => {
                  setCancelTarget(null);
                  setDialogError(null);
                }}
                disabled={isSubmittingCancel}
                className="min-h-[42px] px-4 py-2 bg-white border border-[#D8C7B4] hover:bg-[#F3E9DD] text-[#38271C] text-xs font-bold rounded-xl transition-colors cursor-pointer disabled:opacity-50"
              >
                Go Back
              </button>
              <button
                type="button"
                onClick={() => void handleConfirmCancellation()}
                disabled={isSubmittingCancel}
                className="min-h-[42px] px-4 py-2 bg-[#C84B31] hover:bg-[#A73B24] text-white text-xs font-bold rounded-xl transition-colors cursor-pointer disabled:opacity-50 inline-flex items-center justify-center gap-2"
              >
                {isSubmittingCancel ? (
                  <>
                    <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                    <span>Cancelling...</span>
                  </>
                ) : (
                  <span>Confirm Cancellation</span>
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Controlled Restore Class Dialog */}
      {restoreTarget && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="restore-class-dialog-title"
        >
          <div
            className="fixed inset-0 bg-[#38271C]/50 backdrop-blur-xs"
            onClick={() => {
              if (!isSubmittingRestore) {
                setRestoreTarget(null);
                setRestoreError(null);
              }
            }}
          />
          <div className="relative z-10 w-full max-w-md bg-[#FFFDF9] border border-[#D8C7B4] rounded-3xl shadow-2xl overflow-hidden">
            <div className="px-5 py-4 bg-[#FFF9F1] border-b border-[#E6D8C7] flex items-center justify-between gap-2">
              <div className="flex items-center gap-2.5">
                <div className="w-9 h-9 rounded-xl bg-[#EAF2E9] text-[#355233] flex items-center justify-center shrink-0">
                  <RotateCcw className="w-4.5 h-4.5" />
                </div>
                <div>
                  <h2
                    id="restore-class-dialog-title"
                    className="text-base font-bold text-[#38271C]"
                  >
                    Restore Cancelled Class
                  </h2>
                  <p className="text-[11px] text-[#806A56]">
                    Students in this section will be notified immediately
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => {
                  if (!isSubmittingRestore) {
                    setRestoreTarget(null);
                    setRestoreError(null);
                  }
                }}
                aria-label="Close dialog"
                className="min-w-[36px] min-h-[36px] flex items-center justify-center rounded-xl text-[#806A56] hover:bg-[#EFE3D3] cursor-pointer"
              >
                <X className="w-4.5 h-4.5" />
              </button>
            </div>

            <div className="p-5 space-y-4">
              <div className="bg-[#F8F0E5] border border-[#E6D8C7] rounded-2xl p-3.5 space-y-1 text-xs">
                <div className="font-bold text-[#38271C]">
                  {restoreTarget.subjectCode ? `${restoreTarget.subjectCode} — ` : ''}
                  {restoreTarget.subjectName}
                </div>
                <div className="text-[#493222] font-semibold">
                  {restoreTarget.className && restoreTarget.sectionName
                    ? `${restoreTarget.className} · Section ${restoreTarget.sectionName}`
                    : restoreTarget.assignedClass}
                </div>
                <div className="text-[#806A56] tabular-nums">
                  {formatHumanDateFromIso(restoreTarget.occurrenceDate)} ·{' '}
                  {restoreTarget.displayTime} · {restoreTarget.room}
                </div>
              </div>

              <div className="space-y-1.5">
                <label
                  htmlFor="restore-class-note"
                  className="text-xs font-bold text-[#38271C] block"
                >
                  Restoration Note <span className="font-normal text-[#806A56]">(Optional)</span>
                </label>
                <input
                  id="restore-class-note"
                  type="text"
                  maxLength={200}
                  value={restoreNote}
                  onChange={(e) => setRestoreNote(e.target.value)}
                  placeholder="e.g., Class will be held as scheduled in the original room."
                  className="w-full px-3 py-2.5 bg-white border border-[#D8C7B4] focus:border-[#493222] focus:outline-none rounded-xl text-xs text-[#38271C] placeholder:text-[#9E8B78]"
                />
              </div>

              <p className="text-[11px] text-[#806A56] leading-relaxed">
                Restoring returns this occurrence to active status and preserves the original
                cancellation record in the audit trail.
              </p>

              {restoreError && (
                <div
                  role="alert"
                  className="bg-[#FDE8E4] border border-[#C84B31]/40 rounded-xl p-3 text-xs font-semibold text-[#8F2F1B]"
                >
                  {restoreError}
                </div>
              )}
            </div>

            <div className="px-5 py-4 bg-[#FFF9F1] border-t border-[#E6D8C7] flex flex-col-reverse sm:flex-row sm:items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => {
                  setRestoreTarget(null);
                  setRestoreError(null);
                }}
                disabled={isSubmittingRestore}
                className="min-h-[42px] px-4 py-2 bg-white border border-[#D8C7B4] hover:bg-[#F3E9DD] text-[#38271C] text-xs font-bold rounded-xl transition-colors cursor-pointer disabled:opacity-50"
              >
                Go Back
              </button>
              <button
                type="button"
                onClick={() => void handleConfirmRestore()}
                disabled={isSubmittingRestore}
                className="min-h-[42px] px-4 py-2 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] text-xs font-bold rounded-xl transition-colors cursor-pointer disabled:opacity-50 inline-flex items-center justify-center gap-2"
              >
                {isSubmittingRestore ? (
                  <>
                    <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                    <span>Restoring...</span>
                  </>
                ) : (
                  <span>Confirm Restore</span>
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Manual Push / Resend Cancellation Alert Dialog */}
      {manualNotifyTarget && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="manual-notify-dialog-title"
        >
          <div
            className="fixed inset-0 bg-[#38271C]/50 backdrop-blur-xs"
            onClick={() => {
              if (!isSubmittingManualNotify) {
                setManualNotifyTarget(null);
                setManualNotifyError(null);
              }
            }}
          />
          <div className="relative z-10 w-full max-w-md bg-[#FFFDF9] border border-[#D8C7B4] rounded-3xl shadow-2xl overflow-hidden">
            <div className="px-5 py-4 bg-[#FFF9F1] border-b border-[#E6D8C7] flex items-center justify-between gap-2">
              <div className="flex items-center gap-2.5">
                <div className="w-9 h-9 rounded-xl bg-[#FDE8E4] text-[#C84B31] flex items-center justify-center shrink-0">
                  <Send className="w-4.5 h-4.5" />
                </div>
                <div>
                  <h2
                    id="manual-notify-dialog-title"
                    className="text-base font-bold text-[#38271C]"
                  >
                    Push Cancellation Alert
                  </h2>
                  <p className="text-[11px] text-[#806A56]">
                    Send an immediate reminder to section students, CR, and GR
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => {
                  if (!isSubmittingManualNotify) {
                    setManualNotifyTarget(null);
                    setManualNotifyError(null);
                  }
                }}
                aria-label="Close dialog"
                className="min-w-[36px] min-h-[36px] flex items-center justify-center rounded-xl text-[#806A56] hover:bg-[#EFE3D3] cursor-pointer"
              >
                <X className="w-4.5 h-4.5" />
              </button>
            </div>

            <div className="p-5 space-y-4">
              <div className="bg-[#F8F0E5] border border-[#E6D8C7] rounded-2xl p-3.5 space-y-1 text-xs">
                <div className="font-bold text-[#38271C]">
                  {manualNotifyTarget.subjectCode ? `${manualNotifyTarget.subjectCode} — ` : ''}
                  {manualNotifyTarget.subjectName}
                </div>
                <div className="text-[#493222] font-semibold">
                  {manualNotifyTarget.className && manualNotifyTarget.sectionName
                    ? `${manualNotifyTarget.className} · Section ${manualNotifyTarget.sectionName}`
                    : manualNotifyTarget.assignedClass}
                </div>
                <div className="text-[#806A56] tabular-nums">
                  {manualNotifyTarget.displayTime} · Cancelled by {currentUser.name || 'Instructor'}
                </div>
              </div>

              <div className="space-y-1.5">
                <label
                  htmlFor="manual-notify-note"
                  className="text-xs font-bold text-[#38271C] block"
                >
                  Custom Note <span className="font-normal text-[#806A56]">(Optional)</span>
                </label>
                <textarea
                  id="manual-notify-note"
                  rows={2}
                  maxLength={280}
                  value={manualNotifyNote}
                  onChange={(e) => setManualNotifyNote(e.target.value)}
                  placeholder="e.g., Makeup class tomorrow at 11:00 AM in Room 204."
                  className="w-full px-3 py-2 bg-white border border-[#D8C7B4] focus:border-[#493222] focus:outline-none rounded-xl text-xs text-[#38271C] placeholder:text-[#9E8B78] resize-none"
                />
              </div>

              {manualNotifyError && (
                <div
                  role="alert"
                  className="bg-[#FDE8E4] border border-[#C84B31]/40 rounded-xl p-3 text-xs font-semibold text-[#8F2F1B]"
                >
                  {manualNotifyError}
                </div>
              )}
            </div>

            <div className="px-5 py-4 bg-[#FFF9F1] border-t border-[#E6D8C7] flex flex-col-reverse sm:flex-row sm:items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => {
                  setManualNotifyTarget(null);
                  setManualNotifyError(null);
                }}
                disabled={isSubmittingManualNotify}
                className="min-h-[42px] px-4 py-2 bg-white border border-[#D8C7B4] hover:bg-[#F3E9DD] text-[#38271C] text-xs font-bold rounded-xl transition-colors cursor-pointer disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void handleConfirmManualNotify()}
                disabled={isSubmittingManualNotify}
                className="min-h-[42px] px-4 py-2 bg-[#C84B31] hover:bg-[#A73B24] text-white text-xs font-bold rounded-xl transition-colors cursor-pointer disabled:opacity-50 inline-flex items-center justify-center gap-2"
              >
                {isSubmittingManualNotify ? (
                  <>
                    <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                    <span>Sending...</span>
                  </>
                ) : (
                  <>
                    <Send className="w-3.5 h-3.5" />
                    <span>Send Alert Now</span>
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
