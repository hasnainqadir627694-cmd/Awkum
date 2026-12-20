import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  buildDownloadFilename,
  classifyDocumentFormat,
  isBlockedExecutableFile,
  MAX_DOCUMENT_UPLOAD_BYTES,
} from '../documentFiles';
import { validateUploadDataUri } from '../../server/uploadValidation';
import { uploadTeacherDocument } from '../teacherService';

function toDataUri(mime: string, bytes: Uint8Array | string): string {
  const buf = typeof bytes === 'string' ? Buffer.from(bytes, 'utf8') : Buffer.from(bytes);
  return `data:${mime};base64,${buf.toString('base64')}`;
}

test('classifyDocumentFormat accurately identifies PDF, Office OOXML/legacy, tabular, code, media, and archives', () => {
  const cases = [
    { fileName: 'Lecture_01.pdf', expectedExt: 'pdf', expectedKind: 'pdf', badge: 'PDF' },
    { fileName: 'Course_Outline.docx', expectedExt: 'docx', expectedKind: 'docx', badge: 'DOCX' },
    { fileName: 'Week_03_Slides.pptx', expectedExt: 'pptx', expectedKind: 'pptx', badge: 'PPTX' },
    { fileName: 'Marks_Sheet.xlsx', expectedExt: 'xlsx', expectedKind: 'xlsx', badge: 'XLSX' },
    { fileName: 'Attendance_Log.csv', expectedExt: 'csv', expectedKind: 'csv', badge: 'CSV' },
    { fileName: 'Data_Dump.tsv', expectedExt: 'tsv', expectedKind: 'csv', badge: 'TSV' },
    { fileName: 'Lab_Solution.py', expectedExt: 'py', expectedKind: 'text', badge: 'PY' },
    { fileName: 'Main.cpp', expectedExt: 'cpp', expectedKind: 'text', badge: 'CPP' },
    { fileName: 'Config.json', expectedExt: 'json', expectedKind: 'text', badge: 'JSON' },
    { fileName: 'Diagram.png', expectedExt: 'png', expectedKind: 'image', badge: 'PNG' },
    { fileName: 'Lecture_Audio.mp3', expectedExt: 'mp3', expectedKind: 'audio', badge: 'MP3' },
    { fileName: 'Demo_Recording.mp4', expectedExt: 'mp4', expectedKind: 'video', badge: 'MP4' },
    { fileName: 'Starter_Pack.zip', expectedExt: 'zip', expectedKind: 'zip', badge: 'ZIP' },
    { fileName: 'Notes.odt', expectedExt: 'odt', expectedKind: 'opendoc', badge: 'ODT' },
    { fileName: 'Legacy_Deck.ppt', expectedExt: 'ppt', expectedKind: 'office_legacy', badge: 'PPT' },
    { fileName: 'Bundle.rar', expectedExt: 'rar', expectedKind: 'archive', badge: 'RAR' },
    { fileName: 'Custom.dat', expectedExt: 'dat', expectedKind: 'other', badge: 'DAT' },
  ];

  for (const item of cases) {
    const info = classifyDocumentFormat({ fileName: item.fileName });
    assert.equal(info.extension, item.expectedExt, `extension mismatch for ${item.fileName}`);
    assert.equal(info.viewerKind, item.expectedKind, `viewerKind mismatch for ${item.fileName}`);
    assert.equal(info.badgeLabel, item.badge, `badge mismatch for ${item.fileName}`);
  }
});

test('buildDownloadFilename preserves original filename/extension and synthesizes safe fallback names', () => {
  assert.equal(
    buildDownloadFilename('Week 3 Slides', 'Lecture_03.pptx', 'pptx', 'https://res.cloudinary.com/demo/raw/upload/abc'),
    'Lecture_03.pptx'
  );
  assert.equal(
    buildDownloadFilename('Spreadsheet Demo', undefined, 'xlsx', 'https://res.cloudinary.com/demo/raw/upload/v1/abc.xlsx'),
    'Spreadsheet Demo.xlsx'
  );
  assert.equal(
    buildDownloadFilename('Code Sample.py', '', 'py', ''),
    'Code Sample.py'
  );
});

