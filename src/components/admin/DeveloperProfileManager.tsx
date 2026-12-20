import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  Archive,
  ArrowDown,
  ArrowUp,
  Camera,
  Check,
  CheckCircle2,
  Code2,
  Copy,
  ExternalLink,
  Eye,
  EyeOff,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  ShieldAlert,
  Trash2,
  Users,
  X,
} from 'lucide-react';
import { AdminUser } from '../../data/adminData';
import {
  DeveloperCustomLink,
  DeveloperProfileData,
  DeveloperTeamMemberSource,
  INITIAL_DEVELOPER_PROFILE,
  MAX_TEAM_MEMBERS,
  STATIC_DEVELOPER_PORTRAIT_PATH,
  TeamMemberStatus,
  buildSortedPublicTeamProjection,
  cloneDeveloperProfile,
  hasDeveloperProfileChanges,
  isApprovedPublicSocialUrl,
  isSafeTeamImageUrl,
  validateAndSanitizeDeveloperProfile,
  validateAndSanitizeTeamMemberInput,
} from '../../lib/developerProfilePolicy';
import {
  DeveloperProfileSaveStatus,
  archiveAdminTeamMember,
  createAdminTeamMember,
  fetchAdminTeamMembers,
  fetchDeveloperProfile,
  fetchDeveloperProfileSaveStatus,
  reorderAdminTeamMembers,
  saveDeveloperProfile,
  updateAdminTeamMember,
} from '../../lib/developerProfileService';
import { AwkumEmblem } from '../common/AwkumLogo';
import { DeveloperProfileView } from '../common/DeveloperProfileView';
import { TeamMemberImageModal } from './TeamMemberImageModal';

interface DeveloperProfileManagerProps {
  currentUser?: AdminUser;
  initialTab?: 'lead_developer' | 'my_team';
}

interface EditableListSectionProps {
  title: string;
  description: string;
  items: string[];
  placeholder: string;
  maxItems?: number;
  onChange: (next: string[]) => void;
}

const EditableListSection: React.FC<EditableListSectionProps> = ({
  title,
  description,
  items,
  placeholder,
  maxItems = 24,
  onChange,
}) => {
  const [newItemText, setNewItemText] = useState('');

  const handleAdd = () => {
    const trimmed = newItemText.trim();
    if (!trimmed || items.length >= maxItems) return;
    onChange([...items, trimmed]);
    setNewItemText('');
  };

  const handleMove = (index: number, direction: -1 | 1) => {
    const target = index + direction;
    if (target < 0 || target >= items.length) return;
    const copy = [...items];
    const [moved] = copy.splice(index, 1);
    copy.splice(target, 0, moved);
    onChange(copy);
  };

  const handleUpdate = (index: number, val: string) => {
    const copy = [...items];
    copy[index] = val;
    onChange(copy);
  };

  const handleRemove = (index: number) => {
    onChange(items.filter((_, idx) => idx !== index));
  };

  return (
    <div className="space-y-2.5 p-4 rounded-2xl bg-white border border-[#E6D8C7]">
      <div className="flex items-center justify-between gap-2">
        <div>
          <h4 className="text-xs font-bold text-[#38271C]">{title}</h4>
          <p className="text-[11px] text-[#806A56]">{description}</p>
        </div>
        <span className="text-[11px] font-semibold text-[#806A56]">
          {items.length}/{maxItems}
        </span>
      </div>

      <div className="space-y-1.5">
        {items.length === 0 ? (
          <p className="text-[11px] text-[#806A56] italic py-1">No items configured yet.</p>
        ) : (
          items.map((item, idx) => (
            <div key={idx} className="flex items-center gap-1.5">
              <input
                type="text"
                value={item}
                onChange={(e) => handleUpdate(idx, e.target.value)}
                aria-label={`${title} item ${idx + 1}`}
                className="flex-1 min-w-0 px-3 py-1.5 bg-[#FFF9F1] border border-[#E6D8C7] rounded-xl text-xs text-[#38271C] focus:outline-none focus:ring-2 focus:ring-[#493222]"
              />
              <button
                type="button"
                onClick={() => handleMove(idx, -1)}
                disabled={idx === 0}
                aria-label={`Move item ${idx + 1} up`}
                className="p-1.5 rounded-lg border border-[#E6D8C7] text-[#493222] hover:bg-[#EFE3D3] disabled:opacity-35 cursor-pointer disabled:cursor-not-allowed"
              >
                <ArrowUp className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={() => handleMove(idx, 1)}
                disabled={idx === items.length - 1}
                aria-label={`Move item ${idx + 1} down`}
                className="p-1.5 rounded-lg border border-[#E6D8C7] text-[#493222] hover:bg-[#EFE3D3] disabled:opacity-35 cursor-pointer disabled:cursor-not-allowed"
              >
                <ArrowDown className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={() => handleRemove(idx)}
                aria-label={`Delete item ${idx + 1}`}
                className="p-1.5 rounded-lg border border-[#E6D8C7] text-[#C84B31] hover:bg-[#FDE8E4] cursor-pointer"
              >
                <Trash2 className="w-3.5 h-3.5" />
              </button>
            </div>
          ))
        )}
      </div>

      <div className="flex items-center gap-2 pt-1">
        <input
          type="text"
          value={newItemText}
          onChange={(e) => setNewItemText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              handleAdd();
            }
          }}
          placeholder={placeholder}
          disabled={items.length >= maxItems}
          className="flex-1 min-w-0 px-3 py-2 bg-[#F8F0E5]/70 border border-[#E6D8C7] rounded-xl text-xs text-[#38271C] placeholder-[#806A56]/70 focus:outline-none focus:ring-2 focus:ring-[#493222]"
        />
        <button
          type="button"
          onClick={handleAdd}
          disabled={!newItemText.trim() || items.length >= maxItems}
          className="min-h-[36px] px-3 py-1.5 rounded-xl bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] text-xs font-bold inline-flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-45"
        >
          <Plus className="w-3.5 h-3.5" />
          <span>Add</span>
        </button>
      </div>
    </div>
  );
};

