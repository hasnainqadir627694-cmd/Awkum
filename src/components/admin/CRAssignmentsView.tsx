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
import { UserAvatar } from '../common/UserAvatar';

interface CRAssignmentsViewProps {
  users: AdminUser[];
  viewer?: AdminUser;
  adminEmail?: string;
  representativeMode?: RepresentativeRoleType;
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
  representativeMode = 'cr',
  onNavigateToClasses,
  initialSelectedClass = null,
}) => {
  const isGRMode = representativeMode === 'gr';
  const requiredGender = isGRMode ? 'female' : 'male';
  const repShort = isGRMode ? 'GR' : 'CR';
  const repFull = isGRMode ? 'Girl Representative' : 'Class Representative';
  const repPlural = isGRMode ? 'GRs' : 'CRs';
  const repFullPlural = isGRMode ? 'Girl Representatives' : 'Class Representatives';
  const genderStudentLabel = isGRMode ? 'Female' : 'Male';
  const genderStudentsPlural = isGRMode ? 'Female Students' : 'Male Students';
  const genderStudentSingular = isGRMode ? 'Female Student' : 'Male Student';
  const trackLabel = isGRMode ? 'Girls attendance' : 'Boys attendance';

  const effectiveViewer: Partial<AdminUser> = viewer || { role: 'master_admin', email: adminEmail };

  const [classes, setClasses] = useState<AcademicClass[]>([]);
  const [sections, setSections] = useState<AcademicSection[]>([]);
  const [enrollments, setEnrollments] = useState<StudentEnrollment[]>([]);

  // 3-Level Drill-Down Navigation: Class -> Section -> Section Students & CR Governance
  const [selectedClassId, setSelectedClassId] = useState<string | null>(null);
  const [selectedSectionId, setSelectedSectionId] = useState<string | null>(null);
  const [searchTerm, setSearchTerm] = useState('');
  const [appliedInitialDeepLink, setAppliedInitialDeepLink] = useState<string | null>(null);

  // Level 3 CR Appointment & Revocation Modals
  const [candidateForAppoint, setCandidateForAppoint] = useState<AdminUser | null>(null);
  const [showRevokeModal, setShowRevokeModal] = useState(false);
  const [revocationReason, setRevocationReason] = useState('');
  const [sectionCRRecord, setSectionCRRecord] = useState<SectionCRRecord | null>(null);

  const [isSubmitting, setIsSubmitting] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(
    null
  );
  const [lastConfirmedCRAppointment, setLastConfirmedCRAppointment] = useState<{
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

  // Cleanly reset drill-down if parent class or section is removed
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

  // Fetch authoritative CR/GR metadata (e.g. grantedAt timestamp) when entering Level 3
  useEffect(() => {
    let active = true;
    if (!selectedSectionId) {
      setSectionCRRecord(null);
      return;
    }
    const fetchDetails = isGRMode
      ? fetchSectionGRDetails(selectedSectionId).then((res) => (res.success ? res.activeGR || null : null))
      : fetchSectionCRDetails(selectedSectionId).then((res) => (res.success ? res.activeCR || null : null));

    fetchDetails
      .then((rec) => {
        if (!active) return;
        setSectionCRRecord(rec);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [selectedSectionId, isGRMode]);

  const sectionsByClassId = useMemo(() => {
    const map = new Map<string, AcademicSection[]>();
    sections.forEach((sec) => {
      const list = map.get(sec.classId) || [];
      list.push(sec);
      map.set(sec.classId, list);
    });
    map.forEach((arr) => arr.sort((a, b) => a.name.localeCompare(b.name)));
    return map;
  }, [sections]);

  const activeEnrollmentByUid = useMemo(
    () => buildActiveEnrollmentByUidMap(enrollments),
    [enrollments]
  );

  // Strictly scoped student list per section AND strictly filtered by gender (CR = Male only, GR = Female only)
  const studentsBySectionId = useMemo(() => {
    const map = new Map<string, AdminUser[]>();
    for (const sec of sections) {
      const list = filterStudentsStrictlyForSection({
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
      })
        .filter((u) => {
          const enr = u.uid ? activeEnrollmentByUid.get(u.uid) : undefined;
          const resolvedGender = normalizeStudentGender(u.gender ?? enr?.gender, 'male');
          return resolvedGender === requiredGender;
        })
        .sort((a, b) => {
          const rollA = a.studentId || a.name || '';
          const rollB = b.studentId || b.name || '';
          return rollA.localeCompare(rollB);
        });
      map.set(sec.id, list);
    }
    return map;
  }, [sections, safeUsers, enrollments, activeEnrollmentByUid, requiredGender]);

  // Resolve the single authoritative active CR or GR per section (if any)
  const activeCRBySectionId = useMemo(() => {
    const map = new Map<string, ResolvedSectionCR>();
    for (const sec of sections) {
      const secStudents = studentsBySectionId.get(sec.id) || [];
      const repEmailKey = normalizeAcademicKey(isGRMode ? sec.assignedGREmail : sec.assignedCREmail);
      const repUid = String((isGRMode ? sec.assignedGRUid : sec.assignedCRUid) || '').trim();
      const repNameFallback = isGRMode ? sec.assignedGRName : sec.assignedCRName;
      const repEmailFallback = isGRMode ? sec.assignedGREmail : sec.assignedCREmail;
      const isActiveRepFn = (u: AdminUser) => (isGRMode ? isUserGR(u) : isUserCR(u));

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
          grantedAt: isGRMode ? matchedUser.grAssignedAt : matchedUser.crAssignedAt,
          userRecord: matchedUser,
        });
      } else if (repUid || repNameFallback || repEmailFallback) {
        map.set(sec.id, {
          uid: repUid || String(repEmailFallback || ''),
          name: String(repNameFallback || repEmailFallback || `Active ${repShort}`),
          email: String(repEmailFallback || ''),
          assignedClass: sec.label,
          userRecord: null,
        });
      }
    }
    return map;
  }, [sections, studentsBySectionId, safeUsers, isGRMode, repShort]);

  const totalActiveCRs = activeCRBySectionId.size;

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

  const currentSectionStudents = useMemo(() => {
    if (!selectedSection) return [];
    return studentsBySectionId.get(selectedSection.id) || [];
  }, [selectedSection, studentsBySectionId]);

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

  const showBanner = (type: 'success' | 'error', message: string) => {
    setFeedback({ type, message });
    window.setTimeout(() => {
      setFeedback((curr) => (curr?.message === message ? null : curr));
    }, 5500);
  };

  const handleConfirmAppointCR = async () => {
    if (!selectedSection || !candidateForAppoint) return;
    if (currentSectionActiveCR) {
      setFeedback({
        type: 'error',
        message: `Revoke ${currentSectionActiveCR.name}'s ${repShort} role first before appointing another student in ${selectedSectionBadge}.`,
      });
      setCandidateForAppoint(null);
      return;
    }

    const candidateUid = String(candidateForAppoint.uid || candidateForAppoint.id || '').trim();
    if (!candidateUid) {
      showBanner('error', 'Selected student does not have a valid account UID.');
      return;
    }

    setIsSubmitting(true);
    try {
      const res = isGRMode
        ? await appointSectionGR(selectedSection.id, candidateUid)
        : await appointSectionCR(selectedSection.id, candidateUid);
      if (!res.success) {
        showBanner('error', res.error || `Failed to appoint Section ${repShort}.`);
        return;
      }

      if (res.appointment) {
        setSectionCRRecord(res.appointment);
      }
      setLastConfirmedCRAppointment({
        studentName: res.appointment?.name || candidateForAppoint.name,
        studentEmail: res.appointment?.email || candidateForAppoint.email,
        className: res.appointment?.className || selectedClass?.name || selectedSection.className,
        sectionName: res.appointment?.sectionName || selectedSection.name,
        grantedAt: res.appointment?.grantedAt || new Date().toISOString(),
      });
      setCandidateForAppoint(null);
      showBanner(
        'success',
        `Appointed ${candidateForAppoint.name} as ${repFull} for ${selectedSectionBadge}. Student Portal access remains intact.`
      );
    } catch (err: any) {
      showBanner('error', err?.message || `Error while appointing Section ${repShort}.`);
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleConfirmRevokeCR = async () => {
    if (!selectedSection || !currentSectionActiveCR) return;

    setIsSubmitting(true);
    try {
      const cleanReason = revocationReason.trim() || 'Revoked by Master Administrator';
      const res = isGRMode
        ? await revokeSectionGR(selectedSection.id, cleanReason)
        : await revokeSectionCR(selectedSection.id, cleanReason);
      if (!res.success) {
        showBanner('error', res.error || `Failed to revoke ${repFull} role.`);
        return;
      }

      const revokedName = currentSectionActiveCR.name;
      setSectionCRRecord(null);
      setLastConfirmedCRAppointment(null);
      setShowRevokeModal(false);
      setRevocationReason('');
      showBanner(
        'success',
        `Revoked ${repShort} privileges for ${revokedName} in ${selectedSectionBadge}. Their Student Portal access remains active.`
      );
    } catch (err: any) {
      showBanner('error', err?.message || `Error while revoking ${repShort} role.`);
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
                  setShowRevokeModal(false);
                }}
                className="inline-flex items-center gap-1 text-[#493222] hover:underline cursor-pointer whitespace-nowrap"
              >
                <ArrowLeft className="w-3.5 h-3.5" />
                <span>{repShort} Management</span>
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
                        setShowRevokeModal(false);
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
              ? `${selectedSectionBadge} — ${repFull}`
              : selectedClass
              ? `${selectedClass.name} — Select Section`
              : `${repFull} (${repShort}) Management`}
          </h1>

          <p className="text-xs text-[#806A56]">
            {selectedSection ? (
              <>
                Strictly scoped to{' '}
                <span className="font-semibold text-[#38271C]">{selectedSectionBadge}</span>
                <span className="mx-1.5" aria-hidden="true">·</span>
                <span className="font-mono tabular-nums font-semibold text-[#38271C]">
                  {currentSectionStudents.length}
                </span>{' '}
                Registered {currentSectionStudents.length === 1 ? genderStudentSingular : genderStudentsPlural}
                <span className="mx-1.5" aria-hidden="true">·</span>
                One active {repShort} permitted per section ({genderStudentLabel} students only)
              </>
            ) : selectedClass ? (
              <>
                Select a section inside{' '}
                <span className="font-semibold text-[#38271C]">{selectedClass.name}</span> to view
                its enrolled {genderStudentLabel.toLowerCase()} students and appoint or revoke a {repFull}.
              </>
            ) : (
              <>
                Select a class to inspect its sections and appoint verified section {repFullPlural} ({genderStudentLabel} students only)
                <span className="mx-1.5" aria-hidden="true">·</span>
                <span className="font-mono tabular-nums font-semibold text-[#38271C]">
                  {classes.length}
                </span>{' '}
                {classes.length === 1 ? 'Class' : 'Classes'}
                <span className="mx-1.5" aria-hidden="true">·</span>
                <span className="font-mono tabular-nums font-semibold text-[#38271C]">
                  {sections.length}
                </span>{' '}
                {sections.length === 1 ? 'Section' : 'Sections'}
                <span className="mx-1.5" aria-hidden="true">·</span>
                <span className="font-mono tabular-nums font-semibold text-[#668064]">
                  {totalActiveCRs}
                </span>{' '}
                Active {totalActiveCRs === 1 ? repShort : repPlural}
              </>
            )}
          </p>
        </div>
      </div>

      {/* Backend-Confirmed CR/GR Appointment Summary Card */}
      {lastConfirmedCRAppointment && (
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
                  {repShort} Successfully Assigned
                </h3>
                <p className="text-[11px] text-[#3D5C3B]">
                  Committed to Firestore · Student Portal remains active alongside {repShort} Workspace.
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setLastConfirmedCRAppointment(null)}
              aria-label={`Dismiss ${repShort} confirmation`}
              className="p-1 rounded-lg text-[#3D5C3B] hover:bg-black/5 cursor-pointer shrink-0"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-5 gap-2 text-xs">
            <div className="bg-white/90 border border-[#C5DEC3] rounded-xl px-3 py-2 col-span-2 sm:col-span-1">
              <span className="text-[10px] font-semibold text-[#668064] uppercase block">Student</span>
              <span className="font-bold text-[#38271C] truncate block">
                {lastConfirmedCRAppointment.studentName}
              </span>
            </div>
            <div className="bg-white/90 border border-[#C5DEC3] rounded-xl px-3 py-2">
              <span className="text-[10px] font-semibold text-[#668064] uppercase block">Role</span>
              <span className="font-bold text-[#38271C] block">{repFull}</span>
            </div>
            <div className="bg-white/90 border border-[#C5DEC3] rounded-xl px-3 py-2">
              <span className="text-[10px] font-semibold text-[#668064] uppercase block">Class</span>
              <span className="font-bold text-[#38271C] truncate block">
                {lastConfirmedCRAppointment.className}
              </span>
            </div>
            <div className="bg-white/90 border border-[#C5DEC3] rounded-xl px-3 py-2">
              <span className="text-[10px] font-semibold text-[#668064] uppercase block">Section</span>
              <span className="font-bold text-[#38271C] truncate block">
                Section {lastConfirmedCRAppointment.sectionName.replace(/^section\s+/i, '')}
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

      {/* LEVEL 3 TOP ANCHOR: CURRENT SECTION CR BANNER */}
      {selectedClass && selectedSection && (
        <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl p-5 space-y-3">
          {currentSectionActiveCR ? (
            <>
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                <div className="flex items-center gap-3.5 min-w-0">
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
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] font-bold text-[#668064]">
                      <span>Active Section {repFull}</span>
                      <span aria-hidden="true" className="text-[#806A56]">·</span>
                      <span className="text-[#493222] font-semibold">Student + {repShort} Access</span>
                    </div>
                    <h2 className="text-base font-bold text-[#38271C] truncate">
                      {currentSectionActiveCR.name}
                    </h2>
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-[#806A56]">
                      {currentSectionActiveCR.studentId && (
                        <>
                          <span className="font-mono font-semibold text-[#38271C]">
                            {currentSectionActiveCR.studentId}
                          </span>
                          <span aria-hidden="true">·</span>
                        </>
                      )}
                      <span className="font-mono truncate">{currentSectionActiveCR.email}</span>
                      {formatGrantedDate(currentSectionActiveCR.grantedAt) && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span>Appointed {formatGrantedDate(currentSectionActiveCR.grantedAt)}</span>
                        </>
                      )}
                    </div>
                  </div>
                </div>

                <button
                  type="button"
                  onClick={() => {
                    setRevocationReason('');
                    setShowRevokeModal(true);
                  }}
                  className="min-h-[44px] px-4 py-2.5 bg-[#FDE8E4] hover:bg-[#C84B31] text-[#C84B31] hover:text-[#FFF9F1] border border-[#F2C0B6] hover:border-[#C84B31] text-xs font-bold rounded-xl transition-colors inline-flex items-center justify-center gap-2 cursor-pointer whitespace-nowrap shrink-0"
                >
                  <UserX className="w-4 h-4" />
                  <span>Revoke {repShort} Role</span>
                </button>
              </div>

              <div className="bg-[#F8F0E5] border border-[#E6D8C7] rounded-xl px-3.5 py-2.5 text-xs text-[#493222] flex items-center gap-2">
                <ShieldCheck className="w-4 h-4 text-[#493222] shrink-0" />
                <span>
                  One active {repShort} is permitted per section ({genderStudentLabel} students only). Revoke the active {repShort} role above before
                  appointing another student.
                </span>
              </div>
            </>
          ) : (
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="flex items-start sm:items-center gap-3">
                <div className="w-10 h-10 rounded-xl bg-[#F8F0E5] border border-[#E6D8C7] text-[#806A56] flex items-center justify-center shrink-0">
                  <UserCheck className="w-5 h-5" />
                </div>
                <div className="space-y-0.5">
                  <h2 className="text-sm font-bold text-[#38271C]">
                    No {repFull} Appointed
                  </h2>
                  <p className="text-xs text-[#806A56]">
                    Select a registered {genderStudentLabel.toLowerCase()} student in{' '}
                    <span className="font-semibold text-[#38271C]">{selectedSectionBadge}</span>{' '}
                    below to grant daily {trackLabel} authority while preserving their
                    Student Portal access.
                  </p>
                </div>
              </div>
            </div>
          )}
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
              ? `Filter ${genderStudentLabel.toLowerCase()} students in ${selectedSectionBadge} by name, roll no., or email...`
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
                  ? `Create classes and sections in Classes & Sections first. They will appear here automatically so you can appoint ${repFullPlural} per section.`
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
              const classStudentsCount = childSections.reduce(
                (sum, sec) => sum + (studentsBySectionId.get(sec.id)?.length || 0),
                0
              );
              const coveredSectionsCount = childSections.filter((sec) =>
                activeCRBySectionId.has(sec.id)
              ).length;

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
                        {childSections.length}{' '}
                        {childSections.length === 1 ? 'Section' : 'Sections'}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono tabular-nums font-semibold text-[#38271C]">
                        {classStudentsCount}{' '}
                        {classStudentsCount === 1 ? genderStudentSingular : genderStudentsPlural}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span
                        className={`font-mono tabular-nums font-semibold ${
                          coveredSectionsCount > 0 ? 'text-[#668064]' : 'text-[#806A56]'
                        }`}
                      >
                        {coveredSectionsCount}/{childSections.length} Active {repPlural}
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
                here to manage section {repFullPlural}.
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
              const secStudents = studentsBySectionId.get(sec.id) || [];
              const secCR = activeCRBySectionId.get(sec.id) || null;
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
                  <div className="space-y-2.5">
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
                        {secStudents.length}{' '}
                        {secStudents.length === 1 ? genderStudentSingular : genderStudentsPlural}
                      </span>
                      <span aria-hidden="true">·</span>
                      {secCR ? (
                        <span className="font-semibold text-[#668064]">{repShort} Appointed</span>
                      ) : (
                        <span className="text-[#806A56]">No {repShort} Appointed</span>
                      )}
                    </div>

                    {secCR ? (
                      <div className="pt-1 text-xs text-[#38271C] flex items-center gap-1.5 min-w-0">
                        <UserCheck className="w-3.5 h-3.5 text-[#668064] shrink-0" />
                        <span className="font-semibold truncate">{secCR.name}</span>
                        {secCR.email && (
                          <>
                            <span className="text-[#806A56]" aria-hidden="true">·</span>
                            <span className="font-mono text-[11px] text-[#806A56] truncate">
                              {secCR.email}
                            </span>
                          </>
                        )}
                      </div>
                    ) : (
                      <div className="pt-1 text-xs text-[#806A56]">
                        Open section to appoint a {genderStudentLabel.toLowerCase()} student as {repShort}
                      </div>
                    )}
                  </div>

                  <div className="pt-3 border-t border-[#E6D8C7]/80 flex items-center justify-between text-xs font-bold text-[#493222]">
                    <span>Manage Section {repShort}</span>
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
                Registered {genderStudentsPlural} in {selectedSectionBadge}
              </span>
              <span className="font-mono tabular-nums text-[#806A56]">
                {filteredSectionStudents.length} of {currentSectionStudents.length} shown
              </span>
            </div>

            {filteredSectionStudents.map((stu) => {
              const stuUid = String(stu.uid || stu.id || '').trim();
              const stuEmailKey = normalizeAcademicKey(stu.email);
              const isThisStudentCR = Boolean(
                currentSectionActiveCR &&
                  ((currentSectionActiveCR.uid &&
                    (currentSectionActiveCR.uid === stuUid || currentSectionActiveCR.uid === stu.id)) ||
                    (currentSectionActiveCR.email &&
                      normalizeAcademicKey(currentSectionActiveCR.email) === stuEmailKey))
              );
              const isSuspended = stu.status === 'suspended';
              const activeEnrollment = stuUid ? activeEnrollmentByUid.get(stuUid) : undefined;
              const cannotAppoint = Boolean(currentSectionActiveCR) || isSuspended;

              return (
                <div
                  key={stu.id}
                  className={`px-5 py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3 transition-colors ${
                    isThisStudentCR ? 'bg-[#EAF2E9]/50' : 'hover:bg-[#F8F0E5]/70'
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
                        {isThisStudentCR && (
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
                    {isThisStudentCR ? (
                      <button
                        type="button"
                        onClick={() => {
                          setRevocationReason('');
                          setShowRevokeModal(true);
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
                    ) : currentSectionActiveCR ? (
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
                        onClick={() => setCandidateForAppoint(stu)}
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
                  Appoint Section {repFull}
                </h2>
                <p className="text-xs text-[#806A56] mt-0.5">
                  Target section: <strong className="text-[#38271C]">{selectedSectionBadge}</strong>
                </p>
              </div>
            </div>

            <div className="bg-white border border-[#E6D8C7] rounded-2xl p-4 space-y-2 text-xs">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[#806A56]">Student Name</span>
                <strong className="text-[#38271C]">{candidateForAppoint.name}</strong>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-[#806A56]">Gender Scope</span>
                <strong className="text-[#38271C]">{genderStudentLabel} ({trackLabel})</strong>
              </div>
              {candidateForAppoint.studentId && (
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[#806A56]">Roll Number</span>
                  <span className="font-mono font-semibold text-[#38271C]">
                    {candidateForAppoint.studentId}
                  </span>
                </div>
              )}
              <div className="flex items-center justify-between gap-2">
                <span className="text-[#806A56]">Email</span>
                <span className="font-mono text-[#38271C] truncate max-w-[230px]">
                  {candidateForAppoint.email}
                </span>
              </div>
              <div className="flex items-center justify-between gap-2 pt-2 border-t border-[#E6D8C7]/60">
                <span className="text-[#806A56]">Account UID</span>
                <span className="font-mono text-[11px] text-[#493222] truncate max-w-[230px]">
                  {candidateForAppoint.uid || candidateForAppoint.id}
                </span>
              </div>
            </div>

            <div className="p-3 bg-[#F8F0E5] border border-[#E6D8C7] rounded-xl text-xs text-[#493222] leading-relaxed">
              This student will gain {repShort} Workspace authority to record daily {trackLabel}{' '}
              for <strong>{selectedSectionBadge}</strong> while retaining full Student Portal
              access.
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
                onClick={handleConfirmAppointCR}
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
                    <span>Confirm &amp; Grant {repShort} Role</span>
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* RED DANGER CONFIRMATION MODAL: REVOKE CR/GR ROLE */}
      {showRevokeModal && selectedSection && currentSectionActiveCR && (
        <div
          className="fixed inset-0 z-50 bg-[#2E1F14]/70 backdrop-blur-xs flex items-center justify-center p-4"
          onClick={(e) => {
            if (e.target === e.currentTarget && !isSubmitting) {
              setShowRevokeModal(false);
            }
          }}
        >
          <div className="bg-[#FFF9F1] border-2 border-[#C84B31] rounded-3xl p-6 w-full max-w-md shadow-2xl relative space-y-4">
            <button
              type="button"
              onClick={() => !isSubmitting && setShowRevokeModal(false)}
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
                <h3 className="font-bold text-base text-[#38271C]">Revoke {repShort} Privileges</h3>
                <p className="text-xs text-[#806A56] mt-0.5">
                  Terminate {repFull} authority for {selectedSectionBadge}
                </p>
              </div>
            </div>

            <div className="bg-white border border-[#E6D8C7] rounded-2xl p-3.5 space-y-2 text-xs">
              <div className="flex justify-between items-start gap-2">
                <div className="min-w-0">
                  <span className="text-[10px] text-[#806A56] block">Active {repShort} Account</span>
                  <strong className="text-[#38271C] text-sm block truncate">
                    {currentSectionActiveCR.name}
                  </strong>
                  <span className="block text-[11px] font-mono text-[#806A56] truncate">
                    {currentSectionActiveCR.email}
                  </span>
                </div>
                <span className="font-mono text-[11px] font-bold text-[#493222] shrink-0">
                  {selectedSectionBadge}
                </span>
              </div>
              <div className="pt-2 border-t border-[#E6D8C7]/50 text-[10px] font-mono text-[#806A56] flex items-center justify-between gap-2">
                <span className="truncate">UID: {currentSectionActiveCR.uid}</span>
                <span className="text-[#C84B31] font-bold uppercase shrink-0">
                  Revocation Pending
                </span>
              </div>
            </div>

            <div className="p-3 bg-[#FDE8E4] border border-[#F2C0B6] rounded-xl text-xs text-[#7A2312] space-y-1">
              <div className="font-bold flex items-center gap-1.5 text-[#C84B31]">
                <AlertCircle className="w-4 h-4 shrink-0" />
                <span>Immediate {repShort} Workspace Termination</span>
              </div>
              <p className="text-[11px] leading-relaxed">
                Revoking ends {repShort} Workspace and daily {trackLabel} marking access immediately. The
                student&apos;s enrolled courses and Student Portal access remain 100% intact.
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
                onClick={() => setShowRevokeModal(false)}
                disabled={isSubmitting}
                className="min-h-[42px] px-4 py-2 border border-[#D8C7B4] rounded-xl text-xs font-bold text-[#806A56] hover:bg-white cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleConfirmRevokeCR}
                disabled={isSubmitting}
                className="min-h-[42px] px-5 py-2 bg-[#C84B31] hover:bg-[#a53b24] text-[#FFF9F1] text-xs font-bold rounded-xl inline-flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50"
              >
                {isSubmitting ? (
                  <>
                    <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                    <span>Revoking...</span>
                  </>
                ) : (
                  <span>Confirm &amp; Revoke {repShort} Role</span>
                )}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
