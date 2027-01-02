import React, { useState } from 'react';
import {
  CalendarCheck,
  EllipsisVertical,
  BellRing,
  X,
  Clock,
  ArrowRight,
  FileDown,
  CheckCircle2,
  FileSpreadsheet,
  ChevronRight,
  MessageCircle,
} from 'lucide-react';
import { AttendanceSession } from '../../lib/attendanceService';
import { ScheduleItem } from '../../data/portalData';
import { RepresentativeRoleType, StudentGender, normalizeStudentGender } from '../../data/adminData';
import { LiveClassStartsInTag } from '../common/LiveClassCountdown';
import { shareAttendanceOnWhatsApp } from '../../lib/attendanceImageService';

interface CRDashboardViewProps {
  liveReview: React.ReactNode;
  assignedClass: string;
  classNameLabel?: string;
  sectionNameLabel?: string;
  firstName: string;
  todaySchedule: ScheduleItem[];
  todaySubjectSessions?: AttendanceSession[];
  totalEnrolled: number;
  recentSessions: AttendanceSession[];
  nextClass: ScheduleItem | undefined;
  representativeMode?: RepresentativeRoleType;
  genderScope?: StudentGender;
  onNavigateTab: (tab: 'dashboard' | 'attendance' | 'schedule' | 'students' | 'history' | 'weekly' | 'monthly' | 'notify') => void;
  onSelectSessionToMark?: (session: AttendanceSession) => void;
  onNotifyTeacherClick: (classItem: ScheduleItem) => void;
}

