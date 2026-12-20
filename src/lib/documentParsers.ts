import DOMPurify from 'dompurify';
import {
  buildDownloadFilename,
  inferMimeTypeFromFileName,
} from './documentFiles';
import { resolveOfflineNoteBlobUrl, saveNoteForOfflineInSW } from './offlineCacheService';

export interface ParsedDocxContent {
  html: string;
  plainText: string;
  warnings: string[];
}

export interface ParsedPptxSlide {
  slideNumber: number;
  title: string;
  paragraphs: string[];
  tables: string[][][];
  notes: string;
  imageUrls: string[];
}

export interface ParsedPptxContent {
  slides: ParsedPptxSlide[];
  revokeUrls: () => void;
}

export interface ParsedXlsxSheet {
  name: string;
  rows: string[][];
}

export interface ParsedZipEntry {
  path: string;
  isDir: boolean;
  uncompressedSize: number;
  compressedSize: number;
}

export interface ParsedOpenDocContent {
  paragraphs: string[];
}

function getElementsByLocalName(root: Document | Element, localName: string): Element[] {
  const result: Element[] = [];
  const all = root.getElementsByTagName('*');
  for (let i = 0; i < all.length; i += 1) {
    const el = all[i];
    const name = el.localName || el.nodeName.split(':').pop() || '';
    if (name === localName) {
      result.push(el);
    }
  }
  return result;
}

function parseXml(xmlText: string): Document {
  const parser = new DOMParser();
  return parser.parseFromString(xmlText, 'application/xml');
}

function normalizeSlidePathsFromZip(allPaths: string[]): string[] {
  const slideRegex = /^ppt\/slides\/slide(\d+)\.xml$/i;
  return allPaths
    .filter((p) => slideRegex.test(p))
    .sort((a, b) => {
      const numA = Number(slideRegex.exec(a)?.[1] || 0);
      const numB = Number(slideRegex.exec(b)?.[1] || 0);
      return numA - numB;
    });
}

function resolveRelativeZipPath(baseDir: string, target: string): string {
  const cleanTarget = target.replace(/^\/+/, '');
  if (!cleanTarget.startsWith('../')) {
    return baseDir ? `${baseDir}/${cleanTarget}` : cleanTarget;
  }
  const baseParts = baseDir ? baseDir.split('/').filter(Boolean) : [];
  const targetParts = cleanTarget.split('/').filter(Boolean);
  for (const part of targetParts) {
    if (part === '..') {
      baseParts.pop();
    } else if (part !== '.') {
      baseParts.push(part);
    }
  }
  return baseParts.join('/');
}

export async function parseDocxArrayBuffer(buffer: ArrayBuffer): Promise<ParsedDocxContent> {
  const mammothModule = await import('mammoth/mammoth.browser');
  const mammoth = (mammothModule as any).default || mammothModule;
  const result = await mammoth.convertToHtml({ arrayBuffer: buffer });
  const rawHtml = String(result?.value || '');
  const sanitizedHtml = DOMPurify.sanitize(rawHtml, {
    USE_PROFILES: { html: true },
    FORBID_TAGS: ['script', 'style', 'iframe', 'object', 'embed', 'form', 'input', 'button', 'svg'],
    FORBID_ATTR: ['onerror', 'onload', 'onclick', 'onmouseover', 'onfocus', 'style'],
  });

  const plainRes = await mammoth.extractRawText({ arrayBuffer: buffer }).catch(() => ({ value: '' }));
  return {
    html: sanitizedHtml,
    plainText: String(plainRes?.value || '').trim(),
    warnings: Array.isArray(result?.messages)
      ? result.messages.map((m: any) => String(m?.message || '')).filter(Boolean)
      : [],
  };
}

