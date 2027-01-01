import {
  buildDownloadFilename,
  inferMimeTypeFromFileName,
} from './documentFiles';
import { resolveOfflineNoteBlobUrl, saveNoteForOfflineInSW } from './offlineCacheService';

export async function downloadDocumentFile(params: {
  fileUrl?: string | null;
  fileName?: string | null;
  fileType?: string | null;
  title?: string | null;
  docId?: string | null;
  studentUid?: string | null;
  isOffline?: boolean;
  subjectId?: string;
  subjectName?: string;
  pinnedOffline?: boolean;
  onOfflineCached?: () => void;
}): Promise<{ ok: boolean; error?: string }> {
  const filename = buildDownloadFilename(
    params.title,
    params.fileName,
    params.fileType,
    params.fileUrl
  );

  let blobUrl = '';
  let revokeAfter: (() => void) | null = null;

  try {
    if (params.studentUid && params.docId) {
      const cached = await resolveOfflineNoteBlobUrl(params.studentUid, params.docId).catch(() => null);
      if (cached) {
        blobUrl = cached.objectUrl;
        revokeAfter = cached.revoke;
      }
    }

    if (!blobUrl && !params.isOffline && params.fileUrl) {
      if (params.fileUrl.startsWith('blob:') || params.fileUrl.startsWith('data:')) {
        blobUrl = params.fileUrl;
      } else {
        try {
          const response = await fetch(params.fileUrl, { mode: 'cors', credentials: 'omit' });
          if (response.ok) {
            const rawBlob = await response.blob();
            const mime = inferMimeTypeFromFileName(filename, params.fileType, rawBlob.type);
            const typedBlob = rawBlob.type === mime ? rawBlob : new Blob([rawBlob], { type: mime });
            blobUrl = URL.createObjectURL(typedBlob);
            revokeAfter = () => {
              try {
                URL.revokeObjectURL(blobUrl);
              } catch {}
            };
          }
        } catch {
          blobUrl = '';
        }

        if (params.studentUid && params.docId) {
          void saveNoteForOfflineInSW({
            uid: params.studentUid,
            docId: params.docId,
            fileUrl: params.fileUrl,
            fileName: filename,
            fileType: params.fileType || undefined,
            subjectId: params.subjectId,
            subjectName: params.subjectName,
            title: params.title || filename,
            sourceType: 'document',
            pinnedOffline: params.pinnedOffline,
          })
            .then((res) => {
              if (res?.record) params.onOfflineCached?.();
            })
            .catch(() => {});
        }
      }
    }

    if (!blobUrl) {
      if (!params.isOffline && params.fileUrl) {
        // Fallback when remote CORS blocks blob fetch
        const a = window.document.createElement('a');
        a.href = params.fileUrl;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        a.download = filename;
        window.document.body.appendChild(a);
        a.click();
        window.document.body.removeChild(a);
        return { ok: true };
      }
      return {
        ok: false,
        error: 'This file is not saved offline yet. Connect to the internet to download it.',
      };
    }

    const a = window.document.createElement('a');
    a.href = blobUrl;
    a.download = filename;
    window.document.body.appendChild(a);
    a.click();
    window.document.body.removeChild(a);
    if (revokeAfter) {
      setTimeout(revokeAfter, 1500);
    }
    return { ok: true };
  } catch (err: any) {
    if (revokeAfter) revokeAfter();
    return {
      ok: false,
      error: err?.message || 'Unable to download this document right now.',
    };
  }
}
