import type { AssignmentReportParams } from './pdfReportService';
import {
  isPhysicalAssignment,
  matchStudentSubmission,
} from './assignmentSubmissionPolicy';

export interface GeneratedPngReportResult {
  reportId: string;
  dataUrl: string;
  filename: string;
  width: number;
  height: number;
}

interface PngTableRow {
  sno: string;
  rollNumber: string;
  studentName: string;
  statusLabel: string;
  statusTone: 'sage' | 'terracotta' | 'amber' | 'neutral';
  marksLabel: string;
  remarks: string;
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

function truncateText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string {
  if (!text) return '';
  if (ctx.measureText(text).width <= maxWidth) return text;
  let clipped = text;
  while (clipped.length > 1 && ctx.measureText(`${clipped}...`).width > maxWidth) {
    clipped = clipped.slice(0, -1);
  }
  return `${clipped}...`;
}

/**
 * Generates a crisp, high-DPI AWKUM-branded PNG results sheet directly via HTML5 Canvas 2D.
 * Zero external capture dependencies — guarantees razor-sharp typography & table alignment on desktop and mobile.
 */
export function generateAssignmentReportPNG(
  params: AssignmentReportParams
): GeneratedPngReportResult {
  const { assignment, subject, teacher, eligibleRoster, submissions } = params;
  const physicalMode = isPhysicalAssignment(assignment);
  const maxMarks = assignment.totalMarks || 10;

  const targetClassLabel = assignment.targetClass || subject.assignedClass || 'Universal';
  const cleanClassCode = targetClassLabel.replace(/[^a-zA-Z0-9]/g, '') || 'Section';
  const safeSubjCode =
    String(subject.code || subject.name || 'COURSE')
      .replace(/[^a-zA-Z0-9_-]/g, '')
      .slice(0, 14) || 'COURSE';
  const reportId = `ASG-${cleanClassCode}-${safeSubjCode}-${assignment.id.slice(-6).toUpperCase()}`;
  const modeSlug = physicalMode ? 'Physical_Results' : 'Assignment_Results';
  const filename = `AWKUM_${modeSlug}_${cleanClassCode}_${safeSubjCode}_${assignment.title
    .replace(/[^a-zA-Z0-9]/g, '_')
    .slice(0, 22)}.png`;

  // Build authoritative rows + metrics
  const sortedRoster = [...eligibleRoster].sort((a, b) =>
    (a.rollNumber || '').localeCompare(b.rollNumber || '', undefined, {
      numeric: true,
      sensitivity: 'base',
    })
  );

  const rows: PngTableRow[] = [];
  const scoreValues: number[] = [];
  let submittedCount = 0;
  let autoZeroCount = 0;
  let pendingCount = 0;

  if (physicalMode) {
    sortedRoster.forEach((st, idx) => {
      const sub = matchStudentSubmission(st, submissions);
      const isMarked = Boolean(
        sub &&
          sub.grade !== undefined &&
          sub.grade !== null &&
          sub.grade !== '' &&
          !(sub.autoZeroed && !sub.submittedPhysically)
      );
      const isAutoZero =
        !isMarked && (Boolean(sub?.autoZeroed) || Boolean(assignment.resultsFinalized));

      if (isMarked && sub) {
        submittedCount += 1;
        const val = Number(sub.grade) || 0;
        scoreValues.push(val);
        rows.push({
          sno: String(idx + 1),
          rollNumber: st.rollNumber || '--',
          studentName: st.name,
          statusLabel: 'SUBMITTED (PHYSICAL)',
          statusTone: 'sage',
          marksLabel: `${val} / ${maxMarks}`,
          remarks: sub.feedback || 'Hardcopy received & graded',
        });
      } else if (isAutoZero) {
        autoZeroCount += 1;
        scoreValues.push(0);
        rows.push({
          sno: String(idx + 1),
          rollNumber: st.rollNumber || '--',
          studentName: st.name,
          statusLabel: 'NOT SUBMITTED (0)',
          statusTone: 'terracotta',
          marksLabel: `0 / ${maxMarks}`,
          remarks: 'Hardcopy not submitted — auto-zeroed',
        });
      } else {
        pendingCount += 1;
        rows.push({
          sno: String(idx + 1),
          rollNumber: st.rollNumber || '--',
          studentName: st.name,
          statusLabel: 'PENDING GRADING',
          statusTone: 'amber',
          marksLabel: '--',
          remarks: 'Not yet evaluated',
        });
      }
    });
  } else {
    // Online mode: show submitted + not-submitted roster cleanly
    const matchedIds = new Set<string>();
    const sortedSubs = [...submissions].sort((a, b) =>
      (a.studentId || '').localeCompare(b.studentId || '', undefined, { numeric: true })
    );

    sortedSubs.forEach((sub) => {
      if (sub.studentEmail) matchedIds.add(sub.studentEmail.trim().toLowerCase());
      if (sub.studentId) matchedIds.add(sub.studentId.trim().toLowerCase());
      if (sub.studentUid) matchedIds.add(sub.studentUid.trim().toLowerCase());
      submittedCount += 1;
      const isGraded = sub.grade !== undefined && sub.grade !== null && sub.grade !== '';
      if (isGraded) {
        scoreValues.push(Number(sub.grade) || 0);
      } else {
        pendingCount += 1;
      }

      rows.push({
        sno: String(rows.length + 1),
        rollNumber: sub.studentId || '--',
        studentName: sub.studentName || 'Student',
        statusLabel: isGraded
          ? sub.isLate
            ? 'GRADED (LATE)'
            : 'GRADED'
          : sub.isLate
          ? 'LATE SUBMISSION'
          : 'PENDING REVIEW',
        statusTone: isGraded ? 'sage' : sub.isLate ? 'terracotta' : 'amber',
        marksLabel: isGraded ? `${sub.grade} / ${maxMarks}` : 'Pending',
        remarks: sub.feedback || (sub.isLate ? 'Submitted after deadline' : 'Submitted online'),
      });
    });

    sortedRoster.forEach((st) => {
      if (
        (st.email && matchedIds.has(st.email.trim().toLowerCase())) ||
        (st.rollNumber && matchedIds.has(st.rollNumber.trim().toLowerCase())) ||
        (st.uid && matchedIds.has(st.uid.trim().toLowerCase())) ||
        (st.id && matchedIds.has(st.id.trim().toLowerCase()))
      ) {
        return;
      }
      autoZeroCount += 1;
      rows.push({
        sno: String(rows.length + 1),
        rollNumber: st.rollNumber || '--',
        studentName: st.name,
        statusLabel: 'NOT SUBMITTED',
        statusTone: 'terracotta',
        marksLabel: `0 / ${maxMarks}`,
        remarks: 'No online submission recorded',
      });
    });
  }

  const totalEligible = sortedRoster.length > 0 ? sortedRoster.length : rows.length;
  const avgStr =
    scoreValues.length > 0
      ? `${(scoreValues.reduce((a, b) => a + b, 0) / scoreValues.length).toFixed(1)} / ${maxMarks}`
      : 'N/A';
  const highStr =
    scoreValues.length > 0 ? `${Math.max(...scoreValues)} / ${maxMarks}` : 'N/A';

  // Canvas geometry (logical pixels, rendered at 2x DPI)
  const scale = 2;
  const width = 1200;
  const padX = 48;
  const headerH = 124;
  const metaH = 136;
  const kpiH = 82;
  const tableHeaderH = 44;
  const rowH = 40;
  const footerH = 64;
  const emptyRowCount = Math.max(rows.length, 1);
  const height = headerH + 24 + metaH + 20 + kpiH + 24 + tableHeaderH + emptyRowCount * rowH + 28 + footerH;

  const canvas = document.createElement('canvas');
  canvas.width = width * scale;
  canvas.height = height * scale;

  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Unable to initialize 2D canvas context for PNG export.');
  }

