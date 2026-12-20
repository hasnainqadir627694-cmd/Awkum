import { AttendanceSession, StudentAttendanceRecord } from './attendanceService';
import { RepresentativeRoleType, StudentGender, normalizeStudentGender } from '../data/adminData';
import {
  ATTENDANCE_INSTITUTION_NAME,
  AttendanceEntryStatus,
  AttendanceShareMethod,
  AttendanceShareStatus,
  DailyAttendanceEntry,
  computeCombinedSectionAttendanceSummary,
  formatDisplayDateFromIso,
  sortAttendanceEntries,
} from './smartAttendancePolicy';

export const ATTENDANCE_IMAGE_MAX_STUDENTS_PER_PAGE = 40; // 20 rows per column x 2 columns

export interface GeneratedAttendanceImage {
  blob: Blob;
  file: File;
  dataUrl: string;
  filename: string;
  pageNumber?: number;
  totalPages?: number;
}

export interface SmartAttendanceImageInput {
  attendanceRecordId: string;
  className: string;
  sectionName?: string;
  assignedClass: string;
  academicSession?: string | null;
  attendanceDate: string;
  displayDate?: string;
  dayOfWeek?: string;
  subjectName?: string | null;
  subjectCode?: string | null;
  teacherName?: string | null;
  room?: string | null;
  displayTime?: string | null;
  crName?: string | null;
  representativeMode?: RepresentativeRoleType;
  genderScope?: StudentGender;
  assistantName?: string | null;
  assistantRollNumber?: string | null;
  isConfirmedByCR: boolean;
  confirmedAt?: string | null;
  entries: ReadonlyArray<
    Pick<DailyAttendanceEntry, 'studentUid' | 'rollNumber' | 'studentName' | 'status'>
  >;
}

/**
 * Pure pagination helper so large classes (e.g., 60–120 students) are split cleanly
 * across readable institutional pages rather than squeezed unreadably onto one image.
 */
export function paginateAttendanceRows<T>(
  rows: ReadonlyArray<T>,
  maxPerPage = ATTENDANCE_IMAGE_MAX_STUDENTS_PER_PAGE
): T[][] {
  if (rows.length === 0) return [[]];
  const pages: T[][] = [];
  for (let i = 0; i < rows.length; i += maxPerPage) {
    pages.push(rows.slice(i, i + maxPerPage));
  }
  return pages;
}

/**
 * Returns a standardized, deterministic filename for an attendance image export.
 */
export function getAttendanceImageFilename(
  session: Pick<AttendanceSession, 'subjectCode' | 'classId' | 'date' | 'startTime'>,
  pageNumber?: number,
  totalPages?: number
): string {
  const code = (session.subjectCode || session.classId || 'ATT')
    .replace(/[^a-zA-Z0-9]/g, '_')
    .toUpperCase();
  const date = String(session.date || '').replace(/[^0-9-]/g, '');
  const time = (session.startTime || 'daily').replace(/[^0-9a-zA-Z]/g, '');
  const pageSuffix =
    totalPages && totalPages > 1 && pageNumber ? `_p${pageNumber}of${totalPages}` : '';
  return `AWKUM_Attendance_${code}_${date}_${time}${pageSuffix}.png`;
}

function drawStatusPill(
  ctx: CanvasRenderingContext2D,
  status: AttendanceEntryStatus,
  badgeX: number,
  badgeY: number,
  badgeWidth: number,
  badgeHeight: number
) {
  let bg = '#F4EFE8';
  let border = '#D8C9B6';
  let text = '#5C4B3B';
  let label = 'Unmarked';

  if (status === 'present') {
    bg = '#EAF2E9';
    border = '#B6D0B4';
    text = '#3E5B3C';
    label = 'Present';
  } else if (status === 'absent') {
    bg = '#FDE8E4';
    border = '#F3BFB4';
    text = '#A9321D';
    label = 'Absent';
  } else if (status === 'late') {
    bg = '#FFF3CD';
    border = '#F0D587';
    text = '#856404';
    label = 'Late';
  }

  ctx.fillStyle = bg;
  ctx.beginPath();
  ctx.roundRect(badgeX, badgeY, badgeWidth, badgeHeight, 10);
  ctx.fill();

  ctx.strokeStyle = border;
  ctx.lineWidth = 1;
  ctx.stroke();

  ctx.fillStyle = text;
  ctx.font = 'bold 12px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText(label, badgeX + badgeWidth / 2, badgeY + 16);
}

