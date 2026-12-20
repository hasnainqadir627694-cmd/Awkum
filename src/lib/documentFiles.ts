export const MAX_DOCUMENT_UPLOAD_BYTES = 15 * 1024 * 1024; // 15 MB

export const BLOCKED_EXECUTABLE_EXTENSIONS = new Set([
  'exe',
  'bat',
  'cmd',
  'com',
  'msi',
  'msp',
  'scr',
  'pif',
  'vbs',
  'vbe',
  'vba',
  'ps1',
  'psm1',
  'psd1',
  'sh',
  'bash',
  'zsh',
  'csh',
  'ksh',
  'dll',
  'sys',
  'drv',
  'ocx',
  'cpl',
  'apk',
  'aab',
  'ipa',
  'deb',
  'rpm',
  'dmg',
  'pkg',
  'iso',
  'img',
  'jar',
  'hta',
  'reg',
  'lnk',
  'wsf',
  'wsh',
  'jse',
  'app',
  'action',
  'command',
  'elf',
  'bin',
]);

export type DocumentViewerKind =
  | 'pdf'
  | 'docx'
  | 'pptx'
  | 'xlsx'
  | 'csv'
  | 'image'
  | 'audio'
  | 'video'
  | 'text'
  | 'zip'
  | 'opendoc'
  | 'office_legacy'
  | 'archive'
  | 'other';

export interface DocumentFormatInfo {
  extension: string;
  badgeLabel: string;
  viewerKind: DocumentViewerKind;
  mimeType: string;
  categoryLabel: string;
  badgeClasses: string;
  supportsOfflinePreview: boolean;
  supportsOfficeOnline: boolean;
}

const MIME_BY_EXTENSION: Record<string, string> = {
  pdf: 'application/pdf',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  xlsm: 'application/vnd.ms-excel.sheet.macroEnabled.12',
  odt: 'application/vnd.oasis.opendocument.text',
  ods: 'application/vnd.oasis.opendocument.spreadsheet',
  odp: 'application/vnd.oasis.opendocument.presentation',
  rtf: 'application/rtf',
  csv: 'text/csv',
  tsv: 'text/tab-separated-values',
  txt: 'text/plain',
  md: 'text/markdown',
  markdown: 'text/markdown',
  json: 'application/json',
  xml: 'application/xml',
  yaml: 'text/yaml',
  yml: 'text/yaml',
  html: 'text/html',
  htm: 'text/html',
  css: 'text/css',
  js: 'text/javascript',
  mjs: 'text/javascript',
  jsx: 'text/javascript',
  ts: 'text/typescript',
  tsx: 'text/typescript',
  py: 'text/x-python',
  c: 'text/x-c',
  cpp: 'text/x-c++src',
  cc: 'text/x-c++src',
  cxx: 'text/x-c++src',
  h: 'text/x-c',
  hpp: 'text/x-c++hdr',
  cs: 'text/plain',
  java: 'text/x-java-source',
  sql: 'application/sql',
  tex: 'application/x-tex',
  bib: 'text/plain',
  log: 'text/plain',
  ini: 'text/plain',
  cfg: 'text/plain',
  conf: 'text/plain',
  r: 'text/plain',
  m: 'text/plain',
  go: 'text/plain',
  rs: 'text/plain',
  php: 'text/plain',
  rb: 'text/plain',
  kt: 'text/plain',
  swift: 'text/plain',
  dart: 'text/plain',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  bmp: 'image/bmp',
  svg: 'image/svg+xml',
  avif: 'image/avif',
  ico: 'image/x-icon',
  tif: 'image/tiff',
  tiff: 'image/tiff',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  flac: 'audio/flac',
  opus: 'audio/opus',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  m4v: 'video/mp4',
  ogv: 'video/ogg',
  zip: 'application/zip',
  rar: 'application/vnd.rar',
  '7z': 'application/x-7z-compressed',
  tar: 'application/x-tar',
  gz: 'application/gzip',
};

