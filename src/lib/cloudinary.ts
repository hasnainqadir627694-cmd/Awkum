import { apiFetch as fetch } from './apiFetch';
import { auth } from './firebase';
import {
  MAX_DOCUMENT_UPLOAD_BYTES,
  extractFileExtension,
  inferMimeTypeFromFileName,
  isBlockedExecutableFile,
} from './documentFiles';

export interface CloudinaryUploadResponse {
  url: string;
  secureUrl: string;
  publicId: string;
  format: string;
  mimeType: string;
  bytes: number;
  originalFilename: string;
}

export const CLOUDINARY_CLOUD_NAME = 'ehc1fewm';
const MAX_UPLOAD_BYTES = MAX_DOCUMENT_UPLOAD_BYTES; // 15 MB hard ceiling

/**
 * Converts a browser File/Blob to a base64 Data URL
 */
export function fileToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = (error) => reject(error);
    reader.readAsDataURL(file);
  });
}

/**
 * Uploads any student or teacher document, slide deck, spreadsheet, text/code, PDF, audio, video, or image
 * directly to Cloudinary through our authenticated server-side proxy (/api/upload).
 * Fails explicitly when upload cannot be completed so broken local blob: URLs
 * are never persisted to Firestore.
 */
export async function uploadToCloudinary(
  file: File,
  folder = 'awkum_classhub/submissions'
): Promise<CloudinaryUploadResponse> {
  if (!file) {
    throw new Error('Please choose a valid file before uploading.');
  }
  if (isBlockedExecutableFile(file.name)) {
    throw new Error('Executable or script installer files (.exe, .bat, .sh, .msi, .apk, etc.) cannot be uploaded for security reasons.');
  }
  if (file.size === 0) {
    throw new Error('Selected file is empty (0 bytes). Please choose a valid file.');
  }
  if (file.size > MAX_UPLOAD_BYTES) {
    throw new Error('File exceeds the 15 MB maximum upload limit.');
  }

  const currentUser = auth?.currentUser;
  if (!currentUser) {
    throw new Error('You must be signed in to upload files.');
  }

  const idToken = await currentUser.getIdToken();
  const dataUrl = await fileToDataUrl(file);

  const response = await fetch('/api/upload', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${idToken}`,
    },
    body: JSON.stringify({
      fileData: dataUrl,
      fileName: file.name,
      folder,
    }),
  });

  if (!response.ok) {
    const errorData = await response.json().catch(() => ({}));
    throw new Error(
      errorData?.error || `File upload failed (HTTP ${response.status}). Please retry.`
    );
  }

  const data = await response.json();
  if (!data?.secureUrl && !data?.url) {
    throw new Error('Upload service did not return a valid file URL. Please retry.');
  }

  const ext = extractFileExtension({
    fileName: file.name,
    fileType: data.format,
    mimeType: data.mimeType || file.type,
    fileUrl: data.secureUrl || data.url,
  });

  return {
    url: data.url || data.secureUrl,
    secureUrl: data.secureUrl || data.url,
    publicId: data.publicId,
    format: data.format || ext || '',
    mimeType: data.mimeType || inferMimeTypeFromFileName(file.name, ext, file.type),
    bytes: data.bytes || file.size,
    originalFilename: data.originalFilename || file.name,
  };
}

