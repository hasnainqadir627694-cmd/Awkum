import type { AssignmentItem, AssignmentSubmissionMode } from '../data/portalData';
import type { ClassStudentItem } from '../data/classRosterData';
import type { TeacherSubmissionItem } from './teacherService';

export interface ModeSwitchGuardResult {
  allowed: boolean;
  onlineSubmissionCount: number;
  reason?: string;
}

export interface MarkValidationResult {
  isEmpty: boolean;
  valid: boolean;
  numericValue: number | null;
  error?: string;
}

export interface PhysicalRosterGradingRow {
  studentKey: string;
  docId: string;
  student: ClassStudentItem;
  existingSubmission?: TeacherSubmissionItem;
  draftRawValue: string;
  effectiveMark: number | null;
  isMarked: boolean;
  isPhysicallySubmitted: boolean;
  isAutoZeroed: boolean;
  isDirty: boolean;
  validationError?: string;
}

export interface PhysicalGradingSummary {
  rows: PhysicalRosterGradingRow[];
  totalEligible: number;
  markedCount: number;
  unmarkedCount: number;
  submittedCount: number;
  autoZeroCount: number;
  averageMarks: number | null;
  highestMark: number | null;
  hasUnsavedChanges: boolean;
  hasValidationErrors: boolean;
}

export interface PhysicalFinalizationRecord {
  docId: string;
  assignmentId: string;
  assignmentTitle: string;
  subjectId: string;
  subjectName: string;
  studentId: string;
  studentUid?: string;
  studentName: string;
  studentEmail?: string;
  submissionType: 'physical';
  submittedPhysically: boolean;
  autoZeroed: boolean;
  grade: number;
  maxMarks: number;
  status: 'graded' | 'not_submitted_zero';
  publishedToStudent: boolean;
  feedback: string;
  gradedBy: string;
  gradedByEmail: string;
  gradedAt: string;
  submittedAt: string;
}

export interface StudentAssignmentViewState {
  submissionMode: AssignmentSubmissionMode;
  allowOnlineSubmission: boolean;
  resultsFinalized: boolean;
  status: 'todo' | 'submitted' | 'overdue' | 'graded' | 'closed';
  grade?: number | string;
  teacherFeedback?: string;
  submissionDate?: string;
  submittedContent?: string;
  submittedFileName?: string;
  submittedFileUrl?: string;
  isLate: boolean;
  submissionType?: AssignmentSubmissionMode;
  submittedPhysically?: boolean;
  autoZeroed?: boolean;
  publishedToStudent?: boolean;
}

/**
 * Resolves the authoritative submission mode for an assignment.
 * Legacy assignments without explicit submissionMode / allowOnlineSubmission default to 'online'.
 */
export function resolveAssignmentSubmissionMode(
  assignment?: Pick<AssignmentItem, 'submissionMode' | 'allowOnlineSubmission'> | Record<string, any> | null
): AssignmentSubmissionMode {
  if (!assignment) return 'online';
  if (assignment.allowOnlineSubmission === false) return 'physical';
  if (assignment.submissionMode === 'physical') return 'physical';
  return 'online';
}

export function isOnlineSubmissionAllowed(
  assignment?: Pick<AssignmentItem, 'submissionMode' | 'allowOnlineSubmission'> | Record<string, any> | null
): boolean {
  return resolveAssignmentSubmissionMode(assignment) === 'online';
}

export function isPhysicalAssignment(
  assignment?: Pick<AssignmentItem, 'submissionMode' | 'allowOnlineSubmission'> | Record<string, any> | null
): boolean {
  return resolveAssignmentSubmissionMode(assignment) === 'physical';
}

export interface OnlineAssignmentSubmissionPersistenceResult {
  ok: boolean;
  error?: string;
}

/**
 * Parses an ISO date string (YYYY-MM-DD) and 12h or 24h time string into a canonical
 * Asia/Karachi (PKT, UTC+05:00) ISO timestamp string.
 */
