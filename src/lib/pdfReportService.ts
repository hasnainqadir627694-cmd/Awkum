import jsPDF from 'jspdf';
import autoTable from 'jspdf-autotable';
import { AttendanceSession } from './attendanceService';
import { db } from './firebase';
import { doc, updateDoc } from 'firebase/firestore';
import { AssignmentItem } from '../data/portalData';
import { SubjectConfig, AdminUser } from '../data/adminData';
import { ClassStudentItem } from '../data/classRosterData';
import { TeacherSubmissionItem } from './teacherService';
import { RepresentativeRoleType, StudentGender, normalizeStudentGender } from '../data/adminData';
import { computeCombinedSectionAttendanceSummary } from './smartAttendancePolicy';
import {
  isPhysicalAssignment,
  matchStudentSubmission,
  resolveAssignmentDeadlineEpoch,
} from './assignmentSubmissionPolicy';

export interface GeneratedReportResult {
  reportId: string;
  blob: Blob;
  dataUri: string;
  filename: string;
}

export interface AttendancePdfOptions {
  representativeMode?: RepresentativeRoleType;
  genderScope?: StudentGender;
}

export interface AssignmentReportParams {
  assignment: AssignmentItem;
  subject: SubjectConfig;
  teacher: AdminUser;
  eligibleRoster: ClassStudentItem[];
  submissions: TeacherSubmissionItem[];
}

/**
 * Verifies whether the requested track (CR Boys, GR Girls, or Combined) is finalized
 * before allowing official PDF generation/download.
 */
export function isAttendanceTrackFinalizedForPdf(
  session: AttendanceSession | null | undefined,
  options?: AttendancePdfOptions
): boolean {
  if (!session) return false;
  const hasExplicitScope = Boolean(options?.genderScope || options?.representativeMode);
  const scopeIsGR =
    options?.representativeMode === 'gr' || options?.genderScope === 'female';

  if (!hasExplicitScope) {
    return Boolean(
      session.finalized ||
        session.maleTrack?.finalized ||
        session.femaleTrack?.finalized
    );
  }
  if (scopeIsGR) {
    return Boolean(session.femaleTrack?.finalized);
  }
  return Boolean(
    session.maleTrack?.finalized || (!session.femaleTrack && session.finalized)
  );
}

/**
 * Generates an authoritative, professional A4 attendance PDF report for a finalized daily whole-class
 * or gender-scoped (CR Boys / GR Girls) session
 */
