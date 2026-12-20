import React, { useState, useEffect } from 'react';
import {
  FileText,
  Plus,
  Search,
  Calendar,
  Clock,
  Paperclip,
  X,
  AlertCircle,
  CheckCircle2,
  Users,
  Eye,
  Trash2,
  Power,
  RotateCcw,
  Check,
  UploadCloud,
  FileCheck2,
  HelpCircle,
  Lock,
  Download,
  RefreshCw,
} from 'lucide-react';
import { SubjectConfig, AdminUser } from '../../data/adminData';
import { AssignmentItem, DocumentItem } from '../../data/portalData';
import {
  createTeacherAssignment,
  toggleTeacherAssignmentStatus,
  deleteTeacherAssignment,
} from '../../lib/teacherService';
import { VoiceRecorder } from './VoiceRecorder';
import { VoiceInstructionPlayer } from '../common/VoiceInstructionPlayer';
import { uploadToCloudinary } from '../../lib/cloudinary';
import { formatTeacherClassSectionBadge } from '../../lib/multiSubjectTeachingPolicy';
import {
  buildKarachiDeadlineIso,
  isPhysicalAssignment,
} from '../../lib/assignmentSubmissionPolicy';
import {
  MAX_DOCUMENT_UPLOAD_BYTES,
  extractFileExtension,
  inferMimeTypeFromFileName,
  isBlockedExecutableFile,
} from '../../lib/documentFiles';
import { downloadDocumentFile } from '../../lib/documentParsers';
import { DocumentPreviewModal } from '../common/DocumentPreviewModal';

interface TeacherAssignmentsViewProps {
  selectedSubject: SubjectConfig;
  teacher: AdminUser;
  assignments: AssignmentItem[];
  isOpenCreateModal: boolean;
  onCloseCreateModal: () => void;
  onOpenCreateModal: () => void;
  onSelectAssignmentForSubmissions: (asg: AssignmentItem) => void;
  onRefreshAssignments?: () => void;
}