export function buildKarachiDeadlineIso(
  dueDate?: string | null,
  dueTime?: string | null
): string | undefined {
  const cleanDate = String(dueDate || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(cleanDate)) return undefined;

  let hours = 23;
  let minutes = 59;
  let seconds = 59;

  const cleanTime = String(dueTime || '').trim();
  const twelveHourMatch = cleanTime.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)$/i);
  const twentyFourHourMatch = cleanTime.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);

  if (twelveHourMatch) {
    let h = parseInt(twelveHourMatch[1], 10);
    const m = parseInt(twelveHourMatch[2], 10);
    const s = twelveHourMatch[3] ? parseInt(twelveHourMatch[3], 10) : 0;
    const meridiem = twelveHourMatch[4].toUpperCase();
    if (h >= 1 && h <= 12 && m >= 0 && m <= 59 && s >= 0 && s <= 59) {
      if (meridiem === 'AM') {
        h = h === 12 ? 0 : h;
      } else {
        h = h === 12 ? 12 : h + 12;
      }
      hours = h;
      minutes = m;
      seconds = s;
    }
  } else if (twentyFourHourMatch) {
    const h = parseInt(twentyFourHourMatch[1], 10);
    const m = parseInt(twentyFourHourMatch[2], 10);
    const s = twentyFourHourMatch[3] ? parseInt(twentyFourHourMatch[3], 10) : 0;
    if (h >= 0 && h <= 23 && m >= 0 && m <= 59 && s >= 0 && s <= 59) {
      hours = h;
      minutes = m;
      seconds = s;
    }
  }

  const hh = String(hours).padStart(2, '0');
  const mm = String(minutes).padStart(2, '0');
  const ss = String(seconds).padStart(2, '0');
  const parsed = new Date(`${cleanDate}T${hh}:${mm}:${ss}+05:00`);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed.toISOString();
}

/**
 * Resolves an assignment's authoritative deadline epoch in milliseconds (0 when unset/unparseable).
 */
export function resolveAssignmentDeadlineEpoch(
  assignment?: Pick<AssignmentItem, 'deadlineAt' | 'dueDate' | 'dueTime'> | Record<string, any> | null
): number {
  if (!assignment) return 0;
  if (assignment.deadlineAt) {
    const direct = new Date(assignment.deadlineAt).getTime();
    if (Number.isFinite(direct) && direct > 0) return direct;
  }
  const karachiIso = buildKarachiDeadlineIso(assignment.dueDate, assignment.dueTime);
  if (karachiIso) {
    const epoch = new Date(karachiIso).getTime();
    if (Number.isFinite(epoch) && epoch > 0) return epoch;
  }
  return 0;
}

export interface StudentSubmissionEligibilityResult {
  allowed: boolean;
  isLate: boolean;
  deadlineEpoch: number;
  reason?: string;
}

/**
 * Authoritatively checks whether an online assignment can currently be submitted by a student,
 * enforcing physical mode lock, closed status, and deadline/late-submission rules.
 */
export function canStudentSubmitOnlineAssignment(
  assignment?: Pick<
    AssignmentItem,
    'submissionMode' | 'allowOnlineSubmission' | 'status' | 'deadlineAt' | 'dueDate' | 'dueTime' | 'allowLate'
  > | Record<string, any> | null,
  nowMs = Date.now()
): StudentSubmissionEligibilityResult {
  if (!assignment) {
    return { allowed: true, isLate: false, deadlineEpoch: 0 };
  }
  if (!isOnlineSubmissionAllowed(assignment)) {
    return {
      allowed: false,
      isLate: false,
      deadlineEpoch: 0,
      reason: 'Online submission is disabled for this physical/hardcopy assignment.',
    };
  }
  if (String(assignment.status || '').trim().toLowerCase() === 'closed') {
    return {
      allowed: false,
      isLate: false,
      deadlineEpoch: resolveAssignmentDeadlineEpoch(assignment),
      reason: 'Submissions for this assignment have been closed by your instructor.',
    };
  }
  const deadlineEpoch = resolveAssignmentDeadlineEpoch(assignment);
  const isPastDeadline = deadlineEpoch > 0 && nowMs > deadlineEpoch;
  if (isPastDeadline && !assignment.allowLate) {
    return {
      allowed: false,
      isLate: true,
      deadlineEpoch,
      reason: 'The official submission deadline has passed and late submissions are not accepted.',
    };
  }
  return {
    allowed: true,
    isLate: isPastDeadline,
    deadlineEpoch,
  };
}

/**
 * Persists an online student assignment submission to Firestore BEFORE optimistic local state updates.
 * Rejects physical/hardcopy assignments, closed/expired assignments, unauthenticated users, and any Firestore write failures.
 */
