import {
  MAX_DOCUMENT_UPLOAD_BYTES,
  extractExtensionFromPath,
  getExtensionFromMime,
  inferCloudinaryResourceType,
  inferMimeTypeFromFileName,
  isBlockedExecutableFile,
  isTextCodeExtension,
} from '../lib/documentFiles';

function hasDangerousBinaryHeader(buf: Buffer): boolean {
  if (buf.length < 4) return false;
  // Windows PE/MZ executable (.exe, .dll, .msi-stub)
  if (buf[0] === 0x4d && buf[1] === 0x5a) return true;
  // Linux ELF binary
  if (buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46) return true;
  // macOS Mach-O binaries
  if (
    (buf[0] === 0xcf && buf[1] === 0xfa && buf[2] === 0xed && buf[3] === 0xfe) ||
    (buf[0] === 0xfe && buf[1] === 0xed && buf[2] === 0xfa && buf[3] === 0xcf) ||
    (buf[0] === 0xca && buf[1] === 0xfe && buf[2] === 0xba && buf[3] === 0xbe)
  ) {
    return true;
  }
  return false;
}

function validateMagicSignature(
  mimeType: string,
  ext: string,
  sample: Buffer,
  decodedTextPrefix: string
): boolean {
  if (sample.length === 0) return false;
  if (hasDangerousBinaryHeader(sample)) return false;

  if (ext === 'png' || mimeType === 'image/png') {
    return sample.length >= 4 && sample[0] === 0x89 && sample[1] === 0x50 && sample[2] === 0x4e && sample[3] === 0x47;
  }
  if (ext === 'jpg' || ext === 'jpeg' || mimeType === 'image/jpeg' || mimeType === 'image/jpg') {
    return sample.length >= 3 && sample[0] === 0xff && sample[1] === 0xd8 && sample[2] === 0xff;
  }
  if (ext === 'gif' || mimeType === 'image/gif') {
    return sample.length >= 4 && sample[0] === 0x47 && sample[1] === 0x49 && sample[2] === 0x46 && sample[3] === 0x38;
  }
  if (ext === 'webp' || mimeType === 'image/webp') {
    return (
      sample.length >= 12 &&
      decodedTextPrefix.startsWith('RIFF') &&
      decodedTextPrefix.slice(8, 12) === 'WEBP'
    );
  }
  if (ext === 'bmp' || mimeType === 'image/bmp') {
    return sample.length >= 2 && sample[0] === 0x42 && sample[1] === 0x4d;
  }
  if (ext === 'pdf' || mimeType === 'application/pdf') {
    return decodedTextPrefix.startsWith('%PDF');
  }
  if (
    ext === 'docx' ||
    ext === 'pptx' ||
    ext === 'xlsx' ||
    ext === 'xlsm' ||
    ext === 'odt' ||
    ext === 'ods' ||
    ext === 'odp' ||
    ext === 'zip' ||
    mimeType.startsWith('application/vnd.openxmlformats-officedocument.') ||
    mimeType.startsWith('application/vnd.oasis.opendocument.') ||
    mimeType === 'application/zip' ||
    mimeType === 'application/x-zip-compressed'
  ) {
    return (
      sample.length >= 4 &&
      sample[0] === 0x50 &&
      sample[1] === 0x4b &&
      (sample[2] === 0x03 || sample[2] === 0x05 || sample[2] === 0x07)
    );
  }
  if (ext === 'csv' || ext === 'tsv') {
    return !sample.includes(0x00);
  }
  if (
    ext === 'doc' ||
    ext === 'ppt' ||
    ext === 'xls' ||
    mimeType === 'application/msword' ||
    mimeType === 'application/vnd.ms-powerpoint' ||
    mimeType === 'application/vnd.ms-excel'
  ) {
    return sample.length >= 4 && sample[0] === 0xd0 && sample[1] === 0xcf && sample[2] === 0x11 && sample[3] === 0xe0;
  }
  if (ext === 'rtf' || mimeType === 'application/rtf' || mimeType === 'text/rtf') {
    return decodedTextPrefix.startsWith('{\\rtf');
  }
  if (ext === 'rar' || mimeType === 'application/vnd.rar' || mimeType === 'application/x-rar-compressed') {
    return decodedTextPrefix.startsWith('Rar!');
  }
  if (ext === '7z' || mimeType === 'application/x-7z-compressed') {
    return (
      sample.length >= 6 &&
      sample[0] === 0x37 &&
      sample[1] === 0x7a &&
      sample[2] === 0xbc &&
      sample[3] === 0xaf &&
      sample[4] === 0x27 &&
      sample[5] === 0x1c
    );
  }
  if (ext === 'gz' || mimeType === 'application/gzip') {
    return sample.length >= 2 && sample[0] === 0x1f && sample[1] === 0x8b;
  }
  if (ext === 'wav' || mimeType === 'audio/wav' || mimeType === 'audio/x-wav') {
    return decodedTextPrefix.startsWith('RIFF');
  }
  if (ext === 'ogg' || ext === 'ogv' || mimeType === 'audio/ogg' || mimeType === 'video/ogg') {
    return decodedTextPrefix.startsWith('OggS');
  }
  if (ext === 'webm' || mimeType === 'audio/webm' || mimeType === 'video/webm') {
    return sample.length >= 4 && sample[0] === 0x1a && sample[1] === 0x45 && sample[2] === 0xdf && sample[3] === 0xa3;
  }
  if (ext === 'mp3' || mimeType === 'audio/mpeg' || mimeType === 'audio/mp3') {
    return (
      (sample.length >= 3 && sample[0] === 0x49 && sample[1] === 0x44 && sample[2] === 0x33) ||
      (sample.length >= 2 && sample[0] === 0xff && (sample[1] & 0xe0) === 0xe0)
    );
  }
  if (
    ext === 'm4a' ||
    ext === 'mp4' ||
    ext === 'm4v' ||
    ext === 'mov' ||
    mimeType === 'audio/mp4' ||
    mimeType === 'video/mp4' ||
    mimeType === 'video/quicktime'
  ) {
    return (
      sample.length >= 8 &&
      (decodedTextPrefix.slice(4, 8) === 'ftyp' ||
        decodedTextPrefix.slice(4, 8) === 'moov' ||
        decodedTextPrefix.slice(4, 8) === 'wide')
    );
  }
  if (ext === 'svg' || mimeType === 'image/svg+xml') {
    const lower = decodedTextPrefix.toLowerCase();
    return lower.includes('<svg') && !lower.includes('<script');
  }
  if (isTextCodeExtension(ext) || mimeType.startsWith('text/') || mimeType === 'application/json') {
    if (sample.includes(0x00)) return false;
    if (mimeType === 'text/plain' && ext !== 'html' && ext !== 'htm') {
      const lower = decodedTextPrefix.toLowerCase();
      if (lower.includes('<script') || lower.includes('<svg')) return false;
    }
    return true;
  }

  return true;
}