export function generateAttendancePDF(
  session: AttendanceSession,
  options?: AttendancePdfOptions
): GeneratedReportResult {
  const doc = new jsPDF({
    orientation: 'portrait',
    unit: 'mm',
    format: 'a4',
  });

  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();

  const hasExplicitScope = Boolean(options?.genderScope || options?.representativeMode);
  const scopeIsGR =
    options?.representativeMode === 'gr' || options?.genderScope === 'female';
  const resolvedScopeGender: StudentGender | null = hasExplicitScope
    ? options?.genderScope || (scopeIsGR ? 'female' : 'male')
    : null;

  const combined = computeCombinedSectionAttendanceSummary({ session });

  const allRecords = Object.values(session.records || {}).sort((a, b) =>
    a.rollNumber.localeCompare(b.rollNumber)
  );
  const recordsList = resolvedScopeGender
    ? allRecords.filter(
        (rec) => normalizeStudentGender(rec.gender, 'male') === resolvedScopeGender
      )
    : allRecords;

  const scopedTrack =
    resolvedScopeGender === 'female'
      ? combined.girls
      : resolvedScopeGender === 'male'
        ? combined.boys
        : null;

  const totalEnrolledDisplay = scopedTrack
    ? scopedTrack.enrolled || recordsList.length
    : combined.combinedEnrolled || session.totalEnrolled;
  const presentDisplay = scopedTrack
    ? scopedTrack.present
    : combined.hasAnyTrackFinalized
      ? combined.combinedPresent
      : session.presentCount;
  const absentDisplay = scopedTrack
    ? scopedTrack.absent
    : combined.hasAnyTrackFinalized
      ? combined.combinedAbsent
      : session.absentCount;
  const percentageDisplay = scopedTrack
    ? scopedTrack.percentage
    : combined.hasAnyTrackFinalized
      ? combined.combinedPercentage
      : session.attendancePercentage;

  const cleanSubject = (session.subjectName || '').replace(/[^a-zA-Z0-9_-]/g, '_');
  const cleanTime = (session.startTime || '').replace(':', '');
  const scopeSlug = resolvedScopeGender
    ? resolvedScopeGender === 'female'
      ? 'GR_Girls_'
      : 'CR_Boys_'
    : '';
  const reportId = session.subjectName
    ? `REP-${session.classId.replace(/\s+/g, '')}-${(session.subjectCode || cleanSubject).substring(0, 8)}-${session.date.replace(/-/g, '')}${cleanTime ? '-' + cleanTime : ''}-V${(session.revisions?.length || 0) + 1}`
    : `REP-${session.classId.replace(/\s+/g, '')}-${session.date.replace(/-/g, '')}-V${(session.revisions?.length || 0) + 1}`;

  const filename = session.subjectName
    ? `${scopeSlug}${cleanSubject || 'Subject'}_Attendance_${session.classId.replace(/\s+/g, '_')}_${session.date}${cleanTime ? '_' + cleanTime : ''}.pdf`
    : `AWKUM_${scopeSlug}Attendance_${session.classId.replace(/\s+/g, '_')}_${session.date}.pdf`;

  // 1. Header Banner & University Identification
  doc.setFillColor(73, 50, 34); // Espresso Brown #493222
  doc.rect(0, 0, pageWidth, 28, 'F');

  doc.setTextColor(255, 249, 241); // Warm Cream #FFF9F1
  doc.setFont('times', 'bold');
  doc.setFontSize(16);
  doc.text('ABDUL WALI KHAN UNIVERSITY MARDAN', pageWidth / 2, 11, { align: 'center' });

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(9);
  doc.text('Department of Computer Science & Software Engineering · Garden Campus', pageWidth / 2, 17, { align: 'center' });

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(9);
  let headerTitle: string;
  if (session.subjectName) {
    const scopeTitlePrefix = resolvedScopeGender
      ? resolvedScopeGender === 'female'
        ? 'GIRLS (GR) '
        : 'BOYS (CR) '
      : '';
    headerTitle = `OFFICIAL SUBJECT ${scopeTitlePrefix}ATTENDANCE REPORT — ${session.subjectName.toUpperCase()}`;
  } else if (resolvedScopeGender === 'female') {
    headerTitle = 'GIRL REPRESENTATIVE (GR) OFFICIAL ATTENDANCE REPORT';
  } else if (resolvedScopeGender === 'male') {
    headerTitle = 'CLASS REPRESENTATIVE (CR) OFFICIAL ATTENDANCE REPORT';
  } else if (combined.boys.finalized && combined.girls.finalized) {
    headerTitle = 'COMBINED SECTION OFFICIAL ATTENDANCE REPORT (CR & GR)';
  } else if (combined.girls.finalized && !combined.boys.finalized) {
    headerTitle = 'GIRL REPRESENTATIVE (GR) OFFICIAL ATTENDANCE REPORT';
  } else {
    headerTitle = 'CLASS REPRESENTATIVE (CR) OFFICIAL ATTENDANCE REPORT';
  }
  doc.text(headerTitle, pageWidth / 2, 23, { align: 'center' });

  const recordedByLabel = scopedTrack
    ? `${scopedTrack.repName || session.recordedByName || (resolvedScopeGender === 'female' ? 'Section GR' : 'Section CR')} (${resolvedScopeGender === 'female' ? 'GR' : 'CR'})`
    : combined.authorityLabel;
  const recordedEmailLabel = scopedTrack
    ? scopedTrack.repEmail || session.recordedByEmail || 'Verified Representative'
    : combined.boys.finalized && combined.girls.finalized
      ? 'CR (Boys) & GR (Girls) Verified'
      : combined.boys.repEmail || combined.girls.repEmail || session.recordedByEmail || 'Verified Representative';
  const finalizedLabel = scopedTrack
    ? scopedTrack.finalizedAt || session.finalizedAt
    : combined.boys.finalizedAt || combined.girls.finalizedAt || session.finalizedAt;

  // 2. Report Metadata Card
  const cardHeight = session.subjectName ? 36 : 30;
  doc.setFillColor(248, 240, 229); // Cream background #F8F0E5
  doc.setDrawColor(230, 216, 199); // Border #E6D8C7
  doc.roundedRect(14, 34, pageWidth - 28, cardHeight, 2, 2, 'FD');

  doc.setTextColor(56, 39, 28); // #38271C
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(10.5);

  if (session.subjectName) {
    doc.text(`Subject: ${session.subjectName} (${session.subjectCode || 'N/A'})`, 20, 41);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(9);
    doc.text(`Class: ${session.classId}  |  Slot: ${session.displayTime || (session.startTime ? `${session.startTime} - ${session.endTime}` : 'Scheduled Class')}`, 20, 48);
    doc.text(`Room: ${session.room || 'Department Classroom'}  |  Teacher: ${session.teacherName || 'Assigned Instructor'}`, 20, 55);
    doc.text(`Date: ${session.displayDate} (${session.dayOfWeek})`, 20, 62);

    doc.text(`Recorded By: ${recordedByLabel}`, 115, 41);
    doc.text(`Email: ${recordedEmailLabel}`, 115, 48);
    doc.text(`Finalized: ${finalizedLabel}`, 115, 55);
    doc.text(`Report ID: ${reportId}`, 115, 62);
  } else {
    doc.text(`Class: ${session.classId}`, 20, 42);
    doc.text(`Date: ${session.displayDate} (${session.dayOfWeek})`, 20, 49);
    doc.text(`Report ID: ${reportId}`, 20, 56);

    doc.setFont('helvetica', 'normal');
    doc.setFontSize(9.5);
    doc.text(`Recorded By: ${recordedByLabel}`, 110, 42);
    doc.text(`Verification: ${recordedEmailLabel}`, 110, 49);
    doc.text(`Finalized: ${finalizedLabel}`, 110, 56);
  }

  // 3. Metrics Summary Badges
  const metricsY = session.subjectName ? 74 : 69;
  const colWidth = (pageWidth - 28 - 9) / 4;

  const metrics = [
    { label: 'TOTAL ENROLLED', val: `${totalEnrolledDisplay}`, fill: [255, 255, 255], text: [56, 39, 28] },
    { label: 'PRESENT TODAY', val: `${presentDisplay}`, fill: [234, 242, 233], text: [102, 128, 100] },
    { label: 'ABSENT TODAY', val: `${absentDisplay}`, fill: [253, 232, 228], text: [200, 75, 49] },
    { label: 'ATTENDANCE RATE', val: `${percentageDisplay}%`, fill: [239, 227, 211], text: [73, 50, 34] },
  ];

  metrics.forEach((m, idx) => {
    const x = 14 + idx * (colWidth + 3);
    doc.setFillColor(m.fill[0], m.fill[1], m.fill[2]);
    doc.setDrawColor(230, 216, 199);
    doc.roundedRect(x, metricsY, colWidth, 16, 2, 2, 'FD');

    doc.setFont('helvetica', 'bold');
    doc.setFontSize(7);
    doc.setTextColor(128, 106, 86);
    doc.text(m.label, x + colWidth / 2, metricsY + 5.5, { align: 'center' });

    doc.setFont('helvetica', 'bold');
    doc.setFontSize(13);
    doc.setTextColor(m.text[0], m.text[1], m.text[2]);
    doc.text(m.val, x + colWidth / 2, metricsY + 12.5, { align: 'center' });
  });

  // Combined Boys (CR) + Girls (GR) breakdown bar when generating combined section PDF
  let tableStartY = session.subjectName ? 96 : 90;
  const showCombinedBreakdown =
    !resolvedScopeGender &&
    Boolean(session.maleTrack || session.femaleTrack || (combined.boys.enrolled > 0 && combined.girls.enrolled > 0));

  if (showCombinedBreakdown) {
    const breakdownY = metricsY + 19;
    doc.setFillColor(248, 240, 229);
    doc.setDrawColor(230, 216, 199);
    doc.roundedRect(14, breakdownY, pageWidth - 28, 9, 1.5, 1.5, 'FD');
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(7.8);
    doc.setTextColor(73, 50, 34);
    const boysSummary = combined.boys.finalized
      ? `Boys (CR): ${combined.boys.present}/${combined.boys.enrolled} Present (${combined.boys.percentage}%)`
      : 'Boys (CR): Awaiting CR';
    const girlsSummary = combined.girls.finalized
      ? `Girls (GR): ${combined.girls.present}/${combined.girls.enrolled} Present (${combined.girls.percentage}%)`
      : 'Girls (GR): Awaiting GR';
    doc.text(`${boysSummary}   |   ${girlsSummary}   |   Status: ${combined.statusLabel}`, 18, breakdownY + 5.8);
    tableStartY += 12;
  }

  // If there are revisions/corrections, indicate at top
  if (session.revisions && session.revisions.length > 0) {
    const latestRev = session.revisions[session.revisions.length - 1];
    const revY = tableStartY;
    doc.setFillColor(255, 243, 205); // Warning yellow
    doc.setDrawColor(240, 213, 151);
    doc.roundedRect(14, revY, pageWidth - 28, 10, 1.5, 1.5, 'FD');
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(8);
    doc.setTextColor(133, 100, 4);
    doc.text(`Official Correction Revision #${session.revisions.length} - Reason: ${latestRev.reason} (Amended by ${latestRev.revisedBy})`, 18, revY + 6.5);
    tableStartY += 13;
  }

  // 4. Student Attendance Table with autoTable
  const tableBody = recordsList.map((rec, index) => {
    const recGender = normalizeStudentGender(rec.gender, 'male');
    const nameWithGroup = resolvedScopeGender
      ? rec.studentName
      : `${rec.studentName} (${recGender === 'female' ? 'Girl' : 'Boy'})`;
    const statusLabel =
      rec.status === 'present' ? 'PRESENT' : rec.status === 'unmarked' ? 'UNMARKED' : 'ABSENT';
    const defaultNote =
      rec.status === 'present' ? 'Attended' : rec.status === 'unmarked' ? 'Unmarked' : 'Unexcused';
    return [
      index + 1,
      rec.rollNumber,
      nameWithGroup,
      statusLabel,
      rec.notes || defaultNote,
    ];
  });

  autoTable(doc, {
    startY: tableStartY,
    margin: { left: 14, right: 14, bottom: 20 },
    head: [['S.No', 'Roll Number', 'Student Full Name', 'Attendance Status', 'Remarks / Notes']],
    body: tableBody,
    theme: 'plain',
    headStyles: {
      fillColor: [73, 50, 34],
      textColor: [255, 249, 241],
      fontStyle: 'bold',
      fontSize: 8.5,
      halign: 'left',
      cellPadding: 2.5,
    },
    bodyStyles: {
      fontSize: 8,
      cellPadding: 2,
      textColor: [56, 39, 28],
    },
    alternateRowStyles: {
      fillColor: [248, 240, 229], // #F8F0E5
    },
    columnStyles: {
      0: { cellWidth: 14, halign: 'center' },
      1: { cellWidth: 32, fontStyle: 'bold' },
      2: { cellWidth: 70 },
      3: { cellWidth: 32, fontStyle: 'bold' },
      4: { cellWidth: 'auto' },
    },
    didParseCell: (data) => {
      // Color-code attendance status
      if (data.section === 'body' && data.column.index === 3) {
        if (data.cell.raw === 'PRESENT') {
          data.cell.styles.textColor = [102, 128, 100]; // Olive green
        } else if (data.cell.raw === 'ABSENT') {
          data.cell.styles.textColor = [200, 75, 49]; // Red
        } else if (data.cell.raw === 'UNMARKED') {
          data.cell.styles.textColor = [133, 100, 4]; // Amber
        }
      }
    },
    didDrawPage: (data) => {
      // Footer on every page
      const pageStr = `Page ${data.pageNumber} of ${doc.getNumberOfPages()}`;
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(7.5);
      doc.setTextColor(128, 106, 86);
      doc.text('AWKUM ClassHub · Official Department Attendance Archive · Verification: Validated', 14, pageHeight - 8);
      doc.text(pageStr, pageWidth - 14, pageHeight - 8, { align: 'right' });
      doc.setDrawColor(230, 216, 199);
      doc.line(14, pageHeight - 12, pageWidth - 14, pageHeight - 12);
    },
  });

  const blob = doc.output('blob');
  const dataUri = doc.output('datauristring');

  return {
    reportId,
    blob,
    dataUri,
    filename,
  };
}