/**
 * Generates high-resolution, paginated institutional PNG attendance report image(s)
 * with clean neutral background, AWKUM header, truthful confirmation status badge,
 * CR + Assistant attribution, and clear 2-column student roster.
 */
export async function generatePaginatedAttendanceImages(
  input: SmartAttendanceImageInput
): Promise<GeneratedAttendanceImage[]> {
  const sorted = sortAttendanceEntries(input.entries);
  const pages = paginateAttendanceRows(sorted, ATTENDANCE_IMAGE_MAX_STUDENTS_PER_PAGE);
  const totalPages = pages.length;

  const totalCount = sorted.length;
  let presentCount = 0;
  let absentCount = 0;
  let lateCount = 0;
  let unmarkedCount = 0;
  for (const r of sorted) {
    if (r.status === 'present') presentCount += 1;
    else if (r.status === 'absent') absentCount += 1;
    else if (r.status === 'late') lateCount += 1;
    else unmarkedCount += 1;
  }
  const pct = totalCount > 0 ? Math.round(((presentCount + lateCount) / totalCount) * 100) : 0;

  const results: GeneratedAttendanceImage[] = [];

  for (let pageIdx = 0; pageIdx < pages.length; pageIdx += 1) {
    const pageRows = pages[pageIdx];
    const pageNumber = pageIdx + 1;
    const baseSerial = pageIdx * ATTENDANCE_IMAGE_MAX_STUDENTS_PER_PAGE + 1;

    const colRowCount = Math.max(Math.ceil(pageRows.length / 2), 6);
    const leftStudents = pageRows.slice(0, colRowCount);
    const rightStudents = pageRows.slice(colRowCount);

    const canvasWidth = 1400;
    const headerHeight = 290;
    const rowHeight = 36;
    const tableHeaderHeight = 38;
    const tableHeight = tableHeaderHeight + colRowCount * rowHeight;
    const footerHeight = 165;
    const canvasHeight = headerHeight + tableHeight + footerHeight + 40;

    const canvas = document.createElement('canvas');
    canvas.width = canvasWidth;
    canvas.height = canvasHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('Canvas 2D context is unavailable in this browser.');
    }

    // 1. Clean warm-white institutional background
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, canvasWidth, canvasHeight);

    ctx.strokeStyle = '#E6D8C7';
    ctx.lineWidth = 3;
    ctx.strokeRect(16, 16, canvasWidth - 32, canvasHeight - 32);

    // 2. AWKUM Header Banner
    ctx.fillStyle = '#493222';
    ctx.fillRect(20, 20, canvasWidth - 40, 112);

    ctx.fillStyle = '#FFF9F1';
    ctx.font = 'bold 26px Georgia, "Times New Roman", serif';
    ctx.textAlign = 'center';
    ctx.fillText(ATTENDANCE_INSTITUTION_NAME.toUpperCase(), canvasWidth / 2, 60);

    ctx.font = '600 14px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
    ctx.fillStyle = '#E6D8C7';
    ctx.fillText(
      `AWKUM CLASSHUB · ATTENDANCE REPORT${totalPages > 1 ? ` · PAGE ${pageNumber} OF ${totalPages}` : ''}`,
      canvasWidth / 2,
      86
    );

    const isGRScope =
      input.representativeMode === 'gr' || input.genderScope === 'female';
    const repTag = isGRScope ? 'GR' : 'CR';
    const repFullTitle = isGRScope ? 'Girl Representative' : 'Class Representative';
    const groupSuffix =
      input.genderScope === 'female'
        ? ' · GIRLS TRACK'
        : input.genderScope === 'male'
          ? ' · BOYS TRACK'
          : '';

    // Truthful Confirmation Status Pill inside header
    const statusText = input.isConfirmedByCR
      ? `OFFICIAL STATUS: CONFIRMED BY ${repTag}${groupSuffix}`
      : `STATUS: AWAITING ${repTag} CONFIRMATION (ASSISTANT SUBMISSION)`;
    ctx.font = 'bold 12px monospace';
    ctx.fillStyle = input.isConfirmedByCR ? '#C5DEC3' : '#FDE68A';
    ctx.fillText(`${statusText}  ·  REF: ${input.attendanceRecordId}`, canvasWidth / 2, 112);

    // 3. Session Metadata Box
    ctx.fillStyle = '#FAF6F0';
    ctx.fillRect(20, 136, canvasWidth - 40, 136);
    ctx.strokeStyle = '#EADDCF';
    ctx.lineWidth = 1;
    ctx.strokeRect(20, 136, canvasWidth - 40, 136);

    ctx.textAlign = 'left';
    ctx.fillStyle = '#493222';
    ctx.font = 'bold 21px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
    const subjectLine = input.subjectName
      ? `${input.subjectName}${input.subjectCode ? ` (${input.subjectCode})` : ''}`
      : input.genderScope === 'female'
        ? 'Daily Girls Section Attendance (GR)'
        : input.genderScope === 'male'
          ? 'Daily Boys Section Attendance (CR)'
          : 'Daily Whole-Section Attendance';
    ctx.fillText(subjectLine, 44, 170);

    ctx.font = '600 15px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
    ctx.fillStyle = '#5C4B3B';
    const sectionText = input.sectionName
      ? `${input.className} — ${input.sectionName}`
      : input.assignedClass || input.className;
    ctx.fillText(
      `Class / Section: ${sectionText}   |   Teacher: ${input.teacherName || 'Scheduled Faculty'}`,
      44,
      198
    );

    ctx.font = '500 13px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
    ctx.fillStyle = '#38271C';
    const displayDate = input.displayDate || formatDisplayDateFromIso(input.attendanceDate);
    ctx.fillText(
      `Date: ${displayDate}${input.dayOfWeek ? ` (${input.dayOfWeek})` : ''}   ·   Time: ${input.displayTime || 'Published Schedule'}   ·   Room: ${input.room || 'Assigned Room'}`,
      44,
      224
    );

    ctx.font = '500 12px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
    ctx.fillStyle = '#806A56';
    const attributionLine = input.assistantName
      ? `${repTag}: ${input.crName || `Section ${repTag}`}   ·   Assistant: ${input.assistantName}${input.assistantRollNumber ? ` (${input.assistantRollNumber})` : ''}`
      : `${repFullTitle}: ${input.crName || `Authorized Section ${repTag}`}`;
    ctx.fillText(attributionLine, 44, 248);

    // Right side summary callout
    ctx.textAlign = 'right';
    ctx.fillStyle = '#668064';
    ctx.font = 'bold 18px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
    ctx.fillText(`${presentCount} / ${totalCount} Present`, canvasWidth - 44, 176);

    ctx.font = 'bold 24px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
    ctx.fillStyle = '#493222';
    ctx.fillText(`${pct}% Attendance`, canvasWidth - 44, 210);

    ctx.font = '600 12px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
    ctx.fillStyle = unmarkedCount > 0 ? '#856404' : '#806A56';
    ctx.fillText(
      `Absent: ${absentCount}${lateCount > 0 ? ` · Late: ${lateCount}` : ''}${unmarkedCount > 0 ? ` · Unmarked: ${unmarkedCount}` : ''}`,
      canvasWidth - 44,
      238
    );

    // 4. Two-Column Student Roster
    const tableStartY = headerHeight;
    const colWidth = 650;
    const col1X = 35;
    const col2X = 715;

    const renderColumn = (
      students: ReadonlyArray<
        Pick<DailyAttendanceEntry, 'studentUid' | 'rollNumber' | 'studentName' | 'status'>
      >,
      startX: number,
      startSerial: number
    ) => {
      ctx.fillStyle = '#493222';
      ctx.fillRect(startX, tableStartY, colWidth, tableHeaderHeight);

      ctx.fillStyle = '#FFF9F1';
      ctx.font = 'bold 12px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
      ctx.textAlign = 'left';
      ctx.fillText('S.#', startX + 12, tableStartY + 24);
      ctx.fillText('ROLL NUMBER', startX + 56, tableStartY + 24);
      ctx.fillText('STUDENT NAME', startX + 220, tableStartY + 24);
      ctx.textAlign = 'right';
      ctx.fillText('STATUS', startX + colWidth - 20, tableStartY + 24);

      students.forEach((st, idx) => {
        const rowY = tableStartY + tableHeaderHeight + idx * rowHeight;
        const serial = startSerial + idx;

        ctx.fillStyle = idx % 2 === 0 ? '#FFFFFF' : '#FAF6F0';
        ctx.fillRect(startX, rowY, colWidth, rowHeight);

        ctx.strokeStyle = '#EFE5D8';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(startX, rowY + rowHeight);
        ctx.lineTo(startX + colWidth, rowY + rowHeight);
        ctx.stroke();

        ctx.fillStyle = '#806A56';
        ctx.font = '500 12px monospace';
        ctx.textAlign = 'left';
        ctx.fillText(String(serial).padStart(2, '0'), startX + 12, rowY + 23);

        ctx.fillStyle = '#38271C';
        ctx.font = 'bold 13px monospace';
        ctx.fillText(st.rollNumber || '—', startX + 56, rowY + 23);

        ctx.fillStyle = '#24150E';
        ctx.font = '600 13px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
        const truncatedName =
          st.studentName.length > 26 ? `${st.studentName.slice(0, 24)}…` : st.studentName;
        ctx.fillText(truncatedName, startX + 220, rowY + 23);

        const badgeWidth = 96;
        const badgeHeight = 24;
        const badgeX = startX + colWidth - badgeWidth - 14;
        const badgeY = rowY + (rowHeight - badgeHeight) / 2;
        drawStatusPill(ctx, st.status, badgeX, badgeY, badgeWidth, badgeHeight);
      });

      ctx.strokeStyle = '#E6D8C7';
      ctx.lineWidth = 1.5;
      ctx.strokeRect(
        startX,
        tableStartY,
        colWidth,
        tableHeaderHeight + Math.max(students.length, 1) * rowHeight
      );
    };

    renderColumn(leftStudents, col1X, baseSerial);
    if (rightStudents.length > 0) {
      renderColumn(rightStudents, col2X, baseSerial + leftStudents.length);
    } else {
      ctx.fillStyle = '#FAF6F0';
      ctx.fillRect(col2X, tableStartY, colWidth, tableHeaderHeight + 76);
      ctx.strokeStyle = '#E6D8C7';
      ctx.lineWidth = 1;
      ctx.strokeRect(col2X, tableStartY, colWidth, tableHeaderHeight + 76);
      ctx.fillStyle = '#806A56';
      ctx.font = 'italic 13px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(
        pageRows.length === 0
          ? 'No enrolled students found in this section roster'
          : 'All students for this page are listed in Column 1',
        col2X + colWidth / 2,
        tableStartY + 58
      );
    }

    // 5. Summary Footer (no fabricated signatures or fake seals)
    const footerY = tableStartY + tableHeight + 20;
    ctx.fillStyle = '#FAF6F0';
    ctx.fillRect(20, footerY, canvasWidth - 40, 128);
    ctx.strokeStyle = '#E6D8C7';
    ctx.lineWidth = 1;
    ctx.strokeRect(20, footerY, canvasWidth - 40, 128);

    const renderStatBox = (x: number, label: string, value: string, color: string) => {
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(x, footerY + 18, 125, 90);
      ctx.strokeStyle = '#EADDCF';
      ctx.lineWidth = 1;
      ctx.strokeRect(x, footerY + 18, 125, 90);

      ctx.fillStyle = '#806A56';
      ctx.font = 'bold 11px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(label.toUpperCase(), x + 62.5, footerY + 42);

      ctx.fillStyle = color;
      ctx.font = 'bold 26px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
      ctx.fillText(value, x + 62.5, footerY + 82);
    };

    renderStatBox(40, 'Enrolled', String(totalCount), '#38271C');
    renderStatBox(177, 'Present', String(presentCount), '#3E5B3C');
    renderStatBox(314, 'Absent', String(absentCount), '#A9321D');
    renderStatBox(451, unmarkedCount > 0 ? 'Unmarked' : 'Rate', unmarkedCount > 0 ? String(unmarkedCount) : `${pct}%`, unmarkedCount > 0 ? '#856404' : '#493222');

    ctx.textAlign = 'left';
    ctx.fillStyle = '#493222';
    ctx.font = 'bold 14px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
    ctx.fillText(
      input.isConfirmedByCR
        ? `Official Daily ${input.genderScope === 'female' ? 'Girls ' : input.genderScope === 'male' ? 'Boys ' : ''}Attendance Record (${repTag} Confirmed)`
        : `Attendance Assistant Report (Pending ${repTag} Confirmation)`,
      610,
      footerY + 44
    );

    ctx.fillStyle = '#5C4B3B';
    ctx.font = '12px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
    ctx.fillText(
      input.isConfirmedByCR && input.confirmedAt
        ? `Confirmed by ${input.crName || repTag} at ${new Date(input.confirmedAt).toLocaleString('en-US', { timeZone: 'Asia/Karachi' })} PKT`
        : `Generated at ${new Date().toLocaleString('en-US', { timeZone: 'Asia/Karachi' })} PKT · Awaiting official ${repTag} review`,
      610,
      footerY + 70
    );

    ctx.fillStyle = '#806A56';
    ctx.font = '12px monospace';
    ctx.fillText(
      `AWKUM ClassHub · ${input.genderScope === 'female' ? 'Girls Track (GR)' : input.genderScope === 'male' ? 'Boys Track (CR)' : 'Whole-Section Daily Record'}${totalPages > 1 ? ` · Page ${pageNumber}/${totalPages}` : ''}`,
      610,
      footerY + 96
    );

    const filename = getAttendanceImageFilename(
      {
        subjectCode: input.subjectCode || undefined,
        classId: input.assignedClass || input.className,
        date: input.attendanceDate,
        startTime: input.displayTime ? 'session' : 'daily',
      },
      pageNumber,
      totalPages
    );
    const dataUrl = canvas.toDataURL('image/png');
    const blob: Blob = await new Promise((resolve, reject) => {
      canvas.toBlob((b) => {
        if (b) resolve(b);
        else reject(new Error('Failed to encode attendance report canvas as PNG.'));
      }, 'image/png');
    });
    const file = new File([blob], filename, { type: 'image/png' });

    results.push({
      blob,
      file,
      dataUrl,
      filename,
      pageNumber,
      totalPages,
    });
  }

  return results;
}