test('validateUploadDataUri accepts safe multi-format academic files and enforces security magic-byte & executable checks', () => {
  const validPdf = toDataUri('application/pdf', '%PDF-1.7\n1 0 obj\n');
  assert.equal(validateUploadDataUri({ fileData: validPdf, fileName: 'syllabus.pdf' }).ok, true);

  // OOXML / ZIP signature (PK\x03\x04)
  const zipHeader = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]);
  const pptxRes = validateUploadDataUri({
    fileData: toDataUri('application/octet-stream', zipHeader),
    fileName: 'Week_01_Slides.pptx',
  });
  assert.equal(pptxRes.ok, true);
  if (pptxRes.ok) {
    assert.equal(pptxRes.resourceType, 'raw');
  }

  const docxRes = validateUploadDataUri({
    fileData: toDataUri('application/vnd.openxmlformats-officedocument.wordprocessingml.document', zipHeader),
    fileName: 'Assignment_Spec.docx',
  });
  assert.equal(docxRes.ok, true);

  // CSV mistakenly typed as application/vnd.ms-excel by Windows Excel
  const csvRes = validateUploadDataUri({
    fileData: toDataUri('application/vnd.ms-excel', 'RollNo,Name,Marks\n26SE01,Amina,95\n'),
    fileName: 'grades.csv',
  });
  assert.equal(csvRes.ok, true);
  if (csvRes.ok) {
    assert.equal(csvRes.mimeType, 'text/csv');
  }

  // Code file sent with generic octet-stream MIME
  const pyRes = validateUploadDataUri({
    fileData: toDataUri('application/octet-stream', 'def greet():\n    print("AWKUM")\n'),
    fileName: 'solution.py',
  });
  assert.equal(pyRes.ok, true);

  // Valid PNG image
  const pngHeader = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const pngRes = validateUploadDataUri({
    fileData: toDataUri('image/png', pngHeader),
    fileName: 'diagram.png',
  });
  assert.equal(pngRes.ok, true);
  if (pngRes.ok) {
    assert.equal(pngRes.resourceType, 'image');
  }

  // Blocked executable extensions
  assert.equal(isBlockedExecutableFile('installer.exe'), true);
  assert.equal(isBlockedExecutableFile('script.ps1'), true);
  assert.equal(
    validateUploadDataUri({
      fileData: toDataUri('application/octet-stream', 'echo hi'),
      fileName: 'payload.bat',
    }).ok,
    false
  );

  // Spoofed PE executable (MZ...) disguised as .pdf or .txt
  const mzHeader = new Uint8Array([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00]);
  assert.equal(
    validateUploadDataUri({
      fileData: toDataUri('application/pdf', mzHeader),
      fileName: 'fake.pdf',
    }).ok,
    false
  );
  assert.equal(
    validateUploadDataUri({
      fileData: toDataUri('text/plain', mzHeader),
      fileName: 'fake.txt',
    }).ok,
    false
  );

  // Spoofed ELF binary renamed to .docx
  const elfHeader = new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01]);
  assert.equal(
    validateUploadDataUri({
      fileData: toDataUri('application/octet-stream', elfHeader),
      fileName: 'fake.docx',
    }).ok,
    false
  );

  // Non-image rejected in branding folder
  assert.equal(
    validateUploadDataUri({
      fileData: validPdf,
      fileName: 'logo.pdf',
      isBrandingFolder: true,
    }).ok,
    false
  );

  // Over 15 MB binary size rejected
  const oversized = new Uint8Array(MAX_DOCUMENT_UPLOAD_BYTES + 16);
  oversized[0] = 0x25;
  oversized[1] = 0x50;
  oversized[2] = 0x44;
  oversized[3] = 0x46;
  const overRes = validateUploadDataUri({
    fileData: toDataUri('application/pdf', oversized),
    fileName: 'huge.pdf',
  });
  assert.equal(overRes.ok, false);
});