export async function parsePptxArrayBuffer(buffer: ArrayBuffer): Promise<ParsedPptxContent> {
  const JSZip = (await import('jszip')).default;
  const zip = await JSZip.loadAsync(buffer);
  const allFilePaths = Object.keys(zip.files);
  const slidePaths = normalizeSlidePathsFromZip(allFilePaths);
  const createdUrls: string[] = [];

  const slides: ParsedPptxSlide[] = [];

  for (let i = 0; i < slidePaths.length; i += 1) {
    const slidePath = slidePaths[i];
    const slideFile = zip.file(slidePath);
    if (!slideFile) continue;

    const xmlText = await slideFile.async('string');
    const xmlDoc = parseXml(xmlText);

    // Extract paragraphs from non-table text bodies
    const spElements = getElementsByLocalName(xmlDoc, 'sp');
    let title = '';
    const paragraphs: string[] = [];

    for (const sp of spElements) {
      const phList = getElementsByLocalName(sp, 'ph');
      const phType = phList[0]?.getAttribute('type') || '';
      const isTitleShape = phType === 'title' || phType === 'ctrTitle';

      const txBody = getElementsByLocalName(sp, 'txBody')[0];
      if (!txBody) continue;

      const pList = getElementsByLocalName(txBody, 'p');
      for (const p of pList) {
        const textRuns = getElementsByLocalName(p, 't')
          .map((t) => t.textContent || '')
          .join('')
          .replace(/\s+/g, ' ')
          .trim();
        if (!textRuns) continue;

        if (isTitleShape && !title) {
          title = textRuns;
        } else {
          paragraphs.push(textRuns);
        }
      }
    }

    // Fallback: capture any text runs if shapes didn't expose sp/txBody
    if (!title && paragraphs.length === 0) {
      const allParagraphs = getElementsByLocalName(xmlDoc, 'p');
      for (const p of allParagraphs) {
        const textRuns = getElementsByLocalName(p, 't')
          .map((t) => t.textContent || '')
          .join('')
          .replace(/\s+/g, ' ')
          .trim();
        if (textRuns) paragraphs.push(textRuns);
      }
    }

    if (!title && paragraphs.length > 0) {
      title = paragraphs.shift() || '';
    }

    // Extract tables (<a:tbl>)
    const tables: string[][][] = [];
    const tblElements = getElementsByLocalName(xmlDoc, 'tbl');
    for (const tbl of tblElements) {
      const trElements = getElementsByLocalName(tbl, 'tr');
      const rows: string[][] = [];
      for (const tr of trElements) {
        const tcElements = getElementsByLocalName(tr, 'tc');
        const cells = tcElements.map((tc) =>
          getElementsByLocalName(tc, 't')
            .map((t) => t.textContent || '')
            .join(' ')
            .replace(/\s+/g, ' ')
            .trim()
        );
        if (cells.some((c) => c.length > 0)) {
          rows.push(cells);
        }
      }
      if (rows.length > 0) {
        tables.push(rows);
      }
    }

    // Resolve speaker notes & embedded slide images via slide rels
    let notes = '';
    const imageUrls: string[] = [];
    const slideName = slidePath.split('/').pop() || '';
    const relsPath = `ppt/slides/_rels/${slideName}.rels`;
    const relsFile = zip.file(relsPath);

    if (relsFile) {
      const relsXml = parseXml(await relsFile.async('string'));
      const relNodes = getElementsByLocalName(relsXml, 'Relationship');
      for (const rel of relNodes) {
        const relType = rel.getAttribute('Type') || '';
        const target = rel.getAttribute('Target') || '';
        if (!target) continue;
        const resolved = resolveRelativeZipPath('ppt/slides', target);

        if (relType.includes('notesSlide')) {
          const notesFile = zip.file(resolved);
          if (notesFile) {
            const notesDoc = parseXml(await notesFile.async('string'));
            const noteLines = getElementsByLocalName(notesDoc, 'p')
              .map((p) =>
                getElementsByLocalName(p, 't')
                  .map((t) => t.textContent || '')
                  .join('')
                  .trim()
              )
              .filter((line) => line && !/^\d+$/.test(line));
            notes = noteLines.join('\n');
          }
        } else if (relType.includes('/image')) {
          const mediaFile = zip.file(resolved);
          if (mediaFile) {
            try {
              const imgBytes = await mediaFile.async('arraybuffer');
              const mime = inferMimeTypeFromFileName(resolved);
              if (mime.startsWith('image/') && !mime.includes('svg')) {
                const url = URL.createObjectURL(new Blob([imgBytes], { type: mime }));
                createdUrls.push(url);
                imageUrls.push(url);
              }
            } catch {
              // Skip non-renderable media (e.g. wmf/emf)
            }
          }
        }
      }
    }

    slides.push({
      slideNumber: i + 1,
      title: title || `Slide ${i + 1}`,
      paragraphs,
      tables,
      notes,
      imageUrls,
    });
  }

  return {
    slides,
    revokeUrls: () => {
      for (const u of createdUrls) {
        try {
          URL.revokeObjectURL(u);
        } catch {}
      }
    },
  };
}

