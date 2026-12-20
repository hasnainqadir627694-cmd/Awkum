import React, { useState, useEffect, useCallback } from 'react';
import {
  X,
  Download,
  ZoomIn,
  ZoomOut,
  ChevronLeft,
  ChevronRight,
  Check,
  ShieldCheck,
  Presentation,
  ExternalLink,
  CloudDownload,
  WifiOff,
  Loader2,
  FileText,
  FileSpreadsheet,
  FileArchive,
  FileCode2,
  Image as ImageIcon,
  Film,
  Music,
  Copy,
  AlertCircle,
  FolderOpen,
} from 'lucide-react';
import { DocumentItem } from '../../data/portalData';
import {
  getDownloadedNoteMetaFromSW,
  removeDownloadedNoteFromSW,
  resolveOfflineNoteBlobUrl,
  saveNoteForOfflineInSW,
  formatBytesCompact,
} from '../../lib/offlineCacheService';
import {
  classifyDocumentFormat,
  buildDownloadFilename,
} from '../../lib/documentFiles';
import {
  downloadDocumentFile,
  parseDelimitedText,
  parseDocxArrayBuffer,
  parseOpenDocumentArrayBuffer,
  parsePptxArrayBuffer,
  parseXlsxArrayBuffer,
  parseZipArrayBuffer,
  type ParsedDocxContent,
  type ParsedOpenDocContent,
  type ParsedPptxContent,
  type ParsedXlsxSheet,
  type ParsedZipEntry,
} from '../../lib/documentParsers';

interface DocumentPreviewModalProps {
  document: DocumentItem | null;
  onClose: () => void;
  studentUid?: string;
  isOffline?: boolean;
  onOfflineCacheChange?: () => void;
}

type PreviewPayloadState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'docx'; data: ParsedDocxContent }
  | { status: 'pptx'; data: ParsedPptxContent }
  | { status: 'xlsx'; sheets: ParsedXlsxSheet[] }
  | { status: 'csv'; rows: string[][]; rawText: string }
  | { status: 'text'; text: string; lineCount: number }
  | { status: 'zip'; entries: ParsedZipEntry[] }
  | { status: 'opendoc'; data: ParsedOpenDocContent };