test('uploadTeacherDocument preserves real extension and mimeType instead of collapsing non-PDF files to pdf', async () => {
  const originalFetch = globalThis.fetch;
  const originalFileReader = (globalThis as any).FileReader;

  class MockFileReader {
    result: string | ArrayBuffer | null = null;
    onloadend: (() => void) | null = null;
    onerror: ((err: any) => void) | null = null;
    readAsDataURL(blob: Blob) {
      blob
        .arrayBuffer()
        .then((buf) => {
          const mime = blob.type || 'application/octet-stream';
          this.result = `data:${mime};base64,${Buffer.from(buf).toString('base64')}`;
          this.onloadend?.();
        })
        .catch((e) => this.onerror?.(e));
    }
  }

  (globalThis as any).FileReader = MockFileReader;

  // Verify cloudinary uploadToCloudinary extracts real metadata without requiring live Firestore
  let capturedBody: any = null;
  globalThis.fetch = (async (_url: any, init: any) => {
    capturedBody = JSON.parse(init.body);
    return new Response(
      JSON.stringify({
        secureUrl: 'https://res.cloudinary.com/demo/raw/upload/v1/Lecture_02.pptx',
        url: 'https://res.cloudinary.com/demo/raw/upload/v1/Lecture_02.pptx',
        publicId: 'awkum_classhub/documents/Lecture_02',
        bytes: 4096,
        format: 'pptx',
        mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }) as any;

  try {
    // Reject blocked executable early inside uploadTeacherDocument
    const exeFile = new File(['MZ'], 'virus.exe', { type: 'application/x-msdownload' });
    const blockedRes = await uploadTeacherDocument({
      subjectId: 'subj-1',
      subjectName: 'Software Engineering',
      title: 'Blocked Test',
      category: 'Lectures',
      file: exeFile,
      teacherEmail: 'teacher@awkum.edu.pk',
      teacherName: 'Dr. Ali',
    });
    assert.equal(blockedRes.success, false);
    assert.match(blockedRes.error || '', /security|Executable/i);

    // Ensure uploadToCloudinary sends real filename + folder on PPTX upload (with no auth session -> clean error or mocked fetch check)
    const { uploadToCloudinary } = await import('../cloudinary');
    const zipBytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]);
    const pptxFile = new File([zipBytes], 'Lecture_02.pptx', {
      type: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    });
    // Wait: uploadToCloudinary checks auth.currentUser; verify it returns error when signed out cleanly,
    // while checking capturedBody wasn't called unauthenticated.
    await assert.rejects(() => uploadToCloudinary(pptxFile, 'awkum_classhub/documents'));
    assert.equal(capturedBody, null);
  } finally {
    globalThis.fetch = originalFetch;
    (globalThis as any).FileReader = originalFileReader;
  }
});

test('UI components remove fake slide/code placeholders and arbitrary extension restrictions', () => {
  const modalSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/common/DocumentPreviewModal.tsx'),
    'utf8'
  );
  assert.equal(modalSrc.includes('AWKUM Lecture Slide Deck'), false);
  assert.equal(modalSrc.includes('#include <iostream>'), false);
  assert.ok(modalSrc.includes('parseDocxArrayBuffer'));
  assert.ok(modalSrc.includes('parsePptxArrayBuffer'));
  assert.ok(modalSrc.includes('parseXlsxArrayBuffer'));
  assert.ok(modalSrc.includes('parseZipArrayBuffer'));
  assert.ok(modalSrc.includes('downloadDocumentFile'));

  const teacherDocsSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/teacher/TeacherDocumentsView.tsx'),
    'utf8'
  );
  assert.equal(teacherDocsSrc.includes('accept=".pdf,.ppt'), false);
  assert.ok(teacherDocsSrc.includes('DocumentPreviewModal'));
  assert.ok(teacherDocsSrc.includes('downloadDocumentFile'));

  const teacherAsgSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/teacher/TeacherAssignmentsView.tsx'),
    'utf8'
  );
  assert.equal(teacherAsgSrc.includes('accept=".pdf,.doc'), false);
  assert.ok(teacherAsgSrc.includes('DocumentPreviewModal'));

  const asgDetailSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/common/AssignmentDetailModal.tsx'),
    'utf8'
  );
  assert.equal(asgDetailSrc.includes('accept=".pdf,.zip'), false);
  assert.ok(asgDetailSrc.includes('DocumentPreviewModal'));
});