/**
 * Initiates direct browser download of the attendance PDF only when finalized.
 */
export function downloadAttendancePDF(
  session: AttendanceSession,
  options?: AttendancePdfOptions
): boolean {
  if (!isAttendanceTrackFinalizedForPdf(session, options)) {
    return false;
  }
  const { blob, filename } = generateAttendancePDF(session, options);
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 2000);
  return true;
}

/**
 * Updates attendance session metadata with generated PDF report
 */
export async function markReportGenerated(session: AttendanceSession): Promise<void> {
  if (db) {
    try {
      const docRef = doc(db, 'attendanceSessions', session.id);
      await updateDoc(docRef, {
        pdfReportStatus: 'generated',
        pdfGeneratedAt: new Date().toISOString(),
      });
    } catch (err) {
      console.info('[PDF Service] Report status record notice:', err);
    }
  }
}

/**
 * Generates and downloads Weekly Attendance Report PDF in landscape format
 */
export function generateWeeklyAttendancePDF(
  classId: string,
  startDate: string,
  endDate: string,
  year: string,
  roster: { id: string; uid?: string; name: string; rollNumber: string }[],
  sessions: AttendanceSession[],
  options?: AttendancePdfOptions
): boolean {
  const finalizedSessions = sessions.filter((s) =>
    isAttendanceTrackFinalizedForPdf(s, options)
  );
  if (finalizedSessions.length === 0) {
    return false;
  }
  const doc = new jsPDF({ orientation: 'landscape', unit: 'mm', format: 'a4' });
  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const filename = `AWKUM_Weekly_Attendance_${classId.replace(/\s+/g, '_')}_${startDate}_${endDate}.pdf`;

  doc.setFillColor(73, 50, 34);
  doc.rect(0, 0, pageWidth, 24, 'F');
  doc.setTextColor(255, 249, 241);
  doc.setFont('times', 'bold');
  doc.setFontSize(15);
  doc.text('ABDUL WALI KHAN UNIVERSITY MARDAN', pageWidth / 2, 9, { align: 'center' });
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(8.5);
  doc.text(`Weekly Attendance Report · Class: ${classId} · Range: ${startDate} - ${endDate}, ${year}`, pageWidth / 2, 17, { align: 'center' });

  const tableBody = roster.map((st, index) => {
    let presentCount = 0;
    let absentCount = 0;
    finalizedSessions.forEach(s => {
      const rec =
        s.records?.[st.rollNumber] ||
        Object.values(s.records || {}).find(
          (r) =>
            (st.uid && r.studentUid === st.uid) ||
            (st.id && r.studentId === st.id) ||
            r.rollNumber === st.rollNumber
        );
      if (!rec || rec.status === 'unmarked') return;
      if (rec.status === 'present') presentCount++;
      else if (rec.status === 'absent') absentCount++;
    });
    const markedTotal = presentCount + absentCount;
    const rate = markedTotal > 0 ? `${Math.round((presentCount / markedTotal) * 100)}%` : '—';
    return [index + 1, st.rollNumber, st.name, presentCount, absentCount, rate];
  });

  autoTable(doc, {
    startY: 32,
    margin: { left: 14, right: 14, bottom: 20 },
    head: [['S.No', 'Roll Number', 'Student Full Name', 'Total Present', 'Total Absent', 'Weekly Rate']],
    body: tableBody,
    theme: 'plain',
    headStyles: { fillColor: [73, 50, 34], textColor: [255, 249, 241], fontSize: 8.5 },
    bodyStyles: { fontSize: 8, textColor: [56, 39, 28] },
    alternateRowStyles: { fillColor: [248, 240, 229] },
    didDrawPage: (data) => {
      const pageStr = `Page ${data.pageNumber} of ${doc.getNumberOfPages()}`;
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(7.5);
      doc.setTextColor(128, 106, 86);
      doc.text('AWKUM ClassHub · Official Weekly Attendance Summary', 14, pageHeight - 8);
      doc.text(pageStr, pageWidth - 14, pageHeight - 8, { align: 'right' });
    },
  });

  const blob = doc.output('blob');
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 2000);
  return true;
}

