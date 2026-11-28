/**
 * Official institutional PDF and high-resolution paginated PNG result-sheet exporter
 * for the AWKUM ClassHub Quiz & Assessment Management System.
 *
 * Uses existing jsPDF + jspdf-autotable (for multi-page A4 PDF) and Canvas 2D
 * (for crisp multi-page PNG images), always bound to authoritative finalized data.
 */

import jsPDF from 'jspdf';
import autoTable from 'jspdf-autotable';
import {
  QUIZ_INSTITUTION_NAME,
  QuizRecord,
  QuizStudentResult,
  QuizSummaryStats,
  formatPercentageDisplay,
  formatQuizMark,
  sortQuizStudentRows,
} from './quizPolicy';

export const QUIZ_IMAGE_ROWS_PER_PAGE = 25;

export interface QuizExportInput {
  quiz: QuizRecord;
  students: QuizStudentResult[];
  summary: QuizSummaryStats;
}

export interface QuizExportPageSlice {
  pageNumber: number;
  totalPages: number;
  startIndex: number; // 0-based inclusive
  rows: QuizStudentResult[];
}

export interface GeneratedQuizPdfResult {
  filename: string;
  revision: number;
  pageCount: number;
  arrayBuffer: ArrayBuffer;
  blob: Blob | null;
}

export interface GeneratedQuizImagePage {
  pageNumber: number;
  totalPages: number;
  filename: string;
  dataUrl: string;
  blob: Blob | null;
}

