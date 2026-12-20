import React, { useState, useEffect } from 'react';
import {
  X,
  Calendar,
  Clock,
  Award,
  Paperclip,
  Upload,
  CheckCircle2,
  AlertCircle,
  FileCheck,
  Send,
  Download,
  Lock,
  ExternalLink,
  CloudDownload,
  Check,
  WifiOff,
  Loader2,
  Eye,
} from 'lucide-react';
import { AssignmentItem, DocumentItem } from '../../data/portalData';
import { uploadToCloudinary } from '../../lib/cloudinary';
import { VoiceInstructionPlayer } from './VoiceInstructionPlayer';
import { UserAvatar } from './UserAvatar';
import { useOptionalTeacherIdentity } from '../../contexts/TeacherIdentityContext';
import {
  canStudentSubmitOnlineAssignment,
  isPhysicalAssignment,
  resolveAssignmentDeadlineEpoch,
} from '../../lib/assignmentSubmissionPolicy';
import {
  getDownloadedNoteMetaFromSW,
  removeDownloadedNoteFromSW,
  saveNoteForOfflineInSW,
} from '../../lib/offlineCacheService';
import {
  MAX_DOCUMENT_UPLOAD_BYTES,
  extractFileExtension,
  inferMimeTypeFromFileName,
  isBlockedExecutableFile,
} from '../../lib/documentFiles';
import { downloadDocumentFile } from '../../lib/documentParsers';
import { DocumentPreviewModal } from './DocumentPreviewModal';

interface AssignmentDetailModalProps {
  assignment: AssignmentItem | null;
  onClose: () => void;
  studentUid?: string;
  isOffline?: boolean;
  onOfflineCacheChange?: () => void;
  onSubmitWork: (
    assignmentId: string,
    answerText: string,
    fileName: string,
    fileUrl?: string,
    isLate?: boolean
  ) => Promise<{ ok: boolean; error?: string } | void> | void;
}

