import React, { useState } from 'react';
import {
  ArrowLeft,
  Search,
  FileText,
  Download,
  Eye,
  CheckSquare,
  Clock,
  MapPin,
  Mail,
  Share2,
  X,
  ExternalLink,
  ChevronRight,
  Paperclip,
  CloudDownload,
  Check,
  Loader2,
} from 'lucide-react';
import {
  SubjectInfo,
  DocumentItem,
  AssignmentItem,
} from '../../data/portalData';
import { VoiceInstructionPlayer } from '../common/VoiceInstructionPlayer';
import { UserAvatar } from '../common/UserAvatar';
import { useOptionalTeacherIdentity } from '../../contexts/TeacherIdentityContext';
import { doesStudentContentMatchSubject } from '../../lib/multiSubjectTeachingPolicy';
import { isPhysicalAssignment } from '../../lib/assignmentSubmissionPolicy';
import { StudentManualSyncBar, type StudentSyncStatus } from '../common/StudentManualSyncBar';
import { classifyDocumentFormat } from '../../lib/documentFiles';
import { downloadDocumentFile } from '../../lib/documentParsers';

interface SubjectDetailViewProps {
  subject: SubjectInfo;
  documents: DocumentItem[];
  assignments: AssignmentItem[];
  onBack: () => void;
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

export const SubjectDetailView: React.FC<SubjectDetailViewProps> = ({
  subject,
  documents,
  assignments,
  onBack,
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
  const [activeTab, setActiveTab] = useState<'documents' | 'assignments'>('documents');
  const [searchQuery, setSearchQuery] = useState('');
  const [categoryFilter, setCategoryFilter] = useState<string>('all');
  const [downloadingDocId, setDownloadingDocId] = useState<string | null>(null);
  const teacherIdentity = useOptionalTeacherIdentity();
  const teacherInput = {
    teacherUid: subject.teacherUid,
    subjectId: subject.id,
    teacherEmail: subject.teacherEmail,
    teacherName: subject.teacher,
  };
  const resolvedTeacherName = teacherIdentity
    ? teacherIdentity.resolveTeacherName(teacherInput)
    : subject.teacher;
  const resolvedTeacherTarget = teacherIdentity
    ? teacherIdentity.resolveTeacherTarget(teacherInput)
    : null;

  const subjectDocs = documents.filter((d) => doesStudentContentMatchSubject(d, subject));
  const subjectAsgs = assignments.filter((a) => doesStudentContentMatchSubject(a, subject));

  const filteredDocs = subjectDocs.filter((doc) => {
    const matchesSearch =
      (doc.title || '').toLowerCase().includes(searchQuery.toLowerCase()) ||
      (doc.fileName || '').toLowerCase().includes(searchQuery.toLowerCase()) ||
      (doc.description || '').toLowerCase().includes(searchQuery.toLowerCase());
    const matchesCategory =
      categoryFilter === 'all' || doc.category === categoryFilter;
    return matchesSearch && matchesCategory;
  });

  const baseCategories = ['all', 'Lectures', 'Lab Work', 'Others', 'Lecture Notes', 'Lab Manual', 'Slides', 'Past Papers'];
  const presentCategories = subjectDocs
    .map((d) => String(d.category || '').trim())
    .filter(Boolean);
  const categories = Array.from(
    new Set([
      'all',
      ...presentCategories,
      ...baseCategories.filter((cat) =>
        cat === 'all' ||
        presentCategories.includes(cat) ||
        ['Lecture Notes', 'Lab Manual', 'Slides', 'Past Papers'].includes(cat)
      ),
    ])
  );

  return (
    <div className="space-y-4 md:pb-8">
      {/* Top Bar with Back Button */}
      <div className="flex items-center justify-between pt-1">
        <button
          onClick={onBack}
          className="flex items-center gap-1.5 text-xs font-semibold text-[#806A56] hover:text-[#38271C] py-1 px-2 -ml-2 rounded-lg hover:bg-[#F3E9DD] transition-colors"
        >
          <ArrowLeft className="w-4 h-4" />
          <span>Back to Classes</span>
        </button>
        <span className="text-xs font-semibold text-[#806A56] bg-[#FFF9F1] px-2.5 py-1 rounded-full border border-[#E6D8C7]">
          {subject.code} · {subject.creditHours}
        </span>
      </div>

      {/* Subject Header Card */}
      <div className="student-card bg-white border border-[#E9E2D9] rounded-2xl p-4 sm:p-5 shadow-xs">
        <h2 className="text-2xl sm:text-3xl font-bold tracking-tight first-letter:uppercase [overflow-wrap:anywhere] text-[#38271C]">
          {subject.name}
        </h2>
        {subject.fullName && subject.fullName !== subject.name && (
          <p className="text-sm text-[#806A56] mt-1">{subject.fullName}</p>
        )}

        <div className="grid grid-cols-2 gap-2 mt-4 pt-3 border-t border-[#E6D8C7] text-xs text-[#806A56]">
          <div className="flex items-center gap-2 min-w-0">
            <UserAvatar
              name={resolvedTeacherName}
              target={resolvedTeacherTarget}
              viewer={teacherIdentity?.viewer}
              portalContext="student_portal"
              studentScopedSubjects={teacherIdentity?.studentScopedSubjects}
              size="xs"
              tone="warm"
              className="w-6 h-6 text-[10px]"
            />
            <span className="font-semibold text-[#38271C] truncate">
              {resolvedTeacherName}
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            <MapPin className="w-3.5 h-3.5 text-[#493222]" />
            <span>{subject.room}</span>
          </div>
          {subject.teacherEmail && subject.teacherEmail !== 'faculty@awkum.edu.pk' && (
            <div className="flex items-center gap-1.5 col-span-2">
              <Mail className="w-3.5 h-3.5 text-[#493222]" />
              <span className="text-[11px]">{subject.teacherEmail}</span>
            </div>
          )}
        </div>
      </div>

      {/* Subject Sub-tabs (Documents, Assignments) */}
      <div className="flex items-center p-1 bg-[#EFE3D3] rounded-xl border border-[#E6D8C7]">
        <button
          onClick={() => setActiveTab('documents')}
          className={`flex-1 py-1.5 text-xs font-bold rounded-lg transition-all ${
            activeTab === 'documents'
              ? 'bg-[#493222] text-[#FFF9F1] shadow-xs'
              : 'text-[#806A56] hover:text-[#38271C]'
          }`}
        >
          Documents ({subjectDocs.length})
        </button>
        <button
          onClick={() => setActiveTab('assignments')}
          className={`flex-1 py-1.5 text-xs font-bold rounded-lg transition-all ${
            activeTab === 'assignments'
              ? 'bg-[#493222] text-[#FFF9F1] shadow-xs'
              : 'text-[#806A56] hover:text-[#38271C]'
          }`}
        >
          Assignments ({subjectAsgs.length})
        </button>
      </div>

      {/* TAB 1: DOCUMENTS */}
      {activeTab === 'documents' && (
        <div className="space-y-3">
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
              fallbackLabel="Cached study material · Tap Refresh Documents to sync"
            />
          )}

          {/* Search files */}
          <div className="relative">
            <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-[#806A56]" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search files in this subject..."
              className="w-full pl-9 pr-3 py-2 bg-[#FFF9F1] border border-[#E6D8C7] rounded-xl text-xs text-[#38271C] placeholder:text-[#B39E8A] outline-none focus:border-[#493222]"
            />
          </div>

          {/* Category Filter Chips */}
          <div className="flex items-center gap-1.5 overflow-x-auto pb-1 no-scrollbar text-xs">
            {categories.map((cat) => (
              <button
                key={cat}
                onClick={() => setCategoryFilter(cat)}
                className={`px-3 py-1 rounded-full text-[11px] font-semibold whitespace-nowrap transition-all ${
                  categoryFilter === cat
                    ? 'bg-[#493222] text-[#FFF9F1]'
                    : 'bg-[#FFF9F1] border border-[#E6D8C7] text-[#806A56] hover:text-[#38271C]'
                }`}
              >
                {cat === 'all' ? 'All Files' : cat}
              </button>
            ))}
          </div>

          {/* Documents List */}
          {filteredDocs.length === 0 ? (
            <div className="p-8 text-center student-card bg-white border border-[#E9E2D9] rounded-2xl">
              <FileText className="w-8 h-8 text-[#806A56] mx-auto mb-2" />
              <h4 className="text-xs font-bold text-[#38271C]">No documents found</h4>
              <p className="text-[11px] text-[#806A56] mt-0.5">
                Try searching for a different keyword or category.
              </p>
            </div>
          ) : (
            <div className="space-y-2 md:space-y-0 md:grid md:grid-cols-2 md:gap-3">
              {filteredDocs.map((doc) => {
                const isCachedOffline = Boolean(offlineNoteDocIds?.has(doc.id));
                const isSavingThis = savingOfflineDocId === doc.id;
                const isDownloadingThis = downloadingDocId === doc.id;
                const formatInfo = classifyDocumentFormat(doc);
                return (
                <div
                  key={doc.id}
                  onClick={() => onOpenDocument(doc)}
                  className="p-3 bg-[#FFF9F1] border border-[#E6D8C7] rounded-xl hover:border-[#493222] transition-colors cursor-pointer group shadow-2xs"
                >
                  <div className="flex items-start justify-between gap-2.5">
                    <div className="flex items-start gap-3 min-w-0">
                      <div
                        className={`w-10 h-10 rounded-xl font-extrabold text-[10px] tracking-tight uppercase flex items-center justify-center shrink-0 mt-0.5 border px-1 ${formatInfo.badgeClasses}`}
                      >
                        {formatInfo.badgeLabel}
                      </div>
                      <div className="min-w-0">
                        <span className="text-[10px] font-semibold text-[#806A56]">
                          {doc.category || formatInfo.categoryLabel}
                        </span>
                        <h4 className="text-xs font-bold text-[#38271C] group-hover:text-[#493222] line-clamp-1">
                          {doc.title}
                        </h4>
                        <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[10px] text-[#806A56] mt-1">
                          <span>{doc.fileSize || formatInfo.categoryLabel}</span>
                          <span aria-hidden="true">·</span>
                          <span>{doc.uploadDate}</span>
                          <span aria-hidden="true">·</span>
                          <span>{doc.uploader}</span>
                          {isCachedOffline && (
                            <>
                              <span aria-hidden="true">·</span>
                              <span className="text-[#446342] font-semibold inline-flex items-center gap-0.5">
                                <Check className="w-3 h-3" />
                                <span>Available offline</span>
                              </span>
                            </>
                          )}
                        </div>
                      </div>
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      {onToggleSaveNoteOffline && doc.fileUrl && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            onToggleSaveNoteOffline(doc);
                          }}
                          disabled={isSavingThis || (isOffline && !isCachedOffline)}
                          className={`min-h-[36px] min-w-[36px] px-2 py-1.5 rounded-lg text-[11px] font-semibold border transition-colors flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50 ${
                            isCachedOffline
                              ? 'bg-[#EAF2E9] border-[#C5DEC3] text-[#446342] hover:bg-[#DDEBD9]'
                              : 'bg-[#F8F0E5] border-[#E6D8C7] text-[#493222] hover:bg-[#EFE3D3]'
                          }`}
                          title={isCachedOffline ? 'Saved for offline reading (click to remove)' : 'Save for offline reading'}
                          aria-label={isCachedOffline ? 'Remove offline copy' : 'Save Offline'}
                        >
                          {isSavingThis ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          ) : isCachedOffline ? (
                            <Check className="w-3.5 h-3.5" />
                          ) : (
                            <CloudDownload className="w-3.5 h-3.5" />
                          )}
                          <span className="hidden sm:inline">
                            {isSavingThis ? 'Saving...' : isCachedOffline ? 'Saved' : 'Save Offline'}
                          </span>
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onOpenDocument(doc);
                        }}
                        className="min-h-[36px] min-w-[36px] p-2 text-[#806A56] hover:text-[#493222] hover:bg-[#F3E9DD] rounded-lg transition-colors flex items-center justify-center cursor-pointer"
                        title="View Document"
                        aria-label="View Document"
                      >
                        <Eye className="w-4 h-4" />
                      </button>
                      {doc.fileUrl && (
                        <button
                          type="button"
                          disabled={isDownloadingThis || (isOffline && !isCachedOffline)}
                          onClick={async (e) => {
                            e.stopPropagation();
                            setDownloadingDocId(doc.id);
                            await downloadDocumentFile({
                              fileUrl: doc.fileUrl,
                              fileName: doc.fileName,
                              fileType: doc.fileExtension || doc.fileType,
                              title: doc.title,
                              docId: doc.id,
                              isOffline,
                              subjectId: doc.subjectId,
                              subjectName: doc.subjectName,
                            });
                            setDownloadingDocId(null);
                          }}
                          className="min-h-[36px] min-w-[36px] p-2 text-[#806A56] hover:text-[#493222] hover:bg-[#F3E9DD] rounded-lg transition-colors flex items-center justify-center cursor-pointer disabled:opacity-40"
                          title="Download Document"
                          aria-label="Download Document"
                        >
                          {isDownloadingThis ? (
                            <Loader2 className="w-4 h-4 animate-spin" />
                          ) : (
                            <Download className="w-4 h-4" />
                          )}
                        </button>
                      )}
                    </div>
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
      )}

      {/* TAB 2: ASSIGNMENTS */}
      {activeTab === 'assignments' && (
        <div className="space-y-3">
          {(onRefreshAssignments || assignmentsLastRefreshedAt || assignmentsSyncStatus !== 'idle' || isOffline) && (
            <StudentManualSyncBar
              compact
              buttonLabel="Refresh Assignments"
              onRefresh={onRefreshAssignments}
              isRefreshing={isRefreshingAssignments}
              isOffline={isOffline}
              syncStatus={assignmentsSyncStatus}
              syncMessage={assignmentsSyncMessage}
              syncError={assignmentsSyncError}
              lastRefreshedAt={assignmentsLastRefreshedAt}
              fallbackLabel="Cached assignments · Tap Refresh Assignments to sync"
            />
          )}

          <div className="space-y-2.5 md:space-y-0 md:grid md:grid-cols-2 md:gap-4">
          {subjectAsgs.length === 0 ? (
            <div className="p-8 text-center student-card bg-white border border-[#E9E2D9] rounded-2xl">
              <CheckSquare className="w-8 h-8 text-[#806A56] mx-auto mb-2 opacity-50" />
              <h4 className="text-xs font-bold text-[#38271C]">No assignments for this subject</h4>
              <p className="text-[11px] text-[#806A56] mt-0.5">
                All upcoming course tasks, voice instructions, and homework will appear here.
              </p>
            </div>
          ) : (
            subjectAsgs.map((asg) => {
              const isPhysical = isPhysicalAssignment(asg);
              const isAutoZero = isPhysical && asg.status === 'graded' && Boolean(asg.autoZeroed) && !asg.submittedPhysically;
              return (
              <div
                key={asg.id}
                onClick={() => onOpenAssignment(asg)}
                className="p-4 student-card bg-white border border-[#E9E2D9] rounded-2xl hover:border-[#493222] transition-colors cursor-pointer group shadow-2xs space-y-2.5"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 mb-1 flex-wrap">
                      <span className="text-[10px] font-extrabold text-[#493222] bg-[#EFE3D3] px-2 py-0.5 rounded-md font-mono tabular-nums">
                        {asg.totalMarks || 10} Marks
                      </span>
                      {isPhysical && (
                        <span className="text-[10px] font-bold uppercase text-[#FFF9F1] bg-[#493222] px-2 py-0.5 rounded-md">
                          Physical / Hardcopy
                        </span>
                      )}
                      {asg.status === 'todo' && !isPhysical && (
                        <span className="text-[10px] font-bold text-[#C84B31] bg-[#FDE8E4] px-2 py-0.5 rounded-md">
                          To Do
                        </span>
                      )}
                      {asg.status === 'todo' && isPhysical && (
                        <span className="text-[10px] font-bold text-[#493222] bg-[#EFE3D3] px-2 py-0.5 rounded-md">
                          Pending Marks
                        </span>
                      )}
                      {asg.status === 'submitted' && (
                        <span className="text-[10px] font-bold text-[#668064] bg-[#EAF2E9] px-2 py-0.5 rounded-md">
                          Submitted
                        </span>
                      )}
                      {asg.status === 'graded' && (
                        <span
                          className={`text-[10px] font-bold px-2 py-0.5 rounded-md font-mono tabular-nums ${
                            isAutoZero
                              ? 'text-[#C84B31] bg-[#FDE8E4]'
                              : 'text-[#446342] bg-[#EAF2E9]'
                          }`}
                        >
                          {isAutoZero
                            ? `0 / ${asg.totalMarks} · Not Submitted`
                            : `Marks: ${asg.grade} / ${asg.totalMarks}`}
                        </span>
                      )}
                      {asg.status === 'closed' && (
                        <span className="text-[10px] font-bold text-[#C84B31] bg-[#FDE8E4] px-2 py-0.5 rounded-md">
                          Closed
                        </span>
                      )}
                    </div>
                    <h4 className="text-xs sm:text-sm font-extrabold text-[#38271C] group-hover:text-[#493222]">
                      {asg.title}
                    </h4>
                    {(asg.description || asg.questionPreview) && (
                      <p className="text-[11px] text-[#806A56] line-clamp-2 mt-1 leading-relaxed">
                        {asg.description || asg.questionPreview}
                      </p>
                    )}
                  </div>
                  <ChevronRight className="w-4 h-4 text-[#806A56] shrink-0 mt-1 group-hover:translate-x-0.5 transition-transform" />
                </div>

                {asg.voiceInstructionUrl && (
                  <div className="pt-0.5">
                    <VoiceInstructionPlayer
                      audioUrl={asg.voiceInstructionUrl}
                      durationFormatted={asg.voiceInstructionDurationFormatted}
                      title="Instructor Voice Note"
                      compact={true}
                    />
                  </div>
                )}

                {asg.attachedFileName && (
                  <div className="p-2 bg-white border border-[#E6D8C7] rounded-xl flex items-center justify-between text-xs text-[#493222]">
                    <div className="flex items-center gap-1.5 truncate text-[11px] font-semibold">
                      <Paperclip className="w-3.5 h-3.5 text-[#806A56] shrink-0" />
                      <span className="truncate">{asg.attachedFileName}</span>
                    </div>
                    {asg.attachedFileUrl && (
                      <span className="text-[10px] font-bold text-[#493222] underline shrink-0 ml-2">
                        View File
                      </span>
                    )}
                  </div>
                )}

                <div className="flex items-center justify-between text-[10px] text-[#806A56] pt-2 border-t border-[#E6D8C7]">
                  <span>Due: {asg.dueDate} {asg.dueTime ? `(${asg.dueTime})` : ''}</span>
                  <span className="text-[#493222] font-bold">
                    {asg.status === 'graded'
                      ? 'View Marks →'
                      : isPhysical
                      ? 'Hardcopy Details →'
                      : 'View & Submit →'}
                  </span>
                </div>
              </div>
              );
            })
          )}
          </div>
        </div>
      )}
    </div>
  );
};