  ctx.scale(scale, scale);

  // Page Background (Warm Parchment #FFF9F1)
  ctx.fillStyle = '#FFF9F1';
  ctx.fillRect(0, 0, width, height);

  // 1. Header Banner (#493222)
  ctx.fillStyle = '#493222';
  ctx.fillRect(0, 0, width, headerH);

  ctx.fillStyle = '#FFF9F1';
  ctx.textAlign = 'center';
  ctx.font = 'bold 28px Georgia, "Times New Roman", serif';
  ctx.fillText('ABDUL WALI KHAN UNIVERSITY MARDAN', width / 2, 46);

  ctx.fillStyle = '#E6D8C7';
  ctx.font = '500 14px system-ui, -apple-system, sans-serif';
  ctx.fillText('Department of Computer Science & Software Engineering · Garden Campus', width / 2, 74);

  ctx.fillStyle = '#FCD34D';
  ctx.font = 'bold 14px system-ui, -apple-system, sans-serif';
  ctx.fillText(
    physicalMode
      ? 'OFFICIAL PHYSICAL ASSIGNMENT EVALUATION & MARKS SHEET'
      : 'OFFICIAL ASSIGNMENT EVALUATION & SUBMISSION ARCHIVE',
    width / 2,
    102
  );

  // 2. Metadata Card
  const metaY = headerH + 24;
  const contentW = width - padX * 2;
  drawRoundedRect(ctx, padX, metaY, contentW, metaH, 12);
  ctx.fillStyle = '#F8F0E5';
  ctx.fill();
  ctx.strokeStyle = '#E6D8C7';
  ctx.lineWidth = 1.5;
  ctx.stroke();

