import React, { useState } from 'react';
import { Search, ChevronRight, BookOpen } from 'lucide-react';
import { SubjectInfo, DocumentItem, AssignmentItem } from '../../data/portalData';
import { SubjectDetailView } from './SubjectDetailView';
import { UserAvatar } from '../common/UserAvatar';
import { useOptionalTeacherIdentity } from '../../contexts/TeacherIdentityContext';
import { doesStudentContentMatchSubject } from '../../lib/multiSubjectTeachingPolicy';
import { StudentManualSyncBar, type StudentSyncStatus } from '../common/StudentManualSyncBar';

interface ClassesScreenProps {
  subjects: SubjectInfo[];
  documents: DocumentItem[];
  assignments: AssignmentItem[];
  selectedSubjectId: string | null;
  onSelectSubject: (subjectId: string | null) => void;
  onOpenDocument: (doc: DocumentItem) => void;
  onOpenAssignment: (asg: AssignmentItem) => void;
  isOffline?: boolean;
  onRefreshDocuments?: () => void;
  isRefreshingDocuments?: boolean;
  documentsSyncStatus?: StudentSyncStatus;
  documentsSyncMessage?: string | null;
  documentsSyncError?: string | null;
  documentsLastRefreshedAt?: number | null;
  hasMoreDocuments?: boolean;
  isLoadingMoreDocuments?: boolean;
  onLoadMoreDocuments?: () => void;
  onRefreshAssignments?: () => void;
  isRefreshingAssignments?: boolean;
  assignmentsSyncStatus?: StudentSyncStatus;
  assignmentsSyncMessage?: string | null;
  assignmentsSyncError?: string | null;
  assignmentsLastRefreshedAt?: number | null;
  offlineNoteDocIds?: Set<string>;
  savingOfflineDocId?: string | null;
  onToggleSaveNoteOffline?: (doc: DocumentItem) => void;
}