export const AssignmentDetailModal: React.FC<AssignmentDetailModalProps> = ({
  assignment,
  onClose,
  studentUid,
  isOffline = false,
  onOfflineCacheChange,
  onSubmitWork,
}) => {
  const [answerText, setAnswerText] = useState('');
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [selectedFileName, setSelectedFileName] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [showConfirm, setShowConfirm] = useState(false);
  const [validationError, setValidationError] = useState('');
  const [isEditingSubmission, setIsEditingSubmission] = useState(false);
  const [isAttachmentCached, setIsAttachmentCached] = useState(false);
  const [isSavingAttachment, setIsSavingAttachment] = useState(false);
  const [previewDoc, setPreviewDoc] = useState<DocumentItem | null>(null);
  const teacherIdentity = useOptionalTeacherIdentity();

  const attachmentDocId = assignment ? `asg_att_${assignment.id}` : '';
  const attachedUrlRaw = assignment
    ? assignment.attachedFileUrl || (assignment as any).attachmentUrl || ''
    : '';
  const attachedNameRaw = assignment
    ? assignment.attachedFileName || assignment.attachmentName || ''
    : '';

  // Reset local state whenever assignment prop changes + auto-cache attachment
  useEffect(() => {
    setAnswerText('');
    setSelectedFile(null);
    setSelectedFileName('');
    setIsSubmitting(false);
    setShowConfirm(false);
    setValidationError('');
    setIsEditingSubmission(false);
    setIsAttachmentCached(false);
    setIsSavingAttachment(false);

    if (!assignment || !studentUid || !attachedUrlRaw) return;
    let cancelled = false;

    const syncAttachment = async () => {
      const existing = await getDownloadedNoteMetaFromSW(studentUid, attachmentDocId).catch(() => null);
      if (!cancelled && existing) {
        setIsAttachmentCached(true);
      }
      if (!isOffline) {
        const res = await saveNoteForOfflineInSW({
          uid: studentUid,
          docId: attachmentDocId,
          fileUrl: attachedUrlRaw,
          fileName: attachedNameRaw || `${assignment.title}.pdf`,
          subjectId: assignment.subjectId,
          subjectName: assignment.subjectName,
          title: `${assignment.title} (Attachment)`,
          sourceType: 'assignment_attachment',
          pinnedOffline: Boolean(existing?.pinnedOffline),
        }).catch(() => null);
        if (!cancelled && res?.record) {
          setIsAttachmentCached(true);
          onOfflineCacheChange?.();
        }
      }
    };

    void syncAttachment();
    return () => {
      cancelled = true;
    };
  }, [assignment?.id, attachedUrlRaw, studentUid, isOffline]);

  if (!assignment) return null;

  const now = Date.now();
  const deadlineEpoch = resolveAssignmentDeadlineEpoch(assignment);

  const isPhysical = isPhysicalAssignment(assignment);
  const isPastDeadline = deadlineEpoch > 0 && now > deadlineEpoch;
  const isClosed =
    assignment.status === 'closed' || (isPastDeadline && !assignment.allowLate);
  const isLateAllowed = !isPhysical && isPastDeadline && !!assignment.allowLate;

  const isSubmittedOrGraded =
    assignment.status === 'submitted' || assignment.status === 'graded';

  const handleFileSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files[0]) {
      const file = e.target.files[0];
      if (file.size === 0) {
        setValidationError('The selected file appears to be empty (0 bytes).');
        return;
      }
      if (isBlockedExecutableFile(file.name)) {
        setValidationError('Executable or installer files are blocked for security. Please attach a document, code, image, media, or archive file.');
        return;
      }
      if (file.size > MAX_DOCUMENT_UPLOAD_BYTES) {
        setValidationError('Solution file exceeds the 15 MB upload limit. Please select a smaller file.');
        return;
      }
      setSelectedFile(file);
      setSelectedFileName(file.name);
      setValidationError('');
    }
  };

  const handleInitiateSubmit = () => {
    setValidationError('');
    if (isOffline) {
      setValidationError(
        'You are currently offline. Connect to the internet to submit your assignment.'
      );
      return;
    }
    const eligibility = canStudentSubmitOnlineAssignment(assignment, Date.now());
    if (!eligibility.allowed) {
      setValidationError(
        eligibility.reason ||
          'Submissions are closed for this assignment.'
      );
      return;
    }
    if (!answerText.trim() && !selectedFileName) {
      setValidationError(
        'Please provide a written response or upload a solution file before submitting.'
      );
      return;
    }
    setShowConfirm(true);
  };

  const handleFinalSubmit = async () => {
    if (isSubmitting) return;
    setIsSubmitting(true);
    setValidationError('');
    try {
      let uploadedUrl = '';
      if (selectedFile) {
        const uploadResult = await uploadToCloudinary(
          selectedFile,
          'awkum_classhub/submissions'
        );
        uploadedUrl = uploadResult.secureUrl;
      } else if (
        isEditingSubmission &&
        selectedFileName &&
        selectedFileName === assignment.submittedFileName &&
        assignment.submittedFileUrl
      ) {
        uploadedUrl = assignment.submittedFileUrl;
      }

      const submitResult = await onSubmitWork(
        assignment.id,
        answerText || 'Uploaded solution file.',
        selectedFileName || 'Solution_Submission.pdf',
        uploadedUrl,
        isPastDeadline
      );

      setIsSubmitting(false);
      setShowConfirm(false);

      if (submitResult && submitResult.ok === false) {
        setValidationError(
          submitResult.error || 'Failed to save your submission. Please try again.'
        );
        return;
      }

      setIsEditingSubmission(false);
    } catch (err: any) {
      setIsSubmitting(false);
      setValidationError(
        err?.message || 'Error saving your submission. Please try again.'
      );
      setShowConfirm(false);
    }
  };

  const attachedName =
    assignment.attachedFileName || assignment.attachmentName || '';
  const attachedUrl =
    assignment.attachedFileUrl || (assignment as any).attachmentUrl || '';
  const attachedSize =
    assignment.attachedFileSize || assignment.attachmentSize || '';

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-5 bg-black/60 backdrop-blur-xs">
      <div className="relative w-full max-w-xl sm:max-w-2xl bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl shadow-2xl flex flex-col max-h-[92vh] overflow-hidden animate-in zoom-in-95">
        {/* Header */}
        <div className="flex items-center justify-between p-4 sm:p-5 border-b border-[#E6D8C7] bg-[#F8F0E5]">
          <div className="min-w-0 pr-2">
            {(() => {
              const teacherInput = {
                teacherUid: assignment.teacherUid,
                subjectId: assignment.subjectId,
                teacherEmail: assignment.teacherEmail,
                teacherName: assignment.teacher,
              };
              const resolvedTeacherName = teacherIdentity
                ? teacherIdentity.resolveTeacherName(teacherInput)
                : assignment.teacher;
              const resolvedTeacherTarget = teacherIdentity
                ? teacherIdentity.resolveTeacherTarget(teacherInput)
                : null;
              return (
                <div className="flex items-center gap-1.5 mb-0.5 min-w-0">
                  <UserAvatar
                    name={resolvedTeacherName}
                    target={resolvedTeacherTarget}
                    viewer={teacherIdentity?.viewer}
                    portalContext="student_portal"
                    studentScopedSubjects={teacherIdentity?.studentScopedSubjects}
                    size="xs"
                    tone="warm"
                    className="w-5 h-5 text-[9px]"
                  />
                  <span className="text-[10px] font-bold text-[#806A56] uppercase tracking-wider truncate">
                    {assignment.subjectName} · {resolvedTeacherName}
                  </span>
                </div>
              );
            })()}
            <h3 className="text-base sm:text-lg font-extrabold text-[#38271C] truncate">
              {assignment.title}
            </h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 text-[#806A56] hover:text-[#38271C] hover:bg-[#EFE3D3] rounded-xl transition-colors shrink-0"
            aria-label="Close"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Modal Body */}
        <div className="flex-1 overflow-y-auto p-4 sm:p-5 space-y-4">
          {/* Key Meta Badges */}
          <div className="grid grid-cols-3 gap-2">
            <div className="p-3 bg-white border border-[#E6D8C7] rounded-2xl text-center shadow-2xs">
              <span className="text-[10px] font-bold text-[#806A56] uppercase block">
                Total Marks
              </span>
              <span className="text-xs sm:text-sm font-extrabold text-[#38271C]">
                {assignment.totalMarks} Points
              </span>
            </div>
            <div className="p-3 bg-white border border-[#E6D8C7] rounded-2xl text-center shadow-2xs">
              <span className="text-[10px] font-bold text-[#806A56] uppercase block">
                Due Date
              </span>
              <span className="text-xs sm:text-sm font-extrabold text-[#38271C]">
                {assignment.dueDate.split(',')[0]}
              </span>
            </div>
            <div className="p-3 bg-white border border-[#E6D8C7] rounded-2xl text-center shadow-2xs">
              <span className="text-[10px] font-bold text-[#806A56] uppercase block">
                Status
              </span>
              <span
                className={`text-xs font-bold uppercase ${
                  isPhysical && assignment.status === 'graded' && assignment.autoZeroed
                    ? 'text-[#C84B31]'
                    : assignment.status === 'graded'
                    ? 'text-[#446342]'
                    : assignment.status === 'submitted'
                    ? 'text-[#668064]'
                    : isPhysical
                    ? 'text-[#493222]'
                    : isClosed
                    ? 'text-[#C84B31]'
                    : 'text-amber-800'
                }`}
              >
                {isPhysical
                  ? assignment.status === 'graded'
                    ? assignment.autoZeroed
                      ? '0 · Not Submitted'
                      : 'Graded (Physical)'
                    : 'Hardcopy Only'
                  : assignment.status === 'graded'
                  ? 'Graded'
                  : assignment.status === 'submitted'
                  ? 'Submitted'
                  : isClosed
                  ? 'Closed'
                  : 'To Do'}
              </span>
            </div>
          </div>

          {/* Physical Assignment Published Marks or Online Graded Feedback Banner */}
          {assignment.status === 'graded' && (
            <div
              className={`p-4 rounded-2xl space-y-1.5 border ${
                isPhysical && assignment.autoZeroed && !assignment.submittedPhysically
                  ? 'bg-[#FDE8E4] border-[#F5C2B8]'
                  : 'bg-[#EAF2E9] border-[#C5DBC3]'
              }`}
            >
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <span
                  className={`text-xs font-bold flex items-center gap-1.5 ${
                    isPhysical && assignment.autoZeroed && !assignment.submittedPhysically
                      ? 'text-[#C84B31]'
                      : 'text-[#446342]'
                  }`}
                >
                  {isPhysical && assignment.autoZeroed && !assignment.submittedPhysically ? (
                    <AlertCircle className="w-4 h-4 text-[#C84B31]" />
                  ) : (
                    <CheckCircle2 className="w-4 h-4 text-[#668064]" />
                  )}
                  <span>
                    {isPhysical
                      ? assignment.autoZeroed && !assignment.submittedPhysically
                        ? 'Physical Assignment — Not Submitted (Auto-Zero)'
                        : 'Physical Assignment — Published Marks'
                      : 'Evaluation & Marks'}
                  </span>
                </span>
                <span
                  className={`text-xs font-mono font-extrabold px-2.5 py-0.5 rounded-md tabular-nums ${
                    isPhysical && assignment.autoZeroed && !assignment.submittedPhysically
                      ? 'bg-white/90 text-[#C84B31]'
                      : 'bg-white/90 text-[#446342]'
                  }`}
                >
                  {assignment.grade} / {assignment.totalMarks} Marks
                </span>
              </div>
              {assignment.teacherFeedback && (
                <p
                  className={`text-xs pt-0.5 ${
                    isPhysical && assignment.autoZeroed && !assignment.submittedPhysically
                      ? 'text-[#9B3620]'
                      : 'text-[#446342]'
                  }`}
                >
                  <strong>Remarks:</strong> {assignment.teacherFeedback}
                </p>
              )}
            </div>
          )}

          {/* Voice Instructions Player if present */}
          {assignment.voiceInstructionUrl && (
            <div className="space-y-1.5">
              <span className="text-xs font-bold text-[#38271C] uppercase tracking-wide block">
                Spoken Voice Instructions
              </span>
              <VoiceInstructionPlayer
                audioUrl={assignment.voiceInstructionUrl}
                durationFormatted={assignment.voiceInstructionDurationFormatted}
                title="Instructor Voice Guidance"
              />
            </div>
          )}

          {/* Instructions Box */}
          <div className="space-y-1.5">
            <h4 className="text-xs font-bold text-[#38271C] uppercase tracking-wide">
              Assignment Instructions
            </h4>
            <div className="p-3.5 bg-white border border-[#E6D8C7] rounded-2xl text-xs text-[#38271C] leading-relaxed whitespace-pre-line shadow-2xs">
              {assignment.fullInstructions ||
                assignment.description ||
                'Complete the questions according to course guidelines.'}
            </div>
          </div>

          {/* Teacher Attached Reference File */}
          {attachedName && (
            <div className="p-3 bg-white border border-[#E6D8C7] rounded-2xl flex items-center justify-between gap-2 shadow-2xs">
              <div className="flex items-center gap-2.5 truncate pr-2">
                <div className="p-2 bg-[#F8F0E5] rounded-xl text-[#493222] shrink-0">
                  <Paperclip className="w-4 h-4" />
                </div>
                <div className="truncate">
                  <h5 className="text-xs font-bold text-[#38271C] truncate">
                    {attachedName}
                  </h5>
                  <span className="text-[10px] text-[#806A56]">
                    Course Reference Guidelines {attachedSize ? `· ${attachedSize}` : ''}
                    {isAttachmentCached ? ' · Available offline' : ''}
                  </span>
                </div>
              </div>
              {attachedUrl && (
                <div className="flex items-center gap-1.5 shrink-0">
                  {studentUid && (
                    <button
                      type="button"
                      disabled={isSavingAttachment || (isOffline && !isAttachmentCached)}
                      onClick={async () => {
                        setIsSavingAttachment(true);
                        try {
                          if (isAttachmentCached) {
                            await removeDownloadedNoteFromSW(studentUid, attachmentDocId);
                            setIsAttachmentCached(false);
                          } else {
                            const saved = await saveNoteForOfflineInSW({
                              uid: studentUid,
                              docId: attachmentDocId,
                              fileUrl: attachedUrl,
                              fileName: attachedName,
                              subjectId: assignment.subjectId,
                              subjectName: assignment.subjectName,
                              title: `${assignment.title} (Attachment)`,
                              sourceType: 'assignment_attachment',
                              pinnedOffline: true,
                            });
                            if (saved?.record) setIsAttachmentCached(true);
                          }
                          onOfflineCacheChange?.();
                        } finally {
                          setIsSavingAttachment(false);
                        }
                      }}
                      className={`px-2.5 py-1.5 text-xs font-semibold rounded-xl border transition-colors flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50 ${
                        isAttachmentCached
                          ? 'bg-[#EAF2E9] border-[#C5DEC3] text-[#446342]'
                          : 'bg-[#F8F0E5] border-[#E6D8C7] text-[#493222] hover:bg-[#EFE3D3]'
                      }`}
                    >
                      {isSavingAttachment ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : isAttachmentCached ? (
                        <Check className="w-3.5 h-3.5" />
                      ) : (
                        <CloudDownload className="w-3.5 h-3.5" />
                      )}
                      <span className="hidden sm:inline">{isAttachmentCached ? 'Saved' : 'Save Offline'}</span>
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      const ext = extractFileExtension({
                        fileName: attachedName,
                        fileUrl: attachedUrl,
                      });
                      setPreviewDoc({
                        id: attachmentDocId,
                        title: attachedName || `${assignment.title} Reference`,
                        subjectId: assignment.subjectId,
                        subjectName: assignment.subjectName,
                        category: 'Others',
                        fileType: ext || 'file',
                        fileExtension: ext || undefined,
                        mimeType: inferMimeTypeFromFileName(attachedName, ext),
                        fileName: attachedName,
                        fileSize: attachedSize || '',
                        fileUrl: attachedUrl,
                        uploadDate: assignment.dueDate || 'Reference',
                        uploader: assignment.teacher,
                        description: '',
                        previewSnippet: [],
                      });
                    }}
                    className="px-2.5 py-1.5 text-xs font-bold text-[#493222] bg-[#F8F0E5] hover:bg-[#EFE3D3] rounded-xl transition-colors flex items-center gap-1 shrink-0 cursor-pointer"
                  >
                    <Eye className="w-3.5 h-3.5" />
                    <span>Preview</span>
                  </button>
                  <button
                    type="button"
                    onClick={async () => {
                      const res = await downloadDocumentFile({
                        fileUrl: attachedUrl,
                        fileName: attachedName || 'assignment-reference',
                        title: attachedName || assignment.title,
                        docId: attachmentDocId,
                        studentUid,
                        isOffline,
                        subjectId: assignment.subjectId,
                        subjectName: assignment.subjectName,
                        pinnedOffline: isAttachmentCached,
                        onOfflineCached: () => {
                          setIsAttachmentCached(true);
                          onOfflineCacheChange?.();
                        },
                      });
                      if (!res.ok && res.error) {
                        setValidationError(res.error);
                      }
                    }}
                    className="px-3 py-1.5 text-xs font-bold text-[#493222] bg-[#F8F0E5] hover:bg-[#EFE3D3] rounded-xl transition-colors flex items-center gap-1 shrink-0 cursor-pointer"
                  >
                    <Download className="w-3.5 h-3.5" />
                    <span className="hidden sm:inline">Download</span>
                  </button>
                </div>
              )}
            </div>
          )}

          {/* Physical / Hardcopy Only Notice — Online Submission Completely Disabled */}
          {isPhysical ? (
            <div className="p-4 bg-[#F8F0E5] border border-[#D8C7B4] rounded-2xl space-y-2 shadow-2xs">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <span className="text-xs font-extrabold text-[#493222] uppercase tracking-wide flex items-center gap-1.5">
                  <Lock className="w-3.5 h-3.5 text-[#C84B31]" />
                  <span>Physical / Hardcopy Submission Required</span>
                </span>
                <span className="text-[10px] font-bold uppercase px-2 py-0.5 bg-white border border-[#D8C7B4] text-[#806A56] rounded-md">
                  Online Upload Disabled
                </span>
              </div>
              <p className="text-xs text-[#38271C] leading-relaxed">
                Your instructor has configured this assignment for <strong>physical hardcopy submission in class</strong>. Online file uploads and text submissions are disabled.
              </p>
              {assignment.physicalInstructions && (
                <div className="p-2.5 bg-white border border-[#E6D8C7] rounded-xl text-xs text-[#493222]">
                  <strong>Hand-In Note:</strong> {assignment.physicalInstructions}
                </div>
              )}
              {assignment.status !== 'graded' && (
                <p className="text-[11px] font-semibold text-[#806A56] pt-0.5">
                  Status: Awaiting instructor physical evaluation. Your official marks will appear here once finalized and published.
                </p>
              )}
            </div>
          ) : isSubmittedOrGraded && !isEditingSubmission ? (
            <div className="p-4 bg-white border border-[#668064]/30 rounded-2xl space-y-3 shadow-2xs">
              <div className="flex items-center justify-between">
                <span className="text-xs font-bold text-[#668064] flex items-center gap-1.5">
                  <CheckCircle2 className="w-4 h-4" />
                  Your Submission Received
                </span>
                <span className="text-[10px] text-[#806A56]">
                  {assignment.submissionDate || 'Recently'}
                </span>
              </div>

              {assignment.submittedFileName && (
                <div className="flex items-center justify-between p-2.5 bg-[#F8F0E5] rounded-xl text-xs font-mono text-[#38271C]">
                  <div className="flex items-center gap-2 truncate pr-2">
                    <FileCheck className="w-4 h-4 text-[#668064] shrink-0" />
                    <span className="truncate">{assignment.submittedFileName}</span>
                  </div>
                  {assignment.submittedFileUrl && (
                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        type="button"
                        onClick={() => {
                          const ext = extractFileExtension({
                            fileName: assignment.submittedFileName,
                            fileUrl: assignment.submittedFileUrl,
                          });
                          setPreviewDoc({
                            id: `sub_${assignment.id}`,
                            title: assignment.submittedFileName || 'Submitted Solution',
                            subjectId: assignment.subjectId,
                            subjectName: assignment.subjectName,
                            category: 'Others',
                            fileType: ext || 'file',
                            fileExtension: ext || undefined,
                            mimeType: inferMimeTypeFromFileName(assignment.submittedFileName, ext),
                            fileName: assignment.submittedFileName,
                            fileSize: '',
                            fileUrl: assignment.submittedFileUrl,
                            uploadDate: assignment.submissionDate || 'Submitted',
                            uploader: 'You',
                            description: '',
                            previewSnippet: [],
                          });
                        }}
                        className="text-[11px] font-bold text-[#493222] underline cursor-pointer"
                      >
                        Preview
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          void downloadDocumentFile({
                            fileUrl: assignment.submittedFileUrl,
                            fileName: assignment.submittedFileName,
                            title: assignment.submittedFileName || assignment.title,
                            isOffline,
                          })
                        }
                        className="text-[11px] font-bold text-[#493222] underline cursor-pointer"
                      >
                        Download
                      </button>
                    </div>
                  )}
                </div>
              )}

              {assignment.submittedContent && (
                <p className="text-xs text-[#806A56] bg-gray-50 p-2.5 rounded-xl border border-gray-100 leading-relaxed whitespace-pre-line">
                  {assignment.submittedContent}
                </p>
              )}

              {/* Allow resubmission/updating before deadline if not yet graded */}
              {!isClosed && assignment.status !== 'graded' && (
                <div className="pt-2 border-t border-[#E6D8C7] flex justify-end">
                  <button
                    type="button"
                    onClick={() => {
                      setAnswerText(assignment.submittedContent || '');
                      setSelectedFile(null);
                      setSelectedFileName(assignment.submittedFileName || '');
                      setValidationError('');
                      setIsEditingSubmission(true);
                    }}
                    className="px-3.5 py-1.5 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] rounded-xl text-xs font-bold transition-all cursor-pointer flex items-center gap-1.5 shadow-2xs active:scale-95"
                  >
                    <Send className="w-3.5 h-3.5 text-amber-300" />
                    <span>Update / Resubmit Work</span>
                  </button>
                </div>
              )}
            </div>
          ) : isClosed && !isEditingSubmission ? (
            /* Submissions Closed Notice */
            <div className="p-4 bg-[#FDE8E4] border border-[#F5C2B8] rounded-2xl space-y-1 text-center">
              <Lock className="w-6 h-6 text-[#C84B31] mx-auto mb-1" />
              <h5 className="text-xs font-bold text-[#C84B31]">Submissions Closed</h5>
              <p className="text-[11px] text-[#C84B31]">
                The submission deadline for this assignment has passed ({assignment.dueDate}), and late submissions are not accepted.
              </p>
            </div>
          ) : (
            /* Student Submission Form (or Edit/Resubmit Form) */
            <div className="space-y-3 pt-2 border-t border-[#E6D8C7]">
              <div className="flex items-center justify-between">
                <h4 className="text-xs font-bold text-[#38271C] uppercase tracking-wide">
                  {isEditingSubmission ? 'Update Your Work Submission' : 'Your Work Submission'}
                </h4>
                {isLateAllowed && (
                  <span className="text-[10px] font-bold text-amber-800 bg-amber-100 px-2 py-0.5 rounded-md">
                    Late Submission Permitted
                  </span>
                )}
              </div>

              {isOffline && (
                <div className="p-2.5 bg-[#FFF3CD] border border-[#F7E19C] rounded-xl flex items-center gap-2 text-xs text-[#856404]">
                  <WifiOff className="w-4 h-4 shrink-0" />
                  <span>You are offline. You can review task details now and submit once back online.</span>
                </div>
              )}

              {validationError && (
                <div className="p-2.5 bg-[#FDE8E4] border border-[#F5C2B8] rounded-xl flex items-center gap-2 text-xs text-[#C84B31]">
                  <AlertCircle className="w-4 h-4 shrink-0" />
                  <span>{validationError}</span>
                </div>
              )}

              {/* Text answer input */}
              <div>
                <label className="block text-xs font-semibold text-[#806A56] mb-1">
                  Written Response / Explanation
                </label>
                <textarea
                  rows={3}
                  value={answerText}
                  onChange={(e) => {
                    setAnswerText(e.target.value);
                    setValidationError('');
                  }}
                  placeholder="Type your solution summary, answers, or notes..."
                  className="w-full p-3 bg-white border border-[#E6D8C7] rounded-xl text-xs text-[#38271C] placeholder:text-[#B39E8A] outline-none focus:border-[#493222] leading-relaxed"
                />
              </div>

              {/* File Attachment / Drag Drop */}
              <div>
                <label className="block text-xs font-semibold text-[#806A56] mb-1">
                  Upload Solution File (Any Document, Code, Image, or Archive)
                </label>
                <div className="border-2 border-dashed border-[#E6D8C7] hover:border-[#493222] rounded-2xl p-4 text-center bg-white cursor-pointer transition-colors relative">
                  <input
                    type="file"
                    onChange={handleFileSelect}
                    className="absolute inset-0 opacity-0 cursor-pointer"
                  />
                  <Upload className="w-5 h-5 text-[#806A56] mx-auto mb-1" />
                  {selectedFileName ? (
                    <span className="text-xs font-bold text-[#668064] block">
                      {selectedFileName}
                    </span>
                  ) : (
                    <>
                      <span className="text-xs font-semibold text-[#493222] block">
                        Tap or drag to select solution file
                      </span>
                      <span className="text-[10px] text-[#806A56] block mt-0.5">
                        PDF, DOCX, PPTX, XLSX, TXT, Code, Images, or ZIP up to 15 MB
                      </span>
                    </>
                  )}
                </div>
              </div>

              {isEditingSubmission && (
                <div className="flex justify-end pt-1">
                  <button
                    type="button"
                    onClick={() => setIsEditingSubmission(false)}
                    className="text-xs text-[#806A56] hover:text-[#38271C] underline cursor-pointer"
                  >
                    Cancel Editing
                  </button>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Modal Footer */}
        <div className="p-3 sm:p-4 bg-[#FFF9F1] border-t border-[#E6D8C7] flex items-center justify-between">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 text-xs font-semibold text-[#806A56] hover:bg-[#F3E9DD] rounded-xl transition-colors cursor-pointer"
          >
            Close
          </button>

          {!isPhysical && (!isSubmittedOrGraded || isEditingSubmission) && !isClosed && (
            <button
              type="button"
              onClick={handleInitiateSubmit}
              disabled={isSubmitting || isOffline}
              className="px-5 py-2.5 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] text-xs font-bold rounded-xl shadow-xs transition-colors flex items-center gap-1.5 active:scale-98 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <Send className="w-3.5 h-3.5" />
              <span>
                {isOffline
                  ? 'Offline — Submit Online'
                  : isEditingSubmission
                  ? 'Update & Resubmit Work'
                  : isLateAllowed
                  ? 'Submit (Late)'
                  : 'Submit Work'}
              </span>
            </button>
          )}
        </div>
      </div>

      {/* Confirmation Dialog before submitting */}
      {showConfirm && (
        <div className="fixed inset-0 z-60 flex items-center justify-center p-4 bg-black/60 backdrop-blur-xs">
          <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl p-5 sm:p-6 max-w-sm w-full shadow-2xl space-y-3 animate-in zoom-in-95">
            <h4 className="font-extrabold text-sm text-[#38271C]">
              Confirm Assignment Submission
            </h4>
            <p className="text-xs text-[#806A56] leading-relaxed">
              Are you ready to submit your work for <strong>{assignment.title}</strong>? Your instructor will receive this submission directly.
            </p>
            {isPastDeadline && (
              <p className="text-[11px] font-bold text-amber-800 bg-amber-50 p-2 rounded-xl border border-amber-200">
                Notice: The official deadline has passed. This work will be submitted as late.
              </p>
            )}
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setShowConfirm(false)}
                className="px-3.5 py-2 text-xs font-semibold text-[#806A56] hover:bg-[#F3E9DD] rounded-xl cursor-pointer"
              >
                Review
              </button>
              <button
                type="button"
                onClick={handleFinalSubmit}
                disabled={isSubmitting}
                className="px-4 py-2 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] text-xs font-bold rounded-xl shadow-xs cursor-pointer disabled:opacity-50 flex items-center gap-1.5"
              >
                {isSubmitting ? 'Uploading...' : 'Confirm & Submit'}
              </button>
            </div>
          </div>
        </div>
      )}
      <DocumentPreviewModal
        document={previewDoc}
        onClose={() => setPreviewDoc(null)}
        studentUid={studentUid}
        isOffline={isOffline}
        onOfflineCacheChange={onOfflineCacheChange}
      />
    </div>
  );
};
