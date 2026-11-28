/**
 * Dedicated Class Representative (CR) Pinned-Top Announcement Composer & Feed
 *
 * Allows an authorized CR to publish immediate live announcements strictly scoped
 * to their assigned class/section. Every CR announcement is automatically marked
 * `pinPriority: 'cr_top'` so it appears at the TOP of the Student Portal and triggers
 * the mandatory 7-second read-gate popup for online and returning offline students.
 */

import React, { useEffect, useState } from 'react';
import {
  Megaphone,
  Send,
  AlertTriangle,
  CheckCircle2,
  AlertCircle,
  Pin,
  Clock,
  Trash2,
  Users,
} from 'lucide-react';
import {
  isUserCR,
  isUserGR,
  normalizeStudentGender,
  type AdminUser,
  type AnnouncementGenderTarget,
  type AnnouncementItem,
  type RepresentativeRoleType,
} from '../../data/adminData';
import {
  publishCoordinationAnnouncement,
  AnnouncementCategory,
} from '../../lib/coordinationService';
import {
  subscribeScopedAnnouncements,
  withdrawAnnouncement,
} from '../../lib/announcementService';
import {
  formatAnnouncementAttribution,
  getAudienceSummaryLabel,
  isCRAnnouncement,
} from '../../lib/announcementPolicy';

interface CRAnnouncementsViewProps {
  currentUser: AdminUser;
  assignedClass: string;
  representativeMode?: RepresentativeRoleType;
}