function sanitizeFilenameSegment(raw: string, fallback: string): string {
  const cleaned = String(raw || '')
    .trim()
    .replace(/[^a-zA-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return cleaned || fallback;
}

export function buildQuizExportFilename(
  quiz: Pick<QuizRecord, 'subjectCode' | 'subjectName' | 'assignedClass' | 'quizName' | 'quizDate' | 'resultRevision'>,
  ext: 'pdf' | 'png',
  pageInfo?: { pageNumber: number; totalPages: number }
): string {
  const subjectPart = sanitizeFilenameSegment(quiz.subjectCode || quiz.subjectName, 'Subject');
  const classPart = sanitizeFilenameSegment(quiz.assignedClass, 'Class');
  const quizPart = sanitizeFilenameSegment(quiz.quizName, 'Quiz');
  const datePart = sanitizeFilenameSegment(quiz.quizDate, 'Date');
  const revPart = `Rev${Math.max(1, quiz.resultRevision || 1)}`;
  const pageSuffix =
    pageInfo && pageInfo.totalPages > 1
      ? `_Page${pageInfo.pageNumber}of${pageInfo.totalPages}`
      : '';
  return `AWKUM_${subjectPart}_${classPart}_${quizPart}_${datePart}_${revPart}${pageSuffix}.${ext}`;
}

export function buildQuizExportPages(
  students: ReadonlyArray<QuizStudentResult>,
  rowsPerPage = QUIZ_IMAGE_ROWS_PER_PAGE
): QuizExportPageSlice[] {
  const sorted = sortQuizStudentRows(students);
  const safePerPage = Math.max(1, Math.floor(rowsPerPage));
  if (sorted.length === 0) {
    return [
      {
        pageNumber: 1,
        totalPages: 1,
        startIndex: 0,
        rows: [],
      },
    ];
  }

  const totalPages = Math.ceil(sorted.length / safePerPage);
  const pages: QuizExportPageSlice[] = [];
  for (let p = 0; p < totalPages; p += 1) {
    const startIndex = p * safePerPage;
    pages.push({
      pageNumber: p + 1,
      totalPages,
      startIndex,
      rows: sorted.slice(startIndex, startIndex + safePerPage),
    });
  }
  return pages;
}

function formatReadableTimestamp(iso: string | null | undefined): string {
  if (!iso) return 'Finalized';
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return d.toLocaleString('en-US', {
      year: 'numeric',
      month: 'short',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return iso;
  }
}

function getRowRemark(row: QuizStudentResult): string {
  if (row.entryStatus === 'auto_zero' || row.automaticallyZeroed) {
    return 'Auto-Zero (Blank at finalization)';
  }
  if (row.obtainedMarks === 0) {
    return 'Zero (Entered)';
  }
  return 'Entered';
}

/**
 * Generates an official A4 portrait institutional Quiz Result Sheet PDF.
 * Safe to call in both Browser and Node.js test environments.
 */
export function generateQuizResultPDF(data: QuizExportInput): GeneratedQuizPdfResult {
  const { quiz, summary } = data;
  const sortedStudents = sortQuizStudentRows(data.students);
  const revision = Math.max(1, quiz.resultRevision || 1);
  const filename = buildQuizExportFilename(quiz, 'pdf');

  const JsPDFCtor: typeof jsPDF =
    typeof jsPDF === 'function' ? jsPDF : ((jsPDF as unknown as { jsPDF?: typeof jsPDF }).jsPDF ?? jsPDF);
  const runAutoTable: typeof autoTable =
    typeof autoTable === 'function'
      ? autoTable
      : ((autoTable as unknown as { default?: typeof autoTable }).default ?? autoTable);

  const doc = new JsPDFCtor({
    orientation: 'portrait',
    unit: 'mm',
    format: 'a4',
  });

  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const marginX = 14;
  const contentWidth = pageWidth - marginX * 2;
  const institutionTitle = (quiz.institutionName || QUIZ_INSTITUTION_NAME).toUpperCase();

  // 1. Official Institutional Header Banner (Espresso Brown #493222)
  doc.setFillColor(73, 50, 34);
  doc.rect(0, 0, pageWidth, 29, 'F');

  doc.setTextColor(255, 249, 241); // #FFF9F1
  doc.setFont('times', 'bold');
  doc.setFontSize(15);
  doc.text(institutionTitle, pageWidth / 2, 11, { align: 'center' });

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(8.5);
  doc.text('AWKUM ClassHub · Official Academic Assessment Record', pageWidth / 2, 17, {
    align: 'center',
  });

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(10.5);
  doc.text('QUIZ RESULT SHEET', pageWidth / 2, 24, { align: 'center' });

  // 2. Academic Context Metadata Card
  doc.setFillColor(248, 240, 229); // #F8F0E5
  doc.setDrawColor(230, 216, 199); // #E6D8C7
  doc.roundedRect(marginX, 34, contentWidth, 34, 2, 2, 'FD');

  doc.setTextColor(56, 39, 28); // #38271C
  const quizTitleLine = quiz.quizNumber
    ? `Quiz #${quiz.quizNumber}: ${quiz.quizName}`
    : quiz.quizName;
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(10.5);
  doc.text(quizTitleLine, marginX + 4, 41);

  const refBadge = `Revision #${revision} · Ref: ${quiz.id.slice(-8).toUpperCase()}`;
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(8);
  doc.setTextColor(128, 106, 86); // #806A56
  doc.text(refBadge, pageWidth - marginX - 4, 41, { align: 'right' });

  doc.setTextColor(56, 39, 28);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(8.5);

  const leftColX = marginX + 4;
  const rightColX = marginX + contentWidth * 0.54;

  const subjectLine = quiz.subjectCode
    ? `${quiz.subjectName} (${quiz.subjectCode})`
    : quiz.subjectName;
  const classSectionLine = quiz.assignedClass || `${quiz.className} ${quiz.sectionName}`.trim();

  doc.text(`Subject: ${subjectLine}`, leftColX, 48);
  doc.text(`Class & Section: ${classSectionLine}`, leftColX, 54);
  doc.text(
    `Academic Session: ${quiz.academicSession || 'Current Session'}`,
    leftColX,
    60
  );
  doc.text(`Instructor: ${quiz.createdByTeacherName || 'Faculty Member'}`, leftColX, 65.5);

  doc.text(`Quiz Date: ${quiz.quizDate}`, rightColX, 48);
  doc.text(
    `Total Marks: ${formatQuizMark(quiz.totalMarks)}${
      quiz.questionCount ? ` · Questions: ${quiz.questionCount}` : ''
    }`,
    rightColX,
    54
  );
  doc.text(
    `Finalized At: ${formatReadableTimestamp(quiz.finalizedAt)}`,
    rightColX,
    60
  );
  doc.text(
    `Status: Finalized (Official)`,
    rightColX,
    65.5
  );

  // 3. Summary Statistics Strip (5 balanced institutional metric cards)
  const metricsY = 72;
  const gap = 2.5;
  const cardW = (contentWidth - gap * 4) / 5;
  const cards = [
    { label: 'STUDENTS', val: String(summary.totalStudents), fill: [255, 255, 255], text: [56, 39, 28] },
    {
      label: 'HIGHEST',
      val: summary.highestMarks !== null ? formatQuizMark(summary.highestMarks) : '—',
      fill: [234, 242, 233],
      text: [78, 107, 75],
    },
    {
      label: 'LOWEST',
      val: summary.lowestMarks !== null ? formatQuizMark(summary.lowestMarks) : '—',
      fill: [253, 244, 233],
      text: [130, 82, 34],
    },
    {
      label: 'AVERAGE',
      val:
        summary.averageMarks !== null
          ? `${formatQuizMark(summary.averageMarks)}${
              summary.averagePercentage !== null ? ` (${summary.averagePercentage}%)` : ''
            }`
          : '—',
      fill: [239, 227, 211],
      text: [73, 50, 34],
    },
    {
      label: 'ZERO MARKS',
      val: `${summary.totalZeroCount}${summary.autoZeroCount > 0 ? ` (${summary.autoZeroCount} auto)` : ''}`,
      fill: [253, 232, 228],
      text: [167, 59, 36],
    },
  ];

  cards.forEach((c, idx) => {
    const x = marginX + idx * (cardW + gap);
    doc.setFillColor(c.fill[0], c.fill[1], c.fill[2]);
    doc.setDrawColor(230, 216, 199);
    doc.roundedRect(x, metricsY, cardW, 14, 1.8, 1.8, 'FD');

    doc.setFont('helvetica', 'bold');
    doc.setFontSize(6.5);
    doc.setTextColor(128, 106, 86);
    doc.text(c.label, x + cardW / 2, metricsY + 4.8, { align: 'center' });

    doc.setFont('helvetica', 'bold');
    doc.setFontSize(9.5);
    doc.setTextColor(c.text[0], c.text[1], c.text[2]);
    doc.text(c.val, x + cardW / 2, metricsY + 10.8, { align: 'center' });
  });

  // 4. Paginated Student Marks Table (repeating header across all pages)
  const tableRows = sortedStudents.map((row, idx) => [
    String(idx + 1),
    row.rollNumberSnapshot || '—',
    row.studentNameSnapshot || 'Student',
    formatQuizMark(row.obtainedMarks),
    formatQuizMark(quiz.totalMarks),
    formatPercentageDisplay(row.obtainedMarks, quiz.totalMarks),
    getRowRemark(row),
  ]);

  runAutoTable(doc, {
    startY: metricsY + 18,
    margin: { left: marginX, right: marginX, bottom: 20 },
    head: [['S.No', 'Roll / Reg. No.', 'Student Name', 'Obtained', 'Total', '%', 'Remark']],
    body:
      tableRows.length > 0
        ? tableRows
        : [['—', '—', 'No enrolled students recorded in this quiz snapshot.', '—', '—', '—', '—']],
    theme: 'grid',
    showHead: 'everyPage',
    headStyles: {
      fillColor: [73, 50, 34], // #493222
      textColor: [255, 249, 241], // #FFF9F1
      fontStyle: 'bold',
      fontSize: 8.5,
      halign: 'left',
      cellPadding: 2.6,
    },
    bodyStyles: {
      textColor: [56, 39, 28],
      fontSize: 8.2,
      cellPadding: 2.3,
      lineColor: [230, 216, 199],
      lineWidth: 0.2,
    },
    alternateRowStyles: {
      fillColor: [255, 249, 241], // #FFF9F1
    },
    columnStyles: {
      0: { cellWidth: 11, halign: 'center' },
      1: { cellWidth: 32, fontStyle: 'bold' },
      2: { cellWidth: 'auto' },
      3: { cellWidth: 18, halign: 'right', fontStyle: 'bold' },
      4: { cellWidth: 15, halign: 'right' },
      5: { cellWidth: 16, halign: 'right' },
      6: { cellWidth: 38, fontSize: 7.4 },
    },
    didParseCell: (hookData) => {
      if (hookData.section === 'body' && hookData.column.index === 6) {
        const text = String(hookData.cell.raw || '');
        if (text.startsWith('Auto-Zero')) {
          hookData.cell.styles.textColor = [167, 59, 36];
          hookData.cell.styles.fontStyle = 'bold';
        } else if (text.startsWith('Zero')) {
          hookData.cell.styles.textColor = [130, 82, 34];
        } else {
          hookData.cell.styles.textColor = [78, 107, 75];
        }
      }
    },
  });

  // 5. Institutional Page Footer on Every Page
  const pageCount = doc.getNumberOfPages();
  const generatedLabel = `Official Finalized Result · Revision #${revision} · Finalized ${formatReadableTimestamp(
    quiz.finalizedAt
  )}`;

  for (let i = 1; i <= pageCount; i += 1) {
    doc.setPage(i);
    doc.setDrawColor(230, 216, 199);
    doc.line(marginX, pageHeight - 14, pageWidth - marginX, pageHeight - 14);

    doc.setFont('helvetica', 'normal');
    doc.setFontSize(7.5);
    doc.setTextColor(128, 106, 86);
    doc.text(generatedLabel, marginX, pageHeight - 9);
    doc.setFont('helvetica', 'bold');
    doc.text(`Page ${i} of ${pageCount}`, pageWidth - marginX, pageHeight - 9, {
      align: 'right',
    });
  }

  const arrayBuffer = doc.output('arraybuffer');
  const blob =
    typeof Blob !== 'undefined'
      ? new Blob([arrayBuffer], { type: 'application/pdf' })
      : null;

  return {
    filename,
    revision,
    pageCount,
    arrayBuffer,
    blob,
  };
}

export function downloadQuizResultPDF(data: QuizExportInput): GeneratedQuizPdfResult {
  const result = generateQuizResultPDF(data);
  if (typeof window !== 'undefined' && result.blob) {
    const url = URL.createObjectURL(result.blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = result.filename;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    setTimeout(() => URL.revokeObjectURL(url), 1500);
  }
  return result;
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + r);
  ctx.lineTo(x + w, y + h - r);
  ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  ctx.lineTo(x + r, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

function truncateTextToFit(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number
): string {
  if (ctx.measureText(text).width <= maxWidth) return text;
  let truncated = text;
  while (truncated.length > 1 && ctx.measureText(`${truncated}…`).width > maxWidth) {
    truncated = truncated.slice(0, -1);
  }
  return `${truncated}…`;
}

/**
 * Generates high-resolution paginated PNG result-sheet images via HTML5 Canvas.
 * Large classes are automatically paginated cleanly with repeating institutional headers
 * and table headers on every page so zero rows are clipped or illegible.
 */
export async function generateQuizResultImages(
  data: QuizExportInput,
  rowsPerPage = QUIZ_IMAGE_ROWS_PER_PAGE
): Promise<GeneratedQuizImagePage[]> {
  if (typeof document === 'undefined') {
    throw new Error('Image export requires a browser canvas environment.');
  }

  const { quiz, summary } = data;
  const pages = buildQuizExportPages(data.students, rowsPerPage);
  const revision = Math.max(1, quiz.resultRevision || 1);
  const institutionTitle = (quiz.institutionName || QUIZ_INSTITUTION_NAME).toUpperCase();

  const canvasWidth = 1600;
  const paddingX = 64;
  const contentWidth = canvasWidth - paddingX * 2;
  const rowHeight = 46;
  const tableHeaderHeight = 52;
  const results: GeneratedQuizImagePage[] = [];

  for (const page of pages) {
    const isFirstPage = page.pageNumber === 1;
    const headerHeight = 148;
    const metaHeight = isFirstPage ? 164 : 84;
    const summaryHeight = isFirstPage ? 102 : 0;
    const rowsCount = Math.max(1, page.rows.length);
    const tableHeight = tableHeaderHeight + rowsCount * rowHeight;
    const footerHeight = 76;
    const canvasHeight =
      headerHeight + metaHeight + summaryHeight + tableHeight + footerHeight + 76;

    const canvas = document.createElement('canvas');
    canvas.width = canvasWidth;
    canvas.height = canvasHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('Unable to acquire 2D canvas context for result image export.');
    }

    // Background fill (#FFFDF9)
    ctx.fillStyle = '#FFFDF9';
    ctx.fillRect(0, 0, canvasWidth, canvasHeight);

    // 1. Espresso Header Banner
    ctx.fillStyle = '#493222';
    ctx.fillRect(0, 0, canvasWidth, headerHeight);

    ctx.fillStyle = '#FFF9F1';
    ctx.textAlign = 'center';
    ctx.font = 'bold 34px Georgia, "Times New Roman", serif';
    ctx.fillText(institutionTitle, canvasWidth / 2, 54);

    ctx.font = '600 18px system-ui, -apple-system, sans-serif';
    ctx.fillStyle = '#E6D8C7';
    ctx.fillText('AWKUM ClassHub · Official Academic Assessment Record', canvasWidth / 2, 88);

    ctx.font = 'bold 24px system-ui, -apple-system, sans-serif';
    ctx.fillStyle = '#FFF9F1';
    ctx.fillText('QUIZ RESULT SHEET', canvasWidth / 2, 126);

    let cursorY = headerHeight + 24;

    // 2. Academic Context Block
    drawRoundedRect(ctx, paddingX, cursorY, contentWidth, metaHeight - 12, 16);
    ctx.fillStyle = '#F8F0E5';
    ctx.fill();
    ctx.strokeStyle = '#E6D8C7';
    ctx.lineWidth = 2;
    ctx.stroke();

    const quizTitle = quiz.quizNumber
      ? `Quiz #${quiz.quizNumber}: ${quiz.quizName}`
      : quiz.quizName;
    const subjectLabel = quiz.subjectCode
      ? `${quiz.subjectName} (${quiz.subjectCode})`
      : quiz.subjectName;
    const classSection = quiz.assignedClass || `${quiz.className} ${quiz.sectionName}`.trim();

    ctx.textAlign = 'left';
    ctx.fillStyle = '#38271C';
    ctx.font = 'bold 24px system-ui, -apple-system, sans-serif';
    ctx.fillText(
      truncateTextToFit(ctx, quizTitle, contentWidth * 0.68),
      paddingX + 26,
      cursorY + 38
    );

    ctx.textAlign = 'right';
    ctx.fillStyle = '#806A56';
    ctx.font = 'bold 17px ui-monospace, SFMono-Regular, monospace';
    ctx.fillText(
      `Revision #${revision} · Page ${page.pageNumber} of ${page.totalPages}`,
      paddingX + contentWidth - 26,
      cursorY + 38
    );

    ctx.textAlign = 'left';
    ctx.fillStyle = '#493222';
    ctx.font = '600 18px system-ui, -apple-system, sans-serif';

    if (isFirstPage) {
      const col2X = paddingX + contentWidth * 0.52;
      ctx.fillText(
        `Subject: ${truncateTextToFit(ctx, subjectLabel, contentWidth * 0.45)}`,
        paddingX + 26,
        cursorY + 76
      );
      ctx.fillText(`Class & Section: ${classSection}`, paddingX + 26, cursorY + 106);
      ctx.fillText(
        `Instructor: ${quiz.createdByTeacherName || 'Faculty Member'}`,
        paddingX + 26,
        cursorY + 136
      );

      ctx.fillText(`Quiz Date: ${quiz.quizDate}`, col2X, cursorY + 76);
      ctx.fillText(
        `Total Marks: ${formatQuizMark(quiz.totalMarks)}${
          quiz.questionCount ? `  |  Questions: ${quiz.questionCount}` : ''
        }`,
        col2X,
        cursorY + 106
      );
      ctx.fillText(
        `Finalized: ${formatReadableTimestamp(quiz.finalizedAt)}`,
        col2X,
        cursorY + 136
      );
    } else {
      ctx.fillText(
        `${subjectLabel} · ${classSection} · Total Marks: ${formatQuizMark(quiz.totalMarks)} (Continued)`,
        paddingX + 26,
        cursorY + 62
      );
    }

    cursorY += metaHeight + 8;

    // 3. Summary Strip on Page 1
    if (isFirstPage) {
      const gap = 16;
      const cardW = (contentWidth - gap * 4) / 5;
      const metricCards = [
        { label: 'TOTAL STUDENTS', val: String(summary.totalStudents), bg: '#FFFFFF', fg: '#38271C' },
        {
          label: 'HIGHEST',
          val: summary.highestMarks !== null ? formatQuizMark(summary.highestMarks) : '—',
          bg: '#EAF2E9',
          fg: '#4E6B4B',
        },
        {
          label: 'LOWEST',
          val: summary.lowestMarks !== null ? formatQuizMark(summary.lowestMarks) : '—',
          bg: '#FDF4E9',
          fg: '#825222',
        },
        {
          label: 'AVERAGE',
          val:
            summary.averageMarks !== null
              ? `${formatQuizMark(summary.averageMarks)}${
                  summary.averagePercentage !== null ? ` (${summary.averagePercentage}%)` : ''
                }`
              : '—',
          bg: '#EFE3D3',
          fg: '#493222',
        },
        {
          label: 'ZERO MARKS',
          val: `${summary.totalZeroCount}${summary.autoZeroCount > 0 ? ` (${summary.autoZeroCount} auto)` : ''}`,
          bg: '#FDE8E4',
          fg: '#A73B24',
        },
      ];

      metricCards.forEach((m, idx) => {
        const cx = paddingX + idx * (cardW + gap);
        drawRoundedRect(ctx, cx, cursorY, cardW, 82, 14);
        ctx.fillStyle = m.bg;
        ctx.fill();
        ctx.strokeStyle = '#E6D8C7';
        ctx.lineWidth = 2;
        ctx.stroke();

        ctx.textAlign = 'center';
        ctx.fillStyle = '#806A56';
        ctx.font = 'bold 14px system-ui, -apple-system, sans-serif';
        ctx.fillText(m.label, cx + cardW / 2, cursorY + 28);

        ctx.fillStyle = m.fg;
        ctx.font = 'bold 24px system-ui, -apple-system, sans-serif';
        ctx.fillText(m.val, cx + cardW / 2, cursorY + 62);
      });

      cursorY += summaryHeight;
    }

    // 4. Table Header + Rows
    const cols = [
      { label: 'S.No', width: 85, align: 'center' as const },
      { label: 'Roll / Reg. No.', width: 255, align: 'left' as const },
      { label: 'Student Name', width: 470, align: 'left' as const },
      { label: 'Obtained', width: 145, align: 'right' as const },
      { label: 'Total', width: 115, align: 'right' as const },
      { label: '%', width: 120, align: 'right' as const },
      { label: 'Remark', width: contentWidth - (85 + 255 + 470 + 145 + 115 + 120), align: 'left' as const },
    ];

    // Header bar
    ctx.fillStyle = '#493222';
    ctx.fillRect(paddingX, cursorY, contentWidth, tableHeaderHeight);

    ctx.fillStyle = '#FFF9F1';
    ctx.font = 'bold 18px system-ui, -apple-system, sans-serif';
    let colX = paddingX;
    for (const col of cols) {
      ctx.textAlign = col.align;
      const textX =
        col.align === 'center'
          ? colX + col.width / 2
          : col.align === 'right'
          ? colX + col.width - 14
          : colX + 14;
      ctx.fillText(col.label, textX, cursorY + 33);
      colX += col.width;
    }
    cursorY += tableHeaderHeight;

    const rowsToRender = page.rows;
    if (rowsToRender.length === 0) {
      ctx.fillStyle = '#FFF9F1';
      ctx.fillRect(paddingX, cursorY, contentWidth, rowHeight);
      ctx.strokeStyle = '#E6D8C7';
      ctx.strokeRect(paddingX, cursorY, contentWidth, rowHeight);
      ctx.fillStyle = '#806A56';
      ctx.textAlign = 'center';
      ctx.font = '600 18px system-ui, -apple-system, sans-serif';
      ctx.fillText(
        'No enrolled students recorded in this quiz snapshot.',
        paddingX + contentWidth / 2,
        cursorY + 30
      );
      cursorY += rowHeight;
    } else {
      rowsToRender.forEach((row, idx) => {
        const serial = page.startIndex + idx + 1;
        ctx.fillStyle = idx % 2 === 0 ? '#FFFFFF' : '#FFF9F1';
        ctx.fillRect(paddingX, cursorY, contentWidth, rowHeight);

        ctx.strokeStyle = '#E6D8C7';
        ctx.lineWidth = 1;
        ctx.strokeRect(paddingX, cursorY, contentWidth, rowHeight);

        const remark = getRowRemark(row);
        const cells = [
          String(serial),
          row.rollNumberSnapshot || '—',
          row.studentNameSnapshot || 'Student',
          formatQuizMark(row.obtainedMarks),
          formatQuizMark(quiz.totalMarks),
          formatPercentageDisplay(row.obtainedMarks, quiz.totalMarks),
          remark,
        ];

        let rx = paddingX;
        cols.forEach((col, cIdx) => {
          ctx.textAlign = col.align;
          const tx =
            col.align === 'center'
              ? rx + col.width / 2
              : col.align === 'right'
              ? rx + col.width - 14
              : rx + 14;

          if (cIdx === 1) {
            ctx.font = 'bold 17px ui-monospace, SFMono-Regular, monospace';
            ctx.fillStyle = '#38271C';
          } else if (cIdx === 3) {
            ctx.font = 'bold 19px system-ui, -apple-system, sans-serif';
            ctx.fillStyle = '#38271C';
          } else if (cIdx === 6) {
            ctx.font = 'bold 15px system-ui, -apple-system, sans-serif';
            ctx.fillStyle = remark.startsWith('Auto-Zero')
              ? '#A73B24'
              : remark.startsWith('Zero')
              ? '#825222'
              : '#4E6B4B';
          } else {
            ctx.font = '500 18px system-ui, -apple-system, sans-serif';
            ctx.fillStyle = '#38271C';
          }

          ctx.fillText(
            truncateTextToFit(ctx, cells[cIdx], col.width - 24),
            tx,
            cursorY + 30
          );
          rx += col.width;
        });

        cursorY += rowHeight;
      });
    }

    // 5. Institutional Footer
    const footerY = canvasHeight - 36;
    ctx.strokeStyle = '#E6D8C7';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(paddingX, footerY - 26);
    ctx.lineTo(paddingX + contentWidth, footerY - 26);
    ctx.stroke();

    ctx.textAlign = 'left';
    ctx.fillStyle = '#806A56';
    ctx.font = '600 16px system-ui, -apple-system, sans-serif';
    ctx.fillText(
      `Official Finalized Result · Revision #${revision} · ${formatReadableTimestamp(quiz.finalizedAt)}`,
      paddingX,
      footerY
    );

    ctx.textAlign = 'right';
    ctx.fillStyle = '#493222';
    ctx.font = 'bold 17px system-ui, -apple-system, sans-serif';
    ctx.fillText(
      `Page ${page.pageNumber} of ${page.totalPages}`,
      paddingX + contentWidth,
      footerY
    );

    const dataUrl = canvas.toDataURL('image/png', 1.0);
    const blob = await new Promise<Blob | null>((resolve) => {
      canvas.toBlob((b) => resolve(b), 'image/png', 1.0);
    });

    results.push({
      pageNumber: page.pageNumber,
      totalPages: page.totalPages,
      filename: buildQuizExportFilename(quiz, 'png', {
        pageNumber: page.pageNumber,
        totalPages: page.totalPages,
      }),
      dataUrl,
      blob,
    });
  }

  return results;
}

export async function downloadQuizResultImages(
  data: QuizExportInput
): Promise<GeneratedQuizImagePage[]> {
  const pages = await generateQuizResultImages(data);
  if (typeof window !== 'undefined') {
    for (let i = 0; i < pages.length; i += 1) {
      const page = pages[i];
      const href = page.blob ? URL.createObjectURL(page.blob) : page.dataUrl;
      const link = document.createElement('a');
      link.href = href;
      link.download = page.filename;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      if (page.blob) {
        setTimeout(() => URL.revokeObjectURL(href), 2000);
      }
      if (i < pages.length - 1) {
        await new Promise((r) => setTimeout(r, 250));
      }
    }
  }
  return pages;
}