function isSafeHttpUrl(rawUrl?: string | null): rawUrl is string {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

export const DocumentPreviewModal: React.FC<DocumentPreviewModalProps> = ({
  document,
  onClose,
  studentUid,
  isOffline = false,
  onOfflineCacheChange,
}) => {
  const [currentSlide, setCurrentSlide] = useState(1);
  const [activeSheetIndex, setActiveSheetIndex] = useState(0);
  const [zoomLevel, setZoomLevel] = useState(100);
  const [downloadSuccess, setDownloadSuccess] = useState(false);
  const [isDownloading, setIsDownloading] = useState(false);
  const [copiedText, setCopiedText] = useState(false);
  const [csvShowRaw, setCsvShowRaw] = useState(false);
  const [officeEmbedMode, setOfficeEmbedMode] = useState<'native' | 'office'>('native');

  const [offlineBlobUrl, setOfflineBlobUrl] = useState<string | null>(null);
  const [isSavedOffline, setIsSavedOffline] = useState(false);
  const [isPinnedOffline, setIsPinnedOffline] = useState(false);
  const [cachedBytes, setCachedBytes] = useState<number>(0);
  const [isSavingOffline, setIsSavingOffline] = useState(false);
  const [offlineError, setOfflineError] = useState<string | null>(null);
  const [cacheLookupDone, setCacheLookupDone] = useState(false);

  const [parsedState, setParsedState] = useState<PreviewPayloadState>({ status: 'idle' });

  const formatInfo = document
    ? classifyDocumentFormat({
        fileName: document.fileName,
        fileType: document.fileType,
        mimeType: document.mimeType,
        fileUrl: document.fileUrl,
      })
    : null;

  // Close cleanly on Escape
  useEffect(() => {
    if (!document) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [document, onClose]);

  // Reset per-document UI state & resolve/auto-cache offline blob
  useEffect(() => {
    setCurrentSlide(1);
    setActiveSheetIndex(0);
    setZoomLevel(100);
    setCsvShowRaw(false);
    setCopiedText(false);
    setOfflineError(null);
    setOfflineBlobUrl(null);
    setIsSavedOffline(false);
    setIsPinnedOffline(false);
    setCachedBytes(0);
    setCacheLookupDone(false);
    setParsedState({ status: 'idle' });
    setOfficeEmbedMode(
      formatInfo?.viewerKind === 'office_legacy' ? 'office' : 'native'
    );

    if (!document) return;

    if (!studentUid) {
      setCacheLookupDone(true);
      return;
    }

    let cancelled = false;
    let activeRevoke: (() => void) | null = null;

    const syncOfflineNote = async () => {
      try {
        const meta = await getDownloadedNoteMetaFromSW(studentUid, document.id);
        if (!cancelled && meta) {
          setIsSavedOffline(true);
          setIsPinnedOffline(Boolean(meta.pinnedOffline));
          setCachedBytes(Number(meta.fileSizeBytes || 0));
        }

        const resolved = await resolveOfflineNoteBlobUrl(studentUid, document.id);
        if (cancelled) {
          resolved?.revoke();
          return;
        }
        if (resolved) {
          activeRevoke = resolved.revoke;
          setOfflineBlobUrl(resolved.objectUrl);
          setIsSavedOffline(true);
        }
        if (!cancelled) {
          setCacheLookupDone(true);
        }

        // Auto-cache opened study file whenever online and a fileUrl is present
        if (!isOffline && document.fileUrl) {
          const cached = await saveNoteForOfflineInSW({
            uid: studentUid,
            docId: document.id,
            fileUrl: document.fileUrl,
            fileName: buildDownloadFilename(
              document.title,
              document.fileName,
              document.fileType,
              document.fileUrl
            ),
            fileType: formatInfo?.extension || document.fileType,
            subjectId: document.subjectId,
            subjectName: document.subjectName,
            title: document.title,
            sourceType: 'document',
            pinnedOffline: Boolean(meta?.pinnedOffline),
          });
          if (!cancelled && cached?.record) {
            setIsSavedOffline(true);
            setIsPinnedOffline(Boolean(cached.record.pinnedOffline));
            setCachedBytes(Number(cached.record.fileSizeBytes || 0));
            onOfflineCacheChange?.();
            if (!resolved) {
              const freshBlob = await resolveOfflineNoteBlobUrl(studentUid, document.id);
              if (!cancelled && freshBlob) {
                activeRevoke = freshBlob.revoke;
                setOfflineBlobUrl(freshBlob.objectUrl);
              }
            }
          }
        }
      } catch {
        if (!cancelled) setCacheLookupDone(true);
      }
    };

    void syncOfflineNote();

    return () => {
      cancelled = true;
      if (activeRevoke) activeRevoke();
    };
  }, [document?.id, document?.fileUrl, studentUid, isOffline]);

  const effectiveEmbedUrl = offlineBlobUrl || (!isOffline ? document?.fileUrl : undefined);

  // Load & parse real content for structured formats (.docx, .pptx, .xlsx, .csv, .txt/code, .zip, .odt/.ods/.odp)
  useEffect(() => {
    if (!document || !formatInfo || !cacheLookupDone) return;

    const needsClientParsing =
      formatInfo.viewerKind === 'docx' ||
      formatInfo.viewerKind === 'pptx' ||
      formatInfo.viewerKind === 'xlsx' ||
      formatInfo.viewerKind === 'csv' ||
      formatInfo.viewerKind === 'text' ||
      formatInfo.viewerKind === 'zip' ||
      formatInfo.viewerKind === 'opendoc';

    if (!needsClientParsing || officeEmbedMode === 'office') {
      return;
    }

    if (!effectiveEmbedUrl) {
      setParsedState({ status: 'idle' });
      return;
    }

    let cancelled = false;
    let pptxRevoke: (() => void) | null = null;
    const controller = new AbortController();

    const loadAndParse = async () => {
      setParsedState({ status: 'loading' });
      try {
        const res = await fetch(effectiveEmbedUrl, {
          mode: effectiveEmbedUrl.startsWith('blob:') ? 'same-origin' : 'cors',
          credentials: 'omit',
          signal: controller.signal,
        });
        if (!res.ok) {
          throw new Error(`Unable to fetch document preview (HTTP ${res.status}).`);
        }

        if (formatInfo.viewerKind === 'csv' || formatInfo.viewerKind === 'text') {
          const rawText = await res.text();
          if (cancelled) return;

          if (formatInfo.viewerKind === 'csv') {
            const delimiter = formatInfo.extension === 'tsv' ? '\t' : ',';
            const rows = parseDelimitedText(rawText, delimiter);
            setParsedState({ status: 'csv', rows, rawText });
            return;
          }

          let formattedText = rawText;
          if (formatInfo.extension === 'json') {
            try {
              formattedText = JSON.stringify(JSON.parse(rawText), null, 2);
            } catch {
              formattedText = rawText;
            }
          }
          const lineCount = formattedText ? formattedText.split(/\r?\n/).length : 0;
          setParsedState({ status: 'text', text: formattedText, lineCount });
          return;
        }

        const buffer = await res.arrayBuffer();
        if (cancelled) return;

        if (formatInfo.viewerKind === 'docx') {
          const data = await parseDocxArrayBuffer(buffer);
          if (!cancelled) setParsedState({ status: 'docx', data });
          return;
        }

        if (formatInfo.viewerKind === 'pptx') {
          const data = await parsePptxArrayBuffer(buffer);
          if (cancelled) {
            data.revokeUrls();
            return;
          }
          pptxRevoke = data.revokeUrls;
          setParsedState({ status: 'pptx', data });
          return;
        }

        if (formatInfo.viewerKind === 'xlsx') {
          const { sheets } = await parseXlsxArrayBuffer(buffer);
          if (!cancelled) setParsedState({ status: 'xlsx', sheets });
          return;
        }

        if (formatInfo.viewerKind === 'zip') {
          const entries = await parseZipArrayBuffer(buffer);
          if (!cancelled) setParsedState({ status: 'zip', entries });
          return;
        }

        if (formatInfo.viewerKind === 'opendoc') {
          const data = await parseOpenDocumentArrayBuffer(buffer);
          if (!cancelled) setParsedState({ status: 'opendoc', data });
        }
      } catch (err: any) {
        if (cancelled || err?.name === 'AbortError') return;
        setParsedState({
          status: 'error',
          message:
            err?.message ||
            'Could not render an in-browser preview for this file. Use Download to open it locally.',
        });
      }
    };

    void loadAndParse();

    return () => {
      cancelled = true;
      controller.abort();
      if (pptxRevoke) pptxRevoke();
    };
  }, [document?.id, effectiveEmbedUrl, cacheLookupDone, formatInfo?.viewerKind, officeEmbedMode]);

  const handleToggleSaveOffline = async () => {
    if (!document || !studentUid || !document.fileUrl || isSavingOffline) return;
    setOfflineError(null);
    setIsSavingOffline(true);
    try {
      if (isPinnedOffline) {
        await removeDownloadedNoteFromSW(studentUid, document.id);
        setIsSavedOffline(false);
        setIsPinnedOffline(false);
        setCachedBytes(0);
        setOfflineBlobUrl(null);
        onOfflineCacheChange?.();
      } else {
        if (isOffline && !offlineBlobUrl) {
          setOfflineError('Connect to the internet first to save this file for offline reading.');
          return;
        }
        const saved = await saveNoteForOfflineInSW({
          uid: studentUid,
          docId: document.id,
          fileUrl: document.fileUrl,
          fileName: buildDownloadFilename(
            document.title,
            document.fileName,
            document.fileType,
            document.fileUrl
          ),
          fileType: formatInfo?.extension || document.fileType,
          subjectId: document.subjectId,
          subjectName: document.subjectName,
          title: document.title,
          sourceType: 'document',
          pinnedOffline: true,
        });
        if (saved?.record) {
          setIsSavedOffline(true);
          setIsPinnedOffline(true);
          setCachedBytes(Number(saved.record.fileSizeBytes || 0));
          onOfflineCacheChange?.();
          if (!offlineBlobUrl) {
            const freshBlob = await resolveOfflineNoteBlobUrl(studentUid, document.id);
            if (freshBlob) setOfflineBlobUrl(freshBlob.objectUrl);
          }
        }
      }
    } catch (err: any) {
      setOfflineError(err?.message || 'Unable to update offline cache for this file.');
    } finally {
      setIsSavingOffline(false);
    }
  };

  const handleDownload = useCallback(async () => {
    if (!document || isDownloading) return;
    setOfflineError(null);
    setIsDownloading(true);
    try {
      const result = await downloadDocumentFile({
        fileUrl: document.fileUrl,
        fileName: document.fileName,
        fileType: formatInfo?.extension || document.fileType,
        title: document.title,
        docId: document.id,
        studentUid,
        isOffline,
        subjectId: document.subjectId,
        subjectName: document.subjectName,
        pinnedOffline: isPinnedOffline,
        onOfflineCached: () => {
          setIsSavedOffline(true);
          onOfflineCacheChange?.();
        },
      });
      if (!result.ok) {
        setOfflineError(result.error || 'Download failed.');
        return;
      }
      setDownloadSuccess(true);
      setTimeout(() => setDownloadSuccess(false), 2500);
    } finally {
      setIsDownloading(false);
    }
  }, [document, isDownloading, formatInfo?.extension, studentUid, isOffline, isPinnedOffline, onOfflineCacheChange]);

  const handleCopyText = async (content: string) => {
    try {
      await navigator.clipboard.writeText(content);
      setCopiedText(true);
      setTimeout(() => setCopiedText(false), 2000);
    } catch {
      // Clipboard unavailable
    }
  };

  if (!document || !formatInfo) return null;

  const isPptxSlidesLoaded = parsedState.status === 'pptx' && parsedState.data.slides.length > 0;
  const totalSlides = isPptxSlidesLoaded ? parsedState.data.slides.length : 0;
  const clampedSlideIdx = Math.min(Math.max(1, currentSlide), Math.max(1, totalSlides)) - 1;
  const activeSlide = isPptxSlidesLoaded ? parsedState.data.slides[clampedSlideIdx] : null;

  const showZoomToolbar =
    formatInfo.viewerKind === 'docx' ||
    formatInfo.viewerKind === 'pptx' ||
    formatInfo.viewerKind === 'image' ||
    formatInfo.viewerKind === 'text' ||
    formatInfo.viewerKind === 'csv' ||
    formatInfo.viewerKind === 'xlsx' ||
    formatInfo.viewerKind === 'opendoc';

  const canUseOfficeOnline =
    !isOffline && formatInfo.supportsOfficeOnline && isSafeHttpUrl(document.fileUrl);

  const officeViewerSrc = canUseOfficeOnline
    ? `https://view.officeapps.live.com/op/embed.aspx?src=${encodeURIComponent(document.fileUrl!)}`
    : '';

  const renderFormatIcon = () => {
    switch (formatInfo.viewerKind) {
      case 'pptx':
        return <Presentation className="w-4 h-4" />;
      case 'xlsx':
      case 'csv':
        return <FileSpreadsheet className="w-4 h-4" />;
      case 'zip':
      case 'archive':
        return <FileArchive className="w-4 h-4" />;
      case 'image':
        return <ImageIcon className="w-4 h-4" />;
      case 'video':
        return <Film className="w-4 h-4" />;
      case 'audio':
        return <Music className="w-4 h-4" />;
      case 'text':
        return <FileCode2 className="w-4 h-4" />;
      default:
        return <FileText className="w-4 h-4" />;
    }
  };

  const renderViewerBody = () => {
    if (!document.fileUrl && !offlineBlobUrl) {
      return (
        <div className="w-full max-w-lg my-auto p-6 bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl text-center space-y-3">
          <div className={`w-12 h-12 mx-auto rounded-2xl border flex items-center justify-center ${formatInfo.badgeClasses}`}>
            {renderFormatIcon()}
          </div>
          <h4 className="text-sm font-bold text-[#38271C]">{document.title}</h4>
          <p className="text-xs text-[#806A56] leading-relaxed">
            {document.description || 'No downloadable file attachment is linked to this document entry.'}
          </p>
        </div>
      );
    }

    if (!effectiveEmbedUrl && isOffline) {
      return (
        <div className="w-full max-w-md my-auto p-6 bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl text-center space-y-2.5">
          <WifiOff className="w-8 h-8 text-[#806A56] mx-auto" />
          <h4 className="text-sm font-bold text-[#38271C]">
            {formatInfo.badgeLabel} File Not Cached Offline
          </h4>
          <p className="text-xs text-[#806A56] leading-relaxed">
            This file was not opened or saved while online. Connect to the internet to view or download it.
          </p>
        </div>
      );
    }

    // 1. PDF Document
    if (formatInfo.viewerKind === 'pdf' && effectiveEmbedUrl) {
      return (
        <div className="w-full flex flex-col items-center">
          <iframe
            src={effectiveEmbedUrl}
            title={document.title}
            className="w-full h-[540px] rounded-xl border border-[#E6D8C7] bg-white shadow-sm"
          />
          {!isOffline && isSafeHttpUrl(document.fileUrl) && (
            <div className="mt-2.5 text-center">
              <a
                href={document.fileUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 text-xs font-semibold text-[#493222] hover:underline"
              >
                <span>Open PDF in external browser tab</span>
                <ExternalLink className="w-3.5 h-3.5" />
              </a>
            </div>
          )}
        </div>
      );
    }

    // 2. Images
    if (formatInfo.viewerKind === 'image' && effectiveEmbedUrl) {
      return (
        <div className="w-full flex flex-col items-center justify-center overflow-auto">
          <div className="bg-white p-2 sm:p-3 rounded-2xl border border-[#E6D8C7] shadow-sm inline-flex items-center justify-center max-w-full">
            <img
              src={effectiveEmbedUrl}
              alt={document.title}
              style={{
                transform: `scale(${zoomLevel / 100})`,
                transformOrigin: 'center center',
              }}
              className="max-h-[500px] w-auto object-contain rounded-lg transition-transform duration-150"
            />
          </div>
        </div>
      );
    }

    // 3. Audio
    if (formatInfo.viewerKind === 'audio' && effectiveEmbedUrl) {
      return (
        <div className="w-full max-w-lg my-auto p-6 bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl space-y-4 shadow-sm">
          <div className="flex items-center gap-3">
            <div className="w-11 h-11 rounded-2xl bg-[#EFE3D3] text-[#493222] border border-[#D8C7B4] flex items-center justify-center shrink-0">
              <Music className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <h4 className="text-sm font-bold text-[#38271C] truncate">{document.title}</h4>
              <p className="text-[11px] text-[#806A56] truncate">
                {document.fileName || `${document.title}.${formatInfo.extension}`} · {formatInfo.categoryLabel}
              </p>
            </div>
          </div>
          <audio controls src={effectiveEmbedUrl} className="w-full" />
        </div>
      );
    }

    // 4. Video
    if (formatInfo.viewerKind === 'video' && effectiveEmbedUrl) {
      return (
        <div className="w-full max-w-3xl my-auto flex flex-col items-center">
          <video
            controls
            playsInline
            src={effectiveEmbedUrl}
            className="w-full max-h-[520px] rounded-2xl border border-[#E6D8C7] bg-black shadow-sm"
          />
        </div>
      );
    }

    // 5. Optional Online Microsoft Office Viewer Mode (.docx, .pptx, .xlsx, .doc, .ppt, .xls)
    if (officeEmbedMode === 'office' && officeViewerSrc) {
      return (
        <div className="w-full flex flex-col items-center">
          <iframe
            src={officeViewerSrc}
            title={`${document.title} (Office Viewer)`}
            referrerPolicy="no-referrer"
            className="w-full h-[540px] rounded-xl border border-[#E6D8C7] bg-white shadow-sm"
          />
          <p className="mt-2 text-[11px] text-[#806A56]">
            Rendered via Microsoft Office Online Viewer · Use Download for full offline access.
          </p>
        </div>
      );
    }

    // 6. Legacy binary Office (.doc, .ppt, .xls) when offline
    if (formatInfo.viewerKind === 'office_legacy') {
      return (
        <div className="w-full max-w-md my-auto p-6 bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl text-center space-y-3">
          <div className={`w-12 h-12 mx-auto rounded-2xl border flex items-center justify-center ${formatInfo.badgeClasses}`}>
            {renderFormatIcon()}
          </div>
          <h4 className="text-sm font-bold text-[#38271C]">
            {formatInfo.categoryLabel} ({formatInfo.badgeLabel})
          </h4>
          <p className="text-xs text-[#806A56] leading-relaxed">
            Legacy binary `.{formatInfo.extension}` files require an internet connection for Office Online preview, or you can download the file to open it locally.
          </p>
          <button
            type="button"
            onClick={handleDownload}
            className="px-4 py-2 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] text-xs font-bold rounded-xl inline-flex items-center gap-1.5 cursor-pointer"
          >
            <Download className="w-3.5 h-3.5" />
            <span>Download .{formatInfo.extension.toUpperCase()} File</span>
          </button>
        </div>
      );
    }

    // 7. Loading / Error states for parsed formats (.docx, .pptx, .xlsx, .csv, .txt/code, .zip, .odt/.odp/.ods)
    if (parsedState.status === 'loading' || parsedState.status === 'idle') {
      const isNonPreviewableBinary =
        formatInfo.viewerKind === 'archive' || formatInfo.viewerKind === 'other';
      if (!isNonPreviewableBinary) {
        return (
          <div className="w-full max-w-md my-auto p-8 bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl text-center space-y-2.5">
            <Loader2 className="w-7 h-7 text-[#493222] animate-spin mx-auto" />
            <h4 className="text-xs font-bold text-[#38271C]">
              Preparing {formatInfo.badgeLabel} Viewer...
            </h4>
            <p className="text-[11px] text-[#806A56]">
              Reading document structure for in-app preview.
            </p>
          </div>
        );
      }
    }

    if (parsedState.status === 'error') {
      return (
        <div className="w-full max-w-md my-auto p-6 bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl text-center space-y-3">
          <AlertCircle className="w-8 h-8 text-[#C84B31] mx-auto" />
          <h4 className="text-sm font-bold text-[#38271C]">Preview Unavailable</h4>
          <p className="text-xs text-[#806A56] leading-relaxed">{parsedState.message}</p>
          <div className="flex items-center justify-center gap-2 pt-1">
            {canUseOfficeOnline && (
              <button
                type="button"
                onClick={() => setOfficeEmbedMode('office')}
                className="px-3.5 py-2 bg-[#EFE3D3] hover:bg-[#E6D8C7] text-[#493222] text-xs font-bold rounded-xl cursor-pointer"
              >
                Try Office Online Viewer
              </button>
            )}
            <button
              type="button"
              onClick={handleDownload}
              className="px-4 py-2 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] text-xs font-bold rounded-xl inline-flex items-center gap-1.5 cursor-pointer"
            >
              <Download className="w-3.5 h-3.5" />
              <span>Download File</span>
            </button>
          </div>
        </div>
      );
    }

    // 8. Real DOCX Document (Sanitized Mammoth HTML)
    if (parsedState.status === 'docx') {
      const hasHtml = parsedState.data.html.trim().length > 0;
      return (
        <div className="w-full max-w-2xl bg-white rounded-2xl shadow-sm border border-[#E6D8C7] p-5 sm:p-8 space-y-4">
          <div className="flex items-center justify-between pb-3 border-b border-[#EFE3D3]">
            <div>
              <span className="text-[10px] font-bold uppercase tracking-wider text-[#806A56]">
                {document.subjectName} · Word Document
              </span>
              <h4 className="text-sm font-bold text-[#38271C]">{document.title}</h4>
            </div>
            {parsedState.data.plainText && (
              <button
                type="button"
                onClick={() => handleCopyText(parsedState.data.plainText)}
                className="px-2.5 py-1 rounded-lg bg-[#F8F0E5] hover:bg-[#EFE3D3] text-[#493222] text-[11px] font-semibold inline-flex items-center gap-1 cursor-pointer"
              >
                {copiedText ? <Check className="w-3 h-3 text-[#668064]" /> : <Copy className="w-3 h-3" />}
                <span>{copiedText ? 'Copied' : 'Copy Text'}</span>
              </button>
            )}
          </div>

          {hasHtml ? (
            <div
              style={{ fontSize: `${Math.round((14 * zoomLevel) / 100)}px` }}
              className="text-[#38271C] leading-relaxed space-y-3 [&_h1]:text-xl [&_h1]:font-extrabold [&_h1]:mt-4 [&_h2]:text-lg [&_h2]:font-bold [&_h2]:mt-3 [&_h3]:text-base [&_h3]:font-bold [&_h3]:mt-2 [&_ul]:list-disc [&_ul]:pl-5 [&_ol]:list-decimal [&_ol]:pl-5 [&_table]:w-full [&_table]:border-collapse [&_th]:border [&_th]:border-[#E6D8C7] [&_th]:bg-[#F8F0E5] [&_th]:px-2.5 [&_th]:py-1.5 [&_th]:text-left [&_td]:border [&_td]:border-[#E6D8C7] [&_td]:px-2.5 [&_td]:py-1.5 [&_a]:text-[#C84B31] [&_a]:underline [&_img]:max-w-full [&_img]:rounded-lg"
              dangerouslySetInnerHTML={{ __html: parsedState.data.html }}
            />
          ) : (
            <p className="text-xs text-[#806A56] py-6 text-center">
              This Word document contains no extractable text paragraphs. Click Download to view formatting and graphics locally.
            </p>
          )}
        </div>
      );
    }

    // 9. Real PPTX Slide Deck
    if (parsedState.status === 'pptx') {
      if (parsedState.data.slides.length === 0 || !activeSlide) {
        return (
          <div className="w-full max-w-md my-auto p-6 bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl text-center space-y-3">
            <Presentation className="w-8 h-8 text-[#806A56] mx-auto" />
            <h4 className="text-sm font-bold text-[#38271C]">No Readable Slides Found</h4>
            <p className="text-xs text-[#806A56]">
              Download this PowerPoint deck to open it in your presentation app.
            </p>
          </div>
        );
      }

      return (
        <div className="w-full max-w-2xl space-y-4">
          {/* Real Slide Card */}
          <div
            style={{ fontSize: `${Math.round((13 * zoomLevel) / 100)}px` }}
            className="w-full bg-white rounded-2xl shadow-md border border-[#E6D8C7] overflow-hidden flex flex-col"
          >
            <div className="p-5 sm:p-6 bg-[#2B1B12] text-[#FFF9F1]">
              <div className="flex items-center justify-between text-[11px] text-amber-300 font-bold mb-2 uppercase tracking-wider">
                <span className="flex items-center gap-1.5">
                  <Presentation className="w-3.5 h-3.5" />
                  <span>{document.subjectName}</span>
                </span>
                <span className="tabular-nums">
                  Slide {activeSlide.slideNumber} of {totalSlides}
                </span>
              </div>
              <h2 className="text-base sm:text-lg font-bold tracking-tight leading-snug">
                {activeSlide.title}
              </h2>
            </div>

            <div className="p-5 sm:p-6 space-y-4 text-[#38271C]">
              {activeSlide.paragraphs.length > 0 && (
                <ul className="space-y-2">
                  {activeSlide.paragraphs.map((line, idx) => (
                    <li key={idx} className="flex items-start gap-2 leading-relaxed">
                      <span className="text-[#C84B31] font-bold shrink-0">›</span>
                      <span>{line}</span>
                    </li>
                  ))}
                </ul>
              )}

              {activeSlide.tables.map((tbl, tIdx) => (
                <div key={tIdx} className="overflow-x-auto border border-[#E6D8C7] rounded-xl">
                  <table className="w-full text-xs border-collapse">
                    <tbody>
                      {tbl.map((row, rIdx) => (
                        <tr key={rIdx} className={rIdx === 0 ? 'bg-[#F8F0E5] font-bold' : 'border-t border-[#E6D8C7]'}>
                          {row.map((cell, cIdx) => (
                            <td key={cIdx} className="px-3 py-1.5 border-r last:border-r-0 border-[#E6D8C7]">
                              {cell}
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ))}

              {activeSlide.imageUrls.length > 0 && (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
                  {activeSlide.imageUrls.map((imgUrl, idx) => (
                    <img
                      key={idx}
                      src={imgUrl}
                      alt={`Slide ${activeSlide.slideNumber} visual ${idx + 1}`}
                      className="w-full max-h-64 object-contain rounded-xl border border-[#E6D8C7] bg-[#FFFDF9]"
                    />
                  ))}
                </div>
              )}

              {activeSlide.paragraphs.length === 0 &&
                activeSlide.tables.length === 0 &&
                activeSlide.imageUrls.length === 0 && (
                  <p className="text-xs text-[#806A56] italic py-4 text-center">
                    This slide uses vector graphics or non-text objects. Switch to Office Viewer online or Download to inspect visually.
                  </p>
                )}

              {activeSlide.notes && (
                <div className="p-3 bg-[#FFF9F1] border border-[#E6D8C7] rounded-xl text-xs text-[#6E5B49]">
                  <span className="text-[10px] font-bold uppercase tracking-wider text-[#806A56] block mb-1">
                    Speaker Notes
                  </span>
                  <p className="whitespace-pre-line leading-relaxed">{activeSlide.notes}</p>
                </div>
              )}
            </div>
          </div>

          {/* Slide Navigation Strip */}
          {totalSlides > 1 && (
            <div className="flex items-center gap-1.5 overflow-x-auto pb-1">
              {parsedState.data.slides.map((s, idx) => (
                <button
                  key={s.slideNumber}
                  type="button"
                  onClick={() => setCurrentSlide(idx + 1)}
                  className={`px-2.5 py-1 rounded-lg text-[11px] font-bold whitespace-nowrap border cursor-pointer transition-colors ${
                    currentSlide === idx + 1
                      ? 'bg-[#493222] text-[#FFF9F1] border-[#493222]'
                      : 'bg-white text-[#806A56] border-[#E6D8C7] hover:text-[#38271C]'
                  }`}
                >
                  Slide {s.slideNumber}
                </button>
              ))}
            </div>
          )}
        </div>
      );
    }

    // 10. Real XLSX Spreadsheet
    if (parsedState.status === 'xlsx') {
      const sheets = parsedState.sheets;
      const activeSheet = sheets[activeSheetIndex] || sheets[0];
      if (!activeSheet) {
        return (
          <div className="w-full max-w-md my-auto p-6 bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl text-center">
            <p className="text-xs text-[#806A56]">No readable worksheets found in this workbook.</p>
          </div>
        );
      }

      return (
        <div className="w-full bg-white rounded-2xl border border-[#E6D8C7] shadow-sm overflow-hidden flex flex-col">
          {sheets.length > 1 && (
            <div className="flex items-center gap-1.5 px-3 py-2 bg-[#F8F0E5] border-b border-[#E6D8C7] overflow-x-auto">
              {sheets.map((sheet, idx) => (
                <button
                  key={`${sheet.name}_${idx}`}
                  type="button"
                  onClick={() => setActiveSheetIndex(idx)}
                  className={`px-3 py-1 rounded-lg text-xs font-bold whitespace-nowrap cursor-pointer transition-colors ${
                    idx === activeSheetIndex
                      ? 'bg-[#493222] text-[#FFF9F1]'
                      : 'bg-white text-[#806A56] border border-[#E6D8C7] hover:text-[#38271C]'
                  }`}
                >
                  {sheet.name}
                </button>
              ))}
            </div>
          )}
          <div className="overflow-auto max-h-[500px]">
            {activeSheet.rows.length === 0 ? (
              <p className="p-6 text-xs text-center text-[#806A56]">This worksheet is empty.</p>
            ) : (
              <table
                style={{ fontSize: `${Math.round((12 * zoomLevel) / 100)}px` }}
                className="w-full border-collapse text-left text-[#38271C]"
              >
                <tbody>
                  {activeSheet.rows.map((row, rIdx) => (
                    <tr
                      key={rIdx}
                      className={
                        rIdx === 0
                          ? 'bg-[#F8F0E5] font-bold sticky top-0'
                          : 'border-t border-[#E6D8C7] hover:bg-[#FFFDF9]'
                      }
                    >
                      <td className="px-2.5 py-1.5 text-[10px] font-mono text-[#806A56] bg-[#FFF9F1] border-r border-[#E6D8C7] w-10 text-right select-none">
                        {rIdx + 1}
                      </td>
                      {row.map((cell, cIdx) => (
                        <td
                          key={cIdx}
                          className="px-3 py-1.5 border-r last:border-r-0 border-[#E6D8C7] whitespace-pre-wrap max-w-[260px]"
                        >
                          {cell}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </div>
      );
    }

    // 11. Real CSV / TSV Table
    if (parsedState.status === 'csv') {
      return (
        <div className="w-full bg-white rounded-2xl border border-[#E6D8C7] shadow-sm overflow-hidden flex flex-col">
          <div className="flex items-center justify-between px-4 py-2 bg-[#F8F0E5] border-b border-[#E6D8C7]">
            <span className="text-[11px] font-bold text-[#806A56]">
              {parsedState.rows.length} rows
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setCsvShowRaw((v) => !v)}
                className="px-2.5 py-1 rounded-lg bg-white border border-[#D8C7B4] text-[11px] font-semibold text-[#493222] cursor-pointer"
              >
                {csvShowRaw ? 'Table View' : 'Raw Text'}
              </button>
              <button
                type="button"
                onClick={() => handleCopyText(parsedState.rawText)}
                className="px-2.5 py-1 rounded-lg bg-white border border-[#D8C7B4] text-[11px] font-semibold text-[#493222] inline-flex items-center gap-1 cursor-pointer"
              >
                {copiedText ? <Check className="w-3 h-3 text-[#668064]" /> : <Copy className="w-3 h-3" />}
                <span>{copiedText ? 'Copied' : 'Copy'}</span>
              </button>
            </div>
          </div>

          <div className="overflow-auto max-h-[490px]">
            {csvShowRaw ? (
              <pre
                style={{ fontSize: `${Math.round((12 * zoomLevel) / 100)}px` }}
                className="p-4 font-mono text-[#38271C] whitespace-pre-wrap break-words"
              >
                {parsedState.rawText}
              </pre>
            ) : (
              <table
                style={{ fontSize: `${Math.round((12 * zoomLevel) / 100)}px` }}
                className="w-full border-collapse text-left text-[#38271C]"
              >
                <tbody>
                  {parsedState.rows.map((row, rIdx) => (
                    <tr
                      key={rIdx}
                      className={
                        rIdx === 0
                          ? 'bg-[#F8F0E5] font-bold sticky top-0'
                          : 'border-t border-[#E6D8C7] hover:bg-[#FFFDF9]'
                      }
                    >
                      {row.map((cell, cIdx) => (
                        <td
                          key={cIdx}
                          className="px-3 py-1.5 border-r last:border-r-0 border-[#E6D8C7] whitespace-pre-wrap"
                        >
                          {cell}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </div>
      );
    }

    // 12. Real Plain Text / Markdown / Code / JSON / SQL / HTML Source
    if (parsedState.status === 'text') {
      return (
        <div className="w-full max-w-3xl bg-white rounded-2xl border border-[#E6D8C7] shadow-sm overflow-hidden flex flex-col">
          <div className="flex items-center justify-between px-4 py-2 bg-[#F8F0E5] border-b border-[#E6D8C7]">
            <span className="text-[11px] font-bold text-[#806A56] tabular-nums">
              {formatInfo.badgeLabel} · {parsedState.lineCount} lines
            </span>
            <button
              type="button"
              onClick={() => handleCopyText(parsedState.text)}
              className="px-2.5 py-1 rounded-lg bg-white border border-[#D8C7B4] text-[11px] font-semibold text-[#493222] inline-flex items-center gap-1 cursor-pointer"
            >
              {copiedText ? <Check className="w-3 h-3 text-[#668064]" /> : <Copy className="w-3 h-3" />}
              <span>{copiedText ? 'Copied' : 'Copy Content'}</span>
            </button>
          </div>
          <pre
            style={{ fontSize: `${Math.round((12.5 * zoomLevel) / 100)}px` }}
            className="p-4 sm:p-5 font-mono text-[#38271C] whitespace-pre-wrap break-words overflow-auto max-h-[500px] leading-relaxed"
          >
            {parsedState.text || '(Empty file)'}
          </pre>
        </div>
      );
    }

    // 13. Real OpenDocument (.odt, .ods, .odp)
    if (parsedState.status === 'opendoc') {
      return (
        <div
          style={{ fontSize: `${Math.round((14 * zoomLevel) / 100)}px` }}
          className="w-full max-w-2xl bg-white rounded-2xl shadow-sm border border-[#E6D8C7] p-6 space-y-3 text-[#38271C]"
        >
          {parsedState.data.paragraphs.length > 0 ? (
            parsedState.data.paragraphs.map((p, idx) => (
              <p key={idx} className="leading-relaxed">
                {p}
              </p>
            ))
          ) : (
            <p className="text-xs text-[#806A56] text-center py-6">
              No text paragraphs extracted. Download this OpenDocument file to open it locally.
            </p>
          )}
        </div>
      );
    }

    // 14. Real ZIP Archive File Tree
    if (parsedState.status === 'zip') {
      const filesOnly = parsedState.entries.filter((e) => !e.isDir);
      return (
        <div className="w-full max-w-2xl bg-white rounded-2xl border border-[#E6D8C7] shadow-sm overflow-hidden">
          <div className="px-4 py-2.5 bg-[#F8F0E5] border-b border-[#E6D8C7] flex items-center justify-between">
            <span className="text-xs font-bold text-[#38271C] flex items-center gap-1.5">
              <FolderOpen className="w-4 h-4 text-[#493222]" />
              <span>Archive Contents ({filesOnly.length} files)</span>
            </span>
          </div>
          <div className="max-h-[460px] overflow-y-auto divide-y divide-[#F3E9DD]">
            {filesOnly.length === 0 ? (
              <p className="p-6 text-xs text-center text-[#806A56]">Empty ZIP archive.</p>
            ) : (
              filesOnly.map((entry) => (
                <div
                  key={entry.path}
                  className="px-4 py-2 flex items-center justify-between gap-3 text-xs"
                >
                  <span className="font-mono text-[#38271C] truncate">{entry.path}</span>
                  <span className="text-[11px] text-[#806A56] tabular-nums shrink-0">
                    {formatBytesCompact(entry.uncompressedSize)}
                  </span>
                </div>
              ))
            )}
          </div>
        </div>
      );
    }

    // 15. Other binary / archive formats (.rar, .7z, custom academic binaries)
    return (
      <div className="w-full max-w-md my-auto p-6 bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl text-center space-y-3">
        <div className={`w-12 h-12 mx-auto rounded-2xl border flex items-center justify-center ${formatInfo.badgeClasses}`}>
          {renderFormatIcon()}
        </div>
        <div>
          <span className="text-[10px] font-bold uppercase tracking-wider text-[#806A56]">
            {formatInfo.categoryLabel} (.{formatInfo.extension.toUpperCase()})
          </span>
          <h4 className="text-sm font-bold text-[#38271C] mt-0.5 break-words">
            {document.fileName || document.title}
          </h4>
        </div>
        <p className="text-xs text-[#806A56] leading-relaxed">
          Browser preview is not available for .{formatInfo.extension} files. Download this document to open it in a compatible application on your device.
        </p>
        <button
          type="button"
          onClick={handleDownload}
          disabled={isDownloading}
          className="px-4 py-2.5 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] text-xs font-bold rounded-xl inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-60"
        >
          {isDownloading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Download className="w-3.5 h-3.5" />}
          <span>Download {formatInfo.badgeLabel} File</span>
        </button>
      </div>
    );
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-5 bg-black/60 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-label={document.title}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="relative w-full max-w-3xl lg:max-w-4xl bg-[#FFF9F1] border border-[#E6D8C7] rounded-2xl shadow-2xl flex flex-col max-h-[92vh] overflow-hidden animate-in zoom-in-95">
        {/* Top Header */}
        <div className="flex items-center justify-between gap-2 p-4 border-b border-[#E6D8C7] bg-[#F8F0E5]">
          <div className="flex items-center gap-2.5 min-w-0">
            <div
              className={`w-9 h-9 rounded-xl font-bold text-[10px] uppercase flex items-center justify-center shrink-0 border ${formatInfo.badgeClasses}`}
            >
              {formatInfo.badgeLabel}
            </div>
            <div className="min-w-0">
              <h3 className="text-xs sm:text-sm font-bold text-[#38271C] line-clamp-1">
                {document.title}
              </h3>
              <p className="text-[11px] text-[#806A56] truncate">
                {document.subjectName} · {cachedBytes > 0 ? formatBytesCompact(cachedBytes) : document.fileSize || 'File'} · {document.category || formatInfo.categoryLabel}
                {isSavedOffline && ' · Available offline'}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            {/* Native vs Office Online Viewer toggle for Office files when online */}
            {canUseOfficeOnline && formatInfo.viewerKind !== 'office_legacy' && (
              <div className="hidden sm:flex items-center p-0.5 bg-[#EFE3D3] rounded-lg border border-[#E6D8C7] text-xs font-semibold mr-1">
                <button
                  type="button"
                  onClick={() => setOfficeEmbedMode('native')}
                  className={`px-2 py-1 rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                    officeEmbedMode === 'native' ? 'bg-[#493222] text-[#FFF9F1]' : 'text-[#806A56] hover:text-[#38271C]'
                  }`}
                >
                  Fast Reader
                </button>
                <button
                  type="button"
                  onClick={() => setOfficeEmbedMode('office')}
                  className={`px-2 py-1 rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                    officeEmbedMode === 'office' ? 'bg-[#493222] text-[#FFF9F1]' : 'text-[#806A56] hover:text-[#38271C]'
                  }`}
                >
                  Office Viewer
                </button>
              </div>
            )}

            {studentUid && document.fileUrl && (
              <button
                type="button"
                onClick={handleToggleSaveOffline}
                disabled={isSavingOffline}
                className={`min-h-[36px] flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-semibold rounded-lg border transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-60 ${
                  isPinnedOffline
                    ? 'bg-[#EAF2E9] border-[#C5DEC3] text-[#446342] hover:bg-[#DDEBD9]'
                    : 'bg-[#FFF9F1] border-[#D8C7B4] text-[#493222] hover:bg-[#EFE3D3]'
                }`}
                title={isPinnedOffline ? 'Remove offline copy' : 'Save file for offline reading'}
              >
                {isSavingOffline ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : isPinnedOffline ? (
                  <Check className="w-3.5 h-3.5 text-[#668064]" />
                ) : (
                  <CloudDownload className="w-3.5 h-3.5" />
                )}
                <span className="hidden sm:inline">
                  {isSavingOffline ? 'Saving...' : isPinnedOffline ? 'Saved Offline' : 'Save Offline'}
                </span>
              </button>
            )}

            <button
              type="button"
              onClick={handleDownload}
              disabled={isDownloading}
              className="min-h-[36px] flex items-center gap-1.5 px-3 py-1.5 bg-[#493222] hover:bg-[#38271C] text-[#FFF9F1] text-xs font-semibold rounded-lg shadow-xs transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-60"
            >
              {isDownloading ? (
                <>
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  <span>Downloading...</span>
                </>
              ) : downloadSuccess ? (
                <>
                  <Check className="w-3.5 h-3.5 text-emerald-400" />
                  <span>Downloaded</span>
                </>
              ) : (
                <>
                  <Download className="w-3.5 h-3.5" />
                  <span>Download</span>
                </>
              )}
            </button>
            <button
              type="button"
              onClick={onClose}
              className="p-1.5 text-[#806A56] hover:text-[#38271C] hover:bg-[#EFE3D3] rounded-lg transition-colors ml-1 cursor-pointer"
              aria-label="Close Preview"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {offlineError && (
          <div className="px-4 py-2 bg-[#FDE8E4] border-b border-[#F5C2B8] text-xs font-medium text-[#C84B31] flex items-center gap-2">
            <WifiOff className="w-3.5 h-3.5 shrink-0" />
            <span>{offlineError}</span>
          </div>
        )}

        {/* Contextual Toolbar: Slide navigation & Zoom */}
        {(isPptxSlidesLoaded || showZoomToolbar) && (
          <div className="flex items-center justify-between px-4 py-2 bg-white border-b border-[#E6D8C7] text-xs text-[#806A56]">
            {isPptxSlidesLoaded ? (
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setCurrentSlide((s) => Math.max(1, s - 1))}
                  disabled={currentSlide <= 1}
                  className="p-1 rounded hover:bg-[#F8F0E5] disabled:opacity-30 cursor-pointer"
                  aria-label="Previous Slide"
                >
                  <ChevronLeft className="w-4 h-4" />
                </button>
                <span className="font-semibold text-[#38271C] tabular-nums">
                  Slide {currentSlide} of {totalSlides}
                </span>
                <button
                  type="button"
                  onClick={() => setCurrentSlide((s) => Math.min(totalSlides, s + 1))}
                  disabled={currentSlide >= totalSlides}
                  className="p-1 rounded hover:bg-[#F8F0E5] disabled:opacity-30 cursor-pointer"
                  aria-label="Next Slide"
                >
                  <ChevronRight className="w-4 h-4" />
                </button>
              </div>
            ) : (
              <div className="flex items-center gap-1.5 text-[11px] font-semibold text-[#493222]">
                {renderFormatIcon()}
                <span>{formatInfo.categoryLabel}</span>
              </div>
            )}

            {showZoomToolbar && (
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setZoomLevel((z) => Math.max(70, z - 15))}
                  className="p-1 rounded hover:bg-[#F8F0E5] cursor-pointer"
                  title="Zoom Out"
                  aria-label="Zoom Out"
                >
                  <ZoomOut className="w-4 h-4" />
                </button>
                <span className="font-mono text-[11px] w-10 text-center tabular-nums">
                  {zoomLevel}%
                </span>
                <button
                  type="button"
                  onClick={() => setZoomLevel((z) => Math.min(160, z + 15))}
                  className="p-1 rounded hover:bg-[#F8F0E5] cursor-pointer"
                  title="Zoom In"
                  aria-label="Zoom In"
                >
                  <ZoomIn className="w-4 h-4" />
                </button>
              </div>
            )}
          </div>
        )}

        {/* Document Viewer Canvas */}
        <div className="flex-1 overflow-y-auto p-4 sm:p-6 bg-[#EBE3D7]/60 flex justify-center">
          {renderViewerBody()}
        </div>

        {/* Modal Bottom Footer Info */}
        <div className="p-3 bg-[#FFF9F1] border-t border-[#E6D8C7] flex items-center justify-between text-xs text-[#806A56]">
          <div className="flex items-center gap-1.5 text-[11px] min-w-0">
            <ShieldCheck className="w-3.5 h-3.5 text-[#668064] shrink-0" />
            <span className="truncate">
              {document.fileName || document.title} · Uploaded {document.uploadDate}
            </span>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="px-3 py-1 bg-[#F8F0E5] hover:bg-[#EFE3D3] text-[#38271C] font-semibold rounded-lg text-xs transition-colors cursor-pointer shrink-0"
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
};