export const DeveloperProfileManager: React.FC<DeveloperProfileManagerProps> = ({
  currentUser,
  initialTab = 'lead_developer',
}) => {
  const isAuthorizedMasterAdmin = currentUser?.role === 'master_admin';

  const [activeManagerTab, setActiveManagerTab] = useState<'lead_developer' | 'my_team'>(
    initialTab
  );
  useEffect(() => {
    setActiveManagerTab(initialTab);
  }, [initialTab]);

  const [isLoading, setIsLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [baseline, setBaseline] = useState<DeveloperProfileData>(() =>
    cloneDeveloperProfile(INITIAL_DEVELOPER_PROFILE)
  );
  const [draft, setDraft] = useState<DeveloperProfileData>(() =>
    cloneDeveloperProfile(INITIAL_DEVELOPER_PROFILE)
  );
  const [isFallbackDoc, setIsFallbackDoc] = useState(false);

  const [viewMode, setViewMode] = useState<'edit' | 'preview'>('edit');
  const [isSaving, setIsSaving] = useState(false);
  const [saveSuccessMsg, setSaveSuccessMsg] = useState<string | null>(null);
  const [validationErrors, setValidationErrors] = useState<string[]>([]);

  const [staticImgError, setStaticImgError] = useState(false);
  const [saveStatus, setSaveStatus] = useState<DeveloperProfileSaveStatus | null>(null);
  const [isCheckingSaveStatus, setIsCheckingSaveStatus] = useState(false);
  const [copiedUid, setCopiedUid] = useState(false);

  // Private Master-Admin Team Showcase State (developerTeamMembers collection)
  const [teamMembers, setTeamMembers] = useState<DeveloperTeamMemberSource[]>([]);
  const [isLoadingTeam, setIsLoadingTeam] = useState(true);
  const [teamLoadError, setTeamLoadError] = useState<string | null>(null);
  const [teamStatusFilter, setTeamStatusFilter] = useState<'active_and_draft' | 'published' | 'draft' | 'archived'>('active_and_draft');
  const [isTeamMutating, setIsTeamMutating] = useState(false);
  const [teamSuccessMsg, setTeamSuccessMsg] = useState<string | null>(null);
  const [teamErrorMsg, setTeamErrorMsg] = useState<string | null>(null);
  const [confirmArchiveMemberId, setConfirmArchiveMemberId] = useState<string | null>(null);

  // Add / Edit Member Editor Modal/Panel State
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingMemberId, setEditingMemberId] = useState<string | null>(null);
  const [memberForm, setMemberForm] = useState<{
    name: string;
    role: string;
    bio: string;
    photoUrl: string;
    altText: string;
    socialUrl: string;
    displayOrder: number;
    status: TeamMemberStatus;
  }>({
    name: '',
    role: '',
    bio: '',
    photoUrl: '',
    altText: '',
    socialUrl: '',
    displayOrder: 0,
    status: 'draft',
  });
  const [memberFormErrors, setMemberFormErrors] = useState<string[]>([]);
  const [isUploadModalOpen, setIsUploadModalOpen] = useState(false);
  const [teamPhotoNotice, setTeamPhotoNotice] = useState<string | null>(null);

  const isDirty = useMemo(
    () => hasDeveloperProfileChanges(draft, baseline),
    [draft, baseline]
  );

  const previewTeamProjection = useMemo(
    () => buildSortedPublicTeamProjection(teamMembers),
    [teamMembers]
  );

  const loadSaveStatus = useCallback(async () => {
    setIsCheckingSaveStatus(true);
    try {
      const status = await fetchDeveloperProfileSaveStatus();
      setSaveStatus(status);
    } finally {
      setIsCheckingSaveStatus(false);
    }
  }, []);

  const loadAdminProfile = useCallback(async (forceRefresh = false) => {
    setIsLoading(true);
    setLoadError(null);
    const res = await fetchDeveloperProfile({
      mode: 'admin',
      forceRefresh,
    });
    if (res.status === 'error' || !res.profile) {
      setLoadError(res.error || 'Failed to load Developer Profile settings.');
      setIsLoading(false);
      return;
    }
    const cloned = cloneDeveloperProfile(res.profile);
    setBaseline(cloned);
    setDraft(cloneDeveloperProfile(cloned));
    setIsFallbackDoc(res.isFallback);
    setIsLoading(false);
  }, []);

  const loadAdminTeam = useCallback(async () => {
    setIsLoadingTeam(true);
    setTeamLoadError(null);
    try {
      const members = await fetchAdminTeamMembers();
      setTeamMembers(members);
    } catch (err) {
      setTeamLoadError(
        err instanceof Error ? err.message : 'Unable to load team members.'
      );
    } finally {
      setIsLoadingTeam(false);
    }
  }, []);

  useEffect(() => {
    if (!isAuthorizedMasterAdmin) {
      setIsLoading(false);
      setIsLoadingTeam(false);
      return;
    }
    void loadAdminProfile(false);
    void loadAdminTeam();
    void loadSaveStatus();
  }, [isAuthorizedMasterAdmin, loadAdminProfile, loadAdminTeam, loadSaveStatus]);

  useEffect(() => {
    if (!isDirty || typeof window === 'undefined') return;
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, [isDirty]);

  if (!isAuthorizedMasterAdmin) {
    return null;
  }

  const handleCancelChanges = () => {
    setDraft(cloneDeveloperProfile(baseline));
    setValidationErrors([]);
    setSaveSuccessMsg(null);
  };

  const handleLoadInitialDefaults = () => {
    setDraft((prev) => ({
      ...cloneDeveloperProfile(INITIAL_DEVELOPER_PROFILE),
      teamMembers: prev.teamMembers || [],
      published: prev.published,
    }));
    setValidationErrors([]);
    setSaveSuccessMsg(null);
  };

  const handleSave = async () => {
    setValidationErrors([]);
    setSaveSuccessMsg(null);

    const actorEmail = currentUser?.email || 'hasnainbuilds724656@gmail.com';
    const check = validateAndSanitizeDeveloperProfile(draft, actorEmail);
    if (!check.valid) {
      setValidationErrors(check.errors);
      return;
    }

    setIsSaving(true);
    try {
      const saved = await saveDeveloperProfile(draft, actorEmail);
      setBaseline(cloneDeveloperProfile(saved));
      setDraft(cloneDeveloperProfile(saved));
      setIsFallbackDoc(false);
      setSaveSuccessMsg(
        saved.published
          ? 'Developer Profile saved and published across Student, Teacher, CR, and GR portals.'
          : 'Developer Profile saved as a hidden draft (unpublished).'
      );
      void loadSaveStatus();
    } catch (err) {
      setValidationErrors([
        err instanceof Error ? err.message : 'Unable to save Developer Profile right now.',
      ]);
      void loadSaveStatus();
    } finally {
      setIsSaving(false);
    }
  };

  const addOtherSocialLink = () => {
    const existing = draft.socialLinks?.other || [];
    if (existing.length >= 8) return;
    setDraft((prev) => ({
      ...prev,
      socialLinks: {
        ...(prev.socialLinks || {}),
        other: [...(prev.socialLinks?.other || []), { label: '', url: '' }],
      },
    }));
  };

  const updateOtherSocialLink = (
    idx: number,
    patch: Partial<DeveloperCustomLink>
  ) => {
    setDraft((prev) => {
      const current = [...(prev.socialLinks?.other || [])];
      current[idx] = { ...current[idx], ...patch };
      return {
        ...prev,
        socialLinks: {
          ...(prev.socialLinks || {}),
          other: current,
        },
      };
    });
  };

  const removeOtherSocialLink = (idx: number) => {
    setDraft((prev) => ({
      ...prev,
      socialLinks: {
        ...(prev.socialLinks || {}),
        other: (prev.socialLinks?.other || []).filter((_, i) => i !== idx),
      },
    }));
  };

  const openNewMemberEditor = () => {
    const activeOrDraftCount = teamMembers.filter((m) => m.status !== 'archived').length;
    const maxOrder = teamMembers.reduce((acc, m) => Math.max(acc, m.displayOrder), -1);
    setEditingMemberId(null);
    setMemberForm({
      name: '',
      role: '',
      bio: '',
      photoUrl: '',
      altText: '',
      socialUrl: '',
      displayOrder: activeOrDraftCount > 0 ? maxOrder + 1 : 0,
      status: 'draft',
    });
    setMemberFormErrors([]);
    setTeamPhotoNotice(null);
    setTeamErrorMsg(null);
    setEditorOpen(true);
  };

  const openEditMemberEditor = (member: DeveloperTeamMemberSource) => {
    setEditingMemberId(member.id);
    setMemberForm({
      name: member.name,
      role: member.role,
      bio: member.bio,
      photoUrl: member.photoUrl,
      altText: member.altText || '',
      socialUrl: member.socialUrl || '',
      displayOrder: member.displayOrder,
      status: member.status,
    });
    setMemberFormErrors([]);
    setTeamPhotoNotice(null);
    setTeamErrorMsg(null);
    setEditorOpen(true);
  };

  const handleSaveMemberForm = async (targetStatus: TeamMemberStatus) => {
    if (isTeamMutating) return;
    setMemberFormErrors([]);
    setTeamSuccessMsg(null);
    setTeamErrorMsg(null);

    const payload = {
      ...memberForm,
      status: targetStatus,
    };
    const check = validateAndSanitizeTeamMemberInput(payload);
    if (!check.valid) {
      setMemberFormErrors(check.errors);
      return;
    }

    setIsTeamMutating(true);
    try {
      if (editingMemberId) {
        await updateAdminTeamMember(editingMemberId, payload);
        setTeamSuccessMsg(
          targetStatus === 'published'
            ? `"${check.sanitized.name}" updated and published to Meet Our Team.`
            : `"${check.sanitized.name}" updated and saved as a hidden draft.`
        );
      } else {
        await createAdminTeamMember(payload);
        setTeamSuccessMsg(
          targetStatus === 'published'
            ? `"${check.sanitized.name}" added and published to Meet Our Team.`
            : `"${check.sanitized.name}" saved as a draft (hidden from students).`
        );
      }
      setEditorOpen(false);
      setEditingMemberId(null);
      setTeamPhotoNotice(null);
      await loadAdminTeam();
      await loadAdminProfile(true);
    } catch (err) {
      setMemberFormErrors([
        err instanceof Error ? err.message : 'Unable to save team member right now.',
      ]);
    } finally {
      setIsTeamMutating(false);
    }
  };

  const handleToggleMemberStatus = async (
    member: DeveloperTeamMemberSource,
    nextStatus: 'published' | 'draft'
  ) => {
    if (isTeamMutating) return;
    setIsTeamMutating(true);
    setTeamSuccessMsg(null);
    setTeamErrorMsg(null);
    try {
      await updateAdminTeamMember(member.id, { status: nextStatus });
      setTeamSuccessMsg(
        nextStatus === 'published'
          ? `"${member.name}" is now published on the student Meet Our Team section.`
          : `"${member.name}" has been hidden from the student view and moved to Drafts.`
      );
      await loadAdminTeam();
      await loadAdminProfile(true);
    } catch (err) {
      setTeamErrorMsg(
        err instanceof Error ? err.message : 'Unable to update team member visibility.'
      );
    } finally {
      setIsTeamMutating(false);
    }
  };

  const handleMoveMemberOrder = async (memberId: string, direction: -1 | 1) => {
    if (isTeamMutating) return;
    const nonArchived = teamMembers.filter((m) => m.status !== 'archived');
    const idx = nonArchived.findIndex((m) => m.id === memberId);
    const targetIdx = idx + direction;
    if (idx < 0 || targetIdx < 0 || targetIdx >= nonArchived.length) return;

    const reordered = [...nonArchived];
    const [moved] = reordered.splice(idx, 1);
    reordered.splice(targetIdx, 0, moved);

    const archivedIds = teamMembers
      .filter((m) => m.status === 'archived')
      .map((m) => m.id);
    const orderedIds = [...reordered.map((m) => m.id), ...archivedIds];

    setIsTeamMutating(true);
    setTeamSuccessMsg(null);
    setTeamErrorMsg(null);
    try {
      const res = await reorderAdminTeamMembers(orderedIds);
      setTeamMembers(res.members);
      setTeamSuccessMsg(`Updated display order for "${moved.name}".`);
      await loadAdminProfile(true);
    } catch (err) {
      setTeamErrorMsg(
        err instanceof Error ? err.message : 'Failed to reorder team members.'
      );
    } finally {
      setIsTeamMutating(false);
    }
  };

  const handleConfirmArchiveMember = async (member: DeveloperTeamMemberSource) => {
    if (isTeamMutating) return;
    setIsTeamMutating(true);
    setTeamSuccessMsg(null);
    setTeamErrorMsg(null);
    try {
      await archiveAdminTeamMember(member.id);
      setConfirmArchiveMemberId(null);
      setTeamSuccessMsg(
        `"${member.name}" was archived and immediately removed from the student-facing team showcase.`
      );
      await loadAdminTeam();
      await loadAdminProfile(true);
    } catch (err) {
      setTeamErrorMsg(
        err instanceof Error ? err.message : 'Failed to archive team member.'
      );
    } finally {
      setIsTeamMutating(false);
    }
  };

  const filteredTeamMembers = useMemo(() => {
    if (teamStatusFilter === 'active_and_draft') {
      return teamMembers.filter((m) => m.status !== 'archived');
    }
    return teamMembers.filter((m) => m.status === teamStatusFilter);
  }, [teamMembers, teamStatusFilter]);

  const nonArchivedMembers = useMemo(
    () => teamMembers.filter((m) => m.status !== 'archived'),
    [teamMembers]
  );

  const publishedTeamCount = useMemo(
    () => teamMembers.filter((m) => m.status === 'published').length,
    [teamMembers]
  );
  const draftTeamCount = useMemo(
    () => teamMembers.filter((m) => m.status === 'draft').length,
    [teamMembers]
  );
  const archivedTeamCount = useMemo(
    () => teamMembers.filter((m) => m.status === 'archived').length,
    [teamMembers]
  );

  return (
    <section
      id="developer-profile-management"
      className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl p-5 sm:p-6 shadow-2xs space-y-5"
    >
      {/* Header Row */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-4 border-b border-[#E6D8C7]">
        <div className="flex items-start gap-3">
          <div className="p-2.5 rounded-2xl bg-[#493222] text-[#FFF9F1] shrink-0">
            <Code2 className="w-5 h-5" />
          </div>
          <div>
            <div className="flex items-center gap-2 flex-wrap">
              <h2 className="text-base font-bold text-[#38271C]">
                Developer Profile Management
              </h2>
              <span
                className={`px-2.5 py-0.5 rounded-full text-[10px] font-bold ${
                  draft.published
                    ? 'bg-[#EAF2E9] text-[#668064]'
                    : 'bg-[#EFE3D3] text-[#493222]'
                }`}
              >
                {draft.published ? 'Published to Portals' : 'Unpublished Draft'}
              </span>
              {isFallbackDoc && (
                <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-amber-50 text-amber-800 border border-amber-200">
                  Using Initial Defaults
                </span>
              )}
            </div>
            <p className="text-xs text-[#806A56] mt-0.5">
              Customize the shared “About Developer” portfolio visible across Student, Teacher, CR,
              and GR portals
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => setViewMode((m) => (m === 'edit' ? 'preview' : 'edit'))}
            className="min-h-[38px] px-3 py-1.5 rounded-xl bg-white hover:bg-[#EFE3D3] border border-[#E6D8C7] text-xs font-bold text-[#38271C] inline-flex items-center gap-1.5 transition-colors cursor-pointer"
          >
            {viewMode === 'edit' ? (
              <>
                <Eye className="w-3.5 h-3.5 text-[#493222]" />
                <span>Live Preview</span>
              </>
            ) : (
              <>
                <Pencil className="w-3.5 h-3.5 text-[#493222]" />
                <span>Back to Editor</span>
              </>
            )}
          </button>
          <button
            type="button"
            onClick={() => {
              void loadAdminProfile(true);
              void loadAdminTeam();
              void loadSaveStatus();
            }}
            disabled={isLoading || isLoadingTeam}
            aria-label="Refresh Developer Profile"
            className="min-h-[38px] px-3 py-1.5 rounded-xl bg-white hover:bg-[#EFE3D3] border border-[#E6D8C7] text-xs font-bold text-[#38271C] inline-flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isLoading || isLoadingTeam ? 'animate-spin' : ''}`} />
            <span className="hidden sm:inline">Refresh</span>
          </button>
        </div>
      </div>

      {/* Authoritative Firestore Write Readiness Banner (only shown when blocked) */}
      {saveStatus && !saveStatus.canPersist && (
        <div
          role="alert"
          className="p-4 rounded-2xl bg-[#FFF4E5] border border-[#E6C59C] text-xs text-[#493222] space-y-2.5"
        >
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="flex items-start gap-2">
              <ShieldAlert className="w-4 h-4 text-[#C84B31] shrink-0 mt-0.5" />
              <div className="space-y-1">
                <p className="font-bold text-[#38271C]">
                  Firestore Master Admin Authorization Record Required to Save
                </p>
                <p className="text-[11px] text-[#5C4636] leading-relaxed">
                  {saveStatus.blockingReason ||
                    `This preview server is using caller-authenticated REST fallback, so saving to ${saveStatus.projectId} requires an active admins/${saveStatus.uid} document in Cloud Firestore.`}
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => void loadSaveStatus()}
              disabled={isCheckingSaveStatus}
              className="px-3 py-1.5 rounded-xl bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] text-[11px] font-bold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50 shrink-0"
            >
              <RefreshCw className={`w-3 h-3 ${isCheckingSaveStatus ? 'animate-spin' : ''}`} />
              <span>Re-check Permission</span>
            </button>
          </div>

          {saveStatus.blockingCode === 'FIRESTORE_ADMIN_RECORD_REQUIRED' && (
            <div className="p-3 rounded-xl bg-[#FFFDF9] border border-[#E6D8C7] space-y-1.5 text-[11px]">
              <p className="font-semibold text-[#38271C]">
                Add this document once in Firebase Console ({saveStatus.projectId} → Firestore Database):
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[#806A56]">Collection:</span>
                <code className="px-1.5 py-0.5 rounded bg-[#F8F0E5] font-mono text-[#38271C]">
                  admins
                </code>
                <span className="text-[#806A56]">Document ID:</span>
                <code className="px-1.5 py-0.5 rounded bg-[#F8F0E5] font-mono text-[#38271C] break-all">
                  {saveStatus.uid}
                </code>
                <button
                  type="button"
                  onClick={() => {
                    if (typeof navigator !== 'undefined' && navigator.clipboard) {
                      void navigator.clipboard.writeText(saveStatus.uid).then(() => {
                        setCopiedUid(true);
                        window.setTimeout(() => setCopiedUid(false), 1800);
                      });
                    }
                  }}
                  className="px-2 py-0.5 rounded-lg border border-[#E6D8C7] bg-white hover:bg-[#F8F0E5] text-[10px] font-bold text-[#493222] inline-flex items-center gap-1 cursor-pointer"
                >
                  {copiedUid ? <Check className="w-3 h-3 text-[#668064]" /> : <Copy className="w-3 h-3" />}
                  <span>{copiedUid ? 'Copied' : 'Copy UID'}</span>
                </button>
              </div>
              <p className="font-mono text-[10px] text-[#5C4636] break-all">
                Fields: {`{ uid: "${saveStatus.uid}", email: "${saveStatus.email}", role: "master_admin", status: "active" }`}
              </p>
            </div>
          )}
        </div>
      )}

      {/* Focused Sub-Section Tabs: Lead Developer Profile vs Team Members */}
      <div
        role="tablist"
        aria-label="Developer and Team Management Tabs"
        className="flex flex-wrap items-center gap-2 p-1.5 rounded-2xl bg-[#F3E9DD] border border-[#E6D8C7]"
      >
        <button
          type="button"
          role="tab"
          aria-selected={activeManagerTab === 'lead_developer'}
          onClick={() => setActiveManagerTab('lead_developer')}
          className={`flex-1 sm:flex-none min-h-[38px] px-4 py-1.5 rounded-xl text-xs font-bold inline-flex items-center justify-center gap-2 transition-colors cursor-pointer ${
            activeManagerTab === 'lead_developer'
              ? 'bg-[#493222] text-[#FFF9F1] shadow-xs'
              : 'text-[#493222] hover:bg-[#FFF9F1]/80'
          }`}
        >
          <Code2 className="w-3.5 h-3.5 shrink-0" />
          <span>Lead Developer Profile</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeManagerTab === 'my_team'}
          onClick={() => setActiveManagerTab('my_team')}
          className={`flex-1 sm:flex-none min-h-[38px] px-4 py-1.5 rounded-xl text-xs font-bold inline-flex items-center justify-center gap-2 transition-colors cursor-pointer ${
            activeManagerTab === 'my_team'
              ? 'bg-[#493222] text-[#FFF9F1] shadow-xs'
              : 'text-[#493222] hover:bg-[#FFF9F1]/80'
          }`}
        >
          <Users className="w-3.5 h-3.5 shrink-0" />
          <span>Team Members</span>
          <span
            className={`px-1.5 py-0.5 rounded-md text-[10px] font-bold tabular-nums ${
              activeManagerTab === 'my_team'
                ? 'bg-[#FFF9F1]/15 text-[#FFF9F1]'
                : 'bg-[#E6D8C7] text-[#38271C]'
            }`}
          >
            {nonArchivedMembers.length}
          </span>
        </button>
      </div>

      {/* Live Preview vs Focused Tab Views */}
      {viewMode === 'preview' ? (
        isLoading ? (
          <div className="py-10 flex flex-col items-center justify-center gap-2 text-xs text-[#806A56]">
            <Loader2 className="w-6 h-6 animate-spin text-[#493222]" />
            <span>Loading developer profile configuration...</span>
          </div>
        ) : loadError ? (
          <div className="p-4 rounded-2xl bg-[#FDE8E4] border border-[#C84B31]/30 text-xs text-[#A73B24] flex items-center justify-between gap-3">
            <span>{loadError}</span>
            <button
              type="button"
              onClick={() => void loadAdminProfile(true)}
              className="px-3 py-1.5 rounded-xl bg-[#C84B31] text-white font-bold cursor-pointer shrink-0"
            >
              Retry
            </button>
          </div>
        ) : (
          <div className="p-4 sm:p-5 rounded-3xl bg-[#F8F0E5] border border-[#E6D8C7]">
            <DeveloperProfileView
              overrideProfile={{
                ...draft,
                teamMembers: previewTeamProjection,
              }}
              previewMode
            />
          </div>
        )
      ) : activeManagerTab === 'lead_developer' ? (
        isLoading ? (
          <div className="py-10 flex flex-col items-center justify-center gap-2 text-xs text-[#806A56]">
            <Loader2 className="w-6 h-6 animate-spin text-[#493222]" />
            <span>Loading developer profile configuration...</span>
          </div>
        ) : loadError ? (
          <div className="p-4 rounded-2xl bg-[#FDE8E4] border border-[#C84B31]/30 text-xs text-[#A73B24] flex items-center justify-between gap-3">
            <span>{loadError}</span>
            <button
              type="button"
              onClick={() => void loadAdminProfile(true)}
              className="px-3 py-1.5 rounded-xl bg-[#C84B31] text-white font-bold cursor-pointer shrink-0"
            >
              Retry
            </button>
          </div>
        ) : (
          <>
            {/* Unsaved Changes Banner */}
            {isDirty && (
              <div
                role="status"
                className="p-3.5 rounded-2xl bg-amber-50 border border-amber-200 flex flex-wrap items-center justify-between gap-2 text-xs text-amber-900"
              >
                <div className="flex items-center gap-2 font-semibold">
                  <AlertCircle className="w-4 h-4 text-amber-700 shrink-0" />
                  <span>You have unsaved changes to the Developer Profile.</span>
                </div>
                <button
                  type="button"
                  onClick={handleCancelChanges}
                  className="text-xs font-bold text-[#493222] underline hover:no-underline cursor-pointer"
                >
                  Discard Edits
                </button>
              </div>
            )}

            {/* Save Confirmation / Validation Feedback */}
            {saveSuccessMsg && (
              <div
                role="status"
                className="p-3.5 rounded-2xl bg-[#EAF2E9] border border-[#668064]/30 text-xs text-[#3F573D] flex items-center gap-2 font-semibold"
              >
                <CheckCircle2 className="w-4 h-4 text-[#668064] shrink-0" />
                <span>{saveSuccessMsg}</span>
              </div>
            )}

            {validationErrors.length > 0 && (
              <div
                role="alert"
                className="p-3.5 rounded-2xl bg-[#FDE8E4] border border-[#C84B31]/30 text-xs text-[#A73B24] space-y-1"
              >
                <div className="font-bold flex items-center gap-1.5">
                  <AlertCircle className="w-4 h-4 shrink-0" />
                  <span>Please resolve the following before saving:</span>
                </div>
                <ul className="list-disc pl-5 space-y-0.5">
                  {validationErrors.map((err, idx) => (
                    <li key={idx}>{err}</li>
                  ))}
                </ul>
              </div>
            )}

            <div className="space-y-5">
              {/* Fixed Static Portrait Reference */}
              <div className="p-4 rounded-2xl bg-white border border-[#E6D8C7] flex items-center gap-3.5">
                <div className="w-20 h-20 rounded-2xl overflow-hidden bg-[#F8F0E5] border border-[#E6D8C7] flex items-center justify-center shrink-0">
                  {!staticImgError ? (
                    <img
                      src={STATIC_DEVELOPER_PORTRAIT_PATH}
                      alt="Fixed developer portrait"
                      className="w-full h-full object-cover object-top"
                      onError={() => setStaticImgError(true)}
                    />
                  ) : (
                    <AwkumEmblem size={24} />
                  )}
                </div>
                <div className="min-w-0">
                  <h3 className="text-xs font-bold text-[#38271C]">
                    Fixed Developer Portrait
                  </h3>
                  <p className="text-[11px] text-[#806A56] leading-relaxed">
                    Uses the bundled static developer portrait across Student, Teacher, CR, and GR portals.
                  </p>
                </div>
              </div>

              {/* Core Identity & Academic Fields */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                <label className="space-y-1 block">
                  <span className="text-[11px] font-bold text-[#38271C] block">
                    Full Name <span className="text-[#C84B31]">*</span>
                  </span>
                  <input
                    type="text"
                    value={draft.fullName}
                    onChange={(e) => setDraft((p) => ({ ...p, fullName: e.target.value }))}
                    maxLength={120}
                    className="w-full px-3.5 py-2 bg-white border border-[#E6D8C7] rounded-xl text-xs text-[#38271C] focus:outline-none focus:ring-2 focus:ring-[#493222]"
                  />
                </label>

                <label className="space-y-1 block">
                  <span className="text-[11px] font-bold text-[#38271C] block">
                    Professional Title <span className="text-[#C84B31]">*</span>
                  </span>
                  <input
                    type="text"
                    value={draft.professionalTitle}
                    onChange={(e) =>
                      setDraft((p) => ({ ...p, professionalTitle: e.target.value }))
                    }
                    maxLength={160}
                    className="w-full px-3.5 py-2 bg-white border border-[#E6D8C7] rounded-xl text-xs text-[#38271C] focus:outline-none focus:ring-2 focus:ring-[#493222]"
                  />
                </label>

                <label className="space-y-1 block">
                  <span className="text-[11px] font-bold text-[#38271C] block">
                    Education / Degree <span className="text-[#C84B31]">*</span>
                  </span>
                  <input
                    type="text"
                    value={draft.education}
                    onChange={(e) => setDraft((p) => ({ ...p, education: e.target.value }))}
                    maxLength={160}
                    className="w-full px-3.5 py-2 bg-white border border-[#E6D8C7] rounded-xl text-xs text-[#38271C] focus:outline-none focus:ring-2 focus:ring-[#493222]"
                  />
                </label>

                <label className="space-y-1 block">
                  <span className="text-[11px] font-bold text-[#38271C] block">
                    Current Semester
                  </span>
                  <input
                    type="text"
                    value={draft.semester}
                    onChange={(e) => setDraft((p) => ({ ...p, semester: e.target.value }))}
                    maxLength={80}
                    className="w-full px-3.5 py-2 bg-white border border-[#E6D8C7] rounded-xl text-xs text-[#38271C] focus:outline-none focus:ring-2 focus:ring-[#493222]"
                  />
                </label>

                <label className="space-y-1 block sm:col-span-2">
                  <span className="text-[11px] font-bold text-[#38271C] block">
                    Academic Background
                  </span>
                  <input
                    type="text"
                    value={draft.academicBackground}
                    onChange={(e) =>
                      setDraft((p) => ({ ...p, academicBackground: e.target.value }))
                    }
                    maxLength={160}
                    className="w-full px-3.5 py-2 bg-white border border-[#E6D8C7] rounded-xl text-xs text-[#38271C] focus:outline-none focus:ring-2 focus:ring-[#493222]"
                  />
                </label>
              </div>

              {/* Biography & Philosophy */}
              <div className="space-y-3.5">
                <label className="space-y-1 block">
                  <span className="text-[11px] font-bold text-[#38271C] block">
                    Short Biography <span className="text-[#C84B31]">*</span>
                  </span>
                  <textarea
                    rows={4}
                    value={draft.biography}
                    onChange={(e) => setDraft((p) => ({ ...p, biography: e.target.value }))}
                    maxLength={1500}
                    className="w-full px-3.5 py-2.5 bg-white border border-[#E6D8C7] rounded-xl text-xs text-[#38271C] leading-relaxed focus:outline-none focus:ring-2 focus:ring-[#493222]"
                  />
                </label>

                <label className="space-y-1 block">
                  <span className="text-[11px] font-bold text-[#38271C] block">
                    Personal Philosophy
                  </span>
                  <input
                    type="text"
                    value={draft.philosophy}
                    onChange={(e) => setDraft((p) => ({ ...p, philosophy: e.target.value }))}
                    maxLength={400}
                    className="w-full px-3.5 py-2 bg-white border border-[#E6D8C7] rounded-xl text-xs text-[#38271C] focus:outline-none focus:ring-2 focus:ring-[#493222]"
                  />
                </label>
              </div>

              {/* Personality Traits & Interests Editors */}
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                <EditableListSection
                  title="Personality Characteristics"
                  description="Displayed as clean trait chips on the About Developer page"
                  items={draft.personalityTraits}
                  placeholder="Add a personality trait..."
                  onChange={(next) => setDraft((p) => ({ ...p, personalityTraits: next }))}
                />

                <EditableListSection
                  title="Interests & Craft"
                  description="Displayed with smart contextual icons"
                  items={draft.interests}
                  placeholder="Add an interest..."
                  onChange={(next) => setDraft((p) => ({ ...p, interests: next }))}
                />
              </div>

              {/* Optional Fields & Social Links */}
              <div className="p-4 rounded-2xl bg-white border border-[#E6D8C7] space-y-4">
                <div>
                  <h4 className="text-xs font-bold text-[#38271C]">
                    Optional Details &amp; Social Links
                  </h4>
                  <p className="text-[11px] text-[#806A56]">
                    Empty optional fields stay completely hidden on the public Developer Profile.
                  </p>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <label className="space-y-1 block">
                    <span className="text-[11px] font-semibold text-[#38271C] block">
                      Institution / University (optional)
                    </span>
                    <input
                      type="text"
                      value={draft.institution || ''}
                      onChange={(e) => setDraft((p) => ({ ...p, institution: e.target.value }))}
                      placeholder="Leave blank to hide"
                      maxLength={160}
                      className="w-full px-3 py-2 bg-[#FFF9F1] border border-[#E6D8C7] rounded-xl text-xs text-[#38271C] focus:outline-none focus:ring-2 focus:ring-[#493222]"
                    />
                  </label>

                  <label className="space-y-1 block">
                    <span className="text-[11px] font-semibold text-[#38271C] block">
                      Location (optional)
                    </span>
                    <input
                      type="text"
                      value={draft.location || ''}
                      onChange={(e) => setDraft((p) => ({ ...p, location: e.target.value }))}
                      placeholder="Leave blank to hide"
                      maxLength={120}
                      className="w-full px-3 py-2 bg-[#FFF9F1] border border-[#E6D8C7] rounded-xl text-xs text-[#38271C] focus:outline-none focus:ring-2 focus:ring-[#493222]"
                    />
                  </label>

                  <label className="space-y-1 block sm:col-span-2">
                    <span className="text-[11px] font-semibold text-[#38271C] block">
                      Custom Personal Quote (optional)
                    </span>
                    <input
                      type="text"
                      value={draft.customQuote || ''}
                      onChange={(e) => setDraft((p) => ({ ...p, customQuote: e.target.value }))}
                      placeholder="Leave blank to hide"
                      maxLength={400}
                      className="w-full px-3 py-2 bg-[#FFF9F1] border border-[#E6D8C7] rounded-xl text-xs text-[#38271C] focus:outline-none focus:ring-2 focus:ring-[#493222]"
                    />
                  </label>

                  <label className="space-y-1 block">
                    <span className="text-[11px] font-semibold text-[#38271C] block">
                      GitHub URL (optional)
                    </span>
                    <input
                      type="url"
                      value={draft.socialLinks?.github || ''}
                      onChange={(e) =>
                        setDraft((p) => ({
                          ...p,
                          socialLinks: { ...(p.socialLinks || {}), github: e.target.value },
                        }))
                      }
                      placeholder="https://github.com/..."
                      className="w-full px-3 py-2 bg-[#FFF9F1] border border-[#E6D8C7] rounded-xl text-xs text-[#38271C] focus:outline-none focus:ring-2 focus:ring-[#493222]"
                    />
                  </label>

                  <label className="space-y-1 block">
                    <span className="text-[11px] font-semibold text-[#38271C] block">
                      Portfolio Website URL (optional)
                    </span>
                    <input
                      type="url"
                      value={draft.socialLinks?.portfolio || ''}
                      onChange={(e) =>
                        setDraft((p) => ({
                          ...p,
                          socialLinks: { ...(p.socialLinks || {}), portfolio: e.target.value },
                        }))
                      }
                      placeholder="https://..."
                      className="w-full px-3 py-2 bg-[#FFF9F1] border border-[#E6D8C7] rounded-xl text-xs text-[#38271C] focus:outline-none focus:ring-2 focus:ring-[#493222]"
                    />
                  </label>

                  <label className="space-y-1 block sm:col-span-2">
                    <span className="text-[11px] font-semibold text-[#38271C] block">
                      LinkedIn URL (optional)
                    </span>
                    <input
                      type="url"
                      value={draft.socialLinks?.linkedin || ''}
                      onChange={(e) =>
                        setDraft((p) => ({
                          ...p,
                          socialLinks: { ...(p.socialLinks || {}), linkedin: e.target.value },
                        }))
                      }
                      placeholder="https://linkedin.com/in/..."
                      className="w-full px-3 py-2 bg-[#FFF9F1] border border-[#E6D8C7] rounded-xl text-xs text-[#38271C] focus:outline-none focus:ring-2 focus:ring-[#493222]"
                    />
                  </label>
                </div>

                {/* Custom Social Links */}
                <div className="space-y-2 pt-1">
                  <div className="flex items-center justify-between">
                    <span className="text-[11px] font-semibold text-[#38271C]">
                      Other Links (optional)
                    </span>
                    <button
                      type="button"
                      onClick={addOtherSocialLink}
                      disabled={(draft.socialLinks?.other || []).length >= 8}
                      className="text-xs font-bold text-[#493222] hover:underline inline-flex items-center gap-1 cursor-pointer disabled:opacity-40"
                    >
                      <Plus className="w-3.5 h-3.5" />
                      <span>Add Link</span>
                    </button>
                  </div>

                  {(draft.socialLinks?.other || []).map((link, idx) => (
                    <div key={idx} className="grid grid-cols-1 sm:grid-cols-12 gap-2 items-center">
                      <input
                        type="text"
                        value={link.label}
                        onChange={(e) => updateOtherSocialLink(idx, { label: e.target.value })}
                        placeholder="Label (e.g. Dribbble)"
                        className="sm:col-span-4 px-3 py-1.5 bg-[#FFF9F1] border border-[#E6D8C7] rounded-xl text-xs text-[#38271C]"
                      />
                      <input
                        type="url"
                        value={link.url}
                        onChange={(e) => updateOtherSocialLink(idx, { url: e.target.value })}
                        placeholder="https://..."
                        className="sm:col-span-7 px-3 py-1.5 bg-[#FFF9F1] border border-[#E6D8C7] rounded-xl text-xs text-[#38271C]"
                      />
                      <button
                        type="button"
                        onClick={() => removeOtherSocialLink(idx)}
                        aria-label={`Remove link ${idx + 1}`}
                        className="sm:col-span-1 p-2 rounded-xl border border-[#E6D8C7] text-[#C84B31] hover:bg-[#FDE8E4] flex items-center justify-center cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  ))}
                </div>

                {/* Achievements */}
                <EditableListSection
                  title="Additional Achievements (optional)"
                  description="Only shown when at least one achievement is added"
                  items={draft.achievements || []}
                  placeholder="Add an achievement or milestone..."
                  maxItems={20}
                  onChange={(next) => setDraft((p) => ({ ...p, achievements: next }))}
                />
              </div>

              {/* Publish Toggle & Actions Bar */}
              <div className="p-4 rounded-2xl bg-[#F8F0E5] border border-[#E6D8C7] flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                <label className="flex items-start gap-3 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={draft.published}
                    onChange={(e) =>
                      setDraft((p) => ({ ...p, published: e.target.checked }))
                    }
                    className="mt-0.5 w-4 h-4 accent-[#493222] rounded cursor-pointer"
                  />
                  <div>
                    <span className="text-xs font-bold text-[#38271C] flex items-center gap-1.5">
                      {draft.published ? (
                        <Eye className="w-3.5 h-3.5 text-[#668064]" />
                      ) : (
                        <EyeOff className="w-3.5 h-3.5 text-[#806A56]" />
                      )}
                      <span>Publish Developer Profile to Portals</span>
                    </span>
                    <span className="text-[11px] text-[#806A56] block mt-0.5">
                      When unchecked, Student, Teacher, CR, and GR portals cannot read draft edits.
                    </span>
                  </div>
                </label>

                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={handleLoadInitialDefaults}
                    disabled={isSaving}
                    className="min-h-[40px] px-3 py-2 rounded-xl bg-white hover:bg-[#EFE3D3] border border-[#E6D8C7] text-xs font-semibold text-[#806A56] hover:text-[#38271C] inline-flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                    <span>Load Defaults</span>
                  </button>

                  {isDirty && (
                    <button
                      type="button"
                      onClick={handleCancelChanges}
                      disabled={isSaving}
                      className="min-h-[40px] px-3.5 py-2 rounded-xl bg-white hover:bg-[#EFE3D3] border border-[#E6D8C7] text-xs font-bold text-[#38271C] cursor-pointer disabled:opacity-50"
                    >
                      Cancel
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={handleSave}
                    disabled={isSaving}
                    className="min-h-[40px] px-5 py-2 rounded-xl bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] text-xs font-bold inline-flex items-center gap-2 transition-colors shadow-xs cursor-pointer disabled:opacity-55"
                  >
                    {isSaving ? (
                      <>
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        <span>Saving...</span>
                      </>
                    ) : (
                      <>
                        <Save className="w-3.5 h-3.5" />
                        <span>Save Changes</span>
                      </>
                    )}
                  </button>
                </div>
              </div>

              {/* Last Updated Metadata */}
              {baseline.updatedAt && (
                <div className="text-[11px] text-[#806A56] flex flex-wrap items-center justify-between gap-2 px-1">
                  <span>
                    Last saved: {new Date(baseline.updatedAt).toLocaleString()}
                  </span>
                  {baseline.updatedBy && (
                    <span className="font-mono">By: {baseline.updatedBy}</span>
                  )}
                </div>
              )}
            </div>
          </>
        )
      ) : (
        /* My Team Showcase Management (Focused Tab — Private developerTeamMembers + Sanitized Public Projection) */
        <div
          id="my-team-management"
          className="p-4 sm:p-5 rounded-2xl bg-white border border-[#E6D8C7] space-y-4"
        >
                <div className="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-[#E6D8C7]/80">
                  <div className="flex items-start gap-2.5">
                    <div className="w-9 h-9 rounded-xl bg-[#F8F0E5] border border-[#E6D8C7] text-[#493222] flex items-center justify-center shrink-0">
                      <Users className="w-4 h-4" />
                    </div>
                    <div>
                      <h4 className="text-xs sm:text-sm font-bold text-[#38271C]">
                        Meet Our Team Management
                      </h4>
                      <p className="text-[11px] text-[#806A56]">
                        Add, preview, draft, publish, reorder, or archive team members. Only published members appear beneath the Lead Developer profile.
                      </p>
                    </div>
                  </div>

                  <button
                    type="button"
                    onClick={openNewMemberEditor}
                    disabled={isTeamMutating || nonArchivedMembers.length >= MAX_TEAM_MEMBERS}
                    className="min-h-[38px] px-3.5 py-1.5 rounded-xl bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] text-xs font-bold inline-flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-45 shrink-0"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    <span>Add Team Member</span>
                  </button>
                </div>

                {/* Status Filter Tabs */}
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {(
                      [
                        {
                          id: 'active_and_draft',
                          label: `All Active (${publishedTeamCount + draftTeamCount})`,
                        },
                        { id: 'published', label: `Published (${publishedTeamCount})` },
                        { id: 'draft', label: `Drafts (${draftTeamCount})` },
                        { id: 'archived', label: `Archived (${archivedTeamCount})` },
                      ] as const
                    ).map((tab) => (
                      <button
                        key={tab.id}
                        type="button"
                        onClick={() => setTeamStatusFilter(tab.id)}
                        className={`px-3 py-1.5 rounded-xl text-[11px] font-bold border transition-colors cursor-pointer tabular-nums ${
                          teamStatusFilter === tab.id
                            ? 'bg-[#493222] text-[#FFF9F1] border-[#493222]'
                            : 'bg-[#FFF9F1] text-[#38271C] border-[#E6D8C7] hover:bg-[#F8F0E5]'
                        }`}
                      >
                        {tab.label}
                      </button>
                    ))}
                  </div>

                  <span className="text-[11px] text-[#806A56] tabular-nums">
                    Public projection: <strong className="text-[#38271C]">{publishedTeamCount}</strong> visible
                  </span>
                </div>

                {/* Team Feedback Alerts */}
                {teamSuccessMsg && (
                  <div
                    role="status"
                    className="p-3 rounded-xl bg-[#EAF2E9] border border-[#668064]/30 text-xs text-[#3F573D] font-semibold flex items-center justify-between gap-2"
                  >
                    <div className="flex items-center gap-2">
                      <CheckCircle2 className="w-4 h-4 text-[#668064] shrink-0" />
                      <span>{teamSuccessMsg}</span>
                    </div>
                    <button
                      type="button"
                      onClick={() => setTeamSuccessMsg(null)}
                      aria-label="Dismiss team success message"
                      className="text-[#3F573D] hover:opacity-75 cursor-pointer"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                )}

                {teamErrorMsg && (
                  <div
                    role="alert"
                    className="p-3 rounded-xl bg-[#FDE8E4] border border-[#C84B31]/30 text-xs text-[#A73B24] flex items-center justify-between gap-2"
                  >
                    <div className="flex items-center gap-2">
                      <AlertCircle className="w-4 h-4 shrink-0" />
                      <span>{teamErrorMsg}</span>
                    </div>
                    <button
                      type="button"
                      onClick={() => setTeamErrorMsg(null)}
                      aria-label="Dismiss team error message"
                      className="text-[#A73B24] hover:opacity-75 cursor-pointer"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                )}

                {/* Add / Edit Member Drawer Panel with Live Card Preview */}
                {editorOpen && (
                  <div className="p-4 sm:p-5 rounded-2xl bg-[#FFF9F1] border-2 border-[#493222]/25 space-y-4">
                    <div className="flex items-center justify-between gap-2 pb-3 border-b border-[#E6D8C7]">
                      <div>
                        <h5 className="text-xs sm:text-sm font-bold text-[#38271C]">
                          {editingMemberId ? 'Edit Team Member' : 'New Team Member'}
                        </h5>
                        <p className="text-[11px] text-[#806A56]">
                          Upload a square-cropped .webp portrait, preview the student card, and save as Draft or Publish.
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          if (!isTeamMutating) {
                            setEditorOpen(false);
                            setEditingMemberId(null);
                          }
                        }}
                        disabled={isTeamMutating}
                        aria-label="Close member editor"
                        className="p-1.5 rounded-xl bg-white border border-[#E6D8C7] text-[#38271C] hover:bg-[#EFE3D3] cursor-pointer disabled:opacity-45"
                      >
                        <X className="w-4 h-4" />
                      </button>
                    </div>

                    {teamPhotoNotice && (
                      <div
                        role="status"
                        className="p-3 rounded-xl bg-[#EAF2E9] border border-[#668064]/30 text-[11px] text-[#3F573D] font-semibold flex items-center justify-between gap-2"
                      >
                        <span>{teamPhotoNotice}</span>
                        <button
                          type="button"
                          onClick={() => setTeamPhotoNotice(null)}
                          aria-label="Dismiss team photo notice"
                          className="text-[#3F573D] hover:opacity-75 cursor-pointer"
                        >
                          <X className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    )}

                    {memberFormErrors.length > 0 && (
                      <div
                        role="alert"
                        className="p-3 rounded-xl bg-[#FDE8E4] border border-[#C84B31]/30 text-xs text-[#A73B24] space-y-1"
                      >
                        <div className="font-bold flex items-center gap-1.5">
                          <AlertCircle className="w-4 h-4 shrink-0" />
                          <span>Unable to save team member:</span>
                        </div>
                        <ul className="list-disc pl-5 space-y-0.5">
                          {memberFormErrors.map((err, idx) => (
                            <li key={idx}>{err}</li>
                          ))}
                        </ul>
                      </div>
                    )}

                    <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
                      {/* Form Fields */}
                      <div className="lg:col-span-7 space-y-3">
                        <div className="p-3 rounded-xl bg-white border border-[#E6D8C7] flex flex-wrap items-center justify-between gap-3">
                          <div className="flex items-center gap-3 min-w-0">
                            <div className="w-14 h-14 rounded-2xl overflow-hidden bg-[#EFE3D3] border border-[#D8C7B4] flex items-center justify-center shrink-0">
                              {memberForm.photoUrl && isSafeTeamImageUrl(memberForm.photoUrl) ? (
                                <img
                                  src={memberForm.photoUrl}
                                  alt={memberForm.altText || memberForm.name || 'Team member portrait'}
                                  className="w-full h-full object-cover object-top"
                                />
                              ) : (
                                <AwkumEmblem size={22} />
                              )}
                            </div>
                            <div className="min-w-0">
                              <span className="text-xs font-bold text-[#38271C] block">
                                Square Portrait (.webp)
                              </span>
                              <span className="text-[11px] text-[#806A56] block truncate">
                                {memberForm.photoUrl
                                  ? 'Optimized Cloudinary .webp portrait attached'
                                  : 'Optional · Initials emblem shown if blank'}
                              </span>
                            </div>
                          </div>
                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => setIsUploadModalOpen(true)}
                              disabled={isTeamMutating}
                              className="px-3 py-1.5 rounded-xl bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] text-[11px] font-bold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-45"
                            >
                              <Camera className="w-3.5 h-3.5" />
                              <span>{memberForm.photoUrl ? 'Upload & Adjust Photo' : 'Upload Photo'}</span>
                            </button>
                            {memberForm.photoUrl && (
                              <button
                                type="button"
                                onClick={() => setMemberForm((f) => ({ ...f, photoUrl: '' }))}
                                disabled={isTeamMutating}
                                className="px-2.5 py-1.5 rounded-xl bg-white hover:bg-[#FDE8E4] border border-[#E6D8C7] text-[#C84B31] text-[11px] font-bold cursor-pointer disabled:opacity-45"
                              >
                                Clear Photo
                              </button>
                            )}
                          </div>
                        </div>

                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                          <label className="space-y-1 block">
                            <span className="text-[11px] font-bold text-[#38271C] block">
                              Full Name <span className="text-[#C84B31]">*</span>
                            </span>
                            <input
                              type="text"
                              value={memberForm.name}
                              onChange={(e) =>
                                setMemberForm((f) => ({ ...f, name: e.target.value }))
                              }
                              placeholder="Enter full name"
                              maxLength={120}
                              className="w-full px-3 py-2 bg-white border border-[#E6D8C7] rounded-xl text-xs text-[#38271C] focus:outline-none focus:ring-2 focus:ring-[#493222]"
                            />
                          </label>

                          <label className="space-y-1 block">
                            <span className="text-[11px] font-bold text-[#38271C] block">
                              Designation / Role <span className="text-[#C84B31]">*</span>
                            </span>
                            <input
                              type="text"
                              value={memberForm.role}
                              onChange={(e) =>
                                setMemberForm((f) => ({ ...f, role: e.target.value }))
                              }
                              placeholder="e.g. UI Designer & QA Lead"
                              maxLength={140}
                              className="w-full px-3 py-2 bg-white border border-[#E6D8C7] rounded-xl text-xs text-[#38271C] focus:outline-none focus:ring-2 focus:ring-[#493222]"
                            />
                          </label>
                        </div>

                        <label className="space-y-1 block">
                          <div className="flex items-center justify-between">
                            <span className="text-[11px] font-bold text-[#38271C]">
                              Short Description / Contribution
                            </span>
                            <span className="text-[10px] text-[#806A56] tabular-nums">
                              {memberForm.bio.length}/600
                            </span>
                          </div>
                          <textarea
                            rows={3}
                            value={memberForm.bio}
                            onChange={(e) =>
                              setMemberForm((f) => ({ ...f, bio: e.target.value }))
                            }
                            placeholder="Summarize their contribution to AWKUM ClassHub..."
                            maxLength={600}
                            className="w-full px-3 py-2 bg-white border border-[#E6D8C7] rounded-xl text-xs text-[#38271C] leading-relaxed focus:outline-none focus:ring-2 focus:ring-[#493222]"
                          />
                        </label>

                        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                          <label className="space-y-1 block sm:col-span-2">
                            <span className="text-[11px] font-semibold text-[#38271C] block">
                              Accessible Image Alt Text (optional)
                            </span>
                            <input
                              type="text"
                              value={memberForm.altText}
                              onChange={(e) =>
                                setMemberForm((f) => ({ ...f, altText: e.target.value }))
                              }
                              placeholder="Defaults to Name — Role"
                              maxLength={180}
                              className="w-full px-3 py-2 bg-white border border-[#E6D8C7] rounded-xl text-xs text-[#38271C] focus:outline-none focus:ring-2 focus:ring-[#493222]"
                            />
                          </label>

                          <label className="space-y-1 block">
                            <span className="text-[11px] font-semibold text-[#38271C] block">
                              Display Order
                            </span>
                            <input
                              type="number"
                              min={0}
                              max={9999}
                              step={1}
                              value={memberForm.displayOrder}
                              onChange={(e) => {
                                const val = Number(e.target.value);
                                setMemberForm((f) => ({
                                  ...f,
                                  displayOrder: Number.isFinite(val) ? Math.max(0, Math.floor(val)) : 0,
                                }));
                              }}
                              className="w-full px-3 py-2 bg-white border border-[#E6D8C7] rounded-xl text-xs text-[#38271C] tabular-nums focus:outline-none focus:ring-2 focus:ring-[#493222]"
                            />
                          </label>
                        </div>

                        <label className="space-y-1 block">
                          <span className="text-[11px] font-semibold text-[#38271C] block">
                            Public Profile Link (optional HTTPS)
                          </span>
                          <input
                            type="url"
                            value={memberForm.socialUrl}
                            onChange={(e) =>
                              setMemberForm((f) => ({ ...f, socialUrl: e.target.value }))
                            }
                            placeholder="https://github.com/..."
                            maxLength={300}
                            className="w-full px-3 py-2 bg-white border border-[#E6D8C7] rounded-xl text-xs text-[#38271C] focus:outline-none focus:ring-2 focus:ring-[#493222]"
                          />
                        </label>
                      </div>

                      {/* Live Student Card Preview Before Publishing */}
                      <div className="lg:col-span-5 space-y-2">
                        <div className="flex items-center justify-between text-[11px] font-bold uppercase tracking-wider text-[#806A56]">
                          <span>Card Preview</span>
                          <span>Student View</span>
                        </div>
                        <div className="rounded-3xl bg-[#FFFDF9] border border-[#E6D8C7] p-5 shadow-2xs space-y-4">
                          <div className="flex items-center gap-4">
                            <div className="w-24 h-24 rounded-3xl overflow-hidden bg-[#EFE3D3] border border-[#D8C7B4] shrink-0 flex items-center justify-center">
                              {memberForm.photoUrl && isSafeTeamImageUrl(memberForm.photoUrl) ? (
                                <img
                                  src={memberForm.photoUrl}
                                  alt={
                                    memberForm.altText.trim() ||
                                    `${memberForm.name.trim() || 'Team Member'} portrait`
                                  }
                                  className="w-full h-full object-cover object-top"
                                />
                              ) : (
                                <div className="w-full h-full flex flex-col items-center justify-center bg-gradient-to-br from-[#F8F0E5] to-[#E6D8C7]/70 text-[#493222]">
                                  <AwkumEmblem size={24} className="opacity-90 mb-0.5" />
                                  <span className="font-serif font-bold text-[10px] tracking-widest text-[#38271C]">
                                    {(memberForm.name || 'TM')
                                      .trim()
                                      .split(/\s+/)
                                      .filter(Boolean)
                                      .slice(0, 2)
                                      .map((p) => p[0]?.toUpperCase() || '')
                                      .join('') || 'TM'}
                                  </span>
                                </div>
                              )}
                            </div>
                            <div className="min-w-0">
                              <h6 className="font-serif font-bold text-lg text-[#38271C] leading-tight truncate">
                                {memberForm.name.trim() || 'Full Name'}
                              </h6>
                              <p className="text-xs font-semibold text-[#493222] mt-0.5 leading-snug">
                                {memberForm.role.trim() || 'Designation / Role'}
                              </p>
                            </div>
                          </div>

                          {memberForm.bio.trim() ? (
                            <p className="text-xs text-[#38271C]/90 leading-relaxed pt-3 border-t border-[#E6D8C7]/80">
                              {memberForm.bio.trim()}
                            </p>
                          ) : (
                            <p className="text-[11px] text-[#806A56] italic pt-3 border-t border-[#E6D8C7]/80">
                              Short description will appear here when added.
                            </p>
                          )}

                          {isApprovedPublicSocialUrl(memberForm.socialUrl) && (
                            <div className="pt-1">
                              <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-[#F8F0E5] border border-[#E6D8C7] text-[11px] font-bold text-[#38271C]">
                                <span>View Profile</span>
                                <ExternalLink className="w-3 h-3 text-[#493222]" />
                              </span>
                            </div>
                          )}
                        </div>
                      </div>
                    </div>

                    {/* Member Editor Action Buttons */}
                    <div className="flex flex-wrap items-center justify-end gap-2 pt-3 border-t border-[#E6D8C7]">
                      <button
                        type="button"
                        onClick={() => {
                          setEditorOpen(false);
                          setEditingMemberId(null);
                        }}
                        disabled={isTeamMutating}
                        className="min-h-[38px] px-3.5 py-1.5 rounded-xl bg-white hover:bg-[#EFE3D3] border border-[#E6D8C7] text-xs font-bold text-[#38271C] cursor-pointer disabled:opacity-45"
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleSaveMemberForm('draft')}
                        disabled={isTeamMutating}
                        className="min-h-[38px] px-4 py-1.5 rounded-xl bg-[#EFE3D3] hover:bg-[#E6D8C7] border border-[#D8C7B4] text-xs font-bold text-[#38271C] inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-45"
                      >
                        {isTeamMutating ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <EyeOff className="w-3.5 h-3.5" />
                        )}
                        <span>Save as Draft</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleSaveMemberForm('published')}
                        disabled={isTeamMutating}
                        className="min-h-[38px] px-4 py-1.5 rounded-xl bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] text-xs font-bold inline-flex items-center gap-1.5 shadow-xs cursor-pointer disabled:opacity-45"
                      >
                        {isTeamMutating ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <Eye className="w-3.5 h-3.5" />
                        )}
                        <span>Save &amp; Publish</span>
                      </button>
                    </div>
                  </div>
                )}

                {/* Team Members List */}
                {isLoadingTeam ? (
                  <div className="py-8 flex items-center justify-center gap-2 text-xs text-[#806A56]">
                    <Loader2 className="w-4 h-4 animate-spin text-[#493222]" />
                    <span>Loading team showcase records...</span>
                  </div>
                ) : teamLoadError ? (
                  <div className="p-3.5 rounded-xl bg-[#FDE8E4] border border-[#C84B31]/30 text-xs text-[#A73B24] flex items-center justify-between gap-3">
                    <span>{teamLoadError}</span>
                    <button
                      type="button"
                      onClick={() => void loadAdminTeam()}
                      className="px-3 py-1.5 rounded-xl bg-[#C84B31] text-white font-bold cursor-pointer shrink-0"
                    >
                      Retry
                    </button>
                  </div>
                ) : filteredTeamMembers.length === 0 ? (
                  <div className="py-8 text-center space-y-1.5 bg-[#FFF9F1] border border-dashed border-[#E6D8C7] rounded-2xl px-4">
                    <p className="text-xs font-bold text-[#38271C]">
                      {teamMembers.length === 0
                        ? 'No team members added yet'
                        : 'No team members match this filter'}
                    </p>
                    <p className="text-[11px] text-[#806A56]">
                      {teamMembers.length === 0
                        ? 'Click “Add Team Member” to create a draft or publish your first team member.'
                        : 'Switch tabs above to view Published, Draft, or Archived members.'}
                    </p>
                  </div>
                ) : (
                  <div className="space-y-3">
                    {filteredTeamMembers.map((member) => {
                      const nonArchivedIdx = nonArchivedMembers.findIndex(
                        (m) => m.id === member.id
                      );
                      const isPublished = member.status === 'published';
                      const isArchived = member.status === 'archived';
                      const initials = (member.name || 'TM')
                        .trim()
                        .split(/\s+/)
                        .filter(Boolean)
                        .slice(0, 2)
                        .map((part) => part[0]?.toUpperCase() || '')
                        .join('');

                      return (
                        <div
                          key={member.id}
                          className="p-4 rounded-2xl bg-[#FFF9F1] border border-[#E6D8C7] space-y-3"
                        >
                          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                            <div className="flex items-start gap-3 min-w-0">
                              <div className="w-16 h-16 rounded-2xl overflow-hidden bg-[#EFE3D3] border border-[#D8C7B4] flex items-center justify-center shrink-0">
                                {member.photoUrl && isSafeTeamImageUrl(member.photoUrl) ? (
                                  <img
                                    src={member.photoUrl}
                                    alt={member.altText || member.name}
                                    referrerPolicy="no-referrer"
                                    className="w-full h-full object-cover object-top"
                                  />
                                ) : (
                                  <span className="font-serif font-bold text-sm text-[#493222]">
                                    {initials || 'TM'}
                                  </span>
                                )}
                              </div>

                              <div className="min-w-0 space-y-1">
                                <div className="flex flex-wrap items-center gap-2">
                                  <span className="text-xs sm:text-sm font-bold text-[#38271C] truncate">
                                    {member.name}
                                  </span>
                                  <span
                                    className={`px-2 py-0.5 rounded-lg text-[10px] font-bold uppercase tracking-wide ${
                                      isPublished
                                        ? 'bg-[#EAF2E9] text-[#4A6148] border border-[#668064]/25'
                                        : isArchived
                                        ? 'bg-[#EFE3D3] text-[#806A56] border border-[#D8C7B4]'
                                        : 'bg-amber-50 text-amber-800 border border-amber-200'
                                    }`}
                                  >
                                    {isPublished ? 'Published' : isArchived ? 'Archived' : 'Draft'}
                                  </span>
                                  <span className="text-[10px] font-mono text-[#806A56] tabular-nums">
                                    Order #{member.displayOrder}
                                  </span>
                                </div>
                                <p className="text-[11px] font-semibold text-[#493222] truncate">
                                  {member.role}
                                </p>
                                {member.bio && (
                                  <p className="text-[11px] text-[#806A56] line-clamp-2">
                                    {member.bio}
                                  </p>
                                )}
                              </div>
                            </div>

                            {/* Action Controls */}
                            <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                              {!isArchived && (
                                <>
                                  <button
                                    type="button"
                                    onClick={() => void handleMoveMemberOrder(member.id, -1)}
                                    disabled={isTeamMutating || nonArchivedIdx <= 0}
                                    aria-label={`Move ${member.name} up`}
                                    title="Move up"
                                    className="p-1.5 rounded-lg border border-[#E6D8C7] bg-white text-[#493222] hover:bg-[#EFE3D3] disabled:opacity-35 cursor-pointer disabled:cursor-not-allowed"
                                  >
                                    <ArrowUp className="w-3.5 h-3.5" />
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => void handleMoveMemberOrder(member.id, 1)}
                                    disabled={
                                      isTeamMutating ||
                                      nonArchivedIdx < 0 ||
                                      nonArchivedIdx >= nonArchivedMembers.length - 1
                                    }
                                    aria-label={`Move ${member.name} down`}
                                    title="Move down"
                                    className="p-1.5 rounded-lg border border-[#E6D8C7] bg-white text-[#493222] hover:bg-[#EFE3D3] disabled:opacity-35 cursor-pointer disabled:cursor-not-allowed"
                                  >
                                    <ArrowDown className="w-3.5 h-3.5" />
                                  </button>
                                </>
                              )}

                              <button
                                type="button"
                                onClick={() => openEditMemberEditor(member)}
                                disabled={isTeamMutating}
                                className="px-2.5 py-1.5 rounded-xl bg-white hover:bg-[#EFE3D3] border border-[#E6D8C7] text-[11px] font-bold text-[#38271C] inline-flex items-center gap-1 cursor-pointer disabled:opacity-45"
                              >
                                <Pencil className="w-3 h-3" />
                                <span>Edit</span>
                              </button>

                              {isPublished ? (
                                <button
                                  type="button"
                                  onClick={() => void handleToggleMemberStatus(member, 'draft')}
                                  disabled={isTeamMutating}
                                  className="px-2.5 py-1.5 rounded-xl bg-white hover:bg-amber-50 border border-[#E6D8C7] text-[11px] font-bold text-[#493222] inline-flex items-center gap-1 cursor-pointer disabled:opacity-45"
                                >
                                  <EyeOff className="w-3 h-3" />
                                  <span>Unpublish</span>
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  onClick={() => void handleToggleMemberStatus(member, 'published')}
                                  disabled={isTeamMutating}
                                  className="px-2.5 py-1.5 rounded-xl bg-[#EAF2E9] hover:bg-[#DCE9DA] border border-[#668064]/30 text-[11px] font-bold text-[#3F573D] inline-flex items-center gap-1 cursor-pointer disabled:opacity-45"
                                >
                                  <Eye className="w-3 h-3" />
                                  <span>{isArchived ? 'Restore & Publish' : 'Publish'}</span>
                                </button>
                              )}

                              {!isArchived && (
                                <button
                                  type="button"
                                  onClick={() => setConfirmArchiveMemberId(member.id)}
                                  disabled={isTeamMutating}
                                  aria-label={`Archive ${member.name}`}
                                  className="px-2.5 py-1.5 rounded-xl bg-white hover:bg-[#FDE8E4] border border-[#E6D8C7] text-[11px] font-bold text-[#C84B31] inline-flex items-center gap-1 cursor-pointer disabled:opacity-45"
                                >
                                  <Archive className="w-3 h-3" />
                                  <span>Archive</span>
                                </button>
                              )}
                            </div>
                          </div>

                          {confirmArchiveMemberId === member.id && (
                            <div className="p-3 rounded-xl bg-[#FDE8E4] border border-[#C84B31]/30 flex flex-wrap items-center justify-between gap-2 text-xs text-[#A73B24]">
                              <span>
                                Archive <strong>{member.name}</strong>? They will be hidden from students immediately while keeping the admin record intact.
                              </span>
                              <div className="flex items-center gap-2 shrink-0">
                                <button
                                  type="button"
                                  onClick={() => setConfirmArchiveMemberId(null)}
                                  disabled={isTeamMutating}
                                  className="px-3 py-1 rounded-lg bg-white border border-[#E6D8C7] text-[#38271C] font-bold cursor-pointer"
                                >
                                  Cancel
                                </button>
                                <button
                                  type="button"
                                  onClick={() => void handleConfirmArchiveMember(member)}
                                  disabled={isTeamMutating}
                                  className="px-3 py-1 rounded-lg bg-[#C84B31] text-white font-bold cursor-pointer disabled:opacity-50"
                                >
                                  {isTeamMutating ? 'Archiving...' : 'Confirm Archive'}
                                </button>
                              </div>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
        </div>
      )}

      <TeamMemberImageModal
        isOpen={isUploadModalOpen}
        memberName={memberForm.name || 'Team Member'}
        onClose={() => setIsUploadModalOpen(false)}
        onUploaded={(secureUrl, stats) => {
          const targetName = memberForm.name.trim() || 'Team Member';
          setMemberForm((f) => ({ ...f, photoUrl: secureUrl }));
          setTeamPhotoNotice(
            `Portrait for ${targetName} compressed to .webp (${Math.max(
              1,
              Math.round(stats.bytes / 1024)
            )} KB) and attached—click "Save as Draft" or "Save & Publish" to commit.`
          );
          setIsUploadModalOpen(false);
        }}
      />
    </section>
  );
};