/**
 * Generates and downloads Monthly Attendance Report PDF in landscape format
 */
export function generateMonthlyAttendancePDF(
  classId: string,
  monthName: string,
  year: string,
  roster: { id: string; uid?: string; name: string; rollNumber: string }[],
  sessions: AttendanceSession[],
  options?: AttendancePdfOptions
): boolean {
  const finalizedSessions = sessions.filter((s) =>
    isAttendanceTrackFinalizedForPdf(s, options)
  );
  if (finalizedSessions.length === 0) {
    return false;
  }
  const doc = new jsPDF({ orientation: 'landscape', unit: 'mm', format: 'a4' });
  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const filename = `AWKUM_Monthly_Attendance_${classId.replace(/\s+/g, '_')}_${monthName}_${year}.pdf`;

  doc.setFillColor(73, 50, 34);
  doc.rect(0, 0, pageWidth, 24, 'F');
  doc.setTextColor(255, 249, 241);
  doc.setFont('times', 'bold');
  doc.setFontSize(15);
  doc.text('ABDUL WALI KHAN UNIVERSITY MARDAN', pageWidth / 2, 9, { align: 'center' });
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(8.5);
  doc.text(`Monthly Attendance Report · Class: ${classId} · Month: ${monthName} ${year}`, pageWidth / 2, 17, { align: 'center' });

  const tableBody = roster.map((st, index) => {
    let presentCount = 0;
    let absentCount = 0;
    finalizedSessions.forEach(s => {
      const rec =
        s.records?.[st.rollNumber] ||
        Object.values(s.records || {}).find(
          (r) =>
            (st.uid && r.studentUid === st.uid) ||
            (st.id && r.studentId === st.id) ||
            r.rollNumber === st.rollNumber
        );
      if (!rec || rec.status === 'unmarked') return;
      if (rec.status === 'present') presentCount++;
      else if (rec.status === 'absent') absentCount++;
    });
    const markedTotal = presentCount + absentCount;
    const rate = markedTotal > 0 ? `${Math.round((presentCount / markedTotal) * 100)}%` : '—';
    return [index + 1, st.rollNumber, st.name, presentCount, absentCount, rate];
  });

  autoTable(doc, {
    startY: 32,
    margin: { left: 14, right: 14, bottom: 20 },
    head: [['S.No', 'Roll Number', 'Student Full Name', 'Total Present', 'Total Absent', 'Monthly Rate']],
    body: tableBody,
    theme: 'plain',
    headStyles: { fillColor: [73, 50, 34], textColor: [255, 249, 241], fontSize: 8.5 },
    bodyStyles: { fontSize: 8, textColor: [56, 39, 28] },
    alternateRowStyles: { fillColor: [248, 240, 229] },
    didDrawPage: (data) => {
      const pageStr = `Page ${data.pageNumber} of ${doc.getNumberOfPages()}`;
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(7.5);
      doc.setTextColor(128, 106, 86);
      doc.text('AWKUM ClassHub · Official Monthly Attendance Summary', 14, pageHeight - 8);
      doc.text(pageStr, pageWidth - 14, pageHeight - 8, { align: 'right' });
    },
  });

  const blob = doc.output('blob');
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 2000);
  return true;
}

