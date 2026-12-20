import React, { useState, useEffect } from 'react';
import {
  FileText,
  Upload,
  Download,
  Eye,
  Search,
  CheckCircle2,
  X,
  File,
  AlertCircle,
  Plus,
  Lock,
  RefreshCw,
} from 'lucide-react';
import { SubjectConfig, AdminUser } from '../../data/adminData';
import { DocumentItem } from '../../data/portalData';
import { uploadTeacherDocument } from '../../lib/teacherService';
import { formatTeacherClassSectionBadge } from '../../lib/multiSubjectTeachingPolicy';
import {
  MAX_DOCUMENT_UPLOAD_BYTES,
  classifyDocumentFormat,
  isBlockedExecutableFile,
} from '../../lib/documentFiles';
import { downloadDocumentFile } from '../../lib/documentParsers';
import { DocumentPreviewModal } from '../common/DocumentPreviewModal';

interface TeacherDocumentsViewProps {
  selectedSubject: SubjectConfig;
  teacher: AdminUser;
  documents: DocumentItem[];
  isOpenUploadModal: boolean;
  onCloseUploadModal: () => void;
  onOpenUploadModal: () => void;
  onRefreshDocuments?: () => void;
}

export const TeacherDocumentsView: React.FC<TeacherDocumentsViewProps> = ({
  selectedSubject,
  teacher,
  documents,
  isOpenUploadModal,
  onCloseUploadModal,
  onOpenUploadModal,
  onRefreshDocuments,
}) => {
  const [activeCategory, setActiveCategory] = useState<string>('All');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [previewDoc, setPreviewDoc] = useState<DocumentItem | null>(null);
  const [downloadingDocId, setDownloadingDocId] = useState<string | null>(null);
  const [viewError, setViewError] = useState<string>('');
  const [isRefreshing, setIsRefreshing] = useState<boolean>(false);

  // Upload Modal Form state
  const [docTitle, setDocTitle] = useState('');
  const [docCategory, setDocCategory] = useState<'Lectures' | 'Lab Work' | 'Others'>('Lectures');
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [isUploading, setIsUploading] = useState(false);
  const [modalError, setModalError] = useState('');
  const [modalSuccess, setModalSuccess] = useState('');

  const categories = ['All', 'Lectures', 'Lab Work', 'Others'];

  const filteredDocs = documents.filter((doc) => {
    if (activeCategory !== 'All' && doc.category !== activeCategory) return false;
    if (searchQuery.trim()) {
      const q = searchQuery.toLowerCase().trim();
      return (
        doc.title.toLowerCase().includes(q) ||
        (doc.fileName && doc.fileName.toLowerCase().includes(q)) ||
        (doc.category && doc.category.toLowerCase().includes(q))
      );
    }
    return true;
  });

  // Clear stale feedback when opened and close cleanly on Escape when not uploading
  useEffect(() => {
    if (!isOpenUploadModal) return;
    setModalError('');
    setModalSuccess('');
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isUploading) {
        onCloseUploadModal();
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [isOpenUploadModal, isUploading, onCloseUploadModal]);

  const applySelectedFile = (file: File | null | undefined) => {
    setModalError('');
    if (!file) return;
    if (file.size === 0) {
      setModalError('The selected file appears to be empty (0 bytes).');
      return;
    }
    if (isBlockedExecutableFile(file.name)) {
      setModalError('Executable or installer files are blocked for security. Please choose a document, presentation, spreadsheet, code, media, or archive file.');
      return;
    }
    if (file.size > MAX_DOCUMENT_UPLOAD_BYTES) {
      setModalError('File size exceeds the 15 MB upload limit. Please select a smaller document.');
      return;
    }
    setSelectedFile(file);
    if (!docTitle.trim()) {
      setDocTitle(file.name.replace(/\.[^/.]+$/, ''));
    }
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    applySelectedFile(e.target.files?.[0]);
  };

  const handleFileDrop = (e: React.DragEvent<HTMLLabelElement>) => {
    e.preventDefault();
    applySelectedFile(e.dataTransfer.files?.[0]);
  };

  const handleUploadSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setModalError('');
    setModalSuccess('');

    if (!docTitle.trim()) {
      setModalError('Please enter a document title.');
      return;
    }

    if (!selectedFile) {
      setModalError('Please select a file to upload.');
      return;
    }

    setIsUploading(true);

    try {
      const res = await uploadTeacherDocument({
        subjectId: selectedSubject.id,
        subjectName: selectedSubject.name,
        subjectCode: selectedSubject.code || undefined,
        assignmentId: selectedSubject.assignmentId || undefined,
        classId: selectedSubject.classId || undefined,
        className: selectedSubject.className || undefined,
        sectionId: selectedSubject.sectionId || undefined,
        sectionName: selectedSubject.sectionName || undefined,
        title: docTitle.trim(),
        category: docCategory,
        file: selectedFile,
        teacherEmail: teacher.email,
        teacherName: teacher.name,
        targetClass: selectedSubject.assignedClass || formatTeacherClassSectionBadge(selectedSubject),
      });

      setIsUploading(false);

      if (!res.success) {
        setModalError(res.error || 'Failed to upload document.');
        return;
      }

      setModalSuccess(`"${docTitle}" published successfully! Students can now download it.`);
      setTimeout(() => {
        setDocTitle('');
        setSelectedFile(null);
        setModalSuccess('');
        onCloseUploadModal();
      }, 700);
    } catch (err: any) {
      setIsUploading(false);
      setModalError(err?.message || 'Error occurred during file upload.');
    }
  };

  return (
    <div className="space-y-4">
      {/* 1. Header & Actions */}
      <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl p-5 shadow-2xs space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-2 mb-1 flex-wrap">
              <span className="px-2 py-0.5 bg-[#493222] text-[#FFF9F1] font-mono text-[10px] font-bold rounded-md">
                {selectedSubject.code || 'COURSE'}
              </span>
              <span className="px-2 py-0.5 bg-[#EFE3D3] text-[#493222] text-[10px] font-extrabold rounded-md border border-[#D8C7B4]">
                {formatTeacherClassSectionBadge(selectedSubject)}
              </span>
            </div>
            <h1 className="text-xl font-extrabold text-[#38271C]">
              Course Documents — <span className="text-[#493222] underline decoration-amber-600/40">{selectedSubject.name}</span>
            </h1>
            <p className="text-xs text-[#806A56] mt-0.5">
              Upload lectures, lab manuals, and syllabus files for {selectedSubject.code} · {formatTeacherClassSectionBadge(selectedSubject)}
            </p>
          </div>

          <div className="flex items-center gap-2 shrink-0 self-start sm:self-auto">
            {onRefreshDocuments && (
              <button
                type="button"
                onClick={() => {
                  setIsRefreshing(true);
                  onRefreshDocuments();
                  setTimeout(() => setIsRefreshing(false), 600);
                }}
                aria-label="Refresh course documents"
                title="Refresh course documents"
                className="px-3 py-2.5 bg-white hover:bg-[#EFE3D3] text-[#493222] text-xs font-bold rounded-xl border border-[#D8C7B4] transition-colors flex items-center gap-1.5 cursor-pointer"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${isRefreshing ? 'animate-spin' : ''}`} />
                <span>Refresh</span>
              </button>
            )}
            <button
              type="button"
              onClick={onOpenUploadModal}
              className="px-4 py-2.5 bg-[#493222] hover:bg-[#38271C] active:scale-95 text-[#FFF9F1] text-xs font-bold rounded-xl shadow-xs transition-colors flex items-center gap-2 cursor-pointer"
            >
              <Upload className="w-4 h-4 text-amber-300" />
              <span>+ Upload New Document</span>
            </button>
          </div>
        </div>

        {/* Category Pills & Search */}
        <div className="space-y-3 pt-1">
          <div className="flex items-center gap-2 overflow-x-auto pb-1 scrollbar-none">
            {categories.map((cat) => {
              const isSelected = activeCategory === cat;
              return (
                <button
                  key={cat}
                  type="button"
                  onClick={() => setActiveCategory(cat)}
                  className={`px-3.5 py-1.5 rounded-xl text-xs font-bold transition-all cursor-pointer shrink-0 ${
                    isSelected
                      ? 'bg-[#493222] text-[#FFF9F1] shadow-xs'
                      : 'bg-white text-[#806A56] border border-[#E6D8C7] hover:text-[#38271C]'
                  }`}
                >
                  {cat}
                </button>
              );
            })}
          </div>

          <div className="relative">
            <Search className="w-4 h-4 text-[#806A56] absolute left-3.5 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search documents by title or file name..."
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

      {viewError && (
        <div className="p-3 bg-[#FDE8E4] border border-[#F5C2B8] text-[#C84B31] text-xs rounded-2xl flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <AlertCircle className="w-4 h-4 shrink-0" />
            <span>{viewError}</span>
          </div>
          <button
            type="button"
            onClick={() => setViewError('')}
            className="text-xs font-bold underline cursor-pointer shrink-0"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* 2. Documents List */}
      {filteredDocs.length === 0 ? (
        <div className="p-8 bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl text-center space-y-2.5">
          <FileText className="w-10 h-10 text-[#806A56] mx-auto opacity-40" />
          <h3 className="text-sm font-bold text-[#38271C]">
            {documents.length === 0
              ? 'No Documents Uploaded'
              : searchQuery.trim()
              ? 'No Matching Documents Found'
              : `No ${activeCategory} Documents Yet`}
          </h3>
          <p className="text-xs text-[#806A56] max-w-md mx-auto">
            {documents.length === 0
              ? `No course materials have been uploaded yet for ${selectedSubject.name}.`
              : searchQuery.trim() && activeCategory !== 'All'
              ? `No ${activeCategory.toLowerCase()} documents matching "${searchQuery.trim()}" were found.`
              : searchQuery.trim()
              ? `No document matching "${searchQuery.trim()}" was found across ${documents.length} uploaded ${documents.length === 1 ? 'file' : 'files'}.`
              : `No documents are categorized under "${activeCategory}" for ${selectedSubject.name}.`}
          </p>
          {documents.length === 0 ? (
            <button
              type="button"
              onClick={onOpenUploadModal}
              className="mt-2 px-4 py-2 bg-[#493222] text-[#FFF9F1] text-xs font-bold rounded-xl inline-flex items-center gap-1.5 cursor-pointer active:scale-95"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Upload First Document</span>
            </button>
          ) : (
            <button
              type="button"
              onClick={() => {
                setSearchQuery('');
                setActiveCategory('All');
              }}
              className="mt-2 px-4 py-2 bg-white hover:bg-[#EFE3D3] border border-[#D8C7B4] text-[#493222] text-xs font-bold rounded-xl inline-flex items-center gap-1.5 cursor-pointer"
            >
              <span>Reset Search &amp; Filter</span>
            </button>
          )}
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3">
          {filteredDocs.map((doc) => {
            const formatInfo = classifyDocumentFormat(doc);
            const isDownloadingThis = downloadingDocId === doc.id;
            return (
            <div
              key={doc.id}
              onClick={() => setPreviewDoc(doc)}
              className="p-4 bg-[#FFF9F1] border border-[#E6D8C7] hover:border-[#493222] rounded-2xl flex items-center justify-between gap-3 shadow-2xs transition-colors cursor-pointer group"
            >
              <div className="flex items-center gap-3.5 min-w-0">
                <div
                  className={`w-11 h-11 rounded-2xl flex items-center justify-center font-extrabold text-[10px] tracking-tight shrink-0 border px-1 ${formatInfo.badgeClasses}`}
                >
                  {formatInfo.badgeLabel}
                </div>

                <div className="min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <h3 className="font-bold text-xs sm:text-sm text-[#38271C] truncate group-hover:text-[#493222]">
                      {doc.title}
                    </h3>
                    {doc.category && (
                      <span className="px-2 py-0.2 bg-[#EFE3D3] text-[#493222] text-[10px] font-bold rounded">
                        {doc.category}
                      </span>
                    )}
                  </div>

                  <div className="flex items-center gap-1.5 text-[11px] text-[#806A56] mt-0.5 flex-wrap">
                    <span>{formatInfo.categoryLabel}</span>
                    {doc.fileSize && <span>· {doc.fileSize}</span>}
                    <span>· {doc.uploadDate || doc.date || 'Recent'}</span>
                  </div>
                </div>
              </div>

              {doc.fileUrl && (
                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      setPreviewDoc(doc);
                    }}
                    className="p-2 bg-white border border-[#E6D8C7] hover:bg-[#F8F0E5] text-[#493222] rounded-xl transition-colors cursor-pointer"
                    title="Preview Document"
                    aria-label="Preview Document"
                  >
                    <Eye className="w-4 h-4" />
                  </button>
                  <button
                    type="button"
                    disabled={isDownloadingThis}
                    onClick={async (e) => {
                      e.stopPropagation();
                      setViewError('');
                      setDownloadingDocId(doc.id);
                      const res = await downloadDocumentFile({
                        fileUrl: doc.fileUrl,
                        fileName: doc.fileName,
                        fileType: doc.fileExtension || doc.fileType,
                        title: doc.title,
                      });
                      setDownloadingDocId(null);
                      if (!res.ok && res.error) {
                        setViewError(res.error);
                      }
                    }}
                    className="p-2 bg-white border border-[#E6D8C7] hover:bg-[#F8F0E5] text-[#493222] rounded-xl transition-colors cursor-pointer disabled:opacity-50"
                    title="Download Document"
                    aria-label="Download Document"
                  >
                    <Download className="w-4 h-4" />
                  </button>
                </div>
              )}
            </div>
            );
          })}
        </div>
      )}

      {/* Upload Document Modal */}
      {isOpenUploadModal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-xs"
          role="dialog"
          aria-modal="true"
          aria-label="Upload Course Document"
          onClick={(e) => {
            if (e.target === e.currentTarget && !isUploading) onCloseUploadModal();
          }}
        >
          <div className="bg-[#FFF9F1] border border-[#E6D8C7] rounded-3xl p-5 sm:p-6 max-w-md w-full shadow-2xl space-y-4 max-h-[92vh] overflow-y-auto">
            <div className="flex items-center justify-between border-b border-[#E6D8C7] pb-3">
              <h3 className="font-bold text-base text-[#38271C]">
                Upload Course Document
              </h3>
              <button
                type="button"
                onClick={onCloseUploadModal}
                disabled={isUploading}
                aria-label="Close upload document modal"
                className="p-1 text-[#806A56] hover:text-[#38271C] rounded-xl hover:bg-[#EFE3D3] transition-colors cursor-pointer disabled:opacity-50"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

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

            <form onSubmit={handleUploadSubmit} className="space-y-3.5">
              {/* Active Class & Section Publishing Target Confirmation Badge */}
              <div className="p-3 bg-[#EAF2E9] border border-[#C5DEC3] rounded-2xl flex items-start justify-between gap-2.5">
                <div className="flex items-start gap-2 min-w-0">
                  <Lock className="w-3.5 h-3.5 text-[#2F4F2E] shrink-0 mt-0.5" />
                  <div className="min-w-0">
                    <span className="text-[10px] font-bold uppercase tracking-wider text-[#2F4F2E] block">
                      Publishing Exclusively To
                    </span>
                    <span className="text-xs font-extrabold text-[#38271C] block truncate">
                      {selectedSubject.name} ({selectedSubject.code})
                    </span>
                    <span className="text-[10px] text-[#4A5B49] block mt-0.5">
                      Only students enrolled in this exact class &amp; section will receive this file.
                    </span>
                  </div>
                </div>
                <span className="px-2.5 py-1 bg-white border border-[#C5DEC3] rounded-lg font-extrabold text-[#2F4F2E] text-[11px] whitespace-nowrap shrink-0">
                  {formatTeacherClassSectionBadge(selectedSubject)}
                </span>
              </div>

              <div>
                <label className="block text-xs font-bold text-[#38271C] mb-1">
                  Document Title
                </label>
                <input
                  type="text"
                  required
                  value={docTitle}
                  onChange={(e) => setDocTitle(e.target.value)}
                  placeholder="e.g. Lecture 01 - Introduction to C++"
                  className="w-full px-3.5 py-2.5 bg-white border border-[#D8C7B4] rounded-xl text-xs text-[#38271C] placeholder-[#806A56]/60 focus:outline-none focus:ring-2 focus:ring-[#493222]"
                />
              </div>

              <div>
                <label className="block text-xs font-bold text-[#38271C] mb-1">
                  Document Category
                </label>
                <select
                  value={docCategory}
                  onChange={(e) => setDocCategory(e.target.value as any)}
                  className="w-full px-3.5 py-2.5 bg-white border border-[#D8C7B4] rounded-xl text-xs font-semibold text-[#38271C] focus:outline-none focus:ring-2 focus:ring-[#493222] cursor-pointer"
                >
                  <option value="Lectures">Lectures & Course Notes</option>
                  <option value="Lab Work">Lab Work & Manuals</option>
                  <option value="Others">Others / Reference Files</option>
                </select>
              </div>

              <div>
                <label className="block text-xs font-bold text-[#38271C] mb-1">
                  Select Document or Study File (Up to 15 MB)
                </label>
                <label
                  htmlFor="teacher-doc-upload"
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={handleFileDrop}
                  className="border-2 border-dashed border-[#D8C7B4] hover:border-[#493222] rounded-2xl p-4 text-center transition-colors bg-white cursor-pointer flex flex-col items-center gap-1.5"
                >
                  <input
                    type="file"
                    id="teacher-doc-upload"
                    onChange={handleFileChange}
                    className="hidden"
                  />
                  <File className="w-8 h-8 text-[#493222]" />
                  <span className="text-xs font-bold text-[#493222] break-all">
                    {selectedFile ? selectedFile.name : 'Click or drop any document here to upload'}
                  </span>
                  <span className="text-[10px] text-[#806A56]">
                    {selectedFile
                      ? `${(selectedFile.size / 1024).toFixed(0)} KB`
                      : 'PDF, PPTX, DOCX, XLSX, CSV, TXT, Code, Images, Audio, Video, or ZIP up to 15 MB'}
                  </span>
                </label>
              </div>

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={onCloseUploadModal}
                  className="px-4 py-2 text-xs font-semibold text-[#806A56] hover:text-[#38271C] cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isUploading || !selectedFile}
                  className="px-5 py-2.5 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] text-xs font-bold rounded-xl transition-all shadow-xs cursor-pointer disabled:opacity-50"
                >
                  {isUploading ? 'Uploading...' : 'Publish Document'}
                </button>
              </div>
            </form>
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