  const statusBannerText = physicalMode
    ? assignment.resultsFinalized
      ? `FINALIZED & PUBLISHED${
          assignment.resultsFinalizedAt
            ? ` · ${new Date(assignment.resultsFinalizedAt).toLocaleDateString('en-US', {
                month: 'short',
                day: 'numeric',
                year: 'numeric',
              })}`
            : ''
        }`
      : 'DRAFT GRADING SHEET (Not Yet Finalized)'
    : assignment.status === 'closed'
    ? 'FINAL ARCHIVE (Submissions Closed)'
    : 'ACTIVE EVALUATION';

  ctx.textAlign = 'left';
  ctx.fillStyle = '#38271C';
  ctx.font = 'bold 17px system-ui, -apple-system, sans-serif';
  ctx.fillText(
    truncateText(ctx, `Subject: ${subject.name} (${subject.code})`, 560),
    padX + 22,
    metaY + 34
  );

  ctx.font = 'bold 15px system-ui, -apple-system, sans-serif';
  ctx.fillText(
    truncateText(ctx, `Assignment: ${assignment.title}`, 560),
    padX + 22,
    metaY + 60
  );

  ctx.fillStyle = '#806A56';
  ctx.font = '500 13.5px system-ui, -apple-system, sans-serif';
  ctx.fillText(`Class & Section: ${targetClassLabel}`, padX + 22, metaY + 86);
  ctx.fillText(
    `Submission Mode: ${physicalMode ? 'Physical / Hardcopy (Teacher-Controlled)' : 'Online Portal Submission'}`,
    padX + 22,
    metaY + 110
  );

  const rightColX = padX + 610;
  ctx.fillStyle = '#38271C';
  ctx.font = 'bold 15px system-ui, -apple-system, sans-serif';
  ctx.fillText(
    truncateText(ctx, `Instructor: ${teacher.name || assignment.teacher || 'Faculty Instructor'}`, 460),
    rightColX,
    metaY + 34
  );

  ctx.fillStyle = '#806A56';
  ctx.font = '500 13.5px system-ui, -apple-system, sans-serif';
  ctx.fillText(
    `Due Date: ${assignment.dueDate}${assignment.dueTime ? ` (${assignment.dueTime})` : ''}`,
    rightColX,
    metaY + 60
  );
  ctx.fillText(`Total Marks: ${maxMarks} Points  ·  ID: ${reportId}`, rightColX, metaY + 86);

  ctx.fillStyle = physicalMode && assignment.resultsFinalized ? '#446342' : '#806A56';
  ctx.font = 'bold 13px system-ui, -apple-system, sans-serif';
  ctx.fillText(truncateText(ctx, `Status: ${statusBannerText}`, 460), rightColX, metaY + 110);