/**
 * Backward-compatible single-page image generator for existing CR/GR views.
 */
export async function generateAttendanceRosterImage(
  session: AttendanceSession,
  options?: { representativeMode?: RepresentativeRoleType; genderScope?: StudentGender }
): Promise<GeneratedAttendanceImage> {
  const hasExplicitScope = Boolean(options?.genderScope || options?.representativeMode);
  const scopeIsGR =
    options?.representativeMode === 'gr' || options?.genderScope === 'female';
  const resolvedGenderScope: StudentGender | undefined = hasExplicitScope
    ? options?.genderScope || (scopeIsGR ? 'female' : 'male')
    : undefined;

  const combined = computeCombinedSectionAttendanceSummary({ session });
  const scopedTrack =
    resolvedGenderScope === 'female'
      ? combined.girls
      : resolvedGenderScope === 'male'
        ? combined.boys
        : null;

  const entries = Object.values(session.records || {})
    .filter(
      (r: StudentAttendanceRecord) =>
        !resolvedGenderScope || normalizeStudentGender(r.gender, 'male') === resolvedGenderScope
    )
    .map((r: StudentAttendanceRecord) => ({
      studentUid: r.studentUid || r.studentId || r.rollNumber,
      rollNumber: r.rollNumber,
      studentName: r.studentName,
      status: (r.status === 'absent' ? 'absent' : 'present') as AttendanceEntryStatus,
    }));

  const isConfirmed = scopedTrack
    ? scopedTrack.finalized
    : Boolean(session.finalized || combined.hasAnyTrackFinalized);
  const confirmedAt = scopedTrack
    ? scopedTrack.finalizedAt
    : session.finalizedAt || combined.boys.finalizedAt || combined.girls.finalizedAt || null;
  const repName = scopedTrack
    ? scopedTrack.repName || session.recordedByName
    : combined.authorityLabel || session.recordedByName;

  const pages = await generatePaginatedAttendanceImages({
    attendanceRecordId: session.id,
    className: session.classId,
    assignedClass: session.classId,
    attendanceDate: session.date,
    displayDate: session.displayDate,
    dayOfWeek: session.dayOfWeek,
    subjectName: session.subjectName,
    subjectCode: session.subjectCode,
    teacherName: session.teacherName,
    room: session.room,
    displayTime: session.displayTime || session.startTime,
    crName: repName,
    representativeMode: options?.representativeMode,
    genderScope: resolvedGenderScope,
    isConfirmedByCR: isConfirmed,
    confirmedAt,
    entries,
  });

  return pages[0];
}

