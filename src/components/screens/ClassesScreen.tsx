import React, { useState } from 'react';
import {
  Search,
  ChevronRight,
  Code2,
  Monitor,
  Briefcase,
  BookOpen,
  Calculator,
  Atom,
  FileText,
  CheckSquare,
} from 'lucide-react';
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

  const filteredSubjects = subjects.filter(
    (s) =>
      s.name.toLowerCase().includes(searchQuery.toLowerCase()) ||
      s.teacher.toLowerCase().includes(searchQuery.toLowerCase()) ||
      s.fullName.toLowerCase().includes(searchQuery.toLowerCase())
  );

  const getSubjectIcon = (iconName: string) => {
    switch (iconName) {
      case 'code':
        return <Code2 className="w-5 h-5 text-[#493222]" />;
      case 'monitor':
        return <Monitor className="w-5 h-5 text-[#493222]" />;
      case 'briefcase':
        return <Briefcase className="w-5 h-5 text-[#493222]" />;
      case 'book':
        return <BookOpen className="w-5 h-5 text-[#493222]" />;
      case 'calculator':
        return <Calculator className="w-5 h-5 text-[#493222]" />;
      case 'atom':
        return <Atom className="w-5 h-5 text-[#493222]" />;
      default:
        return <BookOpen className="w-5 h-5 text-[#493222]" />;
    }
  };

  return (
    <div className="space-y-4 pb-20 lg:pb-8">
      {/* Title */}
      <div className="flex items-center justify-between pt-1">
        <div>
          <h2 className="text-xl sm:text-2xl font-bold tracking-tight text-[#38271C]">
            My Classes
          </h2>
          <p className="text-xs font-medium text-[#806A56] mt-0.5">
            Curriculum Courses · Department of Computer Science &amp; Software Engineering
          </p>
        </div>
        <span className="text-xs font-bold text-[#493222] bg-[#EFE3D3] px-3 py-1 rounded-full border border-[#E6D8C7]">
          {subjects.length} {subjects.length === 1 ? 'Subject' : 'Subjects'}
        </span>
      </div>

      {/* Controlled Manual Refresh Control for Class Documents & Study Material */}
      {(onRefreshDocuments || documentsLastRefreshedAt || documentsSyncStatus !== 'idle' || isOffline) && (
        <StudentManualSyncBar
          compact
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

      {/* Search Input */}
      {subjects.length > 0 && (
        <div className="relative">
          <Search className="w-4 h-4 absolute left-3.5 top-1/2 -translate-y-1/2 text-[#806A56]" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search classes or professors..."
            className="w-full pl-10 pr-4 py-2.5 bg-[#FFF9F1] border border-[#E6D8C7] rounded-xl text-xs text-[#38271C] placeholder:text-[#B39E8A] outline-none focus:border-[#493222] focus:ring-1 focus:ring-[#493222] transition-all shadow-2xs"
          />
        </div>
      )}

      {/* Subject Cards List or Empty States */}
      {subjects.length === 0 ? (
        <div className="p-8 text-center bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl space-y-2">
          <BookOpen className="w-10 h-10 text-[#B39E8A] mx-auto" />
          <h3 className="text-sm font-bold text-[#38271C]">No Classes Configured Yet</h3>
          <p className="text-xs text-[#806A56] max-w-sm mx-auto leading-relaxed">
            Your enrolled subjects will appear here once configured by the university administration.
          </p>
        </div>
      ) : filteredSubjects.length === 0 ? (
        <div className="p-6 text-center bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl">
          <p className="text-xs text-[#806A56]">
            No classes or professors match &ldquo;{searchQuery}&rdquo;.
          </p>
        </div>
      ) : (
        <div className="space-y-2.5 md:space-y-0 md:grid md:grid-cols-2 lg:grid-cols-3 md:gap-4">
          {filteredSubjects.map((subject) => {
            const docCount = documents.filter((d) =>
              doesStudentContentMatchSubject(d, subject)
            ).length;

            const asgCount = assignments.filter((a) =>
              doesStudentContentMatchSubject(a, subject)
            ).length;

            return (
              <div
                key={subject.id}
                onClick={() => onSelectSubject(subject.id)}
                className="p-3.5 bg-[#FFF9F1] hover:bg-[#FFFDF9] border border-[#E6D8C7] hover:border-[#493222] rounded-2xl transition-all shadow-xs cursor-pointer group flex items-center justify-between active:scale-[0.99]"
              >
                <div className="flex items-center gap-3.5">
                  <div className="w-11 h-11 rounded-xl bg-[#F8F0E5] border border-[#E6D8C7] flex items-center justify-center shrink-0 group-hover:scale-105 transition-transform">
                    {getSubjectIcon(subject.iconName)}
                  </div>
                  <div>
                    <h3 className="text-sm font-bold text-[#38271C] group-hover:text-[#493222] transition-colors">
                      {subject.name}
                    </h3>
                    {(() => {
                      const teacherInput = {
                        teacherUid: subject.teacherUid,
                        subjectId: subject.id,
                        teacherEmail: subject.teacherEmail,
                        teacherName: subject.teacher,
                      };
                      const resolvedName = teacherIdentity
                        ? teacherIdentity.resolveTeacherName(teacherInput)
                        : subject.teacher;
                      const resolvedTarget = teacherIdentity
                        ? teacherIdentity.resolveTeacherTarget(teacherInput)
                        : null;
                      return (
                        <div className="flex items-center gap-1.5 mt-1">
                          <UserAvatar
                            name={resolvedName}
                            target={resolvedTarget}
                            viewer={teacherIdentity?.viewer}
                            portalContext="student_portal"
                            studentScopedSubjects={teacherIdentity?.studentScopedSubjects}
                            size="xs"
                            tone="warm"
                            className="w-5 h-5 text-[9px]"
                          />
                          <p className="text-xs text-[#806A56] truncate">{resolvedName}</p>
                        </div>
                      );
                    })()}
                    <div className="flex items-center gap-3 text-[10px] text-[#806A56] mt-1.5 font-medium">
                      <span className="flex items-center gap-1">
                        <FileText className="w-3 h-3 text-[#493222]" />
                        <span>{docCount} Files</span>
                      </span>
                      <span>·</span>
                      <span className="flex items-center gap-1">
                        <CheckSquare className="w-3 h-3 text-[#C84B31]" />
                        <span>{asgCount} {asgCount === 1 ? 'Assignment' : 'Assignments'}</span>
                      </span>
                      <span>·</span>
                      <span>{subject.room}</span>
                    </div>
                  </div>
                </div>

                <div className="flex items-center gap-1 text-[#806A56] group-hover:text-[#493222] transition-colors">
                  <ChevronRight className="w-5 h-5" />
                </div>
              </div>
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