export const CRDashboardView: React.FC<CRDashboardViewProps> = ({
  liveReview,
  assignedClass,
  classNameLabel,
  sectionNameLabel,
  firstName,
  todaySchedule,
  todaySubjectSessions = [],
  totalEnrolled,
  recentSessions,
  nextClass,
  representativeMode = 'cr',
  genderScope,
  onNavigateTab,
  onSelectSessionToMark,
  onNotifyTeacherClick,
}) => {
  const isGR = representativeMode === 'gr';
  const resolvedGenderScope: StudentGender = genderScope || (isGR ? 'female' : 'male');

  const groupLabel = isGR ? 'Girls' : 'Boys';
  const [shareFeedback, setShareFeedback] = useState<string | null>(null);

  const [pdfPending, setPdfPending] = useState(false);
  const [pdfError, setPdfError] = useState(false);

  const downloadReport = async (session: AttendanceSession) => {
    if (pdfPending) return;
    setPdfPending(true);
    setPdfError(false);
    try {
      const { downloadAttendancePDF } = await import('../../lib/pdfReportService');
      downloadAttendancePDF(session, { representativeMode, genderScope: resolvedGenderScope });
    } catch {
      setPdfError(true);
    } finally {
      setPdfPending(false);
    }
  };

  const getScopedTrackSummary = (sess: AttendanceSession) => {
    const track = resolvedGenderScope === 'female' ? sess.femaleTrack : sess.maleTrack;
    if (track) {
      return {
        finalized: Boolean(track.finalized),
        presentCount: track.presentCount ?? 0,
        absentCount: track.absentCount ?? 0,
        unmarkedCount:
          track.unmarkedCount ??
          Math.max(0, (track.totalEnrolled ?? 0) - (track.presentCount ?? 0) - (track.absentCount ?? 0)),
        totalEnrolled: track.totalEnrolled ?? 0,
        attendancePercentage: track.attendancePercentage ?? 0,
      };
    }
    const scopedRecords = Object.values(sess.records || {}).filter(
      (r) => normalizeStudentGender(r.gender, 'male') === resolvedGenderScope
    );
    if (scopedRecords.length > 0) {
      const present = scopedRecords.filter((r) => r.status === 'present').length;
      const absent = scopedRecords.filter((r) => r.status === 'absent').length;
      const unmarked = scopedRecords.filter((r) => r.status === 'unmarked').length;
      const markedCount = present + absent;
      const pct = markedCount > 0 ? Math.round((present / markedCount) * 100) : 0;
      const trackFinalized =
        resolvedGenderScope === 'female'
          ? Boolean(sess.femaleTrack?.finalized)
          : Boolean(sess.maleTrack?.finalized || (!sess.femaleTrack && sess.finalized));
      return {
        finalized: trackFinalized,
        presentCount: present,
        absentCount: absent,
        unmarkedCount: unmarked,
        totalEnrolled: scopedRecords.length,
        attendancePercentage: pct,
      };
    }
    return {
      finalized: !isGR && Boolean(sess.finalized && !sess.femaleTrack),
      presentCount: !isGR ? sess.presentCount : 0,
      absentCount: !isGR ? sess.absentCount : 0,
      unmarkedCount: !isGR ? (sess.unmarkedCount ?? 0) : 0,
      totalEnrolled: !isGR ? sess.totalEnrolled : 0,
      attendancePercentage: !isGR ? sess.attendancePercentage : 0,
    };
  };

  const cleanSec = (sectionNameLabel || '').replace(/^section\s+/i, '').trim();
  const crScopeBadge =
    classNameLabel && cleanSec
      ? `${classNameLabel} · Section ${cleanSec}`
      : assignedClass || 'Assigned Section';

  const handleMarkSubjectSession = (sess: AttendanceSession) => {
    if (onSelectSessionToMark) {
      onSelectSessionToMark(sess);
    }
    onNavigateTab('attendance');
  };

  const [selection, setSelection] = useState<string | null>(null);
  const dialog = React.useRef<HTMLDialogElement>(null);
  const rows = todaySubjectSessions.map(session => {
    const stats = getScopedTrackSummary(session);
    const upcoming = !stats.finalized && session.status === 'upcoming';
    const slot = todaySchedule.find(item =>
      (item.subjectId || item.id) === session.subjectId && (item.startTime || '09:00') === session.startTime
    );
    return { session, stats, upcoming, slot };
  });
  const countdown = (row: typeof rows[number]) =>
    row.upcoming && nextClass?.startsIn && row.slot?.id === nextClass.id && row.session.startTime && row.session.endTime
      ? <LiveClassStartsInTag startTime={row.session.startTime} endTime={row.session.endTime} fallbackFormatted={nextClass.startsIn} />
      : null;
  const pending = rows.filter(row => !row.stats.finalized && !row.upcoming);
  const completed = rows.filter(row => row.stats.finalized).length;
  const featured = pending.at(-1) ?? rows.find(row => row.upcoming);
  const remaining = rows.filter(row => row !== featured);
  const selected = rows.find(row => row.session.id === selection);
  const showActions = (session: AttendanceSession) => {
    setSelection(session.id);
  };
  React.useEffect(() => {
    if (selected) dialog.current?.showModal();
    else if (dialog.current?.open) dialog.current.close();
  }, [selected?.session.id]);
  const close = () => dialog.current?.close();
  const hour = Number(new Date().toLocaleString('en-GB', { timeZone: 'Asia/Karachi', hour: '2-digit', hourCycle: 'h23' }));
  const greeting = hour < 12 ? 'Good morning' : hour < 17 ? 'Good afternoon' : 'Good evening';
  const rowAction = (row: typeof rows[number]) => row.upcoming ? 'View details' : row.stats.finalized ? 'View record' : 'Mark attendance';
  const openRow = (row: typeof rows[number]) => row.upcoming ? showActions(row.session) : handleMarkSubjectSession(row.session);
  const moreButton = (row: typeof rows[number]) => !row.upcoming && (
    <button type="button" aria-label={`More actions for ${row.session.subjectName}`} aria-haspopup="dialog"
      onClick={() => showActions(row.session)} className="size-11 shrink-0 grid place-items-center rounded-xl hover:bg-[#EFE3D3] cursor-pointer">
      <EllipsisVertical size={19} />
    </button>
  );
  const actionStyle = 'flex w-full items-center gap-3 rounded-xl px-3 min-h-12 text-sm font-semibold hover:bg-[#EFE3D3] cursor-pointer';
  const primary = 'flex items-center justify-center gap-2 min-h-11 rounded-xl bg-[#493222] px-4 text-sm font-bold text-[#FFF9F1] cursor-pointer hover:bg-[#38271C]';

  return (
    <div className="space-y-4 md:pb-4">
      <section className="student-welcome">
        <div className="flex justify-between gap-2 text-xs text-[#F3D4AA] font-semibold">
          <span>{isGR ? 'GR Portal' : 'CR Workspace'}</span>
          {new Date().toLocaleDateString('en-GB', { timeZone: 'Asia/Karachi', weekday: 'short', day: 'numeric', month: 'short' })}
        </div>
        <h1 aria-label={isGR ? 'GR Portal Dashboard' : 'Class Representative Dashboard'}
          className="mt-2 text-xl sm:text-2xl font-bold tracking-tight break-words">{greeting}{firstName && `, ${firstName}`}</h1>
        <p className="text-xs mt-1 break-words">{crScopeBadge} · {totalEnrolled} {groupLabel.toLowerCase()}</p>
        <dl className="mt-4 pt-3 border-t border-white/20 grid grid-cols-3 text-center">
          {([['Classes', rows.length], ['Completed', completed], ['Pending', pending.length]] as const).map(([label, count]) => (
            <div key={label} className="flex flex-col-reverse border-white/20 not-first:border-l">
              <dt className="text-xs">{label}</dt><dd className="font-bold text-xl tabular-nums">{count}</dd>
            </div>
          ))}
        </dl>
      </section>
      {pdfError && <div role="alert" className="rounded-xl bg-[#493222] p-3 text-sm text-white">PDF download failed.
        <button type="button" className="ml-2 underline" onClick={() => setPdfError(false)}>Dismiss</button></div>}
      {shareFeedback && <p role="status" className="text-sm">{shareFeedback}</p>}

      {featured && (
        <section className="student-card rounded-2xl border border-[#E6D8C7] bg-white p-4 sm:p-5">
          <div className="flex items-center justify-between gap-3">
            <span className="text-xs font-bold uppercase tracking-wider text-[#806A56]">{featured.upcoming ? 'Next class' : 'Attendance pending'}</span>
            {countdown(featured)}
          </div>
          <h2 className="mt-2 text-xl font-bold leading-tight">{featured.session.subjectName}</h2>
          <p className="mt-2 flex items-center gap-2 text-sm font-semibold"><Clock size={15} />{featured.session.displayTime}</p>
          <p className="mt-1 text-sm text-[#705843]">{featured.session.teacherName} · {featured.session.room}</p>
          <div className="flex items-center gap-2 mt-4">
            <button type="button" className={primary + ' flex-1 sm:flex-none'} onClick={() => openRow(featured)}>
              {rowAction(featured)} <ArrowRight size={16} />
            </button>
            {moreButton(featured)}
          </div>
        </section>
      )}

      {(remaining.length > 0 || !featured) && <section>
        <h2 className="mb-2 text-sm font-bold">Today’s classes</h2>
        <div className="student-card bg-white rounded-2xl border border-[#E6D8C7] divide-y divide-[#E6D8C7]">
          {!rows.length && <p className="p-5 text-center text-sm">No classes today</p>}
          {remaining.map(row => (
            <div key={row.session.id} className="flex items-center pr-1">
              <button type="button" className="flex flex-1 min-w-0 gap-3 items-center text-left p-3 sm:p-4 hover:bg-[#F8F0E5] cursor-pointer rounded-xl"
                aria-label={`${rowAction(row)} · ${row.session.subjectName} · ${row.session.displayTime}`} onClick={() => openRow(row)}>
                {row.stats.finalized ? <CheckCircle2 className="shrink-0 text-[#668064]" size={18} /> :
                  <Clock size={18} className={row.upcoming ? 'shrink-0 text-[#806A56]' : 'shrink-0 text-amber-700'} />}
                <span className="min-w-0 flex-1">
                  <strong className="block text-sm">{row.session.subjectName}</strong>
                  <span className="block text-xs text-[#705843] mt-1">{row.session.displayTime}</span>
                  {row.stats.finalized && <span className="block text-xs text-[#705843]">{row.stats.presentCount}/{row.stats.totalEnrolled} present · {row.stats.attendancePercentage}%</span>}
                </span>
                <span className="text-[11px] font-semibold">{countdown(row) ?? (row.stats.finalized ? 'Completed' : row.upcoming ? 'Upcoming' : 'Pending')}</span>
              </button>
              {moreButton(row)}
            </div>
          ))}
        </div>
      </section>}

      <dialog ref={dialog} onClose={() => setSelection(null)} aria-label="Class actions"
        onClick={event => { if (event.target === event.currentTarget) close(); }}
        className="m-auto w-[calc(100%-2rem)] max-w-sm rounded-3xl bg-white text-[#38271C] backdrop:bg-black/40 shadow-xl">
        {selected && <div className="p-4">
          <div className="flex items-start gap-2 justify-between border-b border-[#E6D8C7] pb-3 mb-2">
            <div className="min-w-0 break-words">
              <h2 className="text-lg font-bold">{selected.session.subjectName}</h2>
              <p className="text-sm">{selected.session.displayTime}</p>
              <p className="text-xs text-[#705843]">{selected.session.teacherName} · {selected.session.room}</p>
            </div>
            <button type="button" className="size-11 shrink-0 grid place-items-center cursor-pointer" aria-label="Close" onClick={close}><X size={18} /></button>
          </div>
          <button type="button" className={actionStyle} onClick={() => { close(); handleMarkSubjectSession(selected.session); }}>
            <CalendarCheck size={17} />{selected.upcoming ? 'Open session' : rowAction(selected)}
          </button>
          {selected.slot && <button type="button" className={actionStyle} onClick={() => { close(); if (selected.slot) onNotifyTeacherClick(selected.slot); }}>
            <BellRing size={17} />Notify teacher now
          </button>}
          {selected.stats.finalized && <>
            <button type="button" className={actionStyle} onClick={async () => {
              close();
              const res = await shareAttendanceOnWhatsApp(selected.session, selected.session.teacherWhatsappNumber, { representativeMode, genderScope: resolvedGenderScope });
              setShareFeedback(res.message);
              setTimeout(() => setShareFeedback(null), 5000);
            }}><MessageCircle size={17} />Share on WhatsApp</button>
            <button type="button" disabled={pdfPending} className={actionStyle} onClick={() => { close(); void downloadReport(selected.session); }}>
              <FileDown size={17} />Download PDF
            </button>
          </>}
        </div>}
      </dialog>
      {liveReview}
      <section className="student-card p-4 bg-white border border-[#E9E2D9] rounded-2xl space-y-2">
        <div className="flex items-center justify-between">
          <span className="text-[11px] font-bold text-[#806A56] uppercase tracking-wider">
            Recent activity
          </span>
          <button
            onClick={() => onNavigateTab('history')}
            className="min-h-11 text-xs font-semibold text-[#493222] hover:underline flex items-center gap-1"
          >
            <span>View All</span>
            <ChevronRight className="w-3.5 h-3.5" />
          </button>
        </div>

        {recentSessions.length === 0 ? (
          <div className="py-6 text-center text-xs text-[#806A56] bg-white rounded-xl border border-[#E6D8C7]">
            <FileSpreadsheet className="w-7 h-7 mx-auto mb-1 text-[#806A56]/60" />
            <p className="font-semibold text-[#38271C]">No attendance recorded yet</p>
          </div>
        ) : (
          <div className="divide-y divide-[#E6D8C7] bg-white rounded-xl border border-[#E6D8C7] overflow-hidden">
            {recentSessions.slice(0, 3).map((s) => {
              const scoped = getScopedTrackSummary(s);
              return (
              <div key={s.id} className="p-3 flex items-center justify-between hover:bg-[#F8F0E5] transition-colors">
                <div className="flex items-center gap-3 min-w-0">
                  <div title={s.dayOfWeek} className="w-9 h-8 shrink-0 rounded-lg bg-[#EFE3D3] text-[#493222] flex items-center justify-center font-bold text-xs">
                    {s.dayOfWeek.slice(0, 3)}
                  </div>
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-bold text-xs text-[#38271C]">{s.subjectName || s.displayDate}</span>
                      <span className="px-1.5 py-0.2 bg-[#EAF2E9] text-[#668064] text-[9px] font-bold rounded tabular-nums">
                        {scoped.finalized ? `${scoped.attendancePercentage}%` : 'Pending'}
                      </span>
                    </div>
                    <span className="text-[11px] text-[#806A56]">
                      {s.subjectName && <>{s.displayDate} · </>}
                      {scoped.finalized
                        ? `${scoped.presentCount} Present · ${scoped.absentCount} Absent (${groupLabel})`
                        : `${groupLabel} attendance pending`}
                    </span>
                  </div>
                </div>

                <button
                  type="button"
                  disabled={!scoped.finalized || pdfPending}
                  onClick={() => {
                    if (!scoped.finalized) return;
                    void downloadReport(s);
                  }}
                  className={`size-11 grid place-items-center shrink-0 rounded-lg transition-colors ${
                    scoped.finalized
                      ? 'text-[#493222] hover:bg-[#EFE3D3] cursor-pointer'
                      : 'text-[#806A56]/40 cursor-not-allowed'
                  }`}
                  title={scoped.finalized ? 'Download Attendance PDF' : 'Available once finalized'}
                >
                  <FileDown className="w-4 h-4" />
                </button>
              </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
};