const EXTENSION_BY_MIME: Record<string, string> = {
  'application/pdf': 'pdf',
  'application/msword': 'doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.ms-powerpoint': 'ppt',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  'application/vnd.ms-excel': 'xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.oasis.opendocument.text': 'odt',
  'application/vnd.oasis.opendocument.spreadsheet': 'ods',
  'application/vnd.oasis.opendocument.presentation': 'odp',
  'application/rtf': 'rtf',
  'text/rtf': 'rtf',
  'text/csv': 'csv',
  'text/tab-separated-values': 'tsv',
  'text/plain': 'txt',
  'text/markdown': 'md',
  'application/json': 'json',
  'application/xml': 'xml',
  'text/xml': 'xml',
  'text/html': 'html',
  'text/css': 'css',
  'text/javascript': 'js',
  'application/javascript': 'js',
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/bmp': 'bmp',
  'image/svg+xml': 'svg',
  'image/avif': 'avif',
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/wav': 'wav',
  'audio/wave': 'wav',
  'audio/x-wav': 'wav',
  'audio/ogg': 'ogg',
  'audio/mp4': 'm4a',
  'audio/aac': 'aac',
  'audio/flac': 'flac',
  'audio/webm': 'webm',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
  'video/ogg': 'ogv',
  'application/zip': 'zip',
  'application/x-zip-compressed': 'zip',
  'application/vnd.rar': 'rar',
  'application/x-rar-compressed': 'rar',
  'application/x-7z-compressed': '7z',
  'application/gzip': 'gz',
};

const TEXT_CODE_EXTENSIONS = new Set([
  'txt',
  'md',
  'markdown',
  'json',
  'xml',
  'yaml',
  'yml',
  'log',
  'ini',
  'cfg',
  'conf',
  'env',
  'tex',
  'bib',
  'rtf',
  'py',
  'c',
  'cpp',
  'cc',
  'cxx',
  'h',
  'hpp',
  'cs',
  'java',
  'js',
  'mjs',
  'jsx',
  'ts',
  'tsx',
  'css',
  'scss',
  'less',
  'html',
  'htm',
  'sql',
  'r',
  'm',
  'go',
  'rs',
  'php',
  'rb',
  'kt',
  'swift',
  'dart',
  'ipynb',
  'toml',
  'gitignore',
]);

const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'svg', 'ico', 'avif', 'tif', 'tiff']);
const AUDIO_EXTENSIONS = new Set(['mp3', 'wav', 'ogg', 'm4a', 'aac', 'flac', 'opus']);
const VIDEO_EXTENSIONS = new Set(['mp4', 'webm', 'mov', 'm4v', 'ogv']);
const ARCHIVE_EXTENSIONS = new Set(['rar', '7z', 'tar', 'gz', 'bz2', 'xz']);
const OPENDOC_EXTENSIONS = new Set(['odt', 'ods', 'odp']);

export function extractExtensionFromPath(rawPath?: string | null): string {
  const clean = String(rawPath || '').trim().split('?')[0].split('#')[0];
  if (!clean) return '';
  const base = clean.split('/').pop() || clean;
  const dotIdx = base.lastIndexOf('.');
  if (dotIdx <= 0 || dotIdx === base.length - 1) return '';
  const ext = base.slice(dotIdx + 1).toLowerCase().replace(/[^a-z0-9]/g, '');
  return ext.length <= 12 ? ext : '';
}

export function extractFileExtension(input: {
  fileName?: string | null;
  fileType?: string | null;
  mimeType?: string | null;
  fileUrl?: string | null;
}): string {
  const fromName = extractExtensionFromPath(input.fileName);
  if (fromName) return fromName;

  const rawType = String(input.fileType || '').trim().toLowerCase().replace(/^\./, '');
  if (rawType && /^[a-z0-9]{1,12}$/.test(rawType) && rawType !== 'file' && rawType !== 'other') {
    return rawType;
  }

  const cleanMime = String(input.mimeType || '').split(';')[0].trim().toLowerCase();
  if (cleanMime && EXTENSION_BY_MIME[cleanMime]) {
    return EXTENSION_BY_MIME[cleanMime];
  }

  const fromUrl = extractExtensionFromPath(input.fileUrl);
  if (fromUrl) return fromUrl;

  return rawType || '';
}

export function inferMimeTypeFromFileName(
  fileName?: string | null,
  fileType?: string | null,
  fallbackMime?: string | null
): string {
  const cleanFallback = String(fallbackMime || '').split(';')[0].trim().toLowerCase();
  const ext = extractFileExtension({ fileName, fileType, mimeType: cleanFallback });
  if (ext && MIME_BY_EXTENSION[ext]) {
    return MIME_BY_EXTENSION[ext];
  }
  if (cleanFallback && cleanFallback !== 'application/octet-stream') {
    return cleanFallback;
  }
  return 'application/octet-stream';
}

