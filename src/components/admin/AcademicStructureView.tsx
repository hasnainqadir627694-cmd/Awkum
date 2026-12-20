import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  ChevronRight,
  Edit3,
  Eye,
  EyeOff,
  Layers,
  Lock,
  Plus,
  Search,
  ShieldAlert,
  Trash2,
  Unlock,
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
  RegistrationStatus,
  StudentEnrollment,
} from '../../data/adminData';
import {
  appointSectionCR,
  appointSectionGR,
  createAcademicClass,
  createAcademicSection,
  revokeSectionCR,
  revokeSectionGR,
  subscribeToAcademicClasses,
  subscribeToAcademicSections,
  subscribeToStudentEnrollments,
  updateAcademicClass,
  updateAcademicSection,
} from '../../lib/academicStructureService';
import {
  buildActiveEnrollmentByUidMap,
  filterStudentsStrictlyForSection,
  normalizeAcademicKey,
} from '../../lib/academicStructurePolicy';
import {
  AcademicClassDeletionAuditResponse,
  SectionDeletionAuditResponse,
  auditAcademicClassDeletion,
  auditSectionDeletion,
  executePermanentAcademicClassDeletion,
  executePermanentSectionDeletion,
  getAdminReauthCapabilities,
} from '../../lib/academicDeletionService';
import { formatTeacherClassSectionBadge } from '../../lib/multiSubjectTeachingPolicy';
import { computeSectionRepresentativeCoverage } from '../../lib/smartAttendancePolicy';

interface AcademicStructureViewProps {
  users?: AdminUser[];
  adminEmail: string;
  onNavigateToLegacyClasses?: () => void;
}

type DeleteTarget =
  | { kind: 'class'; item: AcademicClass; expectedName: string }
  | { kind: 'section'; item: AcademicSection; expectedName: string };