  // 3. KPI Summary Strip
  const kpiY = metaY + metaH + 20;
  const kpiGap = 14;
  const kpiItems = [
    { label: 'TOTAL ELIGIBLE', val: `${totalEligible}`, bg: '#FFFFFF', text: '#38271C', border: '#E6D8C7' },
    { label: 'SUBMITTED', val: `${submittedCount}`, bg: '#EAF2E9', text: '#446342', border: '#C5DCC3' },
    {
      label: physicalMode ? 'AUTO-ZERO (0)' : 'NOT SUBMITTED',
      val: `${autoZeroCount}`,
      bg: '#FDE8E4',
      text: '#C84B31',
      border: '#F5C2B8',
    },
    { label: 'PENDING', val: `${pendingCount}`, bg: '#FFF9E6', text: '#92400E', border: '#F5E2B8' },
    { label: 'CLASS AVERAGE', val: avgStr, bg: '#EFE3D3', text: '#493222', border: '#D8C7B4' },
    { label: 'HIGHEST SCORE', val: highStr, bg: '#F8F0E5', text: '#493222', border: '#E6D8C7' },
  ];

  const kpiW = (contentW - kpiGap * (kpiItems.length - 1)) / kpiItems.length;
  kpiItems.forEach((item, idx) => {
    const x = padX + idx * (kpiW + kpiGap);
    drawRoundedRect(ctx, x, kpiY, kpiW, kpiH, 10);
    ctx.fillStyle = item.bg;
    ctx.fill();
    ctx.strokeStyle = item.border;
    ctx.lineWidth = 1.2;
    ctx.stroke();

    ctx.textAlign = 'center';
    ctx.fillStyle = '#806A56';
    ctx.font = 'bold 11px system-ui, -apple-system, sans-serif';
    ctx.fillText(item.label, x + kpiW / 2, kpiY + 28);

    ctx.fillStyle = item.text;
    ctx.font = 'bold 21px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.fillText(item.val, x + kpiW / 2, kpiY + 60);
  });

  // 4. Roster Marks Table
  const tableY = kpiY + kpiH + 24;
  const cols = [
    { key: 'sno', label: 'S.No', x: padX, w: 58, align: 'center' as const },
    { key: 'roll', label: 'Roll Number', x: padX + 58, w: 168, align: 'left' as const },
    { key: 'name', label: 'Student Full Name', x: padX + 226, w: 280, align: 'left' as const },
    { key: 'status', label: 'Submission Status', x: padX + 506, w: 214, align: 'left' as const },
    { key: 'marks', label: 'Marks', x: padX + 720, w: 120, align: 'right' as const },
    { key: 'remarks', label: 'Remarks', x: padX + 840, w: contentW - 840, align: 'left' as const },
  ];

  // Table header bar
  drawRoundedRect(ctx, padX, tableY, contentW, tableHeaderH, 8);
  ctx.fillStyle = '#493222';
  ctx.fill();

  ctx.fillStyle = '#FFF9F1';
  ctx.font = 'bold 13px system-ui, -apple-system, sans-serif';
  cols.forEach((col) => {
    ctx.textAlign = col.align;
    const textX =
      col.align === 'center'
        ? col.x + col.w / 2
        : col.align === 'right'
        ? col.x + col.w - 14
        : col.x + 14;
    ctx.fillText(col.label, textX, tableY + 27);
  });