function columnLettersToIndex(letters: string): number {
  let idx = 0;
  for (let i = 0; i < letters.length; i += 1) {
    idx = idx * 26 + (letters.charCodeAt(i) - 64);
  }
  return Math.max(0, idx - 1);
}

export async function parseXlsxArrayBuffer(buffer: ArrayBuffer): Promise<{ sheets: ParsedXlsxSheet[] }> {
  const JSZip = (await import('jszip')).default;
  const zip = await JSZip.loadAsync(buffer);

  // 1. Parse sharedStrings.xml if present
  const sharedStrings: string[] = [];
  const sstFile = zip.file('xl/sharedStrings.xml');
  if (sstFile) {
    const sstDoc = parseXml(await sstFile.async('string'));
    const siNodes = getElementsByLocalName(sstDoc, 'si');
    for (const si of siNodes) {
      const text = getElementsByLocalName(si, 't')
        .map((t) => t.textContent || '')
        .join('');
      sharedStrings.push(text);
    }
  }

  // 2. Map sheet names to sheet XML paths
  const sheetEntries: Array<{ name: string; path: string }> = [];
  const wbFile = zip.file('xl/workbook.xml');
  const wbRelsFile = zip.file('xl/_rels/workbook.xml.rels');

  if (wbFile && wbRelsFile) {
    const wbDoc = parseXml(await wbFile.async('string'));
    const relsDoc = parseXml(await wbRelsFile.async('string'));
    const relMap = new Map<string, string>();
    for (const rel of getElementsByLocalName(relsDoc, 'Relationship')) {
      const id = rel.getAttribute('Id') || '';
      const target = rel.getAttribute('Target') || '';
      if (id && target) {
        relMap.set(id, resolveRelativeZipPath('xl', target));
      }
    }
    for (const sheetNode of getElementsByLocalName(wbDoc, 'sheet')) {
      const name = sheetNode.getAttribute('name') || 'Sheet';
      const rId =
        sheetNode.getAttribute('r:id') ||
        sheetNode.getAttributeNS('http://schemas.openxmlformats.org/officeDocument/2006/relationships', 'id') ||
        '';
      const targetPath = relMap.get(rId);
      if (targetPath) {
        sheetEntries.push({ name, path: targetPath });
      }
    }
  }

  if (sheetEntries.length === 0) {
    const fallbackPaths = Object.keys(zip.files)
      .filter((p) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(p))
      .sort();
    fallbackPaths.forEach((p, idx) => {
      sheetEntries.push({ name: `Sheet ${idx + 1}`, path: p });
    });
  }

  const sheets: ParsedXlsxSheet[] = [];
  for (const entry of sheetEntries) {
    const sheetFile = zip.file(entry.path);
    if (!sheetFile) continue;
    const sheetDoc = parseXml(await sheetFile.async('string'));
    const rowNodes = getElementsByLocalName(sheetDoc, 'row');
    const rows: string[][] = [];
    let maxCols = 0;

    for (const rowNode of rowNodes.slice(0, 500)) {
      const cellNodes = getElementsByLocalName(rowNode, 'c');
      const rowValues: string[] = [];
      for (const cell of cellNodes) {
        const ref = cell.getAttribute('r') || '';
        const colMatch = /^([A-Z]+)/i.exec(ref);
        const colIdx = colMatch ? columnLettersToIndex(colMatch[1].toUpperCase()) : rowValues.length;
        const type = cell.getAttribute('t') || '';

        let val = '';
        if (type === 'inlineStr') {
          val = getElementsByLocalName(cell, 't')
            .map((t) => t.textContent || '')
            .join('');
        } else {
          const vNode = getElementsByLocalName(cell, 'v')[0];
          const rawVal = vNode?.textContent || '';
          if (type === 's') {
            val = sharedStrings[Number(rawVal)] ?? rawVal;
          } else if (type === 'b') {
            val = rawVal === '1' ? 'TRUE' : 'FALSE';
          } else {
            val = rawVal;
          }
        }

        while (rowValues.length < colIdx) rowValues.push('');
        rowValues[colIdx] = val;
        if (rowValues.length > maxCols) maxCols = rowValues.length;
      }
      if (rowValues.some((v) => v !== '')) {
        rows.push(rowValues);
      }
    }

    const paddedRows = rows.map((r) => {
      const copy = [...r];
      while (copy.length < maxCols) copy.push('');
      return copy;
    });
    sheets.push({ name: entry.name, rows: paddedRows });
  }

  return { sheets };
}