/**
 * Triggers clean browser download of one or more generated PNG attendance report images.
 */
export function triggerAttendanceImagesDownload(images: ReadonlyArray<GeneratedAttendanceImage>): void {
  for (const img of images) {
    const link = document.createElement('a');
    link.href = img.dataUrl;
    link.download = img.filename;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  }
}

/**
 * Backward-compatible single download helper.
 */
export async function downloadAttendanceImage(
  session: AttendanceSession,
  options?: { representativeMode?: RepresentativeRoleType; genderScope?: StudentGender }
): Promise<GeneratedAttendanceImage> {
  const result = await generateAttendanceRosterImage(session, options);
  triggerAttendanceImagesDownload([result]);
  return result;
}

/**
 * Opens an external URL cleanly via an anchor element (avoids popup blockers & raw window.open issues).
 */
function navigateExternalLinkSafely(url: string): void {
  const link = document.createElement('a');
  link.href = url;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
}

/**
 * Executes the truthful WhatsApp sharing flow:
 * 1. Preferred: Web Share API with PNG file(s) and dynamic message text (supported mobile browsers).
 * 2. Fallback: Downloads PNG file(s) + opens `https://wa.me/{waDigits}?text=...` with pre-filled message.
 *
 * IMPORTANT: Never falsely claims "Sent/Delivered" solely because WhatsApp opened!
 * Returns `whatsapp_opened` or `share_prepared` so the UI prompts the user to explicitly confirm
 * once they actually send the message in WhatsApp.
 */