export function inferCloudinaryResourceType(
  mimeType?: string | null,
  fileName?: string | null
): 'image' | 'video' | 'raw' {
  const ext = extractFileExtension({ fileName, mimeType });
  const cleanMime = String(mimeType || '').split(';')[0].trim().toLowerCase();
  if (ext === 'svg' || cleanMime === 'image/svg+xml') {
    return 'raw';
  }
  if (
    IMAGE_EXTENSIONS.has(ext) ||
    cleanMime.startsWith('image/')
  ) {
    return 'image';
  }
  if (
    AUDIO_EXTENSIONS.has(ext) ||
    VIDEO_EXTENSIONS.has(ext) ||
    cleanMime.startsWith('audio/') ||
    cleanMime.startsWith('video/')
  ) {
    return 'video';
  }
  return 'raw';
}

export function classifyDocumentFormat(input: {
  fileName?: string | null;
  fileType?: string | null;
  mimeType?: string | null;
  fileUrl?: string | null;
}): DocumentFormatInfo {
  const ext = extractFileExtension(input) || 'file';
  const mimeType = inferMimeTypeFromFileName(input.fileName, ext, input.mimeType);
  const badgeLabel = ext.toUpperCase().slice(0, 5);

  if (ext === 'pdf' || mimeType === 'application/pdf') {
    return {
      extension: 'pdf',
      badgeLabel: 'PDF',
      viewerKind: 'pdf',
      mimeType: 'application/pdf',
      categoryLabel: 'PDF Document',
      badgeClasses: 'bg-[#FDE8E4] text-[#C84B31] border-[#F5C2B8]',
      supportsOfflinePreview: true,
      supportsOfficeOnline: false,
    };
  }

  if (ext === 'docx') {
    return {
      extension: 'docx',
      badgeLabel: 'DOCX',
      viewerKind: 'docx',
      mimeType,
      categoryLabel: 'Word Document',
      badgeClasses: 'bg-[#E8EEF5] text-[#2C4D75] border-[#C6D5E8]',
      supportsOfflinePreview: true,
      supportsOfficeOnline: true,
    };
  }

  if (ext === 'pptx') {
    return {
      extension: 'pptx',
      badgeLabel: 'PPTX',
      viewerKind: 'pptx',
      mimeType,
      categoryLabel: 'PowerPoint Slides',
      badgeClasses: 'bg-[#FFF3CD] text-[#8F6000] border-[#F7E19C]',
      supportsOfflinePreview: true,
      supportsOfficeOnline: true,
    };
  }

  if (ext === 'xlsx' || ext === 'xlsm') {
    return {
      extension: ext,
      badgeLabel: badgeLabel,
      viewerKind: 'xlsx',
      mimeType,
      categoryLabel: 'Excel Spreadsheet',
      badgeClasses: 'bg-[#EAF2E9] text-[#446342] border-[#C5DEC3]',
      supportsOfflinePreview: true,
      supportsOfficeOnline: true,
    };
  }

  if (ext === 'doc' || ext === 'ppt' || ext === 'xls') {
    return {
      extension: ext,
      badgeLabel: ext.toUpperCase(),
      viewerKind: 'office_legacy',
      mimeType,
      categoryLabel: ext === 'ppt' ? 'PowerPoint (Legacy)' : ext === 'xls' ? 'Excel (Legacy)' : 'Word (Legacy)',
      badgeClasses: 'bg-[#FFF3CD] text-[#8F6000] border-[#F7E19C]',
      supportsOfflinePreview: false,
      supportsOfficeOnline: true,
    };
  }

  if (OPENDOC_EXTENSIONS.has(ext)) {
    return {
      extension: ext,
      badgeLabel: ext.toUpperCase(),
      viewerKind: 'opendoc',
      mimeType,
      categoryLabel: 'OpenDocument File',
      badgeClasses: 'bg-[#E8EEF5] text-[#2C4D75] border-[#C6D5E8]',
      supportsOfflinePreview: true,
      supportsOfficeOnline: false,
    };
  }

  if (ext === 'csv' || ext === 'tsv') {
    return {
      extension: ext,
      badgeLabel: ext.toUpperCase(),
      viewerKind: 'csv',
      mimeType,
      categoryLabel: 'Tabular Dataset',
      badgeClasses: 'bg-[#EAF2E9] text-[#446342] border-[#C5DEC3]',
      supportsOfflinePreview: true,
      supportsOfficeOnline: false,
    };
  }

  if (IMAGE_EXTENSIONS.has(ext) || mimeType.startsWith('image/')) {
    return {
      extension: ext,
      badgeLabel: badgeLabel === 'JPEG' ? 'JPG' : badgeLabel,
      viewerKind: 'image',
      mimeType,
      categoryLabel: 'Image Asset',
      badgeClasses: 'bg-[#EFE3D3] text-[#493222] border-[#D8C7B4]',
      supportsOfflinePreview: true,
      supportsOfficeOnline: false,
    };
  }

  if (AUDIO_EXTENSIONS.has(ext) || mimeType.startsWith('audio/')) {
    return {
      extension: ext,
      badgeLabel,
      viewerKind: 'audio',
      mimeType,
      categoryLabel: 'Audio Lecture',
      badgeClasses: 'bg-[#EFE3D3] text-[#493222] border-[#D8C7B4]',
      supportsOfflinePreview: true,
      supportsOfficeOnline: false,
    };
  }

  if (VIDEO_EXTENSIONS.has(ext) || mimeType.startsWith('video/')) {
    return {
      extension: ext,
      badgeLabel,
      viewerKind: 'video',
      mimeType,
      categoryLabel: 'Video Lecture',
      badgeClasses: 'bg-[#FDE8E4] text-[#C84B31] border-[#F5C2B8]',
      supportsOfflinePreview: true,
      supportsOfficeOnline: false,
    };
  }

  if (ext === 'zip') {
    return {
      extension: 'zip',
      badgeLabel: 'ZIP',
      viewerKind: 'zip',
      mimeType,
      categoryLabel: 'ZIP Archive',
      badgeClasses: 'bg-[#EFE3D3] text-[#493222] border-[#D8C7B4]',
      supportsOfflinePreview: true,
      supportsOfficeOnline: false,
    };
  }

  if (ARCHIVE_EXTENSIONS.has(ext)) {
    return {
      extension: ext,
      badgeLabel,
      viewerKind: 'archive',
      mimeType,
      categoryLabel: 'Compressed Archive',
      badgeClasses: 'bg-[#EFE3D3] text-[#493222] border-[#D8C7B4]',
      supportsOfflinePreview: false,
      supportsOfficeOnline: false,
    };
  }

  if (TEXT_CODE_EXTENSIONS.has(ext) || mimeType.startsWith('text/') || mimeType === 'application/json') {
    return {
      extension: ext,
      badgeLabel,
      viewerKind: 'text',
      mimeType,
      categoryLabel: ext === 'md' || ext === 'markdown' ? 'Markdown Notes' : ext === 'txt' ? 'Text Notes' : 'Source / Data File',
      badgeClasses: 'bg-[#EFE3D3] text-[#493222] border-[#D8C7B4]',
      supportsOfflinePreview: true,
      supportsOfficeOnline: false,
    };
  }

  return {
    extension: ext,
    badgeLabel: badgeLabel || 'FILE',
    viewerKind: 'other',
    mimeType,
    categoryLabel: 'Course File',
    badgeClasses: 'bg-[#EFE3D3] text-[#493222] border-[#D8C7B4]',
    supportsOfflinePreview: false,
    supportsOfficeOnline: false,
  };
}

