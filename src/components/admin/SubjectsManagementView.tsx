import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  BookOpen,
  Check,
  CheckCircle2,
  ChevronRight,
  Clock,
  Copy,
  Eye,
  EyeOff,
  KeyRound,
  Layers,
  Lock,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldAlert,
  Trash2,
  User,
  Users,
  UserX,
  X,
} from 'lucide-react';
import {
  AcademicClass,
  AcademicSection,
  AdminUser,
  SubjectConfig,
  SubjectInvitation,
  SubjectTeacherAssignment,
} from '../../data/adminData';
import {
  createSectionOffering,
  subscribeToAcademicClasses,
  subscribeToAcademicSections,
} from '../../lib/academicStructureService';
import { normalizeAcademicKey } from '../../lib/academicStructurePolicy';
import {
  SubjectRevocationHistoryItem,
  getSubjectRevocationHistory,
  revokeSubjectTeacher,
  subscribeToAllSubjectAssignments,
  subscribeToCurriculumSubjects,
} from '../../lib/subjectService';
import {
  SubjectDeletionAuditResponse,
  auditSubjectDeletion,
  executePermanentSubjectDeletion,
  getAdminReauthCapabilities,
} from '../../lib/academicDeletionService';
import {
  generateTeacherInvitation,
  revokeTeacherInvitation,
  subscribeToSubjectInvitations,
} from '../../lib/teacherInvitationService';
import {
  ReconciledSubjectConfig,
  RevokedTeacherCandidate,
  buildRevokedCandidatesForSubject,
  buildTeacherWorkloadSummaries,
  computeEffectiveInvitationStatus,
  evaluateSubjectActiveTeacherConflict,
  formatTeacherClassSectionBadge,
  isStandardInvitationCode,
  reconcileSubjectsWithActiveAssignments,
} from '../../lib/multiSubjectTeachingPolicy';
import { ReactivateTeacherModal } from './ReactivateTeacherModal';

interface SubjectsManagementViewProps {
  users?: AdminUser[];
  adminEmail?: string;
  onNavigateToClasses?: () => void;
  onNavigateToTeacherAssignments?: (subjectId?: string) => void;
}

function normalizeClassMatch(val?: string | null): string {
  return String(val || '')
    .trim()
    .toLowerCase()
    .replace(/[\s\-—–_·]+/g, ' ');
}

function doesSubjectBelongToSection(
  subject: SubjectConfig,
  section: AcademicSection,
  parentClass: AcademicClass
): boolean {
  if (subject.sectionId && subject.sectionId === section.id) return true;
  if (subject.sectionId && normalizeAcademicKey(subject.sectionId) === normalizeAcademicKey(section.id)) return true;
  if (subject.sectionName && normalizeAcademicKey(subject.sectionName) === normalizeAcademicKey(section.name)) {
    if (subject.classId && (subject.classId === parentClass.id || normalizeAcademicKey(subject.classId) === normalizeAcademicKey(parentClass.id))) return true;
    if (subject.className && (normalizeAcademicKey(subject.className) === normalizeAcademicKey(parentClass.name) || (parentClass.fullName && normalizeAcademicKey(subject.className) === normalizeAcademicKey(parentClass.fullName)))) return true;
  }
  const subjAssigned = normalizeClassMatch(subject.assignedClass);
  if (!subjAssigned) return false;
  const shortSec = section.name.replace(/^(?:section|sec)[\s\-_]+/i, '').trim();
  const candidates = [
    normalizeClassMatch(section.label),
    normalizeClassMatch(`${parentClass.name} ${section.name}`),
    shortSec ? normalizeClassMatch(`${parentClass.name} ${shortSec}`) : '',
    normalizeClassMatch(`${parentClass.name} section ${section.name}`),
    normalizeClassMatch(`${parentClass.name} sec ${section.name}`),
    parentClass.fullName ? normalizeClassMatch(`${parentClass.fullName} ${section.name}`) : '',
    parentClass.fullName && shortSec ? normalizeClassMatch(`${parentClass.fullName} ${shortSec}`) : '',
    parentClass.fullName ? normalizeClassMatch(`${parentClass.fullName} section ${section.name}`) : '',
    parentClass.fullName ? normalizeClassMatch(`${parentClass.fullName} sec ${section.name}`) : '',
    normalizeClassMatch(
      formatTeacherClassSectionBadge({ className: parentClass.name, sectionName: section.name })
    ),
  ].filter(Boolean);
  return candidates.includes(subjAssigned);
}