export async function executeWhatsAppReportShare(params: {
  images: ReadonlyArray<GeneratedAttendanceImage>;
  waDigits: string;
  whatsappMessage: string;
  teacherName: string;
  subjectName: string;
}): Promise<{
  success: boolean;
  method: AttendanceShareMethod;
  shareStatus: AttendanceShareStatus;
  message: string;
  waUrl?: string;
}> {
  const { images, waDigits, whatsappMessage, teacherName, subjectName } = params;
  const files = images.map((i) => i.file);
  const cleanDigits = String(waDigits || '').replace(/[^0-9]/g, '');

  // 1. Try Web Share API with File attachments
  if (typeof navigator !== 'undefined' && typeof navigator.canShare === 'function' && files.length > 0) {
    try {
      const shareData: ShareData = {
        title: `AWKUM Attendance — ${subjectName}`,
        text: whatsappMessage,
        files,
      };
      if (navigator.canShare(shareData)) {
        await navigator.share(shareData);
        return {
          success: true,
          method: 'web_share',
          shareStatus: 'whatsapp_opened',
          message: `Share sheet opened with ${files.length} attendance PNG image(s) for ${teacherName}. Once sent in WhatsApp, click "Confirm Sent" to update the share status.`,
        };
      }
    } catch (err: any) {
      if (err?.name === 'AbortError') {
        return {
          success: false,
          method: 'web_share',
          shareStatus: 'share_prepared',
          message: 'Share dialog was dismissed before sending. You can try again or download the PNG.',
        };
      }
      // Fall through to download + wa.me link
    }
  }

  // 2. Fallback: download PNG image(s) so user can attach immediately
  triggerAttendanceImagesDownload(images);

  // 3. Open verified WhatsApp deep link if valid digits exist
  if (cleanDigits.length >= 10) {
    const waUrl = `https://wa.me/${cleanDigits}?text=${encodeURIComponent(whatsappMessage)}`;
    navigateExternalLinkSafely(waUrl);
    return {
      success: true,
      method: 'wa_link',
      shareStatus: 'whatsapp_opened',
      waUrl,
      message: `Attendance PNG (${images.length} page${images.length > 1 ? 's' : ''}) downloaded and WhatsApp chat opened for ${teacherName}. Attach the downloaded PNG in WhatsApp, then click "Confirm Sent".`,
    };
  }

  return {
    success: false,
    method: 'download_only',
    shareStatus: 'share_failed',
    message:
      'Teacher WhatsApp number is unavailable. The attendance report PNG has been downloaded to your device for manual forwarding.',
  };
}