export async function persistOnlineAssignmentSubmission(params: {
  assignment?: Pick<
    AssignmentItem,
    'submissionMode' | 'allowOnlineSubmission' | 'status' | 'deadlineAt' | 'dueDate' | 'dueTime' | 'allowLate'
  > | Record<string, any> | null;
  subDocId: string;
  uid?: string | null;
  payload: Record<string, any>;
  writeSubmissionDoc?: ((subDocId: string, payload: Record<string, any>) => Promise<void>) | null;
  nowMs?: number;
}): Promise<OnlineAssignmentSubmissionPersistenceResult> {
  if (params.assignment) {
    const eligibility = canStudentSubmitOnlineAssignment(params.assignment, params.nowMs);
    if (!eligibility.allowed) {
      return {
        ok: false,
        error:
          eligibility.reason || 'Submissions are not permitted for this assignment.',
      };
    }
  }
  const cleanUid = String(params.uid || '').trim();
  if (!cleanUid) {
    return {
      ok: false,
      error: 'You must be signed in to submit an assignment.',
    };
  }
  if (!params.writeSubmissionDoc) {
    return {
      ok: false,
      error: 'Database connection is unavailable. Your submission was not saved.',
    };
  }

  try {
    await params.writeSubmissionDoc(params.subDocId, params.payload);
    return { ok: true };
  } catch (err: any) {
    const rawMsg = String(err?.message || '').trim();
    return {
      ok: false,
      error: rawMsg || 'Failed to save your submission to the server. Please try again.',
    };
  }
}

/**
 * Counts how many submissions are genuine online student submissions (excluding teacher-managed physical records).
 */
export function countOnlineSubmissions(submissions: TeacherSubmissionItem[]): number {
  return submissions.filter((s) => s.submissionType !== 'physical').length;
}

/**
 * Evaluates whether a teacher is permitted to switch an assignment's submission mode after creation.
 * Confirmed rule: Allow switching between online and physical ONLY before any online submission arrives
 * (and lock switching once physical results have been finalized & published).
 */
export function canSwitchAssignmentSubmissionMode(
  assignment: Pick<AssignmentItem, 'submissionMode' | 'allowOnlineSubmission' | 'resultsFinalized'>,
  submissions: TeacherSubmissionItem[]
): ModeSwitchGuardResult {
  const onlineSubmissionCount = countOnlineSubmissions(submissions);

  if (onlineSubmissionCount > 0) {
    return {
      allowed: false,
      onlineSubmissionCount,
      reason: `Locked because ${onlineSubmissionCount} online student submission${onlineSubmissionCount === 1 ? ' has' : 's have'} already been received.`,
    };
  }

  if (isPhysicalAssignment(assignment) && assignment.resultsFinalized) {
    return {
      allowed: false,
      onlineSubmissionCount: 0,
      reason: 'Locked because physical assignment results have already been finalized and published.',
    };
  }

  return {
    allowed: true,
    onlineSubmissionCount: 0,
  };
}

/**
 * Validates a teacher's numeric marks entry for a physical assignment.
 */
export function validatePhysicalMarkInput(rawValue: string, maxMarks: number): MarkValidationResult {
  const trimmed = (rawValue ?? '').trim();
  if (trimmed === '') {
    return { isEmpty: true, valid: true, numericValue: null };
  }

  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || Number.isNaN(parsed)) {
    return {
      isEmpty: false,
      valid: false,
      numericValue: null,
      error: 'Enter a valid number.',
    };
  }

  if (parsed < 0) {
    return {
      isEmpty: false,
      valid: false,
      numericValue: null,
      error: 'Marks cannot be negative.',
    };
  }

  const safeMax = Number.isFinite(maxMarks) && maxMarks > 0 ? maxMarks : 10;
  if (parsed > safeMax) {
    return {
      isEmpty: false,
      valid: false,
      numericValue: null,
      error: `Marks cannot exceed ${safeMax}.`,
    };
  }

  const rounded = Math.round(parsed * 100) / 100;
  return {
    isEmpty: false,
    valid: true,
    numericValue: rounded,
  };
}

/**
 * Stable lookup key for a student row in the grading sheet.
 */
export function getStudentGradingKey(
  student: Pick<ClassStudentItem, 'uid' | 'id' | 'rollNumber' | 'email'>
): string {
  const raw =
    (student.uid || '').trim() ||
    (student.rollNumber || '').trim().toLowerCase() ||
    (student.email || '').trim().toLowerCase() ||
    (student.id || '').trim();
  return raw || 'unknown_student';
}