  // Table Body Rows
  if (rows.length === 0) {
    const emptyY = tableY + tableHeaderH;
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(padX, emptyY, contentW, rowH);
    ctx.textAlign = 'center';
    ctx.fillStyle = '#806A56';
    ctx.font = 'italic 13px system-ui, -apple-system, sans-serif';
    ctx.fillText('No students are currently enrolled in this class/section.', width / 2, emptyY + 25);
  } else {
    rows.forEach((row, idx) => {
      const y = tableY + tableHeaderH + idx * rowH;
      ctx.fillStyle = idx % 2 === 0 ? '#FFFFFF' : '#F8F0E5';
      ctx.fillRect(padX, y, contentW, rowH);

      // Subtle bottom divider
      ctx.strokeStyle = '#E6D8C7';
      ctx.lineWidth = 0.8;
      ctx.beginPath();
      ctx.moveTo(padX, y + rowH);
      ctx.lineTo(padX + contentW, y + rowH);
      ctx.stroke();

      const baselineY = y + 25;

      // S.No
      ctx.textAlign = 'center';
      ctx.fillStyle = '#806A56';
      ctx.font = '600 13px ui-monospace, SFMono-Regular, Menlo, monospace';
      ctx.fillText(row.sno, cols[0].x + cols[0].w / 2, baselineY);

      // Roll Number
      ctx.textAlign = 'left';
      ctx.fillStyle = '#38271C';
      ctx.font = 'bold 13px ui-monospace, SFMono-Regular, Menlo, monospace';
      ctx.fillText(truncateText(ctx, row.rollNumber, cols[1].w - 20), cols[1].x + 14, baselineY);

      // Name
      ctx.fillStyle = '#38271C';
      ctx.font = '600 13.5px system-ui, -apple-system, sans-serif';
      ctx.fillText(truncateText(ctx, row.studentName, cols[2].w - 20), cols[2].x + 14, baselineY);

      // Status
      ctx.fillStyle =
        row.statusTone === 'sage'
          ? '#446342'
          : row.statusTone === 'terracotta'
          ? '#C84B31'
          : row.statusTone === 'amber'
          ? '#92400E'
          : '#38271C';
      ctx.font = 'bold 12px system-ui, -apple-system, sans-serif';
      ctx.fillText(truncateText(ctx, row.statusLabel, cols[3].w - 20), cols[3].x + 14, baselineY);

      // Marks (tabular right-aligned)
      ctx.textAlign = 'right';
      ctx.fillStyle = row.statusTone === 'terracotta' ? '#C84B31' : '#38271C';
      ctx.font = 'bold 13.5px ui-monospace, SFMono-Regular, Menlo, monospace';
      ctx.fillText(row.marksLabel, cols[4].x + cols[4].w - 14, baselineY);

      // Remarks
      ctx.textAlign = 'left';
      ctx.fillStyle = '#806A56';
      ctx.font = '500 12.5px system-ui, -apple-system, sans-serif';
      ctx.fillText(truncateText(ctx, row.remarks, cols[5].w - 20), cols[5].x + 14, baselineY);
    });
  }

  // Outer table border
  const tableTotalH = tableHeaderH + emptyRowCount * rowH;
  ctx.strokeStyle = '#D8C7B4';
  ctx.lineWidth = 1.2;
  ctx.strokeRect(padX, tableY, contentW, tableTotalH);

  // 5. Footer Bar
  const footerY = height - footerH + 14;
  ctx.strokeStyle = '#E6D8C7';
  ctx.lineWidth = 1.2;
  ctx.beginPath();
  ctx.moveTo(padX, footerY);
  ctx.lineTo(padX + contentW, footerY);
  ctx.stroke();

  ctx.textAlign = 'left';
  ctx.fillStyle = '#806A56';
  ctx.font = '600 12px system-ui, -apple-system, sans-serif';
  ctx.fillText(
    'AWKUM ClassHub · Official Department Evaluation Record · Verified Academic Export',
    padX,
    footerY + 26
  );

  ctx.textAlign = 'right';
  ctx.fillText(
    `Generated: ${new Date().toLocaleString('en-US', {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    })}`,
    padX + contentW,
    footerY + 26
  );

  const dataUrl = canvas.toDataURL('image/png');
  return {
    reportId,
    dataUrl,
    filename,
    width,
    height,
  };
}

/**
 * Triggers direct browser download of the generated high-DPI PNG results sheet.
 */
export function downloadAssignmentReportPNG(params: AssignmentReportParams): void {
  const { dataUrl, filename } = generateAssignmentReportPNG(params);
  const link = document.createElement('a');
  link.href = dataUrl;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
}
