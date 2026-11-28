import React, { useState, useEffect, useMemo } from 'react';
import {
  Megaphone,
  Send,
  Users,
  CheckCircle2,
  Clock,
  GraduationCap,
  ShieldCheck,
  AlertTriangle,
  Building2,
  Layers,
  Trash2,
  AlertCircle,
} from 'lucide-react';
import {
  AcademicClass,
  AcademicSection,
  AdminUser,
  AnnouncementGenderTarget,
  AnnouncementItem,
  AnnouncementRoleTarget,
  INITIAL_ANNOUNCEMENTS,
} from '../../data/adminData';
import {
  publishAdminAnnouncement,
  subscribeToAnnouncements,
  withdrawAnnouncement,
} from '../../lib/announcementService';
import {
  subscribeToAcademicClasses,
  subscribeToAcademicSections,
} from '../../lib/academicStructureService';
import {
  formatAnnouncementAttribution,
  getAudienceSummaryLabel,
  getAuthorRoleLabel,
  normalizeAnnouncementAuthorRole,
} from '../../lib/announcementPolicy';

interface AnnouncementsViewProps {
  currentUser?: AdminUser;
}

const ROLE_OPTIONS: Array<{
  id: AnnouncementRoleTarget;
  label: string;
  helper: string;
  icon: React.FC<{ className?: string }>;
}> = [
  {
    id: 'teacher',
    label: 'Teachers',
    helper: 'Active faculty assigned institution-wide or to filtered class/section',
    icon: ShieldCheck,
  },
  {
    id: 'cr',
    label: 'CRs',
    helper: 'Active Class Representatives',
    icon: Users,
  },
  {
    id: 'gr',
    label: 'GRs',
    helper: 'Active Girl Representatives',
    icon: Users,
  },
  {
    id: 'student',
    label: 'Students',
    helper: 'Regular enrolled students (excluding CR/GR)',
    icon: GraduationCap,
  },
];