/**
 * Deterministic Firestore document ID for a teacher-controlled physical submission record.
 */
export function buildPhysicalSubmissionDocId(
  assignmentId: string,
  student: Pick<ClassStudentItem, 'uid' | 'id' | 'rollNumber' | 'email'>
): string {
  const cleanAsg = (assignmentId || 'asg').replace(/[^a-zA-Z0-9_-]/g, '_');
  const cleanStudent = getStudentGradingKey(student).replace(/[^a-zA-Z0-9_-]/g, '_');
  return `phys_${cleanAsg}_${cleanStudent}`;
}

/**
 * Reliably matches a student roster entry to an existing submission record across UID, email, or roll number.
 */
export function matchStudentSubmission(
  student: Pick<ClassStudentItem, 'uid' | 'id' | 'rollNumber' | 'email'>,
  submissions: TeacherSubmissionItem[]
): TeacherSubmissionItem | undefined {
  const uid = (student.uid || '').trim();
  const id = (student.id || '').trim();
  const roll = (student.rollNumber || '').trim().toLowerCase();
  const email = (student.email || '').trim().toLowerCase();

  return submissions.find((sub) => {
    if (uid && sub.studentUid && sub.studentUid.trim() === uid) return true;
    if (email && sub.studentEmail && sub.studentEmail.trim().toLowerCase() === email) return true;
    if (roll && sub.studentId && sub.studentId.trim().toLowerCase() === roll) return true;
    if (id && (sub.studentUid === id || sub.studentId === id)) return true;
    return false;
  });
}

/**
 * Returns the initial draft input string for a student from an existing Firestore submission.
 * Auto-zeroed records show blank in the input until explicitly marked (or show '0' only when explicitly graded),
 * while finalized auto-zero rows clearly show their auto-zero badge so teachers can enter a correction anytime.
 */
export function getSavedMarkString(existingSub?: TeacherSubmissionItem): string {
  if (!existingSub) return '';
  if (existingSub.autoZeroed && !existingSub.submittedPhysically) return '';
  if (existingSub.grade !== undefined && existingSub.grade !== null && existingSub.grade !== '') {
    return String(existingSub.grade);
  }
  return '';
}

/**
 * Computes the complete physical grading sheet state, dirty tracking, validation, and authoritative KPIs.
 */
export function computePhysicalGradingSummary(params: {
  assignmentId: string;
  eligibleRoster: ClassStudentItem[];
  submissions: TeacherSubmissionItem[];
  draftMarksMap: Record<string, string>;
  maxMarks: number;
  resultsFinalized: boolean;
}): PhysicalGradingSummary {
  const { assignmentId, eligibleRoster, submissions, draftMarksMap, maxMarks, resultsFinalized } = params;

  const sortedRoster = [...eligibleRoster].sort((a, b) =>
    (a.rollNumber || '').localeCompare(b.rollNumber || '', undefined, { numeric: true, sensitivity: 'base' })
  );

  let markedCount = 0;
  let unmarkedCount = 0;
  let submittedCount = 0;
  let autoZeroCount = 0;
  let hasUnsavedChanges = false;
  let hasValidationErrors = false;
  let sumMarks = 0;
  let countForAverage = 0;
  let highestMark: number | null = null;

  const rows: PhysicalRosterGradingRow[] = sortedRoster.map((student) => {
    const studentKey = getStudentGradingKey(student);
    const docId = buildPhysicalSubmissionDocId(assignmentId, student);
    const existingSubmission = matchStudentSubmission(student, submissions);
    const savedStr = getSavedMarkString(existingSubmission);
    const hasDraftOverride = Object.prototype.hasOwnProperty.call(draftMarksMap, studentKey);
    const draftRawValue = hasDraftOverride ? draftMarksMap[studentKey] : savedStr;
    const validation = validatePhysicalMarkInput(draftRawValue, maxMarks);

    if (!validation.valid) {
      hasValidationErrors = true;
    }

    const isDirty = draftRawValue.trim() !== savedStr.trim();
    if (isDirty) {
      hasUnsavedChanges = true;
    }

    const isMarked = !validation.isEmpty && validation.valid && validation.numericValue !== null;
    const isAutoZeroed = !isMarked && (Boolean(existingSubmission?.autoZeroed) || resultsFinalized);
    const isPhysicallySubmitted = isMarked;
    const effectiveMark = isMarked ? validation.numericValue : isAutoZeroed ? 0 : null;

    if (isMarked) {
      markedCount += 1;
      submittedCount += 1;
    } else {
      unmarkedCount += 1;
      if (isAutoZeroed) {
        autoZeroCount += 1;
      }
    }

    if (effectiveMark !== null) {
      sumMarks += effectiveMark;
      countForAverage += 1;
      if (highestMark === null || effectiveMark > highestMark) {
        highestMark = effectiveMark;
      }
    }

    return {
      studentKey,
      docId,
      student,
      existingSubmission,
      draftRawValue,
      effectiveMark,
      isMarked,
      isPhysicallySubmitted,
      isAutoZeroed,
      isDirty,
      validationError: validation.error,
    };
  });

  const averageMarks =
    countForAverage > 0 ? Math.round((sumMarks / countForAverage) * 10) / 10 : null;

  return {
    rows,
    totalEligible: rows.length,
    markedCount,
    unmarkedCount,
    submittedCount,
    autoZeroCount,
    averageMarks,
    highestMark,
    hasUnsavedChanges,
    hasValidationErrors,
  };
}