export const ClassesScreen: React.FC<ClassesScreenProps> = ({
  subjects,
  documents,
  assignments,
  selectedSubjectId,
  onSelectSubject,
  onOpenDocument,
  onOpenAssignment,
  isOffline = false,
  onRefreshDocuments,
  isRefreshingDocuments = false,
  documentsSyncStatus = 'idle',
  documentsSyncMessage = null,
  documentsSyncError = null,
  documentsLastRefreshedAt = null,
  hasMoreDocuments = false,
  isLoadingMoreDocuments = false,
  onLoadMoreDocuments,
  onRefreshAssignments,
  isRefreshingAssignments = false,
  assignmentsSyncStatus = 'idle',
  assignmentsSyncMessage = null,
  assignmentsSyncError = null,
  assignmentsLastRefreshedAt = null,
  offlineNoteDocIds,
  savingOfflineDocId = null,
  onToggleSaveNoteOffline,
}) => {
  const [searchQuery, setSearchQuery] = useState('');
  const teacherIdentity = useOptionalTeacherIdentity();

  // If a subject is selected, render the dedicated Subject Details view
  const activeSubject = subjects.find((s) => s.id === selectedSubjectId);
  if (activeSubject) {
    return (
      <SubjectDetailView
        subject={activeSubject}
        documents={documents}
        assignments={assignments}
        onBack={() => onSelectSubject(null)}
        onOpenDocument={onOpenDocument}
        onOpenAssignment={onOpenAssignment}
        isOffline={isOffline}
        onRefreshDocuments={onRefreshDocuments}
        isRefreshingDocuments={isRefreshingDocuments}
        documentsSyncStatus={documentsSyncStatus}
        documentsSyncMessage={documentsSyncMessage}
        documentsSyncError={documentsSyncError}
        documentsLastRefreshedAt={documentsLastRefreshedAt}
        hasMoreDocuments={hasMoreDocuments}
        isLoadingMoreDocuments={isLoadingMoreDocuments}
        onLoadMoreDocuments={onLoadMoreDocuments}
        onRefreshAssignments={onRefreshAssignments}
        isRefreshingAssignments={isRefreshingAssignments}
        assignmentsSyncStatus={assignmentsSyncStatus}
        assignmentsSyncMessage={assignmentsSyncMessage}
        assignmentsSyncError={assignmentsSyncError}
        assignmentsLastRefreshedAt={assignmentsLastRefreshedAt}
        offlineNoteDocIds={offlineNoteDocIds}
        savingOfflineDocId={savingOfflineDocId}
        onToggleSaveNoteOffline={onToggleSaveNoteOffline}
      />
    );
  }

  const query = searchQuery.trim().toLowerCase();
  const filteredSubjects = subjects.filter((subject) =>
    [subject.name, subject.fullName, subject.teacher, subject.code].some(
      (value) => value?.toLowerCase().includes(query)
    )
  );

  return (
    <div className="space-y-3 lg:pb-8">
      <h1 className="text-2xl sm:text-3xl font-bold tracking-tight">My Classes</h1>

      {/* Search Input */}
      {subjects.length > 0 && (
        <div className="relative">
          <Search className="w-4 h-4 absolute left-3.5 top-1/2 -translate-y-1/2 text-[#806A56]" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            aria-label="Search classes, codes or teachers"
            placeholder="Search classes, codes or teachers"
            className="w-full pl-10 pr-4 py-2.5 bg-white border border-[#DED5CA] rounded-xl text-sm text-[#38271C] placeholder:text-[#826E5D] outline-none focus:border-[#493222] focus:ring-1 focus:ring-[#493222] transition-all shadow-2xs"
          />
        </div>
      )}

      {/* Controlled Manual Refresh Control for Class Documents & Study Material */}
      {(onRefreshDocuments || documentsLastRefreshedAt || documentsSyncStatus !== 'idle' || isOffline) && (
        <StudentManualSyncBar
          compact
          minimal
          buttonLabel="Refresh Documents"
          onRefresh={onRefreshDocuments}
          isRefreshing={isRefreshingDocuments}
          isOffline={isOffline}
          syncStatus={documentsSyncStatus}
          syncMessage={documentsSyncMessage}
          syncError={documentsSyncError}
          lastRefreshedAt={documentsLastRefreshedAt}
          fallbackLabel="Cached study material · Tap Refresh Documents to check new uploads"
        />
      )}

      {/* Subject Cards List or Empty States */}
      {subjects.length === 0 ? (
        <div className="p-8 text-center student-card bg-white border border-[#E9E2D9] rounded-2xl space-y-2">
          <BookOpen className="w-10 h-10 text-[#B39E8A] mx-auto" />
          <h3 className="text-sm font-bold text-[#38271C]">No Classes Configured Yet</h3>
          <p className="text-xs text-[#806A56] max-w-sm mx-auto leading-relaxed">
            Your enrolled subjects will appear here once configured by the university administration.
          </p>
        </div>
      ) : filteredSubjects.length === 0 ? (
        <div className="p-6 text-center student-card bg-white border border-[#E9E2D9] rounded-2xl">
          <p className="text-xs text-[#806A56]">
            No classes match &ldquo;{searchQuery}&rdquo;.
          </p>
        </div>
      ) : (
        <div className="grid gap-3 lg:grid-cols-2 lg:gap-4">
          {filteredSubjects.map((subject) => {
            const docCount = documents.filter((d) =>
              doesStudentContentMatchSubject(d, subject)
            ).length;

            const asgCount = assignments.filter((a) =>
              doesStudentContentMatchSubject(a, subject)
            ).length;

            const teacherInput = {
              teacherUid: subject.teacherUid,
              subjectId: subject.id,
              teacherEmail: subject.teacherEmail,
              teacherName: subject.teacher,
            };
            const resolvedName = teacherIdentity?.resolveTeacherName(teacherInput) ?? subject.teacher;
            const resolvedTarget = teacherIdentity?.resolveTeacherTarget(teacherInput) ?? null;

            return (
              <article key={subject.id} className="relative min-w-0 rounded-2xl bg-white border border-[#E3DAD0] p-5 transition-colors hover:border-[#AC927D] focus-within:border-[#724A32]">
                <div className="flex items-center justify-between gap-3 text-xs font-medium text-[#725C4B]">
                  <span className="tracking-wide">{subject.code}</span>
                  <span>{subject.room}</span>
                </div>
                <h2 className="mt-2">
                  <button type="button" onClick={() => onSelectSubject(subject.id)}
                    className="flex w-full items-center justify-between gap-3 text-left cursor-pointer after:absolute after:inset-0 after:rounded-2xl">
                    <span className="text-[22px] sm:text-2xl font-bold tracking-tight leading-tight [overflow-wrap:anywhere] first-letter:uppercase">{subject.name}</span>
                    <ChevronRight aria-hidden="true" size={19} className="shrink-0 text-[#806A56]" />
                  </button>
                </h2>
                <div className="mt-3 flex items-center gap-2 text-sm text-[#594638]">
                  <UserAvatar name={resolvedName} target={resolvedTarget} viewer={teacherIdentity?.viewer}
                    portalContext="student_portal" studentScopedSubjects={teacherIdentity?.studentScopedSubjects}
                    size="xs" tone="warm" className="w-6 h-6 text-[10px]" />
                  <span className="break-words min-w-0">{resolvedName}</span>
                </div>
                <div className="mt-4 flex flex-wrap gap-x-5 gap-y-1 border-t border-[#EFE9E2] pt-3 text-[13px] text-[#725C4B]">
                  <span>{docCount} {docCount === 1 ? 'file' : 'files'}</span>
                  <span>{asgCount} {asgCount === 1 ? 'assignment' : 'assignments'}</span>
                </div>
              </article>
            );
          })}
        </div>
      )}

      {hasMoreDocuments && onLoadMoreDocuments && (
        <div className="pt-1 flex justify-center">
          <button
            type="button"
            onClick={onLoadMoreDocuments}
            disabled={isLoadingMoreDocuments}
            className="min-h-[44px] px-4 py-2 rounded-xl bg-[#EFE3D3] hover:bg-[#E6D8C7] disabled:opacity-60 border border-[#D8C7B4] text-xs font-bold text-[#493222] transition-colors cursor-pointer touch-manipulation"
          >
            {isLoadingMoreDocuments ? 'Loading earlier documents...' : 'Load Earlier Documents'}
          </button>
        </div>
      )}
    </div>
  );
};
