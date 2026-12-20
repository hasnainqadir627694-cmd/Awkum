import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  ChevronRight,
  Layers,
  RefreshCw,
  Search,
  ShieldCheck,
  UserCheck,
  Users,
  UserX,
  X,
} from 'lucide-react';
import {
  AcademicClass,
  AcademicSection,
  AdminUser,
  isUserCR,
  isUserGR,
  normalizeStudentGender,
  RepresentativeRoleType,
  StudentEnrollment,
} from '../../data/adminData';
import {
  appointSectionCR,
  appointSectionGR,
  fetchSectionCRDetails,
  fetchSectionGRDetails,
  revokeSectionCR,
  revokeSectionGR,
  SectionCRRecord,
  subscribeToAcademicClasses,
  subscribeToAcademicSections,
  subscribeToStudentEnrollments,
} from '../../lib/academicStructureService';
import {
  buildActiveEnrollmentByUidMap,
  filterStudentsStrictlyForSection,
  normalizeAcademicKey,
} from '../../lib/academicStructurePolicy';
import { formatTeacherClassSectionBadge } from '../../lib/multiSubjectTeachingPolicy';
import { computeSectionRepresentativeCoverage } from '../../lib/smartAttendancePolicy';
import { UserAvatar } from '../common/UserAvatar';

interface CRAssignmentsViewProps {
  users: AdminUser[];
  viewer?: AdminUser;
  adminEmail?: string;
  representativeMode?: 'unified' | RepresentativeRoleType;
  initialRepresentativeTab?: 'cr' | 'gr';
  onNavigateToClasses?: () => void;
  initialSelectedClass?: string | null;
}

interface ResolvedSectionCR {
  uid: string;
  name: string;
  email: string;
  studentId?: string;
  avatarUrl?: string;
  profileImage?: AdminUser['profileImage'];
  assignedClass?: string;
  grantedAt?: string;
  userRecord?: AdminUser | null;
}