/**
 * Backward-compatible wrapper for existing CR/GR quick-share callers.
 */
export async function shareAttendanceOnWhatsApp(
  session: AttendanceSession,
  teacherWhatsAppNumber?: string,
  options?: { representativeMode?: RepresentativeRoleType; genderScope?: StudentGender }
): Promise<{
  success: boolean;
  method: AttendanceShareMethod;
  message: string;
}> {
  const hasExplicitScope = Boolean(options?.genderScope || options?.representativeMode);
  const scopeIsGR =
    options?.representativeMode === 'gr' || options?.genderScope === 'female';
  const resolvedGenderScope: StudentGender | undefined = hasExplicitScope
    ? options?.genderScope || (scopeIsGR ? 'female' : 'male')
    : undefined;
  const combined = computeCombinedSectionAttendanceSummary({ session });
  const scopedTrack =
    resolvedGenderScope === 'female'
      ? combined.girls
      : resolvedGenderScope === 'male'
        ? combined.boys
        : null;

  const imgResult = await generateAttendanceRosterImage(session, options);
  const trackLabel =
    resolvedGenderScope === 'female'
      ? 'Girls Track (GR)'
      : resolvedGenderScope === 'male'
        ? 'Boys Track (CR)'
        : 'Combined Section';
  const totalCount = scopedTrack ? scopedTrack.enrolled : combined.combinedEnrolled || session.totalEnrolled;
  const presentCount = scopedTrack ? scopedTrack.present : combined.combinedPresent || session.presentCount;
  const absentCount = scopedTrack ? scopedTrack.absent : combined.combinedAbsent || session.absentCount;
  const repLabel = scopedTrack
    ? `${scopedTrack.repName || session.recordedByName || (scopeIsGR ? 'Girl Representative' : 'Class Representative')} (${scopeIsGR ? 'GR' : 'CR'})`
    : combined.authorityLabel || session.recordedByName || 'Class Representative';
  const isConfirmed = scopedTrack ? scopedTrack.finalized : Boolean(session.finalized);
  const statusLine = scopedTrack
    ? isConfirmed
      ? `Official ${resolvedGenderScope === 'female' ? 'Girls' : 'Boys'} Attendance Confirmed by ${scopeIsGR ? 'GR' : 'CR'}`
      : `Pending ${scopeIsGR ? 'GR' : 'CR'} Confirmation`
    : combined.statusLabel;

  const messageText = `Assalam-o-Alaikum ${session.teacherName || 'Sir/Madam'},

Please find attached the class attendance report (${trackLabel}):
Class / Section: ${session.classId}
Subject: ${session.subjectName || 'Course Session'}
Date: ${session.displayDate || session.date}
Total Students: ${totalCount}
Present: ${presentCount}
Absent: ${absentCount}
Marked By: ${repLabel}
Status: ${statusLine}

— AWKUM ClassHub`;

  const cleanPhone = (teacherWhatsAppNumber || session.teacherWhatsappNumber || '').replace(
    /[^0-9]/g,
    ''
  );
  const res = await executeWhatsAppReportShare({
    images: [imgResult],
    waDigits: cleanPhone,
    whatsappMessage: messageText,
    teacherName: session.teacherName || 'Teacher',
    subjectName: session.subjectName || session.classId,
  });

  return {
    success: res.success,
    method: res.method,
    message: res.message,
  };
}
