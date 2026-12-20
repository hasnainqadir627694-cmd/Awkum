import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  BookOpen,
  Calendar,
  Check,
  CheckCircle2,
  ChevronRight,
  Copy,
  Eye,
  History,
  KeyRound,
  Layers,
  Mail,
  Phone,
  RotateCcw,
  Search,
  ShieldAlert,
  Trash2,
  UserCheck,
  Users,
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
  subscribeToAcademicClasses,
  subscribeToAcademicSections,
} from '../../lib/academicStructureService';
import { normalizeAcademicKey } from '../../lib/academicStructurePolicy';
import {
  SubjectRevocationHistoryItem,
  getSubjectRevocationHistory,
  getTeacherRevocationHistory,
  revokeSingleSubjectAssignment,
  subscribeToAllSubjectAssignments,
  subscribeToCurriculumSubjects,
} from '../../lib/subjectService';
import { subscribeToSubjectInvitations } from '../../lib/teacherInvitationService';
import {
  OfferingAssignmentLifecycleStatus,
  ReconciledSubjectConfig,
  RevokedTeacherCandidate,
  buildRevokedCandidatesForSubject,
  buildTeacherWorkloadSummaries,
  deriveOfferingAssignmentLifecycleState,
  doesOfferingBelongToClassSection,
  evaluateSubjectActiveTeacherConflict,
  formatTeacherClassSectionBadge,
  normalizeEmail,
  reconcileSubjectsWithActiveAssignments,
} from '../../lib/multiSubjectTeachingPolicy';
import { ReactivateTeacherModal } from './ReactivateTeacherModal';
import {
  TeacherProfileDrawerModal,
  TeacherProfileModalData,
} from './TeacherProfileDrawerModal';
import {
  NewlyGeneratedCredentials,
  OfferingInvitationPanel,
} from './OfferingInvitationPanel';
import { UserAvatar } from '../common/UserAvatar';

interface TeacherAssignmentsViewProps {
  users: AdminUser[];
  adminEmail: string;
  initialSelectedSubjectId?: string | null;
  onNavigateToSubjects?: () => void;
}

const LIFECYCLE_STATUS_TEXT: Record<OfferingAssignmentLifecycleStatus, string> = {
  teacher_assigned: 'text-[#2F4F2E]',
  awaiting_registration: 'text-[#856404]',
  invitation_generated: 'text-[#493222]',
  invitation_expired: 'text-[#C84B31]',
  invitation_revoked: 'text-[#C84B31]',
  assignment_revoked: 'text-[#C84B31]',
  unassigned: 'text-[#806A56]',
};

const LIFECYCLE_BADGE_STYLES: Record<OfferingAssignmentLifecycleStatus, string> = {
  teacher_assigned: 'bg-[#EAF2E9] text-[#2F4F2E] border-[#C5DEC3]',
  awaiting_registration: 'bg-[#FFF3CD] text-[#856404] border-[#EAD38D]',
  invitation_generated: 'bg-[#F6EDE4] text-[#493222] border-[#DFC9B1]',
  invitation_expired: 'bg-[#FDE8E4] text-[#A73B24] border-[#F2C0B6]',
  invitation_revoked: 'bg-[#FDE8E4] text-[#A73B24] border-[#F2C0B6]',
  assignment_revoked: 'bg-[#FDE8E4] text-[#A73B24] border-[#F2C0B6]',
  unassigned: 'bg-[#F8F0E5] text-[#806A56] border-[#E6D8C7]',
};

function normalizeClassMatch(val?: string | null): string {
  return String(val || '')
    .trim()
    .toLowerCase()
    .replace(/[\s\-—–_·]+/g, ' ');
}

function cleanSectionLabel(sectionName?: string | null): string {
  const raw = String(sectionName || '').trim();
  if (!raw) return '—';
  return raw.replace(/^section\s+/i, '').trim() || raw;
}

function formatSafeDate(iso?: string | null): string {
  if (!iso) return '—';
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return String(iso);
  return new Date(ms).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
}