export async function parseZipArrayBuffer(buffer: ArrayBuffer): Promise<ParsedZipEntry[]> {
  const JSZip = (await import('jszip')).default;
  const zip = await JSZip.loadAsync(buffer);
  const entries: ParsedZipEntry[] = [];
  zip.forEach((relativePath, file) => {
    const internal = (file as any)._data || {};
    entries.push({
      path: relativePath,
      isDir: Boolean(file.dir),
      uncompressedSize: Number(internal.uncompressedSize || 0),
      compressedSize: Number(internal.compressedSize || 0),
    });
  });
  return entries.sort((a, b) => a.path.localeCompare(b.path));
}

export async function parseOpenDocumentArrayBuffer(buffer: ArrayBuffer): Promise<ParsedOpenDocContent> {
  const JSZip = (await import('jszip')).default;
  const zip = await JSZip.loadAsync(buffer);
  const contentFile = zip.file('content.xml');
  if (!contentFile) {
    return { paragraphs: [] };
  }
  const xmlDoc = parseXml(await contentFile.async('string'));
  const paragraphs: string[] = [];
  const all = xmlDoc.getElementsByTagName('*');
  for (let i = 0; i < all.length; i += 1) {
    const el = all[i];
    const name = el.localName || el.nodeName.split(':').pop() || '';
    if (name === 'p' || name === 'h') {
      const txt = (el.textContent || '').replace(/\s+/g, ' ').trim();
      if (txt) paragraphs.push(txt);
    }
  }
  return { paragraphs };
}

export function parseDelimitedText(text: string, delimiter: ',' | '\t' = ','): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const next = text[i + 1];
    if (inQuotes) {
      if (ch === '"' && next === '"') {
        current += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        current += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(current);
      current = '';
    } else if (ch === '\r' && next === '\n') {
      row.push(current);
      rows.push(row);
      row = [];
      current = '';
      i += 1;
    } else if (ch === '\n' || ch === '\r') {
      row.push(current);
      rows.push(row);
      row = [];
      current = '';
    } else {
      current += ch;
    }
  }
  if (current.length > 0 || row.length > 0) {
    row.push(current);
    rows.push(row);
  }
  return rows.slice(0, 500);
}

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