export const AnnouncementsView: React.FC<AnnouncementsViewProps> = ({ currentUser }) => {
  const [announcements, setAnnouncements] = useState<AnnouncementItem[]>(INITIAL_ANNOUNCEMENTS);
  const [academicClasses, setAcademicClasses] = useState<AcademicClass[]>([]);
  const [academicSections, setAcademicSections] = useState<AcademicSection[]>([]);

  const [title, setTitle] = useState('');
  const [message, setMessage] = useState('');
  const [selectedRoles, setSelectedRoles] = useState<AnnouncementRoleTarget[]>([
    'student',
    'cr',
    'gr',
    'teacher',
  ]);
  const [selectedClassId, setSelectedClassId] = useState<string>('');
  const [selectedSectionId, setSelectedSectionId] = useState<string>('');
  const [targetGender, setTargetGender] = useState<AnnouncementGenderTarget>('all');
  const [isUrgent, setIsUrgent] = useState(false);

  const [isPublishing, setIsPublishing] = useState(false);
  const [withdrawingId, setWithdrawingId] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState('');
  const [showSuccess, setShowSuccess] = useState('');

  useEffect(() => {
    const unsubAnn = subscribeToAnnouncements((liveItems) => {
      setAnnouncements(liveItems);
    });
    const unsubClasses = subscribeToAcademicClasses((classes) => {
      setAcademicClasses(classes.filter((c) => c.status !== 'Archived'));
    });
    const unsubSections = subscribeToAcademicSections((sections) => {
      setAcademicSections(sections.filter((s) => s.status !== 'Archived'));
    });
    return () => {
      unsubAnn();
      unsubClasses();
      unsubSections();
    };
  }, []);

  const filteredSections = useMemo(() => {
    if (!selectedClassId) return [];
    return academicSections.filter((s) => s.classId === selectedClassId);
  }, [academicSections, selectedClassId]);

  const selectedClassObj = useMemo(
    () => academicClasses.find((c) => c.id === selectedClassId) || null,
    [academicClasses, selectedClassId]
  );

  const selectedSectionObj = useMemo(
    () => filteredSections.find((s) => s.id === selectedSectionId) || null,
    [filteredSections, selectedSectionId]
  );

  const toggleRole = (role: AnnouncementRoleTarget) => {
    setErrorMsg('');
    setSelectedRoles((prev) =>
      prev.includes(role) ? prev.filter((r) => r !== role) : [...prev, role]
    );
  };

  const handleClassChange = (classId: string) => {
    setSelectedClassId(classId);
    setSelectedSectionId('');
  };

  const handlePublish = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg('');
    setShowSuccess('');

    if (!title.trim() || !message.trim()) {
      setErrorMsg('Please enter both an announcement title and message.');
      return;
    }
    if (selectedRoles.length === 0) {
      setErrorMsg('Select at least one target audience role (Students, CRs, GRs, or Teachers).');
      return;
    }

    setIsPublishing(true);
    try {
      const targetClassLabel = selectedSectionObj
        ? selectedSectionObj.label ||
          `${selectedClassObj?.name || ''} ${selectedSectionObj.name}`.trim()
        : selectedClassObj?.name || null;

      const res = await publishAdminAnnouncement({
        title: title.trim(),
        message: message.trim(),
        audienceRoles: selectedRoles,
        targetGender,
        classId: selectedClassObj?.id || null,
        className: selectedClassObj?.name || null,
        sectionId: selectedSectionObj?.id || null,
        sectionName: selectedSectionObj?.name || null,
        targetClass: targetClassLabel,
        urgent: isUrgent,
        authorUid: currentUser?.uid || currentUser?.id,
        authorName: currentUser?.name || 'Master Admin',
        authorEmail: currentUser?.email,
      });

      if (!res.success) {
        setErrorMsg(res.error || 'Failed to publish announcement.');
        return;
      }

      setTitle('');
      setMessage('');
      setTargetGender('all');
      setIsUrgent(false);
      setShowSuccess(
        'Announcement published live. Targeted online recipients will receive the immediate 7-second read-gate popup, and offline users will see it upon opening their portal.'
      );
      window.setTimeout(() => setShowSuccess(''), 6000);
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

  return (
    <div className="space-y-6 animate-in fade-in duration-300">
      <div>
        <h1 className="font-serif text-xl sm:text-2xl font-bold text-[#38271C] tracking-tight">
          Live Campus Announcements
        </h1>
        <p className="text-xs sm:text-sm text-[#806A56] mt-0.5">
          Broadcast targeted live announcements to Teachers, Students, CRs, and GRs with optional class, section, or gender scoping.
        </p>
      </div>

      {showSuccess && (
        <div className="p-3.5 bg-[#EAF2E9] border border-[#C5DEC3] text-[#2F4F2E] rounded-2xl text-xs font-semibold flex items-center gap-2.5 shadow-2xs">
          <CheckCircle2 className="w-4 h-4 shrink-0" />
          <span>{showSuccess}</span>
        </div>
      )}

      {errorMsg && (
        <div className="p-3.5 bg-[#FDE8E4] border border-[#F5C2B8] text-[#C84B31] rounded-2xl text-xs font-semibold flex items-center gap-2.5 shadow-2xs">
          <AlertCircle className="w-4 h-4 shrink-0" />
          <span>{errorMsg}</span>
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* Left: Broadcast Composer */}
        <div className="lg:col-span-5 bg-[#FFFDF9] border border-[#E6D8C7] rounded-3xl p-5 sm:p-6 shadow-2xs space-y-5 h-fit">
          <div className="flex items-center gap-3 pb-3.5 border-b border-[#EFE3D3]">
            <div className="w-10 h-10 rounded-2xl bg-[#F8F0E5] border border-[#E6D8C7] flex items-center justify-center text-[#493222] shrink-0">
              <Megaphone className="w-5 h-5" />
            </div>
            <div>
              <h2 className="font-serif text-base font-bold text-[#38271C]">
                Compose Master Admin Broadcast
              </h2>
              <p className="text-[11px] text-[#806A56]">
                Delivered live with mandatory 7-second read confirmation
              </p>
            </div>
          </div>

          <form onSubmit={handlePublish} className="space-y-4">
            {/* Multi-select Target Roles + Explicit All Users toggle */}
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <label className="text-xs font-bold text-[#38271C]">
                  Target Audience *
                </label>
                <button
                  type="button"
                  onClick={() =>
                    setSelectedRoles(
                      selectedRoles.length === 4 ? [] : ['teacher', 'cr', 'gr', 'student']
                    )
                  }
                  aria-pressed={selectedRoles.length === 4}
                  className={`px-2.5 py-1 rounded-lg text-[11px] font-bold border transition-colors cursor-pointer ${
                    selectedRoles.length === 4
                      ? 'bg-[#493222] text-[#FFF9F1] border-[#493222]'
                      : 'bg-white text-[#493222] border-[#D8C7B4] hover:bg-[#F8F0E5]'
                  }`}
                >
                  {selectedRoles.length === 4 ? '✓ All Users Selected' : 'All Users'}
                </button>
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                {ROLE_OPTIONS.map((roleOpt) => {
                  const Icon = roleOpt.icon;
                  const active = selectedRoles.includes(roleOpt.id);
                  return (
                    <button
                      key={roleOpt.id}
                      type="button"
                      onClick={() => toggleRole(roleOpt.id)}
                      aria-pressed={active}
                      title={roleOpt.helper}
                      className={`min-h-[46px] px-2.5 py-2.5 rounded-2xl border text-left transition-all cursor-pointer flex flex-col gap-1 ${
                        active
                          ? 'bg-[#493222] border-[#493222] text-[#FFF9F1] shadow-xs'
                          : 'bg-white border-[#D8C7B4] text-[#38271C] hover:bg-[#F8F0E5]'
                      }`}
                    >
                      <div className="flex items-center justify-between">
                        <Icon className={`w-4 h-4 ${active ? 'text-[#F3D8A8]' : 'text-[#806A56]'}`} />
                        <span
                          className={`w-3.5 h-3.5 rounded-sm border flex items-center justify-center text-[9px] font-bold ${
                            active
                              ? 'bg-[#F3D8A8] border-[#F3D8A8] text-[#38271C]'
                              : 'border-[#C8B7A6]'
                          }`}
                        >
                          {active ? '✓' : ''}
                        </span>
                      </div>
                      <span className="text-xs font-bold leading-tight">{roleOpt.label}</span>
                    </button>
                  );
                })}
              </div>
              <p className="text-[11px] text-[#806A56]">
                {selectedClassId
                  ? selectedSectionId
                    ? 'Scoped strictly to active selected roles inside the chosen class and section (including assigned teachers).'
                    : 'Scoped strictly to active selected roles across all sections of the chosen class (including assigned teachers).'
                  : 'Institution-wide across all active accounts matching the selected roles. Students excludes active CRs/GRs unless also selected.'}
              </p>
            </div>

            {/* Optional Class & Section Filter */}
            <div className="p-3.5 bg-[#F8F0E5] border border-[#E6D8C7] rounded-2xl space-y-3">
              <div className="flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-[#5D4837]">
                <Building2 className="w-3.5 h-3.5 text-[#493222]" />
                <span>Optional Class / Section Filter</span>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <div>
                  <label className="block text-[11px] font-bold text-[#38271C] mb-1">
                    Class / Program
                  </label>
                  <select
                    value={selectedClassId}
                    onChange={(e) => handleClassChange(e.target.value)}
                    className="w-full min-h-[40px] px-3 py-2 bg-white border border-[#D8C7B4] rounded-xl text-xs font-semibold text-[#38271C] focus:outline-none focus:ring-2 focus:ring-[#493222]/30"
                  >
                    <option value="">All Classes (Institution-Wide)</option>
                    {academicClasses.map((cls) => (
                      <option key={cls.id} value={cls.id}>
                        {cls.name}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-[11px] font-bold text-[#38271C] mb-1">
                    Section (Optional)
                  </label>
                  <select
                    value={selectedSectionId}
                    disabled={!selectedClassId}
                    onChange={(e) => setSelectedSectionId(e.target.value)}
                    className="w-full min-h-[40px] px-3 py-2 bg-white border border-[#D8C7B4] rounded-xl text-xs font-semibold text-[#38271C] disabled:opacity-50 focus:outline-none focus:ring-2 focus:ring-[#493222]/30"
                  >
                    <option value="">
                      {selectedClassId ? 'All Sections in Class' : 'Choose Class First'}
                    </option>
                    {filteredSections.map((sec) => (
                      <option key={sec.id} value={sec.id}>
                        {sec.label || sec.name}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="pt-1 border-t border-[#E6D8C7]/70 space-y-1.5">
                <label className="block text-[11px] font-bold text-[#38271C]">
                  Student Gender Filter (Optional)
                </label>
                <div className="grid grid-cols-3 gap-1.5">
                  {(
                    [
                      { id: 'all', label: 'All Students' },
                      { id: 'male', label: 'Boys Only' },
                      { id: 'female', label: 'Girls Only' },
                    ] as const
                  ).map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => setTargetGender(opt.id)}
                      className={`py-2 px-2 rounded-xl text-[11px] font-bold border transition-colors cursor-pointer ${
                        targetGender === opt.id
                          ? 'bg-[#493222] text-[#FFF9F1] border-[#493222]'
                          : 'bg-white text-[#5D4837] border-[#D8C7B4] hover:bg-[#EFE3D3]'
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            <div>
              <label className="block text-xs font-bold text-[#38271C] mb-1.5">
                Announcement Title *
              </label>
              <input
                type="text"
                required
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="e.g. Semester Examination Schedule Update"
                className="w-full min-h-[42px] px-3.5 py-2.5 bg-white border border-[#D8C7B4] rounded-xl text-xs sm:text-sm text-[#38271C] focus:outline-none focus:ring-2 focus:ring-[#493222]/25"
              />
            </div>

            <div>
              <label className="block text-xs font-bold text-[#38271C] mb-1.5">
                Message Content *
              </label>
              <textarea
                rows={4}
                required
                value={message}
                onChange={(e) => setMessage(e.target.value)}
                placeholder="Write the official notice clearly for all targeted recipients..."
                className="w-full px-3.5 py-2.5 bg-white border border-[#D8C7B4] rounded-xl text-xs sm:text-sm text-[#38271C] focus:outline-none focus:ring-2 focus:ring-[#493222]/25 resize-none leading-relaxed"
              />
            </div>

            <label className="flex items-center gap-2.5 p-3 rounded-xl bg-[#FFF9F1] border border-[#E6D8C7] cursor-pointer">
              <input
                type="checkbox"
                checked={isUrgent}
                onChange={(e) => setIsUrgent(e.target.checked)}
                className="w-4 h-4 rounded accent-[#C84B31] cursor-pointer"
              />
              <AlertTriangle className="w-4 h-4 text-[#C84B31] shrink-0" />
              <span className="text-xs font-semibold text-[#38271C]">
                Mark as Urgent Priority Dispatch
              </span>
            </label>

            <button
              type="submit"
              disabled={isPublishing || selectedRoles.length === 0}
              className="w-full min-h-[46px] py-3 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] text-xs sm:text-sm font-bold rounded-2xl shadow-sm transition-colors flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50"
            >
              <Send className="w-4 h-4 text-[#F3D8A8]" />
              <span>{isPublishing ? 'Broadcasting Live...' : 'Publish Live Announcement'}</span>
            </button>
          </form>
        </div>

        {/* Right: Active Broadcast Feed */}
        <div className="lg:col-span-7 space-y-4">
          <div className="flex items-center justify-between">
            <h2 className="font-serif text-base font-bold text-[#38271C] flex items-center gap-2">
              <Clock className="w-4 h-4 text-[#806A56]" />
              <span>Published Announcements</span>
              <span className="text-xs font-sans font-bold text-[#806A56] tabular-nums">
                ({announcements.length})
              </span>
            </h2>
          </div>

          <div className="space-y-3">
            {announcements.map((item) => {
              const authorRole = normalizeAnnouncementAuthorRole(item.authorRole);
              return (
                <article
                  key={item.id}
                  className="bg-[#FFFDF9] border border-[#E6D8C7] rounded-3xl p-4 sm:p-5 shadow-2xs space-y-3"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="space-y-1 min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5 text-[10px] font-bold uppercase tracking-wider">
                        <span className="px-2 py-0.5 rounded-md bg-[#F8F0E5] border border-[#E6D8C7] text-[#493222]">
                          {getAuthorRoleLabel(authorRole)}
                        </span>
                        <span className="px-2 py-0.5 rounded-md bg-[#EAF2E9] border border-[#C5DEC3] text-[#2F4F2E]">
                          {getAudienceSummaryLabel(item)}
                        </span>
                        {item.urgent && (
                          <span className="px-2 py-0.5 rounded-md bg-[#FDE8E4] border border-[#F5C2B8] text-[#C84B31]">
                            Urgent
                          </span>
                        )}
                      </div>
                      <h3 className="font-serif font-bold text-sm sm:text-base text-[#38271C] leading-snug">
                        {item.title}
                      </h3>
                    </div>

                    <button
                      type="button"
                      disabled={withdrawingId === item.id}
                      onClick={() => handleWithdraw(item.id)}
                      aria-label={`Withdraw ${item.title}`}
                      className="p-2 rounded-xl text-[#806A56] hover:text-[#C84B31] hover:bg-[#FDE8E4] transition-colors cursor-pointer shrink-0 disabled:opacity-40"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>

                  <p className="text-xs sm:text-sm text-[#493222] leading-relaxed whitespace-pre-line">
                    {item.message}
                  </p>

                  <div className="pt-2.5 border-t border-[#EFE3D3] flex flex-wrap items-center justify-between gap-2 text-[11px] text-[#806A56]">
                    <span className="font-semibold text-[#5D4837]">
                      {formatAnnouncementAttribution(item)}
                    </span>
                    <span className="inline-flex items-center gap-1 tabular-nums">
                      <Layers className="w-3 h-3" />
                      {item.date}
                    </span>
                  </div>
                </article>
              );
            })}

            {announcements.length === 0 && (
              <div className="p-10 text-center bg-[#FFFDF9] border border-dashed border-[#D8C7B4] rounded-3xl text-xs text-[#806A56] space-y-2">
                <Megaphone className="w-8 h-8 mx-auto text-[#C8B7A6]" />
                <p className="font-semibold text-[#38271C]">No live announcements published yet</p>
                <p>Use the broadcast composer on the left to send an announcement to Teachers, Students, or CRs.</p>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