export const TeacherAssignmentsView: React.FC<TeacherAssignmentsViewProps> = ({
  selectedSubject,
  teacher,
  assignments,
  isOpenCreateModal,
  onCloseCreateModal,
  onOpenCreateModal,
  onSelectAssignmentForSubmissions,
  onRefreshAssignments,
}) => {
  const [activeTab, setActiveTab] = useState<'All' | 'Active' | 'Closed'>('All');
  const [searchQuery, setSearchQuery] = useState('');
  const [isRefreshing, setIsRefreshing] = useState(false);

  // Form State for Modern Title-First Assignment Creator
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [dueDate, setDueDate] = useState('');
  const [dueTime, setDueTime] = useState('23:59');
  const [totalMarks, setTotalMarks] = useState<number>(10);
  const [allowLate, setAllowLate] = useState(false);
  const [allowOnlineSubmission, setAllowOnlineSubmission] = useState(true);
  const [physicalInstructions, setPhysicalInstructions] = useState('');

  // Attachment state
  const [attachedFile, setAttachedFile] = useState<File | null>(null);

  // Audio Voice Instruction state
  const [voiceBlob, setVoiceBlob] = useState<Blob | null>(null);
  const [voiceDuration, setVoiceDuration] = useState<number>(0);
  const [voiceDurationFormatted, setVoiceDurationFormatted] = useState<string>('0:00');

  // Preview Mode inside creation modal
  const [showStudentPreview, setShowStudentPreview] = useState(false);

  // Publishing & status feedback
  const [isPublishing, setIsPublishing] = useState(false);
  const [publishingStep, setPublishingStep] = useState<string>('');
  const [modalError, setModalError] = useState('');
  const [modalSuccess, setModalSuccess] = useState('');

  // Action status on existing assignments
  const [actionLoadingId, setActionLoadingId] = useState<string | null>(null);
  const [actionError, setActionError] = useState('');
  const [assignmentToDelete, setAssignmentToDelete] = useState<AssignmentItem | null>(null);
  const [previewDoc, setPreviewDoc] = useState<DocumentItem | null>(null);

  // Clear stale feedback on open and dismiss cleanly on Escape when not actively publishing
  useEffect(() => {
    if (!isOpenCreateModal) return;
    setModalError('');
    setModalSuccess('');
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isPublishing) {
        onCloseCreateModal();
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [isOpenCreateModal, isPublishing, onCloseCreateModal]);

  const filteredAssignments = assignments.filter((asg) => {
    if (activeTab === 'Active' && asg.status === 'closed') return false;
    if (activeTab === 'Closed' && asg.status !== 'closed') return false;
    if (searchQuery.trim()) {
      const q = searchQuery.toLowerCase().trim();
      return (
        asg.title.toLowerCase().includes(q) ||
        (asg.description && asg.description.toLowerCase().includes(q))
      );
    }
    return true;
  });

  const applyAttachedFile = (file: File | null | undefined) => {
    setModalError('');
    if (!file) return;
    if (file.size === 0) {
      setModalError('The selected attachment file appears to be empty.');
      return;
    }
    if (isBlockedExecutableFile(file.name)) {
      setModalError('Executable or installer files are blocked for security. Please choose a document, slides, sheet, code, media, or archive file.');
      return;
    }
    if (file.size > MAX_DOCUMENT_UPLOAD_BYTES) {
      setModalError('Reference attachment exceeds the 15 MB limit. Please select a smaller file.');
      return;
    }
    setAttachedFile(file);
  };

  const handleFileDrop = (e: React.DragEvent<HTMLLabelElement>) => {
    e.preventDefault();
    if (e.dataTransfer.files && e.dataTransfer.files[0]) {
      applyAttachedFile(e.dataTransfer.files[0]);
    }
  };

  const handleVoiceReady = (blob: Blob | null, durationSec: number, formatted: string) => {
    setVoiceBlob(blob);
    setVoiceDuration(durationSec);
    setVoiceDurationFormatted(formatted);
  };

  const handleCreateSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setModalError('');
    setModalSuccess('');

    if (!title.trim()) {
      setModalError('Please enter a clear assignment title.');
      return;
    }

    if (!dueDate) {
      setModalError('Please select a submission deadline date.');
      return;
    }

    setIsPublishing(true);

    try {
      let uploadedVoiceUrl = '';

      // Upload voice instructions if recorded
      if (voiceBlob) {
        setPublishingStep('Uploading spoken voice instructions...');
        try {
          const voiceFile =
            voiceBlob instanceof File
              ? voiceBlob
              : new File([voiceBlob], `voice_instructions_${Date.now()}.webm`, {
                  type: voiceBlob.type || 'audio/webm',
                });
          const uploadRes = await uploadToCloudinary(voiceFile, 'awkum_classhub/voice_instructions');
          uploadedVoiceUrl = uploadRes.secureUrl || uploadRes.url;
          if (!uploadedVoiceUrl) {
            throw new Error('Voice instruction storage did not return a URL.');
          }
        } catch (voiceErr: any) {
          setIsPublishing(false);
          setPublishingStep('');
          setModalError(
            voiceErr?.message ||
              'Failed to upload voice instructions to storage. Please check your connection and try again.'
          );
          return;
        }
      }

      setPublishingStep('Publishing assignment to class stream...');

      // Format canonical Asia/Karachi ISO deadline
      const computedDeadlineAt = buildKarachiDeadlineIso(
        dueDate,
        dueTime.includes(':') ? dueTime : '23:59:00'
      );

      // Format display time
      const [h, m] = dueTime.split(':');
      const hourNum = parseInt(h || '23', 10);
      const isPm = hourNum >= 12;
      const displayHours = hourNum % 12 || 12;
      const formattedDueTime = `${displayHours}:${m || '00'} ${isPm ? 'PM' : 'AM'}`;

      const res = await createTeacherAssignment({
        subjectId: selectedSubject.id,
        subjectName: selectedSubject.name,
        subjectCode: selectedSubject.code || undefined,
        assignmentId: selectedSubject.assignmentId || undefined,
        classId: selectedSubject.classId || undefined,
        className: selectedSubject.className || undefined,
        sectionId: selectedSubject.sectionId || undefined,
        sectionName: selectedSubject.sectionName || undefined,
        title: title.trim(),
        description: description.trim(),
        dueDate,
        dueTime: formattedDueTime,
        deadlineAt: computedDeadlineAt,
        totalMarks: Number(totalMarks) || 10,
        allowLate: allowOnlineSubmission ? allowLate : false,
        submissionMode: allowOnlineSubmission ? 'online' : 'physical',
        allowOnlineSubmission,
        physicalInstructions: !allowOnlineSubmission ? physicalInstructions.trim() || undefined : undefined,
        attachedFile,
        voiceInstructionUrl: uploadedVoiceUrl || undefined,
        voiceInstructionDuration: voiceDuration > 0 ? voiceDuration : undefined,
        voiceInstructionDurationFormatted: voiceDuration > 0 ? voiceDurationFormatted : undefined,
        teacherEmail: teacher.email,
        teacherName: teacher.name,
        teacherUid: teacher.uid,
        targetClass: selectedSubject.assignedClass || formatTeacherClassSectionBadge(selectedSubject),
      });

      setIsPublishing(false);

      if (!res.success) {
        setModalError(res.error || 'Failed to publish assignment.');
        return;
      }

      setModalSuccess(`"${title}" published successfully to enrolled students!`);
      setTimeout(() => {
        setTitle('');
        setDescription('');
        setDueDate('');
        setDueTime('23:59');
        setAllowOnlineSubmission(true);
        setPhysicalInstructions('');
        setAllowLate(false);
        setAttachedFile(null);
        setVoiceBlob(null);
        setVoiceDuration(0);
        setVoiceDurationFormatted('0:00');
        setShowStudentPreview(false);
        setModalSuccess('');
        onCloseCreateModal();
      }, 700);
    } catch (err: any) {
      setIsPublishing(false);
      setModalError(err?.message || 'Error occurred while publishing assignment.');
    }
  };

  const handleToggleStatus = async (asg: AssignmentItem) => {
    setActionError('');
    setActionLoadingId(asg.id);
    const newStatus = asg.status === 'closed' ? 'active' : 'closed';
    try {
      const res = await toggleTeacherAssignmentStatus(asg.id, newStatus, {
        sectionId: (asg as any).sectionId || selectedSubject.sectionId || null,
        classId: (asg as any).classId || selectedSubject.classId || null,
        targetClass: asg.targetClass || selectedSubject.assignedClass || null,
      });
      if (!res.success) {
        setActionError(res.error || 'Could not update assignment status. Please try again.');
      }
    } catch (err: any) {
      setActionError(err?.message || 'Could not update assignment status. Please try again.');
    } finally {
      setActionLoadingId(null);
    }
  };

  const handleConfirmDelete = async () => {
    if (!assignmentToDelete) return;
    setActionError('');
    setActionLoadingId(assignmentToDelete.id);
    try {
      const res = await deleteTeacherAssignment(assignmentToDelete.id, {
        sectionId: (assignmentToDelete as any).sectionId || selectedSubject.sectionId || null,
        classId: (assignmentToDelete as any).classId || selectedSubject.classId || null,
        targetClass: assignmentToDelete.targetClass || selectedSubject.assignedClass || null,
      });
      if (!res.success) {
        setActionError(res.error || 'Could not delete assignment. Please try again.');
        return;
      }
      setAssignmentToDelete(null);
    } catch (err: any) {
      setActionError(err?.message || 'Could not delete assignment. Please try again.');
    } finally {
      setActionLoadingId(null);
    }
  };

  return (
    <div className="space-y-4">
      {/* 1. Header & Actions */}
      <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl p-5 shadow-2xs space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-2 mb-1 flex-wrap">
              <span className="px-2.5 py-0.5 bg-[#493222] text-[#FFF9F1] font-mono text-[11px] font-bold rounded-lg">
                {selectedSubject.code || 'COURSE'}
              </span>
              <span className="px-2.5 py-0.5 bg-[#EFE3D3] text-[#493222] text-[11px] font-extrabold rounded-lg border border-[#D8C7B4]">
                {formatTeacherClassSectionBadge(selectedSubject)}
              </span>
            </div>
            <h1 className="text-xl font-extrabold text-[#38271C]">
              Course Assignments — {selectedSubject.name}
            </h1>
            <p className="text-xs text-[#806A56] mt-0.5">
              Publish course tasks, attach reference files, record voice instructions, and grade student submissions
            </p>
          </div>

          <div className="flex items-center gap-2 shrink-0 self-start sm:self-auto">
            {onRefreshAssignments && (
              <button
                type="button"
                onClick={() => {
                  setIsRefreshing(true);
                  onRefreshAssignments();
                  setTimeout(() => setIsRefreshing(false), 600);
                }}
                aria-label="Refresh assignments"
                title="Refresh assignments"
                className="px-3 py-2.5 bg-white hover:bg-[#EFE3D3] text-[#493222] text-xs font-bold rounded-xl border border-[#D8C7B4] transition-colors flex items-center gap-1.5 cursor-pointer"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${isRefreshing ? 'animate-spin' : ''}`} />
                <span>Refresh</span>
              </button>
            )}
            <button
              type="button"
              onClick={onOpenCreateModal}
              className="px-4 py-2.5 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] text-xs font-bold rounded-xl shadow-xs transition-colors flex items-center gap-2 cursor-pointer active:scale-95"
            >
              <Plus className="w-4 h-4 text-amber-300" />
              <span>+ Create Assignment</span>
            </button>
          </div>
        </div>

        {/* Filter Pills & Search */}
        <div className="space-y-3 pt-1 border-t border-[#E6D8C7]/60">
          <div className="flex items-center justify-between gap-3 flex-wrap">
            <div className="flex items-center gap-2 overflow-x-auto pb-1 scrollbar-none">
              {(['All', 'Active', 'Closed'] as const).map((tab) => {
                const isSelected = activeTab === tab;
                const count =
                  tab === 'All'
                    ? assignments.length
                    : tab === 'Active'
                    ? assignments.filter((a) => a.status !== 'closed').length
                    : assignments.filter((a) => a.status === 'closed').length;

                return (
                  <button
                    key={tab}
                    type="button"
                    onClick={() => setActiveTab(tab)}
                    className={`px-3.5 py-1.5 rounded-xl text-xs font-bold transition-all cursor-pointer shrink-0 flex items-center gap-1.5 ${
                      isSelected
                        ? 'bg-[#493222] text-[#FFF9F1] shadow-xs'
                        : 'bg-white text-[#806A56] border border-[#E6D8C7] hover:text-[#38271C]'
                    }`}
                  >
                    <span>{tab}</span>
                    <span
                      className={`text-[10px] px-1.5 py-0.2 rounded-full ${
                        isSelected ? 'bg-amber-400 text-[#38271C]' : 'bg-[#EFE3D3] text-[#493222]'
                      }`}
                    >
                      {count}
                    </span>
                  </button>
                );
              })}
            </div>

            <span className="text-xs text-[#806A56] font-semibold">
              Total Published: <strong>{assignments.length}</strong>
            </span>
          </div>

          <div className="relative">
            <Search className="w-4 h-4 text-[#806A56] absolute left-3.5 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search assignments by title or instructions..."
              className="w-full pl-10 pr-16 py-2 bg-white border border-[#D8C7B4] rounded-xl text-xs text-[#38271C] placeholder-[#806A56]/60 focus:outline-none focus:ring-2 focus:ring-[#493222]"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                className="absolute right-3 top-1/2 -translate-y-1/2 text-xs font-bold text-[#806A56] hover:text-[#38271C] cursor-pointer"
              >
                Clear
              </button>
            )}
          </div>
        </div>
      </div>

      {actionError && (
        <div className="p-3 bg-[#FDE8E4] border border-[#F5C2B8] text-[#C84B31] text-xs rounded-2xl flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <AlertCircle className="w-4 h-4 shrink-0" />
            <span>{actionError}</span>
          </div>
          <button
            type="button"
            onClick={() => setActionError('')}
            className="text-xs font-bold underline cursor-pointer shrink-0"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* 2. Assignments Cards List */}
      {filteredAssignments.length === 0 ? (
        <div className="p-10 bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl text-center space-y-3">
          <div className="w-12 h-12 rounded-2xl bg-[#EFE3D3] text-[#493222] flex items-center justify-center mx-auto shadow-2xs">
            <FileText className="w-6 h-6" />
          </div>
          <div>
            <h3 className="text-sm font-bold text-[#38271C]">
              {assignments.length === 0
                ? 'No Assignments Published Yet'
                : searchQuery.trim()
                ? 'No Matching Assignments Found'
                : `No ${activeTab} Assignments Found`}
            </h3>
            <p className="text-xs text-[#806A56] max-w-sm mx-auto mt-1">
              {assignments.length === 0
                ? `No course assignments published yet for ${selectedSubject.name}. Tap below to create your first assignment.`
                : searchQuery.trim()
                ? `No assignment matching "${searchQuery.trim()}" was found.`
                : `No assignments currently match the "${activeTab}" filter.`}
            </p>
          </div>
          {assignments.length === 0 ? (
            <button
              type="button"
              onClick={onOpenCreateModal}
              className="mt-2 px-4 py-2.5 bg-[#493222] text-[#FFF9F1] text-xs font-bold rounded-xl inline-flex items-center gap-1.5 cursor-pointer shadow-xs"
            >
              <Plus className="w-3.5 h-3.5 text-amber-300" />
              <span>Create First Assignment</span>
            </button>
          ) : (
            <button
              type="button"
              onClick={() => {
                setSearchQuery('');
                setActiveTab('All');
              }}
              className="mt-2 px-4 py-2 bg-white hover:bg-[#EFE3D3] border border-[#D8C7B4] text-[#493222] text-xs font-bold rounded-xl inline-flex items-center gap-1.5 cursor-pointer"
            >
              <span>Reset Search &amp; Filter</span>
            </button>
          )}
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 items-start">
          {filteredAssignments.map((asg) => {
            const isClosed = asg.status === 'closed';
            const isPhysical = isPhysicalAssignment(asg);

            return (
              <div
                key={asg.id}
                className="p-5 bg-[#FFF9F1] border border-[#E6D8C7] hover:border-[#D8C7B4] rounded-3xl shadow-2xs space-y-3 transition-colors"
              >
                {/* Meta row */}
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span
                      className={`px-2.5 py-0.5 text-[10px] font-bold uppercase rounded-md ${
                        isClosed
                          ? 'bg-[#FDE8E4] text-[#C84B31] border border-[#F5C2B8]'
                          : 'bg-[#EAF2E9] text-[#668064] border border-[#C5DCC3]'
                      }`}
                    >
                      {isClosed ? 'Closed' : 'Active'}
                    </span>
                    <span
                      className={`px-2.5 py-0.5 text-[10px] font-bold uppercase rounded-md border ${
                        isPhysical
                          ? 'bg-[#493222] text-[#FFF9F1] border-[#493222]'
                          : 'bg-white text-[#493222] border-[#D8C7B4]'
                      }`}
                    >
                      {isPhysical ? 'Physical / Hardcopy Only' : 'Online Submissions Allowed'}
                    </span>
                    {isPhysical && asg.resultsFinalized && (
                      <span className="px-2.5 py-0.5 text-[10px] font-bold uppercase rounded-md bg-[#EAF2E9] text-[#446342] border border-[#C5DCC3]">
                        Results Published
                      </span>
                    )}
                    <span className="text-xs font-semibold text-[#806A56] flex items-center gap-1">
                      <Calendar className="w-3.5 h-3.5 text-[#493222]" />
                      Due: {asg.dueDate} {asg.dueTime ? `(${asg.dueTime})` : ''}
                    </span>
                    {!isPhysical && asg.allowLate && (
                      <span className="text-[10px] font-bold text-amber-700 bg-amber-100 px-2 py-0.5 rounded-md">
                        Late Accepted
                      </span>
                    )}
                  </div>

                  <span className="text-xs font-bold text-[#493222] bg-[#EFE3D3] px-2.5 py-1 rounded-xl self-start sm:self-auto font-mono tabular-nums">
                    {asg.totalMarks || 10} Total Marks
                  </span>
                </div>

                {/* Assignment Title & Written Instructions */}
                <div>
                  <h3 className="font-bold text-base text-[#38271C]">
                    {asg.title}
                  </h3>
                  {asg.description && (
                    <p className="text-xs text-[#806A56] mt-1 leading-relaxed whitespace-pre-line">
                      {asg.description}
                    </p>
                  )}
                </div>

                {/* Voice Instructions Player (if present) */}
                {asg.voiceInstructionUrl && (
                  <div className="pt-1">
                    <VoiceInstructionPlayer
                      audioUrl={asg.voiceInstructionUrl}
                      durationFormatted={asg.voiceInstructionDurationFormatted}
                      title="Instructor Spoken Instructions"
                      compact={true}
                    />
                  </div>
                )}

                {/* Attached Teacher File (if present) */}
                {asg.attachedFileName && (
                  <div className="p-2.5 bg-white border border-[#E6D8C7] rounded-xl flex items-center justify-between gap-2 text-xs text-[#493222]">
                    <div className="flex items-center gap-2 font-semibold truncate">
                      <Paperclip className="w-3.5 h-3.5 text-[#806A56] shrink-0" />
                      <span className="truncate">{asg.attachedFileName}</span>
                      {asg.attachedFileSize && (
                        <span className="text-[10px] text-[#806A56]">({asg.attachedFileSize})</span>
                      )}
                    </div>
                    {asg.attachedFileUrl && (
                      <div className="flex items-center gap-2 shrink-0 ml-2">
                        <button
                          type="button"
                          onClick={() => {
                            const ext = extractFileExtension({
                              fileName: asg.attachedFileName,
                              fileUrl: asg.attachedFileUrl,
                            });
                            setPreviewDoc({
                              id: `asg_att_${asg.id}`,
                              title: asg.attachedFileName || `${asg.title} Reference`,
                              subjectId: asg.subjectId,
                              subjectName: asg.subjectName,
                              category: 'Others',
                              fileType: ext || 'file',
                              fileExtension: ext || undefined,
                              mimeType: inferMimeTypeFromFileName(asg.attachedFileName, ext),
                              fileName: asg.attachedFileName,
                              fileSize: asg.attachedFileSize || '',
                              fileUrl: asg.attachedFileUrl,
                              uploadDate: asg.dueDate || 'Reference',
                              uploader: teacher.name,
                              description: '',
                              previewSnippet: [],
                            });
                          }}
                          className="text-[11px] font-bold text-[#493222] underline hover:opacity-80 cursor-pointer flex items-center gap-1"
                        >
                          <Eye className="w-3 h-3" />
                          <span>Preview</span>
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            void downloadDocumentFile({
                              fileUrl: asg.attachedFileUrl,
                              fileName: asg.attachedFileName,
                              title: asg.attachedFileName || asg.title,
                            })
                          }
                          className="text-[11px] font-bold text-[#493222] hover:opacity-80 cursor-pointer flex items-center gap-1"
                          title="Download Attachment"
                        >
                          <Download className="w-3 h-3" />
                          <span>Save</span>
                        </button>
                      </div>
                    )}
                  </div>
                )}

                {/* Action Bar */}
                <div className="flex items-center justify-between pt-2.5 border-t border-[#E6D8C7] flex-wrap gap-2">
                  <div className="flex items-center gap-2 text-xs text-[#806A56]">
                    <Users className="w-4 h-4 text-[#493222]" />
                    <span>
                      {isPhysical
                        ? asg.resultsFinalized
                          ? 'Physical Marks Finalized — Edit or Export PDF / PNG'
                          : 'Teacher-Controlled Physical Marks Sheet'
                        : 'Review Submissions Queue'}
                    </span>
                  </div>

                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => handleToggleStatus(asg)}
                      disabled={actionLoadingId === asg.id}
                      className={`px-3 py-1.5 text-xs font-bold rounded-xl transition-all border flex items-center gap-1.5 cursor-pointer disabled:opacity-50 ${
                        isClosed
                          ? 'bg-emerald-50 text-emerald-700 border-emerald-200 hover:bg-emerald-100'
                          : 'bg-white text-[#806A56] border-[#D8C7B4] hover:bg-[#F8F0E5]'
                      }`}
                      title={isClosed ? 'Reopen assignment for submissions' : 'Close assignment to stop submissions'}
                    >
                      <Power className="w-3 h-3" />
                      <span>{isClosed ? 'Reopen' : 'Close'}</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => setAssignmentToDelete(asg)}
                      className="p-1.5 text-[#806A56] hover:text-[#C84B31] hover:bg-[#FDE8E4] rounded-xl transition-colors cursor-pointer"
                      title="Delete assignment"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>

                    <button
                      type="button"
                      onClick={() => onSelectAssignmentForSubmissions(asg)}
                      className="px-4 py-2 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] text-xs font-bold rounded-xl transition-all shadow-2xs flex items-center gap-1.5 cursor-pointer active:scale-95"
                    >
                      <span>{isPhysical ? 'Manage Marks & Export' : 'Review Submissions'}</span>
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* 3. Modern Title-First Creation Modal */}
      {isOpenCreateModal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-5 bg-black/60 backdrop-blur-xs"
          role="dialog"
          aria-modal="true"
          aria-label="Create New Assignment"
          onClick={(e) => {
            if (e.target === e.currentTarget && !isPublishing) onCloseCreateModal();
          }}
        >
          <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl p-5 sm:p-6 max-w-xl w-full shadow-2xl space-y-4 max-h-[92vh] overflow-y-auto">
            {/* Modal Header */}
            <div className="flex items-center justify-between border-b border-[#E6D8C7] pb-3">
              <div>
                <span className="text-[10px] font-bold text-[#806A56] uppercase tracking-wider block">
                  Course Task Publisher
                </span>
                <h3 className="font-extrabold text-base text-[#38271C]">
                  Create New Assignment
                </h3>
              </div>
              <button
                type="button"
                onClick={onCloseCreateModal}
                disabled={isPublishing}
                aria-label="Close create assignment modal"
                className="p-1.5 text-[#806A56] hover:text-[#38271C] hover:bg-[#EFE3D3] rounded-xl transition-colors cursor-pointer disabled:opacity-50"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Error & Success Feedback */}
            {modalError && (
              <div className="p-3 bg-[#FDE8E4] border border-[#F5C2B8] text-[#C84B31] text-xs rounded-xl flex items-center gap-2">
                <AlertCircle className="w-4 h-4 shrink-0" />
                <span>{modalError}</span>
              </div>
            )}

            {modalSuccess && (
              <div className="p-3 bg-[#EAF2E9] border border-[#C5DEC3] text-[#668064] text-xs font-bold rounded-xl flex items-center gap-2">
                <CheckCircle2 className="w-4 h-4 shrink-0" />
                <span>{modalSuccess}</span>
              </div>
            )}

            {/* LIVE PREVIEW TOGGLE BANNER */}
            <div className="flex items-center justify-between p-2.5 bg-[#EFE3D3]/60 border border-[#E6D8C7] rounded-2xl">
              <span className="text-xs font-semibold text-[#493222] flex items-center gap-1.5">
                <Eye className="w-3.5 h-3.5" />
                <span>Preview Student Card</span>
              </span>
              <button
                type="button"
                onClick={() => setShowStudentPreview(!showStudentPreview)}
                className="px-3 py-1 bg-white hover:bg-[#F8F0E5] text-[#493222] border border-[#D8C7B4] rounded-lg text-xs font-bold transition-colors cursor-pointer"
              >
                {showStudentPreview ? 'Edit Form' : 'Show Live Preview'}
              </button>
            </div>

            {showStudentPreview ? (
              /* Live Preview Card */
              <div className="p-4 bg-white border-2 border-dashed border-[#493222] rounded-2xl space-y-3">
                <div className="flex items-center justify-between text-xs pb-1 border-b border-gray-100">
                  <span className="text-[10px] font-bold text-emerald-700 bg-emerald-50 px-2 py-0.5 rounded-full">
                    Live Student View Mockup
                  </span>
                  <span className="text-[11px] text-[#806A56] font-mono">
                    {totalMarks || 10} Marks · Due {dueDate || 'Upcoming'}
                  </span>
                </div>

                <div className="space-y-1">
                  <span className="text-[10px] font-bold text-[#806A56] uppercase tracking-wide">
                    {selectedSubject.name} · {formatTeacherClassSectionBadge(selectedSubject)} · {teacher.name}
                  </span>
                  <h4 className="text-base font-extrabold text-[#38271C]">
                    {title || 'Untitled Assignment'}
                  </h4>
                </div>

                {description && (
                  <p className="text-xs text-[#806A56] leading-relaxed whitespace-pre-line bg-[#FFF9F1] p-3 rounded-xl border border-[#E6D8C7]">
                    {description}
                  </p>
                )}

                {voiceBlob && (
                  <div className="pt-1">
                    <VoiceInstructionPlayer
                      audioUrl={URL.createObjectURL(voiceBlob)}
                      durationFormatted={voiceDurationFormatted}
                      title="Instructor Spoken Instructions"
                      compact={true}
                    />
                  </div>
                )}

                {attachedFile && (
                  <div className="p-2.5 bg-[#F8F0E5] rounded-xl flex items-center gap-2 text-xs font-semibold text-[#493222]">
                    <Paperclip className="w-3.5 h-3.5 shrink-0" />
                    <span className="truncate">{attachedFile.name}</span>
                  </div>
                )}

                {!allowOnlineSubmission ? (
                  <div className="p-3 bg-[#F8F0E5] border border-[#D8C7B4] rounded-xl space-y-1">
                    <span className="text-[10px] font-extrabold uppercase tracking-wider text-[#C84B31] block">
                      Physical / Hardcopy Submission Only — Online Upload Disabled
                    </span>
                    <p className="text-xs text-[#493222]">
                      {physicalInstructions.trim() ||
                        'Submit your hardcopy assignment physically to your instructor in class. Your marks will appear here once finalized.'}
                    </p>
                  </div>
                ) : (
                  <div className="p-2.5 bg-[#EAF2E9] border border-[#C5DCC3] rounded-xl text-[11px] font-semibold text-[#446342]">
                    Online Submission Enabled — Students can upload solution files or written responses in the portal.
                  </div>
                )}
              </div>
            ) : (
              /* Title-First Creation Form */
              <form onSubmit={handleCreateSubmit} className="space-y-4">
                {/* 1. Active Class & Section Publishing Target Confirmation Badge */}
                <div className="p-3 bg-[#EAF2E9] border border-[#C5DEC3] rounded-2xl flex items-start justify-between gap-2.5 text-xs">
                  <div className="flex items-start gap-2 min-w-0">
                    <Lock className="w-3.5 h-3.5 text-[#2F4F2E] shrink-0 mt-0.5" />
                    <div className="min-w-0">
                      <span className="text-[10px] uppercase tracking-wider font-bold text-[#2F4F2E] block">
                        Publishing Exclusively To
                      </span>
                      <span className="font-extrabold text-[#38271C] block truncate">
                        {selectedSubject.name} ({selectedSubject.code})
                      </span>
                      <span className="text-[10px] text-[#4A5B49] block mt-0.5">
                        This assignment &amp; its attachments will only appear for this class &amp; section.
                      </span>
                    </div>
                  </div>
                  <span className="px-2.5 py-1 bg-white border border-[#C5DEC3] rounded-lg font-extrabold text-[#2F4F2E] text-[11px] whitespace-nowrap shrink-0">
                    {formatTeacherClassSectionBadge(selectedSubject)}
                  </span>
                </div>

                {/* 2. Assignment Title (Mandatory, Bold Title-First) */}
                <div>
                  <label className="block text-xs font-bold text-[#38271C] mb-1">
                    Assignment Title *
                  </label>
                  <input
                    type="text"
                    required
                    value={title}
                    onChange={(e) => setTitle(e.target.value)}
                    placeholder="e.g. Assignment 02 — Binary Search Trees & Recursion"
                    className="w-full px-4 py-2.5 bg-white border border-[#D8C7B4] rounded-xl text-sm font-bold text-[#38271C] placeholder-[#806A56]/60 focus:outline-none focus:ring-2 focus:ring-[#493222]"
                  />
                </div>

                {/* 3. Reference File Attachment (Optional) */}
                <div>
                  <label className="block text-xs font-bold text-[#38271C] mb-1">
                    Attach Reference File / Problem Sheet (Optional)
                  </label>

                  {attachedFile ? (
                    <div className="p-3 bg-white border border-[#668064]/50 rounded-2xl flex items-center justify-between text-xs">
                      <div className="flex items-center gap-2.5 truncate font-semibold text-[#493222]">
                        <FileCheck2 className="w-4 h-4 text-[#668064] shrink-0" />
                        <span className="truncate">{attachedFile.name}</span>
                        <span className="text-[10px] text-[#806A56]">
                          ({(attachedFile.size / 1024).toFixed(0)} KB)
                        </span>
                      </div>
                      <button
                        type="button"
                        onClick={() => setAttachedFile(null)}
                        className="p-1 text-[#C84B31] hover:bg-[#FDE8E4] rounded-lg transition-colors cursor-pointer"
                        title="Remove file"
                      >
                        <X className="w-4 h-4" />
                      </button>
                    </div>
                  ) : (
                    <label
                      onDragOver={(e) => e.preventDefault()}
                      onDrop={handleFileDrop}
                      className="border-2 border-dashed border-[#D8C7B4] hover:border-[#493222] rounded-2xl p-3.5 text-center bg-white cursor-pointer transition-colors block"
                    >
                      <input
                        type="file"
                        onChange={(e) => applyAttachedFile(e.target.files?.[0] || null)}
                        className="hidden"
                      />
                      <UploadCloud className="w-5 h-5 text-[#806A56] mx-auto mb-1" />
                      <span className="text-xs font-semibold text-[#493222] block">
                        Tap to attach PDF, slides, Word, sheet, code, or any study file
                      </span>
                      <span className="text-[10px] text-[#806A56] block mt-0.5">
                        Any safe document, image, media, or archive up to 15 MB
                      </span>
                    </label>
                  )}
                </div>

                {/* 4. Written Instructions (Optional) */}
                <div>
                  <div className="flex items-center justify-between mb-1">
                    <label className="text-xs font-bold text-[#38271C]">
                      Written Instructions & Question Text (Optional)
                    </label>
                    <span className="text-[10px] text-[#806A56]">Plain text / Markdown</span>
                  </div>
                  <textarea
                    rows={3}
                    value={description}
                    onChange={(e) => setDescription(e.target.value)}
                    placeholder="Provide written instructions, problem statements, submission requirements, or coding guidelines..."
                    className="w-full px-3.5 py-2.5 bg-white border border-[#D8C7B4] rounded-xl text-xs text-[#38271C] placeholder-[#806A56]/60 focus:outline-none focus:ring-2 focus:ring-[#493222] leading-relaxed"
                  />
                </div>

                {/* 5. Voice Instructions (Optional in-browser recording) */}
                <div>
                  <label className="block text-xs font-bold text-[#38271C] mb-1">
                    Spoken Voice Instructions (Optional)
                  </label>
                  <VoiceRecorder
                    onAudioReady={handleVoiceReady}
                    disabled={isPublishing}
                  />
                </div>

                {/* 6. Total Marks & Submission Deadline */}
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div>
                    <label className="block text-xs font-bold text-[#38271C] mb-1">
                      Total Marks *
                    </label>
                    <input
                      type="number"
                      min="1"
                      max="100"
                      required
                      value={totalMarks}
                      onChange={(e) => setTotalMarks(Number(e.target.value))}
                      className="w-full px-3 py-2 bg-white border border-[#D8C7B4] rounded-xl text-xs text-[#38271C] focus:outline-none focus:ring-2 focus:ring-[#493222] font-bold"
                    />
                  </div>

                  <div>
                    <label className="block text-xs font-bold text-[#38271C] mb-1">
                      Due Date *
                    </label>
                    <input
                      type="date"
                      required
                      value={dueDate}
                      onChange={(e) => setDueDate(e.target.value)}
                      className="w-full px-3 py-2 bg-white border border-[#D8C7B4] rounded-xl text-xs text-[#38271C] focus:outline-none focus:ring-2 focus:ring-[#493222]"
                    />
                  </div>

                  <div>
                    <label className="block text-xs font-bold text-[#38271C] mb-1">
                      Due Time *
                    </label>
                    <input
                      type="time"
                      required
                      value={dueTime}
                      onChange={(e) => setDueTime(e.target.value)}
                      className="w-full px-3 py-2 bg-white border border-[#D8C7B4] rounded-xl text-xs text-[#38271C] focus:outline-none focus:ring-2 focus:ring-[#493222]"
                    />
                  </div>
                </div>

                {/* 7. Submission Mode Control (Online vs Physical/Hardcopy Only) */}
                <div className="p-3.5 bg-white border border-[#D8C7B4] rounded-2xl space-y-3">
                  <div>
                    <span className="text-xs font-extrabold text-[#38271C] block">
                      Submission Control Mode *
                    </span>
                    <span className="text-[11px] text-[#806A56] block mt-0.5">
                      Choose whether students submit online through ClassHub or submit a physical hardcopy in class under teacher-only control.
                    </span>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                    <button
                      type="button"
                      onClick={() => setAllowOnlineSubmission(true)}
                      className={`p-3 rounded-xl border text-left transition-all cursor-pointer ${
                        allowOnlineSubmission
                          ? 'bg-[#EAF2E9] border-[#668064] ring-1 ring-[#668064]'
                          : 'bg-[#FFFDF9] border-[#E6D8C7] hover:border-[#D8C7B4]'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-extrabold text-[#38271C]">
                          Allow Online Submissions
                        </span>
                        <span
                          className={`w-4 h-4 rounded-full border-2 flex items-center justify-center shrink-0 ${
                            allowOnlineSubmission ? 'border-[#668064] bg-[#668064]' : 'border-[#D8C7B4]'
                          }`}
                        >
                          {allowOnlineSubmission && <Check className="w-2.5 h-2.5 text-white" />}
                        </span>
                      </div>
                      <span className="text-[11px] text-[#806A56] block mt-1 leading-snug">
                        Students upload files or typed answers directly in their Student Portal.
                      </span>
                    </button>

                    <button
                      type="button"
                      onClick={() => setAllowOnlineSubmission(false)}
                      className={`p-3 rounded-xl border text-left transition-all cursor-pointer ${
                        !allowOnlineSubmission
                          ? 'bg-[#F8F0E5] border-[#493222] ring-1 ring-[#493222]'
                          : 'bg-[#FFFDF9] border-[#E6D8C7] hover:border-[#D8C7B4]'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-extrabold text-[#38271C]">
                          Physical / Hardcopy Only
                        </span>
                        <span
                          className={`w-4 h-4 rounded-full border-2 flex items-center justify-center shrink-0 ${
                            !allowOnlineSubmission ? 'border-[#493222] bg-[#493222]' : 'border-[#D8C7B4]'
                          }`}
                        >
                          {!allowOnlineSubmission && <Check className="w-2.5 h-2.5 text-amber-300" />}
                        </span>
                      </div>
                      <span className="text-[11px] text-[#806A56] block mt-1 leading-snug">
                        Blocks online upload. Collect hardcopies in class, enter marks, auto-zero unmarked on finalize, and export PDF/PNG.
                      </span>
                    </button>
                  </div>

                  {!allowOnlineSubmission ? (
                    <div className="pt-1">
                      <label className="block text-[11px] font-bold text-[#38271C] mb-1">
                        Hardcopy Hand-In Instructions (Optional)
                      </label>
                      <input
                        type="text"
                        value={physicalInstructions}
                        onChange={(e) => setPhysicalInstructions(e.target.value)}
                        placeholder="e.g. Submit handwritten sheets in Room 104 during Thursday lecture"
                        className="w-full px-3 py-2 bg-[#FFFDF9] border border-[#D8C7B4] rounded-xl text-xs text-[#38271C] placeholder-[#806A56]/60 focus:outline-none focus:ring-2 focus:ring-[#493222]"
                      />
                    </div>
                  ) : (
                    <div className="pt-2 border-t border-[#E6D8C7] flex items-center justify-between gap-3">
                      <div>
                        <span className="text-xs font-bold text-[#38271C] block">
                          Allow Late Submissions
                        </span>
                        <span className="text-[11px] text-[#806A56] block">
                          If disabled, online submissions automatically close once the deadline passes.
                        </span>
                      </div>
                      <input
                        type="checkbox"
                        id="allow-late"
                        checked={allowLate}
                        onChange={(e) => setAllowLate(e.target.checked)}
                        className="w-4 h-4 accent-[#493222] rounded cursor-pointer shrink-0"
                      />
                    </div>
                  )}
                </div>

                {/* Modal Footer Actions */}
                <div className="flex items-center justify-end gap-2 pt-2 border-t border-[#E6D8C7]">
                  <button
                    type="button"
                    onClick={onCloseCreateModal}
                    className="px-4 py-2.5 text-xs font-semibold text-[#806A56] hover:text-[#38271C] cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={isPublishing}
                    className="px-6 py-2.5 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] text-xs font-bold rounded-xl transition-all shadow-xs cursor-pointer disabled:opacity-50 flex items-center gap-2 active:scale-95"
                  >
                    {isPublishing ? (
                      <>
                        <span className="w-3.5 h-3.5 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                        <span>{publishingStep || 'Publishing...'}</span>
                      </>
                    ) : (
                      <>
                        <Check className="w-4 h-4 text-amber-300" />
                        <span>Publish Assignment</span>
                      </>
                    )}
                  </button>
                </div>
              </form>
            )}
          </div>
        </div>
      )}

      {/* Delete Confirmation Modal */}
      {assignmentToDelete && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-xs">
          <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl p-6 max-w-md w-full shadow-2xl space-y-4 animate-in zoom-in-95">
            <div className="flex items-center gap-3">
              <div className="w-12 h-12 rounded-2xl bg-[#FDE8E4] border border-[#F5C2B8] text-[#C84B31] flex items-center justify-center shrink-0">
                <Trash2 className="w-6 h-6" />
              </div>
              <div>
                <h3 className="font-bold text-base text-[#38271C]">Delete Assignment</h3>
                <p className="text-xs text-[#806A56] mt-0.5">
                  Are you sure you want to permanently delete this course assignment?
                </p>
              </div>
            </div>

            <div className="p-3 bg-white border border-[#E6D8C7] rounded-xl text-xs font-bold text-[#38271C]">
              {assignmentToDelete.title}
            </div>

            <p className="text-[11px] text-[#806A56]">
              All student submissions associated with this assignment ID will be affected.
            </p>

            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setAssignmentToDelete(null)}
                className="px-4 py-2 text-xs font-semibold text-[#806A56] hover:bg-[#F3E9DD] rounded-xl transition-colors cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleConfirmDelete}
                className="px-5 py-2 bg-[#C84B31] hover:bg-[#A73B24] text-white text-xs font-bold rounded-xl transition-colors shadow-xs cursor-pointer"
              >
                Yes, Delete Assignment
              </button>
            </div>
          </div>
        </div>
      )}
      <DocumentPreviewModal
        document={previewDoc}
        onClose={() => setPreviewDoc(null)}
      />
    </div>
  );
};