export const AcademicStructureView: React.FC<AcademicStructureViewProps> = ({
  users = [],
  adminEmail,
}) => {
  const [classes, setClasses] = useState<AcademicClass[]>([]);
  const [sections, setSections] = useState<AcademicSection[]>([]);
  const [enrollments, setEnrollments] = useState<StudentEnrollment[]>([]);
  const [rosterSection, setRosterSection] = useState<AcademicSection | null>(null);
  const [repModalSectionId, setRepModalSectionId] = useState<string | null>(null);
  const [repModalTab, setRepModalTab] = useState<'cr' | 'gr'>('cr');
  const [repActionBusy, setRepActionBusy] = useState<string | null>(null);
  const [repModalError, setRepModalError] = useState<string | null>(null);

  // Hierarchy navigation: null = Classes list, string = Child Sections inside selected Class
  const [selectedClassId, setSelectedClassId] = useState<string | null>(null);
  const [searchTerm, setSearchTerm] = useState('');

  // Status feedback
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(
    null
  );
  const [busyId, setBusyId] = useState<string | null>(null);

  // Create / Edit Class modal
  const [classModalOpen, setClassModalOpen] = useState(false);
  const [editingClass, setEditingClass] = useState<AcademicClass | null>(null);
  const [clsName, setClsName] = useState('');
  const [clsFullName, setClsFullName] = useState('');
  const [clsCode, setClsCode] = useState('');
  const [clsSession, setClsSession] = useState('');
  const [clsDesc, setClsDesc] = useState('');
  const [clsRegStatus, setClsRegStatus] = useState<RegistrationStatus>('open');
  const [isSavingClass, setIsSavingClass] = useState(false);

  // Create / Edit Section modal
  const [sectionModalOpen, setSectionModalOpen] = useState(false);
  const [editingSection, setEditingSection] = useState<AcademicSection | null>(null);
  const [secName, setSecName] = useState('');
  const [secCode, setSecCode] = useState('');
  const [secRegStatus, setSecRegStatus] = useState<RegistrationStatus>('open');
  const [isSavingSection, setIsSavingSection] = useState(false);
  const [classModalError, setClassModalError] = useState('');
  const [sectionModalError, setSectionModalError] = useState('');

  // Permanent Deletion Security Gate state
  const [deleteTarget, setDeleteTarget] = useState<DeleteTarget | null>(null);
  const [deleteAudit, setDeleteAudit] = useState<
    AcademicClassDeletionAuditResponse | SectionDeletionAuditResponse | null
  >(null);
  const [isAuditingDelete, setIsAuditingDelete] = useState(false);
  const [deleteConfirmInput, setDeleteConfirmInput] = useState('');
  const [deleteAdminPassword, setDeleteAdminPassword] = useState('');
  const [showDeletePassword, setShowDeletePassword] = useState(false);
  const [deleteError, setDeleteError] = useState('');
  const [isDeleting, setIsDeleting] = useState(false);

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
      // Exclude archived legacy records; only active classes are shown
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

  const selectedClass = useMemo(
    () => classes.find((c) => c.id === selectedClassId) || null,
    [classes, selectedClassId]
  );

  // If the selected class was permanently deleted, return to class grid cleanly
  useEffect(() => {
    if (selectedClassId && classes.length > 0 && !classes.some((c) => c.id === selectedClassId)) {
      setSelectedClassId(null);
    }
  }, [classes, selectedClassId]);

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
      }).sort((a, b) => (a.studentId || a.name).localeCompare(b.studentId || b.name));
      map.set(sec.id, list);
    }
    return map;
  }, [sections, safeUsers, enrollments]);

  const sectionRepSummaryBySectionId = useMemo(() => {
    const map = new Map<
      string,
      {
        boys: AdminUser[];
        girls: AdminUser[];
        cr: { uid: string; name: string; email: string } | null;
        gr: { uid: string; name: string; email: string } | null;
      }
    >();

    for (const sec of sections) {
      const secStudents = studentsBySectionId.get(sec.id) || [];
      const boys: AdminUser[] = [];
      const girls: AdminUser[] = [];
      for (const stu of secStudents) {
        const enr = stu.uid ? activeEnrollmentByUid.get(stu.uid) : undefined;
        const g = normalizeStudentGender(stu.gender ?? enr?.gender, 'male');
        if (g === 'female') girls.push(stu);
        else boys.push(stu);
      }

      const crEmailKey = normalizeAcademicKey(sec.assignedCREmail);
      const crUid = String(sec.assignedCRUid || '').trim();
      const matchedCR =
        boys.find(
          (u) =>
            (crUid && (u.uid === crUid || u.id === crUid)) ||
            (crEmailKey && normalizeAcademicKey(u.email) === crEmailKey)
        ) ||
        boys.find((u) => isUserCR(u)) ||
        safeUsers.find(
          (u) =>
            isUserCR(u) &&
            ((crUid && (u.uid === crUid || u.id === crUid)) ||
              (crEmailKey && normalizeAcademicKey(u.email) === crEmailKey))
        );

      const grEmailKey = normalizeAcademicKey(sec.assignedGREmail);
      const grUid = String(sec.assignedGRUid || '').trim();
      const matchedGR =
        girls.find(
          (u) =>
            (grUid && (u.uid === grUid || u.id === grUid)) ||
            (grEmailKey && normalizeAcademicKey(u.email) === grEmailKey)
        ) ||
        girls.find((u) => isUserGR(u)) ||
        safeUsers.find(
          (u) =>
            isUserGR(u) &&
            ((grUid && (u.uid === grUid || u.id === grUid)) ||
              (grEmailKey && normalizeAcademicKey(u.email) === grEmailKey))
        );

      const cr = matchedCR
        ? {
            uid: String(matchedCR.uid || matchedCR.id),
            name: matchedCR.name,
            email: matchedCR.email,
          }
        : crUid || sec.assignedCRName || sec.assignedCREmail
        ? {
            uid: crUid || String(sec.assignedCREmail || ''),
            name: String(sec.assignedCRName || sec.assignedCREmail || 'Active CR'),
            email: String(sec.assignedCREmail || ''),
          }
        : null;

      const gr = matchedGR
        ? {
            uid: String(matchedGR.uid || matchedGR.id),
            name: matchedGR.name,
            email: matchedGR.email,
          }
        : grUid || sec.assignedGRName || sec.assignedGREmail
        ? {
            uid: grUid || String(sec.assignedGREmail || ''),
            name: String(sec.assignedGRName || sec.assignedGREmail || 'Active GR'),
            email: String(sec.assignedGREmail || ''),
          }
        : null;

      map.set(sec.id, { boys, girls, cr, gr });
    }
    return map;
  }, [sections, studentsBySectionId, activeEnrollmentByUid, safeUsers]);

  const repModalSection = useMemo(
    () => (repModalSectionId ? sections.find((s) => s.id === repModalSectionId) || null : null),
    [sections, repModalSectionId]
  );

  const handleAppointRepFromSection = async (
    sec: AcademicSection,
    role: 'cr' | 'gr',
    stu: AdminUser
  ) => {
    const stuUid = String(stu.uid || stu.id || '').trim();
    if (!stuUid) {
      setRepModalError('Selected student does not have a valid account UID.');
      return;
    }
    setRepModalError(null);
    setRepActionBusy(`${role}:${stuUid}`);
    try {
      const res =
        role === 'gr'
          ? await appointSectionGR(sec.id, stuUid)
          : await appointSectionCR(sec.id, stuUid);
      if (!res.success) {
        setRepModalError(res.error || `Failed to appoint Section ${role.toUpperCase()}.`);
        return;
      }
      showBanner(
        'success',
        `Appointed ${stu.name} as ${role === 'gr' ? 'Girls GR' : 'Boys CR'} for ${formatTeacherClassSectionBadge({
          className: sec.className,
          sectionName: sec.name,
        })}.`
      );
    } catch (err: any) {
      setRepModalError(err?.message || `Error appointing Section ${role.toUpperCase()}.`);
    } finally {
      setRepActionBusy(null);
    }
  };

  const handleRevokeRepFromSection = async (sec: AcademicSection, role: 'cr' | 'gr') => {
    setRepModalError(null);
    setRepActionBusy(`revoke:${role}`);
    try {
      const res =
        role === 'gr'
          ? await revokeSectionGR(sec.id, 'Revoked via Classes & Sections')
          : await revokeSectionCR(sec.id, 'Revoked via Classes & Sections');
      if (!res.success) {
        setRepModalError(res.error || `Failed to revoke Section ${role.toUpperCase()}.`);
        return;
      }
      showBanner(
        'success',
        `Revoked ${role.toUpperCase()} assignment for ${formatTeacherClassSectionBadge({
          className: sec.className,
          sectionName: sec.name,
        })}.`
      );
    } catch (err: any) {
      setRepModalError(err?.message || `Error revoking Section ${role.toUpperCase()}.`);
    } finally {
      setRepActionBusy(null);
    }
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

  const selectedClassSections = useMemo(() => {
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

  const showBanner = (type: 'success' | 'error', message: string) => {
    setFeedback({ type, message });
    window.setTimeout(() => {
      setFeedback((curr) => (curr?.message === message ? null : curr));
    }, 5000);
  };

  // --- Class Create / Edit ---
  const openCreateClassModal = () => {
    setEditingClass(null);
    setClsName('');
    setClsFullName('');
    setClsCode('');
    setClsSession('');
    setClsDesc('');
    setClsRegStatus('open');
    setClassModalError('');
    setClassModalOpen(true);
  };

  const openEditClassModal = (cls: AcademicClass, e: React.MouseEvent) => {
    e.stopPropagation();
    setEditingClass(cls);
    setClsName(cls.name);
    setClsFullName(cls.fullName || '');
    setClsCode(cls.classCode || '');
    setClsSession(cls.academicSession || '');
    setClsDesc(cls.description || '');
    setClsRegStatus(cls.registrationStatus);
    setClassModalError('');
    setClassModalOpen(true);
  };

  const handleSubmitClass = async (e: React.FormEvent) => {
    e.preventDefault();
    setClassModalError('');
    if (!clsName.trim()) {
      setClassModalError('Class name is required (e.g., BSSE, BSCS 1st).');
      return;
    }

    setIsSavingClass(true);
    try {
      const result = editingClass
        ? await updateAcademicClass(editingClass.id, {
            name: clsName.trim(),
            fullName: clsFullName.trim(),
            classCode: clsCode.trim(),
            academicSession: clsSession.trim(),
            description: clsDesc.trim(),
            registrationStatus: clsRegStatus,
          })
        : await createAcademicClass({
            name: clsName.trim(),
            fullName: clsFullName.trim(),
            classCode: clsCode.trim(),
            academicSession: clsSession.trim(),
            description: clsDesc.trim(),
            registrationStatus: clsRegStatus,
          });

      if (!result.success) {
        setClassModalError(result.error || 'Could not save academic class.');
        return;
      }

      setClassModalOpen(false);
      setClassModalError('');
      showBanner(
        'success',
        editingClass
          ? `Updated class "${clsName.trim()}".`
          : `Created class "${clsName.trim()}". Open it to add sections.`
      );
    } finally {
      setIsSavingClass(false);
    }
  };

  const handleToggleClassRegistration = async (cls: AcademicClass, e: React.MouseEvent) => {
    e.stopPropagation();
    const nextStatus: RegistrationStatus = cls.registrationStatus === 'open' ? 'closed' : 'open';
    setBusyId(cls.id);
    try {
      const res = await updateAcademicClass(cls.id, { registrationStatus: nextStatus });
      if (!res.success) {
        showBanner('error', res.error || 'Failed to toggle registration status.');
        return;
      }
      showBanner(
        'success',
        `${cls.name} registration is now ${nextStatus === 'open' ? 'Open' : 'Closed'}.`
      );
    } finally {
      setBusyId(null);
    }
  };

  // --- Section Create / Edit ---
  const openCreateSectionModal = () => {
    setEditingSection(null);
    setSecName('');
    setSecCode('');
    setSecRegStatus('open');
    setSectionModalError('');
    setSectionModalOpen(true);
  };

  const openEditSectionModal = (sec: AcademicSection) => {
    setEditingSection(sec);
    setSecName(sec.name);
    setSecCode(sec.sectionCode || '');
    setSecRegStatus(sec.registrationStatus);
    setSectionModalError('');
    setSectionModalOpen(true);
  };

  const handleSubmitSection = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedClass) return;
    setSectionModalError('');
    if (!secName.trim()) {
      setSectionModalError('Section name is required (e.g., A, B, Morning).');
      return;
    }

    setIsSavingSection(true);
    try {
      const result = editingSection
        ? await updateAcademicSection(editingSection.id, {
            name: secName.trim(),
            sectionCode: secCode.trim(),
            registrationStatus: secRegStatus,
          })
        : await createAcademicSection({
            classId: selectedClass.id,
            className: selectedClass.name,
            name: secName.trim(),
            sectionCode: secCode.trim(),
            registrationStatus: secRegStatus,
          });

      if (!result.success) {
        setSectionModalError(result.error || 'Could not save section.');
        return;
      }

      setSectionModalOpen(false);
      setSectionModalError('');
      const badge = formatTeacherClassSectionBadge({
        className: selectedClass.name,
        sectionName: secName.trim(),
      });
      showBanner(
        'success',
        editingSection
          ? `Updated section ${badge}.`
          : `Added ${badge}. It is now available in Subjects Management and CR Assignments.`
      );
    } finally {
      setIsSavingSection(false);
    }
  };

  const handleToggleSectionRegistration = async (sec: AcademicSection) => {
    const nextStatus: RegistrationStatus = sec.registrationStatus === 'open' ? 'closed' : 'open';
    setBusyId(sec.id);
    try {
      const res = await updateAcademicSection(sec.id, { registrationStatus: nextStatus });
      if (!res.success) {
        showBanner('error', res.error || 'Failed to update section registration status.');
        return;
      }
      const badge = formatTeacherClassSectionBadge({
        className: sec.className,
        sectionName: sec.name,
      });
      showBanner(
        'success',
        `${badge} registration is now ${nextStatus === 'open' ? 'Open' : 'Closed'}.`
      );
    } finally {
      setBusyId(null);
    }
  };

  // --- Permanent Deletion Security Gate ---
  const openDeleteModal = async (target: DeleteTarget, e?: React.MouseEvent) => {
    if (e) e.stopPropagation();
    setDeleteTarget(target);
    setDeleteAudit(null);
    setDeleteConfirmInput('');
    setDeleteAdminPassword('');
    setShowDeletePassword(false);
    setDeleteError('');
    setIsAuditingDelete(true);

    try {
      const report =
        target.kind === 'class'
          ? await auditAcademicClassDeletion(target.item.id)
          : await auditSectionDeletion(target.item.id);
      setDeleteAudit(report);
    } catch (err: any) {
      setDeleteError(err?.message || 'Unable to audit linked records before deletion.');
    } finally {
      setIsAuditingDelete(false);
    }
  };

  const closeDeleteModal = () => {
    if (isDeleting) return;
    setDeleteTarget(null);
    setDeleteAudit(null);
    setDeleteConfirmInput('');
    setDeleteAdminPassword('');
    setDeleteError('');
  };

  const reauthCapabilities = getAdminReauthCapabilities();

  const handleConfirmPermanentDelete = async (useGoogleReauth = false) => {
    if (!deleteTarget) return;
    setDeleteError('');

    if (deleteConfirmInput.trim().toLowerCase() !== deleteTarget.expectedName.trim().toLowerCase()) {
      setDeleteError(`Please type "${deleteTarget.expectedName}" exactly to confirm.`);
      return;
    }

    if (!useGoogleReauth && !deleteAdminPassword.trim()) {
      setDeleteError('Enter your Master Admin password to verify permanent deletion.');
      return;
    }

    setIsDeleting(true);
    try {
      const result =
        deleteTarget.kind === 'class'
          ? await executePermanentAcademicClassDeletion({
              classId: deleteTarget.item.id,
              confirmName: deleteConfirmInput.trim(),
              adminPassword: deleteAdminPassword,
              useGoogleReauth,
            })
          : await executePermanentSectionDeletion({
              sectionId: deleteTarget.item.id,
              confirmName: deleteConfirmInput.trim(),
              adminPassword: deleteAdminPassword,
              useGoogleReauth,
            });

      if (!result.success) {
        setDeleteError(result.error || 'Permanent deletion failed.');
        return;
      }

      if (deleteTarget.kind === 'class' && selectedClassId === deleteTarget.item.id) {
        setSelectedClassId(null);
      }

      const deletedLabel = deleteTarget.expectedName;
      closeDeleteModal();
      showBanner(
        'success',
        `Permanently deleted "${deletedLabel}" and ${result.deletedDocumentsCount} linked record(s).`
      );
    } catch (err: any) {
      setDeleteError(err?.message || 'Verification or deletion failed.');
    } finally {
      setIsDeleting(false);
    }
  };

  const totalOpenSections = sections.filter((s) => s.registrationStatus === 'open').length;

  return (
    <div className="space-y-5 max-w-6xl mx-auto">
      {/* Top Header & Contextual Breadcrumb */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-4 border-b border-[#E6D8C7]">
        <div className="space-y-1 min-w-0">
          {selectedClass ? (
            <div className="flex items-center gap-2 text-xs font-semibold text-[#806A56]">
              <button
                type="button"
                onClick={() => {
                  setSelectedClassId(null);
                  setSearchTerm('');
                }}
                className="inline-flex items-center gap-1 text-[#493222] hover:underline cursor-pointer whitespace-nowrap"
              >
                <ArrowLeft className="w-3.5 h-3.5" />
                <span>Classes &amp; Sections</span>
              </button>
              <span aria-hidden="true">/</span>
              <span className="text-[#38271C] font-bold truncate">{selectedClass.name}</span>
            </div>
          ) : null}

          <h1 className="text-xl sm:text-2xl font-bold text-[#38271C] tracking-tight">
            {selectedClass ? `${selectedClass.name} — Sections` : 'Classes & Sections'}
          </h1>
          <p className="text-xs text-[#806A56]">
            {selectedClass ? (
              <>
                Create and manage sections inside <span className="font-semibold text-[#38271C]">{selectedClass.name}</span>.
                {selectedClass.academicSession ? ` · ${selectedClass.academicSession}` : ''}
                {selectedClass.classCode ? ` · ${selectedClass.classCode}` : ''}
              </>
            ) : (
              <>
                <span className="font-mono tabular-nums font-semibold text-[#38271C]">{classes.length}</span>{' '}
                {classes.length === 1 ? 'Class' : 'Classes'}
                <span className="mx-1.5" aria-hidden="true">·</span>
                <span className="font-mono tabular-nums font-semibold text-[#38271C]">{sections.length}</span>{' '}
                {sections.length === 1 ? 'Section' : 'Sections'}
                <span className="mx-1.5" aria-hidden="true">·</span>
                <span className="font-mono tabular-nums font-semibold text-[#668064]">{totalOpenSections}</span> Open for Registration
              </>
            )}
          </p>
        </div>

        <div className="flex items-center gap-2.5 shrink-0">
          {selectedClass ? (
            <button
              type="button"
              onClick={openCreateSectionModal}
              className="min-h-[44px] px-4 py-2.5 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] text-xs font-bold rounded-xl transition-colors flex items-center gap-2 cursor-pointer whitespace-nowrap shrink-0 shadow-xs"
            >
              <Plus className="w-4 h-4" />
              <span>Add Section</span>
            </button>
          ) : (
            <button
              type="button"
              onClick={openCreateClassModal}
              className="min-h-[44px] px-4 py-2.5 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] text-xs font-bold rounded-xl transition-colors flex items-center gap-2 cursor-pointer whitespace-nowrap shrink-0 shadow-xs"
            >
              <Plus className="w-4 h-4" />
              <span>Create Class</span>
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
            aria-label="Dismiss notice"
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
            selectedClass
              ? `Search sections in ${selectedClass.name}...`
              : 'Search classes by name, code, or session...'
          }
          className="w-full pl-10 pr-4 py-2.5 min-h-[44px] bg-[#FFF9F1] border border-[#E6D8C7] rounded-xl text-xs text-[#38271C] placeholder:text-[#806A56]/70 focus:outline-none focus:ring-2 focus:ring-[#493222]/25 focus:border-[#493222]"
        />
      </div>

      {/* LEVEL 1: ACADEMIC CLASSES DIRECTORY */}
      {!selectedClass ? (
        filteredClasses.length === 0 ? (
          <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl p-10 text-center space-y-3">
            <Layers className="w-9 h-9 text-[#806A56]/60 mx-auto" />
            <div className="space-y-1">
              <h2 className="text-base font-bold text-[#38271C]">
                {classes.length === 0 ? 'No Academic Classes Created Yet' : 'No Matching Classes'}
              </h2>
              <p className="text-xs text-[#806A56] max-w-md mx-auto">
                {classes.length === 0
                  ? 'Start by creating your first class (for example, BSSE or BSCS). Once created, open it to add sections like Section A, Section B, or Morning.'
                  : 'Try a different class name, code, or session keyword.'}
              </p>
            </div>
            {classes.length === 0 && (
              <div className="pt-2">
                <button
                  type="button"
                  onClick={openCreateClassModal}
                  className="min-h-[44px] px-5 py-2.5 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] text-xs font-bold rounded-xl transition-colors inline-flex items-center gap-2 cursor-pointer"
                >
                  <Plus className="w-4 h-4" />
                  <span>Create First Class</span>
                </button>
              </div>
            )}
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
            {filteredClasses.map((cls) => {
              const childSections = sectionsByClassId.get(cls.id) || [];
              const isOpen = cls.registrationStatus === 'open';
              const isToggling = busyId === cls.id;

              return (
                <div
                  key={cls.id}
                  onClick={() => {
                    setSelectedClassId(cls.id);
                    setSearchTerm('');
                  }}
                  role="button"
                  tabIndex={0}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      setSelectedClassId(cls.id);
                      setSearchTerm('');
                    }
                  }}
                  className="group bg-[#FFF9F1] border border-[#E6D8C7] hover:border-[#493222] rounded-2xl p-5 flex flex-col justify-between gap-4 transition-colors cursor-pointer"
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
                        {childSections.length} {childSections.length === 1 ? 'Section' : 'Sections'}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono tabular-nums font-semibold text-[#38271C]">
                        {childSections.reduce(
                          (sum, sec) => sum + (studentsBySectionId.get(sec.id)?.length || 0),
                          0
                        )}{' '}
                        Students
                      </span>
                      {cls.classCode && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="font-mono">{cls.classCode}</span>
                        </>
                      )}
                      {cls.academicSession && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span>{cls.academicSession}</span>
                        </>
                      )}
                      <span aria-hidden="true">·</span>
                      <span className={isOpen ? 'text-[#668064] font-semibold' : 'text-[#C84B31] font-semibold'}>
                        {isOpen ? 'Registration Open' : 'Registration Closed'}
                      </span>
                    </div>

                    {childSections.length > 0 && (() => {
                      const crCount = childSections.filter((s) => Boolean(sectionRepSummaryBySectionId.get(s.id)?.cr)).length;
                      const grCount = childSections.filter((s) => Boolean(sectionRepSummaryBySectionId.get(s.id)?.gr)).length;
                      const missingCR = childSections.length - crCount;
                      const missingGR = childSections.length - grCount;
                      return (
                        <div className="space-y-1.5">
                          <p className="text-[11px] text-[#806A56] truncate">
                            Sections: {childSections.map((s) => s.name).join(', ')}
                          </p>
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span
                              className={`px-2 py-0.5 text-[10px] font-bold rounded-md border ${
                                missingCR === 0
                                  ? 'bg-[#EAF2E9] text-[#4E694C] border-[#C5DEC3]'
                                  : 'bg-[#FFF3CD] text-[#856404] border-[#F0D597]'
                              }`}
                            >
                              CR: {crCount}/{childSections.length}
                              {missingCR > 0 ? ` (${missingCR} Missing)` : ''}
                            </span>
                            <span
                              className={`px-2 py-0.5 text-[10px] font-bold rounded-md border ${
                                missingGR === 0
                                  ? 'bg-[#EAF2E9] text-[#4E694C] border-[#C5DEC3]'
                                  : 'bg-[#FFF3CD] text-[#856404] border-[#F0D597]'
                              }`}
                            >
                              GR: {grCount}/{childSections.length}
                              {missingGR > 0 ? ` (${missingGR} Missing)` : ''}
                            </span>
                          </div>
                        </div>
                      );
                    })()}
                  </div>

                  {/* Focused Class Controls: Open Sections, Edit, Reg Toggle, Permanent Delete */}
                  <div className="pt-3 border-t border-[#E6D8C7]/80 flex items-center justify-between gap-2">
                    <span className="text-xs font-bold text-[#493222] group-hover:underline whitespace-nowrap">
                      Manage Sections
                    </span>

                    <div className="flex items-center gap-1.5 shrink-0">
                      <button
                        type="button"
                        disabled={isToggling}
                        onClick={(e) => handleToggleClassRegistration(cls, e)}
                        title={isOpen ? 'Close student registration' : 'Open student registration'}
                        className={`min-h-[36px] px-2.5 py-1.5 rounded-lg text-[11px] font-bold border transition-colors cursor-pointer inline-flex items-center gap-1 whitespace-nowrap ${
                          isOpen
                            ? 'bg-[#EAF2E9] border-[#C5DEC3] text-[#2F4F2E] hover:bg-[#DCECD9]'
                            : 'bg-[#F8F0E5] border-[#E6D8C7] text-[#806A56] hover:text-[#38271C]'
                        }`}
                      >
                        {isOpen ? <Unlock className="w-3 h-3" /> : <Lock className="w-3 h-3" />}
                        <span>{isOpen ? 'Open' : 'Closed'}</span>
                      </button>

                      <button
                        type="button"
                        onClick={(e) => openEditClassModal(cls, e)}
                        aria-label={`Edit ${cls.name}`}
                        title="Edit class"
                        className="min-w-[36px] min-h-[36px] flex items-center justify-center rounded-lg border border-[#E6D8C7] bg-white hover:bg-[#F8F0E5] text-[#493222] transition-colors cursor-pointer"
                      >
                        <Edit3 className="w-3.5 h-3.5" />
                      </button>

                      <button
                        type="button"
                        onClick={(e) =>
                          openDeleteModal({ kind: 'class', item: cls, expectedName: cls.name }, e)
                        }
                        aria-label={`Delete ${cls.name}`}
                        title="Permanently delete class"
                        className="min-w-[36px] min-h-[36px] flex items-center justify-center rounded-lg border border-[#F2C0B6] bg-[#FDE8E4]/70 hover:bg-[#FDE8E4] text-[#C84B31] transition-colors cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )
      ) : (
        /* LEVEL 2: CHILD SECTIONS INSIDE SELECTED CLASS */
        <div className="space-y-4">
          {/* Parent Class Quick Summary Bar */}
          <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl px-5 py-3.5 flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-[#806A56]">
              <span className="font-bold text-[#38271C]">{selectedClass.fullName || selectedClass.name}</span>
              <span aria-hidden="true">·</span>
              <span className="font-mono tabular-nums font-semibold text-[#38271C]">
                {selectedClassSections.length} {selectedClassSections.length === 1 ? 'Section' : 'Sections'}
              </span>
              <span aria-hidden="true">·</span>
              <span
                className={
                  selectedClass.registrationStatus === 'open'
                    ? 'text-[#668064] font-semibold'
                    : 'text-[#C84B31] font-semibold'
                }
              >
                Class Registration {selectedClass.registrationStatus === 'open' ? 'Open' : 'Closed'}
              </span>
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={(e) => handleToggleClassRegistration(selectedClass, e)}
                disabled={busyId === selectedClass.id}
                className="min-h-[36px] px-3 py-1.5 rounded-lg border border-[#E6D8C7] bg-white hover:bg-[#F8F0E5] text-xs font-bold text-[#38271C] cursor-pointer whitespace-nowrap"
              >
                {selectedClass.registrationStatus === 'open'
                  ? 'Close Class Registration'
                  : 'Open Class Registration'}
              </button>
              <button
                type="button"
                onClick={(e) => openEditClassModal(selectedClass, e)}
                className="min-h-[36px] px-3 py-1.5 rounded-lg border border-[#E6D8C7] bg-white hover:bg-[#F8F0E5] text-xs font-bold text-[#493222] cursor-pointer whitespace-nowrap"
              >
                Edit Class
              </button>
            </div>
          </div>

          {selectedClassSections.length === 0 ? (
            <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl p-10 text-center space-y-3">
              <Layers className="w-9 h-9 text-[#806A56]/60 mx-auto" />
              <div className="space-y-1">
                <h2 className="text-base font-bold text-[#38271C]">
                  No Sections in {selectedClass.name} Yet
                </h2>
                <p className="text-xs text-[#806A56] max-w-md mx-auto">
                  Add sections inside {selectedClass.name} (for example, A, B, C, Morning, or Evening).
                  They will automatically appear in Subjects Management, Student Registration, and CR Assignments.
                </p>
              </div>
              <div className="pt-2">
                <button
                  type="button"
                  onClick={openCreateSectionModal}
                  className="min-h-[44px] px-5 py-2.5 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] text-xs font-bold rounded-xl transition-colors inline-flex items-center gap-2 cursor-pointer"
                >
                  <Plus className="w-4 h-4" />
                  <span>Add First Section</span>
                </button>
              </div>
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
              {selectedClassSections.map((sec) => {
                const isOpen = sec.registrationStatus === 'open';
                const isToggling = busyId === sec.id;
                const secStudents = studentsBySectionId.get(sec.id) || [];
                const displayLabel = formatTeacherClassSectionBadge({
                  className: selectedClass.name,
                  sectionName: sec.name,
                });

                const repSummary = sectionRepSummaryBySectionId.get(sec.id);
                const cov = computeSectionRepresentativeCoverage({
                  hasCR: Boolean(repSummary?.cr),
                  hasGR: Boolean(repSummary?.gr),
                });

                return (
                  <div
                    key={sec.id}
                    className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl p-5 flex flex-col justify-between gap-4"
                  >
                    <div className="space-y-2.5">
                      <div className="flex items-start justify-between gap-2">
                        <div>
                          <h3 className="text-base font-bold text-[#38271C]">{displayLabel}</h3>
                          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-[#806A56] mt-0.5">
                            <span>Section {sec.name}</span>
                            <span aria-hidden="true">·</span>
                            <span className="font-mono tabular-nums font-semibold text-[#38271C]">
                              {repSummary?.boys.length || 0} Boys · {repSummary?.girls.length || 0} Girls
                            </span>
                            {sec.sectionCode && (
                              <>
                                <span aria-hidden="true">·</span>
                                <span className="font-mono">{sec.sectionCode}</span>
                              </>
                            )}
                            <span aria-hidden="true">·</span>
                            <span
                              className={
                                isOpen ? 'text-[#668064] font-semibold' : 'text-[#C84B31] font-semibold'
                              }
                            >
                              {isOpen ? 'Reg Open' : 'Reg Closed'}
                            </span>
                          </div>
                        </div>
                      </div>

                      {/* CR & GR Coverage + Missing Warnings */}
                      <div className="space-y-1.5 pt-1 text-xs">
                        {(cov.missingCR || cov.missingGR) && (
                          <div className="flex flex-wrap items-center gap-1.5">
                            {cov.missingCR && (
                              <span className="px-2 py-0.5 bg-[#FFF3CD] text-[#856404] border border-[#F0D597] text-[10px] font-bold rounded-md inline-flex items-center gap-1">
                                <AlertTriangle className="w-3 h-3" /> Missing CR
                              </span>
                            )}
                            {cov.missingGR && (
                              <span className="px-2 py-0.5 bg-[#FFF3CD] text-[#856404] border border-[#F0D597] text-[10px] font-bold rounded-md inline-flex items-center gap-1">
                                <AlertTriangle className="w-3 h-3" /> Missing GR
                              </span>
                            )}
                          </div>
                        )}

                        <div className="flex items-center gap-1.5 min-w-0">
                          <span className="px-1.5 py-0.5 bg-[#493222] text-[#FFF9F1] text-[9px] font-bold rounded shrink-0">
                            CR
                          </span>
                          {repSummary?.cr ? (
                            <span className="font-semibold text-[#38271C] truncate">
                              {repSummary.cr.name}
                            </span>
                          ) : (
                            <span className="text-[#856404] font-medium">Unassigned (Boys)</span>
                          )}
                        </div>

                        <div className="flex items-center gap-1.5 min-w-0">
                          <span className="px-1.5 py-0.5 bg-[#668064] text-[#FFF9F1] text-[9px] font-bold rounded shrink-0">
                            GR
                          </span>
                          {repSummary?.gr ? (
                            <span className="font-semibold text-[#38271C] truncate">
                              {repSummary.gr.name}
                            </span>
                          ) : (
                            <span className="text-[#856404] font-medium">Unassigned (Girls)</span>
                          )}
                        </div>
                      </div>
                    </div>

                    <div className="pt-3 border-t border-[#E6D8C7]/80 flex flex-wrap items-center justify-between gap-2">
                      <button
                        type="button"
                        disabled={isToggling}
                        onClick={() => handleToggleSectionRegistration(sec)}
                        className={`min-h-[38px] px-3 py-1.5 rounded-lg text-xs font-bold border transition-colors cursor-pointer inline-flex items-center gap-1.5 whitespace-nowrap ${
                          isOpen
                            ? 'bg-[#EAF2E9] border-[#C5DEC3] text-[#2F4F2E] hover:bg-[#DCECD9]'
                            : 'bg-[#F8F0E5] border-[#E6D8C7] text-[#806A56] hover:text-[#38271C]'
                        }`}
                      >
                        {isOpen ? <Unlock className="w-3.5 h-3.5" /> : <Lock className="w-3.5 h-3.5" />}
                        <span>{isOpen ? 'Reg Open' : 'Reg Closed'}</span>
                      </button>

                      <div className="flex items-center gap-1.5 shrink-0">
                        <button
                          type="button"
                          onClick={() => {
                            setRepModalError(null);
                            setRepModalTab(!repSummary?.cr ? 'cr' : !repSummary?.gr ? 'gr' : 'cr');
                            setRepModalSectionId(sec.id);
                          }}
                          aria-label={`Select CR and GR for ${displayLabel}`}
                          title="Assign or review Boys CR & Girls GR"
                          className="min-h-[38px] px-2.5 flex items-center justify-center gap-1 rounded-lg border border-[#493222]/30 bg-[#EFE3D3]/60 hover:bg-[#493222] text-[#493222] hover:text-[#FFF9F1] text-xs font-bold transition-colors cursor-pointer whitespace-nowrap"
                        >
                          <UserCheck className="w-3.5 h-3.5" />
                          <span>CR &amp; GR</span>
                        </button>

                        <button
                          type="button"
                          onClick={() => setRosterSection(sec)}
                          aria-label={`View roster for ${displayLabel}`}
                          title="View section student roster"
                          className="min-w-[38px] min-h-[38px] px-2.5 flex items-center justify-center gap-1 rounded-lg border border-[#E6D8C7] bg-white hover:bg-[#F8F0E5] text-[#493222] text-xs font-bold transition-colors cursor-pointer"
                        >
                          <Users className="w-3.5 h-3.5" />
                          <span className="font-mono tabular-nums">{secStudents.length}</span>
                        </button>

                        <button
                          type="button"
                          onClick={() => openEditSectionModal(sec)}
                          aria-label={`Edit ${displayLabel}`}
                          title="Edit section"
                          className="min-w-[38px] min-h-[38px] flex items-center justify-center rounded-lg border border-[#E6D8C7] bg-white hover:bg-[#F8F0E5] text-[#493222] transition-colors cursor-pointer"
                        >
                          <Edit3 className="w-3.5 h-3.5" />
                        </button>

                        <button
                          type="button"
                          onClick={() =>
                            openDeleteModal({
                              kind: 'section',
                              item: sec,
                              expectedName: sec.label || `${selectedClass.name} ${sec.name}`,
                            })
                          }
                          aria-label={`Delete ${displayLabel}`}
                          title="Permanently delete section"
                          className="min-w-[38px] min-h-[38px] flex items-center justify-center rounded-lg border border-[#F2C0B6] bg-[#FDE8E4]/70 hover:bg-[#FDE8E4] text-[#C84B31] transition-colors cursor-pointer"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* CREATE / EDIT CLASS MODAL */}
      {classModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-[#38271C]/50 backdrop-blur-xs">
          <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl w-full max-w-md shadow-2xl overflow-hidden">
            <div className="px-6 py-4 border-b border-[#E6D8C7] flex items-center justify-between">
              <h2 className="text-base font-bold text-[#38271C]">
                {editingClass ? 'Edit Academic Class' : 'Create Academic Class'}
              </h2>
              <button
                type="button"
                onClick={() => setClassModalOpen(false)}
                aria-label="Close modal"
                className="p-1.5 rounded-lg text-[#806A56] hover:text-[#38271C] hover:bg-[#EFE3D3] cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleSubmitClass} className="p-6 space-y-4">
              {classModalError && (
                <div
                  role="alert"
                  className="p-3 rounded-xl bg-[#FDE8E4] border border-[#F2C0B6] text-xs font-semibold text-[#A73B24] flex items-start gap-2"
                >
                  <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-[#C84B31]" />
                  <span>{classModalError}</span>
                </div>
              )}
              <div className="space-y-1.5">
                <label className="text-xs font-bold text-[#38271C] block">
                  Class Name <span className="text-[#C84B31]">*</span>
                </label>
                <input
                  type="text"
                  required
                  value={clsName}
                  onChange={(e) => setClsName(e.target.value)}
                  placeholder="e.g., BSSE, BSCS 1st, BSAI 3rd"
                  className="w-full px-3.5 py-2.5 min-h-[44px] bg-white border border-[#E6D8C7] rounded-xl text-xs text-[#38271C] focus:outline-none focus:ring-2 focus:ring-[#493222]/25 focus:border-[#493222]"
                />
              </div>

              <div className="space-y-1.5">
                <label className="text-xs font-bold text-[#38271C] block">
                  Full Program Title (Optional)
                </label>
                <input
                  type="text"
                  value={clsFullName}
                  onChange={(e) => setClsFullName(e.target.value)}
                  placeholder="e.g., BS Software Engineering"
                  className="w-full px-3.5 py-2.5 min-h-[44px] bg-white border border-[#E6D8C7] rounded-xl text-xs text-[#38271C] focus:outline-none focus:ring-2 focus:ring-[#493222]/25 focus:border-[#493222]"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <label className="text-xs font-bold text-[#38271C] block">Class Code</label>
                  <input
                    type="text"
                    value={clsCode}
                    onChange={(e) => setClsCode(e.target.value)}
                    placeholder="e.g., BSSE-26"
                    className="w-full px-3.5 py-2.5 min-h-[44px] bg-white border border-[#E6D8C7] rounded-xl text-xs font-mono text-[#38271C] focus:outline-none focus:ring-2 focus:ring-[#493222]/25 focus:border-[#493222]"
                  />
                </div>
                <div className="space-y-1.5">
                  <label className="text-xs font-bold text-[#38271C] block">Session</label>
                  <input
                    type="text"
                    value={clsSession}
                    onChange={(e) => setClsSession(e.target.value)}
                    placeholder="e.g., Fall 2026"
                    className="w-full px-3.5 py-2.5 min-h-[44px] bg-white border border-[#E6D8C7] rounded-xl text-xs text-[#38271C] focus:outline-none focus:ring-2 focus:ring-[#493222]/25 focus:border-[#493222]"
                  />
                </div>
              </div>

              <div className="space-y-1.5">
                <label className="text-xs font-bold text-[#38271C] block">
                  Student Registration Availability
                </label>
                <div className="grid grid-cols-2 gap-2">
                  {(['open', 'closed'] as RegistrationStatus[]).map((opt) => (
                    <button
                      key={opt}
                      type="button"
                      onClick={() => setClsRegStatus(opt)}
                      className={`min-h-[42px] px-3 py-2 rounded-xl border text-xs font-bold transition-colors cursor-pointer ${
                        clsRegStatus === opt
                          ? 'bg-[#493222] text-[#FFF9F1] border-[#493222]'
                          : 'bg-white text-[#38271C] border-[#E6D8C7] hover:bg-[#F8F0E5]'
                      }`}
                    >
                      {opt === 'open' ? 'Open for Registration' : 'Closed'}
                    </button>
                  ))}
                </div>
              </div>

              <div className="pt-2 flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setClassModalOpen(false)}
                  className="min-h-[44px] px-4 py-2 bg-white border border-[#E6D8C7] hover:bg-[#F8F0E5] text-[#38271C] text-xs font-bold rounded-xl cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isSavingClass}
                  className="min-h-[44px] px-5 py-2 bg-[#493222] hover:bg-[#38271C] disabled:opacity-50 text-[#FFF9F1] text-xs font-bold rounded-xl cursor-pointer"
                >
                  {isSavingClass
                    ? 'Saving...'
                    : editingClass
                    ? 'Save Changes'
                    : 'Create Class'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* CREATE / EDIT SECTION MODAL */}
      {sectionModalOpen && selectedClass && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-[#38271C]/50 backdrop-blur-xs">
          <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl w-full max-w-md shadow-2xl overflow-hidden">
            <div className="px-6 py-4 border-b border-[#E6D8C7] flex items-center justify-between">
              <div>
                <h2 className="text-base font-bold text-[#38271C]">
                  {editingSection ? 'Edit Section' : `Add Section to ${selectedClass.name}`}
                </h2>
                <p className="text-[11px] text-[#806A56]">
                  Parent Class: {selectedClass.name}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setSectionModalOpen(false)}
                aria-label="Close modal"
                className="p-1.5 rounded-lg text-[#806A56] hover:text-[#38271C] hover:bg-[#EFE3D3] cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleSubmitSection} className="p-6 space-y-4">
              {sectionModalError && (
                <div
                  role="alert"
                  className="p-3 rounded-xl bg-[#FDE8E4] border border-[#F2C0B6] text-xs font-semibold text-[#A73B24] flex items-start gap-2"
                >
                  <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-[#C84B31]" />
                  <span>{sectionModalError}</span>
                </div>
              )}
              <div className="space-y-1.5">
                <label className="text-xs font-bold text-[#38271C] block">
                  Section Name <span className="text-[#C84B31]">*</span>
                </label>
                <input
                  type="text"
                  required
                  value={secName}
                  onChange={(e) => setSecName(e.target.value)}
                  placeholder="e.g., A, B, C, Morning, Evening"
                  className="w-full px-3.5 py-2.5 min-h-[44px] bg-white border border-[#E6D8C7] rounded-xl text-xs text-[#38271C] focus:outline-none focus:ring-2 focus:ring-[#493222]/25 focus:border-[#493222]"
                />
                {secName.trim() && (
                  <p className="text-[11px] text-[#806A56]">
                    Display label:{' '}
                    <span className="font-bold text-[#493222]">
                      {formatTeacherClassSectionBadge({
                        className: selectedClass.name,
                        sectionName: secName.trim(),
                      })}
                    </span>
                  </p>
                )}
              </div>

              <div className="space-y-1.5">
                <label className="text-xs font-bold text-[#38271C] block">
                  Section Code (Optional)
                </label>
                <input
                  type="text"
                  value={secCode}
                  onChange={(e) => setSecCode(e.target.value)}
                  placeholder="e.g., SEC-A"
                  className="w-full px-3.5 py-2.5 min-h-[44px] bg-white border border-[#E6D8C7] rounded-xl text-xs font-mono text-[#38271C] focus:outline-none focus:ring-2 focus:ring-[#493222]/25 focus:border-[#493222]"
                />
              </div>

              <div className="space-y-1.5">
                <label className="text-xs font-bold text-[#38271C] block">
                  Student Registration Availability
                </label>
                <div className="grid grid-cols-2 gap-2">
                  {(['open', 'closed'] as RegistrationStatus[]).map((opt) => (
                    <button
                      key={opt}
                      type="button"
                      onClick={() => setSecRegStatus(opt)}
                      className={`min-h-[42px] px-3 py-2 rounded-xl border text-xs font-bold transition-colors cursor-pointer ${
                        secRegStatus === opt
                          ? 'bg-[#493222] text-[#FFF9F1] border-[#493222]'
                          : 'bg-white text-[#38271C] border-[#E6D8C7] hover:bg-[#F8F0E5]'
                      }`}
                    >
                      {opt === 'open' ? 'Open for Registration' : 'Closed'}
                    </button>
                  ))}
                </div>
              </div>

              <div className="pt-2 flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setSectionModalOpen(false)}
                  className="min-h-[44px] px-4 py-2 bg-white border border-[#E6D8C7] hover:bg-[#F8F0E5] text-[#38271C] text-xs font-bold rounded-xl cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isSavingSection}
                  className="min-h-[44px] px-5 py-2 bg-[#493222] hover:bg-[#38271C] disabled:opacity-50 text-[#FFF9F1] text-xs font-bold rounded-xl cursor-pointer"
                >
                  {isSavingSection
                    ? 'Saving...'
                    : editingSection
                    ? 'Save Section'
                    : 'Add Section'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* PERMANENT DELETION DUAL-SECURITY GATE MODAL */}
      {deleteTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-[#38271C]/60 backdrop-blur-xs">
          <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl w-full max-w-md shadow-2xl overflow-hidden">
            <div className="px-6 py-4 bg-[#FDE8E4] border-b border-[#F2C0B6] flex items-center justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <ShieldAlert className="w-5 h-5 text-[#C84B31] shrink-0" />
                <div>
                  <h2 className="text-sm font-bold text-[#A73B24]">
                    Permanently Delete {deleteTarget.kind === 'class' ? 'Academic Class' : 'Section'}
                  </h2>
                  <p className="text-[11px] text-[#8A2F1C]">
                    Irreversible cascade deletion — no archived copy is kept
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={closeDeleteModal}
                disabled={isDeleting}
                aria-label="Close delete modal"
                className="p-1.5 rounded-lg text-[#A73B24] hover:bg-[#C84B31]/10 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-6 space-y-4">
              {isAuditingDelete ? (
                <div className="p-4 bg-white border border-[#E6D8C7] rounded-xl text-xs text-[#806A56]">
                  Auditing linked sections, subjects, teachers, CRs, and enrolled students...
                </div>
              ) : deleteAudit ? (
                <div className="p-4 bg-white border border-[#E6D8C7] rounded-xl space-y-2 text-xs">
                  <p className="font-bold text-[#38271C]">
                    Cascade Impact for "{deleteTarget.expectedName}":
                  </p>
                  <div className="grid grid-cols-2 gap-2 text-[11px] text-[#806A56] font-mono tabular-nums">
                    {'sectionsCount' in deleteAudit && (
                      <div>
                        Sections: <strong className="text-[#38271C]">{deleteAudit.sectionsCount}</strong>
                      </div>
                    )}
                    <div>
                      Subjects: <strong className="text-[#38271C]">{deleteAudit.subjectsCount}</strong>
                    </div>
                    <div>
                      Enrollments: <strong className="text-[#38271C]">{deleteAudit.enrollmentsCount}</strong>
                    </div>
                    <div>
                      Active CRs: <strong className="text-[#38271C]">{deleteAudit.activeCRCount}</strong>
                    </div>
                    <div>
                      Active GRs: <strong className="text-[#38271C]">{deleteAudit.activeGRCount ?? 0}</strong>
                    </div>
                  </div>
                  <p className="text-[11px] text-[#C84B31] pt-1">
                    Deleting this {deleteTarget.kind} permanently removes all listed linked records,
                    subject invitations, attendance history, and enrolled student links.
                  </p>
                </div>
              ) : null}

              <div className="space-y-1.5">
                <label className="text-xs font-bold text-[#38271C] block">
                  Type <span className="font-mono text-[#C84B31]">{deleteTarget.expectedName}</span> to confirm
                </label>
                <input
                  type="text"
                  value={deleteConfirmInput}
                  onChange={(e) => setDeleteConfirmInput(e.target.value)}
                  placeholder={deleteTarget.expectedName}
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
                  onClick={closeDeleteModal}
                  disabled={isDeleting}
                  className="min-h-[44px] px-4 py-2 bg-white border border-[#E6D8C7] hover:bg-[#F8F0E5] text-[#38271C] text-xs font-bold rounded-xl cursor-pointer"
                >
                  Cancel
                </button>
                {reauthCapabilities.supportsGoogle && !reauthCapabilities.supportsPassword && (
                  <button
                    type="button"
                    disabled={isDeleting || isAuditingDelete}
                    onClick={() => handleConfirmPermanentDelete(true)}
                    className="min-h-[44px] px-4 py-2 bg-[#C84B31] hover:bg-[#A73B24] disabled:opacity-50 text-white text-xs font-bold rounded-xl cursor-pointer"
                  >
                    {isDeleting ? 'Deleting...' : 'Verify with Google & Delete'}
                  </button>
                )}
                {reauthCapabilities.supportsPassword && (
                  <button
                    type="button"
                    disabled={isDeleting || isAuditingDelete}
                    onClick={() => handleConfirmPermanentDelete(false)}
                    className="min-h-[44px] px-4 py-2 bg-[#C84B31] hover:bg-[#A73B24] disabled:opacity-50 text-white text-xs font-bold rounded-xl cursor-pointer"
                  >
                    {isDeleting ? 'Deleting...' : 'Delete Permanently'}
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      )}
      {/* STRICTLY SCOPED SECTION STUDENT ROSTER MODAL */}
      {rosterSection && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-[#38271C]/50 backdrop-blur-xs"
          onClick={(e) => {
            if (e.target === e.currentTarget) setRosterSection(null);
          }}
        >
          <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl w-full max-w-lg shadow-2xl overflow-hidden max-h-[85vh] flex flex-col">
            <div className="px-6 py-4 border-b border-[#E6D8C7] flex items-center justify-between gap-3">
              <div>
                <h2 className="text-base font-bold text-[#38271C]">
                  {formatTeacherClassSectionBadge({
                    className: rosterSection.className,
                    sectionName: rosterSection.name,
                  })}{' '}
                  — Enrolled Students
                </h2>
                <p className="text-xs text-[#806A56]">
                  Strictly scoped to Section {rosterSection.name}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setRosterSection(null)}
                aria-label="Close section roster"
                className="p-1.5 rounded-lg text-[#806A56] hover:text-[#38271C] hover:bg-[#EFE3D3] cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 overflow-y-auto flex-1 space-y-2">
              {(studentsBySectionId.get(rosterSection.id) || []).length === 0 ? (
                <div className="py-10 text-center space-y-2">
                  <Users className="w-8 h-8 text-[#806A56]/60 mx-auto" />
                  <p className="text-sm font-bold text-[#38271C]">
                    No students registered in Section {rosterSection.name} yet
                  </p>
                  <p className="text-xs text-[#806A56]">
                    Students enrolled in other sections are strictly isolated from this roster.
                  </p>
                </div>
              ) : (
                (studentsBySectionId.get(rosterSection.id) || []).map((stu) => {
                  const enr = stu.uid ? activeEnrollmentByUid.get(stu.uid) : undefined;
                  const g = normalizeStudentGender(stu.gender ?? enr?.gender, 'male');
                  return (
                    <div
                      key={stu.id}
                      className="px-4 py-3 bg-white border border-[#E6D8C7] rounded-xl flex items-center justify-between gap-3 text-xs"
                    >
                      <div className="min-w-0">
                        <div className="font-bold text-[#38271C] truncate">
                          {stu.name}
                          <span className="ml-2 text-[10px] font-semibold text-[#806A56]">
                            ({g === 'female' ? 'Girl' : 'Boy'})
                          </span>
                          {isUserCR(stu) && (
                            <span className="ml-2 text-[#668064] font-bold">· CR</span>
                          )}
                          {isUserGR(stu) && (
                            <span className="ml-2 text-[#4E694C] font-bold">· GR</span>
                          )}
                        </div>
                        <div className="font-mono text-[11px] text-[#806A56] truncate">
                          {stu.studentId ? `${stu.studentId} · ` : ''}
                          {stu.email}
                        </div>
                      </div>
                      <span
                        className={`font-semibold text-[11px] shrink-0 ${
                          stu.status === 'suspended' ? 'text-[#C84B31]' : 'text-[#668064]'
                        }`}
                      >
                        {stu.status === 'suspended' ? 'Suspended' : 'Active'}
                      </span>
                    </div>
                  );
                })
              )}
            </div>
          </div>
        </div>
      )}

      {/* INLINE SECTION CR & GR APPOINTMENT MODAL */}
      {repModalSection && (() => {
        const summary = sectionRepSummaryBySectionId.get(repModalSection.id);
        const boys = summary?.boys || [];
        const girls = summary?.girls || [];
        const activeCR = summary?.cr || null;
        const activeGR = summary?.gr || null;
        const activeRep = repModalTab === 'gr' ? activeGR : activeCR;
        const candidates = repModalTab === 'gr' ? girls : boys;
        const sectionTitle = formatTeacherClassSectionBadge({
          className: repModalSection.className,
          sectionName: repModalSection.name,
        });

        return (
          <div
            className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-[#38271C]/60 backdrop-blur-xs"
            onClick={(e) => {
              if (e.target === e.currentTarget && !repActionBusy) setRepModalSectionId(null);
            }}
          >
            <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl w-full max-w-2xl shadow-2xl overflow-hidden max-h-[88vh] flex flex-col">
              <div className="px-6 py-4 border-b border-[#E6D8C7] flex items-center justify-between gap-3">
                <div>
                  <h2 className="text-base font-bold text-[#38271C]">
                    {sectionTitle} — CR &amp; GR Representatives
                  </h2>
                  <p className="text-xs text-[#806A56]">
                    Boys CR marks Boys attendance · Girls GR marks Girls attendance
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => !repActionBusy && setRepModalSectionId(null)}
                  disabled={Boolean(repActionBusy)}
                  aria-label="Close section representative modal"
                  className="p-1.5 rounded-lg text-[#806A56] hover:text-[#38271C] hover:bg-[#EFE3D3] cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              <div className="p-5 overflow-y-auto flex-1 space-y-4">
                {/* Current CR + GR Paired Status */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div className="bg-white border border-[#E6D8C7] rounded-2xl p-3.5 space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="px-2 py-0.5 bg-[#493222] text-[#FFF9F1] text-[10px] font-bold rounded uppercase">
                        Boys CR
                      </span>
                      {activeCR ? (
                        <button
                          type="button"
                          disabled={Boolean(repActionBusy)}
                          onClick={() => handleRevokeRepFromSection(repModalSection, 'cr')}
                          className="text-[11px] font-bold text-[#C84B31] hover:underline cursor-pointer inline-flex items-center gap-1"
                        >
                          <UserX className="w-3 h-3" /> Revoke
                        </button>
                      ) : (
                        <span className="px-2 py-0.5 bg-[#FFF3CD] text-[#856404] text-[10px] font-bold rounded">
                          Missing CR
                        </span>
                      )}
                    </div>
                    {activeCR ? (
                      <div className="text-xs">
                        <p className="font-bold text-[#38271C] truncate">{activeCR.name}</p>
                        <p className="font-mono text-[11px] text-[#806A56] truncate">{activeCR.email}</p>
                      </div>
                    ) : (
                      <p className="text-[11px] text-[#806A56]">No Boys CR assigned yet.</p>
                    )}
                  </div>

                  <div className="bg-white border border-[#E6D8C7] rounded-2xl p-3.5 space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="px-2 py-0.5 bg-[#668064] text-[#FFF9F1] text-[10px] font-bold rounded uppercase">
                        Girls GR
                      </span>
                      {activeGR ? (
                        <button
                          type="button"
                          disabled={Boolean(repActionBusy)}
                          onClick={() => handleRevokeRepFromSection(repModalSection, 'gr')}
                          className="text-[11px] font-bold text-[#C84B31] hover:underline cursor-pointer inline-flex items-center gap-1"
                        >
                          <UserX className="w-3 h-3" /> Revoke
                        </button>
                      ) : (
                        <span className="px-2 py-0.5 bg-[#FFF3CD] text-[#856404] text-[10px] font-bold rounded">
                          Missing GR
                        </span>
                      )}
                    </div>
                    {activeGR ? (
                      <div className="text-xs">
                        <p className="font-bold text-[#38271C] truncate">{activeGR.name}</p>
                        <p className="font-mono text-[11px] text-[#806A56] truncate">{activeGR.email}</p>
                      </div>
                    ) : (
                      <p className="text-[11px] text-[#806A56]">No Girls GR assigned yet.</p>
                    )}
                  </div>
                </div>

                {repModalError && (
                  <div className="p-3 rounded-xl bg-[#FDE8E4] border border-[#F2C0B6] text-xs font-semibold text-[#A73B24]">
                    {repModalError}
                  </div>
                )}

                {/* Segmented Boys / Girls Selector */}
                <div className="flex items-center gap-2 bg-[#EFE3D3]/60 p-1 rounded-xl border border-[#E6D8C7] w-fit">
                  <button
                    type="button"
                    onClick={() => {
                      setRepModalError(null);
                      setRepModalTab('cr');
                    }}
                    className={`px-3.5 py-1.5 rounded-lg text-xs font-bold cursor-pointer ${
                      repModalTab === 'cr'
                        ? 'bg-[#493222] text-[#FFF9F1]'
                        : 'text-[#806A56] hover:text-[#38271C]'
                    }`}
                  >
                    Boys · CR ({boys.length})
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setRepModalError(null);
                      setRepModalTab('gr');
                    }}
                    className={`px-3.5 py-1.5 rounded-lg text-xs font-bold cursor-pointer ${
                      repModalTab === 'gr'
                        ? 'bg-[#493222] text-[#FFF9F1]'
                        : 'text-[#806A56] hover:text-[#38271C]'
                    }`}
                  >
                    Girls · GR ({girls.length})
                  </button>
                </div>

                {/* Candidate Roster */}
                {candidates.length === 0 ? (
                  <div className="p-8 text-center bg-white border border-[#E6D8C7] rounded-2xl text-xs text-[#806A56]">
                    No registered {repModalTab === 'gr' ? 'female' : 'male'} students enrolled in{' '}
                    {sectionTitle} yet.
                  </div>
                ) : (
                  <div className="space-y-2">
                    {candidates.map((stu) => {
                      const stuUid = String(stu.uid || stu.id || '').trim();
                      const isCurrent = Boolean(
                        activeRep &&
                          (activeRep.uid === stuUid ||
                            normalizeAcademicKey(activeRep.email) === normalizeAcademicKey(stu.email))
                      );
                      const isSuspended = stu.status === 'suspended';
                      const busyThis = repActionBusy === `${repModalTab}:${stuUid}`;
                      return (
                        <div
                          key={stu.id}
                          className={`px-4 py-3 rounded-xl border flex items-center justify-between gap-3 text-xs ${
                            isCurrent
                              ? 'bg-[#EAF2E9]/60 border-[#C5DEC3]'
                              : 'bg-white border-[#E6D8C7]'
                          }`}
                        >
                          <div className="min-w-0">
                            <div className="font-bold text-[#38271C] truncate">
                              {stu.name}
                              {isCurrent && (
                                <span className="ml-2 text-[#4E694C]">
                                  · Active {repModalTab.toUpperCase()}
                                </span>
                              )}
                            </div>
                            <div className="font-mono text-[11px] text-[#806A56] truncate">
                              {stu.studentId ? `${stu.studentId} · ` : ''}
                              {stu.email}
                            </div>
                          </div>
                          {isCurrent ? (
                            <span className="px-2.5 py-1 bg-[#EAF2E9] text-[#4E694C] text-[11px] font-bold rounded-lg shrink-0">
                              Assigned
                            </span>
                          ) : isSuspended ? (
                            <span className="text-[11px] text-[#C84B31] font-semibold shrink-0">
                              Suspended
                            </span>
                          ) : activeRep ? (
                            <span className="text-[11px] text-[#806A56] shrink-0">
                              Revoke {repModalTab.toUpperCase()} first
                            </span>
                          ) : (
                            <button
                              type="button"
                              disabled={Boolean(repActionBusy)}
                              onClick={() => handleAppointRepFromSection(repModalSection, repModalTab, stu)}
                              className="px-3 py-1.5 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] text-xs font-bold rounded-lg cursor-pointer disabled:opacity-50 shrink-0"
                            >
                              {busyThis ? 'Appointing...' : `Appoint ${repModalTab.toUpperCase()}`}
                            </button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          </div>
        );
      })()}
    </div>
  );
};
