/**
 * Mandatory 7-Second Read-Gate Live Announcement Popup
 *
 * Behaviour:
 * - Displays targeted live announcements from Master Admin, Teachers, and CRs.
 * - Online users see new targeted announcements immediately; returning offline users
 *   see queued unread announcements one by one in sequence, newest first.
 * - Enforces a 7-second countdown timer below/on the OK button so recipients must
 *   read the announcement before dismissing (backdrop, Escape, and OK remain locked until 0s).
 * - Designed in AWKUM ClassHub's warm academic broadsheet aesthetic (`design.md` tokens).
 */

import React, { useEffect, useRef, useState } from 'react';
import {
  Megaphone,
  ShieldCheck,
  GraduationCap,
  Users,
  Clock,
  CheckCircle2,
  AlertTriangle,
  Calendar,
} from 'lucide-react';
import type { AnnouncementItem } from '../../data/adminData';
import {
  ANNOUNCEMENT_READ_GATE_SECONDS,
  getAudienceSummaryLabel,
  getAuthorRoleLabel,
  getRemainingReadGateSeconds,
  isCRAnnouncement,
  normalizeAnnouncementAuthorRole,
} from '../../lib/announcementPolicy';

interface AnnouncementReadGateModalProps {
  announcements: AnnouncementItem[];
  onAcknowledge: (announcementId: string) => void | Promise<void>;
  readGateSeconds?: number;
}