/**
 * Builds deterministic Firestore records for atomic "Finalize & Publish Results".
 * - Students with valid marks entered -> submittedPhysically: true, autoZeroed: false, status: 'graded'
 * - Unmarked students -> grade: 0, submittedPhysically: false, autoZeroed: true, status: 'not_submitted_zero'
 */
export function buildPhysicalFinalizationRecords(params: {
  assignment: Pick<AssignmentItem, 'id' | 'title' | 'subjectId' | 'subjectName' | 'totalMarks'>;
  eligibleRoster: ClassStudentItem[];
  submissions: TeacherSubmissionItem[];
  draftMarksMap: Record<string, string>;
  teacherName: string;
  teacherEmail: string;
  nowIso?: string;
}): {
  records: PhysicalFinalizationRecord[];
  markedCount: number;
  autoZeroCount: number;
  validationErrors: string[];
} {
  const { assignment, eligibleRoster, submissions, draftMarksMap, teacherName, teacherEmail } = params;
  const maxMarks = Number(assignment.totalMarks) || 10;
  const timestampIso = params.nowIso || new Date().toISOString();
  const displayTimestamp = new Date(timestampIso).toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });

  const summary = computePhysicalGradingSummary({
    assignmentId: assignment.id,
    eligibleRoster,
    submissions,
    draftMarksMap,
    maxMarks,
    resultsFinalized: false,
  });

  const validationErrors: string[] = [];
  const records: PhysicalFinalizationRecord[] = [];
  let markedCount = 0;
  let autoZeroCount = 0;

  for (const row of summary.rows) {
    if (row.validationError) {
      validationErrors.push(`${row.student.name} (${row.student.rollNumber}): ${row.validationError}`);
      continue;
    }

    if (row.isMarked && row.effectiveMark !== null) {
      markedCount += 1;
      records.push({
        docId: row.docId,
        assignmentId: assignment.id,
        assignmentTitle: assignment.title,
        subjectId: assignment.subjectId,
        subjectName: assignment.subjectName,
        studentId: row.student.rollNumber || row.student.id,
        studentUid: row.student.uid || undefined,
        studentName: row.student.name,
        studentEmail: row.student.email || undefined,
        submissionType: 'physical',
        submittedPhysically: true,
        autoZeroed: false,
        grade: row.effectiveMark,
        maxMarks,
        status: 'graded',
        publishedToStudent: true,
        feedback: row.existingSubmission?.feedback || 'Hardcopy submitted and graded by instructor.',
        gradedBy: teacherName,
        gradedByEmail: teacherEmail,
        gradedAt: timestampIso,
        submittedAt: `Physical Copy · ${displayTimestamp}`,
      });
    } else {
      autoZeroCount += 1;
      records.push({
        docId: row.docId,
        assignmentId: assignment.id,
        assignmentTitle: assignment.title,
        subjectId: assignment.subjectId,
        subjectName: assignment.subjectName,
        studentId: row.student.rollNumber || row.student.id,
        studentUid: row.student.uid || undefined,
        studentName: row.student.name,
        studentEmail: row.student.email || undefined,
        submissionType: 'physical',
        submittedPhysically: false,
        autoZeroed: true,
        grade: 0,
        maxMarks,
        status: 'not_submitted_zero',
        publishedToStudent: true,
        feedback: 'Hardcopy not submitted — 0 marks assigned automatically upon finalization.',
        gradedBy: teacherName,
        gradedByEmail: teacherEmail,
        gradedAt: timestampIso,
        submittedAt: 'Not Submitted',
      });
    }
  }

  return {
    records,
    markedCount,
    autoZeroCount,
    validationErrors,
  };
}