export const CRAssignmentsView: React.FC<CRAssignmentsViewProps> = ({
  users,
  viewer,
  adminEmail = 'hasnainbuilds724656@gmail.com',
  representativeMode = 'unified',
  initialRepresentativeTab = 'cr',
  onNavigateToClasses,
  initialSelectedClass = null,
}) => {
  const isUnifiedMode = representativeMode === 'unified';
  const [activeRepTab, setActiveRepTab] = useState<'cr' | 'gr'>(() =>
    representativeMode === 'gr' ? 'gr' : representativeMode === 'cr' ? 'cr' : initialRepresentativeTab
  );

  useEffect(() => {
    if (representativeMode === 'gr') setActiveRepTab('gr');
    else if (representativeMode === 'cr') setActiveRepTab('cr');
  }, [representativeMode]);

  const effectiveRepTab: 'cr' | 'gr' =
    representativeMode === 'gr' ? 'gr' : representativeMode === 'cr' ? 'cr' : activeRepTab;
  const isGRTab = effectiveRepTab === 'gr';
  const repShort = isGRTab ? 'GR' : 'CR';
  const repFull = isGRTab ? 'Girl Representative' : 'Class Representative';
  const genderStudentLabel = isGRTab ? 'Female' : 'Male';
  const genderStudentsPlural = isGRTab ? 'Girls' : 'Boys';
  const trackLabel = isGRTab ? 'Girls attendance' : 'Boys attendance';

  const effectiveViewer: Partial<AdminUser> = viewer || { role: 'master_admin', email: adminEmail };

  const [classes, setClasses] = useState<AcademicClass[]>([]);
  const [sections, setSections] = useState<AcademicSection[]>([]);
  const [enrollments, setEnrollments] = useState<StudentEnrollment[]>([]);

  // 3-Level Drill-Down Navigation: Class -> Section -> Section Students & Dual CR/GR Governance
  const [selectedClassId, setSelectedClassId] = useState<string | null>(null);
  const [selectedSectionId, setSelectedSectionId] = useState<string | null>(null);
  const [searchTerm, setSearchTerm] = useState('');
  const [appliedInitialDeepLink, setAppliedInitialDeepLink] = useState<string | null>(null);

  // Level 3 CR & GR Appointment & Revocation Modals
  const [candidateForAppoint, setCandidateForAppoint] = useState<{
    user: AdminUser;
    role: 'cr' | 'gr';
  } | null>(null);
  const [revokeModalTarget, setRevokeModalTarget] = useState<'cr' | 'gr' | null>(null);
  const [revocationReason, setRevocationReason] = useState('');
  const [sectionCRRecord, setSectionCRRecord] = useState<SectionCRRecord | null>(null);
  const [sectionGRRecord, setSectionGRRecord] = useState<SectionCRRecord | null>(null);

  const [isSubmitting, setIsSubmitting] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(
    null
  );
  const [lastConfirmedAppointment, setLastConfirmedAppointment] = useState<{
    role: 'cr' | 'gr';
    studentName: string;
    studentEmail: string;
    className: string;
    sectionName: string;
    grantedAt: string;
  } | null>(null);

  const safeUsers = useMemo(
    () =>
      Array.isArray(users)
        ? users.filter(
            (u): u is AdminUser =>
              Boolean(
                u &&
                  typeof u === 'object' &&
                  u.id &&
                  u.role &&
                  (u.status as string) !== 'deleted' &&
                  (u as any).deleted !== true &&
                  (u as any).accountStatus !== 'deleted'
              )
          )
        : [],
    [users]
  );

  useEffect(() => {
    const unsubClasses = subscribeToAcademicClasses((list) => {
      setClasses(list.filter((c) => c.status !== 'Archived'));
    });
    const unsubSections = subscribeToAcademicSections((list) => {
      setSections(list.filter((s) => s.status !== 'Archived'));
    });
    const unsubEnrollments = subscribeToStudentEnrollments((list) => {
      setEnrollments(list);
    });

    return () => {
      unsubClasses();
      unsubSections();
      unsubEnrollments();
    };
  }, []);

  // Optional deep-link resolution when navigated with an initialSelectedClass / section identifier
  useEffect(() => {
    const rawTarget = String(initialSelectedClass || '').trim();
    if (!rawTarget || appliedInitialDeepLink === rawTarget) return;
    if (classes.length === 0 && sections.length === 0) return;

    const targetKey = normalizeAcademicKey(rawTarget).replace(/\s+/g, '');
    const matchedSection = sections.find(
      (s) =>
        s.id === rawTarget ||
        normalizeAcademicKey(s.label).replace(/\s+/g, '') === targetKey ||
        normalizeAcademicKey(
          formatTeacherClassSectionBadge({ className: s.className, sectionName: s.name })
        ).replace(/\s+/g, '') === targetKey
    );

    if (matchedSection) {
      setSelectedClassId(matchedSection.classId);
      setSelectedSectionId(matchedSection.id);
      setAppliedInitialDeepLink(rawTarget);
      return;
    }

    const matchedClass = classes.find(
      (c) =>
        c.id === rawTarget ||
        normalizeAcademicKey(c.name).replace(/\s+/g, '') === targetKey
    );
    if (matchedClass) {
      setSelectedClassId(matchedClass.id);
      setSelectedSectionId(null);
      setAppliedInitialDeepLink(rawTarget);
    }
  }, [initialSelectedClass, appliedInitialDeepLink, classes, sections]);

  const selectedClass = useMemo(
    () => classes.find((c) => c.id === selectedClassId) || null,
    [classes, selectedClassId]
  );

  const selectedSection = useMemo(
    () => sections.find((s) => s.id === selectedSectionId && s.classId === selectedClassId) || null,
    [sections, selectedSectionId, selectedClassId]
  );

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

  // Fetch authoritative CR & GR metadata when entering Level 3
  useEffect(() => {
    let active = true;
    if (!selectedSectionId) {
      setSectionCRRecord(null);
      setSectionGRRecord(null);
      return;
    }

    Promise.all([
      fetchSectionCRDetails(selectedSectionId)
        .then((res) => (res.success ? res.activeCR || null : null))
        .catch(() => null),
      fetchSectionGRDetails(selectedSectionId)
        .then((res) => (res.success ? res.activeGR || null : null))
        .catch(() => null),
    ]).then(([crRec, grRec]) => {
      if (!active) return;
      setSectionCRRecord(crRec);
      setSectionGRRecord(grRec);
    });

    return () => {
      active = false;
    };
  }, [selectedSectionId]);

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

  const activeEnrollmentByUid = useMemo(
    () => buildActiveEnrollmentByUidMap(enrollments),
    [enrollments]
  );

  // Strictly scoped Boys and Girls lists per section
  const { maleStudentsBySectionId, femaleStudentsBySectionId } = useMemo(() => {
    const maleMap = new Map<string, AdminUser[]>();
    const femaleMap = new Map<string, AdminUser[]>();

    for (const sec of sections) {
      const scoped = filterStudentsStrictlyForSection({
        users: safeUsers,
        enrollments,
        targetSection: {
          sectionId: sec.id,
          classId: sec.classId,
          className: sec.className,
          sectionName: sec.name,
          sectionLabel: sec.label,
        },
        includeSuspended: true,
      }).sort((a, b) => {
        const rollA = a.studentId || a.name || '';
        const rollB = b.studentId || b.name || '';
        return rollA.localeCompare(rollB);
      });

      const boys: AdminUser[] = [];
      const girls: AdminUser[] = [];
      for (const stu of scoped) {
        const enr = stu.uid ? activeEnrollmentByUid.get(stu.uid) : undefined;
        const resolvedGender = normalizeStudentGender(stu.gender ?? enr?.gender, 'male');
        if (resolvedGender === 'female') girls.push(stu);
        else boys.push(stu);
      }

      maleMap.set(sec.id, boys);
      femaleMap.set(sec.id, girls);
    }

    return { maleStudentsBySectionId: maleMap, femaleStudentsBySectionId: femaleMap };
  }, [sections, safeUsers, enrollments, activeEnrollmentByUid]);

  const resolveRepMapForRole = (
    role: 'cr' | 'gr',
    studentMap: Map<string, AdminUser[]>
  ): Map<string, ResolvedSectionCR> => {
    const isGR = role === 'gr';
    const short = isGR ? 'GR' : 'CR';
    const isActiveRepFn = (u: AdminUser) => (isGR ? isUserGR(u) : isUserCR(u));
    const map = new Map<string, ResolvedSectionCR>();

    for (const sec of sections) {
      const secStudents = studentMap.get(sec.id) || [];
      const repEmailKey = normalizeAcademicKey(isGR ? sec.assignedGREmail : sec.assignedCREmail);
      const repUid = String((isGR ? sec.assignedGRUid : sec.assignedCRUid) || '').trim();
      const repNameFallback = isGR ? sec.assignedGRName : sec.assignedCRName;
      const repEmailFallback = isGR ? sec.assignedGREmail : sec.assignedCREmail;

      let matchedUser: AdminUser | undefined =
        secStudents.find(
          (u) =>
            (repUid && (u.uid === repUid || u.id === repUid)) ||
            (repEmailKey && normalizeAcademicKey(u.email) === repEmailKey)
        ) || secStudents.find((u) => isActiveRepFn(u));

      if (!matchedUser && (repUid || repEmailKey)) {
        matchedUser = safeUsers.find(
          (u) =>
            isActiveRepFn(u) &&
            ((repUid && (u.uid === repUid || u.id === repUid)) ||
              (repEmailKey && normalizeAcademicKey(u.email) === repEmailKey))
        );
      }

      if (matchedUser && (isActiveRepFn(matchedUser) || repUid || repEmailKey)) {
        map.set(sec.id, {
          uid: String(matchedUser.uid || matchedUser.id),
          name: matchedUser.name,
          email: matchedUser.email,
          studentId: matchedUser.studentId,
          avatarUrl: matchedUser.avatarUrl,
          profileImage: matchedUser.profileImage ?? null,
          assignedClass: matchedUser.assignedClass || sec.label,
          grantedAt: isGR ? matchedUser.grAssignedAt : matchedUser.crAssignedAt,
          userRecord: matchedUser,
        });
      } else if (repUid || repNameFallback || repEmailFallback) {
        map.set(sec.id, {
          uid: repUid || String(repEmailFallback || ''),
          name: String(repNameFallback || repEmailFallback || `Active ${short}`),
          email: String(repEmailFallback || ''),
          assignedClass: sec.label,
          userRecord: null,
        });
      }
    }
    return map;
  };

  const activeCRBySectionId = useMemo(
    () => resolveRepMapForRole('cr', maleStudentsBySectionId),
    [sections, maleStudentsBySectionId, safeUsers]
  );

  const activeGRBySectionId = useMemo(
    () => resolveRepMapForRole('gr', femaleStudentsBySectionId),
    [sections, femaleStudentsBySectionId, safeUsers]
  );

  const coverageStats = useMemo(() => {
    let fullCoverage = 0;
    let missingCR = 0;
    let missingGR = 0;
    for (const sec of sections) {
      const cov = computeSectionRepresentativeCoverage({
        hasCR: activeCRBySectionId.has(sec.id),
        hasGR: activeGRBySectionId.has(sec.id),
      });
      if (cov.hasFullCoverage) fullCoverage += 1;
      if (cov.missingCR) missingCR += 1;
      if (cov.missingGR) missingGR += 1;
    }
    return {
      totalSections: sections.length,
      fullCoverage,
      missingCR,
      missingGR,
      activeCRs: activeCRBySectionId.size,
      activeGRs: activeGRBySectionId.size,
    };
  }, [sections, activeCRBySectionId, activeGRBySectionId]);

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

  const currentSectionBoys = useMemo(() => {
    if (!selectedSection) return [];
    return maleStudentsBySectionId.get(selectedSection.id) || [];
  }, [selectedSection, maleStudentsBySectionId]);

  const currentSectionGirls = useMemo(() => {
    if (!selectedSection) return [];
    return femaleStudentsBySectionId.get(selectedSection.id) || [];
  }, [selectedSection, femaleStudentsBySectionId]);

  const currentSectionStudents = isGRTab ? currentSectionGirls : currentSectionBoys;

  const filteredSectionStudents = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    if (!q) return currentSectionStudents;
    return currentSectionStudents.filter(
      (stu) =>
        stu.name.toLowerCase().includes(q) ||
        stu.email.toLowerCase().includes(q) ||
        (stu.studentId && stu.studentId.toLowerCase().includes(q))
    );
  }, [currentSectionStudents, searchTerm]);

  const selectedSectionBadge = selectedSection
    ? formatTeacherClassSectionBadge({
        className: selectedClass?.name || selectedSection.className,
        sectionName: selectedSection.name,
      })
    : '';

  const currentSectionActiveCR: ResolvedSectionCR | null = useMemo(() => {
    if (!selectedSection) return null;
    const fromMap = activeCRBySectionId.get(selectedSection.id) || null;
    if (!fromMap) return null;
    if (sectionCRRecord && sectionCRRecord.sectionId === selectedSection.id) {
      return {
        ...fromMap,
        grantedAt: fromMap.grantedAt || sectionCRRecord.grantedAt,
      };
    }
    return fromMap;
  }, [selectedSection, activeCRBySectionId, sectionCRRecord]);

  const currentSectionActiveGR: ResolvedSectionCR | null = useMemo(() => {
    if (!selectedSection) return null;
    const fromMap = activeGRBySectionId.get(selectedSection.id) || null;
    if (!fromMap) return null;
    if (sectionGRRecord && sectionGRRecord.sectionId === selectedSection.id) {
      return {
        ...fromMap,
        grantedAt: fromMap.grantedAt || sectionGRRecord.grantedAt,
      };
    }
    return fromMap;
  }, [selectedSection, activeGRBySectionId, sectionGRRecord]);

  const currentTabActiveRep = isGRTab ? currentSectionActiveGR : currentSectionActiveCR;
  const revokeModalRep = revokeModalTarget === 'gr' ? currentSectionActiveGR : currentSectionActiveCR;

  const showBanner = (type: 'success' | 'error', message: string) => {
    setFeedback({ type, message });
    window.setTimeout(() => {
      setFeedback((curr) => (curr?.message === message ? null : curr));
    }, 5500);
  };

  const handleConfirmAppoint = async () => {
    if (!selectedSection || !candidateForAppoint) return;
    const targetRole = candidateForAppoint.role;
    const targetShort = targetRole === 'gr' ? 'GR' : 'CR';
    const targetFull = targetRole === 'gr' ? 'Girl Representative' : 'Class Representative';
    const existingForRole = targetRole === 'gr' ? currentSectionActiveGR : currentSectionActiveCR;

    if (existingForRole) {
      setFeedback({
        type: 'error',
        message: `Revoke ${existingForRole.name}'s ${targetShort} role first before appointing another student in ${selectedSectionBadge}.`,
      });
      setCandidateForAppoint(null);
      return;
    }

    const candidateUid = String(
      candidateForAppoint.user.uid || candidateForAppoint.user.id || ''
    ).trim();
    if (!candidateUid) {
      showBanner('error', 'Selected student does not have a valid account UID.');
      return;
    }

    setIsSubmitting(true);
    try {
      const res =
        targetRole === 'gr'
          ? await appointSectionGR(selectedSection.id, candidateUid)
          : await appointSectionCR(selectedSection.id, candidateUid);
      if (!res.success) {
        showBanner('error', res.error || `Failed to appoint Section ${targetShort}.`);
        return;
      }

      if (res.appointment) {
        if (targetRole === 'gr') setSectionGRRecord(res.appointment);
        else setSectionCRRecord(res.appointment);
      }
      setLastConfirmedAppointment({
        role: targetRole,
        studentName: res.appointment?.name || candidateForAppoint.user.name,
        studentEmail: res.appointment?.email || candidateForAppoint.user.email,
        className: res.appointment?.className || selectedClass?.name || selectedSection.className,
        sectionName: res.appointment?.sectionName || selectedSection.name,
        grantedAt: res.appointment?.grantedAt || new Date().toISOString(),
      });
      setCandidateForAppoint(null);
      showBanner(
        'success',
        `Appointed ${candidateForAppoint.user.name} as ${targetFull} (${targetShort}) for ${selectedSectionBadge}. Student Portal access remains intact.`
      );
    } catch (err: any) {
      showBanner('error', err?.message || `Error while appointing Section ${targetShort}.`);
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleConfirmRevoke = async () => {
    if (!selectedSection || !revokeModalTarget || !revokeModalRep) return;
    const targetRole = revokeModalTarget;
    const targetShort = targetRole === 'gr' ? 'GR' : 'CR';
    const targetFull = targetRole === 'gr' ? 'Girl Representative' : 'Class Representative';

    setIsSubmitting(true);
    try {
      const cleanReason = revocationReason.trim() || 'Revoked by Master Administrator';
      const res =
        targetRole === 'gr'
          ? await revokeSectionGR(selectedSection.id, cleanReason)
          : await revokeSectionCR(selectedSection.id, cleanReason);
      if (!res.success) {
        showBanner('error', res.error || `Failed to revoke ${targetFull} role.`);
        return;
      }

      const revokedName = revokeModalRep.name;
      if (targetRole === 'gr') setSectionGRRecord(null);
      else setSectionCRRecord(null);
      setLastConfirmedAppointment(null);
      setRevokeModalTarget(null);
      setRevocationReason('');
      showBanner(
        'success',
        `Revoked ${targetShort} privileges for ${revokedName} in ${selectedSectionBadge}. Their Student Portal access remains active.`
      );
    } catch (err: any) {
      showBanner('error', err?.message || `Error while revoking ${targetShort} role.`);
    } finally {
      setIsSubmitting(false);
    }
  };

  const formatGrantedDate = (iso?: string) => {
    if (!iso) return null;
    const ms = Date.parse(iso);
    if (Number.isNaN(ms)) return null;
    return new Date(ms).toLocaleDateString(undefined, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    });
  };

  return (
    <div className="space-y-5 max-w-6xl mx-auto">
      {/* Header & Contextual Drill-Down Breadcrumb */}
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
                  setCandidateForAppoint(null);
                  setRevokeModalTarget(null);
                }}
                className="inline-flex items-center gap-1 text-[#493222] hover:underline cursor-pointer whitespace-nowrap"
              >
                <ArrowLeft className="w-3.5 h-3.5" />
                <span>{isUnifiedMode ? 'CR & GR Management' : `${repShort} Management`}</span>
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
                        setCandidateForAppoint(null);
                        setRevokeModalTarget(null);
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

          <h1 className="text-2xl sm:text-3xl font-extrabold text-[#38271C] tracking-tight">
            {selectedSection
              ? `${selectedSectionBadge} — ${isUnifiedMode ? 'CR & GR Representatives' : repFull}`
              : selectedClass
              ? `${selectedClass.name} — Select Section`
              : isUnifiedMode
              ? 'CR & GR Representative Management'
              : `${repFull} (${repShort}) Management`}
          </h1>

          <p className="text-xs text-[#806A56]">
            {selectedSection ? (
              <>
                Strictly scoped to{' '}
                <span className="font-semibold text-[#38271C]">{selectedSectionBadge}</span>
                <span className="mx-1.5" aria-hidden="true">·</span>
                <span className="font-mono tabular-nums font-semibold text-[#38271C]">
                  {currentSectionBoys.length}
                </span>{' '}
                Boys (CR)
                <span className="mx-1.5" aria-hidden="true">·</span>
                <span className="font-mono tabular-nums font-semibold text-[#38271C]">
                  {currentSectionGirls.length}
                </span>{' '}
                Girls (GR)
                <span className="mx-1.5" aria-hidden="true">·</span>
                1 CR (Boys) + 1 GR (Girls) per section
              </>
            ) : selectedClass ? (
              <>
                Select a section inside{' '}
                <span className="font-semibold text-[#38271C]">{selectedClass.name}</span> to
                assign or review both its Boys CR and Girls GR.
              </>
            ) : (
              <>
                Assign one Boys Class Representative (CR) and one Girls Representative (GR) for every section
                <span className="mx-1.5" aria-hidden="true">·</span>
                <span className="font-mono tabular-nums font-semibold text-[#38271C]">
                  {classes.length}
                </span>{' '}
                {classes.length === 1 ? 'Class' : 'Classes'}
                <span className="mx-1.5" aria-hidden="true">·</span>
                <span className="font-mono tabular-nums font-semibold text-[#38271C]">
                  {coverageStats.totalSections}
                </span>{' '}
                {coverageStats.totalSections === 1 ? 'Section' : 'Sections'}
              </>
            )}
          </p>
        </div>
      </div>

      {/* Unified Coverage Strip (Level 1 Overview) */}
      {isUnifiedMode && !selectedClass && sections.length > 0 && (
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
          <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl p-4">
            <span className="text-[11px] font-bold text-[#806A56] uppercase tracking-wider block">
              Total Sections
            </span>
            <div className="mt-1 flex items-baseline justify-between">
              <span className="text-2xl font-bold text-[#38271C] tabular-nums">
                {coverageStats.totalSections}
              </span>
              <span className="text-[11px] text-[#806A56]">
                {coverageStats.activeCRs} CR · {coverageStats.activeGRs} GR
              </span>
            </div>
          </div>

          <div className="bg-[#EAF2E9]/70 border border-[#C5DEC3] rounded-2xl p-4">
            <span className="text-[11px] font-bold text-[#4E694C] uppercase tracking-wider block">
              Both Assigned (CR + GR)
            </span>
            <div className="mt-1 flex items-baseline justify-between">
              <span className="text-2xl font-bold text-[#2F4F2E] tabular-nums">
                {coverageStats.fullCoverage} / {coverageStats.totalSections}
              </span>
              <span className="text-[11px] font-semibold text-[#4E694C]">Full coverage</span>
            </div>
          </div>

          <div
            className={`border rounded-2xl p-4 ${
              coverageStats.missingCR > 0
                ? 'bg-[#FFF3CD]/60 border-[#F0D597]'
                : 'bg-[#FFF9F1] border-[#E6D8C7]'
            }`}
          >
            <span
              className={`text-[11px] font-bold uppercase tracking-wider block ${
                coverageStats.missingCR > 0 ? 'text-[#856404]' : 'text-[#806A56]'
              }`}
            >
              Missing CR (Boys)
            </span>
            <div className="mt-1 flex items-baseline justify-between">
              <span className="text-2xl font-bold text-[#38271C] tabular-nums">
                {coverageStats.missingCR}
              </span>
              <span className="text-[11px] font-semibold text-[#856404]">
                {coverageStats.missingCR > 0 ? 'Needs CR' : 'All assigned'}
              </span>
            </div>
          </div>

          <div
            className={`border rounded-2xl p-4 ${
              coverageStats.missingGR > 0
                ? 'bg-[#FFF3CD]/60 border-[#F0D597]'
                : 'bg-[#FFF9F1] border-[#E6D8C7]'
            }`}
          >
            <span
              className={`text-[11px] font-bold uppercase tracking-wider block ${
                coverageStats.missingGR > 0 ? 'text-[#856404]' : 'text-[#806A56]'
              }`}
            >
              Missing GR (Girls)
            </span>
            <div className="mt-1 flex items-baseline justify-between">
              <span className="text-2xl font-bold text-[#38271C] tabular-nums">
                {coverageStats.missingGR}
              </span>
              <span className="text-[11px] font-semibold text-[#856404]">
                {coverageStats.missingGR > 0 ? 'Needs GR' : 'All assigned'}
              </span>
            </div>
          </div>
        </div>
      )}

      {/* Backend-Confirmed CR/GR Appointment Summary Card */}
      {lastConfirmedAppointment && (
        <div
          role="status"
          className="bg-[#EAF2E9] border border-[#B9D5B7] rounded-2xl p-4 space-y-3 shadow-xs"
        >
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <div className="w-9 h-9 rounded-xl bg-[#4E694C] text-white flex items-center justify-center shrink-0">
                <CheckCircle2 className="w-5 h-5" />
              </div>
              <div>
                <h3 className="text-xs font-extrabold uppercase tracking-wider text-[#2F4F2E]">
                  {lastConfirmedAppointment.role.toUpperCase()} Successfully Assigned
                </h3>
                <p className="text-[11px] text-[#3D5C3B]">
                  Committed to Firestore · Student Portal remains active alongside{' '}
                  {lastConfirmedAppointment.role.toUpperCase()} Workspace.
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setLastConfirmedAppointment(null)}
              aria-label="Dismiss representative confirmation"
              className="p-1 rounded-lg text-[#3D5C3B] hover:bg-black/5 cursor-pointer shrink-0"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-5 gap-2 text-xs">
            <div className="bg-white/90 border border-[#C5DEC3] rounded-xl px-3 py-2 col-span-2 sm:col-span-1">
              <span className="text-[10px] font-semibold text-[#668064] uppercase block">Student</span>
              <span className="font-bold text-[#38271C] truncate block">
                {lastConfirmedAppointment.studentName}
              </span>
            </div>
            <div className="bg-white/90 border border-[#C5DEC3] rounded-xl px-3 py-2">
              <span className="text-[10px] font-semibold text-[#668064] uppercase block">Role</span>
              <span className="font-bold text-[#38271C] block">
                {lastConfirmedAppointment.role === 'gr'
                  ? 'Girl Representative (Girls)'
                  : 'Class Representative (Boys)'}
              </span>
            </div>
            <div className="bg-white/90 border border-[#C5DEC3] rounded-xl px-3 py-2">
              <span className="text-[10px] font-semibold text-[#668064] uppercase block">Class</span>
              <span className="font-bold text-[#38271C] truncate block">
                {lastConfirmedAppointment.className}
              </span>
            </div>
            <div className="bg-white/90 border border-[#C5DEC3] rounded-xl px-3 py-2">
              <span className="text-[10px] font-semibold text-[#668064] uppercase block">Section</span>
              <span className="font-bold text-[#38271C] truncate block">
                Section {lastConfirmedAppointment.sectionName.replace(/^section\s+/i, '')}
              </span>
            </div>
            <div className="bg-white/90 border border-[#C5DEC3] rounded-xl px-3 py-2">
              <span className="text-[10px] font-semibold text-[#668064] uppercase block">Status</span>
              <span className="font-bold text-[#4E694C] block">Active</span>
            </div>
          </div>
        </div>
      )}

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

      {/* LEVEL 3 TOP ANCHOR: PAIRED BOYS CR + GIRLS GR CARDS */}
      {selectedClass && selectedSection && (
        <div className={`grid gap-4 ${isUnifiedMode ? 'grid-cols-1 md:grid-cols-2' : 'grid-cols-1'}`}>
          {(isUnifiedMode || !isGRTab) && (
            <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl p-5 flex flex-col justify-between gap-3">
              <div className="flex items-center justify-between gap-2">
                <span className="px-2.5 py-0.5 bg-[#493222] text-[#FFF9F1] text-[10px] font-bold rounded-md uppercase tracking-wider">
                  Boys Rep · CR
                </span>
                {currentSectionActiveCR ? (
                  <span className="px-2.5 py-0.5 bg-[#EAF2E9] text-[#4E694C] border border-[#C5DEC3] text-[10px] font-bold rounded-md">
                    Active · Boys Track
                  </span>
                ) : (
                  <span className="px-2.5 py-0.5 bg-[#FFF3CD] text-[#856404] border border-[#F0D597] text-[10px] font-bold rounded-md inline-flex items-center gap-1">
                    <AlertTriangle className="w-3 h-3" /> Missing CR
                  </span>
                )}
              </div>

              {currentSectionActiveCR ? (
                <div className="flex items-center justify-between gap-3">
                  <div className="flex items-center gap-3 min-w-0">
                    <UserAvatar
                      name={currentSectionActiveCR.name}
                      target={{
                        uid: currentSectionActiveCR.uid,
                        email: currentSectionActiveCR.email,
                        assignedClass: currentSectionActiveCR.assignedClass || selectedSection.label,
                        profileImage: currentSectionActiveCR.profileImage ?? null,
                      }}
                      viewer={effectiveViewer}
                      portalContext="admin_portal"
                      fallbackAvatarUrl={currentSectionActiveCR.avatarUrl}
                      size="md"
                      shape="circle"
                      tone="dark"
                    />
                    <div className="min-w-0">
                      <h2 className="text-sm font-bold text-[#38271C] truncate">
                        {currentSectionActiveCR.name}
                      </h2>
                      <div className="text-[11px] text-[#806A56] font-mono truncate">
                        {currentSectionActiveCR.studentId ? `${currentSectionActiveCR.studentId} · ` : ''}
                        {currentSectionActiveCR.email}
                      </div>
                      {formatGrantedDate(currentSectionActiveCR.grantedAt) && (
                        <div className="text-[10px] text-[#668064] font-semibold mt-0.5">
                          Appointed {formatGrantedDate(currentSectionActiveCR.grantedAt)}
                        </div>
                      )}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setRevocationReason('');
                      setRevokeModalTarget('cr');
                    }}
                    className="min-h-[38px] px-3 py-1.5 bg-[#FDE8E4] hover:bg-[#C84B31] text-[#C84B31] hover:text-[#FFF9F1] border border-[#F2C0B6] hover:border-[#C84B31] text-xs font-bold rounded-xl transition-colors inline-flex items-center gap-1.5 cursor-pointer shrink-0"
                  >
                    <UserX className="w-3.5 h-3.5" />
                    <span>Revoke CR</span>
                  </button>
                </div>
              ) : (
                <div className="flex items-center justify-between gap-3">
                  <p className="text-xs text-[#806A56]">
                    No Boys Class Representative appointed yet. Select a male student below to mark Boys attendance.
                  </p>
                  {isUnifiedMode && effectiveRepTab !== 'cr' && (
                    <button
                      type="button"
                      onClick={() => setActiveRepTab('cr')}
                      className="px-3 py-1.5 bg-[#493222] text-[#FFF9F1] text-xs font-bold rounded-xl cursor-pointer shrink-0"
                    >
                      Select CR
                    </button>
                  )}
                </div>
              )}
            </div>
          )}

          {(isUnifiedMode || isGRTab) && (
            <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl p-5 flex flex-col justify-between gap-3">
              <div className="flex items-center justify-between gap-2">
                <span className="px-2.5 py-0.5 bg-[#668064] text-[#FFF9F1] text-[10px] font-bold rounded-md uppercase tracking-wider">
                  Girls Rep · GR
                </span>
                {currentSectionActiveGR ? (
                  <span className="px-2.5 py-0.5 bg-[#EAF2E9] text-[#4E694C] border border-[#C5DEC3] text-[10px] font-bold rounded-md">
                    Active · Girls Track
                  </span>
                ) : (
                  <span className="px-2.5 py-0.5 bg-[#FFF3CD] text-[#856404] border border-[#F0D597] text-[10px] font-bold rounded-md inline-flex items-center gap-1">
                    <AlertTriangle className="w-3 h-3" /> Missing GR
                  </span>
                )}
              </div>

              {currentSectionActiveGR ? (
                <div className="flex items-center justify-between gap-3">
                  <div className="flex items-center gap-3 min-w-0">
                    <UserAvatar
                      name={currentSectionActiveGR.name}
                      target={{
                        uid: currentSectionActiveGR.uid,
                        email: currentSectionActiveGR.email,
                        assignedClass: currentSectionActiveGR.assignedClass || selectedSection.label,
                        profileImage: currentSectionActiveGR.profileImage ?? null,
                      }}
                      viewer={effectiveViewer}
                      portalContext="admin_portal"
                      fallbackAvatarUrl={currentSectionActiveGR.avatarUrl}
                      size="md"
                      shape="circle"
                      tone="dark"
                    />
                    <div className="min-w-0">
                      <h2 className="text-sm font-bold text-[#38271C] truncate">
                        {currentSectionActiveGR.name}
                      </h2>
                      <div className="text-[11px] text-[#806A56] font-mono truncate">
                        {currentSectionActiveGR.studentId ? `${currentSectionActiveGR.studentId} · ` : ''}
                        {currentSectionActiveGR.email}
                      </div>
                      {formatGrantedDate(currentSectionActiveGR.grantedAt) && (
                        <div className="text-[10px] text-[#668064] font-semibold mt-0.5">
                          Appointed {formatGrantedDate(currentSectionActiveGR.grantedAt)}
                        </div>
                      )}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setRevocationReason('');
                      setRevokeModalTarget('gr');
                    }}
                    className="min-h-[38px] px-3 py-1.5 bg-[#FDE8E4] hover:bg-[#C84B31] text-[#C84B31] hover:text-[#FFF9F1] border border-[#F2C0B6] hover:border-[#C84B31] text-xs font-bold rounded-xl transition-colors inline-flex items-center gap-1.5 cursor-pointer shrink-0"
                  >
                    <UserX className="w-3.5 h-3.5" />
                    <span>Revoke GR</span>
                  </button>
                </div>
              ) : (
                <div className="flex items-center justify-between gap-3">
                  <p className="text-xs text-[#806A56]">
                    No Girl Representative appointed yet. Select a female student below to mark Girls attendance.
                  </p>
                  {isUnifiedMode && effectiveRepTab !== 'gr' && (
                    <button
                      type="button"
                      onClick={() => setActiveRepTab('gr')}
                      className="px-3 py-1.5 bg-[#668064] text-[#FFF9F1] text-xs font-bold rounded-xl cursor-pointer shrink-0"
                    >
                      Select GR
                    </button>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* Level 3 Segmented Roster Switcher (Boys CR vs Girls GR) */}
      {selectedClass && selectedSection && isUnifiedMode && (
        <div className="flex flex-wrap items-center gap-2 bg-[#EFE3D3]/60 p-1.5 rounded-2xl border border-[#E6D8C7] w-fit">
          <button
            type="button"
            onClick={() => setActiveRepTab('cr')}
            className={`px-4 py-2 rounded-xl text-xs font-bold transition-colors cursor-pointer flex items-center gap-2 ${
              effectiveRepTab === 'cr'
                ? 'bg-[#493222] text-[#FFF9F1] shadow-2xs'
                : 'text-[#806A56] hover:text-[#38271C]'
            }`}
          >
            <span>Boys Roster · CR ({currentSectionBoys.length})</span>
            {!currentSectionActiveCR && (
              <span className="px-1.5 py-0.5 text-[9px] rounded bg-[#FFF3CD] text-[#856404]">
                Missing
              </span>
            )}
          </button>
          <button
            type="button"
            onClick={() => setActiveRepTab('gr')}
            className={`px-4 py-2 rounded-xl text-xs font-bold transition-colors cursor-pointer flex items-center gap-2 ${
              effectiveRepTab === 'gr'
                ? 'bg-[#493222] text-[#FFF9F1] shadow-2xs'
                : 'text-[#806A56] hover:text-[#38271C]'
            }`}
          >
            <span>Girls Roster · GR ({currentSectionGirls.length})</span>
            {!currentSectionActiveGR && (
              <span className="px-1.5 py-0.5 text-[9px] rounded bg-[#FFF3CD] text-[#856404]">
                Missing
              </span>
            )}
          </button>
        </div>
      )}

      {/* Search / Filter Bar (Strictly scoped per level) */}
      <div className="relative max-w-md">
        <Search className="w-4 h-4 text-[#806A56] absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
        <input
          type="text"
          value={searchTerm}
          onChange={(e) => setSearchTerm(e.target.value)}
          placeholder={
            selectedSection
              ? `Filter ${genderStudentsPlural.toLowerCase()} in ${selectedSectionBadge} by name, roll no., or email...`
              : selectedClass
              ? `Search sections in ${selectedClass.name}...`
              : 'Search classes by name, code, or session...'
          }
          className="w-full pl-10 pr-4 py-2.5 min-h-[44px] bg-[#FFF9F1] border border-[#E6D8C7] rounded-xl text-xs text-[#38271C] placeholder:text-[#806A56]/70 focus:outline-none focus:ring-2 focus:ring-[#493222]/25 focus:border-[#493222]"
        />
      </div>

      {/* LEVEL 1: SELECT CLASS */}
      {!selectedClass ? (
        filteredClasses.length === 0 ? (
          <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl p-10 text-center space-y-3">
            <Layers className="w-9 h-9 text-[#806A56]/60 mx-auto" />
            <div className="space-y-1">
              <h2 className="text-base font-bold text-[#38271C]">
                {classes.length === 0 ? 'No Academic Classes Configured' : 'No Matching Classes'}
              </h2>
              <p className="text-xs text-[#806A56] max-w-md mx-auto">
                {classes.length === 0
                  ? 'Create classes and sections in Classes & Sections first. They will appear here automatically so you can appoint Boys CRs and Girls GRs per section.'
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
              const classBoysCount = childSections.reduce(
                (sum, sec) => sum + (maleStudentsBySectionId.get(sec.id)?.length || 0),
                0
              );
              const classGirlsCount = childSections.reduce(
                (sum, sec) => sum + (femaleStudentsBySectionId.get(sec.id)?.length || 0),
                0
              );
              const crCoveredCount = childSections.filter((sec) =>
                activeCRBySectionId.has(sec.id)
              ).length;
              const grCoveredCount = childSections.filter((sec) =>
                activeGRBySectionId.has(sec.id)
              ).length;
              const missingCRInClass = Math.max(0, childSections.length - crCoveredCount);
              const missingGRInClass = Math.max(0, childSections.length - grCoveredCount);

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
                  <div className="space-y-2.5">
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
                        {classBoysCount} Boys · {classGirlsCount} Girls
                      </span>
                    </div>

                    {childSections.length > 0 && (
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span
                          className={`px-2 py-0.5 text-[10px] font-bold rounded-md border ${
                            missingCRInClass === 0
                              ? 'bg-[#EAF2E9] text-[#4E694C] border-[#C5DEC3]'
                              : 'bg-[#FFF3CD] text-[#856404] border-[#F0D597]'
                          }`}
                        >
                          CR: {crCoveredCount}/{childSections.length}
                          {missingCRInClass > 0 ? ` (${missingCRInClass} Missing)` : ''}
                        </span>
                        <span
                          className={`px-2 py-0.5 text-[10px] font-bold rounded-md border ${
                            missingGRInClass === 0
                              ? 'bg-[#EAF2E9] text-[#4E694C] border-[#C5DEC3]'
                              : 'bg-[#FFF3CD] text-[#856404] border-[#F0D597]'
                          }`}
                        >
                          GR: {grCoveredCount}/{childSections.length}
                          {missingGRInClass > 0 ? ` (${missingGRInClass} Missing)` : ''}
                        </span>
                      </div>
                    )}
                  </div>

                  <div className="pt-3 border-t border-[#E6D8C7]/80 flex items-center justify-between text-xs font-bold text-[#493222]">
                    <span>Select Section</span>
                    <span className="text-[11px] font-medium text-[#806A56] truncate max-w-[55%]">
                      {childSections.length > 0
                        ? childSections
                            .map((s) => s.name)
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
        /* LEVEL 2: SELECT SECTION */
        currentClassSections.length === 0 ? (
          <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl p-10 text-center space-y-3">
            <Layers className="w-9 h-9 text-[#806A56]/60 mx-auto" />
            <div className="space-y-1">
              <h2 className="text-base font-bold text-[#38271C]">
                No Sections Inside {selectedClass.name}
              </h2>
              <p className="text-xs text-[#806A56] max-w-md mx-auto">
                Add sections to {selectedClass.name} in Classes &amp; Sections first, then return
                here to manage section CR and GR representatives.
              </p>
            </div>
            {onNavigateToClasses && (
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
            {currentClassSections.map((sec) => {
              const boysCount = maleStudentsBySectionId.get(sec.id)?.length || 0;
              const girlsCount = femaleStudentsBySectionId.get(sec.id)?.length || 0;
              const secCR = activeCRBySectionId.get(sec.id) || null;
              const secGR = activeGRBySectionId.get(sec.id) || null;
              const coverage = computeSectionRepresentativeCoverage({
                hasCR: Boolean(secCR),
                hasGR: Boolean(secGR),
              });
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
                    setCandidateForAppoint(null);
                  }}
                  className="group text-left bg-[#FFF9F1] border border-[#E6D8C7] hover:border-[#493222] rounded-2xl p-5 flex flex-col justify-between gap-4 transition-colors cursor-pointer"
                >
                  <div className="space-y-3">
                    <div className="flex items-start justify-between gap-3">
                      <div>
                        <h2 className="text-base font-bold text-[#38271C] group-hover:text-[#493222]">
                          {badge}
                        </h2>
                        <p className="text-xs text-[#806A56] mt-0.5 font-mono tabular-nums">
                          {boysCount} Boys · {girlsCount} Girls
                        </p>
                      </div>
                      <ChevronRight className="w-4 h-4 text-[#806A56] group-hover:text-[#493222] group-hover:translate-x-0.5 transition-transform shrink-0 mt-1" />
                    </div>

                    {/* Missing Badges Highlight */}
                    {(coverage.missingCR || coverage.missingGR) ? (
                      <div className="flex flex-wrap items-center gap-1.5">
                        {coverage.missingCR && (
                          <span className="px-2 py-0.5 bg-[#FFF3CD] text-[#856404] border border-[#F0D597] text-[10px] font-bold rounded-md inline-flex items-center gap-1">
                            <AlertTriangle className="w-3 h-3" /> Missing CR
                          </span>
                        )}
                        {coverage.missingGR && (
                          <span className="px-2 py-0.5 bg-[#FFF3CD] text-[#856404] border border-[#F0D597] text-[10px] font-bold rounded-md inline-flex items-center gap-1">
                            <AlertTriangle className="w-3 h-3" /> Missing GR
                          </span>
                        )}
                      </div>
                    ) : (
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 bg-[#EAF2E9] text-[#4E694C] border border-[#C5DEC3] text-[10px] font-bold rounded-md">
                        <CheckCircle2 className="w-3 h-3" /> Both CR &amp; GR Assigned
                      </span>
                    )}

                    {/* Paired Representative Summaries */}
                    <div className="space-y-1.5 text-xs">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span className="px-1.5 py-0.5 bg-[#493222] text-[#FFF9F1] text-[9px] font-bold rounded shrink-0">
                          CR
                        </span>
                        {secCR ? (
                          <span className="font-semibold text-[#38271C] truncate">
                            {secCR.name}
                          </span>
                        ) : (
                          <span className="text-[#856404] font-medium">Unassigned (Boys)</span>
                        )}
                      </div>

                      <div className="flex items-center gap-1.5 min-w-0">
                        <span className="px-1.5 py-0.5 bg-[#668064] text-[#FFF9F1] text-[9px] font-bold rounded shrink-0">
                          GR
                        </span>
                        {secGR ? (
                          <span className="font-semibold text-[#38271C] truncate">
                            {secGR.name}
                          </span>
                        ) : (
                          <span className="text-[#856404] font-medium">Unassigned (Girls)</span>
                        )}
                      </div>
                    </div>
                  </div>

                  <div className="pt-3 border-t border-[#E6D8C7]/80 flex items-center justify-between text-xs font-bold text-[#493222]">
                    <span>Manage CR &amp; GR</span>
                    <ShieldCheck className="w-4 h-4 text-[#806A56] group-hover:text-[#493222]" />
                  </div>
                </button>
              );
            })}
          </div>
        )
      ) : (
        /* LEVEL 3: SECTION STUDENTS & CR/GR APPOINTMENT */
        currentSectionStudents.length === 0 ? (
          <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl p-10 text-center space-y-3">
            <Users className="w-9 h-9 text-[#806A56]/60 mx-auto" />
            <div className="space-y-1">
              <h2 className="text-base font-bold text-[#38271C]">
                No {genderStudentLabel.toLowerCase()} students registered in {selectedSectionBadge} yet
              </h2>
              <p className="text-xs text-[#806A56] max-w-md mx-auto">
                Only {genderStudentLabel.toLowerCase()} students officially enrolled in {selectedSectionBadge} can be appointed as its{' '}
                {repFull}. Once {genderStudentLabel.toLowerCase()} students register and verify their accounts for this
                section, they will appear here.
              </p>
            </div>
          </div>
        ) : filteredSectionStudents.length === 0 ? (
          <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl p-8 text-center space-y-2">
            <Users className="w-8 h-8 text-[#806A56]/60 mx-auto" />
            <h2 className="text-sm font-bold text-[#38271C]">No Matching {genderStudentsPlural} in Section</h2>
            <p className="text-xs text-[#806A56]">
              No registered {genderStudentLabel.toLowerCase()} student in {selectedSectionBadge} matched "{searchTerm.trim()}".
            </p>
          </div>
        ) : (
          <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl overflow-hidden divide-y divide-[#E6D8C7]">
            <div className="px-5 py-3 bg-[#EFE3D3]/60 flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="font-bold text-[#38271C]">
                Registered {genderStudentsPlural} in {selectedSectionBadge} ({repShort} Candidates)
              </span>
              <span className="font-mono tabular-nums text-[#806A56]">
                {filteredSectionStudents.length} of {currentSectionStudents.length} shown
              </span>
            </div>

            {filteredSectionStudents.map((stu) => {
              const stuUid = String(stu.uid || stu.id || '').trim();
              const stuEmailKey = normalizeAcademicKey(stu.email);
              const isThisStudentRep = Boolean(
                currentTabActiveRep &&
                  ((currentTabActiveRep.uid &&
                    (currentTabActiveRep.uid === stuUid || currentTabActiveRep.uid === stu.id)) ||
                    (currentTabActiveRep.email &&
                      normalizeAcademicKey(currentTabActiveRep.email) === stuEmailKey))
              );
              const isSuspended = stu.status === 'suspended';
              const activeEnrollment = stuUid ? activeEnrollmentByUid.get(stuUid) : undefined;
              const cannotAppoint = Boolean(currentTabActiveRep) || isSuspended;

              return (
                <div
                  key={stu.id}
                  className={`px-5 py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3 transition-colors ${
                    isThisStudentRep ? 'bg-[#EAF2E9]/50' : 'hover:bg-[#F8F0E5]/70'
                  }`}
                >
                  <div className="flex items-center gap-3 min-w-0">
                    <UserAvatar
                      name={stu.name}
                      target={{
                        uid: stu.uid,
                        id: stu.id,
                        email: stu.email,
                        assignedClass: activeEnrollment?.assignedClass || stu.assignedClass,
                        profileImage: stu.profileImage ?? null,
                      }}
                      viewer={effectiveViewer}
                      portalContext="admin_portal"
                      fallbackAvatarUrl={stu.avatarUrl}
                      size="sm"
                      shape="circle"
                      tone="dark"
                    />
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                        <span className="text-sm font-bold text-[#38271C] truncate">
                          {stu.name}
                        </span>
                        {isThisStudentRep && (
                          <span className="text-[11px] font-bold text-[#668064]">
                            · Active Section {repShort}
                          </span>
                        )}
                        {isSuspended && (
                          <span className="text-[11px] font-bold text-[#C84B31]">
                            · Suspended
                          </span>
                        )}
                      </div>
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-[#806A56]">
                        {stu.studentId && (
                          <>
                            <span className="font-mono font-semibold text-[#493222]">
                              {stu.studentId}
                            </span>
                            <span aria-hidden="true">·</span>
                          </>
                        )}
                        <span className="font-mono truncate">{stu.email}</span>
                      </div>
                    </div>
                  </div>

                  <div className="flex items-center justify-end gap-2 shrink-0">
                    {isThisStudentRep ? (
                      <button
                        type="button"
                        onClick={() => {
                          setRevocationReason('');
                          setRevokeModalTarget(effectiveRepTab);
                        }}
                        className="min-h-[40px] px-3.5 py-2 bg-[#FDE8E4] hover:bg-[#C84B31] text-[#C84B31] hover:text-[#FFF9F1] border border-[#F2C0B6] hover:border-[#C84B31] text-xs font-bold rounded-xl transition-colors inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
                      >
                        <UserX className="w-3.5 h-3.5" />
                        <span>Revoke {repShort} Role</span>
                      </button>
                    ) : isSuspended ? (
                      <span className="text-[11px] font-medium text-[#806A56]">
                        Suspended account ineligible
                      </span>
                    ) : currentTabActiveRep ? (
                      <div className="flex items-center gap-2">
                        <span className="text-[11px] text-[#806A56]">
                          Revoke current {repShort} first
                        </span>
                        <button
                          type="button"
                          disabled
                          className="min-h-[40px] px-3.5 py-2 bg-[#EFE3D3] text-[#806A56] border border-[#E6D8C7] text-xs font-bold rounded-xl opacity-60 cursor-not-allowed whitespace-nowrap"
                        >
                          Grant {repShort} Role
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        disabled={cannotAppoint}
                        onClick={() => setCandidateForAppoint({ user: stu, role: effectiveRepTab })}
                        className="min-h-[40px] px-4 py-2 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] text-xs font-bold rounded-xl transition-colors inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
                      >
                        <UserCheck className="w-3.5 h-3.5" />
                        <span>Grant {repShort} Role</span>
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )
      )}

      {/* CONFIRM APPOINT CR/GR MODAL */}
      {candidateForAppoint && selectedSection && (
        <div className="fixed inset-0 z-50 bg-[#2E1F14]/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl p-6 w-full max-w-md shadow-2xl relative space-y-4">
            <button
              type="button"
              onClick={() => !isSubmitting && setCandidateForAppoint(null)}
              disabled={isSubmitting}
              aria-label="Close appointment confirmation"
              className="absolute right-4 top-4 p-1 text-[#806A56] hover:text-[#38271C] cursor-pointer"
            >
              <X className="w-5 h-5" />
            </button>

            <div className="flex items-start gap-3">
              <div className="w-10 h-10 rounded-xl bg-[#EAF2E9] border border-[#C5DEC3] text-[#668064] flex items-center justify-center shrink-0">
                <ShieldCheck className="w-5 h-5" />
              </div>
              <div>
                <h2 className="text-base font-bold text-[#38271C]">
                  Appoint Section {candidateForAppoint.role === 'gr' ? 'Girl Representative' : 'Class Representative'}
                </h2>
                <p className="text-xs text-[#806A56] mt-0.5">
                  Target section: <strong className="text-[#38271C]">{selectedSectionBadge}</strong>
                </p>
              </div>
            </div>

            <div className="bg-white border border-[#E6D8C7] rounded-2xl p-4 space-y-2 text-xs">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[#806A56]">Student Name</span>
                <strong className="text-[#38271C]">{candidateForAppoint.user.name}</strong>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-[#806A56]">Gender Scope</span>
                <strong className="text-[#38271C]">
                  {candidateForAppoint.role === 'gr'
                    ? 'Female (Girls attendance)'
                    : 'Male (Boys attendance)'}
                </strong>
              </div>
              {candidateForAppoint.user.studentId && (
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[#806A56]">Roll Number</span>
                  <span className="font-mono font-semibold text-[#38271C]">
                    {candidateForAppoint.user.studentId}
                  </span>
                </div>
              )}
              <div className="flex items-center justify-between gap-2">
                <span className="text-[#806A56]">Email</span>
                <span className="font-mono text-[#38271C] truncate max-w-[230px]">
                  {candidateForAppoint.user.email}
                </span>
              </div>
              <div className="flex items-center justify-between gap-2 pt-2 border-t border-[#E6D8C7]/60">
                <span className="text-[#806A56]">Account UID</span>
                <span className="font-mono text-[11px] text-[#493222] truncate max-w-[230px]">
                  {candidateForAppoint.user.uid || candidateForAppoint.user.id}
                </span>
              </div>
            </div>

            <div className="p-3 bg-[#F8F0E5] border border-[#E6D8C7] rounded-xl text-xs text-[#493222] leading-relaxed">
              This student will gain {candidateForAppoint.role.toUpperCase()} Workspace authority to record daily{' '}
              {candidateForAppoint.role === 'gr' ? 'Girls attendance' : 'Boys attendance'}{' '}
              for <strong>{selectedSectionBadge}</strong> while retaining full Student Portal access.
            </div>

            <div className="flex items-center justify-end gap-2.5 pt-2 border-t border-[#E6D8C7]">
              <button
                type="button"
                onClick={() => setCandidateForAppoint(null)}
                disabled={isSubmitting}
                className="min-h-[42px] px-4 py-2 border border-[#D8C7B4] rounded-xl text-xs font-bold text-[#806A56] hover:bg-white cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleConfirmAppoint}
                disabled={isSubmitting}
                className="min-h-[42px] px-5 py-2 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] text-xs font-bold rounded-xl inline-flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50"
              >
                {isSubmitting ? (
                  <>
                    <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                    <span>Appointing...</span>
                  </>
                ) : (
                  <>
                    <UserCheck className="w-3.5 h-3.5" />
                    <span>Confirm &amp; Grant {candidateForAppoint.role.toUpperCase()} Role</span>
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* RED DANGER CONFIRMATION MODAL: REVOKE CR/GR ROLE */}
      {revokeModalTarget && selectedSection && revokeModalRep && (
        <div
          className="fixed inset-0 z-50 bg-[#2E1F14]/70 backdrop-blur-xs flex items-center justify-center p-4"
          onClick={(e) => {
            if (e.target === e.currentTarget && !isSubmitting) {
              setRevokeModalTarget(null);
            }
          }}
        >
          <div className="bg-[#FFF9F1] border-2 border-[#C84B31] rounded-3xl p-6 w-full max-w-md shadow-2xl relative space-y-4">
            <button
              type="button"
              onClick={() => !isSubmitting && setRevokeModalTarget(null)}
              disabled={isSubmitting}
              aria-label="Close revocation confirmation"
              className="absolute right-4 top-4 p-1 text-[#806A56] hover:text-[#38271C] cursor-pointer"
            >
              <X className="w-5 h-5" />
            </button>

            <div className="flex items-start gap-3">
              <div className="w-10 h-10 rounded-xl bg-[#FDE8E4] border border-[#F2C0B6] text-[#C84B31] flex items-center justify-center shrink-0">
                <AlertTriangle className="w-5 h-5 text-[#C84B31]" />
              </div>
              <div>
                <h3 className="font-bold text-base text-[#38271C]">
                  Revoke {revokeModalTarget.toUpperCase()} Privileges
                </h3>
                <p className="text-xs text-[#806A56] mt-0.5">
                  Terminate {revokeModalTarget === 'gr' ? 'Girl Representative' : 'Class Representative'} authority for{' '}
                  {selectedSectionBadge}
                </p>
              </div>
            </div>

            <div className="bg-white border border-[#E6D8C7] rounded-2xl p-3.5 space-y-2 text-xs">
              <div className="flex justify-between items-start gap-2">
                <div className="min-w-0">
                  <span className="text-[10px] text-[#806A56] block">
                    Active {revokeModalTarget.toUpperCase()} Account
                  </span>
                  <strong className="text-[#38271C] text-sm block truncate">
                    {revokeModalRep.name}
                  </strong>
                  <span className="block text-[11px] font-mono text-[#806A56] truncate">
                    {revokeModalRep.email}
                  </span>
                </div>
                <span className="font-mono text-[11px] font-bold text-[#493222] shrink-0">
                  {selectedSectionBadge}
                </span>
              </div>
              <div className="pt-2 border-t border-[#E6D8C7]/50 text-[10px] font-mono text-[#806A56] flex items-center justify-between gap-2">
                <span className="truncate">UID: {revokeModalRep.uid}</span>
                <span className="text-[#C84B31] font-bold uppercase shrink-0">
                  Revocation Pending
                </span>
              </div>
            </div>

            <div className="p-3 bg-[#FDE8E4] border border-[#F2C0B6] rounded-xl text-xs text-[#7A2312] space-y-1">
              <div className="font-bold flex items-center gap-1.5 text-[#C84B31]">
                <AlertCircle className="w-4 h-4 shrink-0" />
                <span>Immediate {revokeModalTarget.toUpperCase()} Workspace Termination</span>
              </div>
              <p className="text-[11px] leading-relaxed">
                Revoking ends {revokeModalTarget.toUpperCase()} Workspace and daily{' '}
                {revokeModalTarget === 'gr' ? 'Girls attendance' : 'Boys attendance'} marking access
                immediately. The student&apos;s enrolled courses and Student Portal access remain
                100% intact.
              </p>
            </div>

            <div>
              <label className="text-xs font-bold text-[#38271C] block mb-1">
                Reason for Revocation (Audited)
              </label>
              <input
                type="text"
                placeholder="e.g. Semester completed / Scope transferred / Voluntary step-down"
                value={revocationReason}
                onChange={(e) => setRevocationReason(e.target.value)}
                disabled={isSubmitting}
                className="w-full px-3 py-2.5 min-h-[42px] bg-white border border-[#D8C7B4] rounded-xl text-xs text-[#38271C] focus:outline-none focus:ring-2 focus:ring-[#C84B31]"
              />
            </div>

            <div className="flex items-center justify-end gap-2.5 pt-2 border-t border-[#E6D8C7]">
              <button
                type="button"
                onClick={() => setRevokeModalTarget(null)}
                disabled={isSubmitting}
                className="min-h-[42px] px-4 py-2 border border-[#D8C7B4] rounded-xl text-xs font-bold text-[#806A56] hover:bg-white cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleConfirmRevoke}
                disabled={isSubmitting}
                className="min-h-[42px] px-5 py-2 bg-[#C84B31] hover:bg-[#a53b24] text-[#FFF9F1] text-xs font-bold rounded-xl inline-flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50"
              >
                {isSubmitting ? (
                  <>
                    <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                    <span>Revoking...</span>
                  </>
                ) : (
                  <span>Confirm &amp; Revoke {revokeModalTarget.toUpperCase()} Role</span>
                )}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