export const SubjectsManagementView: React.FC<SubjectsManagementViewProps> = ({
  adminEmail = 'hasnainbuilds724656@gmail.com',
  onNavigateToClasses,
}) => {
  const [classes, setClasses] = useState<AcademicClass[]>([]);
  const [sections, setSections] = useState<AcademicSection[]>([]);
  const [subjects, setSubjects] = useState<SubjectConfig[]>([]);
  const [allAssignments, setAllAssignments] = useState<SubjectTeacherAssignment[]>([]);
  const [invitations, setInvitations] = useState<SubjectInvitation[]>([]);

  // 3-Level Drill-Down Navigation: Classes -> Sections -> Section Subjects + Faculty Summary mode
  const [selectedClassId, setSelectedClassId] = useState<string | null>(null);
  const [selectedSectionId, setSelectedSectionId] = useState<string | null>(null);
  const [showFacultySummary, setShowFacultySummary] = useState(false);
  const [searchTerm, setSearchTerm] = useState('');

  // Status feedback
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(
    null
  );

  // Create Subject Modal (Direct creation inside selected Section)
  const [showAddModal, setShowAddModal] = useState(false);
  const [newName, setNewName] = useState('');
  const [newCode, setNewCode] = useState('');
  const [newCreditHours, setNewCreditHours] = useState(3);
  const [newDescription, setNewDescription] = useState('');
  const [isSavingSubject, setIsSavingSubject] = useState(false);
  const [formError, setFormError] = useState('');

  // Manual Unique Invitation Code Modal
  const [inviteModalSubject, setInviteModalSubject] = useState<SubjectConfig | null>(null);
  const [activeInvitation, setActiveInvitation] = useState<SubjectInvitation | null>(null);
  const [freshPassword, setFreshPassword] = useState<string | null>(null);
  const [isGeneratingInvite, setIsGeneratingInvite] = useState(false);
  const [isRevokingInvite, setIsRevokingInvite] = useState(false);
  const [inviteError, setInviteError] = useState('');
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  // Teacher Revocation, History & Reactivation Modals
  const [revokeTeacherTarget, setRevokeTeacherTarget] = useState<SubjectConfig | null>(null);
  const [isRevokingTeacher, setIsRevokingTeacher] = useState(false);
  const [historySubject, setHistorySubject] = useState<SubjectConfig | null>(null);
  const [revocationHistory, setRevocationHistory] = useState<SubjectRevocationHistoryItem[]>([]);
  const [isLoadingHistory, setIsLoadingHistory] = useState(false);
  const [reactivateModalState, setReactivateModalState] = useState<{
    subject: SubjectConfig;
    candidates: RevokedTeacherCandidate[];
    initialCandidate?: RevokedTeacherCandidate | null;
  } | null>(null);

  // Permanent Deletion Security Gate Modal
  const [subjectToDelete, setSubjectToDelete] = useState<SubjectConfig | null>(null);
  const [deleteAudit, setDeleteAudit] = useState<SubjectDeletionAuditResponse | null>(null);
  const [isAuditingDelete, setIsAuditingDelete] = useState(false);
  const [deleteConfirmInput, setDeleteConfirmInput] = useState('');
  const [deleteAdminPassword, setDeleteAdminPassword] = useState('');
  const [showDeletePassword, setShowDeletePassword] = useState(false);
  const [deleteError, setDeleteError] = useState('');
  const [isDeletingSubject, setIsDeletingSubject] = useState(false);

  useEffect(() => {
    const unsubClasses = subscribeToAcademicClasses((list) => {
      setClasses(list.filter((c) => c.status !== 'Archived'));
    });
    const unsubSections = subscribeToAcademicSections((list) => {
      setSections(list.filter((s) => s.status !== 'Archived'));
    });
    const unsubSubjects = subscribeToCurriculumSubjects((list) => {
      setSubjects(list.filter((s) => !s.isArchived && s.offeringStatus !== 'archived'));
    });
    const unsubAllAssignments = subscribeToAllSubjectAssignments((list) => {
      setAllAssignments(list);
    });
    const unsubInvitations = subscribeToSubjectInvitations((list) => {
      setInvitations(list);
    });

    return () => {
      unsubClasses();
      unsubSections();
      unsubSubjects();
      unsubAllAssignments();
      unsubInvitations();
    };
  }, []);

  const selectedClass = useMemo(
    () => classes.find((c) => c.id === selectedClassId) || null,
    [classes, selectedClassId]
  );

  const selectedSection = useMemo(
    () => sections.find((s) => s.id === selectedSectionId) || null,
    [sections, selectedSectionId]
  );

  // Reset navigation safely if parent class or section was removed
  useEffect(() => {
    if (selectedClassId && classes.length > 0 && !classes.some((c) => c.id === selectedClassId)) {
      setSelectedClassId(null);
      setSelectedSectionId(null);
    }
  }, [classes, selectedClassId]);

  useEffect(() => {
    if (
      selectedSectionId &&
      sections.length > 0 &&
      !sections.some((s) => s.id === selectedSectionId)
    ) {
      setSelectedSectionId(null);
    }
  }, [sections, selectedSectionId]);

  const sectionsByClassId = useMemo(() => {
    const map = new Map<string, AcademicSection[]>();
    for (const cls of classes) {
      const clsKey = normalizeAcademicKey(cls.id);
      const nameKey = normalizeAcademicKey(cls.name);
      const fullKey = cls.fullName ? normalizeAcademicKey(cls.fullName) : '';

      const matched = sections.filter((sec) => {
        if (sec.classId === cls.id) return true;
        const secClassKey = normalizeAcademicKey(sec.classId);
        if (secClassKey && (secClassKey === clsKey || secClassKey === nameKey || (fullKey && secClassKey === fullKey))) {
          return true;
        }
        if (sec.className) {
          const secNameKey = normalizeAcademicKey(sec.className);
          if (secNameKey === nameKey || (fullKey && secNameKey === fullKey) || secNameKey === clsKey) {
            return true;
          }
        }
        return false;
      });
      matched.sort((a, b) => a.name.localeCompare(b.name));
      map.set(cls.id, matched);
    }
    return map;
  }, [classes, sections]);

  const activeAssignments = useMemo(
    () => allAssignments.filter((a) => a.status === 'active'),
    [allAssignments]
  );

  const reconciledSubjects = useMemo<ReconciledSubjectConfig[]>(
    () => reconcileSubjectsWithActiveAssignments(subjects, activeAssignments),
    [subjects, activeAssignments]
  );

  const teacherSummaries = useMemo(
    () => buildTeacherWorkloadSummaries(subjects, activeAssignments),
    [subjects, activeAssignments]
  );

  const filteredTeacherSummaries = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    if (!q) return teacherSummaries;
    return teacherSummaries.filter(
      (t) =>
        t.teacherName.toLowerCase().includes(q) ||
        t.teacherEmail.toLowerCase().includes(q) ||
        t.subjects.some(
          (s) =>
            s.subjectName.toLowerCase().includes(q) ||
            s.subjectCode.toLowerCase().includes(q) ||
            s.assignedClass.toLowerCase().includes(q)
        )
    );
  }, [teacherSummaries, searchTerm]);

  const getSubjectsForSection = (section: AcademicSection, parentClass: AcademicClass) =>
    reconciledSubjects.filter((s) => doesSubjectBelongToSection(s, section, parentClass));

  const getActiveInviteForSubject = (subjectId: string): SubjectInvitation | null => {
    const matches = invitations
      .filter((inv) => inv.subjectId === subjectId)
      .filter((inv) => {
        const eff = computeEffectiveInvitationStatus(inv);
        return (
          eff === 'active' ||
          eff === 'available' ||
          eff === 'reserved' ||
          eff === 'registration_pending_verification'
        );
      })
      .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
    return matches[0] || null;
  };

  const filteredClasses = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    if (!q) return classes;
    return classes.filter(
      (c) =>
        c.name.toLowerCase().includes(q) ||
        (c.fullName || '').toLowerCase().includes(q) ||
        (c.classCode || '').toLowerCase().includes(q) ||
        (c.academicSession || '').toLowerCase().includes(q)
    );
  }, [classes, searchTerm]);

  const currentClassSections = useMemo(() => {
    if (!selectedClass) return [];
    const list = sectionsByClassId.get(selectedClass.id) || [];
    const q = searchTerm.trim().toLowerCase();
    if (!q) return list;
    return list.filter(
      (s) =>
        s.name.toLowerCase().includes(q) ||
        (s.label || '').toLowerCase().includes(q) ||
        (s.sectionCode || '').toLowerCase().includes(q)
    );
  }, [selectedClass, sectionsByClassId, searchTerm]);

  const currentSectionSubjects = useMemo(() => {
    if (!selectedClass || !selectedSection) return [];
    const list = getSubjectsForSection(selectedSection, selectedClass);
    const q = searchTerm.trim().toLowerCase();
    if (!q) return list;
    return list.filter(
      (s) =>
        s.name.toLowerCase().includes(q) ||
        s.code.toLowerCase().includes(q) ||
        (s.assignedTeacher || '').toLowerCase().includes(q) ||
        (s.teacherEmail || '').toLowerCase().includes(q) ||
        s.activeAssignments.some(
          (a) =>
            (a.teacherName || '').toLowerCase().includes(q) ||
            (a.teacherEmail || '').toLowerCase().includes(q)
        )
    );
  }, [selectedClass, selectedSection, reconciledSubjects, searchTerm]);

  const selectedSectionBadge =
    selectedClass && selectedSection
      ? formatTeacherClassSectionBadge({
          className: selectedClass.name,
          sectionName: selectedSection.name,
        })
      : '';

  const showBanner = (type: 'success' | 'error', message: string) => {
    setFeedback({ type, message });
    window.setTimeout(() => {
      setFeedback((curr) => (curr?.message === message ? null : curr));
    }, 5000);
  };

  const copyToClipboard = async (text: string, key: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      window.setTimeout(() => {
        setCopiedKey((curr) => (curr === key ? null : curr));
      }, 2000);
    } catch {
      showBanner('error', 'Unable to copy to clipboard automatically.');
    }
  };

  // --- Create Subject Inside Selected Section ---
  const openCreateSubjectModal = () => {
    setNewName('');
    setNewCode('');
    setNewCreditHours(3);
    setNewDescription('');
    setFormError('');
    setShowAddModal(true);
  };

  const handleCreateSubject = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedClass || !selectedSection) return;
    setFormError('');

    if (!newName.trim() || !newCode.trim()) {
      setFormError('Both subject name and course code are required.');
      return;
    }

    setIsSavingSubject(true);
    try {
      const res = await createSectionOffering({
        classId: selectedClass.id,
        sectionId: selectedSection.id,
        className: selectedClass.name,
        sectionName: selectedSection.name,
        customName: newName.trim(),
        customCode: newCode.trim().toUpperCase(),
        creditHours: Number(newCreditHours) || 3,
        description: newDescription.trim(),
      });

      if (!res.success) {
        setFormError(res.error || 'Could not create subject in this section.');
        return;
      }

      setShowAddModal(false);
      showBanner(
        'success',
        `Created "${newName.trim()}" (${newCode.trim().toUpperCase()}) inside ${selectedSectionBadge}. Click "Generate Invite Code" when ready to assign a teacher.`
      );
    } finally {
      setIsSavingSubject(false);
    }
  };

  // --- Manual Unique Teacher Invitation Code Generation ---
  const handleGenerateInviteForSubject = async (subject: SubjectConfig) => {
    if (!selectedClass || !selectedSection) return;
    setInviteModalSubject(subject);
    setInviteError('');
    setFreshPassword(null);
    setIsGeneratingInvite(true);

    try {
      const badge = formatTeacherClassSectionBadge({
        className: selectedClass.name,
        sectionName: selectedSection.name,
      });
      const res = await generateTeacherInvitation({
        subjectId: subject.id,
        adminEmail,
        subjectName: subject.name,
        subjectCode: subject.code,
        creditHours: subject.creditHours,
        assignedClass: subject.assignedClass || badge,
        classId: selectedClass.id,
        className: selectedClass.name,
        sectionId: selectedSection.id,
        sectionName: selectedSection.name,
        revokePreviousUnused: true,
      });

      if (!res.success) {
        setInviteError(res.error || 'Failed to generate unique teacher invitation code.');
        return;
      }

      if (res.invitation) {
        setActiveInvitation(res.invitation);
      } else if (res.invitationCode) {
        setActiveInvitation({
          id: res.invitationId || `inv_${Date.now()}`,
          subjectId: subject.id,
          subjectName: subject.name,
          subjectCode: subject.code,
          creditHours: subject.creditHours,
          assignedClass: subject.assignedClass || badge,
          classId: selectedClass.id,
          className: selectedClass.name,
          sectionId: selectedSection.id,
          sectionName: selectedSection.name,
          invitationCode: res.invitationCode,
          invitationPassword: res.invitationPassword,
          status: 'active',
          createdAt: new Date().toISOString(),
          createdBy: adminEmail,
        });
      }
      setFreshPassword(res.invitationPassword || null);
      showBanner('success', `Generated unique teacher invitation code for ${subject.name} (${badge}).`);
    } finally {
      setIsGeneratingInvite(false);
    }
  };

  const openManageInviteModal = (subject: SubjectConfig, existingInvite: SubjectInvitation) => {
    setInviteModalSubject(subject);
    setActiveInvitation(existingInvite);
    setFreshPassword(existingInvite.invitationPassword || null);
    setInviteError('');
  };

  const handleRevokeInvite = async () => {
    if (!activeInvitation) return;
    setIsRevokingInvite(true);
    setInviteError('');
    try {
      const res = await revokeTeacherInvitation({
        invitationId: activeInvitation.id,
        adminEmail,
        reason: 'Revoked by Master Admin from Subjects Management',
      });
      if (!res.success) {
        setInviteError(res.error || 'Could not revoke invitation code.');
        return;
      }
      setActiveInvitation(null);
      setFreshPassword(null);
      setInviteModalSubject(null);
      showBanner('success', 'Teacher invitation code revoked.');
    } finally {
      setIsRevokingInvite(false);
    }
  };

  // --- Teacher Revocation & History ---
  const handleConfirmRevokeTeacher = async () => {
    if (!revokeTeacherTarget) return;
    setIsRevokingTeacher(true);
    try {
      const res = await revokeSubjectTeacher({
        subjectId: revokeTeacherTarget.id,
        adminEmail,
      });
      if (!res.success) {
        showBanner('error', res.error || 'Failed to revoke assigned teacher.');
        return;
      }
      const name = revokeTeacherTarget.name;
      setRevokeTeacherTarget(null);
      showBanner('success', `Revoked teacher assignment from "${name}".`);
    } finally {
      setIsRevokingTeacher(false);
    }
  };

  const openHistoryModal = async (subject: SubjectConfig, forceRefresh = false) => {
    setHistorySubject(subject);
    setRevocationHistory([]);
    setIsLoadingHistory(true);
    try {
      const list = await getSubjectRevocationHistory(subject.id, { forceRefresh });
      setRevocationHistory(list);
    } catch {
      setRevocationHistory([]);
    } finally {
      setIsLoadingHistory(false);
    }
  };

  const openReactivateModalWithHistory = async (subject: ReconciledSubjectConfig) => {
    const initialCandidates = buildRevokedCandidatesForSubject(subject, allAssignments, []);
    setReactivateModalState({
      subject,
      candidates: initialCandidates,
      initialCandidate: null,
    });
    try {
      const hist = await getSubjectRevocationHistory(subject.id);
      if (hist.length === 0) return;
      const merged = buildRevokedCandidatesForSubject(subject, allAssignments, hist);
      setReactivateModalState((curr) =>
        curr && curr.subject.id === subject.id ? { ...curr, candidates: merged } : curr
      );
    } catch {
      // Initial assignment-derived candidates remain usable
    }
  };

  // --- Permanent Subject Deletion (Dual Security Gate) ---
  const openDeleteSubjectModal = async (subject: SubjectConfig) => {
    setSubjectToDelete(subject);
    setDeleteAudit(null);
    setDeleteConfirmInput('');
    setDeleteAdminPassword('');
    setShowDeletePassword(false);
    setDeleteError('');
    setIsAuditingDelete(true);

    try {
      const audit = await auditSubjectDeletion(subject.id);
      setDeleteAudit(audit);
    } catch (err: any) {
      setDeleteError(err?.message || 'Unable to inspect linked records before deletion.');
    } finally {
      setIsAuditingDelete(false);
    }
  };

  const closeDeleteSubjectModal = () => {
    if (isDeletingSubject) return;
    setSubjectToDelete(null);
    setDeleteAudit(null);
    setDeleteConfirmInput('');
    setDeleteAdminPassword('');
    setDeleteError('');
  };

  const reauthCapabilities = getAdminReauthCapabilities();

  const handleConfirmDeleteSubject = async (useGoogleReauth = false) => {
    if (!subjectToDelete) return;
    setDeleteError('');

    if (deleteConfirmInput.trim().toLowerCase() !== subjectToDelete.name.trim().toLowerCase()) {
      setDeleteError(`Please type "${subjectToDelete.name}" exactly to confirm.`);
      return;
    }

    if (!useGoogleReauth && !deleteAdminPassword.trim()) {
      setDeleteError('Enter your Master Admin password to verify permanent deletion.');
      return;
    }

    setIsDeletingSubject(true);
    try {
      const result = await executePermanentSubjectDeletion({
        subjectId: subjectToDelete.id,
        confirmName: deleteConfirmInput.trim(),
        adminPassword: deleteAdminPassword,
        useGoogleReauth,
      });

      if (!result.success) {
        setDeleteError(result.error || 'Permanent subject deletion failed.');
        return;
      }

      const deletedName = subjectToDelete.name;
      closeDeleteSubjectModal();
      showBanner(
        'success',
        `Permanently deleted "${deletedName}" and ${result.deletedDocumentsCount} linked record(s).`
      );
    } catch (err: any) {
      setDeleteError(err?.message || 'Verification or deletion failed.');
    } finally {
      setIsDeletingSubject(false);
    }
  };

  return (
    <div className="space-y-5 max-w-6xl mx-auto">
      {/* Header & Contextual Breadcrumb Navigation */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-4 border-b border-[#E6D8C7]">
        <div className="space-y-1 min-w-0">
          {(selectedClass || selectedSection) && (
            <div className="flex flex-wrap items-center gap-2 text-xs font-semibold text-[#806A56]">
              <button
                type="button"
                onClick={() => {
                  setSelectedClassId(null);
                  setSelectedSectionId(null);
                  setSearchTerm('');
                }}
                className="inline-flex items-center gap-1 text-[#493222] hover:underline cursor-pointer whitespace-nowrap"
              >
                <ArrowLeft className="w-3.5 h-3.5" />
                <span>Subjects Management</span>
              </button>

              {selectedClass && (
                <>
                  <span aria-hidden="true">/</span>
                  {selectedSection ? (
                    <button
                      type="button"
                      onClick={() => {
                        setSelectedSectionId(null);
                        setSearchTerm('');
                      }}
                      className="text-[#493222] hover:underline cursor-pointer whitespace-nowrap"
                    >
                      {selectedClass.name}
                    </button>
                  ) : (
                    <span className="text-[#38271C] font-bold">{selectedClass.name}</span>
                  )}
                </>
              )}

              {selectedSection && (
                <>
                  <span aria-hidden="true">/</span>
                  <span className="text-[#38271C] font-bold">{selectedSectionBadge}</span>
                </>
              )}
            </div>
          )}

          <h1 className="text-xl sm:text-2xl font-bold text-[#38271C] tracking-tight">
            {selectedSection
              ? `${selectedSectionBadge} — Subjects`
              : selectedClass
              ? `${selectedClass.name} — Select Section`
              : 'Subjects Management'}
          </h1>

          <p className="text-xs text-[#806A56]">
            {selectedSection ? (
              <>
                Create subjects inside <span className="font-semibold text-[#38271C]">{selectedSectionBadge}</span> and generate unique teacher invitation codes per subject.
              </>
            ) : selectedClass ? (
              <>
                Choose an available section in <span className="font-semibold text-[#38271C]">{selectedClass.name}</span> to create subjects and manage teacher invitation codes.
              </>
            ) : (
              <>
                Select a class to navigate its sections and create section-scoped subjects
                <span className="mx-1.5" aria-hidden="true">·</span>
                <span className="font-mono tabular-nums font-semibold text-[#38271C]">{classes.length}</span>{' '}
                {classes.length === 1 ? 'Class' : 'Classes'}
                <span className="mx-1.5" aria-hidden="true">·</span>
                <span className="font-mono tabular-nums font-semibold text-[#38271C]">{subjects.length}</span>{' '}
                {subjects.length === 1 ? 'Subject' : 'Subjects'}
              </>
            )}
          </p>
        </div>

        <div className="flex items-center gap-2 shrink-0 flex-wrap">
          {!selectedClass && (
            <div className="inline-flex items-center p-1 bg-[#EFE3D3] rounded-xl border border-[#E6D8C7]">
              <button
                type="button"
                onClick={() => setShowFacultySummary(false)}
                className={`min-h-[36px] px-3 py-1.5 rounded-lg text-xs font-bold transition-colors cursor-pointer whitespace-nowrap ${
                  !showFacultySummary
                    ? 'bg-[#493222] text-[#FFF9F1] shadow-2xs'
                    : 'text-[#806A56] hover:text-[#38271C]'
                }`}
              >
                By Class &amp; Section
              </button>
              <button
                type="button"
                onClick={() => setShowFacultySummary(true)}
                className={`min-h-[36px] px-3 py-1.5 rounded-lg text-xs font-bold transition-colors inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap ${
                  showFacultySummary
                    ? 'bg-[#493222] text-[#FFF9F1] shadow-2xs'
                    : 'text-[#806A56] hover:text-[#38271C]'
                }`}
              >
                <Users className="w-3.5 h-3.5" />
                <span>Faculty Summary ({teacherSummaries.length})</span>
              </button>
            </div>
          )}
          {selectedClass && selectedSection && (
            <button
              type="button"
              onClick={openCreateSubjectModal}
              className="min-h-[44px] px-4 py-2.5 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] text-xs font-bold rounded-xl transition-colors flex items-center gap-2 cursor-pointer whitespace-nowrap shrink-0 shadow-xs"
            >
              <Plus className="w-4 h-4" />
              <span>Create Subject</span>
            </button>
          )}
        </div>
      </div>

      {/* Feedback Banner */}
      {feedback && (
        <div
          className={`px-4 py-3 rounded-2xl border text-xs font-semibold flex items-center justify-between gap-3 ${
            feedback.type === 'success'
              ? 'bg-[#EAF2E9] border-[#C5DEC3] text-[#2F4F2E]'
              : 'bg-[#FDE8E4] border-[#F2C0B6] text-[#A73B24]'
          }`}
        >
          <div className="flex items-center gap-2 min-w-0">
            {feedback.type === 'success' ? (
              <CheckCircle2 className="w-4 h-4 shrink-0" />
            ) : (
              <AlertCircle className="w-4 h-4 shrink-0" />
            )}
            <span>{feedback.message}</span>
          </div>
          <button
            type="button"
            onClick={() => setFeedback(null)}
            aria-label="Dismiss message"
            className="p-1 rounded-lg hover:bg-black/5 cursor-pointer shrink-0"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Search Bar */}
      <div className="relative max-w-md">
        <Search className="w-4 h-4 text-[#806A56] absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
        <input
          type="text"
          value={searchTerm}
          onChange={(e) => setSearchTerm(e.target.value)}
          placeholder={
            selectedSection
              ? `Search subjects or teachers in ${selectedSectionBadge}...`
              : selectedClass
              ? `Search sections in ${selectedClass.name}...`
              : showFacultySummary
              ? 'Search teacher name, email, subject, or section...'
              : 'Search classes...'
          }
          className="w-full pl-10 pr-4 py-2.5 min-h-[44px] bg-[#FFF9F1] border border-[#E6D8C7] rounded-xl text-xs text-[#38271C] placeholder:text-[#806A56]/70 focus:outline-none focus:ring-2 focus:ring-[#493222]/25 focus:border-[#493222]"
        />
      </div>

      {/* LEVEL 1: SELECT CLASS OR FACULTY SUMMARY VIEW */}
      {!selectedClass ? (
        showFacultySummary ? (
          filteredTeacherSummaries.length === 0 ? (
            <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl p-10 text-center space-y-3">
              <Users className="w-9 h-9 text-[#806A56]/60 mx-auto" />
              <div className="space-y-1">
                <h2 className="text-base font-bold text-[#38271C]">
                  {teacherSummaries.length === 0 ? 'No Active Faculty Assignments Yet' : 'No Matching Teachers'}
                </h2>
                <p className="text-xs text-[#806A56] max-w-md mx-auto">
                  {teacherSummaries.length === 0
                    ? 'Once teachers claim subject invitations across any class and section, their complete multi-subject teaching load appears here.'
                    : 'No teacher or managed subject matched your search query.'}
                </p>
              </div>
            </div>
          ) : (
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              {filteredTeacherSummaries.map((teacher) => (
                <div
                  key={teacher.teacherKey}
                  className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl p-5 space-y-4"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex items-center gap-3 min-w-0">
                      <div className="w-10 h-10 rounded-xl bg-[#493222] text-[#FFF9F1] flex items-center justify-center font-bold text-sm shrink-0">
                        {teacher.teacherName.charAt(0).toUpperCase()}
                      </div>
                      <div className="min-w-0">
                        <h2 className="text-sm font-bold text-[#38271C] truncate">{teacher.teacherName}</h2>
                        {teacher.teacherEmail && (
                          <p className="text-[11px] font-mono text-[#806A56] truncate">{teacher.teacherEmail}</p>
                        )}
                      </div>
                    </div>
                    <span className="px-2.5 py-1 rounded-lg bg-[#EAF2E9] border border-[#C5DEC3] text-[#2F4F2E] text-[11px] font-bold whitespace-nowrap shrink-0">
                      {teacher.subjectCount} {teacher.subjectCount === 1 ? 'Subject' : 'Subjects'}
                    </span>
                  </div>

                  <div className="space-y-2 pt-2 border-t border-[#E6D8C7]/80">
                    {teacher.subjects.map((item) => {
                      const matchedSubj = reconciledSubjects.find((s) => s.id === item.subjectId);
                      const matchedClass = classes.find(
                        (c) =>
                          (item.classId && c.id === item.classId) ||
                          (matchedSubj?.classId && c.id === matchedSubj.classId) ||
                          normalizeClassMatch(c.name) === normalizeClassMatch(item.className)
                      );
                      const matchedSec = matchedClass
                        ? (sectionsByClassId.get(matchedClass.id) || []).find(
                            (sec) =>
                              (item.sectionId && sec.id === item.sectionId) ||
                              (matchedSubj?.sectionId && sec.id === matchedSubj.sectionId) ||
                              (matchedSubj ? doesSubjectBelongToSection(matchedSubj, sec, matchedClass) : false)
                          )
                        : undefined;

                      return (
                        <button
                          key={`${teacher.teacherKey}_${item.subjectId}`}
                          type="button"
                          onClick={() => {
                            if (matchedClass && matchedSec) {
                              setShowFacultySummary(false);
                              setSelectedClassId(matchedClass.id);
                              setSelectedSectionId(matchedSec.id);
                              setSearchTerm('');
                            }
                          }}
                          disabled={!matchedClass || !matchedSec}
                          className="w-full text-left px-3.5 py-2.5 rounded-xl bg-white border border-[#E6D8C7] hover:border-[#493222] transition-colors flex items-center justify-between gap-3 cursor-pointer disabled:cursor-default disabled:hover:border-[#E6D8C7]"
                        >
                          <div className="min-w-0">
                            <div className="flex items-center gap-2 flex-wrap">
                              {item.subjectCode && (
                                <span className="font-mono text-[11px] font-bold text-[#493222]">
                                  {item.subjectCode}
                                </span>
                              )}
                              <span className="text-xs font-bold text-[#38271C] truncate">
                                {item.subjectName}
                              </span>
                            </div>
                            <span className="inline-block mt-1 px-2 py-0.5 rounded bg-[#EFE3D3] text-[#493222] text-[10px] font-bold">
                              {formatTeacherClassSectionBadge({
                                assignedClass: item.assignedClass,
                                className: item.className,
                                sectionName: item.sectionName,
                              })}
                            </span>
                          </div>
                          {matchedClass && matchedSec && (
                            <ChevronRight className="w-4 h-4 text-[#806A56] shrink-0" />
                          )}
                        </button>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>
          )
        ) : filteredClasses.length === 0 ? (
          <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl p-10 text-center space-y-3">
            <Layers className="w-9 h-9 text-[#806A56]/60 mx-auto" />
            <div className="space-y-1">
              <h2 className="text-base font-bold text-[#38271C]">
                {classes.length === 0 ? 'No Classes Available Yet' : 'No Matching Classes'}
              </h2>
              <p className="text-xs text-[#806A56] max-w-md mx-auto">
                {classes.length === 0
                  ? 'Create a class and its sections in Classes & Sections first. They will appear here automatically so you can create subjects inside each section.'
                  : 'No class matched your search query.'}
              </p>
            </div>
            {classes.length === 0 && onNavigateToClasses && (
              <div className="pt-2">
                <button
                  type="button"
                  onClick={onNavigateToClasses}
                  className="min-h-[44px] px-5 py-2.5 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] text-xs font-bold rounded-xl transition-colors cursor-pointer"
                >
                  Open Classes &amp; Sections
                </button>
              </div>
            )}
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
            {filteredClasses.map((cls) => {
              const childSections = sectionsByClassId.get(cls.id) || [];
              const classSubjects = reconciledSubjects.filter(
                (s) =>
                  s.classId === cls.id ||
                  normalizeAcademicKey(s.classId) === normalizeAcademicKey(cls.id) ||
                  (s.className && normalizeAcademicKey(s.className) === normalizeAcademicKey(cls.name)) ||
                  (cls.fullName && s.className && normalizeAcademicKey(s.className) === normalizeAcademicKey(cls.fullName)) ||
                  (s.assignedClass && normalizeClassMatch(s.assignedClass) === normalizeClassMatch(cls.name)) ||
                  (cls.fullName && s.assignedClass && normalizeClassMatch(s.assignedClass) === normalizeClassMatch(cls.fullName)) ||
                  childSections.some((sec) => doesSubjectBelongToSection(s, sec, cls))
              );
              const classSubjectsCount = Math.max(
                classSubjects.length,
                childSections.reduce((acc, sec) => acc + getSubjectsForSection(sec, cls).length, 0)
              );

              return (
                <button
                  key={cls.id}
                  type="button"
                  onClick={() => {
                    setSelectedClassId(cls.id);
                    setSelectedSectionId(null);
                    setSearchTerm('');
                  }}
                  className="group text-left bg-[#FFF9F1] border border-[#E6D8C7] hover:border-[#493222] rounded-2xl p-5 flex flex-col justify-between gap-4 transition-colors cursor-pointer"
                >
                  <div className="space-y-2">
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <h2 className="text-base font-bold text-[#38271C] group-hover:text-[#493222] truncate">
                          {cls.name}
                        </h2>
                        {cls.fullName && cls.fullName !== cls.name && (
                          <p className="text-xs text-[#806A56] truncate mt-0.5">{cls.fullName}</p>
                        )}
                      </div>
                      <ChevronRight className="w-4 h-4 text-[#806A56] group-hover:text-[#493222] group-hover:translate-x-0.5 transition-transform shrink-0 mt-1" />
                    </div>

                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-[#806A56]">
                      <span className="font-mono tabular-nums font-semibold text-[#38271C]">
                        {childSections.length} {childSections.length === 1 ? 'Section' : 'Sections'}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono tabular-nums font-semibold text-[#38271C]">
                        {classSubjectsCount} {classSubjectsCount === 1 ? 'Subject' : 'Subjects'}
                      </span>
                      {cls.academicSession && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span>{cls.academicSession}</span>
                        </>
                      )}
                    </div>
                  </div>

                  <div className="pt-3 border-t border-[#E6D8C7]/80 flex items-center justify-between text-xs font-bold text-[#493222]">
                    <span>Select Section</span>
                    <span className="text-[11px] font-medium text-[#806A56]">
                      {childSections.length > 0
                        ? childSections.map((s) => s.name).slice(0, 4).join(', ')
                        : 'No sections yet'}
                    </span>
                  </div>
                </button>
              );
            })}
          </div>
        )
      ) : !selectedSection ? (
        /* LEVEL 2: SELECT SECTION INSIDE CLASS */
        currentClassSections.length === 0 ? (
          <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl p-10 text-center space-y-3">
            <Layers className="w-9 h-9 text-[#806A56]/60 mx-auto" />
            <div className="space-y-1">
              <h2 className="text-base font-bold text-[#38271C]">
                No Sections Inside {selectedClass.name}
              </h2>
              <p className="text-xs text-[#806A56] max-w-md mx-auto">
                Add sections to {selectedClass.name} on the Classes &amp; Sections page, then return
                here to create subjects and teacher invitation codes for each section.
              </p>
            </div>
            {onNavigateToClasses && (
              <div className="pt-2">
                <button
                  type="button"
                  onClick={onNavigateToClasses}
                  className="min-h-[44px] px-5 py-2.5 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] text-xs font-bold rounded-xl transition-colors cursor-pointer"
                >
                  Add Sections in Classes &amp; Sections
                </button>
              </div>
            )}
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
            {currentClassSections.map((sec) => {
              const secSubjects = getSubjectsForSection(sec, selectedClass);
              const assignedCount = secSubjects.filter((s) => s.isAssigned).length;
              const badge = formatTeacherClassSectionBadge({
                className: selectedClass.name,
                sectionName: sec.name,
              });

              return (
                <button
                  key={sec.id}
                  type="button"
                  onClick={() => {
                    setSelectedSectionId(sec.id);
                    setSearchTerm('');
                  }}
                  className="group text-left bg-[#FFF9F1] border border-[#E6D8C7] hover:border-[#493222] rounded-2xl p-5 flex flex-col justify-between gap-4 transition-colors cursor-pointer"
                >
                  <div className="space-y-2">
                    <div className="flex items-start justify-between gap-3">
                      <div>
                        <h2 className="text-base font-bold text-[#38271C] group-hover:text-[#493222]">
                          {badge}
                        </h2>
                        <p className="text-xs text-[#806A56] mt-0.5">Section {sec.name}</p>
                      </div>
                      <ChevronRight className="w-4 h-4 text-[#806A56] group-hover:text-[#493222] group-hover:translate-x-0.5 transition-transform shrink-0 mt-1" />
                    </div>

                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-[#806A56]">
                      <span className="font-mono tabular-nums font-semibold text-[#38271C]">
                        {secSubjects.length} {secSubjects.length === 1 ? 'Subject' : 'Subjects'}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono tabular-nums text-[#668064] font-semibold">
                        {assignedCount} Assigned
                      </span>
                    </div>
                  </div>

                  <div className="pt-3 border-t border-[#E6D8C7]/80 flex items-center justify-between text-xs font-bold text-[#493222]">
                    <span>Manage Section Subjects</span>
                    <BookOpen className="w-4 h-4 text-[#806A56] group-hover:text-[#493222]" />
                  </div>
                </button>
              );
            })}
          </div>
        )
      ) : (
        /* LEVEL 3: SUBJECTS INSIDE SELECTED SECTION + MANUAL UNIQUE INVITE CODES */
        currentSectionSubjects.length === 0 ? (
          <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl p-10 text-center space-y-3">
            <BookOpen className="w-9 h-9 text-[#806A56]/60 mx-auto" />
            <div className="space-y-1">
              <h2 className="text-base font-bold text-[#38271C]">
                No Subjects in {selectedSectionBadge} Yet
              </h2>
              <p className="text-xs text-[#806A56] max-w-md mx-auto">
                Create the first subject for {selectedSectionBadge}. Each subject gets its own
                unique teacher invitation code bound strictly to this class and section.
              </p>
            </div>
            <div className="pt-2">
              <button
                type="button"
                onClick={openCreateSubjectModal}
                className="min-h-[44px] px-5 py-2.5 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] text-xs font-bold rounded-xl transition-colors inline-flex items-center gap-2 cursor-pointer"
              >
                <Plus className="w-4 h-4" />
                <span>Create First Subject</span>
              </button>
            </div>
          </div>
        ) : (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            {currentSectionSubjects.map((subj) => {
              const activeInv = getActiveInviteForSubject(subj.id);
              const isAssigned = subj.isAssigned;
              const revokedCandidates = buildRevokedCandidatesForSubject(
                subj,
                allAssignments,
                []
              );

              return (
                <div
                  key={subj.id}
                  className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl p-5 flex flex-col justify-between gap-4"
                >
                  <div className="space-y-2.5">
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-[#806A56]">
                          <span className="font-mono font-bold text-[#493222]">{subj.code}</span>
                          <span aria-hidden="true">·</span>
                          <span className="font-semibold text-[#38271C]">{selectedSectionBadge}</span>
                          <span aria-hidden="true">·</span>
                          <span className="font-mono tabular-nums">{subj.creditHours} Cr. Hrs</span>
                        </div>
                        <h3 className="text-base font-bold text-[#38271C] mt-1">{subj.name}</h3>
                        {subj.description && (
                          <p className="text-xs text-[#806A56] mt-1 line-clamp-2">{subj.description}</p>
                        )}
                      </div>

                      <button
                        type="button"
                        onClick={() => openDeleteSubjectModal(subj)}
                        aria-label={`Delete ${subj.name}`}
                        title="Permanently delete subject"
                        className="min-w-[36px] min-h-[36px] flex items-center justify-center rounded-lg border border-[#F2C0B6] bg-[#FDE8E4]/70 hover:bg-[#FDE8E4] text-[#C84B31] transition-colors cursor-pointer shrink-0"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>

                    {/* Teacher Assignment Status Line */}
                    <div className="pt-2 border-t border-[#E6D8C7]/70 flex items-start justify-between gap-2 text-xs">
                      <div className="flex items-start gap-2 min-w-0">
                        <User className="w-3.5 h-3.5 text-[#806A56] shrink-0 mt-0.5" />
                        {isAssigned ? (
                          <div className="min-w-0 space-y-1">
                            <div className="flex items-center gap-1.5 flex-wrap">
                              <span className="text-[#2F4F2E] font-semibold truncate">
                                {subj.assignedTeacher}
                              </span>
                              {subj.primaryTeacherSubjectCount > 1 && (
                                <span className="px-1.5 py-0.5 rounded bg-[#EAF2E9] border border-[#C5DEC3] text-[#2F4F2E] text-[10px] font-bold whitespace-nowrap">
                                  Manages {subj.primaryTeacherSubjectCount} subjects
                                </span>
                              )}
                            </div>
                            {subj.teacherEmail && (
                              <p className="text-[11px] font-mono text-[#806A56] truncate">
                                {subj.teacherEmail}
                              </p>
                            )}
                            {subj.activeAssignments.length > 1 && (
                              <p className="text-[10px] text-[#806A56]">
                                +{subj.activeAssignments.length - 1} co-assigned{' '}
                                {subj.activeAssignments.length - 1 === 1 ? 'instructor' : 'instructors'}
                              </p>
                            )}
                          </div>
                        ) : (
                          <div className="min-w-0 space-y-0.5">
                            <span className="text-[#806A56] font-medium block">
                              Unassigned — awaiting teacher
                            </span>
                            {revokedCandidates.length > 0 && (
                              <span className="text-[11px] text-[#806A56] block">
                                Previously taught by{' '}
                                <span className="font-mono tabular-nums font-semibold text-[#493222]">
                                  {revokedCandidates.length}
                                </span>{' '}
                                revoked {revokedCandidates.length === 1 ? 'instructor' : 'instructors'}
                              </span>
                            )}
                          </div>
                        )}
                      </div>

                      <div className="flex items-center gap-1.5 shrink-0">
                        <button
                          type="button"
                          onClick={() => openHistoryModal(subj)}
                          title="Teacher assignment history"
                          className="p-1.5 rounded-lg text-[#806A56] hover:text-[#38271C] hover:bg-[#EFE3D3] cursor-pointer"
                        >
                          <Clock className="w-3.5 h-3.5" />
                        </button>
                        {isAssigned && (
                          <button
                            type="button"
                            onClick={() => setRevokeTeacherTarget(subj)}
                            title="Revoke teacher from this subject"
                            className="px-2.5 py-1 rounded-lg border border-[#F2C0B6] bg-[#FDE8E4]/70 hover:bg-[#FDE8E4] text-[#C84B31] text-[11px] font-bold inline-flex items-center gap-1 cursor-pointer whitespace-nowrap"
                          >
                            <UserX className="w-3 h-3" />
                            <span>Revoke</span>
                          </button>
                        )}
                      </div>
                    </div>

                    {/* Active Unique Invitation Code Strip (when generated) */}
                    {activeInv && (
                      <div className="px-3.5 py-2.5 bg-white border border-[#E6D8C7] rounded-xl flex items-center justify-between gap-2">
                        <div className="min-w-0">
                          <span className="text-[10px] font-bold uppercase tracking-wider text-[#806A56] block">
                            Unique Teacher Invite Code
                          </span>
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <span className="font-mono text-xs font-bold text-[#493222] tracking-wide">
                              {activeInv.invitationCode}
                            </span>
                            {activeInv.status !== 'claimed' &&
                              !isStandardInvitationCode(activeInv.invitationCode) && (
                                <span className="px-1.5 py-0.5 rounded bg-amber-100 text-amber-900 border border-amber-300 text-[9px] font-bold">
                                  Legacy — Regenerate
                                </span>
                              )}
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => copyToClipboard(activeInv.invitationCode, `code_${subj.id}`)}
                          className="min-h-[34px] px-2.5 py-1 rounded-lg border border-[#E6D8C7] bg-[#FFF9F1] hover:bg-[#EFE3D3] text-[#38271C] text-[11px] font-bold inline-flex items-center gap-1 cursor-pointer whitespace-nowrap shrink-0"
                        >
                          {copiedKey === `code_${subj.id}` ? (
                            <>
                              <Check className="w-3.5 h-3.5 text-[#668064]" />
                              <span>Copied</span>
                            </>
                          ) : (
                            <>
                              <Copy className="w-3.5 h-3.5" />
                              <span>Copy</span>
                            </>
                          )}
                        </button>
                      </div>
                    )}
                  </div>

                  {/* Action Footer: Manual Generate Code / Manage Invite / Reactivate Revoked Teacher */}
                  <div className="pt-3 border-t border-[#E6D8C7]/80 flex flex-wrap items-center justify-between gap-2">
                    {activeInv ? (
                      <>
                        <button
                          type="button"
                          onClick={() => openManageInviteModal(subj, activeInv)}
                          className="min-h-[40px] px-3.5 py-2 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] text-xs font-bold rounded-xl inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
                        >
                          <KeyRound className="w-3.5 h-3.5" />
                          <span>Manage Invite Code</span>
                        </button>
                        <div className="flex items-center gap-2">
                          {!isAssigned && revokedCandidates.length > 0 && (
                            <button
                              type="button"
                              onClick={() => void openReactivateModalWithHistory(subj)}
                              className="min-h-[40px] px-3 py-2 bg-[#EAF2E9] hover:bg-[#dcead9] border border-[#C5DEC3] text-[#2F4F2E] text-xs font-bold rounded-xl inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
                            >
                              <RotateCcw className="w-3.5 h-3.5" />
                              <span>Reactivate Teacher</span>
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => handleGenerateInviteForSubject(subj)}
                            className="min-h-[40px] px-3 py-2 bg-white border border-[#E6D8C7] hover:bg-[#F8F0E5] text-[#38271C] text-xs font-bold rounded-xl inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
                          >
                            <RefreshCw className="w-3.5 h-3.5" />
                            <span>Regenerate</span>
                          </button>
                        </div>
                      </>
                    ) : !isAssigned && revokedCandidates.length > 0 ? (
                      <>
                        <button
                          type="button"
                          onClick={() => void openReactivateModalWithHistory(subj)}
                          className="flex-1 min-h-[42px] px-3.5 py-2 bg-[#EAF2E9] hover:bg-[#dcead9] border border-[#C5DEC3] text-[#2F4F2E] text-xs font-bold rounded-xl inline-flex items-center justify-center gap-1.5 cursor-pointer whitespace-nowrap"
                        >
                          <RotateCcw className="w-3.5 h-3.5" />
                          <span>Reactivate Teacher</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => handleGenerateInviteForSubject(subj)}
                          className="flex-1 min-h-[42px] px-3.5 py-2 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] text-xs font-bold rounded-xl inline-flex items-center justify-center gap-1.5 cursor-pointer whitespace-nowrap"
                        >
                          <KeyRound className="w-3.5 h-3.5" />
                          <span>Generate Invite Code</span>
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        onClick={() => handleGenerateInviteForSubject(subj)}
                        className="w-full min-h-[42px] px-4 py-2 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] text-xs font-bold rounded-xl inline-flex items-center justify-center gap-2 cursor-pointer whitespace-nowrap"
                      >
                        <KeyRound className="w-3.5 h-3.5" />
                        <span>Generate Invite Code</span>
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )
      )}

      {/* CREATE SUBJECT MODAL (Direct inside Selected Section) */}
      {showAddModal && selectedClass && selectedSection && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-[#38271C]/50 backdrop-blur-xs">
          <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl w-full max-w-md shadow-2xl overflow-hidden">
            <div className="px-6 py-4 border-b border-[#E6D8C7] flex items-center justify-between">
              <div>
                <h2 className="text-base font-bold text-[#38271C]">Create Subject</h2>
                <p className="text-[11px] font-semibold text-[#806A56]">
                  Target Section: <span className="text-[#493222]">{selectedSectionBadge}</span>
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowAddModal(false)}
                aria-label="Close modal"
                className="p-1.5 rounded-lg text-[#806A56] hover:text-[#38271C] hover:bg-[#EFE3D3] cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleCreateSubject} className="p-6 space-y-4">
              {formError && (
                <div className="p-3 rounded-xl bg-[#FDE8E4] border border-[#F2C0B6] text-xs font-semibold text-[#A73B24]">
                  {formError}
                </div>
              )}

              <div className="space-y-1.5">
                <label className="text-xs font-bold text-[#38271C] block">
                  Subject Name <span className="text-[#C84B31]">*</span>
                </label>
                <input
                  type="text"
                  required
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                  placeholder="e.g., Programming Fundamentals"
                  className="w-full px-3.5 py-2.5 min-h-[44px] bg-white border border-[#E6D8C7] rounded-xl text-xs text-[#38271C] focus:outline-none focus:ring-2 focus:ring-[#493222]/25 focus:border-[#493222]"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <label className="text-xs font-bold text-[#38271C] block">
                    Course Code <span className="text-[#C84B31]">*</span>
                  </label>
                  <input
                    type="text"
                    required
                    value={newCode}
                    onChange={(e) => setNewCode(e.target.value)}
                    placeholder="e.g., CS-101"
                    className="w-full px-3.5 py-2.5 min-h-[44px] bg-white border border-[#E6D8C7] rounded-xl text-xs font-mono uppercase text-[#38271C] focus:outline-none focus:ring-2 focus:ring-[#493222]/25 focus:border-[#493222]"
                  />
                </div>
                <div className="space-y-1.5">
                  <label className="text-xs font-bold text-[#38271C] block">Credit Hours</label>
                  <input
                    type="number"
                    min={1}
                    max={6}
                    value={newCreditHours}
                    onChange={(e) => setNewCreditHours(Number(e.target.value) || 3)}
                    className="w-full px-3.5 py-2.5 min-h-[44px] bg-white border border-[#E6D8C7] rounded-xl text-xs font-mono text-[#38271C] focus:outline-none focus:ring-2 focus:ring-[#493222]/25 focus:border-[#493222]"
                  />
                </div>
              </div>

              <div className="space-y-1.5">
                <label className="text-xs font-bold text-[#38271C] block">
                  Description (Optional)
                </label>
                <textarea
                  rows={2}
                  value={newDescription}
                  onChange={(e) => setNewDescription(e.target.value)}
                  placeholder="Brief syllabus note or lab detail"
                  className="w-full px-3.5 py-2.5 bg-white border border-[#E6D8C7] rounded-xl text-xs text-[#38271C] focus:outline-none focus:ring-2 focus:ring-[#493222]/25 focus:border-[#493222]"
                />
              </div>

              <div className="pt-2 flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setShowAddModal(false)}
                  className="min-h-[44px] px-4 py-2 bg-white border border-[#E6D8C7] hover:bg-[#F8F0E5] text-[#38271C] text-xs font-bold rounded-xl cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isSavingSubject}
                  className="min-h-[44px] px-5 py-2 bg-[#493222] hover:bg-[#38271C] disabled:opacity-50 text-[#FFF9F1] text-xs font-bold rounded-xl cursor-pointer"
                >
                  {isSavingSubject ? 'Creating...' : 'Create Subject'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* UNIQUE TEACHER INVITATION CODE MODAL */}
      {inviteModalSubject && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-[#38271C]/50 backdrop-blur-xs">
          <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl w-full max-w-md shadow-2xl overflow-hidden">
            <div className="px-6 py-4 border-b border-[#E6D8C7] flex items-center justify-between">
              <div className="min-w-0">
                <h2 className="text-base font-bold text-[#38271C] truncate">
                  Teacher Invitation Code
                </h2>
                <p className="text-[11px] text-[#806A56] truncate">
                  {inviteModalSubject.name} ({inviteModalSubject.code}) · {selectedSectionBadge}
                </p>
              </div>
              <button
                type="button"
                onClick={() => {
                  setInviteModalSubject(null);
                  setActiveInvitation(null);
                  setFreshPassword(null);
                  setInviteError('');
                }}
                aria-label="Close invite modal"
                className="p-1.5 rounded-lg text-[#806A56] hover:text-[#38271C] hover:bg-[#EFE3D3] cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-6 space-y-4">
              {isGeneratingInvite ? (
                <div className="py-8 text-center text-xs text-[#806A56] space-y-2">
                  <RefreshCw className="w-6 h-6 animate-spin mx-auto text-[#493222]" />
                  <p>Generating unique section-bound invitation code...</p>
                </div>
              ) : inviteError ? (
                <div className="p-3.5 rounded-xl bg-[#FDE8E4] border border-[#F2C0B6] text-xs font-semibold text-[#A73B24]">
                  {inviteError}
                </div>
              ) : activeInvitation ? (
                <>
                  <div className="p-4 bg-white border border-[#E6D8C7] rounded-2xl space-y-3">
                    <div className="flex items-center justify-between gap-2">
                      <div>
                        <span className="text-[10px] font-bold uppercase tracking-wider text-[#806A56] block">
                          Unique Invitation Code
                        </span>
                        <span className="font-mono text-lg font-extrabold text-[#493222] tracking-wider">
                          {activeInvitation.invitationCode}
                        </span>
                        {activeInvitation.status !== 'claimed' &&
                          !isStandardInvitationCode(activeInvitation.invitationCode) && (
                            <span className="mt-1 inline-block px-2 py-0.5 rounded-md bg-amber-100 text-amber-900 border border-amber-300 text-[10px] font-bold">
                              Legacy format — click Regenerate Code below to issue XXXX-XXXX credentials
                            </span>
                          )}
                      </div>
                      <button
                        type="button"
                        onClick={() =>
                          copyToClipboard(activeInvitation.invitationCode, 'modal_code')
                        }
                        className="min-h-[38px] px-3 py-1.5 rounded-xl bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer shrink-0"
                      >
                        {copiedKey === 'modal_code' ? (
                          <>
                            <Check className="w-3.5 h-3.5" />
                            <span>Copied</span>
                          </>
                        ) : (
                          <>
                            <Copy className="w-3.5 h-3.5" />
                            <span>Copy</span>
                          </>
                        )}
                      </button>
                    </div>

                    {freshPassword && (
                      <div className="pt-3 border-t border-[#E6D8C7] flex items-center justify-between gap-2">
                        <div>
                          <span className="text-[10px] font-bold uppercase tracking-wider text-[#806A56] block">
                            One-Time Invitation Password (Shown Once)
                          </span>
                          <span className="font-mono text-sm font-bold text-[#38271C]">
                            {freshPassword}
                          </span>
                        </div>
                        <button
                          type="button"
                          onClick={() => copyToClipboard(freshPassword, 'modal_pass')}
                          className="min-h-[36px] px-3 py-1.5 rounded-xl border border-[#E6D8C7] bg-[#FFF9F1] hover:bg-[#EFE3D3] text-[#38271C] text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer shrink-0"
                        >
                          {copiedKey === 'modal_pass' ? (
                            <>
                              <Check className="w-3.5 h-3.5 text-[#668064]" />
                              <span>Copied</span>
                            </>
                          ) : (
                            <>
                              <Copy className="w-3.5 h-3.5" />
                              <span>Copy</span>
                            </>
                          )}
                        </button>
                      </div>
                    )}

                    <div className="pt-2 border-t border-[#E6D8C7] text-[11px] text-[#806A56] space-y-1">
                      <div>
                        Assigned Scope: <strong className="text-[#38271C]">{selectedSectionBadge}</strong>
                      </div>
                      <div>
                        Strictly bound to <strong className="text-[#38271C]">{inviteModalSubject.name}</strong> in this section only.
                      </div>
                    </div>
                  </div>

                  <button
                    type="button"
                    onClick={() => {
                      const msg = [
                        `AWKUM ClassHub — Faculty Subject Invitation`,
                        `Subject: ${inviteModalSubject.name} (${inviteModalSubject.code})`,
                        `Class & Section: ${selectedSectionBadge}`,
                        `Invitation Code: ${activeInvitation.invitationCode}`,
                        ...(freshPassword ? [`Invitation Password: ${freshPassword}`] : []),
                        `Redeem this code in your AWKUM ClassHub Teacher Portal.`,
                      ].join('\n');
                      void copyToClipboard(msg, 'modal_full_msg');
                    }}
                    className="w-full min-h-[42px] px-4 py-2 bg-white border border-[#E6D8C7] hover:bg-[#F8F0E5] text-[#38271C] text-xs font-bold rounded-xl inline-flex items-center justify-center gap-2 cursor-pointer"
                  >
                    {copiedKey === 'modal_full_msg' ? (
                      <>
                        <Check className="w-4 h-4 text-[#668064]" />
                        <span>Copied Invitation Message</span>
                      </>
                    ) : (
                      <>
                        <Copy className="w-4 h-4" />
                        <span>Copy Complete Invite Details</span>
                      </>
                    )}
                  </button>

                  <div className="flex items-center justify-between gap-2 pt-2 border-t border-[#E6D8C7]">
                    <button
                      type="button"
                      disabled={isRevokingInvite}
                      onClick={handleRevokeInvite}
                      className="min-h-[40px] px-3.5 py-2 rounded-xl border border-[#F2C0B6] bg-[#FDE8E4]/70 hover:bg-[#FDE8E4] text-[#C84B31] text-xs font-bold cursor-pointer"
                    >
                      {isRevokingInvite ? 'Revoking...' : 'Revoke Code'}
                    </button>
                    <button
                      type="button"
                      onClick={() => handleGenerateInviteForSubject(inviteModalSubject)}
                      className="min-h-[40px] px-3.5 py-2 rounded-xl border border-[#E6D8C7] bg-white hover:bg-[#F8F0E5] text-[#38271C] text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer"
                    >
                      <RefreshCw className="w-3.5 h-3.5" />
                      <span>Regenerate Code</span>
                    </button>
                  </div>
                </>
              ) : null}
            </div>
          </div>
        </div>
      )}

      {/* REVOKE TEACHER CONFIRMATION MODAL */}
      {revokeTeacherTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-[#38271C]/50 backdrop-blur-xs">
          <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl w-full max-w-md shadow-2xl overflow-hidden">
            <div className="px-6 py-4 border-b border-[#E6D8C7] flex items-center justify-between">
              <h2 className="text-base font-bold text-[#38271C]">Revoke Teacher Assignment</h2>
              <button
                type="button"
                onClick={() => setRevokeTeacherTarget(null)}
                aria-label="Close revoke modal"
                className="p-1.5 rounded-lg text-[#806A56] hover:bg-[#EFE3D3] cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-6 space-y-4 text-xs text-[#38271C]">
              <p className="leading-relaxed">
                Revoke <strong>{revokeTeacherTarget.assignedTeacher}</strong> from{' '}
                <strong>{revokeTeacherTarget.name}</strong> ({selectedSectionBadge})? Their access to
                any other assigned subjects or sections will remain untouched.
              </p>
              <div className="flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setRevokeTeacherTarget(null)}
                  className="min-h-[42px] px-4 py-2 bg-white border border-[#E6D8C7] rounded-xl font-bold cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={isRevokingTeacher}
                  onClick={handleConfirmRevokeTeacher}
                  className="min-h-[42px] px-4 py-2 bg-[#C84B31] hover:bg-[#A73B24] disabled:opacity-50 text-white rounded-xl font-bold cursor-pointer"
                >
                  {isRevokingTeacher ? 'Revoking...' : 'Confirm Revoke'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* REVOCATION HISTORY MODAL */}
      {historySubject && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-[#38271C]/50 backdrop-blur-xs">
          <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl w-full max-w-lg shadow-2xl overflow-hidden">
            <div className="px-6 py-4 border-b border-[#E6D8C7] flex items-center justify-between">
              <div className="min-w-0">
                <h2 className="text-base font-bold text-[#38271C] truncate">Assignment History</h2>
                <p className="text-[11px] text-[#806A56] truncate">
                  {historySubject.name} · {selectedSectionBadge}
                </p>
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  onClick={() => historySubject && void openHistoryModal(historySubject, true)}
                  disabled={isLoadingHistory}
                  title="Refresh assignment history"
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-[#E6D8C7] bg-[#F8F0E5] hover:bg-[#EFE3D3] disabled:opacity-50 text-[11px] font-bold text-[#493222] cursor-pointer"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${isLoadingHistory ? 'animate-spin' : ''}`} />
                  <span>Refresh</span>
                </button>
                <button
                  type="button"
                  onClick={() => setHistorySubject(null)}
                  aria-label="Close history modal"
                  className="p-1.5 rounded-lg text-[#806A56] hover:bg-[#EFE3D3] cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>
            <div className="p-6 max-h-96 overflow-y-auto space-y-2.5">
              {isLoadingHistory ? (
                <p className="text-xs text-[#806A56] text-center py-6">Loading history...</p>
              ) : revocationHistory.length === 0 ? (
                <p className="text-xs text-[#806A56] text-center py-6">
                  No past teacher revocation events recorded for this subject.
                </p>
              ) : (
                revocationHistory.map((item) => {
                  const liveSubject =
                    reconciledSubjects.find((s) => s.id === historySubject.id) || historySubject;
                  const rowConflict = evaluateSubjectActiveTeacherConflict(
                    liveSubject,
                    allAssignments,
                    { uid: item.teacherUid, email: item.teacherEmail }
                  );
                  const matchedAssignment = allAssignments.find(
                    (a) =>
                      a.subjectId === historySubject.id &&
                      a.status === 'revoked' &&
                      ((item.assignmentId && a.id === item.assignmentId) ||
                        (item.teacherUid && a.teacherUid === item.teacherUid) ||
                        (item.teacherEmail &&
                          a.teacherEmail.toLowerCase() === item.teacherEmail.toLowerCase()))
                  );
                  const candidate: RevokedTeacherCandidate = {
                    key: `${item.teacherEmail || item.teacherUid || item.id}`,
                    assignmentId: matchedAssignment?.id || item.assignmentId || null,
                    subjectId: historySubject.id,
                    subjectName: liveSubject.name,
                    subjectCode: liveSubject.code,
                    assignedClass: liveSubject.assignedClass || selectedSectionBadge,
                    classId: liveSubject.classId,
                    className: liveSubject.className,
                    sectionId: liveSubject.sectionId,
                    sectionName: liveSubject.sectionName,
                    teacherUid: item.teacherUid || matchedAssignment?.teacherUid || '',
                    teacherEmail: (item.teacherEmail || matchedAssignment?.teacherEmail || '').toLowerCase(),
                    teacherName:
                      item.teacherName ||
                      matchedAssignment?.teacherName ||
                      item.teacherEmail ||
                      'Faculty Instructor',
                    revokedAt: item.revokedAt || matchedAssignment?.revokedAt || '',
                    revokedBy: item.revokedBy,
                    revocationReason: item.reason,
                    source: matchedAssignment ? 'assignment' : 'history',
                  };

                  return (
                    <div
                      key={item.id}
                      className="p-3.5 bg-white border border-[#E6D8C7] rounded-xl text-xs flex items-start justify-between gap-3"
                    >
                      <div className="min-w-0 space-y-1">
                        <div className="font-bold text-[#38271C] truncate">
                          {item.teacherName || item.teacherEmail}
                        </div>
                        {item.teacherEmail && (
                          <div className="text-[11px] font-mono text-[#806A56] truncate">
                            {item.teacherEmail}
                          </div>
                        )}
                        <div className="text-[11px] text-[#806A56]">
                          Revoked by {item.revokedBy || 'Master Admin'} ·{' '}
                          <span className="font-mono tabular-nums">{item.revokedAt}</span>
                        </div>
                        {item.reason && (
                          <div className="text-[11px] text-[#806A56] truncate">
                            Reason: {item.reason}
                          </div>
                        )}
                      </div>

                      <div className="shrink-0">
                        {rowConflict.isSameTeacherActive ? (
                          <span className="text-[11px] font-bold text-[#2F4F2E] whitespace-nowrap">
                            Currently Active
                          </span>
                        ) : (
                          <button
                            type="button"
                            onClick={() => {
                              const allCands = buildRevokedCandidatesForSubject(
                                liveSubject,
                                allAssignments,
                                revocationHistory
                              );
                              setHistorySubject(null);
                              setReactivateModalState({
                                subject: liveSubject,
                                candidates: allCands,
                                initialCandidate: candidate,
                              });
                            }}
                            className="min-h-[34px] px-2.5 py-1 rounded-lg bg-[#EAF2E9] hover:bg-[#dcead9] border border-[#C5DEC3] text-[#2F4F2E] text-[11px] font-bold inline-flex items-center gap-1 cursor-pointer whitespace-nowrap"
                          >
                            <RotateCcw className="w-3 h-3" />
                            <span>Reactivate</span>
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>
        </div>
      )}

      {/* PERMANENT SUBJECT DELETION DUAL-SECURITY GATE MODAL */}
      {subjectToDelete && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-[#38271C]/60 backdrop-blur-xs">
          <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl w-full max-w-md shadow-2xl overflow-hidden">
            <div className="px-6 py-4 bg-[#FDE8E4] border-b border-[#F2C0B6] flex items-center justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <ShieldAlert className="w-5 h-5 text-[#C84B31] shrink-0" />
                <div>
                  <h2 className="text-sm font-bold text-[#A73B24]">Permanently Delete Subject</h2>
                  <p className="text-[11px] text-[#8A2F1C]">
                    {subjectToDelete.name} ({selectedSectionBadge})
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={closeDeleteSubjectModal}
                disabled={isDeletingSubject}
                aria-label="Close delete subject modal"
                className="p-1.5 rounded-lg text-[#A73B24] hover:bg-[#C84B31]/10 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-6 space-y-4">
              {isAuditingDelete ? (
                <div className="p-4 bg-white border border-[#E6D8C7] rounded-xl text-xs text-[#806A56]">
                  Auditing assignments, files, invitations, and teacher links...
                </div>
              ) : deleteAudit ? (
                <div className="p-4 bg-white border border-[#E6D8C7] rounded-xl space-y-2 text-xs">
                  <p className="font-bold text-[#38271C]">Permanent Cascade Impact:</p>
                  <div className="grid grid-cols-2 gap-1.5 text-[11px] text-[#806A56] font-mono tabular-nums">
                    <div>
                      Assignments: <strong className="text-[#38271C]">{deleteAudit.assignmentsCount}</strong>
                    </div>
                    <div>
                      Documents: <strong className="text-[#38271C]">{deleteAudit.documentsCount}</strong>
                    </div>
                    <div>
                      Invitations: <strong className="text-[#38271C]">{deleteAudit.invitationsCount}</strong>
                    </div>
                    <div>
                      Teacher Links:{' '}
                      <strong className="text-[#38271C]">{deleteAudit.activeTeacherAssignmentsCount}</strong>
                    </div>
                  </div>
                </div>
              ) : null}

              <div className="space-y-1.5">
                <label className="text-xs font-bold text-[#38271C] block">
                  Type <span className="font-mono text-[#C84B31]">{subjectToDelete.name}</span> to confirm
                </label>
                <input
                  type="text"
                  value={deleteConfirmInput}
                  onChange={(e) => setDeleteConfirmInput(e.target.value)}
                  placeholder={subjectToDelete.name}
                  className="w-full px-3.5 py-2.5 min-h-[44px] bg-white border border-[#E6D8C7] rounded-xl text-xs text-[#38271C] focus:outline-none focus:ring-2 focus:ring-[#C84B31]/25 focus:border-[#C84B31]"
                />
              </div>

              {reauthCapabilities.supportsPassword && (
                <div className="space-y-1.5">
                  <label className="text-xs font-bold text-[#38271C] block">
                    Master Admin Password ({adminEmail})
                  </label>
                  <div className="relative">
                    <input
                      type={showDeletePassword ? 'text' : 'password'}
                      value={deleteAdminPassword}
                      onChange={(e) => setDeleteAdminPassword(e.target.value)}
                      placeholder="Re-enter your admin password"
                      className="w-full pl-3.5 pr-10 py-2.5 min-h-[44px] bg-white border border-[#E6D8C7] rounded-xl text-xs text-[#38271C] focus:outline-none focus:ring-2 focus:ring-[#C84B31]/25 focus:border-[#C84B31]"
                    />
                    <button
                      type="button"
                      onClick={() => setShowDeletePassword((v) => !v)}
                      aria-label={showDeletePassword ? 'Hide password' : 'Show password'}
                      className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1 text-[#806A56] hover:text-[#38271C] cursor-pointer"
                    >
                      {showDeletePassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </button>
                  </div>
                </div>
              )}

              {deleteError && (
                <div className="p-3 rounded-xl bg-[#FDE8E4] border border-[#F2C0B6] text-xs font-semibold text-[#A73B24]">
                  {deleteError}
                </div>
              )}

              <div className="pt-2 flex flex-wrap items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={closeDeleteSubjectModal}
                  disabled={isDeletingSubject}
                  className="min-h-[44px] px-4 py-2 bg-white border border-[#E6D8C7] hover:bg-[#F8F0E5] text-[#38271C] text-xs font-bold rounded-xl cursor-pointer"
                >
                  Cancel
                </button>
                {reauthCapabilities.supportsGoogle && !reauthCapabilities.supportsPassword && (
                  <button
                    type="button"
                    disabled={isDeletingSubject || isAuditingDelete}
                    onClick={() => handleConfirmDeleteSubject(true)}
                    className="min-h-[44px] px-4 py-2 bg-[#C84B31] hover:bg-[#A73B24] disabled:opacity-50 text-white text-xs font-bold rounded-xl cursor-pointer"
                  >
                    {isDeletingSubject ? 'Deleting...' : 'Verify with Google & Delete'}
                  </button>
                )}
                {reauthCapabilities.supportsPassword && (
                  <button
                    type="button"
                    disabled={isDeletingSubject || isAuditingDelete}
                    onClick={() => handleConfirmDeleteSubject(false)}
                    className="min-h-[44px] px-4 py-2 bg-[#C84B31] hover:bg-[#A73B24] disabled:opacity-50 text-white text-xs font-bold rounded-xl cursor-pointer"
                  >
                    {isDeletingSubject ? 'Deleting...' : 'Permanently Delete Everything'}
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      )}
      {/* SHARED TEACHER REACTIVATION MODAL */}
      <ReactivateTeacherModal
        isOpen={Boolean(reactivateModalState)}
        onClose={() => setReactivateModalState(null)}
        subject={reactivateModalState?.subject || null}
        candidates={reactivateModalState?.candidates || []}
        initialCandidate={reactivateModalState?.initialCandidate || null}
        conflict={
          reactivateModalState
            ? evaluateSubjectActiveTeacherConflict(
                reconciledSubjects.find((s) => s.id === reactivateModalState.subject.id) ||
                  reactivateModalState.subject,
                allAssignments,
                reactivateModalState.initialCandidate
                  ? {
                      uid: reactivateModalState.initialCandidate.teacherUid,
                      email: reactivateModalState.initialCandidate.teacherEmail,
                    }
                  : null
              )
            : {
                hasConflict: false,
                isSameTeacherActive: false,
                activeTeacherName: '',
                activeTeacherEmail: '',
                activeTeacherUid: '',
                activeAssignmentId: null,
              }
        }
        adminEmail={adminEmail}
        onSuccess={(_res, candidate) => {
          showBanner(
            'success',
            `Reactivated ${candidate.teacherName} for ${candidate.subjectName}. Teacher Portal access restored for this subject.`
          );
        }}
      />
    </div>
  );
};