/**
 * Resolves how an assignment + optional student submission record should appear in the Student Portal.
 * Guarantees:
 * - Physical draft marks are never leaked to students prior to Finalize & Publish Results.
 * - Finalized physical assignments display either the earned score or 0 (Not Submitted · Auto-Zero).
 * - Online assignments preserve existing submission/grading lifecycle seamlessly.
 */
export function resolveStudentAssignmentViewState(
  assignmentData: Record<string, any>,
  mySub?: TeacherSubmissionItem
): StudentAssignmentViewState {
  const submissionMode = resolveAssignmentSubmissionMode(assignmentData);
  const allowOnlineSubmission = submissionMode === 'online';
  const resultsFinalized = Boolean(assignmentData.resultsFinalized);
  const isClosed = assignmentData.status === 'closed';

  if (submissionMode === 'physical') {
    const isPublished = resultsFinalized || Boolean(mySub?.publishedToStudent);

    if (isPublished) {
      const hasPhysicalSubmission = Boolean(mySub && mySub.submittedPhysically && !mySub.autoZeroed);
      const isAutoZero = !hasPhysicalSubmission;
      const resolvedGrade =
        mySub && mySub.grade !== undefined && mySub.grade !== null && mySub.grade !== ''
          ? Number(mySub.grade)
          : 0;

      return {
        submissionMode: 'physical',
        allowOnlineSubmission: false,
        resultsFinalized: true,
        status: 'graded',
        grade: resolvedGrade,
        teacherFeedback:
          mySub?.feedback ||
          (isAutoZero
            ? 'Hardcopy not submitted — 0 marks assigned automatically upon finalization.'
            : 'Hardcopy submitted and graded by instructor.'),
        submissionDate: mySub?.gradedAt || assignmentData.resultsFinalizedAt || undefined,
        submittedContent: undefined,
        submittedFileName: undefined,
        submittedFileUrl: undefined,
        isLate: false,
        submissionType: 'physical',
        submittedPhysically: hasPhysicalSubmission,
        autoZeroed: isAutoZero,
        publishedToStudent: true,
      };
    }

    // Physical assignment not yet finalized: hide draft teacher scores
    return {
      submissionMode: 'physical',
      allowOnlineSubmission: false,
      resultsFinalized: false,
      status: isClosed ? 'closed' : 'todo',
      grade: undefined,
      teacherFeedback: undefined,
      submissionDate: undefined,
      submittedContent: undefined,
      submittedFileName: undefined,
      submittedFileUrl: undefined,
      isLate: false,
      submissionType: 'physical',
      submittedPhysically: false,
      autoZeroed: false,
      publishedToStudent: false,
    };
  }

  // Online submission mode (existing workflow)
  const resolvedOnlineStatus: 'todo' | 'submitted' | 'graded' | 'closed' = mySub
    ? mySub.status === 'graded' || mySub.grade !== undefined
      ? 'graded'
      : 'submitted'
    : isClosed
    ? 'closed'
    : 'todo';

  return {
    submissionMode: 'online',
    allowOnlineSubmission: true,
    resultsFinalized: false,
    status: resolvedOnlineStatus,
    grade: mySub?.grade !== undefined ? mySub.grade : undefined,
    teacherFeedback: mySub?.feedback || undefined,
    submissionDate: mySub?.submittedAt || mySub?.timestamp || undefined,
    submittedContent: mySub?.submittedContent || undefined,
    submittedFileName: mySub?.submittedFileName || undefined,
    submittedFileUrl: mySub?.fileUrl || undefined,
    isLate: Boolean(mySub?.isLate),
    submissionType: 'online',
    submittedPhysically: false,
    autoZeroed: false,
    publishedToStudent: mySub?.grade !== undefined,
  };
}
