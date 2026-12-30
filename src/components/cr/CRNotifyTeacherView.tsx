import React, { useEffect, useState } from 'react';
import {
  ArrowLeft,
  BellRing,
  CheckCircle2,
  AlertCircle,
  Clock,
  History,
  Send,
  CalendarX,
} from 'lucide-react';
import { ScheduleItem } from '../../data/portalData';
import type { RepresentativeRoleType } from '../../data/adminData';
import {
  getTeacherAlertHistory,
  TeacherAlertRecord,
} from '../../lib/teacherAlertService';
import { notifyTeacherForClass } from '../../lib/pwaNotificationService';

interface CRNotifyTeacherViewProps {
  assignedClass: string;
  sectionId?: string;
  representativeMode?: RepresentativeRoleType;
  crUser: { id: string; name: string; email: string };
  todaySchedule: ScheduleItem[];
  preselectedClass?: ScheduleItem;
  onBackToDashboard: () => void;
}

function formatCountdown(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}

export const CRNotifyTeacherView: React.FC<CRNotifyTeacherViewProps> = ({
  assignedClass,
  sectionId,
  representativeMode = 'cr',
  todaySchedule,
  preselectedClass,
  onBackToDashboard,
}) => {
  const repLabel = representativeMode === 'gr' ? 'GR' : 'CR';
  const [sendingClassId, setSendingClassId] = useState<string | null>(null);
  const [cooldownsByKey, setCooldownsByKey] = useState<Record<string, number>>({});
  const [statusFeedback, setStatusFeedback] = useState<{
    type: 'success' | 'error' | 'info';
    text: string;
  } | null>(null);
  const [alertHistory, setAlertHistory] = useState<TeacherAlertRecord[]>([]);
  const [isLoadingHistory, setIsLoadingHistory] = useState(true);

  useEffect(() => {
    let active = true;
    setIsLoadingHistory(true);
    getTeacherAlertHistory(assignedClass)
      .then((hist) => {
        if (active) setAlertHistory(hist);
      })
      .finally(() => {
        if (active) setIsLoadingHistory(false);
      });
    return () => {
      active = false;
    };
  }, [assignedClass]);

  // Live 1-second tick for active 5-minute per-class cooldown timers
  useEffect(() => {
    const hasActive = Object.values(cooldownsByKey).some((val) => val > 0);
    if (!hasActive) return;

    const timer = window.setInterval(() => {
      setCooldownsByKey((prev) => {
        const next: Record<string, number> = {};
        let changed = false;
        for (const [k, v] of Object.entries(prev)) {
          if (v > 1) {
            next[k] = v - 1;
            changed = true;
          } else if (v === 1) {
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    }, 1000);

    return () => window.clearInterval(timer);
  }, [cooldownsByKey]);

  const getClassCooldownKey = (cls: ScheduleItem) => cls.id || cls.subjectId || cls.subjectName;

  const handleInstantNotify = async (cls: ScheduleItem) => {
    const key = getClassCooldownKey(cls);
    if ((cooldownsByKey[key] || 0) > 0 || sendingClassId) return;

    setSendingClassId(key);
    setStatusFeedback(null);

    const res = await notifyTeacherForClass({
      assignedClass,
      sectionId: sectionId || null,
      representativeMode,
      entryId: cls.id,
      subjectId: cls.subjectId,
      subjectName: cls.subjectName,
      displayTime: cls.time || `${cls.startTime} - ${cls.endTime}`,
      startTime: cls.startTime,
      room: cls.room,
      teacherUid: cls.teacherUid || null,
      teacherEmail: cls.teacherEmail || null,
      teacherName: cls.teacher,
    });

    setSendingClassId(null);

    if (res.success) {
      const waitSecs = res.retryAfterSeconds || 300;
      setCooldownsByKey((prev) => ({ ...prev, [key]: waitSecs }));
      const pushNote = res.pushSent && res.pushSent > 0 ? ' + Web Push delivered' : '';
      setStatusFeedback({
        type: 'success',
        text: `${repLabel} reminder sent to ${res.teacherName || cls.teacher} for ${cls.subjectName} (${cls.room})${pushNote}.`,
      });

      const newRecord: TeacherAlertRecord = {
        id: res.alertId || res.notificationId || `alert_${Date.now()}`,
        classId: assignedClass,
        sectionId: sectionId || null,
        entryId: cls.id,
        subjectId: cls.subjectId,
        subjectName: res.subjectName || cls.subjectName,
        teacherUid: res.teacherUid,
        teacherName: res.teacherName || cls.teacher,
        teacherEmail: res.teacherEmail || '',
        scheduledTime: res.displayTime || cls.time,
        room: res.room || cls.room,
        sentByCRName: res.senderName || repLabel,
        senderRole: res.senderRole || representativeMode,
        sentAt: res.sentAt || new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
        status: 'Delivered',
        message: `${repLabel} reminder sent for ${cls.subjectName}`,
        timestamp: new Date().toISOString(),
        pushSent: res.pushSent,
      };
      setAlertHistory((prev) => [newRecord, ...prev.filter((a) => a.id !== newRecord.id)]);
      return;
    }

    if (res.cooldownActive && res.retryAfterSeconds) {
      setCooldownsByKey((prev) => ({ ...prev, [key]: res.retryAfterSeconds! }));
      setStatusFeedback({
        type: 'info',
        text:
          res.error ||
          `Reminder already sent for ${cls.subjectName}. Available again in ${formatCountdown(res.retryAfterSeconds)}.`,
      });
      return;
    }

    setStatusFeedback({
      type: 'error',
      text: res.error || 'Unable to notify teacher right now. Please try again.',
    });
  };

  // Sort preselected class to top if navigated from dashboard
  const orderedClasses = preselectedClass
    ? [
        ...todaySchedule.filter((c) => c.id === preselectedClass.id),
        ...todaySchedule.filter((c) => c.id !== preselectedClass.id),
      ]
    : todaySchedule;

  return (
    <div className="space-y-4">
      {/* Header */}
      <div className="flex items-center gap-3">
        <button
          type="button"
          onClick={onBackToDashboard}
          aria-label="Back to Dashboard"
          className="min-w-[44px] min-h-[44px] flex items-center justify-center bg-[#FFF9F1] hover:bg-[#EFE3D3] rounded-xl text-[#493222] border border-[#E6D8C7] transition-colors cursor-pointer shrink-0"
        >
          <ArrowLeft className="w-4 h-4" />
        </button>
        <div className="min-w-0">
          <h1 className="font-bold tracking-tight text-xl text-[#38271C] leading-tight">
            Notify Teacher
          </h1>
          <p className="text-xs text-[#806A56] truncate">
            {repLabel} Instant Class Reminder · {assignedClass || 'Assigned Section'}
          </p>
        </div>
      </div>

      {/* Feedback Banner */}
      {statusFeedback && (
        <div
          role="status"
          className={`p-3.5 rounded-2xl border flex items-start gap-2.5 text-xs ${
            statusFeedback.type === 'success'
              ? 'bg-[#EAF2E9] border-[#C5DEC3] text-[#2F5233]'
              : statusFeedback.type === 'info'
                ? 'bg-[#FFF9F1] border-[#D8C7B4] text-[#493222]'
                : 'bg-[#FDE8E4] border-[#F3C5BC] text-[#A73B24]'
          }`}
        >
          {statusFeedback.type === 'success' ? (
            <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5 text-[#668064]" />
          ) : (
            <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
          )}
          <span className="font-medium leading-relaxed">{statusFeedback.text}</span>
        </div>
      )}

      {/* Today's Classes + Dispatched Reminder History (2-column split on desktop) */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
      {/* Today's Classes — One-Click Instant Send */}
      <div className="lg:col-span-7 p-4 sm:p-5 student-card bg-white border border-[#E9E2D9] rounded-3xl space-y-3 shadow-2xs">
        <div className="flex items-center justify-between gap-2">
          <div>
            <h2 className="text-xs font-bold text-[#38271C] flex items-center gap-1.5">
              <BellRing className="w-4 h-4 text-[#493222]" />
              <span>Today&apos;s Scheduled Classes</span>
            </h2>
            <p className="text-[11px] text-[#806A56] mt-0.5">
              Tap Notify Teacher to send an instant alert showing {repLabel} attribution and class details. 5-minute cooldown per class.
            </p>
          </div>
        </div>

        {orderedClasses.length === 0 ? (
          <div className="py-8 px-4 bg-white border border-[#E6D8C7] rounded-2xl text-center space-y-2">
            <CalendarX className="w-7 h-7 text-[#806A56] mx-auto" />
            <p className="text-xs font-bold text-[#38271C]">No classes scheduled today</p>
            <p className="text-[11px] text-[#806A56] max-w-xs mx-auto">
              Teacher reminders can be sent on active class days from your published section timetable.
            </p>
          </div>
        ) : (
          <div className="divide-y divide-[#E6D8C7] bg-white border border-[#E6D8C7] rounded-2xl overflow-hidden">
            {orderedClasses.map((cls) => {
              const key = getClassCooldownKey(cls);
              const remainingSecs = cooldownsByKey[key] || 0;
              const isSendingThis = sendingClassId === key;
              const isPreselected = preselectedClass?.id === cls.id;

              return (
                <div
                  key={cls.id}
                  className={`p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3 transition-colors ${
                    isPreselected ? 'bg-[#FFFDF9]' : 'bg-white'
                  }`}
                >
                  <div className="min-w-0 space-y-1">
                    <div className="flex items-center gap-2">
                      <span className="font-bold text-sm text-[#38271C] truncate">
                        {cls.subjectName}
                      </span>
                    </div>
                    <p className="text-xs text-[#5B4738] truncate">
                      {cls.teacher || 'Assigned Instructor'} · {cls.time || `${cls.startTime} - ${cls.endTime}`} · {cls.room || 'Classroom'}
                    </p>
                  </div>

                  <button
                    type="button"
                    disabled={isSendingThis || remainingSecs > 0}
                    onClick={() => void handleInstantNotify(cls)}
                    className={`min-h-[42px] px-4 py-2 rounded-xl text-xs font-bold flex items-center justify-center gap-1.5 transition-all shrink-0 whitespace-nowrap touch-manipulation ${
                      remainingSecs > 0
                        ? 'bg-[#EFE3D3] text-[#806A56] cursor-not-allowed'
                        : isSendingThis
                          ? 'bg-[#493222]/80 text-[#FFF9F1] cursor-wait'
                          : 'bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] shadow-xs cursor-pointer active:scale-98'
                    }`}
                  >
                    {remainingSecs > 0 ? (
                      <>
                        <Clock className="w-3.5 h-3.5" />
                        <span className="tabular-nums">Wait {formatCountdown(remainingSecs)}</span>
                      </>
                    ) : (
                      <>
                        <Send className="w-3.5 h-3.5" />
                        <span>{isSendingThis ? 'Notifying...' : 'Notify Teacher'}</span>
                      </>
                    )}
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Dispatched Reminder History */}
      <div className="lg:col-span-5 p-4 sm:p-5 bg-white border border-[#E6D8C7] rounded-3xl space-y-3 shadow-2xs">
        <div className="flex items-center justify-between">
          <h2 className="text-xs font-bold text-[#38271C] flex items-center gap-1.5">
            <History className="w-4 h-4 text-[#806A56]" />
            <span>Recent Dispatched Reminders</span>
          </h2>
          {alertHistory.length > 0 && (
            <span className="text-[11px] font-semibold text-[#806A56] tabular-nums">
              {alertHistory.length} sent
            </span>
          )}
        </div>

        {isLoadingHistory ? (
          <div className="py-6 text-center text-xs text-[#806A56]">
            Loading dispatched reminders...
          </div>
        ) : alertHistory.length === 0 ? (
          <div className="py-6 text-center text-xs text-[#806A56]">
            No teacher reminders have been sent for {assignedClass || 'this section'} yet.
          </div>
        ) : (
          <div className="divide-y divide-[#E6D8C7]/80">
            {alertHistory.slice(0, 15).map((al) => {
              const roleTag = al.senderRole === 'gr' ? 'GR' : 'CR';
              return (
                <div key={al.id} className="py-2.5 flex items-center justify-between gap-3 text-xs">
                  <div className="min-w-0">
                    <p className="font-bold text-[#38271C] truncate">
                      {al.subjectName} · {al.teacherName}
                    </p>
                    <p className="text-[11px] text-[#806A56] mt-0.5 truncate">
                      {roleTag} {al.sentByCRName} · {al.sentAt} · {al.room}
                    </p>
                  </div>
                  <span className="text-[11px] font-bold text-[#668064] shrink-0">
                    {al.status || 'Delivered'}
                  </span>
                </div>
              );
            })}
          </div>
        )}
      </div>
      </div>
    </div>
  );
};
