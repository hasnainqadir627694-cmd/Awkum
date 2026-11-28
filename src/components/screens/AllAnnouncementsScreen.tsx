/**
 * Dedicated "All Announcements" Academic Broadsheet Screen for the Student Portal
 *
 * Design Architecture (`design.md` tokens):
 * - Warm parchment canvas (`#F8F0E5`) with crisp broadsheet cards (`#FFFDF9` / `#FFF9F1`)
 * - Editorial `Cinzel` serif masthead + `Plus Jakarta Sans` UI body, hairline rules (`#E6D8C7`)
 * - CR Pinned Top Spotlight anchored at the very top of the feed
 * - Recent (Last 7 Days) vs All toggle, source origin filter tabs (All, CR, Teachers, Admin, Unread), and search
 * - Unmistakable attribution on every announcement ("Announced by <Name> · <Role> · <Course/Section>")
 * - Strictly read-only for Students (zero authoring controls)
 */

import React, { useMemo, useState } from 'react';
import {
  ArrowLeft,
  Megaphone,
  Search,
  Pin,
  ShieldCheck,
  GraduationCap,
  Users,
  CheckCircle2,
  Clock,
  AlertTriangle,
  Sparkles,
  Check,
} from 'lucide-react';
import type { AnnouncementItem } from '../../data/adminData';
import {
  compareAnnouncementsForDisplay,
  formatAnnouncementAttribution,
  getAudienceSummaryLabel,
  getAuthorRoleLabel,
  isAnnouncementRecent,
  isCRAnnouncement,
  normalizeAnnouncementAuthorRole,
} from '../../lib/announcementPolicy';

interface AllAnnouncementsScreenProps {
  announcements: AnnouncementItem[];
  acknowledgedIds: ReadonlySet<string>;
  onAcknowledge: (announcementId: string) => void | Promise<void>;
  onBack: () => void;
  studentSectionLabel?: string;
}

type TimeRangeFilter = 'recent' | 'all';
type OriginFilter = 'all' | 'cr' | 'teacher' | 'admin' | 'unread';