export const AnnouncementReadGateModal: React.FC<AnnouncementReadGateModalProps> = ({
  announcements,
  onAcknowledge,
  readGateSeconds = ANNOUNCEMENT_READ_GATE_SECONDS,
}) => {
  const current = announcements[0] || null;
  const totalInQueue = announcements.length;

  const openedAtRef = useRef<number>(Date.now());
  const [secondsLeft, setSecondsLeft] = useState<number>(readGateSeconds);
  const [isAcknowledging, setIsAcknowledging] = useState(false);

  // Reset the 7-second read gate whenever the active announcement ID changes
  useEffect(() => {
    if (!current) return;
    openedAtRef.current = Date.now();
    setSecondsLeft(readGateSeconds);
    setIsAcknowledging(false);

    const interval = window.setInterval(() => {
      const remaining = getRemainingReadGateSeconds(
        openedAtRef.current,
        Date.now(),
        readGateSeconds
      );
      setSecondsLeft(remaining);
      if (remaining <= 0) {
        window.clearInterval(interval);
      }
    }, 200);

    return () => window.clearInterval(interval);
  }, [current?.id, readGateSeconds]);

  // Block Escape key dismissal while countdown is active
  useEffect(() => {
    if (!current) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
      }
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [current]);

  if (!current) return null;

  const authorRole = normalizeAnnouncementAuthorRole(current.authorRole);
  const isCR = isCRAnnouncement(current);
  const isUrgent = Boolean(current.urgent || current.priority === 'urgent');
  const isUnlocked = secondsLeft <= 0 && !isAcknowledging;
  const progressPct = Math.min(
    100,
    Math.max(0, ((readGateSeconds - secondsLeft) / Math.max(1, readGateSeconds)) * 100)
  );

  const originMeta =
    authorRole === 'gr'
      ? {
          seal: 'GIRL REPRESENTATIVE DISPATCH · PINNED TOP',
          icon: Users,
          accentBg: 'bg-[#493222]',
          accentText: 'text-[#FFF9F1]',
          badgeTone: 'bg-[#F5E7D3] text-[#493222] border-[#D8C1A3]',
        }
      : authorRole === 'cr'
        ? {
            seal: 'CLASS REPRESENTATIVE DISPATCH · PINNED TOP',
            icon: Users,
            accentBg: 'bg-[#493222]',
            accentText: 'text-[#FFF9F1]',
            badgeTone: 'bg-[#F5E7D3] text-[#493222] border-[#D8C1A3]',
          }
        : authorRole === 'teacher'
          ? {
              seal:
                current.teacherAudienceMode === 'gr_only'
                  ? 'FACULTY DIRECTIVE · GR ONLY'
                  : current.teacherAudienceMode === 'cr_and_gr_only'
                    ? 'FACULTY DIRECTIVE · CR & GR ONLY'
                    : current.teacherAudienceMode === 'cr_only'
                      ? 'FACULTY DIRECTIVE · CR ONLY'
                      : 'FACULTY COURSE ANNOUNCEMENT · ENROLLED STUDENTS',
              icon: GraduationCap,
              accentBg: 'bg-[#38271C]',
              accentText: 'text-[#FFF9F1]',
              badgeTone: 'bg-[#EAF2E9] text-[#2F4F2E] border-[#C5DEC3]',
            }
          : {
              seal: 'MASTER ADMIN OFFICIAL DIRECTIVE',
              icon: ShieldCheck,
              accentBg: 'bg-[#2C1E14]',
              accentText: 'text-[#FFF9F1]',
              badgeTone: 'bg-[#EFE3D3] text-[#493222] border-[#D6C2AA]',
            };

  const OriginIcon = originMeta.icon;
  const authorDisplay = current.authorName || current.postedBy || getAuthorRoleLabel(authorRole);
  const audienceDisplay = getAudienceSummaryLabel(current);

  const handleConfirmRead = async () => {
    if (!isUnlocked) return;
    setIsAcknowledging(true);
    try {
      await onAcknowledge(current.id);
    } finally {
      setIsAcknowledging(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-[100] flex items-center justify-center p-4 sm:p-6 bg-[#24170F]/75 backdrop-blur-xs"
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="read-gate-announcement-title"
      aria-describedby="read-gate-announcement-body"
    >
      <div className="w-full max-w-lg bg-[#FFFDF9] border border-[#D8C7B4] rounded-[28px] shadow-2xl overflow-hidden flex flex-col max-h-[90vh]">
        {/* Broadsheet Top Masthead */}
        <div className={`${originMeta.accentBg} ${originMeta.accentText} px-5 sm:px-6 pt-5 pb-4`}>
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2 min-w-0">
              <div className="w-8 h-8 rounded-xl bg-white/12 border border-white/15 flex items-center justify-center shrink-0">
                <OriginIcon className="w-4 h-4 text-[#F3D8A8]" />
              </div>
              <span className="text-[10px] font-extrabold uppercase tracking-[0.14em] text-[#F3D8A8] truncate">
                {originMeta.seal}
              </span>
            </div>

            {totalInQueue > 1 && (
              <span className="px-2.5 py-1 rounded-lg bg-white/12 border border-white/15 text-[11px] font-bold text-[#FFF9F1] tabular-nums shrink-0">
                1 of {totalInQueue} unread
              </span>
            )}
          </div>

          <h2
            id="read-gate-announcement-title"
            className="mt-3 font-serif text-lg sm:text-xl font-bold leading-snug text-[#FFF9F1]"
          >
            {current.title}
          </h2>

          {/* Sender Attribution Strip */}
          <div className="mt-2.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-[#E6D5C3]">
            <span className="font-semibold text-[#FFF9F1]">
              Announced by {authorDisplay}
            </span>
            <span aria-hidden="true">·</span>
            <span>{getAuthorRoleLabel(authorRole)}</span>
            {current.date && (
              <>
                <span aria-hidden="true">·</span>
                <span className="inline-flex items-center gap-1">
                  <Calendar className="w-3 h-3 opacity-80" />
                  {current.date}
                </span>
              </>
            )}
          </div>
        </div>

        {/* Hairline Audience & Urgency Ledger */}
        <div className="px-5 sm:px-6 py-2.5 bg-[#F8F0E5] border-b border-[#E6D8C7] flex flex-wrap items-center justify-between gap-2 text-[11px]">
          <div className="flex items-center gap-1.5 text-[#5D4837] font-semibold min-w-0">
            <Megaphone className="w-3.5 h-3.5 text-[#493222] shrink-0" />
            <span className="truncate">{audienceDisplay}</span>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            {current.targetGender === 'male' && (
              <span className="px-2 py-0.5 rounded-md border bg-[#EFE3D3] border-[#D8C7B4] text-[#493222] text-[10px] font-bold uppercase tracking-wider">
                Boys Only
              </span>
            )}
            {current.targetGender === 'female' && (
              <span className="px-2 py-0.5 rounded-md border bg-[#F5E7D3] border-[#D8C1A3] text-[#493222] text-[10px] font-bold uppercase tracking-wider">
                Girls Only
              </span>
            )}
            {isCR && (
              <span className="px-2 py-0.5 rounded-md border bg-[#FFFDF9] border-[#D8C7B4] text-[#493222] text-[10px] font-bold uppercase tracking-wider">
                Pinned Top
              </span>
            )}
            {isUrgent && (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-[#FDE8E4] border border-[#F5C2B8] text-[#C84B31] text-[10px] font-bold uppercase tracking-wider">
                <AlertTriangle className="w-3 h-3" />
                Urgent
              </span>
            )}
          </div>
        </div>

        {/* Readable Broadsheet Message Body */}
        <div
          id="read-gate-announcement-body"
          className="px-5 sm:px-6 py-5 overflow-y-auto flex-1 bg-[#FFFDF9]"
        >
          <p className="text-sm sm:text-[15px] text-[#38271C] leading-relaxed whitespace-pre-line font-normal">
            {current.message}
          </p>
        </div>

        {/* Footer Read-Gate Action & 7-Second Countdown */}
        <div className="px-5 sm:px-6 py-4 bg-[#FFF9F1] border-t border-[#E6D8C7] space-y-2.5">
          {/* Thin Reading Progress Track */}
          <div className="w-full h-1.5 rounded-full bg-[#EFE3D3] overflow-hidden" aria-hidden="true">
            <div
              className={`h-full transition-all duration-200 ${
                isUnlocked ? 'bg-[#668064]' : 'bg-[#493222]'
              }`}
              style={{ width: `${progressPct}%` }}
            />
          </div>

          <button
            type="button"
            disabled={!isUnlocked}
            onClick={handleConfirmRead}
            className={`w-full min-h-[46px] px-4 py-3 rounded-2xl text-sm font-bold transition-all flex items-center justify-center gap-2 ${
              isUnlocked
                ? 'bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] shadow-md cursor-pointer'
                : 'bg-[#E6D8C7] text-[#7A6452] cursor-not-allowed'
            }`}
          >
            {isUnlocked ? (
              <>
                <CheckCircle2 className="w-4 h-4 text-[#A7C4A4]" />
                <span>
                  {totalInQueue > 1 ? 'OK — Next Announcement' : 'OK, I Have Read This'}
                </span>
              </>
            ) : (
              <>
                <Clock className="w-4 h-4" />
                <span>OK</span>
              </>
            )}
          </button>

          {/* Countdown explicitly shown below the OK button */}
          <div className="text-center text-xs font-semibold tabular-nums">
            {secondsLeft > 0 ? (
              <span className="text-[#806A56]">
                Please read carefully — button unlocks in{' '}
                <strong className="text-[#C84B31] font-extrabold">{secondsLeft}s</strong>
              </span>
            ) : (
              <span className="text-[#668064]">
                Read timer complete — tap OK to acknowledge
                {totalInQueue > 1 ? ` (${totalInQueue - 1} more waiting)` : ''}.
              </span>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