export const CRAnnouncementsView: React.FC<CRAnnouncementsViewProps> = ({
  currentUser,
  assignedClass,
  representativeMode,
}) => {
  const repMode: RepresentativeRoleType =
    representativeMode || (isUserGR(currentUser) && !isUserCR(currentUser) ? 'gr' : 'cr');
  const isGR = repMode === 'gr';
  const repShort = isGR ? 'GR' : 'CR';
  const genderScope = isGR ? 'female' : 'male';

  const [title, setTitle] = useState('');
  const [content, setContent] = useState('');
  const [category, setCategory] = useState<AnnouncementCategory>('General');
  const [targetGender, setTargetGender] = useState<AnnouncementGenderTarget>('all');
  const [isUrgent, setIsUrgent] = useState(false);

  const [isPublishing, setIsPublishing] = useState(false);
  const [withdrawingId, setWithdrawingId] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState('');
  const [successMsg, setSuccessMsg] = useState('');
  const [announcements, setAnnouncements] = useState<AnnouncementItem[]>([]);

  useEffect(() => {
    const unsub = subscribeScopedAnnouncements(
      {
        uid: currentUser.uid || currentUser.id,
        email: currentUser.email,
        role: repMode,
        roles: currentUser.roles,
        isCR: isUserCR(currentUser),
        isGR: isUserGR(currentUser),
        crStatus: currentUser.crStatus,
        grStatus: currentUser.grStatus,
        gender: normalizeStudentGender(currentUser.gender, genderScope),
        portalContext: repMode,
        classId: currentUser.classId,
        className: currentUser.className,
        sectionId: currentUser.sectionId,
        sectionName: currentUser.sectionName,
        assignedClass,
      },
      [],
      (items) => setAnnouncements(items)
    );
    return () => unsub();
  }, [
    currentUser.uid,
    currentUser.id,
    currentUser.email,
    currentUser.role,
    currentUser.crStatus,
    currentUser.grStatus,
    currentUser.gender,
    currentUser.classId,
    currentUser.className,
    currentUser.sectionId,
    currentUser.sectionName,
    assignedClass,
    repMode,
    genderScope,
  ]);

  const handlePublish = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg('');
    setSuccessMsg('');

    if (!title.trim() || !content.trim()) {
      setErrorMsg('Please enter both a title and announcement message.');
      return;
    }

    setIsPublishing(true);
    try {
      const res = await publishCoordinationAnnouncement({
        title: title.trim(),
        content: content.trim(),
        category,
        priority: isUrgent ? 'urgent' : 'important',
        scope: 'class',
        targetClass: assignedClass,
        classId: currentUser.classId,
        className: currentUser.className,
        sectionId: currentUser.sectionId,
        sectionName: currentUser.sectionName,
        authorUid: currentUser.uid || currentUser.id,
        authorName: currentUser.name,
        authorRole: repMode,
        authorEmail: currentUser.email,
        audienceRoles: ['student'],
        targetGender,
      });

      if (!res.success) {
        setErrorMsg(res.error || `Failed to publish ${repShort} announcement.`);
        return;
      }

      const targetLabel =
        targetGender === 'male'
          ? `${assignedClass} Boys`
          : targetGender === 'female'
            ? `${assignedClass} Girls`
            : `${assignedClass} Whole Section`;

      setTitle('');
      setContent('');
      setTargetGender('all');
      setIsUrgent(false);
      setSuccessMsg(
        `Pinned live to ${targetLabel} Student Portals. Online recipients receive the 7-second read popup immediately, and offline students will see it when they open their portal.`
      );
      window.setTimeout(() => setSuccessMsg(''), 6000);
    } finally {
      setIsPublishing(false);
    }
  };

  const handleWithdraw = async (id: string) => {
    setWithdrawingId(id);
    try {
      await withdrawAnnouncement(id);
    } finally {
      setWithdrawingId(null);
    }
  };

  const crOwnAnnouncements = announcements.filter((a) => isCRAnnouncement(a));
  const incomingForCR = announcements.filter((a) => !isCRAnnouncement(a));

  return (
    <div className="space-y-4">
      {/* Broadsheet Composer Card */}
      <div className="bg-[#FFFDF9] border border-[#E6D8C7] rounded-3xl p-5 shadow-2xs space-y-4">
        <div className="flex items-start justify-between gap-3 pb-3.5 border-b border-[#EFE3D3]">
          <div className="flex items-start gap-3">
            <div className="w-10 h-10 rounded-2xl bg-[#493222] text-[#F3D8A8] flex items-center justify-center shrink-0">
              <Megaphone className="w-5 h-5" />
            </div>
            <div>
              <h2 className="font-serif text-base font-bold text-[#38271C]">
                Broadcast Pinned {repShort} Announcement
              </h2>
              <p className="text-xs text-[#7A6452] mt-0.5">
                Shown at the <strong>TOP</strong> of {assignedClass} student portals (Whole Section by default, or Boys/Girls only) with a mandatory 7-second read timer.
              </p>
            </div>
          </div>
          <span className="px-2.5 py-1 rounded-lg bg-[#F8F0E5] border border-[#D8C7B4] text-[11px] font-bold text-[#493222] shrink-0 flex items-center gap-1">
            <Pin className="w-3 h-3" />
            {assignedClass}
          </span>
        </div>

        {errorMsg && (
          <div className="p-3 bg-[#FDE8E4] border border-[#F5C2B8] text-[#C84B31] rounded-xl text-xs font-semibold flex items-center gap-2">
            <AlertCircle className="w-4 h-4 shrink-0" />
            <span>{errorMsg}</span>
          </div>
        )}

        {successMsg && (
          <div className="p-3 bg-[#EAF2E9] border border-[#C5DEC3] text-[#2F4F2E] rounded-xl text-xs font-semibold flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 shrink-0" />
            <span>{successMsg}</span>
          </div>
        )}

        <form onSubmit={handlePublish} className="space-y-3.5">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div className="sm:col-span-2">
              <label className="block text-xs font-bold text-[#38271C] mb-1">
                Announcement Title *
              </label>
              <input
                type="text"
                required
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="e.g. Room Changed to Lab 04 for Tomorrow"
                className="w-full min-h-[42px] px-3.5 py-2 bg-white border border-[#D8C7B4] rounded-xl text-xs sm:text-sm text-[#38271C] focus:outline-none focus:ring-2 focus:ring-[#493222]/25"
              />
            </div>

            <div>
              <label className="block text-xs font-bold text-[#38271C] mb-1">Category</label>
              <select
                value={category}
                onChange={(e) => setCategory(e.target.value as AnnouncementCategory)}
                className="w-full min-h-[42px] px-3 py-2 bg-white border border-[#D8C7B4] rounded-xl text-xs font-semibold text-[#38271C]"
              >
                <option value="General">General Class Notice</option>
                <option value="Schedule">Schedule / Room Update</option>
                <option value="Attendance">Attendance Notice</option>
                <option value="Academic">Academic Reminder</option>
                <option value="Urgent">Urgent Alert</option>
              </select>
            </div>
          </div>

          {/* Audience Gender Scope Selector (Whole Section default, Boys Only / Girls Only optional) */}
          <div>
            <label className="block text-xs font-bold text-[#38271C] mb-1.5">
              Target Students in {assignedClass}
            </label>
            <div
              role="radiogroup"
              aria-label="Target student group"
              className="grid grid-cols-3 gap-2"
            >
              {(
                [
                  { value: 'all', label: 'Whole Section', sub: 'Boys & Girls' },
                  { value: 'male', label: 'Boys Only', sub: 'Male students' },
                  { value: 'female', label: 'Girls Only', sub: 'Female students' },
                ] as const
              ).map((option) => {
                const selected = targetGender === option.value;
                return (
                  <button
                    key={option.value}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    onClick={() => setTargetGender(option.value)}
                    className={`min-h-[44px] px-3 py-2 rounded-xl border text-left transition-all cursor-pointer ${
                      selected
                        ? 'bg-[#493222] text-[#FFF9F1] border-[#38271C] shadow-xs'
                        : 'bg-white text-[#38271C] border-[#D8C7B4] hover:bg-[#F8F0E5]'
                    }`}
                  >
                    <span className="text-xs font-bold block leading-tight">{option.label}</span>
                    <span
                      className={`text-[10px] block mt-0.5 ${
                        selected ? 'text-[#E6D8C7]' : 'text-[#806A56]'
                      }`}
                    >
                      {option.sub}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          <div>
            <label className="block text-xs font-bold text-[#38271C] mb-1">
              Message for {assignedClass} Students *
            </label>
            <textarea
              rows={3}
              required
              value={content}
              onChange={(e) => setContent(e.target.value)}
              placeholder="Write clear instructions for your classmates..."
              className="w-full px-3.5 py-2.5 bg-white border border-[#D8C7B4] rounded-xl text-xs sm:text-sm text-[#38271C] leading-relaxed focus:outline-none focus:ring-2 focus:ring-[#493222]/25 resize-none"
            />
          </div>

          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-1">
            <label className="inline-flex items-center gap-2 text-xs font-semibold text-[#38271C] cursor-pointer">
              <input
                type="checkbox"
                checked={isUrgent}
                onChange={(e) => setIsUrgent(e.target.checked)}
                className="w-4 h-4 accent-[#C84B31] rounded cursor-pointer"
              />
              <AlertTriangle className="w-3.5 h-3.5 text-[#C84B31]" />
              <span>Mark as Urgent Class Alert</span>
            </label>

            <button
              type="submit"
              disabled={isPublishing}
              className="min-h-[44px] px-5 py-2.5 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] rounded-xl text-xs font-bold shadow-xs transition-colors flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50"
            >
              <Send className="w-4 h-4 text-[#F3D8A8]" />
              <span>{isPublishing ? 'Publishing Live...' : 'Publish Live to Class'}</span>
            </button>
          </div>
        </form>
      </div>

      {/* Incoming Teacher / Admin Directives for CR */}
      {incomingForCR.length > 0 && (
        <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl p-4 sm:p-5 space-y-3">
          <h3 className="font-serif text-sm font-bold text-[#38271C] flex items-center gap-2">
            <Users className="w-4 h-4 text-[#493222]" />
            <span>Directives Received from Teachers &amp; Admin ({incomingForCR.length})</span>
          </h3>
          <div className="space-y-2.5">
            {incomingForCR.map((ann) => (
              <article
                key={ann.id}
                className="p-3.5 bg-white border border-[#E6D8C7] rounded-2xl space-y-1.5"
              >
                <div className="flex items-center justify-between gap-2 flex-wrap text-[10px] font-bold uppercase tracking-wider">
                  <span className="px-2 py-0.5 rounded-md bg-[#EFE3D3] text-[#493222]">
                    {getAudienceSummaryLabel(ann)}
                  </span>
                  <span className="text-[#806A56] tabular-nums">{ann.date}</span>
                </div>
                <h4 className="font-bold text-xs sm:text-sm text-[#38271C]">{ann.title}</h4>
                <p className="text-xs text-[#5D4837] leading-relaxed whitespace-pre-line">
                  {ann.message}
                </p>
                <p className="text-[11px] font-semibold text-[#806A56] pt-1">
                  {formatAnnouncementAttribution(ann)}
                </p>
              </article>
            ))}
          </div>
        </div>
      )}

      {/* CR Published History */}
      <div className="bg-[#FFFDF9] border border-[#E6D8C7] rounded-3xl p-4 sm:p-5 space-y-3">
        <h3 className="font-serif text-sm font-bold text-[#38271C] flex items-center gap-2">
          <Clock className="w-4 h-4 text-[#806A56]" />
          <span>Section {repShort} / Representative Dispatches ({crOwnAnnouncements.length})</span>
        </h3>

        {crOwnAnnouncements.length === 0 ? (
          <p className="text-xs text-[#806A56] py-4 text-center">
            No class announcements published yet. Broadcast one above to pin it at the top for {assignedClass}.
          </p>
        ) : (
          <div className="space-y-2.5">
            {crOwnAnnouncements.map((ann) => (
              <article
                key={ann.id}
                className="p-3.5 bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl space-y-1.5"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="space-y-1">
                    <div className="flex items-center gap-1.5 flex-wrap text-[10px] font-bold uppercase tracking-wider">
                      <span className="px-2 py-0.5 rounded-md bg-[#493222] text-[#FFF9F1]">
                        {ann.authorRole === 'gr' ? 'From GR · Pinned' : 'From CR · Pinned'}
                      </span>
                      <span className="px-2 py-0.5 rounded-md bg-[#EFE3D3] text-[#493222]">
                        {ann.targetGender === 'male'
                          ? 'Boys Only'
                          : ann.targetGender === 'female'
                            ? 'Girls Only'
                            : 'Whole Section'}
                      </span>
                      {ann.urgent && (
                        <span className="px-2 py-0.5 rounded-md bg-[#FDE8E4] text-[#C84B31] border border-[#F5C2B8]">
                          Urgent
                        </span>
                      )}
                      <span className="text-[#806A56] tabular-nums">{ann.date}</span>
                    </div>
                    <h4 className="font-bold text-xs sm:text-sm text-[#38271C]">{ann.title}</h4>
                  </div>

                  {(!ann.authorUid || ann.authorUid === (currentUser.uid || currentUser.id)) && (
                    <button
                      type="button"
                      disabled={withdrawingId === ann.id}
                      onClick={() => handleWithdraw(ann.id)}
                      aria-label={`Withdraw ${ann.title}`}
                      className="p-1.5 rounded-lg text-[#806A56] hover:text-[#C84B31] hover:bg-[#FDE8E4] transition-colors cursor-pointer disabled:opacity-40"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  )}
                </div>
                <p className="text-xs text-[#493222] leading-relaxed whitespace-pre-line">
                  {ann.message}
                </p>
              </article>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};