export interface UploadValidationSuccess {
  ok: true;
  normalizedDataUri: string;
  mimeType: string;
  extension: string;
  resourceType: 'image' | 'video' | 'raw';
  byteLength: number;
}

export interface UploadValidationFailure {
  ok: false;
  statusCode: number;
  code: string;
  error: string;
}

export function validateUploadDataUri(params: {
  fileData: string;
  fileName?: string;
  isBrandingFolder?: boolean;
}): UploadValidationSuccess | UploadValidationFailure {
  const { fileData, fileName, isBrandingFolder = false } = params;
  if (typeof fileData !== 'string' || !fileData.startsWith('data:')) {
    return {
      ok: false,
      statusCode: 400,
      code: 'INVALID_DATA_URI',
      error: 'Valid fileData data URI is required.',
    };
  }

  const commaIdx = fileData.indexOf(',');
  if (commaIdx <= 0 || commaIdx > 200) {
    return {
      ok: false,
      statusCode: 400,
      code: 'INVALID_DATA_URI',
      error: 'Malformed base64 data URI.',
    };
  }

  const rawHeader = fileData.slice(0, commaIdx + 1);
  if (!/;base64,$/i.test(rawHeader)) {
    return {
      ok: false,
      statusCode: 400,
      code: 'INVALID_DATA_URI',
      error: 'Base64 data URI encoding is required.',
    };
  }

  const rawMime = rawHeader.slice(5, rawHeader.indexOf(';')).trim().toLowerCase();
  const ext = extractExtensionFromPath(fileName) || getExtensionFromMime(rawMime) || '';

  if (isBlockedExecutableFile(fileName)) {
    return {
      ok: false,
      statusCode: 400,
      code: 'FORBIDDEN_FILE_TYPE',
      error: 'Executable or installer files (.exe, .bat, .sh, .msi, .apk, etc.) are not permitted for security reasons.',
    };
  }

  if (isBrandingFolder) {
    const allowedBrandingMimes = new Set([
      'image/png',
      'image/jpeg',
      'image/jpg',
      'image/webp',
      'image/gif',
      'image/svg+xml',
    ]);
    if (!allowedBrandingMimes.has(rawMime)) {
      return {
        ok: false,
        statusCode: 400,
        code: 'UNSUPPORTED_FILE_TYPE',
        error: 'Branding folders only accept PNG, JPEG, WebP, GIF, or SVG image files.',
      };
    }
  }

  const base64Body = fileData.slice(commaIdx + 1).replace(/\s+/g, '');
  if (!base64Body) {
    return {
      ok: false,
      statusCode: 400,
      code: 'EMPTY_FILE',
      error: 'Uploaded file appears to be empty.',
    };
  }

  const fullBytes = Buffer.from(base64Body, 'base64');
  if (fullBytes.length === 0) {
    return {
      ok: false,
      statusCode: 400,
      code: 'EMPTY_FILE',
      error: 'Uploaded file contains zero readable bytes.',
    };
  }

  if (fullBytes.length > MAX_DOCUMENT_UPLOAD_BYTES) {
    return {
      ok: false,
      statusCode: 413,
      code: 'FILE_TOO_LARGE',
      error: 'File exceeds the 15 MB maximum upload limit.',
    };
  }

  const sample = fullBytes.subarray(0, 256);
  const sampleAscii = sample.toString('utf8');
  const resolvedMime =
    (ext === 'csv' || ext === 'tsv') && rawMime === 'application/vnd.ms-excel'
      ? inferMimeTypeFromFileName(fileName, ext, 'text/csv')
      : rawMime && rawMime !== 'application/octet-stream'
      ? rawMime
      : inferMimeTypeFromFileName(fileName, ext, 'application/octet-stream');

  if (!validateMagicSignature(resolvedMime, ext, sample, sampleAscii)) {
    return {
      ok: false,
      statusCode: 400,
      code: 'INVALID_FILE_SIGNATURE',
      error: 'Uploaded file content does not match its declared file format or contains disallowed binary headers.',
    };
  }

  const safeDataUriMime = rawMime || resolvedMime || 'application/octet-stream';
  const normalizedDataUri = rawMime
    ? fileData
    : `data:${safeDataUriMime};base64,${base64Body}`;

  return {
    ok: true,
    normalizedDataUri,
    mimeType: resolvedMime,
    extension: ext || 'bin',
    resourceType: inferCloudinaryResourceType(resolvedMime, fileName),
    byteLength: fullBytes.length,
  };
}