export const AllAnnouncementsScreen: React.FC<AllAnnouncementsScreenProps> = ({
  announcements,
  acknowledgedIds,
  onAcknowledge,
  onBack,
  studentSectionLabel,
}) => {
  const [timeRange, setTimeRange] = useState<TimeRangeFilter>('all');
  const [originFilter, setOriginFilter] = useState<OriginFilter>('all');
  const [searchQuery, setSearchQuery] = useState('');

  const sortedAll = useMemo(
    () => [...announcements].sort(compareAnnouncementsForDisplay),
    [announcements]
  );

  const crPinnedTop = useMemo(
    () => sortedAll.filter((a) => isCRAnnouncement(a)),
    [sortedAll]
  );

  const unreadCount = useMemo(
    () => sortedAll.filter((a) => !acknowledgedIds.has(a.id)).length,
    [sortedAll, acknowledgedIds]
  );

  const recentCount = useMemo(
    () => sortedAll.filter((a) => isAnnouncementRecent(a)).length,
    [sortedAll]
  );

  const filteredFeed = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return sortedAll.filter((item) => {
      if (timeRange === 'recent' && !isAnnouncementRecent(item)) return false;

      const role = normalizeAnnouncementAuthorRole(item.authorRole);
      if (originFilter === 'cr' && role !== 'cr' && role !== 'gr') return false;
      if (originFilter === 'teacher' && role !== 'teacher') return false;
      if (originFilter === 'admin' && role !== 'admin') return false;
      if (originFilter === 'unread' && acknowledgedIds.has(item.id)) return false;

      if (q) {
        const haystack = [
          item.title,
          item.message,
          item.authorName,
          item.postedBy,
          item.subjectName,
          item.subjectCode,
          item.targetClass,
          getAuthorRoleLabel(role),
        ]
          .filter(Boolean)
          .join(' ')
          .toLowerCase();
        return haystack.includes(q);
      }
      return true;
    });
  }, [sortedAll, timeRange, originFilter, searchQuery, acknowledgedIds]);

  const roleCounts = useMemo(() => {
    let cr = 0;
    let teacher = 0;
    let admin = 0;
    sortedAll.forEach((a) => {
      const r = normalizeAnnouncementAuthorRole(a.authorRole);
      if (r === 'cr' || r === 'gr') cr += 1;
      else if (r === 'teacher') teacher += 1;
      else admin += 1;
    });
    return { cr, teacher, admin };
  }, [sortedAll]);

  const renderOriginBadge = (item: AnnouncementItem) => {
    const role = normalizeAnnouncementAuthorRole(item.authorRole);
    if (role === 'gr') {
      return (
        <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-md bg-[#493222] text-[#FFF9F1] text-[10px] font-bold uppercase tracking-wider">
          <Users className="w-3 h-3 text-[#F3D8A8]" />
          <span>From Girl Representative</span>
        </span>
      );
    }
    if (role === 'cr') {
      return (
        <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-md bg-[#493222] text-[#FFF9F1] text-[10px] font-bold uppercase tracking-wider">
          <Users className="w-3 h-3 text-[#F3D8A8]" />
          <span>From Class Representative</span>
        </span>
      );
    }
    if (role === 'teacher') {
      return (
        <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-md bg-[#EAF2E9] text-[#2F4F2E] border border-[#C5DEC3] text-[10px] font-bold uppercase tracking-wider">
          <GraduationCap className="w-3 h-3" />
          <span>From Subject Teacher</span>
        </span>
      );
    }
    return (
      <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-md bg-[#EFE3D3] text-[#493222] border border-[#D8C7B4] text-[10px] font-bold uppercase tracking-wider">
        <ShieldCheck className="w-3 h-3" />
        <span>From Master Admin</span>
      </span>
    );
  };

  return (
    <div className="space-y-5 pb-20 animate-in fade-in duration-300">
      {/* 1. Editorial Campus Broadsheet Masthead */}
      <header className="bg-[#38271C] text-[#FFF9F1] rounded-[28px] p-5 sm:p-6 shadow-md border border-[#493222] relative overflow-hidden">
        <div className="flex items-center justify-between gap-3 mb-4">
          <button
            type="button"
            onClick={onBack}
            className="min-h-[40px] px-3 py-1.5 rounded-xl bg-white/10 hover:bg-white/18 text-[#FFF9F1] text-xs font-bold inline-flex items-center gap-1.5 transition-colors cursor-pointer"
          >
            <ArrowLeft className="w-4 h-4" />
            <span>Back</span>
          </button>

          {studentSectionLabel && (
            <span className="px-2.5 py-1 rounded-lg bg-white/10 border border-white/15 text-[11px] font-bold text-[#F3D8A8]">
              {studentSectionLabel}
            </span>
          )}
        </div>

        <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
          <div>
            <div className="inline-flex items-center gap-1.5 text-[10px] font-extrabold uppercase tracking-[0.16em] text-[#F3D8A8]">
              <Sparkles className="w-3.5 h-3.5" />
              <span>AWKUM Official Dispatch Board</span>
            </div>
            <h1 className="font-serif text-2xl sm:text-3xl font-bold tracking-tight text-[#FFF9F1] mt-1">
              All Announcements
            </h1>
            <p className="text-xs sm:text-sm text-[#DFCEBD] mt-1 max-w-xl leading-relaxed">
              Every live notice from your Class Representative, Girl Representative, Course Teachers, and Master Admin — organized clearly with verified sender attribution.
            </p>
          </div>

          {/* Crisp Tabular Counters */}
          <div className="flex items-center gap-2.5 shrink-0">
            <div className="px-3.5 py-2 rounded-2xl bg-white/10 border border-white/12 text-center min-w-[74px]">
              <span className="block font-serif text-lg font-bold text-[#FFF9F1] tabular-nums leading-none">
                {sortedAll.length}
              </span>
              <span className="block text-[10px] text-[#DFCEBD] uppercase tracking-wider mt-1">
                Total
              </span>
            </div>
            <div className="px-3.5 py-2 rounded-2xl bg-[#C84B31]/25 border border-[#E68A76]/40 text-center min-w-[74px]">
              <span className="block font-serif text-lg font-bold text-[#FFF9F1] tabular-nums leading-none">
                {unreadCount}
              </span>
              <span className="block text-[10px] text-[#F8D0C8] uppercase tracking-wider mt-1">
                Unread
              </span>
            </div>
          </div>
        </div>
      </header>

      {/* 2. CR Pinned Top Spotlight (Always Anchored at the TOP) */}
      {crPinnedTop.length > 0 && originFilter === 'all' && !searchQuery.trim() && (
        <section
          aria-label="Pinned Class Representative Announcements"
          className="bg-[#FFF9F1] border-2 border-[#493222] rounded-[26px] p-4 sm:p-5 shadow-sm space-y-3"
        >
          <div className="flex items-center justify-between gap-2 pb-2.5 border-b border-[#E6D8C7]">
            <div className="flex items-center gap-2">
              <div className="w-8 h-8 rounded-xl bg-[#493222] text-[#F3D8A8] flex items-center justify-center shrink-0">
                <Pin className="w-4 h-4" />
              </div>
              <div>
                <h2 className="font-serif text-sm sm:text-base font-bold text-[#38271C]">
                  Pinned from Your Section Representatives
                </h2>
                <p className="text-[11px] text-[#7A6452]">
                  CR &amp; GR class-level dispatches shown first for immediate attention
                </p>
              </div>
            </div>
            <span className="px-2.5 py-1 rounded-lg bg-[#493222] text-[#FFF9F1] text-[10px] font-bold uppercase tracking-wider shrink-0 tabular-nums">
              {crPinnedTop.length} Pinned
            </span>
          </div>

          <div className="space-y-3">
            {crPinnedTop.slice(0, 2).map((crItem) => {
              const isRead = acknowledgedIds.has(crItem.id);
              return (
                <article
                  key={`spot_${crItem.id}`}
                  className="p-4 bg-[#FFFDF9] border border-[#DFCEBD] rounded-2xl space-y-2.5"
                >
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <div className="flex items-center gap-2 flex-wrap">
                      {renderOriginBadge(crItem)}
                      {crItem.targetGender === 'male' && (
                        <span className="px-2 py-0.5 rounded-md bg-[#EFE3D3] text-[#493222] text-[10px] font-bold uppercase">
                          Boys Only
                        </span>
                      )}
                      {crItem.targetGender === 'female' && (
                        <span className="px-2 py-0.5 rounded-md bg-[#F5E7D3] text-[#493222] text-[10px] font-bold uppercase">
                          Girls Only
                        </span>
                      )}
                      {crItem.urgent && (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-[#FDE8E4] text-[#C84B31] border border-[#F5C2B8] text-[10px] font-bold uppercase">
                          <AlertTriangle className="w-3 h-3" />
                          Urgent
                        </span>
                      )}
                    </div>
                    <span className="text-[11px] text-[#806A56] font-semibold tabular-nums">
                      {crItem.date}
                    </span>
                  </div>

                  <h3 className="font-serif text-base font-bold text-[#38271C] leading-snug">
                    {crItem.title}
                  </h3>

                  <p className="text-xs sm:text-sm text-[#493222] leading-relaxed whitespace-pre-line">
                    {crItem.message}
                  </p>

                  <div className="pt-2.5 border-t border-[#EFE3D3] flex flex-wrap items-center justify-between gap-2 text-[11px]">
                    <span className="font-semibold text-[#5D4837]">
                      {formatAnnouncementAttribution(crItem)}
                    </span>
                    {isRead ? (
                      <span className="inline-flex items-center gap-1 text-[#668064] font-bold">
                        <CheckCircle2 className="w-3.5 h-3.5" />
                        Read
                      </span>
                    ) : (
                      <button
                        type="button"
                        onClick={() => onAcknowledge(crItem.id)}
                        className="px-3 py-1 rounded-lg bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] text-[11px] font-bold inline-flex items-center gap-1 cursor-pointer"
                      >
                        <Check className="w-3 h-3" />
                        Mark Read
                      </button>
                    )}
                  </div>
                </article>
              );
            })}
          </div>
        </section>
      )}

      {/* 3. Filter Ledger Bar (Recent vs All + Origin Tabs + Search) */}
      <section className="bg-[#FFFDF9] border border-[#E6D8C7] rounded-3xl p-4 sm:p-5 space-y-3.5 shadow-2xs">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          {/* Recent vs All Segmented Control */}
          <div className="inline-flex p-1 bg-[#F8F0E5] border border-[#E6D8C7] rounded-xl w-fit">
            <button
              type="button"
              onClick={() => setTimeRange('recent')}
              className={`min-h-[38px] px-3.5 py-1.5 rounded-lg text-xs font-bold transition-colors cursor-pointer tabular-nums ${
                timeRange === 'recent'
                  ? 'bg-[#493222] text-[#FFF9F1] shadow-2xs'
                  : 'text-[#6A5645] hover:text-[#38271C]'
              }`}
            >
              Recent (7 Days · {recentCount})
            </button>
            <button
              type="button"
              onClick={() => setTimeRange('all')}
              className={`min-h-[38px] px-3.5 py-1.5 rounded-lg text-xs font-bold transition-colors cursor-pointer tabular-nums ${
                timeRange === 'all'
                  ? 'bg-[#493222] text-[#FFF9F1] shadow-2xs'
                  : 'text-[#6A5645] hover:text-[#38271C]'
              }`}
            >
              All Dispatches ({sortedAll.length})
            </button>
          </div>

          {/* Search Box */}
          <div className="relative flex-1 sm:max-w-xs">
            <Search className="w-4 h-4 text-[#806A56] absolute left-3.5 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search sender, course, or keyword..."
              className="w-full min-h-[40px] pl-10 pr-3.5 py-2 bg-white border border-[#D8C7B4] rounded-xl text-xs text-[#38271C] placeholder-[#806A56]/70 focus:outline-none focus:ring-2 focus:ring-[#493222]/25"
            />
          </div>
        </div>

        {/* Sender Origin Filter Row */}
        <div className="flex items-center gap-2 overflow-x-auto pb-1">
          {[
            { id: 'all' as const, label: `All (${sortedAll.length})` },
            { id: 'cr' as const, label: `From CR / GR (${roleCounts.cr})` },
            { id: 'teacher' as const, label: `From Teachers (${roleCounts.teacher})` },
            { id: 'admin' as const, label: `From Admin (${roleCounts.admin})` },
            { id: 'unread' as const, label: `Unread (${unreadCount})` },
          ].map((tab) => {
            const active = originFilter === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setOriginFilter(tab.id)}
                className={`min-h-[36px] px-3.5 py-1.5 rounded-xl text-xs font-bold whitespace-nowrap transition-colors cursor-pointer tabular-nums ${
                  active
                    ? 'bg-[#38271C] text-[#FFF9F1]'
                    : 'bg-[#FFF9F1] border border-[#E6D8C7] text-[#5D4837] hover:bg-[#F3E9DD]'
                }`}
              >
                {tab.label}
              </button>
            );
          })}
        </div>
      </section>

      {/* 4. Full Announcement Dispatch Ledger */}
      <section aria-label="Announcement Feed" className="space-y-3">
        {filteredFeed.length === 0 ? (
          <div className="p-10 bg-[#FFFDF9] border border-dashed border-[#D8C7B4] rounded-3xl text-center space-y-2">
            <Megaphone className="w-9 h-9 text-[#C8B7A6] mx-auto" />
            <h3 className="font-serif text-base font-bold text-[#38271C]">
              No Announcements Match This View
            </h3>
            <p className="text-xs text-[#7A6452] max-w-sm mx-auto leading-relaxed">
              {searchQuery.trim()
                ? `No announcements found for "${searchQuery}". Try clearing your search or switching to All Dispatches.`
                : 'When your CR, Teachers, or Master Admin broadcast live announcements, they will appear here with full sender details.'}
            </p>
          </div>
        ) : (
          filteredFeed.map((item) => {
            const isRead = acknowledgedIds.has(item.id);
            const isCR = isCRAnnouncement(item);
            return (
              <article
                key={item.id}
                className={`rounded-3xl p-4 sm:p-5 border transition-colors space-y-3 shadow-2xs ${
                  isCR
                    ? 'bg-[#FFF9F1] border-[#D6BFA6]'
                    : !isRead
                      ? 'bg-[#FFFDF9] border-[#493222]/40'
                      : 'bg-[#FFFDF9] border-[#E6D8C7]'
                }`}
              >
                <div className="flex items-start justify-between gap-2 flex-wrap">
                  <div className="flex items-center gap-1.5 flex-wrap">
                    {renderOriginBadge(item)}
                    {item.targetGender === 'male' && (
                      <span className="px-2 py-0.5 rounded-md bg-[#EFE3D3] text-[#493222] text-[10px] font-bold uppercase tracking-wider">
                        Boys Only
                      </span>
                    )}
                    {item.targetGender === 'female' && (
                      <span className="px-2 py-0.5 rounded-md bg-[#F5E7D3] text-[#493222] text-[10px] font-bold uppercase tracking-wider">
                        Girls Only
                      </span>
                    )}
                    {isCR && (
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-[#F5E7D3] text-[#493222] text-[10px] font-bold uppercase tracking-wider">
                        <Pin className="w-3 h-3" />
                        Pinned Top
                      </span>
                    )}
                    {item.urgent && (
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-[#FDE8E4] text-[#C84B31] border border-[#F5C2B8] text-[10px] font-bold uppercase tracking-wider">
                        <AlertTriangle className="w-3 h-3" />
                        Urgent
                      </span>
                    )}
                    {!isRead && (
                      <span className="px-2 py-0.5 rounded-md bg-[#C84B31] text-white text-[10px] font-bold uppercase tracking-wider">
                        New
                      </span>
                    )}
                  </div>

                  <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-[#806A56] tabular-nums">
                    <Clock className="w-3.5 h-3.5" />
                    {item.date}
                  </span>
                </div>

                <div className="space-y-1.5">
                  <h3 className="font-serif text-base sm:text-lg font-bold text-[#38271C] leading-snug">
                    {item.title}
                  </h3>
                  <p className="text-xs sm:text-sm text-[#493222] leading-relaxed whitespace-pre-line">
                    {item.message}
                  </p>
                </div>

                {/* Clear Sender & Audience Attribution Footer */}
                <div className="pt-3 border-t border-[#EFE3D3] flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-[11px]">
                  <div className="space-y-0.5">
                    <p className="font-bold text-[#38271C]">
                      {formatAnnouncementAttribution(item)}
                    </p>
                    <p className="text-[#806A56]">
                      Audience: {getAudienceSummaryLabel(item)}
                    </p>
                  </div>

                  <div className="shrink-0">
                    {isRead ? (
                      <span className="inline-flex items-center gap-1 text-[#668064] font-bold">
                        <CheckCircle2 className="w-4 h-4" />
                        Acknowledged
                      </span>
                    ) : (
                      <button
                        type="button"
                        onClick={() => onAcknowledge(item.id)}
                        className="min-h-[36px] px-3.5 py-1.5 rounded-xl bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] text-xs font-bold inline-flex items-center gap-1.5 transition-colors cursor-pointer"
                      >
                        <Check className="w-3.5 h-3.5" />
                        <span>Mark as Read</span>
                      </button>
                    )}
                  </div>
                </div>
              </article>
            );
          })
        )}
      </section>
    </div>
  );
};