function doesSubjectMatchSection(
  subject: SubjectConfig,
  section: AcademicSection,
  parentClass: AcademicClass
): boolean {
  if (
    subject.isArchived === true ||
    subject.status === 'Archived' ||
    subject.offeringStatus === 'archived' ||
    subject.offeringStatus === 'inactive'
  ) {
    return false;
  }

  // Primary strict ID match or normalized ID match
  if (subject.sectionId && (subject.sectionId === section.id || normalizeAcademicKey(subject.sectionId) === normalizeAcademicKey(section.id))) {
    return true;
  }

  // Section name matching when class matches
  if (subject.sectionName && normalizeAcademicKey(subject.sectionName) === normalizeAcademicKey(section.name)) {
    if (subject.classId && (subject.classId === parentClass.id || normalizeAcademicKey(subject.classId) === normalizeAcademicKey(parentClass.id))) return true;
    if (subject.className && (normalizeAcademicKey(subject.className) === normalizeAcademicKey(parentClass.name) || (parentClass.fullName && normalizeAcademicKey(subject.className) === normalizeAcademicKey(parentClass.fullName)))) return true;
  }

  // Safe normalized fallback for legacy subjects lacking sectionId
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

export const TeacherAssignmentsView: React.FC<TeacherAssignmentsViewProps> = ({
  users,
  adminEmail,
  initialSelectedSubjectId,
  onNavigateToSubjects,
}) => {
  // Authoritative Firestore Collections (zero hardcoded/mock entities)
  const [academicClasses, setAcademicClasses] = useState<AcademicClass[]>([]);
  const [academicSections, setAcademicSections] = useState<AcademicSection[]>([]);
  const [rawSubjects, setRawSubjects] = useState<SubjectConfig[]>([]);
  const [invitations, setInvitations] = useState<SubjectInvitation[]>([]);
  const [allAssignments, setAllAssignments] = useState<SubjectTeacherAssignment[]>([]);
  const [selectedOfferingRevocationHistory, setSelectedOfferingRevocationHistory] = useState<
    SubjectRevocationHistoryItem[]
  >([]);
  const [isLoadingOfferingHistory, setIsLoadingOfferingHistory] = useState<boolean>(false);

  // Hierarchical Drill-Down Navigation (matching Subjects Management):
  // Level 1: Classes -> Level 2: Sections -> Level 3: Available Subjects -> Level 4: Subject Credentials & Teacher Assignment
  const [selectedClassId, setSelectedClassId] = useState<string | null>(null);
  const [selectedSectionId, setSelectedSectionId] = useState<string | null>(null);
  const [selectedOfferingId, setSelectedOfferingId] = useState<string | null>(null);
  const [showFacultyDirectory, setShowFacultyDirectory] = useState<boolean>(false);
  const [searchTerm, setSearchTerm] = useState<string>('');

  // One-time credential display & clipboard feedback
  const [newlyGenerated, setNewlyGenerated] = useState<NewlyGeneratedCredentials | null>(null);
  const [bannerNotice, setBannerNotice] = useState<{
    type: 'success' | 'error';
    text: string;
  } | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  // Modals: Profile Drawer, Revoke Single Assignment, Reactivate Teacher
  const [profileModalData, setProfileModalData] = useState<TeacherProfileModalData | null>(null);
  const [assignmentToRevoke, setAssignmentToRevoke] = useState<SubjectTeacherAssignment | null>(
    null
  );
  const [revokeReason, setRevokeReason] = useState<string>('');
  const [isRevokingAssignment, setIsRevokingAssignment] = useState<boolean>(false);
  const [reactivateModalState, setReactivateModalState] = useState<{
    subject: SubjectConfig;
    candidates: RevokedTeacherCandidate[];
    initialCandidate: RevokedTeacherCandidate | null;
  } | null>(null);

  // Live Firestore Subscriptions
  useEffect(() => {
    const unsubClasses = subscribeToAcademicClasses((list) => {
      setAcademicClasses(list.filter((c) => c.status !== 'Archived' && c.status !== 'Inactive'));
    });
    const unsubSections = subscribeToAcademicSections((list) => {
      setAcademicSections(list.filter((s) => s.status !== 'Archived' && s.status !== 'Inactive'));
    });
    const unsubSubjects = subscribeToCurriculumSubjects((list) => {
      setRawSubjects(
        list.filter(
          (s) =>
            !s.isArchived &&
            s.status !== 'Archived' &&
            s.offeringStatus !== 'archived' &&
            s.offeringStatus !== 'inactive'
        )
      );
    });
    const unsubInvitations = subscribeToSubjectInvitations(setInvitations);
    const unsubAssignments = subscribeToAllSubjectAssignments(setAllAssignments);

    return () => {
      unsubClasses();
      unsubSections();
      unsubSubjects();
      unsubInvitations();
      unsubAssignments();
    };
  }, []);

  const activeClasses = useMemo(
    () => [...academicClasses].sort((a, b) => a.name.localeCompare(b.name)),
    [academicClasses]
  );

  const sectionsByClassId = useMemo(() => {
    const map = new Map<string, AcademicSection[]>();
    for (const cls of activeClasses) {
      const clsKey = normalizeAcademicKey(cls.id);
      const nameKey = normalizeAcademicKey(cls.name);
      const fullKey = cls.fullName ? normalizeAcademicKey(cls.fullName) : '';

      const matched = academicSections.filter((sec) => {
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
  }, [activeClasses, academicSections]);

  const activeAssignments = useMemo(
    () => allAssignments.filter((a) => a.status === 'active'),
    [allAssignments]
  );

  const revokedAssignments = useMemo(
    () => allAssignments.filter((a) => a.status === 'revoked'),
    [allAssignments]
  );

  const reconciledSubjects = useMemo<ReconciledSubjectConfig[]>(
    () => reconcileSubjectsWithActiveAssignments(rawSubjects, allAssignments),
    [rawSubjects, allAssignments]
  );

  const getSubjectsForSection = (
    section: AcademicSection,
    parentClass: AcademicClass
  ): ReconciledSubjectConfig[] =>
    reconciledSubjects
      .filter((s) => doesSubjectMatchSection(s, section, parentClass))
      .sort((a, b) => a.name.localeCompare(b.name));

  // Deep-link sync from Subjects Management (`initialSelectedSubjectId`)
  useEffect(() => {
    if (!initialSelectedSubjectId || reconciledSubjects.length === 0) return;
    const match = reconciledSubjects.find((s) => s.id === initialSelectedSubjectId);
    if (!match) return;

    const matchedClass =
      activeClasses.find((c) => c.id === match.classId) ||
      activeClasses.find((c) => {
        const secs = sectionsByClassId.get(c.id) || [];
        return secs.some((sec) => doesSubjectMatchSection(match, sec, c));
      }) ||
      null;

    const matchedSec = matchedClass
      ? (sectionsByClassId.get(matchedClass.id) || []).find(
          (sec) =>
            (match.sectionId && sec.id === match.sectionId) ||
            doesSubjectMatchSection(match, sec, matchedClass)
        ) || null
      : null;

    if (matchedClass && matchedSec) {
      setShowFacultyDirectory(false);
      setSelectedClassId(matchedClass.id);
      setSelectedSectionId(matchedSec.id);
      setSelectedOfferingId(match.id);
      setNewlyGenerated(null);
      setSearchTerm('');
    }
  }, [initialSelectedSubjectId, reconciledSubjects, activeClasses, sectionsByClassId]);

  // Safely clear stale drill-down IDs if underlying academic entity was removed
  useEffect(() => {
    if (
      selectedClassId &&
      activeClasses.length > 0 &&
      !activeClasses.some((c) => c.id === selectedClassId)
    ) {
      setSelectedClassId(null);
      setSelectedSectionId(null);
      setSelectedOfferingId(null);
    }
  }, [selectedClassId, activeClasses]);

  useEffect(() => {
    if (
      selectedSectionId &&
      selectedClassId &&
      academicSections.length > 0 &&
      !academicSections.some((s) => s.id === selectedSectionId && s.classId === selectedClassId)
    ) {
      setSelectedSectionId(null);
      setSelectedOfferingId(null);
    }
  }, [selectedSectionId, selectedClassId, academicSections]);

  useEffect(() => {
    if (
      selectedOfferingId &&
      reconciledSubjects.length > 0 &&
      !reconciledSubjects.some((s) => s.id === selectedOfferingId)
    ) {
      setSelectedOfferingId(null);
    }
  }, [selectedOfferingId, reconciledSubjects]);

  const selectedClass = useMemo(
    () => activeClasses.find((c) => c.id === selectedClassId) || null,
    [activeClasses, selectedClassId]
  );

  const selectedSection = useMemo(
    () =>
      selectedClass
        ? (sectionsByClassId.get(selectedClass.id) || []).find((s) => s.id === selectedSectionId) ||
          null
        : null,
    [selectedClass, sectionsByClassId, selectedSectionId]
  );

  const currentSectionSubjects = useMemo(() => {
    if (!selectedClass || !selectedSection) return [];
    return getSubjectsForSection(selectedSection, selectedClass);
  }, [selectedClass, selectedSection, reconciledSubjects]);

  const selectedOffering = useMemo(
    () => currentSectionSubjects.find((s) => s.id === selectedOfferingId) || null,
    [currentSectionSubjects, selectedOfferingId]
  );

  const selectedSectionBadge =
    selectedClass && selectedSection
      ? formatTeacherClassSectionBadge({
          className: selectedClass.name,
          sectionName: selectedSection.name,
        })
      : '';

  // Filtered lists for Levels 1, 2, 3, and Faculty Directory
  const filteredClasses = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    if (!q) return activeClasses;
    return activeClasses.filter(
      (c) =>
        c.name.toLowerCase().includes(q) ||
        (c.fullName || '').toLowerCase().includes(q) ||
        (c.classCode || '').toLowerCase().includes(q) ||
        (c.academicSession || '').toLowerCase().includes(q)
    );
  }, [activeClasses, searchTerm]);

  const filteredClassSections = useMemo(() => {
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

  const filteredSectionSubjects = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    if (!q) return currentSectionSubjects;
    return currentSectionSubjects.filter(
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
  }, [currentSectionSubjects, searchTerm]);

  const teacherWorkloads = useMemo(
    () => buildTeacherWorkloadSummaries(reconciledSubjects, activeAssignments),
    [reconciledSubjects, activeAssignments]
  );

  const filteredTeacherWorkloads = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    if (!q) return teacherWorkloads;
    return teacherWorkloads.filter(
      (t) =>
        t.teacherName.toLowerCase().includes(q) ||
        t.teacherEmail.toLowerCase().includes(q) ||
        t.subjects.some(
          (a) =>
            a.subjectName.toLowerCase().includes(q) ||
            a.subjectCode.toLowerCase().includes(q) ||
            (a.assignedClass || '').toLowerCase().includes(q)
        )
    );
  }, [teacherWorkloads, searchTerm]);

  // Level 4: Selected Subject Offering authoritative data
  const offeringActiveAssignments = useMemo(() => {
    if (!selectedOffering) return [];
    return activeAssignments.filter(
      (a) =>
        a.sectionSubjectOfferingId === selectedOffering.id || a.subjectId === selectedOffering.id
    );
  }, [activeAssignments, selectedOffering]);

  const offeringRevokedAssignments = useMemo(() => {
    if (!selectedOffering) return [];
    return revokedAssignments.filter(
      (a) =>
        a.sectionSubjectOfferingId === selectedOffering.id || a.subjectId === selectedOffering.id
    );
  }, [revokedAssignments, selectedOffering]);

  const offeringInvitations = useMemo(() => {
    if (!selectedOffering) return [];
    return invitations
      .filter(
        (inv) =>
          inv.sectionSubjectOfferingId === selectedOffering.id ||
          inv.subjectId === selectedOffering.id
      )
      .sort((a, b) => Date.parse(b.createdAt || '') - Date.parse(a.createdAt || ''));
  }, [invitations, selectedOffering]);

  const offeringLifecycle = useMemo(() => {
    if (!selectedOffering) return null;
    return deriveOfferingAssignmentLifecycleState({
      offeringId: selectedOffering.id,
      activeAssignments,
      revokedAssignments,
      invitations,
    });
  }, [selectedOffering, activeAssignments, revokedAssignments, invitations]);

  // Lazy on-demand revocation history fetch only when viewing an offering's details
  useEffect(() => {
    if (!selectedOfferingId) {
      setSelectedOfferingRevocationHistory([]);
      setIsLoadingOfferingHistory(false);
      return;
    }
    let cancelled = false;
    setIsLoadingOfferingHistory(true);
    getSubjectRevocationHistory(selectedOfferingId)
      .then((list) => {
        if (!cancelled) {
          setSelectedOfferingRevocationHistory(list);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setSelectedOfferingRevocationHistory([]);
        }
      })
      .finally(() => {
        if (!cancelled) {
          setIsLoadingOfferingHistory(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [selectedOfferingId]);

  const offeringRevokedCandidates = useMemo(() => {
    if (!selectedOffering) return [];
    return buildRevokedCandidatesForSubject(
      selectedOffering,
      allAssignments,
      selectedOfferingRevocationHistory
    );
  }, [selectedOffering, allAssignments, selectedOfferingRevocationHistory]);

  const offeringRevocationHistory = useMemo(() => {
    if (!selectedOffering) return [];
    return selectedOfferingRevocationHistory
      .filter((h) => h.subjectId === selectedOffering.id)
      .sort((a, b) => Date.parse(b.revokedAt || '') - Date.parse(a.revokedAt || ''));
  }, [selectedOfferingRevocationHistory, selectedOffering]);

  // Global live metrics
  const assignedOfferingCount = useMemo(() => {
    const ids = new Set<string>();
    for (const asg of activeAssignments) {
      const oid = asg.sectionSubjectOfferingId || asg.subjectId;
      if (oid) ids.add(oid);
    }
    return ids.size;
  }, [activeAssignments]);

  // Helpers
  const showBanner = (type: 'success' | 'error', text: string) => {
    setBannerNotice({ type, text });
    window.setTimeout(() => {
      setBannerNotice((curr) => (curr?.text === text ? null : curr));
    }, 6000);
  };

  const copyToClipboard = async (value: string, key: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(key);
      window.setTimeout(() => {
        setCopiedKey((curr) => (curr === key ? null : curr));
      }, 2200);
    } catch {
      showBanner('error', 'Clipboard copy was blocked by the browser.');
    }
  };

  const findCanonicalUser = (uid?: string | null, email?: string | null): AdminUser | null => {
    const cleanUid = String(uid || '').trim();
    const cleanEmail = normalizeEmail(email);
    if (cleanUid) {
      const byUid = users.find((u) => u.uid === cleanUid || u.id === cleanUid);
      if (byUid) return byUid;
    }
    if (cleanEmail) {
      const byEmail = users.find((u) => normalizeEmail(u.email) === cleanEmail);
      if (byEmail) return byEmail;
    }
    return null;
  };

  const resolveTeacherPhone = (
    asg: SubjectTeacherAssignment,
    userRecord: AdminUser | null,
    offering?: SubjectConfig | null
  ): string | null => {
    const invMatch = invitations.find(
      (inv) =>
        inv.id === asg.invitationId || (inv.claimedByUid && inv.claimedByUid === asg.teacherUid)
    );
    const phone =
      asg.teacherWhatsappNumber ||
      userRecord?.whatsappNumber ||
      userRecord?.phone ||
      invMatch?.claimedByWhatsApp ||
      invMatch?.teacherWhatsappNumber ||
      offering?.teacherWhatsappNumber ||
      '';
    return phone.trim() || null;
  };

  // Drill-down navigation handlers
  const goToRoot = () => {
    setSelectedClassId(null);
    setSelectedSectionId(null);
    setSelectedOfferingId(null);
    setNewlyGenerated(null);
    setSearchTerm('');
  };

  const selectClass = (classId: string) => {
    setShowFacultyDirectory(false);
    setSelectedClassId(classId);
    setSelectedSectionId(null);
    setSelectedOfferingId(null);
    setNewlyGenerated(null);
    setSearchTerm('');
  };

  const selectSection = (sectionId: string) => {
    setSelectedSectionId(sectionId);
    setSelectedOfferingId(null);
    setNewlyGenerated(null);
    setSearchTerm('');
  };

  const selectOffering = (offeringId: string) => {
    setSelectedOfferingId(offeringId);
    setNewlyGenerated(null);
    setSearchTerm('');
  };

  const jumpToOffering = (offeringId: string) => {
    const target = reconciledSubjects.find((s) => s.id === offeringId);
    if (!target) return;

    const matchedClass =
      activeClasses.find((c) => c.id === target.classId) ||
      activeClasses.find((c) =>
        (sectionsByClassId.get(c.id) || []).some((sec) => doesSubjectMatchSection(target, sec, c))
      );
    if (!matchedClass) return;

    const matchedSec = (sectionsByClassId.get(matchedClass.id) || []).find(
      (sec) =>
        (target.sectionId && sec.id === target.sectionId) ||
        doesSubjectMatchSection(target, sec, matchedClass)
    );
    if (!matchedSec) return;

    setShowFacultyDirectory(false);
    setSelectedClassId(matchedClass.id);
    setSelectedSectionId(matchedSec.id);
    setSelectedOfferingId(target.id);
    setNewlyGenerated(null);
    setSearchTerm('');
  };

  const openTeacherProfile = (params: {
    teacherUid: string;
    teacherName: string;
    teacherEmail: string;
    teacherWhatsappNumber?: string | null;
  }) => {
    const userRecord = findCanonicalUser(params.teacherUid, params.teacherEmail);
    const cleanUid = String(params.teacherUid || userRecord?.uid || '').trim();
    const cleanEmail = normalizeEmail(params.teacherEmail || userRecord?.email);

    const matchesTeacher = (a: SubjectTeacherAssignment) =>
      Boolean(
        (cleanUid && a.teacherUid === cleanUid) ||
          (cleanEmail && normalizeEmail(a.teacherEmail) === cleanEmail)
      );

    const activeForTeacher = activeAssignments.filter(matchesTeacher);
    const revokedForTeacher = revokedAssignments.filter(matchesTeacher);
    const phone =
      params.teacherWhatsappNumber ||
      userRecord?.whatsappNumber ||
      userRecord?.phone ||
      activeForTeacher.find((a) => a.teacherWhatsappNumber)?.teacherWhatsappNumber ||
      null;

    setProfileModalData({
      teacherUid: cleanUid,
      teacherName: params.teacherName || userRecord?.name || 'Faculty Instructor',
      teacherEmail: params.teacherEmail || userRecord?.email || '',
      teacherWhatsappNumber: phone,
      userRecord,
      activeAssignments: activeForTeacher,
      revokedAssignments: revokedForTeacher,
      revocationHistory: [],
      isLoadingHistory: true,
    });

    void getTeacherRevocationHistory({
      teacherUid: cleanUid,
      teacherEmail: cleanEmail,
    }).then((history) => {
      setProfileModalData((curr) => {
        if (!curr) return curr;
        if (
          (cleanUid && curr.teacherUid !== cleanUid) ||
          (cleanEmail && normalizeEmail(curr.teacherEmail) !== cleanEmail)
        ) {
          return curr;
        }
        return {
          ...curr,
          revocationHistory: history,
          isLoadingHistory: false,
        };
      });
    });
  };

  const handleConfirmRevokeAssignment = async () => {
    if (!assignmentToRevoke) return;
    setIsRevokingAssignment(true);
    setBannerNotice(null);

    try {
      const res = await revokeSingleSubjectAssignment({
        assignmentId: assignmentToRevoke.id,
        adminEmail,
        reason: revokeReason.trim() || 'Section-subject assignment revoked by Master Admin',
      });

      if (!res.success) {
        showBanner('error', res.error || 'Failed to revoke teacher assignment.');
        return;
      }

      const scope = formatTeacherClassSectionBadge({
        assignedClass: assignmentToRevoke.assignedClass,
        className: assignmentToRevoke.className,
        sectionName: assignmentToRevoke.sectionName,
      });

      showBanner(
        'success',
        `Revoked ${assignmentToRevoke.teacherName}'s assignment for ${assignmentToRevoke.subjectName} (${scope}). Their other assignments (${res.remainingCount ?? 0} remaining) and historical academic records remain intact.`
      );
      setAssignmentToRevoke(null);
      setRevokeReason('');
    } catch (err: any) {
      showBanner('error', err?.message || 'Unexpected error while revoking teacher assignment.');
    } finally {
      setIsRevokingAssignment(false);
    }
  };

  return (
    <div className="space-y-5 max-w-6xl mx-auto">
      {/* ===================================================================== */}
      {/* HEADER & CONTEXTUAL BREADCRUMB NAVIGATION (Matches Subjects Management) */}
      {/* ===================================================================== */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-4 border-b border-[#E6D8C7]">
        <div className="space-y-1 min-w-0">
          {(selectedClass || selectedSection || selectedOffering) && (
            <div className="flex flex-wrap items-center gap-2 text-xs font-semibold text-[#806A56]">
              <button
                type="button"
                onClick={goToRoot}
                className="inline-flex items-center gap-1 text-[#493222] hover:underline cursor-pointer whitespace-nowrap"
              >
                <ArrowLeft className="w-3.5 h-3.5" />
                <span>Teacher Assignments</span>
              </button>

              {selectedClass && (
                <>
                  <span aria-hidden="true">/</span>
                  {selectedSection ? (
                    <button
                      type="button"
                      onClick={() => {
                        setSelectedSectionId(null);
                        setSelectedOfferingId(null);
                        setNewlyGenerated(null);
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
                  {selectedOffering ? (
                    <button
                      type="button"
                      onClick={() => {
                        setSelectedOfferingId(null);
                        setNewlyGenerated(null);
                        setSearchTerm('');
                      }}
                      className="text-[#493222] hover:underline cursor-pointer whitespace-nowrap"
                    >
                      {selectedSectionBadge}
                    </button>
                  ) : (
                    <span className="text-[#38271C] font-bold">{selectedSectionBadge}</span>
                  )}
                </>
              )}

              {selectedOffering && (
                <>
                  <span aria-hidden="true">/</span>
                  <span className="text-[#38271C] font-bold truncate max-w-[260px]">
                    {selectedOffering.name} ({selectedOffering.code})
                  </span>
                </>
              )}
            </div>
          )}

          <h1 className="text-xl sm:text-2xl font-bold text-[#38271C] tracking-tight">
            {selectedOffering
              ? `${selectedOffering.name} (${selectedOffering.code})`
              : selectedSection
              ? `${selectedSectionBadge} — Select Subject`
              : selectedClass
              ? `${selectedClass.name} — Select Section`
              : 'Teacher Assignments'}
          </h1>

          <p className="text-xs text-[#806A56]">
            {selectedOffering ? (
              <>
                Create and share teacher invitation credentials or manage assigned faculty for{' '}
                <span className="font-semibold text-[#38271C]">{selectedSectionBadge}</span>.
              </>
            ) : selectedSection ? (
              <>
                Select an available subject in{' '}
                <span className="font-semibold text-[#38271C]">{selectedSectionBadge}</span> to
                create invitation credentials and assign a teacher.
              </>
            ) : selectedClass ? (
              <>
                Choose a section in{' '}
                <span className="font-semibold text-[#38271C]">{selectedClass.name}</span> to view
                its available subjects and create teacher invitation credentials.
              </>
            ) : (
              <>
                Select a class, choose a section, then pick an available subject to create teacher
                invitation credentials
                <span className="mx-1.5" aria-hidden="true">
                  ·
                </span>
                <span className="font-mono tabular-nums font-semibold text-[#38271C]">
                  {activeClasses.length}
                </span>{' '}
                {activeClasses.length === 1 ? 'Class' : 'Classes'}
                <span className="mx-1.5" aria-hidden="true">
                  ·
                </span>
                <span className="font-mono tabular-nums font-semibold text-[#38271C]">
                  {assignedOfferingCount}
                </span>
                {' / '}
                <span className="font-mono tabular-nums font-semibold text-[#38271C]">
                  {reconciledSubjects.length}
                </span>{' '}
                Subjects Assigned
              </>
            )}
          </p>
        </div>

        {/* Right Header Controls */}
        <div className="flex items-center gap-2 shrink-0 flex-wrap">
          {!selectedClass && (
            <div className="inline-flex items-center p-1 bg-[#EFE3D3] rounded-xl border border-[#E6D8C7]">
              <button
                type="button"
                onClick={() => {
                  setShowFacultyDirectory(false);
                  setSearchTerm('');
                }}
                className={`min-h-[36px] px-3 py-1.5 rounded-lg text-xs font-bold transition-colors cursor-pointer whitespace-nowrap ${
                  !showFacultyDirectory
                    ? 'bg-[#493222] text-[#FFF9F1] shadow-2xs'
                    : 'text-[#806A56] hover:text-[#38271C]'
                }`}
              >
                By Class &amp; Section
              </button>
              <button
                type="button"
                onClick={() => {
                  setShowFacultyDirectory(true);
                  setSearchTerm('');
                }}
                className={`min-h-[36px] px-3 py-1.5 rounded-lg text-xs font-bold transition-colors inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap ${
                  showFacultyDirectory
                    ? 'bg-[#493222] text-[#FFF9F1] shadow-2xs'
                    : 'text-[#806A56] hover:text-[#38271C]'
                }`}
              >
                <Users className="w-3.5 h-3.5" />
                <span>Faculty Directory ({teacherWorkloads.length})</span>
              </button>
            </div>
          )}

          {selectedOffering && selectedSection && (
            <button
              type="button"
              onClick={() => {
                setSelectedOfferingId(null);
                setNewlyGenerated(null);
              }}
              className="min-h-[40px] px-3.5 py-2 bg-[#FFF9F1] hover:bg-[#EFE3D3] border border-[#E6D8C7] text-[#493222] text-xs font-bold rounded-xl transition-colors inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              <span>All Subjects in {selectedSectionBadge}</span>
            </button>
          )}
        </div>
      </div>

      {/* Feedback Banner */}
      {bannerNotice && (
        <div
          className={`px-4 py-3 rounded-2xl border text-xs font-semibold flex items-start justify-between gap-3 ${
            bannerNotice.type === 'success'
              ? 'bg-[#EAF2E9] border-[#C5DEC3] text-[#2F4F2E]'
              : 'bg-[#FDE8E4] border-[#F2C0B6] text-[#A73B24]'
          }`}
        >
          <div className="flex items-start gap-2 min-w-0">
            {bannerNotice.type === 'success' ? (
              <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5 text-[#668064]" />
            ) : (
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-[#C84B31]" />
            )}
            <span>{bannerNotice.text}</span>
          </div>
          <button
            type="button"
            onClick={() => setBannerNotice(null)}
            aria-label="Dismiss notification"
            className="p-1 rounded-lg hover:bg-black/5 cursor-pointer shrink-0"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Contextual Search Bar (Levels 1, 2, 3, and Faculty Directory) */}
      {!selectedOffering && (
        <div className="relative max-w-md">
          <Search className="w-4 h-4 text-[#806A56] absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="text"
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            placeholder={
              selectedSection
                ? `Search available subjects or teachers in ${selectedSectionBadge}...`
                : selectedClass
                ? `Search sections in ${selectedClass.name}...`
                : showFacultyDirectory
                ? 'Search teacher name, Gmail, subject, or section...'
                : 'Search classes...'
            }
            className="w-full pl-10 pr-4 py-2.5 min-h-[44px] bg-[#FFF9F1] border border-[#E6D8C7] rounded-xl text-xs text-[#38271C] placeholder:text-[#806A56]/70 focus:outline-none focus:ring-2 focus:ring-[#493222]/25 focus:border-[#493222]"
          />
        </div>
      )}

      {/* ===================================================================== */}
      {/* LEVEL 1: SELECT CLASS (OR FACULTY DIRECTORY)                          */}
      {/* ===================================================================== */}
      {!selectedClass ? (
        showFacultyDirectory ? (
          filteredTeacherWorkloads.length === 0 ? (
            <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl p-10 text-center space-y-3">
              <Users className="w-9 h-9 text-[#806A56]/60 mx-auto" />
              <div className="space-y-1">
                <h2 className="text-base font-bold text-[#38271C]">
                  {teacherWorkloads.length === 0
                    ? 'No Active Assigned Teachers Yet'
                    : 'No Matching Teachers'}
                </h2>
                <p className="text-xs text-[#806A56] max-w-md mx-auto">
                  {teacherWorkloads.length === 0
                    ? 'Navigate to a class, section, and subject to generate teacher invitation credentials. Verified teachers appear here automatically.'
                    : 'No teacher or managed subject matched your search query.'}
                </p>
              </div>
            </div>
          ) : (
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              {filteredTeacherWorkloads.map((teacher) => {
                const userRec = findCanonicalUser(teacher.teacherUid, teacher.teacherEmail);
                const matchingActiveAssignment = activeAssignments.find(
                  (a) =>
                    (teacher.teacherUid && a.teacherUid === teacher.teacherUid) ||
                    (teacher.teacherEmail &&
                      normalizeEmail(a.teacherEmail) === normalizeEmail(teacher.teacherEmail))
                );
                const phone =
                  userRec?.whatsappNumber ||
                  userRec?.phone ||
                  matchingActiveAssignment?.teacherWhatsappNumber ||
                  null;

                return (
                  <div
                    key={teacher.teacherKey || teacher.teacherUid || teacher.teacherEmail}
                    className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl p-5 space-y-4"
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="flex items-center gap-3 min-w-0">
                        <UserAvatar
                          name={teacher.teacherName}
                          size="sm"
                          shape="rounded"
                          tone="dark"
                          portalContext="admin_portal"
                          viewer={{ role: 'master_admin', email: adminEmail }}
                          target={
                            userRec
                              ? {
                                  uid: userRec.uid || userRec.id,
                                  role: userRec.role,
                                  profileImage: userRec.profileImage,
                                }
                              : null
                          }
                        />
                        <div className="min-w-0">
                          <h2 className="text-sm font-bold text-[#38271C] truncate">
                            {teacher.teacherName}
                          </h2>
                          {teacher.teacherEmail && (
                            <p className="text-[11px] font-mono text-[#806A56] truncate">
                              {teacher.teacherEmail}
                            </p>
                          )}
                          {phone && (
                            <p className="text-[11px] font-mono text-[#668064] truncate">{phone}</p>
                          )}
                        </div>
                      </div>

                      <div className="flex items-center gap-2 shrink-0">
                        <span className="text-[11px] font-mono tabular-nums font-bold text-[#2F4F2E] whitespace-nowrap">
                          {teacher.subjectCount}{' '}
                          {teacher.subjectCount === 1 ? 'Subject' : 'Subjects'}
                        </span>
                        <button
                          type="button"
                          onClick={() =>
                            openTeacherProfile({
                              teacherUid: teacher.teacherUid || userRec?.uid || '',
                              teacherName: teacher.teacherName,
                              teacherEmail: teacher.teacherEmail,
                              teacherWhatsappNumber: phone,
                            })
                          }
                          className="min-h-[34px] px-2.5 py-1 rounded-xl bg-white hover:bg-[#EFE3D3] border border-[#E6D8C7] text-[11px] font-bold text-[#493222] inline-flex items-center gap-1 cursor-pointer whitespace-nowrap"
                        >
                          <Eye className="w-3.5 h-3.5" />
                          <span>Profile</span>
                        </button>
                      </div>
                    </div>

                    <div className="space-y-2 pt-2 border-t border-[#E6D8C7]/80">
                      {teacher.subjects.map((item) => (
                        <button
                          key={`${teacher.teacherKey}_${item.assignmentId || item.subjectId}`}
                          type="button"
                          onClick={() => jumpToOffering(item.subjectId)}
                          className="w-full text-left px-3.5 py-2.5 rounded-xl bg-white border border-[#E6D8C7] hover:border-[#493222] transition-colors flex items-center justify-between gap-3 cursor-pointer"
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
                            <span className="text-[11px] text-[#806A56] block mt-0.5">
                              {formatTeacherClassSectionBadge({
                                assignedClass: item.assignedClass,
                                className: item.className,
                                sectionName: item.sectionName,
                              })}
                            </span>
                          </div>
                          <ChevronRight className="w-4 h-4 text-[#806A56] shrink-0" />
                        </button>
                      ))}
                    </div>
                  </div>
                );
              })}
            </div>
          )
        ) : filteredClasses.length === 0 ? (
          <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl p-10 text-center space-y-3">
            <Layers className="w-9 h-9 text-[#806A56]/60 mx-auto" />
            <div className="space-y-1">
              <h2 className="text-base font-bold text-[#38271C]">
                {activeClasses.length === 0 ? 'No Active Classes Available Yet' : 'No Matching Classes'}
              </h2>
              <p className="text-xs text-[#806A56] max-w-md mx-auto">
                {activeClasses.length === 0
                  ? 'Create classes, sections, and subjects in Subjects Management first. They will appear here automatically so you can assign teachers.'
                  : 'No class matched your search query.'}
              </p>
            </div>
            {activeClasses.length === 0 && onNavigateToSubjects && (
              <div className="pt-2">
                <button
                  type="button"
                  onClick={onNavigateToSubjects}
                  className="min-h-[44px] px-5 py-2.5 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] text-xs font-bold rounded-xl transition-colors inline-flex items-center gap-1.5 cursor-pointer"
                >
                  <span>Open Subjects Management</span>
                  <ArrowRight className="w-3.5 h-3.5" />
                </button>
              </div>
            )}
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
            {filteredClasses.map((cls) => {
              const childSections = sectionsByClassId.get(cls.id) || [];
              const classSubjects = childSections.flatMap((sec) =>
                getSubjectsForSection(sec, cls)
              );
              const classAssignedCount = classSubjects.filter((s) => s.isAssigned).length;

              return (
                <button
                  key={cls.id}
                  type="button"
                  onClick={() => selectClass(cls.id)}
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
                        {childSections.length}{' '}
                        {childSections.length === 1 ? 'Section' : 'Sections'}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono tabular-nums font-semibold text-[#38271C]">
                        {classSubjects.length}{' '}
                        {classSubjects.length === 1 ? 'Subject' : 'Subjects'}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono tabular-nums font-semibold text-[#668064]">
                        {classAssignedCount} Assigned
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
                        ? childSections
                            .map((s) => cleanSectionLabel(s.name))
                            .slice(0, 4)
                            .join(', ')
                        : 'No sections yet'}
                    </span>
                  </div>
                </button>
              );
            })}
          </div>
        )
      ) : !selectedSection ? (
        /* =================================================================== */
        /* LEVEL 2: SELECT SECTION INSIDE SELECTED CLASS                       */
        /* =================================================================== */
        filteredClassSections.length === 0 ? (
          <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl p-10 text-center space-y-3">
            <Layers className="w-9 h-9 text-[#806A56]/60 mx-auto" />
            <div className="space-y-1">
              <h2 className="text-base font-bold text-[#38271C]">
                No Active Sections Inside {selectedClass.name}
              </h2>
              <p className="text-xs text-[#806A56] max-w-md mx-auto">
                Add sections and subjects to {selectedClass.name} first, then return here to create
                teacher invitation credentials.
              </p>
            </div>
            {onNavigateToSubjects && (
              <div className="pt-2">
                <button
                  type="button"
                  onClick={onNavigateToSubjects}
                  className="min-h-[44px] px-5 py-2.5 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] text-xs font-bold rounded-xl transition-colors cursor-pointer"
                >
                  Open Subjects Management
                </button>
              </div>
            )}
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
            {filteredClassSections.map((sec) => {
              const secSubjects = getSubjectsForSection(sec, selectedClass);
              const assignedCount = secSubjects.filter((s) => s.isAssigned).length;
              const openCount = Math.max(0, secSubjects.length - assignedCount);
              const badge = formatTeacherClassSectionBadge({
                className: selectedClass.name,
                sectionName: sec.name,
              });

              return (
                <button
                  key={sec.id}
                  type="button"
                  onClick={() => selectSection(sec.id)}
                  className="group text-left bg-[#FFF9F1] border border-[#E6D8C7] hover:border-[#493222] rounded-2xl p-5 flex flex-col justify-between gap-4 transition-colors cursor-pointer"
                >
                  <div className="space-y-2">
                    <div className="flex items-start justify-between gap-3">
                      <div>
                        <h2 className="text-base font-bold text-[#38271C] group-hover:text-[#493222]">
                          {badge}
                        </h2>
                        <p className="text-xs text-[#806A56] mt-0.5">
                          Section {cleanSectionLabel(sec.name)}
                        </p>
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
                      {openCount > 0 && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="font-mono tabular-nums text-[#806A56] font-semibold">
                            {openCount} Open
                          </span>
                        </>
                      )}
                    </div>
                  </div>

                  <div className="pt-3 border-t border-[#E6D8C7]/80 flex items-center justify-between text-xs font-bold text-[#493222]">
                    <span>View Available Subjects</span>
                    <BookOpen className="w-4 h-4 text-[#806A56] group-hover:text-[#493222]" />
                  </div>
                </button>
              );
            })}
          </div>
        )
      ) : !selectedOffering ? (
        /* =================================================================== */
        /* LEVEL 3: AVAILABLE SUBJECTS INSIDE SELECTED CLASS & SECTION         */
        /* =================================================================== */
        filteredSectionSubjects.length === 0 ? (
          <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl p-10 text-center space-y-3">
            <BookOpen className="w-9 h-9 text-[#806A56]/60 mx-auto" />
            <div className="space-y-1">
              <h2 className="text-base font-bold text-[#38271C]">
                {currentSectionSubjects.length === 0
                  ? `No Available Subjects in ${selectedSectionBadge} Yet`
                  : 'No Matching Subjects'}
              </h2>
              <p className="text-xs text-[#806A56] max-w-md mx-auto">
                {currentSectionSubjects.length === 0
                  ? `Create subjects inside ${selectedSectionBadge} in Subjects Management first. They will appear here so you can generate teacher invitation credentials.`
                  : 'No subject or assigned teacher matched your search query.'}
              </p>
            </div>
            {currentSectionSubjects.length === 0 && onNavigateToSubjects && (
              <div className="pt-2">
                <button
                  type="button"
                  onClick={onNavigateToSubjects}
                  className="min-h-[44px] px-5 py-2.5 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] text-xs font-bold rounded-xl transition-colors inline-flex items-center gap-2 cursor-pointer"
                >
                  <span>Create Subjects in Subjects Management</span>
                  <ArrowRight className="w-4 h-4" />
                </button>
              </div>
            )}
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
            {filteredSectionSubjects.map((subj) => {
              const lc = deriveOfferingAssignmentLifecycleState({
                offeringId: subj.id,
                activeAssignments,
                revokedAssignments,
                invitations,
              });
              const isAssigned = subj.isAssigned;
              const primaryAsg = subj.activeAssignments[0] || lc.activeAssignment || null;

              return (
                <button
                  key={subj.id}
                  type="button"
                  onClick={() => selectOffering(subj.id)}
                  className="group text-left bg-[#FFF9F1] border border-[#E6D8C7] hover:border-[#493222] rounded-2xl p-5 flex flex-col justify-between gap-4 transition-colors cursor-pointer"
                >
                  <div className="space-y-2">
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <h2 className="text-base font-bold text-[#38271C] group-hover:text-[#493222] truncate">
                          {subj.name}
                        </h2>
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-[#806A56] mt-0.5">
                          <span className="font-mono font-bold text-[#493222]">{subj.code}</span>
                          <span aria-hidden="true">·</span>
                          <span className="font-mono tabular-nums">{subj.creditHours} Cr. Hrs</span>
                        </div>
                      </div>
                      <ChevronRight className="w-4 h-4 text-[#806A56] group-hover:text-[#493222] group-hover:translate-x-0.5 transition-transform shrink-0 mt-1" />
                    </div>

                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
                      <span className={`font-semibold ${LIFECYCLE_STATUS_TEXT[lc.status]}`}>
                        {lc.label}
                      </span>
                      {isAssigned && (subj.assignedTeacher || primaryAsg?.teacherName) && (
                        <>
                          <span className="text-[#806A56]" aria-hidden="true">
                            ·
                          </span>
                          <span className="text-[#806A56] truncate max-w-[180px]">
                            {subj.assignedTeacher || primaryAsg?.teacherName}
                          </span>
                        </>
                      )}
                    </div>
                  </div>

                  <div className="pt-3 border-t border-[#E6D8C7]/80 flex items-center justify-between text-xs font-bold text-[#493222]">
                    <span>Open Subject</span>
                    <KeyRound className="w-4 h-4 text-[#806A56] group-hover:text-[#493222]" />
                  </div>
                </button>
              );
            })}
          </div>
        )
      ) : (
        /* =================================================================== */
        /* LEVEL 4: SELECTED SUBJECT OFFERING — CREDENTIALS & ASSIGNED TEACHER */
        /* =================================================================== */
        offeringLifecycle && (
          <div className="space-y-6">
            {/* Selected Academic Context Strip */}
            <section className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl p-5 space-y-4">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-[#806A56]">
                  <span className="font-bold text-[#38271C]">{selectedClass.name}</span>
                  <span aria-hidden="true">/</span>
                  <span className="font-bold text-[#38271C]">
                    Section {cleanSectionLabel(selectedSection.name)}
                  </span>
                  <span aria-hidden="true">/</span>
                  <span className="font-bold text-[#493222]">{selectedOffering.name}</span>
                  <span aria-hidden="true">·</span>
                  <span className="font-mono font-bold text-[#493222]">
                    {selectedOffering.code}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span className="font-mono tabular-nums">{selectedOffering.creditHours} Cr</span>
                </div>

                <span
                  className={`inline-flex items-center px-3 py-1 rounded-lg text-xs font-bold border self-start sm:self-auto whitespace-nowrap ${
                    LIFECYCLE_BADGE_STYLES[offeringLifecycle.status]
                  }`}
                >
                  {offeringLifecycle.label}
                </span>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 pt-1">
                <div className="p-3 bg-[#F8F0E5] border border-[#E6D8C7] rounded-xl">
                  <span className="text-[11px] font-semibold text-[#806A56] block">Class</span>
                  <span className="text-sm font-bold text-[#38271C]">{selectedClass.name}</span>
                </div>
                <div className="p-3 bg-[#F8F0E5] border border-[#E6D8C7] rounded-xl">
                  <span className="text-[11px] font-semibold text-[#806A56] block">Section</span>
                  <span className="text-sm font-bold text-[#38271C]">
                    Section {cleanSectionLabel(selectedSection.name)}
                  </span>
                </div>
                <div className="p-3 bg-[#F8F0E5] border border-[#E6D8C7] rounded-xl">
                  <span className="text-[11px] font-semibold text-[#806A56] block">Subject</span>
                  <span className="text-sm font-bold text-[#38271C] truncate block">
                    {selectedOffering.name}
                  </span>
                </div>
                <div className="p-3 bg-[#F8F0E5] border border-[#E6D8C7] rounded-xl">
                  <span className="text-[11px] font-semibold text-[#806A56] block">
                    Subject Code
                  </span>
                  <span className="text-sm font-mono font-bold text-[#493222]">
                    {selectedOffering.code}
                  </span>
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[#806A56]">
                <span>
                  Offering ID:{' '}
                  <code className="font-mono font-semibold text-[#38271C] bg-[#F8F0E5] px-1.5 py-0.5 rounded border border-[#E6D8C7]">
                    {selectedOffering.id}
                  </code>
                </span>
                {selectedClass.academicSession && (
                  <span>Session: {selectedClass.academicSession}</span>
                )}
              </div>
            </section>

            {/* Primary Credentials Generation & Sharing Panel (Placed first when unassigned) */}
            {offeringActiveAssignments.length === 0 && (
              <OfferingInvitationPanel
                offering={selectedOffering}
                classId={selectedClass.id}
                classNameLabel={selectedClass.name}
                sectionId={selectedSection.id}
                sectionNameLabel={selectedSection.name}
                adminEmail={adminEmail}
                lifecycle={offeringLifecycle}
                offeringInvitations={offeringInvitations}
                hasActiveTeacher={false}
                newlyGenerated={newlyGenerated}
                onCredentialsGenerated={(creds) => setNewlyGenerated(creds)}
                onClearCredentials={() => setNewlyGenerated(null)}
                onNotify={(type, text) => showBanner(type, text)}
              />
            )}

            {/* Authoritative Assigned Teacher Information Card */}
            <section className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl p-5 sm:p-6 shadow-2xs space-y-4">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-3 border-b border-[#E6D8C7]">
                <div className="flex items-center gap-2.5">
                  <div className="p-2 bg-[#EFE3D3] rounded-xl text-[#493222]">
                    <UserCheck className="w-4 h-4" />
                  </div>
                  <div>
                    <h3 className="text-sm font-bold text-[#38271C]">
                      Assigned Teacher Information
                    </h3>
                    <p className="text-[11px] text-[#806A56]">
                      Populated automatically from verified teacher registration and backend
                      assignment records.
                    </p>
                  </div>
                </div>

                {offeringActiveAssignments.length === 0 && offeringRevokedCandidates.length > 0 && (
                  <button
                    type="button"
                    onClick={() =>
                      setReactivateModalState({
                        subject: selectedOffering,
                        candidates: offeringRevokedCandidates,
                        initialCandidate: null,
                      })
                    }
                    className="min-h-[38px] px-3.5 py-2 rounded-xl bg-[#EAF2E9] hover:bg-[#DCEAD9] border border-[#C5DEC3] text-[#2F4F2E] text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer self-start sm:self-auto whitespace-nowrap"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                    <span>Reactivate Revoked Teacher</span>
                  </button>
                )}
              </div>

              {offeringActiveAssignments.length === 0 ? (
                <div className="p-5 bg-[#F8F0E5] border border-[#E6D8C7] rounded-2xl space-y-1">
                  <p className="text-xs font-bold text-[#38271C]">
                    {offeringLifecycle.status === 'awaiting_registration'
                      ? 'Teacher registration is pending email verification'
                      : offeringLifecycle.status === 'invitation_generated'
                      ? 'Invitation credentials issued — awaiting teacher registration'
                      : offeringLifecycle.status === 'invitation_expired'
                      ? 'Previous invitation expired before a teacher completed registration'
                      : offeringLifecycle.status === 'invitation_revoked'
                      ? 'Previous invitation was revoked — no teacher assigned'
                      : offeringLifecycle.status === 'assignment_revoked'
                      ? 'Previous teacher assignment was revoked'
                      : 'No teacher is assigned to this subject offering yet'}
                  </p>
                  <p className="text-[11px] text-[#806A56]">
                    Generate credentials above and share them with the instructor. Once they sign up
                    and verify their Gmail on the Teacher Registration page, their assignment
                    activates here automatically.
                  </p>
                </div>
              ) : (
                <div className="space-y-3">
                  {offeringActiveAssignments.map((sta) => {
                    const userRec = findCanonicalUser(sta.teacherUid, sta.teacherEmail);
                    const phone = resolveTeacherPhone(sta, userRec, selectedOffering);
                    const isPhoneCopied = copiedKey === `phone_${sta.id}`;

                    return (
                      <div
                        key={sta.id}
                        className="p-5 bg-white border border-[#E6D8C7] rounded-2xl space-y-4"
                      >
                        <div className="flex flex-col lg:flex-row lg:items-start justify-between gap-4">
                          <div className="flex items-start gap-3.5 min-w-0">
                            <UserAvatar
                              name={sta.teacherName || userRec?.name || 'Faculty Instructor'}
                              size="md"
                              shape="rounded"
                              tone="dark"
                              portalContext="admin_portal"
                              viewer={{ role: 'master_admin', email: adminEmail }}
                              target={
                                userRec
                                  ? {
                                      uid: userRec.uid || userRec.id,
                                      role: userRec.role,
                                      profileImage: userRec.profileImage,
                                    }
                                  : null
                              }
                            />
                            <div className="min-w-0 space-y-1">
                              <div className="flex items-center gap-2 flex-wrap">
                                <h4 className="text-base font-bold text-[#38271C]">
                                  {sta.teacherName || userRec?.name || 'Faculty Instructor'}
                                </h4>
                                <span className="text-[11px] font-bold text-[#2F4F2E]">
                                  · Active Teacher
                                </span>
                              </div>
                              <p className="text-[11px] text-[#806A56]">
                                {selectedClass.name} / Section{' '}
                                {cleanSectionLabel(selectedSection.name)} /{' '}
                                <strong className="text-[#493222]">
                                  {selectedOffering.name} ({selectedOffering.code})
                                </strong>
                              </p>
                            </div>
                          </div>

                          <div className="flex items-center gap-2 flex-wrap shrink-0">
                            <button
                              type="button"
                              onClick={() =>
                                openTeacherProfile({
                                  teacherUid: sta.teacherUid,
                                  teacherName: sta.teacherName,
                                  teacherEmail: sta.teacherEmail,
                                  teacherWhatsappNumber: phone,
                                })
                              }
                              className="min-h-[38px] px-3 py-2 rounded-xl bg-[#F8F0E5] hover:bg-[#EFE3D3] border border-[#E6D8C7] text-[#493222] text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
                            >
                              <Eye className="w-3.5 h-3.5" />
                              <span>View Profile</span>
                            </button>

                            <button
                              type="button"
                              disabled={!phone}
                              onClick={() => phone && copyToClipboard(phone, `phone_${sta.id}`)}
                              title={
                                phone ? `Copy ${phone}` : 'No WhatsApp/contact number on record'
                              }
                              className="min-h-[38px] px-3 py-2 rounded-xl bg-white hover:bg-[#EAF2E9] disabled:opacity-50 border border-[#E6D8C7] text-[#38271C] text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer disabled:cursor-not-allowed whitespace-nowrap"
                            >
                              {isPhoneCopied ? (
                                <Check className="w-3.5 h-3.5 text-[#668064]" />
                              ) : (
                                <Copy className="w-3.5 h-3.5 text-[#493222]" />
                              )}
                              <span>{isPhoneCopied ? 'Number Copied' : 'Copy Contact'}</span>
                            </button>

                            <button
                              type="button"
                              onClick={() => {
                                setAssignmentToRevoke(sta);
                                setRevokeReason('');
                              }}
                              className="min-h-[38px] px-3 py-2 rounded-xl bg-white hover:bg-[#FDF0ED] border border-[#F5C2C1] text-[#C84B31] text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                              <span>Revoke Assignment</span>
                            </button>
                          </div>
                        </div>

                        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 pt-3 border-t border-[#F1E6D8] text-xs">
                          <div className="space-y-0.5">
                            <span className="text-[11px] font-semibold text-[#806A56] flex items-center gap-1">
                              <Mail className="w-3 h-3" />
                              Registered Gmail
                            </span>
                            <p className="font-mono font-semibold text-[#38271C] break-all">
                              {sta.teacherEmail}
                            </p>
                          </div>

                          <div className="space-y-0.5">
                            <span className="text-[11px] font-semibold text-[#806A56] flex items-center gap-1">
                              <Phone className="w-3 h-3 text-[#668064]" />
                              WhatsApp / Contact
                            </span>
                            <p className="font-mono font-semibold text-[#38271C]">
                              {phone || 'Not provided'}
                            </p>
                          </div>

                          <div className="space-y-0.5">
                            <span className="text-[11px] font-semibold text-[#806A56] flex items-center gap-1">
                              <Calendar className="w-3 h-3" />
                              Assigned Date
                            </span>
                            <p className="font-semibold text-[#38271C]">
                              {formatSafeDate(sta.assignedAt)}
                            </p>
                          </div>

                          <div className="space-y-0.5">
                            <span className="text-[11px] font-semibold text-[#806A56] flex items-center gap-1">
                              <BookOpen className="w-3 h-3" />
                              Credential / Scope
                            </span>
                            <p className="font-mono text-[#493222] font-semibold">
                              {sta.invitationCode ? `via ${sta.invitationCode}` : 'Direct Assignment'}
                            </p>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>

            {/* Credentials Panel below Assigned Teacher when a teacher is already active */}
            {offeringActiveAssignments.length > 0 && (
              <OfferingInvitationPanel
                offering={selectedOffering}
                classId={selectedClass.id}
                classNameLabel={selectedClass.name}
                sectionId={selectedSection.id}
                sectionNameLabel={selectedSection.name}
                adminEmail={adminEmail}
                lifecycle={offeringLifecycle}
                offeringInvitations={offeringInvitations}
                hasActiveTeacher={true}
                newlyGenerated={newlyGenerated}
                onCredentialsGenerated={(creds) => setNewlyGenerated(creds)}
                onClearCredentials={() => setNewlyGenerated(null)}
                onNotify={(type, text) => showBanner(type, text)}
              />
            )}

            {/* Revocation History for this Exact Section-Subject Offering */}
            {(isLoadingOfferingHistory || offeringRevokedAssignments.length > 0 || offeringRevocationHistory.length > 0) && (
              <section className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl p-5 sm:p-6 shadow-2xs space-y-3">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-2 border-b border-[#E6D8C7]">
                  <div className="flex items-center gap-2">
                    <History className="w-4 h-4 text-[#806A56]" />
                    <h3 className="text-sm font-bold text-[#38271C]">
                      Revocation History ({offeringRevokedCandidates.length})
                    </h3>
                  </div>
                  <span className="text-[11px] text-[#806A56]">
                    {isLoadingOfferingHistory
                      ? 'Loading revocation history...'
                      : 'Historical academic records are permanently preserved'}
                  </span>
                </div>

                <div className="space-y-2">
                  {offeringRevokedCandidates.map((cand) => (
                    <div
                      key={cand.key}
                      className="p-3.5 bg-white border border-[#E6D8C7] rounded-2xl flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                    >
                      <div className="min-w-0 space-y-0.5">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="text-xs font-bold text-[#38271C]">
                            {cand.teacherName}
                          </span>
                          <span className="text-[11px] font-bold text-[#C84B31]">
                            · Assignment Revoked
                          </span>
                        </div>
                        <p className="text-[11px] font-mono text-[#806A56] truncate">
                          {cand.teacherEmail} · Revoked {formatSafeDate(cand.revokedAt)}
                          {cand.revocationReason ? ` · ${cand.revocationReason}` : ''}
                        </p>
                      </div>

                      {offeringActiveAssignments.length === 0 && (
                        <button
                          type="button"
                          onClick={() =>
                            setReactivateModalState({
                              subject: selectedOffering,
                              candidates: offeringRevokedCandidates,
                              initialCandidate: cand,
                            })
                          }
                          className="min-h-[36px] px-3 py-1.5 rounded-xl bg-[#EAF2E9] hover:bg-[#DCEAD9] border border-[#C5DEC3] text-[#2F4F2E] text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer shrink-0 self-start sm:self-auto whitespace-nowrap"
                        >
                          <RotateCcw className="w-3.5 h-3.5" />
                          <span>Reactivate</span>
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              </section>
            )}
          </div>
        )
      )}

      {/* ===================================================================== */}
      {/* VIEW TEACHER PROFILE MODAL                                            */}
      {/* ===================================================================== */}
      <TeacherProfileDrawerModal
        profile={profileModalData}
        adminEmail={adminEmail}
        onClose={() => setProfileModalData(null)}
        onSelectOffering={jumpToOffering}
      />

      {/* ===================================================================== */}
      {/* REVOKE SINGLE SECTION-SUBJECT ASSIGNMENT MODAL                        */}
      {/* ===================================================================== */}
      {assignmentToRevoke && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 backdrop-blur-xs p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="revoke-assignment-modal-title"
          onClick={() => !isRevokingAssignment && setAssignmentToRevoke(null)}
        >
          <div
            className="w-full max-w-md bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl shadow-2xl p-6 space-y-4"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start gap-3">
              <div className="p-2.5 rounded-2xl bg-[#FDF0ED] border border-[#F5C2C1] text-[#C84B31] shrink-0">
                <ShieldAlert className="w-5 h-5" />
              </div>
              <div>
                <h2
                  id="revoke-assignment-modal-title"
                  className="text-base font-bold text-[#38271C]"
                >
                  Revoke Teacher Assignment
                </h2>
                <p className="text-xs text-[#806A56] mt-0.5">
                  This revokes ONLY this exact section-subject assignment. The teacher&apos;s other
                  section/subject assignments and all historical academic records remain intact.
                </p>
              </div>
            </div>

            <div className="p-3.5 bg-[#F8F0E5] border border-[#E6D8C7] rounded-2xl text-xs space-y-1">
              <p className="font-bold text-[#38271C]">{assignmentToRevoke.teacherName}</p>
              <p className="font-mono text-[#806A56]">{assignmentToRevoke.teacherEmail}</p>
              <p className="text-[#493222] font-semibold pt-1">
                {assignmentToRevoke.subjectName} ({assignmentToRevoke.subjectCode}) ·{' '}
                {formatTeacherClassSectionBadge({
                  assignedClass: assignmentToRevoke.assignedClass,
                  className: assignmentToRevoke.className,
                  sectionName: assignmentToRevoke.sectionName,
                })}
              </p>
            </div>

            <div className="space-y-1">
              <label
                htmlFor="revoke-assignment-reason"
                className="text-[11px] font-bold text-[#38271C] block"
              >
                Reason for Revocation (Optional)
              </label>
              <textarea
                id="revoke-assignment-reason"
                rows={2}
                value={revokeReason}
                onChange={(e) => setRevokeReason(e.target.value)}
                placeholder="e.g. Semester reassignment to another section"
                className="w-full px-3 py-2 bg-white border border-[#E6D8C7] focus:border-[#493222] rounded-xl text-xs text-[#38271C] outline-none resize-none"
              />
            </div>

            <div className="flex items-center justify-end gap-2 pt-2">
              <button
                type="button"
                disabled={isRevokingAssignment}
                onClick={() => setAssignmentToRevoke(null)}
                className="min-h-[40px] px-4 py-2 rounded-xl bg-white hover:bg-[#EFE3D3] border border-[#E6D8C7] text-xs font-bold text-[#493222] cursor-pointer disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={isRevokingAssignment}
                onClick={handleConfirmRevokeAssignment}
                className="min-h-[40px] px-4 py-2 rounded-xl bg-[#C84B31] hover:bg-[#A63A23] text-white text-xs font-bold cursor-pointer disabled:opacity-50"
              >
                {isRevokingAssignment ? 'Revoking...' : 'Confirm Revocation'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ===================================================================== */}
      {/* REACTIVATE REVOKED TEACHER MODAL                                      */}
      {/* ===================================================================== */}
      {reactivateModalState && (
        <ReactivateTeacherModal
          isOpen={true}
          onClose={() => setReactivateModalState(null)}
          subject={reactivateModalState.subject}
          candidates={reactivateModalState.candidates}
          initialCandidate={reactivateModalState.initialCandidate}
          conflict={evaluateSubjectActiveTeacherConflict(
            reactivateModalState.subject,
            allAssignments
          )}
          adminEmail={adminEmail}
          onSuccess={(_result, candidate) => {
            showBanner(
              'success',
              `Reactivated ${candidate.teacherName} for ${reactivateModalState.subject.name} (${reactivateModalState.subject.code}).`
            );
            setReactivateModalState(null);
          }}
        />
      )}
    </div>
  );
};
