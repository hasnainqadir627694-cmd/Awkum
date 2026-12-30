import { AdminTableScroll } from './AdminTableScroll';
import React, { useState, useEffect } from 'react';
import {
  Plus,
  Search,
  Trash2,
  X,
  Check,
  CheckCircle2,
  AlertCircle,
  Users,
  UserCheck,
  GraduationCap,
  AlertTriangle,
  ShieldAlert,
  Eye,
  EyeOff,
  Lock,
} from 'lucide-react';
import { ClassSection, AdminUser, StudentEnrollment, isUserCR } from '../../data/adminData';
import {
  subscribeToClasses,
  saveClassSection,
  deleteClassSection,
  checkClassDependencies,
  ClassDependencyReport,
} from '../../lib/classService';
import { subscribeToStudentEnrollments } from '../../lib/academicStructureService';
import { filterStudentsStrictlyForSection } from '../../lib/academicStructurePolicy';
import { getAdminReauthCapabilities } from '../../lib/academicDeletionService';

interface ClassesSectionsViewProps {
  users?: AdminUser[];
  onOpenRoleAssignment?: (user?: AdminUser | null, preselectedClass?: string) => void;
  onNavigateToCRAssignments?: (className?: string) => void;
  adminEmail?: string;
}

export const ClassesSectionsView: React.FC<ClassesSectionsViewProps> = ({
  users = [],
  onOpenRoleAssignment,
  onNavigateToCRAssignments,
  adminEmail = 'hasnainbuilds724656@gmail.com',
}) => {
  const [classes, setClasses] = useState<ClassSection[]>([]);
  const [enrollments, setEnrollments] = useState<StudentEnrollment[]>([]);
  const [searchTerm, setSearchTerm] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'active' | 'inactive'>('all');
  const [showAddModal, setShowAddModal] = useState(false);
  const [viewRosterClass, setViewRosterClass] = useState<ClassSection | null>(null);

  // Permanent Deletion Security Gate Modal State
  const [classToDelete, setClassToDelete] = useState<ClassSection | null>(null);
  const [deleteConfirmInput, setDeleteConfirmInput] = useState('');
  const [deleteAdminPassword, setDeleteAdminPassword] = useState('');
  const [showDeletePassword, setShowDeletePassword] = useState(false);
  const [deleteModalError, setDeleteModalError] = useState('');
  const [classDependencyReport, setClassDependencyReport] = useState<ClassDependencyReport | null>(null);
  const [isAuditingDependencies, setIsAuditingDependencies] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);

  // New class form
  const [newClass, setNewClass] = useState({
    program: 'BSCS',
    customProgram: '',
    section: '',
  });

  const [isSaving, setIsSaving] = useState(false);
  const [toastMessage, setToastMessage] = useState<{ text: string; type: 'success' | 'error' } | null>(null);

  const safeUsers = Array.isArray(users)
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
    : [];

  // Subscribe to real-time classes and enrollments in Cloud Firestore
  useEffect(() => {
    const unsubscribe = subscribeToClasses((liveClasses) => {
      setClasses(liveClasses);
    });
    const unsubEnrollments = subscribeToStudentEnrollments((liveEnrollments) => {
      setEnrollments(liveEnrollments);
    });
    return () => {
      unsubscribe();
      unsubEnrollments();
    };
  }, []);

  const dynamicClasses = classes.map((item) => {
    const sectionTarget = {
      sectionId: item.sectionId || (item.id.startsWith('sec_') ? item.id : undefined),
      classId: item.classId,
      className: item.class,
      sectionName: item.section,
      sectionLabel: `${item.class} ${item.section}`.trim(),
    };
    const enrolledStudents = filterStudentsStrictlyForSection({
      users: safeUsers,
      enrollments,
      targetSection: sectionTarget,
      includeSuspended: true,
    });
    const assignedCRUser = enrolledStudents.find((u) => isUserCR(u));

    return {
      ...item,
      assignedCR: assignedCRUser?.name || item.assignedCR,
      assignedCREmail: assignedCRUser?.email || item.assignedCREmail,
      totalStudents: enrolledStudents.length,
    };
  });

  const filtered = dynamicClasses.filter((c) => {
    const matchesSearch =
      c.class.toLowerCase().includes(searchTerm.toLowerCase()) ||
      c.section.toLowerCase().includes(searchTerm.toLowerCase()) ||
      (c.assignedCR && c.assignedCR.toLowerCase().includes(searchTerm.toLowerCase()));

    if (statusFilter === 'active') return matchesSearch && c.status === 'Active';
    if (statusFilter === 'inactive') return matchesSearch && c.status === 'Inactive';
    return matchesSearch;
  });

  const activeCount = dynamicClasses.filter((c) => c.status === 'Active').length;
  const inactiveCount = dynamicClasses.filter((c) => c.status === 'Inactive').length;

  const handleAddClass = async (e: React.FormEvent) => {
    e.preventDefault();
    const targetProgram = newClass.program === 'OTHER' ? newClass.customProgram.trim().toUpperCase() : newClass.program;
    const cleanSection = newClass.section.trim().toUpperCase();

    if (!targetProgram || !cleanSection) {
      setToastMessage({ text: 'Please specify program name and section code.', type: 'error' });
      return;
    }

    // Check duplicate
    const exists = classes.some(
      (c) => c.class.toUpperCase() === targetProgram && c.section.toUpperCase() === cleanSection
    );
    if (exists) {
      setToastMessage({ text: `Class ${targetProgram} Section ${cleanSection} already exists.`, type: 'error' });
      return;
    }

    setIsSaving(true);
    const docId = `cls_${targetProgram.toLowerCase()}_${cleanSection.toLowerCase()}`;
    const newItem: ClassSection = {
      id: docId,
      class: targetProgram,
      section: cleanSection,
      totalStudents: 0,
      assignedCR: null,
      status: 'Active',
    };

    const res = await saveClassSection(newItem, adminEmail);
    setIsSaving(false);

    if (res.success) {
      setToastMessage({ text: `Class ${targetProgram} ${cleanSection} created successfully.`, type: 'success' });
      setShowAddModal(false);
      setNewClass({ program: 'BSCS', customProgram: '', section: '' });
      setTimeout(() => setToastMessage(null), 3500);
    } else {
      setToastMessage({ text: res.error || 'Failed to save class.', type: 'error' });
    }
  };

  const resetDeleteModalState = () => {
    setClassToDelete(null);
    setDeleteConfirmInput('');
    setDeleteAdminPassword('');
    setShowDeletePassword(false);
    setDeleteModalError('');
    setClassDependencyReport(null);
  };

  const handleInitiateDelete = async (cls: ClassSection) => {
    setClassToDelete(cls);
    setDeleteConfirmInput('');
    setDeleteAdminPassword('');
    setShowDeletePassword(false);
    setDeleteModalError('');
    setClassDependencyReport(null);
    setIsAuditingDependencies(true);
    try {
      const report = await checkClassDependencies(cls.id, cls.class, cls.section);
      setClassDependencyReport(report);
    } catch (err) {
      console.error('[Classes & Sections] Dependency audit error:', err);
    } finally {
      setIsAuditingDependencies(false);
    }
  };

  const handleConfirmDelete = async (useGoogleReauth = false) => {
    if (!classToDelete) return;
    const requiredName = `${classToDelete.class} ${classToDelete.section}`.trim();
    if (deleteConfirmInput.trim().toUpperCase() !== requiredName.toUpperCase()) {
      setDeleteModalError(`Please type "${requiredName}" exactly to confirm permanent deletion.`);
      return;
    }
    if (!useGoogleReauth && !deleteAdminPassword) {
      setDeleteModalError('Please enter your Master Admin password to authorize permanent deletion.');
      return;
    }

    setIsDeleting(true);
    setDeleteModalError('');
    try {
      const res = await deleteClassSection(classToDelete.id, adminEmail, {
        confirmName: deleteConfirmInput.trim(),
        adminPassword: deleteAdminPassword,
        useGoogleReauth,
      });
      if (res.success) {
        const subjectNote =
          res.deletedSubjectIds && res.deletedSubjectIds.length > 0
            ? `, ${res.deletedSubjectIds.length} class subject(s)`
            : '';
        const usersNote =
          res.removedUserIds && res.removedUserIds.length > 0
            ? `, ${res.removedUserIds.length} enrolled user(s)`
            : '';
        const recordsNote =
          typeof res.deletedDocumentsCount === 'number'
            ? ` (${res.deletedDocumentsCount} total record(s) purged${subjectNote}${usersNote})`
            : '';
        setToastMessage({
          text: `Class ${requiredName} permanently deleted.${recordsNote}`,
          type: 'success',
        });
        resetDeleteModalState();
        setTimeout(() => setToastMessage(null), 5500);
      } else {
        setDeleteModalError(res.error || 'Failed to permanently delete class.');
      }
    } catch (err: any) {
      setDeleteModalError(err?.message || 'Error executing permanent class deletion.');
    } finally {
      setIsDeleting(false);
    }
  };

  // Get strictly section-scoped enrolled students for the active modal
  const enrolledStudentsInSelectedClass = viewRosterClass
    ? filterStudentsStrictlyForSection({
        users: safeUsers,
        enrollments,
        targetSection: {
          sectionId:
            viewRosterClass.sectionId ||
            (viewRosterClass.id.startsWith('sec_') ? viewRosterClass.id : undefined),
          classId: viewRosterClass.classId,
          className: viewRosterClass.class,
          sectionName: viewRosterClass.section,
          sectionLabel: `${viewRosterClass.class} ${viewRosterClass.section}`.trim(),
        },
        includeSuspended: true,
      })
    : [];

  return (
    <div className="space-y-5">
      {/* 1. Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h1 className="text-xl sm:text-2xl font-bold text-[#38271C]">Manage Classes & Sections</h1>
          <p className="text-xs text-[#806A56] mt-0.5">
            Admin-controlled configuration of academic degree offerings, sections, and CR appointments
          </p>
        </div>
        <button
          onClick={() => {
            setToastMessage(null);
            setShowAddModal(true);
          }}
          className="px-4 py-2 bg-[#493222] hover:bg-[#38271C] text-xs font-bold text-[#FFF9F1] rounded-xl flex items-center gap-1.5 transition-colors shadow-xs cursor-pointer self-start sm:self-auto"
        >
          <Plus className="w-4 h-4" />
          <span>Add Academic Class</span>
        </button>
      </div>

      {/* Toast Feedback */}
      {toastMessage && (
        <div
          className={`p-3 border text-xs font-bold rounded-xl flex items-center gap-2 animate-in fade-in ${
            toastMessage.type === 'success'
              ? 'bg-[#EAF2E9] border-[#C5DEC3] text-[#668064]'
              : 'bg-[#FDE8E4] border-[#F5C2B8] text-[#C84B31]'
          }`}
        >
          {toastMessage.type === 'success' ? (
            <CheckCircle2 className="w-4 h-4 text-[#668064] shrink-0" />
          ) : (
            <AlertCircle className="w-4 h-4 text-[#C84B31] shrink-0" />
          )}
          <span>{toastMessage.text}</span>
        </div>
      )}

      {/* 2. Search & Stats with Status Filter */}
      <div className="bg-[#FFF9F1] p-3 rounded-2xl border border-[#E6D8C7] flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="flex flex-col sm:flex-row sm:items-center gap-3 flex-1">
          <div className="relative w-full sm:w-80">
            <Search className="w-4 h-4 text-[#806A56] absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              placeholder="Search classes, sections, or assigned CR..."
              className="w-full pl-9 pr-3.5 py-2 bg-white border border-[#D8C7B4] rounded-xl text-xs text-[#38271C] placeholder-[#806A56]/60 focus:outline-none focus:ring-2 focus:ring-[#493222]"
            />
          </div>

          {/* Status Filter Pills */}
          <div className="flex items-center gap-1.5">
            <button
              onClick={() => setStatusFilter('all')}
              className={`px-3 py-1.5 rounded-xl text-xs font-bold transition-all cursor-pointer tabular-nums ${
                statusFilter === 'all'
                  ? 'bg-[#493222] text-[#FFF9F1] shadow-2xs'
                  : 'bg-white border border-[#E6D8C7] text-[#806A56] hover:bg-[#F8F0E5]'
              }`}
            >
              All ({dynamicClasses.length})
            </button>
            <button
              onClick={() => setStatusFilter('active')}
              className={`px-3 py-1.5 rounded-xl text-xs font-bold transition-all cursor-pointer tabular-nums ${
                statusFilter === 'active'
                  ? 'bg-[#668064] text-[#FFF9F1] shadow-2xs'
                  : 'bg-white border border-[#E6D8C7] text-[#806A56] hover:bg-[#F8F0E5]'
              }`}
            >
              Active ({activeCount})
            </button>
            {inactiveCount > 0 && (
              <button
                onClick={() => setStatusFilter('inactive')}
                className={`px-3 py-1.5 rounded-xl text-xs font-bold transition-all cursor-pointer tabular-nums ${
                  statusFilter === 'inactive'
                    ? 'bg-[#806A56] text-[#FFF9F1] shadow-2xs'
                    : 'bg-white border border-[#E6D8C7] text-[#806A56] hover:bg-[#F8F0E5]'
                }`}
              >
                Inactive ({inactiveCount})
              </button>
            )}
          </div>
        </div>

        <div className="hidden lg:flex items-center gap-2 text-xs font-semibold text-[#806A56]">
          <span>Total Configured:</span>
          <span className="px-2.5 py-0.5 bg-[#493222] text-[#FFF9F1] rounded-md font-mono tabular-nums font-bold text-xs">
            {classes.length}
          </span>
        </div>
      </div>

      {/* 3. Classes Table or Informative Empty State */}
      {filtered.length === 0 ? (
        <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl p-8 sm:p-12 text-center shadow-2xs space-y-4">
          <div className="w-14 h-14 rounded-2xl bg-[#F8F0E5] border border-[#E6D8C7] text-[#493222] flex items-center justify-center mx-auto shadow-2xs">
            <GraduationCap className="w-7 h-7" />
          </div>
          <div className="max-w-md mx-auto space-y-1.5">
            <h3 className="text-base font-bold text-[#38271C]">
              {classes.length === 0
                ? 'No Academic Classes Configured Yet'
                : 'No Matching Classes Found'}
            </h3>
            <p className="text-xs text-[#806A56] leading-relaxed">
              {classes.length === 0
                ? 'Configure intentional academic degree classes and sections to open verified student enrollment and CR appointments.'
                : 'No classes match your current search query or status filter.'}
            </p>
          </div>
          {classes.length === 0 && (
            <button
              onClick={() => {
                setToastMessage(null);
                setShowAddModal(true);
              }}
              className="px-5 py-2.5 bg-[#493222] hover:bg-[#38271C] text-xs font-bold text-[#FFF9F1] rounded-xl inline-flex items-center gap-2 shadow-xs transition-colors cursor-pointer"
            >
              <Plus className="w-4 h-4" />
              <span>Create First Class & Section</span>
            </button>
          )}
        </div>
      ) : (
        <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl overflow-hidden shadow-2xs">
          <AdminTableScroll label="Classes and sections">
            <table className="w-full text-left text-xs">
              <thead className="bg-[#F8F0E5]/80 text-[#806A56] uppercase text-[10px] tracking-wider font-bold border-b border-[#E6D8C7]">
                <tr>
                  <th className="py-3 px-4 w-12">#</th>
                  <th className="py-3 px-4">Class / Program</th>
                  <th className="py-3 px-4">Section</th>
                  <th className="py-3 px-4">Enrolled Students</th>
                  <th className="py-3 px-4">Class Representative</th>
                  <th className="py-3 px-4">Status</th>
                  <th className="py-3 px-4 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E6D8C7]/50 text-[#38271C]">
                {filtered.map((item, idx) => (
                    <tr
                      key={item.id}
                      className="hover:bg-[#F3E9DD]/40 transition-colors"
                    >
                      <td className="py-3.5 px-4 font-semibold text-[#806A56] tabular-nums">{idx + 1}</td>
                      <td className="py-3.5 px-4 font-bold text-[#38271C]">
                        <span className="px-2.5 py-1 bg-[#EFE3D3] text-[#493222] rounded-md font-mono text-xs">
                          {item.class}
                        </span>
                      </td>
                      <td className="py-3.5 px-4 font-bold text-[#38271C]">{item.section}</td>
                      <td className="py-3.5 px-4 font-semibold text-[#38271C]">
                        <button
                          onClick={() => setViewRosterClass(item)}
                          className="flex items-center gap-1.5 text-[#493222] hover:underline cursor-pointer tabular-nums"
                          title="View enrolled students roster"
                        >
                          <Users className="w-3.5 h-3.5 text-[#806A56]" />
                          <span>{item.totalStudents} {item.totalStudents === 1 ? 'Student' : 'Students'}</span>
                        </button>
                      </td>
                      <td className="py-3.5 px-4">
                        {item.assignedCR ? (
                          <div className="flex items-center gap-1.5">
                            <UserCheck className="w-3.5 h-3.5 text-[#3A7BD5] shrink-0" />
                            <div>
                              <span className="font-bold text-[#38271C]">{item.assignedCR}</span>
                              {item.assignedCREmail && (
                                <span className="block text-[10px] font-mono text-[#806A56]">
                                  {item.assignedCREmail}
                                </span>
                              )}
                            </div>
                          </div>
                        ) : (
                          <span className="text-[#806A56] italic text-[11px]">No CR Appointed</span>
                        )}
                      </td>
                      <td className="py-3.5 px-4">
                        <span
                          className={`px-2.5 py-0.5 text-[10px] font-bold rounded-full ${
                            item.status === 'Active'
                              ? 'bg-[#EAF2E9] text-[#668064]'
                              : 'bg-[#FDE8E4] text-[#C84B31]'
                          }`}
                        >
                          {item.status}
                        </span>
                      </td>
                      <td className="py-3.5 px-4 text-right">
                        <div className="flex items-center justify-end gap-1.5">
                          <button
                            onClick={() => setViewRosterClass(item)}
                            className="px-2.5 py-1 bg-[#F8F0E5] hover:bg-[#EFE3D3] text-[#493222] font-bold text-[11px] rounded-lg border border-[#E6D8C7] transition-colors cursor-pointer"
                          >
                            View Roster
                          </button>
                          {onNavigateToCRAssignments ? (
                            <button
                              onClick={() => onNavigateToCRAssignments(`${item.class} ${item.section}`)}
                              className="px-2.5 py-1 bg-[#3A7BD5]/10 hover:bg-[#3A7BD5]/20 text-[#3A7BD5] font-bold text-[11px] rounded-lg transition-colors cursor-pointer"
                              title="Manage Class CR in CR Section"
                            >
                              {item.assignedCR ? 'Manage CR' : 'Appoint CR'}
                            </button>
                          ) : onOpenRoleAssignment ? (
                            <button
                              onClick={() => onOpenRoleAssignment(null, `${item.class} ${item.section}`)}
                              className="px-2.5 py-1 bg-[#3A7BD5]/10 hover:bg-[#3A7BD5]/20 text-[#3A7BD5] font-bold text-[11px] rounded-lg transition-colors cursor-pointer"
                              title="Appoint or Replace CR"
                            >
                              {item.assignedCR ? 'Replace CR' : 'Appoint CR'}
                            </button>
                          ) : null}
                          <button
                            onClick={() => handleInitiateDelete(item)}
                            className="p-1.5 text-[#C84B31] hover:text-white rounded-lg hover:bg-[#C84B31] transition-colors cursor-pointer"
                            title="Permanently Delete Class & Everything Linked"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </td>
                    </tr>
                ))}
              </tbody>
            </table>
          </AdminTableScroll>
        </div>
      )}

      {/* 4. Modal: Add Academic Class & Section */}
      {showAddModal && (
        <div className="fixed inset-0 z-50 bg-[#2E1F14]/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl p-6 w-full max-w-md shadow-2xl relative space-y-4 animate-in fade-in zoom-in-95">
            <button
              onClick={() => setShowAddModal(false)}
              className="absolute right-4 top-4 text-[#806A56] hover:text-[#38271C] cursor-pointer"
            >
              <X className="w-5 h-5" />
            </button>

            <div>
              <h2 className="text-base font-bold text-[#38271C]">Add Academic Class & Section</h2>
              <p className="text-xs text-[#806A56] mt-0.5">
                Configure official academic offering for university student enrollment
              </p>
            </div>

            <form onSubmit={handleAddClass} className="space-y-3.5">
              <div>
                <label className="text-xs font-bold text-[#38271C] block mb-1">
                  Degree Program / Class *
                </label>
                <select
                  value={newClass.program}
                  onChange={(e) => setNewClass({ ...newClass, program: e.target.value })}
                  className="w-full p-2.5 bg-white border border-[#D8C7B4] rounded-xl text-xs font-semibold text-[#38271C] focus:outline-none focus:ring-2 focus:ring-[#493222]"
                >
                  <option value="BSCS">BSCS (BS Computer Science)</option>
                  <option value="BSSE">BSSE (BS Software Engineering)</option>
                  <option value="BSIT">BSIT (BS Information Technology)</option>
                  <option value="MCS">MCS (Master of Computer Science)</option>
                  <option value="MSCS">MSCS (MS Computer Science)</option>
                  <option value="OTHER">Custom Program Name...</option>
                </select>
              </div>

              {newClass.program === 'OTHER' && (
                <div>
                  <label className="text-xs font-bold text-[#38271C] block mb-1">
                    Custom Program Abbreviation *
                  </label>
                  <input
                    type="text"
                    required
                    placeholder="e.g. BSAI or BSDS"
                    value={newClass.customProgram}
                    onChange={(e) => setNewClass({ ...newClass, customProgram: e.target.value })}
                    className="w-full p-2.5 bg-white border border-[#D8C7B4] rounded-xl text-xs text-[#38271C] uppercase font-mono focus:outline-none focus:ring-2 focus:ring-[#493222]"
                  />
                </div>
              )}

              <div>
                <label className="text-xs font-bold text-[#38271C] block mb-1">
                  Section Code * (e.g. 1A, 2B, 3A)
                </label>
                <input
                  type="text"
                  required
                  placeholder="e.g. 1A"
                  value={newClass.section}
                  onChange={(e) => setNewClass({ ...newClass, section: e.target.value })}
                  className="w-full p-2.5 bg-white border border-[#D8C7B4] rounded-xl text-xs text-[#38271C] uppercase font-mono focus:outline-none focus:ring-2 focus:ring-[#493222]"
                />
              </div>

              <div className="flex items-center justify-end gap-2.5 pt-2">
                <button
                  type="button"
                  onClick={() => setShowAddModal(false)}
                  className="px-4 py-2 border border-[#D8C7B4] rounded-xl text-xs font-bold text-[#806A56] hover:bg-white cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isSaving}
                  className="px-5 py-2 bg-[#493222] hover:bg-[#38271C] text-xs font-bold text-[#FFF9F1] rounded-xl flex items-center gap-1.5 transition-colors shadow-xs cursor-pointer disabled:opacity-50"
                >
                  {isSaving ? <span>Saving...</span> : <span>Create Class</span>}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* 5. Modal: View Registered Students Roster & Appoint CR */}
      {viewRosterClass && (
        <div className="fixed inset-0 z-50 bg-[#2E1F14]/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl p-6 w-full max-w-lg shadow-2xl relative space-y-4 animate-in fade-in zoom-in-95 max-h-[85vh] flex flex-col">
            <button
              onClick={() => setViewRosterClass(null)}
              className="absolute right-4 top-4 text-[#806A56] hover:text-[#38271C] cursor-pointer"
            >
              <X className="w-5 h-5" />
            </button>

            <div>
              <div className="flex items-center gap-2">
                <h2 className="text-base font-bold text-[#38271C]">
                  Roster: {viewRosterClass.class} Section {viewRosterClass.section}
                </h2>
                <span className="px-2 py-0.5 bg-[#493222] text-[#FFF9F1] text-[10px] font-bold rounded-md">
                  {enrolledStudentsInSelectedClass.length} Enrolled
                </span>
              </div>
              <p className="text-xs text-[#806A56] mt-0.5">
                Genuine registered student accounts enrolled in this specific academic section
              </p>
            </div>

            {/* Enrolled Students List */}
            <div className="flex-1 overflow-y-auto space-y-2 pr-1">
              {enrolledStudentsInSelectedClass.length === 0 ? (
                <div className="p-6 text-center text-xs text-[#806A56] bg-white rounded-2xl border border-[#E6D8C7] space-y-2">
                  <p className="font-bold text-[#38271C]">No students are enrolled in this class yet.</p>
                  <p className="text-[11px] leading-relaxed">
                    Students must register an account and select this class during registration before a Class Representative can be appointed.
                  </p>
                </div>
              ) : (
                enrolledStudentsInSelectedClass.map((student) => {
                  const isClassCR =
                    (student.isCR || student.role === 'cr' || student.roles?.includes('cr')) &&
                    student.crStatus !== 'revoked';

                  return (
                    <div
                      key={student.id}
                      className="p-3 bg-white border border-[#E6D8C7] rounded-2xl flex items-center justify-between"
                    >
                      <div className="flex items-center gap-3 min-w-0">
                        <div className="w-8 h-8 rounded-full bg-[#493222] text-[#FFF9F1] font-bold text-xs flex items-center justify-center shrink-0">
                          {student.name.charAt(0)}
                        </div>
                        <div className="min-w-0">
                          <div className="flex items-center gap-2">
                            <span className="font-bold text-xs text-[#38271C] truncate">{student.name}</span>
                            {isClassCR && (
                              <span className="px-2 py-0.2 bg-[#3A7BD5]/10 text-[#3A7BD5] text-[10px] font-bold rounded-full">
                                Appointed CR
                              </span>
                            )}
                          </div>
                          <div className="text-[11px] font-mono text-[#806A56] truncate">{student.email}</div>
                          {student.studentId && (
                            <div className="text-[10px] font-bold text-[#668064]">{student.studentId}</div>
                          )}
                        </div>
                      </div>

                      {onNavigateToCRAssignments ? (
                        <button
                          onClick={() => {
                            setViewRosterClass(null);
                            onNavigateToCRAssignments(`${viewRosterClass.class} ${viewRosterClass.section}`);
                          }}
                          className={`px-3 py-1 text-[11px] font-bold rounded-lg transition-colors cursor-pointer ${
                            isClassCR
                              ? 'bg-[#F8F0E5] text-[#806A56] hover:bg-[#EFE3D3]'
                              : 'bg-[#3A7BD5] hover:bg-[#2b64b3] text-white shadow-2xs'
                          }`}
                        >
                          {isClassCR ? 'Manage CR Scope' : 'Appoint as CR'}
                        </button>
                      ) : onOpenRoleAssignment ? (
                        <button
                          onClick={() => {
                            setViewRosterClass(null);
                            onOpenRoleAssignment(
                              student,
                              `${viewRosterClass.class} ${viewRosterClass.section}`
                            );
                          }}
                          className={`px-3 py-1 text-[11px] font-bold rounded-lg transition-colors cursor-pointer ${
                            isClassCR
                              ? 'bg-[#F8F0E5] text-[#806A56] hover:bg-[#EFE3D3]'
                              : 'bg-[#3A7BD5] hover:bg-[#2b64b3] text-white shadow-2xs'
                          }`}
                        >
                          {isClassCR ? 'Reassign Scope' : 'Appoint as CR'}
                        </button>
                      ) : null}
                    </div>
                  );
                })
              )}
            </div>

            <div className="flex items-center justify-end pt-2 border-t border-[#E6D8C7]">
              <button
                type="button"
                onClick={() => setViewRosterClass(null)}
                className="px-4 py-2 bg-[#493222] text-white rounded-xl text-xs font-bold hover:bg-[#38271C] cursor-pointer"
              >
                Close Roster
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 6. Red Danger Confirmation Dialog: Permanent Class Cascade Deletion */}
      {classToDelete && (() => {
        const reauthCaps = getAdminReauthCapabilities();
        const requiredClassLabel = `${classToDelete.class} ${classToDelete.section}`.trim();
        const isNameMatched =
          deleteConfirmInput.trim().toUpperCase() === requiredClassLabel.toUpperCase();
        const showPasswordGate = reauthCaps.supportsPassword || !reauthCaps.supportsGoogle;

        return (
          <div
            className="fixed inset-0 z-50 bg-[#2E1F14]/70 backdrop-blur-xs flex items-center justify-center p-4"
            onClick={(e) => {
              if (e.target === e.currentTarget) {
                e.stopPropagation();
              }
            }}
          >
            <div className="bg-[#FFF9F1] border-2 border-[#C84B31] rounded-3xl p-6 sm:p-7 w-full max-w-lg shadow-2xl relative space-y-4 animate-in fade-in zoom-in-95 max-h-[92vh] flex flex-col overflow-y-auto">
              {/* Header */}
              <div className="flex items-start gap-3">
                <div className="w-10 h-10 rounded-2xl bg-[#FDE8E4] border border-[#F5C2B8] text-[#C84B31] flex items-center justify-center shrink-0">
                  <AlertTriangle className="w-5 h-5 text-[#C84B31]" />
                </div>
                <div className="flex-1 min-w-0">
                  <span className="px-2 py-0.5 bg-[#FDE8E4] text-[#C84B31] border border-[#F5C2B8] text-[10px] font-bold rounded-md uppercase tracking-wider">
                    Irreversible Cascade Deletion
                  </span>
                  <h3 className="text-base font-bold text-[#38271C] mt-0.5">
                    Permanently Delete Class: {requiredClassLabel}
                  </h3>
                </div>
                <button
                  onClick={resetDeleteModalState}
                  disabled={isDeleting}
                  className="text-[#806A56] hover:text-[#38271C] cursor-pointer p-1 disabled:opacity-40"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>

              {/* Blast-Radius Inspection */}
              <div className="bg-white border border-[#E6D8C7] rounded-2xl p-4 space-y-3">
                <div className="flex items-center justify-between text-xs font-bold text-[#38271C]">
                  <span className="flex items-center gap-1.5">
                    <ShieldAlert className="w-4 h-4 text-[#C84B31]" />
                    <span>Permanent Cascade Blast Radius</span>
                  </span>
                  {isAuditingDependencies && (
                    <span className="text-[10px] text-[#806A56] animate-pulse">Inspecting database...</span>
                  )}
                </div>

                {isAuditingDependencies ? (
                  <div className="py-4 text-center text-xs text-[#806A56] space-y-1">
                    <div className="animate-spin w-5 h-5 border-2 border-[#493222] border-t-transparent rounded-full mx-auto" />
                    <p>Counting subjects, students, attendance sessions, and schedules...</p>
                  </div>
                ) : classDependencyReport ? (
                  <div className="space-y-3">
                    <div className="grid grid-cols-3 gap-2 text-center">
                      <div className="p-2 bg-[#FFF9F1] rounded-xl border border-[#E6D8C7]">
                        <span className="block text-sm font-bold font-mono tabular-nums text-[#38271C]">
                          {classDependencyReport.subjectsInClassCount}
                        </span>
                        <span className="text-[10px] text-[#806A56] font-medium">Subjects</span>
                      </div>
                      <div className="p-2 bg-[#FFF9F1] rounded-xl border border-[#E6D8C7]">
                        <span className="block text-sm font-bold font-mono tabular-nums text-[#38271C]">
                          {classDependencyReport.enrolledStudentsCount}
                        </span>
                        <span className="text-[10px] text-[#806A56] font-medium">Students</span>
                      </div>
                      <div className="p-2 bg-[#FFF9F1] rounded-xl border border-[#E6D8C7]">
                        <span className="block text-sm font-bold font-mono tabular-nums text-[#38271C]">
                          {classDependencyReport.activeCRCount}
                        </span>
                        <span className="text-[10px] text-[#806A56] font-medium">Active CRs</span>
                      </div>
                      <div className="p-2 bg-[#FFF9F1] rounded-xl border border-[#E6D8C7]">
                        <span className="block text-sm font-bold font-mono tabular-nums text-[#38271C]">
                          {classDependencyReport.attendanceSessionsCount}
                        </span>
                        <span className="text-[10px] text-[#806A56] font-medium">Attendance Days</span>
                      </div>
                      <div className="p-2 bg-[#FFF9F1] rounded-xl border border-[#E6D8C7]">
                        <span className="block text-sm font-bold font-mono tabular-nums text-[#38271C]">
                          {classDependencyReport.schedulesCount}
                        </span>
                        <span className="text-[10px] text-[#806A56] font-medium">Timetables</span>
                      </div>
                      <div className="p-2 bg-[#FFF9F1] rounded-xl border border-[#E6D8C7]">
                        <span className="block text-sm font-bold font-mono tabular-nums text-[#38271C]">
                          {classDependencyReport.assignmentsCount + classDependencyReport.documentsCount}
                        </span>
                        <span className="text-[10px] text-[#806A56] font-medium">Tasks & Files</span>
                      </div>
                    </div>

                    <div className="p-3 bg-[#FDE8E4] border border-[#F5C2B8] rounded-xl text-[11px] text-[#7A2312] leading-relaxed">
                      Confirming will <strong>permanently delete everything</strong> belonging to <strong>{requiredClassLabel}</strong>: all class subjects, enrolled student &amp; CR accounts, CR appointments, attendance history, schedules, assignments, documents, and notices. Master Admin account is never affected.
                    </div>
                  </div>
                ) : null}
              </div>

              {/* Gate 1: Exact-Name Typed Verification */}
              <div className="space-y-1.5">
                <label className="text-xs font-bold text-[#38271C] block">
                  1. Type <span className="font-mono bg-[#F8F0E5] px-1.5 py-0.5 rounded text-[#C84B31] border border-[#E6D8C7] select-all">{requiredClassLabel}</span> to confirm:
                </label>
                <input
                  type="text"
                  value={deleteConfirmInput}
                  onChange={(e) => {
                    setDeleteConfirmInput(e.target.value);
                    if (deleteModalError) setDeleteModalError('');
                  }}
                  placeholder={`Type "${requiredClassLabel}"`}
                  disabled={isDeleting}
                  className="w-full px-3.5 py-2.5 bg-white border-2 border-[#D8C7B4] focus:border-[#C84B31] rounded-xl text-xs text-[#38271C] font-mono focus:outline-none"
                />
                <p className="text-[10px] text-[#806A56]">
                  {isNameMatched ? (
                    <span className="text-[#668064] font-bold inline-flex items-center gap-1">
                      <Check className="w-3 h-3" /> Class name verified.
                    </span>
                  ) : (
                    <span>Exact class &amp; section name is required.</span>
                  )}
                </p>
              </div>

              {/* Gate 2: Master Admin Password Re-Authentication */}
              <div className="space-y-2 p-3.5 bg-[#F8F0E5] border border-[#E6D8C7] rounded-2xl">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-bold text-[#38271C] flex items-center gap-1.5">
                    <Lock className="w-3.5 h-3.5 text-[#493222]" />
                    <span>2. Master Admin Re-Authentication</span>
                  </span>
                  <span className="text-[10px] font-mono text-[#806A56] truncate max-w-[200px]">
                    {reauthCaps.email || adminEmail}
                  </span>
                </div>

                {showPasswordGate ? (
                  <div className="relative">
                    <input
                      type={showDeletePassword ? 'text' : 'password'}
                      value={deleteAdminPassword}
                      disabled={isDeleting}
                      autoComplete="current-password"
                      onChange={(e) => {
                        setDeleteAdminPassword(e.target.value);
                        if (deleteModalError) setDeleteModalError('');
                      }}
                      placeholder="Enter Master Admin password to authorize deletion"
                      className="w-full pl-3.5 pr-10 py-2.5 bg-white border border-[#D8C7B4] focus:border-[#C84B31] rounded-xl text-xs text-[#38271C] focus:outline-none"
                    />
                    <button
                      type="button"
                      onClick={() => setShowDeletePassword((v) => !v)}
                      className="absolute right-3 top-1/2 -translate-y-1/2 text-[#806A56] hover:text-[#38271C] cursor-pointer"
                      aria-label={showDeletePassword ? 'Hide password' : 'Show password'}
                    >
                      {showDeletePassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </button>
                  </div>
                ) : (
                  <p className="text-[11px] text-[#806A56]">
                    Your Master Admin account uses Google sign-in. Click below to re-authenticate via Google and execute permanent class deletion.
                  </p>
                )}
              </div>

              {deleteModalError && (
                <div className="p-3 bg-[#FDE8E4] border border-[#F5C2B8] text-[#C84B31] text-xs font-bold rounded-xl flex items-center gap-2">
                  <AlertCircle className="w-4 h-4 shrink-0" />
                  <span>{deleteModalError}</span>
                </div>
              )}

              {/* Actions */}
              <div className="flex items-center justify-end gap-2.5 pt-3 border-t border-[#E6D8C7]">
                <button
                  type="button"
                  onClick={resetDeleteModalState}
                  disabled={isDeleting}
                  className="px-4 py-2 border border-[#D8C7B4] rounded-xl text-xs font-bold text-[#806A56] hover:bg-white cursor-pointer disabled:opacity-40"
                >
                  Cancel
                </button>
                {showPasswordGate ? (
                  <button
                    type="button"
                    onClick={() => handleConfirmDelete(false)}
                    disabled={
                      isDeleting ||
                      isAuditingDependencies ||
                      !isNameMatched ||
                      !deleteAdminPassword
                    }
                    className="px-5 py-2 bg-[#C84B31] hover:bg-[#a83c25] disabled:opacity-40 disabled:cursor-not-allowed text-white text-xs font-bold rounded-xl flex items-center gap-1.5 transition-colors shadow-xs cursor-pointer"
                  >
                    <Trash2 className="w-4 h-4" />
                    <span>
                      {isDeleting ? 'Deleting Permanently...' : 'Permanently Delete Class & Everything'}
                    </span>
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => handleConfirmDelete(true)}
                    disabled={isDeleting || isAuditingDependencies || !isNameMatched}
                    className="px-5 py-2 bg-[#C84B31] hover:bg-[#a83c25] disabled:opacity-40 disabled:cursor-not-allowed text-white text-xs font-bold rounded-xl flex items-center gap-1.5 transition-colors shadow-xs cursor-pointer"
                  >
                    <Trash2 className="w-4 h-4" />
                    <span>
                      {isDeleting ? 'Deleting Permanently...' : 'Verify Google & Delete Permanently'}
                    </span>
                  </button>
                )}
              </div>
            </div>
          </div>
        );
      })()}
    </div>
  );
};