/**
 * Generates an authoritative, professional A4 assignment submission and marks evaluation report
 */
export function generateAssignmentReportPDF(
  params: AssignmentReportParams
): GeneratedReportResult {
  const { assignment, subject, teacher, eligibleRoster, submissions } = params;

  const doc = new jsPDF({
    orientation: 'portrait',
    unit: 'mm',
    format: 'a4',
  });

  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const maxMarks = assignment.totalMarks || 10;
  const physicalMode = isPhysicalAssignment(assignment);

  const nowEpoch = Date.now();
  const deadlineEpoch = resolveAssignmentDeadlineEpoch(assignment);

  const isClosed =
    assignment.status === 'closed' || (deadlineEpoch > 0 && nowEpoch > deadlineEpoch);

  const reportStatus = physicalMode
    ? assignment.resultsFinalized
      ? `FINALIZED & PUBLISHED (${
          assignment.resultsFinalizedAt
            ? new Date(assignment.resultsFinalizedAt).toLocaleDateString('en-US', {
                month: 'short',
                day: 'numeric',
                year: 'numeric',
              })
            : 'Published'
        })`
      : 'DRAFT GRADING SHEET (Unmarked Not Finalized)'
    : isClosed
    ? 'FINAL ARCHIVE (Submissions Closed)'
    : 'PRELIMINARY AUDIT (Submissions Active)';

  const targetClassLabel = assignment.targetClass || subject.assignedClass || 'Universal';
  const cleanClassCode = targetClassLabel.replace(/[^a-zA-Z0-9]/g, '') || 'Section';
  const safeSubjCode =
    String(subject.code || subject.name || 'COURSE')
      .replace(/[^a-zA-Z0-9_-]/g, '')
      .slice(0, 14) || 'COURSE';
  const reportId = `ASG-${cleanClassCode}-${safeSubjCode}-${assignment.id.slice(-6).toUpperCase()}`;
  const modeSlug = physicalMode ? 'Physical_Results' : 'Assignment';
  const filename = `AWKUM_${modeSlug}_${cleanClassCode}_${safeSubjCode}_${assignment.title.replace(/[^a-zA-Z0-9]/g, '_').slice(0, 20)}.pdf`;

  // 1. Header Banner & University Identification
  doc.setFillColor(73, 50, 34); // Espresso Brown #493222
  doc.rect(0, 0, pageWidth, 28, 'F');

  doc.setTextColor(255, 249, 241); // Warm Cream #FFF9F1
  doc.setFont('times', 'bold');
  doc.setFontSize(16);
  doc.text('ABDUL WALI KHAN UNIVERSITY MARDAN', pageWidth / 2, 11, { align: 'center' });

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(8.5);
  doc.text('Department of Computer Science & Software Engineering · Garden Campus', pageWidth / 2, 17, { align: 'center' });

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(9);
  doc.text(
    physicalMode
      ? 'OFFICIAL PHYSICAL ASSIGNMENT EVALUATION & MARKS SHEET'
      : 'OFFICIAL ASSIGNMENT EVALUATION & SUBMISSION ARCHIVE',
    pageWidth / 2,
    23,
    { align: 'center' }
  );

  // 2. Report Metadata Card
  doc.setFillColor(248, 240, 229); // Cream background #F8F0E5
  doc.setDrawColor(230, 216, 199); // Border #E6D8C7
  doc.roundedRect(14, 33, pageWidth - 28, 35, 2, 2, 'FD');

  doc.setTextColor(56, 39, 28); // #38271C
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(10);
  doc.text(`Subject: ${subject.name} (${subject.code})`, 19, 40.5);
  doc.text(`Assignment: ${assignment.title}`, 19, 46.5);

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(8.5);
  doc.setTextColor(128, 106, 86);
  doc.text(`Class Scope: ${targetClassLabel}`, 19, 52.5);
  doc.text(
    `Mode: ${physicalMode ? 'Physical / Hardcopy (Teacher-Controlled)' : 'Online Student Submission'}`,
    19,
    58
  );
  doc.text(`Status: ${reportStatus}`, 19, 63.5);

  doc.setTextColor(56, 39, 28);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(9);
  doc.text(`Instructor: ${teacher.name || assignment.teacher || 'Faculty Teacher'}`, 115, 40.5);

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(8.5);
  doc.setTextColor(128, 106, 86);
  doc.text(`Email: ${teacher.email || assignment.teacherEmail || 'faculty@awkum.edu.pk'}`, 115, 46.5);
  doc.text(`Due Date: ${assignment.dueDate} ${assignment.dueTime ? `(${assignment.dueTime})` : ''}`, 115, 52.5);
  doc.text(`Total Marks: ${maxMarks} Points`, 115, 58);
  doc.text(`Report ID: ${reportId}`, 115, 63.5);

  const metricsY = 72;
  const metricBoxWidth = (pageWidth - 28 - 12.5) / 6;

  if (physicalMode) {
    // Physical Mode: Authoritative section roster sorted by Roll Number
    const sortedRoster = [...eligibleRoster].sort((a, b) =>
      (a.rollNumber || '').localeCompare(b.rollNumber || '', undefined, {
        numeric: true,
        sensitivity: 'base',
      })
    );

    let physicallySubmittedCount = 0;
    let notSubmittedZeroCount = 0;
    let pendingUnmarkedCount = 0;
    const scoreValues: number[] = [];
    const tableRows: any[][] = [];

    sortedRoster.forEach((st, idx) => {
      const sub = matchStudentSubmission(st, submissions);
      const isMarkedPhysical = Boolean(
        sub &&
          sub.grade !== undefined &&
          sub.grade !== null &&
          sub.grade !== '' &&
          !(sub.autoZeroed && !sub.submittedPhysically)
      );
      const isAutoZero =
        !isMarkedPhysical && (Boolean(sub?.autoZeroed) || Boolean(assignment.resultsFinalized));

      let statusText = 'UNMARKED (PENDING)';
      let marksStr = '--';
      let remarks = 'Awaiting teacher evaluation';

      if (isMarkedPhysical && sub) {
        physicallySubmittedCount += 1;
        const num = Number(sub.grade) || 0;
        scoreValues.push(num);
        statusText = 'SUBMITTED (PHYSICAL)';
        marksStr = `${num} / ${maxMarks}`;
        remarks = sub.feedback || 'Hardcopy received & graded';
      } else if (isAutoZero) {
        notSubmittedZeroCount += 1;
        scoreValues.push(0);
        statusText = 'NOT SUBMITTED (0)';
        marksStr = `0 / ${maxMarks}`;
        remarks = 'Hardcopy not submitted — auto-zeroed on finalize';
      } else {
        pendingUnmarkedCount += 1;
      }

      tableRows.push([
        idx + 1,
        st.rollNumber || '--',
        st.name,
        statusText,
        marksStr,
        remarks,
      ]);
    });

    const totalEligible = sortedRoster.length;
    const avgMarksStr =
      scoreValues.length > 0
        ? `${(scoreValues.reduce((a, b) => a + b, 0) / scoreValues.length).toFixed(1)} / ${maxMarks}`
        : 'N/A';
    const highestStr =
      scoreValues.length > 0 ? `${Math.max(...scoreValues)} / ${maxMarks}` : 'N/A';

    const physicalMetrics = [
      { label: 'ELIGIBLE', val: `${totalEligible}`, fill: [255, 255, 255], text: [56, 39, 28] },
      { label: 'SUBMITTED', val: `${physicallySubmittedCount}`, fill: [234, 242, 233], text: [102, 128, 100] },
      { label: 'AUTO-ZERO (0)', val: `${notSubmittedZeroCount}`, fill: [253, 232, 228], text: [200, 75, 49] },
      { label: 'PENDING', val: `${pendingUnmarkedCount}`, fill: [255, 248, 220], text: [160, 110, 20] },
      { label: 'AVG SCORE', val: avgMarksStr, fill: [239, 227, 211], text: [73, 50, 34] },
      { label: 'HIGHEST', val: highestStr, fill: [248, 240, 229], text: [73, 50, 34] },
    ];

    physicalMetrics.forEach((m, idx) => {
      const x = 14 + idx * (metricBoxWidth + 2.5);
      doc.setFillColor(m.fill[0], m.fill[1], m.fill[2]);
      doc.setDrawColor(230, 216, 199);
      doc.roundedRect(x, metricsY, metricBoxWidth, 14, 1.5, 1.5, 'FD');

      doc.setFont('helvetica', 'bold');
      doc.setFontSize(6.5);
      doc.setTextColor(128, 106, 86);
      doc.text(m.label, x + metricBoxWidth / 2, metricsY + 4.5, { align: 'center' });

      doc.setFont('helvetica', 'bold');
      doc.setFontSize(9.2);
      doc.setTextColor(m.text[0], m.text[1], m.text[2]);
      doc.text(m.val, x + metricBoxWidth / 2, metricsY + 10.5, { align: 'center' });
    });

    autoTable(doc, {
      startY: 90,
      margin: { left: 14, right: 14, bottom: 20 },
      head: [['S.No', 'Roll Number', 'Student Full Name', 'Submission Status', 'Marks', 'Remarks']],
      body: tableRows,
      theme: 'plain',
      headStyles: {
        fillColor: [73, 50, 34],
        textColor: [255, 249, 241],
        fontStyle: 'bold',
        fontSize: 8,
        halign: 'left',
        cellPadding: 2.5,
      },
      bodyStyles: {
        fontSize: 7.8,
        cellPadding: 2.2,
        textColor: [56, 39, 28],
      },
      alternateRowStyles: {
        fillColor: [248, 240, 229],
      },
      columnStyles: {
        0: { cellWidth: 11, halign: 'center' },
        1: { cellWidth: 28, fontStyle: 'bold' },
        2: { cellWidth: 46 },
        3: { cellWidth: 36, fontStyle: 'bold' },
        4: { cellWidth: 20, fontStyle: 'bold', halign: 'right' },
        5: { cellWidth: 'auto' },
      },
      didParseCell: (data) => {
        if (data.section === 'body' && data.column.index === 3) {
          const raw = String(data.cell.raw || '');
          if (raw.includes('SUBMITTED (PHYSICAL)')) {
            data.cell.styles.textColor = [102, 128, 100];
          } else if (raw.includes('NOT SUBMITTED')) {
            data.cell.styles.textColor = [200, 75, 49];
          } else {
            data.cell.styles.textColor = [140, 95, 20];
          }
        }
      },
      didDrawPage: (data) => {
        const pageStr = `Page ${data.pageNumber} of ${doc.getNumberOfPages()}`;
        doc.setFont('helvetica', 'normal');
        doc.setFontSize(7.5);
        doc.setTextColor(128, 106, 86);
        doc.text(
          'AWKUM ClassHub · Official Physical Assignment Marks Sheet · Teacher-Verified Record',
          14,
          pageHeight - 8
        );
        doc.text(pageStr, pageWidth - 14, pageHeight - 8, { align: 'right' });
        doc.setDrawColor(230, 216, 199);
        doc.line(14, pageHeight - 12, pageWidth - 14, pageHeight - 12);
      },
    });

    const blob = doc.output('blob');
    const dataUri = doc.output('datauristring');
    return { reportId, blob, dataUri, filename };
  }

  // 3. Authoritative Counts and Metrics Summary (Online Submission Mode)
  const sortedSubmissions = [...submissions].sort((a, b) => {
    const timeA = new Date(a.submittedAt || a.timestamp || 0).getTime();
    const timeB = new Date(b.submittedAt || b.timestamp || 0).getTime();
    return timeB - timeA;
  });

  const submittedCount = sortedSubmissions.length;
  const gradedList = sortedSubmissions.filter(
    (s) => s.grade !== undefined && s.grade !== null && s.grade !== ''
  );
  const gradedCount = gradedList.length;
  const pendingReviewCount = submittedCount - gradedCount;
  const lateCount = sortedSubmissions.filter((s) => s.isLate).length;

  const totalEligible = eligibleRoster.length > 0 ? eligibleRoster.length : Math.max(submittedCount, 1);

  let avgMarksStr = 'N/A';
  if (gradedCount > 0) {
    const totalScore = gradedList.reduce((sum, s) => sum + (Number(s.grade) || 0), 0);
    avgMarksStr = `${(totalScore / gradedCount).toFixed(1)} / ${maxMarks}`;
  }

  const metrics = [
    { label: 'ELIGIBLE', val: `${totalEligible}`, fill: [255, 255, 255], text: [56, 39, 28] },
    { label: 'SUBMITTED', val: `${submittedCount}`, fill: [234, 242, 233], text: [102, 128, 100] },
    { label: 'GRADED', val: `${gradedCount}`, fill: [239, 227, 211], text: [73, 50, 34] },
    { label: 'PENDING', val: `${pendingReviewCount}`, fill: [255, 248, 220], text: [160, 110, 20] },
    { label: 'LATE', val: `${lateCount}`, fill: [253, 232, 228], text: [200, 75, 49] },
    { label: 'AVG SCORE', val: avgMarksStr, fill: [248, 240, 229], text: [73, 50, 34] },
  ];

  metrics.forEach((m, idx) => {
    const x = 14 + idx * (metricBoxWidth + 2.5);
    doc.setFillColor(m.fill[0], m.fill[1], m.fill[2]);
    doc.setDrawColor(230, 216, 199);
    doc.roundedRect(x, metricsY, metricBoxWidth, 14, 1.5, 1.5, 'FD');

    doc.setFont('helvetica', 'bold');
    doc.setFontSize(6.5);
    doc.setTextColor(128, 106, 86);
    doc.text(m.label, x + metricBoxWidth / 2, metricsY + 4.5, { align: 'center' });

    doc.setFont('helvetica', 'bold');
    doc.setFontSize(9.5);
    doc.setTextColor(m.text[0], m.text[1], m.text[2]);
    doc.text(m.val, x + metricBoxWidth / 2, metricsY + 10.5, { align: 'center' });
  });

  // 4. Student Evaluation Table
  const submittedSet = new Set<string>();
  const tableRows: any[][] = [];

  sortedSubmissions.forEach((sub, idx) => {
    const roll = sub.studentId || '--';
    const name = sub.studentName || 'Student';
    const email = sub.studentEmail || '';
    const uid = sub.studentUid || '';
    if (email) submittedSet.add(email.trim().toLowerCase());
    if (roll && roll !== '--') submittedSet.add(roll.trim().toLowerCase());
    if (uid) submittedSet.add(uid.trim().toLowerCase());

    const isGraded = sub.grade !== undefined && sub.grade !== null && sub.grade !== '';
    let statusText = 'PENDING REVIEW';
    if (isGraded) {
      statusText = sub.isLate ? 'GRADED (LATE)' : 'GRADED';
    } else if (sub.isLate) {
      statusText = 'LATE SUBMISSION';
    }

    const marksStr = isGraded ? `${sub.grade} / ${maxMarks}` : 'Pending';
    const remarks = sub.feedback
      ? sub.feedback
      : sub.isLate
      ? 'Submitted after official deadline'
      : 'Submitted on time';

    tableRows.push([
      idx + 1,
      roll,
      name,
      statusText,
      sub.submittedAt || sub.timestamp || 'Recently',
      marksStr,
      remarks,
    ]);
  });

  const notSubmittedStudents = eligibleRoster
    .filter(
      (st) =>
        !(st.email && submittedSet.has(st.email.trim().toLowerCase())) &&
        !(st.rollNumber && submittedSet.has(st.rollNumber.trim().toLowerCase())) &&
        !(st.uid && submittedSet.has(st.uid.trim().toLowerCase())) &&
        !(st.id && submittedSet.has(st.id.trim().toLowerCase()))
    )
    .sort((a, b) => a.rollNumber.localeCompare(b.rollNumber));

  notSubmittedStudents.forEach((st) => {
    tableRows.push([
      tableRows.length + 1,
      st.rollNumber,
      st.name,
      'NOT SUBMITTED',
      '--',
      `0 / ${maxMarks}`,
      'No submission recorded for this assignment',
    ]);
  });

  autoTable(doc, {
    startY: 90,
    margin: { left: 14, right: 14, bottom: 20 },
    head: [
      ['S.No', 'Roll Number', 'Student Full Name', 'Status', 'Submitted At', 'Marks', 'Remarks / Feedback'],
    ],
    body: tableRows,
    theme: 'plain',
    headStyles: {
      fillColor: [73, 50, 34],
      textColor: [255, 249, 241],
      fontStyle: 'bold',
      fontSize: 8,
      halign: 'left',
      cellPadding: 2.5,
    },
    bodyStyles: {
      fontSize: 7.5,
      cellPadding: 2,
      textColor: [56, 39, 28],
    },
    alternateRowStyles: {
      fillColor: [248, 240, 229],
    },
    columnStyles: {
      0: { cellWidth: 10, halign: 'center' },
      1: { cellWidth: 26, fontStyle: 'bold' },
      2: { cellWidth: 44 },
      3: { cellWidth: 30, fontStyle: 'bold' },
      4: { cellWidth: 24 },
      5: { cellWidth: 18, fontStyle: 'bold' },
      6: { cellWidth: 'auto' },
    },
    didParseCell: (data) => {
      if (data.section === 'body' && data.column.index === 3) {
        const raw = String(data.cell.raw || '');
        if (raw.includes('GRADED')) {
          data.cell.styles.textColor = [102, 128, 100]; // Green
        } else if (raw.includes('NOT SUBMITTED')) {
          data.cell.styles.textColor = [180, 50, 40]; // Dark Red
        } else if (raw.includes('LATE')) {
          data.cell.styles.textColor = [200, 75, 49]; // Red/Orange
        } else {
          data.cell.styles.textColor = [140, 95, 20]; // Amber
        }
      }
    },
    didDrawPage: (data) => {
      const pageStr = `Page ${data.pageNumber} of ${doc.getNumberOfPages()}`;
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(7.5);
      doc.setTextColor(128, 106, 86);
      doc.text(
        'AWKUM ClassHub · Official Department Evaluation Archive · Verification: Validated',
        14,
        pageHeight - 8
      );
      doc.text(pageStr, pageWidth - 14, pageHeight - 8, { align: 'right' });
      doc.setDrawColor(230, 216, 199);
      doc.line(14, pageHeight - 12, pageWidth - 14, pageHeight - 12);
    },
  });

  const blob = doc.output('blob');
  const dataUri = doc.output('datauristring');

  return {
    reportId,
    blob,
    dataUri,
    filename,
  };
}

/**
 * Downloads the authoritative Assignment Evaluation PDF directly
 */
export function downloadAssignmentReportPDF(params: AssignmentReportParams): void {
  const { blob, filename } = generateAssignmentReportPDF(params);
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