export function buildDownloadFilename(
  title?: string | null,
  fileName?: string | null,
  fileType?: string | null,
  fileUrl?: string | null
): string {
  const cleanFileName = String(fileName || '').trim().replace(/[/\\:*?"<>|\r\n]+/g, '_');
  if (cleanFileName && extractExtensionFromPath(cleanFileName)) {
    return cleanFileName;
  }
  const cleanTitle = (cleanFileName || String(title || 'AWKUM_Document').trim())
    .replace(/[/\\:*?"<>|\r\n]+/g, '_') || 'AWKUM_Document';
  const ext = extractFileExtension({ fileName, fileType, fileUrl }) || 'pdf';
  if (cleanTitle.toLowerCase().endsWith(`.${ext}`)) {
    return cleanTitle;
  }
  return `${cleanTitle}.${ext}`;
}

export function isBlockedExecutableFile(fileName?: string | null): boolean {
  const ext = extractExtensionFromPath(fileName);
  return Boolean(ext && BLOCKED_EXECUTABLE_EXTENSIONS.has(ext));
}

export function isTextCodeExtension(ext: string): boolean {
  return TEXT_CODE_EXTENSIONS.has(ext.toLowerCase());
}

export function getExtensionFromMime(mimeType?: string | null): string {
  const cleanMime = String(mimeType || '').split(';')[0].trim().toLowerCase();
  return (cleanMime && EXTENSION_BY_MIME[cleanMime]) || '';
}

